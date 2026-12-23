'use strict';

const { pool } = require('../db');
const { ApiError } = require('../lib/errorHandler');
const { splitLegacyState } = require('../lib/bankState');
const { BANK_LIMITS } = require('../config/bank');

// 每个用户一把事务级咨询锁，串行化首次题库迁移与题库写入。
const BANK_LOCK_CLASS = 184001;
const MIGRATION_CHUNK = 500;

function bankLimitError(usage) {
  return new ApiError(422, '题库容量已超出上限', {
    code: 'BANK_QUOTA_EXCEEDED',
    limits: {
      maxQuestions: BANK_LIMITS.maxQuestions,
      maxBytes: BANK_LIMITS.maxBytes,
      maxQuestionBytes: BANK_LIMITS.maxQuestionBytes,
      maxRounds: BANK_LIMITS.maxRounds,
      maxRoundQuestions: BANK_LIMITS.maxRoundQuestions,
    },
    usage,
  });
}

function normalizeAnswer(answer) {
  return answer === undefined ? null : answer;
}

async function insertLegacyQuestions(client, userId, rows) {
  for (let i = 0; i < rows.length; i += MIGRATION_CHUNK) {
    const chunk = rows.slice(i, i + MIGRATION_CHUNK).map((r) => ({
      qid: r.qid,
      chapter_id: r.chapterId,
      sort_order: r.sortOrder,
      payload: r.payload === undefined ? {} : r.payload,
      answer: normalizeAnswer(r.answer),
    }));
    await client.query(
      `INSERT INTO user_bank_questions
         (user_id, qid, chapter_id, sort_order, payload, answer, version, created_at, updated_at)
       SELECT $1, x.qid, x.chapter_id, x.sort_order, x.payload, x.answer, 1, NOW(), NOW()
       FROM jsonb_to_recordset($2::jsonb)
         AS x(qid text, chapter_id text, sort_order bigint, payload jsonb, answer jsonb)`,
      [userId, JSON.stringify(chunk)]
    );
  }
}

async function insertLegacyRounds(client, userId, rows) {
  for (let i = 0; i < rows.length; i += MIGRATION_CHUNK) {
    const chunk = rows.slice(i, i + MIGRATION_CHUNK).map((r) => ({
      rid: r.rid,
      chapter_id: r.chapterId,
      sort_order: r.sortOrder,
      question_ids: r.questionIds,
      user_answers: r.userAnswers,
      current_idx: r.currentIdx,
      meta: r.meta,
    }));
    await client.query(
      `INSERT INTO user_bank_rounds
         (user_id, rid, chapter_id, sort_order, question_ids, user_answers,
          current_idx, meta, version, created_at, updated_at)
       SELECT $1, x.rid, x.chapter_id, x.sort_order, x.question_ids,
              x.user_answers, x.current_idx, x.meta, 1, NOW(), NOW()
       FROM jsonb_to_recordset($2::jsonb)
         AS x(rid text, chapter_id text, sort_order bigint, question_ids jsonb,
              user_answers jsonb, current_idx integer, meta jsonb)`,
      [userId, JSON.stringify(chunk)]
    );
  }
}

/**
 * 首次访问新题库/账号接口时，从旧 user_data 幂等迁移：
 * - 账号状态写入 user_account_state（题库大字段剥离）
 * - 题目/轮次写入 user_bank_*；版本统一为 1
 * 旧 user_data 原样保留，供尚未升级的客户端继续读取。
 */
async function ensureBankInitialized(userId) {
  const uid = Number(userId);
  const fast = await pool.query(
    'SELECT initialized_at FROM user_bank_meta WHERE user_id = $1',
    [uid]
  );
  if (fast.rows[0] && fast.rows[0].initialized_at) return;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [BANK_LOCK_CLASS, uid]);
    const meta = await client.query(
      'SELECT initialized_at FROM user_bank_meta WHERE user_id = $1 FOR UPDATE',
      [uid]
    );
    if (meta.rows[0] && meta.rows[0].initialized_at) {
      await client.query('COMMIT');
      return;
    }

    const legacyRes = await client.query(
      'SELECT state_json FROM user_data WHERE user_id = $1 FOR UPDATE',
      [uid]
    );
    const legacyState = legacyRes.rows[0] ? (legacyRes.rows[0].state_json || {}) : {};
    const split = splitLegacyState(legacyState);

    await client.query(
      `INSERT INTO user_account_state (user_id, state_json)
       VALUES ($1, $2)
       ON CONFLICT (user_id) DO NOTHING`,
      [uid, split.accountState || {}]
    );
    await insertLegacyQuestions(client, uid, split.questions);
    await insertLegacyRounds(client, uid, split.rounds);
    await client.query(
      `INSERT INTO user_bank_meta (user_id, rev, initialized_at, updated_at)
       VALUES ($1, 1, NOW(), NOW())
       ON CONFLICT (user_id) DO UPDATE
         SET initialized_at = COALESCE(user_bank_meta.initialized_at, NOW()),
             updated_at = NOW()`,
      [uid]
    );
    await client.query('COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw e;
  } finally {
    client.release();
  }
}

async function bankMeta(userId, db) {
  const q = db || pool;
  const r = await q.query(
    'SELECT rev, initialized_at, updated_at FROM user_bank_meta WHERE user_id = $1',
    [Number(userId)]
  );
  if (!r.rows.length) throw new ApiError(500, '题库尚未初始化');
  return r.rows[0];
}

async function getOverview(userId) {
  const uid = Number(userId);
  await ensureBankInitialized(uid);
  const meta = await bankMeta(uid);
  const counts = await pool.query(
    `SELECT
       (SELECT COUNT(*)::int FROM user_bank_questions WHERE user_id = $1 AND deleted_at IS NULL) AS question_count,
       (SELECT COALESCE(SUM(octet_length(payload::text)), 0)::bigint FROM user_bank_questions
          WHERE user_id = $1 AND deleted_at IS NULL) AS question_bytes,
       (SELECT COALESCE(SUM(octet_length(COALESCE(answer::text, 'null'))), 0)::bigint
          FROM user_bank_questions WHERE user_id = $1 AND deleted_at IS NULL) AS answer_bytes,
       (SELECT COUNT(*)::int FROM user_bank_rounds WHERE user_id = $1 AND deleted_at IS NULL) AS round_count,
       (SELECT COALESCE(SUM(octet_length(question_ids::text) + octet_length(user_answers::text)
             + octet_length(meta::text)), 0)::bigint FROM user_bank_rounds
          WHERE user_id = $1 AND deleted_at IS NULL) AS round_bytes`,
    [uid]
  );
  const perChapter = await pool.query(
    `SELECT chapter_id,
            SUM(CASE WHEN kind = 'q' THEN 1 ELSE 0 END)::int AS questions,
            SUM(CASE WHEN kind = 'r' THEN 1 ELSE 0 END)::int AS rounds
     FROM (
       SELECT chapter_id, 'q' AS kind FROM user_bank_questions
        WHERE user_id = $1 AND deleted_at IS NULL
       UNION ALL
       SELECT chapter_id, 'r' AS kind FROM user_bank_rounds
        WHERE user_id = $1 AND deleted_at IS NULL
     ) x GROUP BY chapter_id ORDER BY chapter_id`,
    [uid]
  );
  const c = counts.rows[0] || {};
  const questionCount = Number(c.question_count || 0);
  const questionBytes = Number(c.question_bytes || 0);
  const answerBytes = Number(c.answer_bytes || 0);
  const roundBytes = Number(c.round_bytes || 0);
  return {
    rev: Number(meta.rev || 1),
    updatedAt: meta.updated_at,
    questionCount,
    questionBytes,
    answerBytes,
    roundCount: Number(c.round_count || 0),
    roundBytes,
    usedBytes: questionBytes + answerBytes + roundBytes,
    limits: { ...BANK_LIMITS },
    chapters: perChapter.rows.map((r) => ({
      chapterId: r.chapter_id,
      questionCount: Number(r.questions || 0),
      roundCount: Number(r.rounds || 0),
    })),
  };
}

function encodeCursor(sort, id) {
  return Buffer.from(JSON.stringify([String(sort), String(id)]), 'utf8').toString('base64url');
}

function decodeCursor(cursor) {
  if (!cursor) return null;
  try {
    const pair = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
    if (!Array.isArray(pair) || pair.length !== 2) return null;
    if (!/^-?\d+$/.test(pair[0]) || !/^-?\d+$/.test(pair[1])) return null;
    return pair;
  } catch (e) {
    return null;
  }
}

function mapQuestion(row) {
  return {
    qid: row.qid,
    chapterId: row.chapter_id,
    sortOrder: row.sort_order,
    payload: row.payload,
    answer: row.answer === undefined ? null : row.answer,
    version: row.version,
    deleted: !!row.deleted_at,
  };
}

function mappedBytes(value) {
  try { return Buffer.byteLength(JSON.stringify(value), 'utf8') + 1; } catch (e) { return Infinity; }
}

function pageRows(rows, limit, mapFn) {
  const included = [];
  let bytes = 0;
  for (const row of rows) {
    if (included.length >= limit) break;
    const mapped = mapFn(row);
    const n = mappedBytes(mapped);
    if (included.length > 0 && bytes + n > BANK_LIMITS.maxPageBytes) break;
    included.push({ row, mapped });
    bytes += n;
  }
  const hasMore = included.length < rows.length;
  const last = hasMore && included.length ? included[included.length - 1].row : null;
  return {
    items: included.map((x) => x.mapped),
    nextCursor: last ? encodeCursor(last.sort_order, last.id) : null,
  };
}

function mapRound(row) {
  return {
    rid: row.rid,
    chapterId: row.chapter_id,
    sortOrder: row.sort_order,
    questionIds: Array.isArray(row.question_ids) ? row.question_ids : [],
    userAnswers: Array.isArray(row.user_answers) ? row.user_answers : [],
    currentIdx: row.current_idx,
    meta: (row.meta && typeof row.meta === 'object' && !Array.isArray(row.meta)) ? row.meta : {},
    version: row.version,
    deleted: !!row.deleted_at,
  };
}

/**
 * 分页读取章节题目。按 sort_order/id 键集分页，不随前面删除而漂移。
 */
async function listQuestions(userId, chapterId, opts) {
  const uid = Number(userId);
  await ensureBankInitialized(uid);
  const limit = Math.max(1, Math.min(1000, Number(opts && opts.limit) || 500));
  const cursor = decodeCursor(opts && opts.cursor);
  const params = [uid, String(chapterId), limit + 1];
  let cursorClause = '';
  if (cursor) {
    params.push(cursor[0], cursor[1]);
    cursorClause = 'AND (sort_order, id) > ($4::bigint, $5::bigint)';
  }
  const r = await pool.query(
    `SELECT id, qid, chapter_id, sort_order, payload, answer, version, deleted_at
     FROM user_bank_questions
     WHERE user_id = $1 AND chapter_id = $2 AND deleted_at IS NULL
       ${cursorClause}
     ORDER BY sort_order, id LIMIT $3`,
    params
  );
  return pageRows(r.rows, limit, mapQuestion);
}

async function listRounds(userId, chapterId, opts) {
  const uid = Number(userId);
  await ensureBankInitialized(uid);
  const limit = Math.max(1, Math.min(500, Number(opts && opts.limit) || 50));
  const cursor = decodeCursor(opts && opts.cursor);
  const params = [uid, String(chapterId), limit + 1];
  let cursorClause = '';
  if (cursor) {
    params.push(cursor[0], cursor[1]);
    cursorClause = 'AND (sort_order, id) > ($4::bigint, $5::bigint)';
  }
  const r = await pool.query(
    `SELECT id, rid, chapter_id, sort_order, question_ids, user_answers, current_idx,
            meta, version, deleted_at
     FROM user_bank_rounds
     WHERE user_id = $1 AND chapter_id = $2 AND deleted_at IS NULL
       ${cursorClause}
     ORDER BY sort_order, id LIMIT $3`,
    params
  );
  return pageRows(r.rows, limit, mapRound);
}

/**
 * since 之后的增量变更（含删除墓碑）。变更超过上限时返回 reset=true，
 * 客户端改用分页全量恢复，避免服务端一次返回无限大的变更集。
 */
async function listChanges(userId, since, opts) {
  const uid = Number(userId);
  await ensureBankInitialized(uid);
  const meta = await bankMeta(uid);
  const rev = Number(meta.rev || 1);
  const sinceN = Math.max(0, Math.floor(Number(since) || 0));
  if (sinceN > rev) return { rev, reset: true, questions: [], rounds: [] };
  if (sinceN === rev) return { rev, reset: false, questions: [], rounds: [] };
  const limit = Math.max(1, Math.min(1000, Number(opts && opts.limit) || 500));
  const q = await pool.query(
    `SELECT qid, chapter_id, sort_order, payload, answer, version, deleted_at
     FROM user_bank_questions
     WHERE user_id = $1 AND version > $2 ORDER BY version, id LIMIT $3`,
    [uid, sinceN, limit + 1]
  );
  const r = await pool.query(
    `SELECT rid, chapter_id, sort_order, question_ids, user_answers, current_idx,
            meta, version, deleted_at
     FROM user_bank_rounds
     WHERE user_id = $1 AND version > $2 ORDER BY version, id LIMIT $3`,
    [uid, sinceN, limit + 1]
  );
  if (q.rows.length > limit || r.rows.length > limit) {
    return { rev, reset: true, questions: [], rounds: [] };
  }
  const questions = q.rows.map((row) => {
    const out = mapQuestion(row);
    if (out.deleted) out.payload = {};
    return out;
  });
  const rounds = r.rows.map((row) => {
    const out = mapRound(row);
    if (out.deleted) {
      out.questionIds = [];
      out.userAnswers = [];
      out.meta = {};
    }
    return out;
  });
  // 单页变更也有响应大小上限；超限时客户端应走分页全量恢复。
  if (mappedBytes(questions) + mappedBytes(rounds) > BANK_LIMITS.maxPageBytes) {
    return { rev, reset: true, questions: [], rounds: [] };
  }
  return { rev, reset: false, questions, rounds };
}

function cleanQuestionPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  const clean = { ...payload };
  delete clean._qid;
  delete clean._rid;
  return clean;
}

function arrayBytes(v) {
  try { return Buffer.byteLength(JSON.stringify(v), 'utf8'); } catch (e) { return Infinity; }
}

async function nextSortOrder(client, table, userId, chapterId) {
  const r = await client.query(
    `SELECT COALESCE(MAX(sort_order), -1) + 1 AS next
       FROM ${table} WHERE user_id = $1 AND chapter_id = $2`,
    [userId, chapterId]
  );
  return r.rows[0] ? r.rows[0].next : 0;
}

async function applyQuestionUpsert(client, uid, op, nextRev) {
  const qid = String(op.qid);
  const chapterId = String(op.chapterId);
  const payload = cleanQuestionPayload(op.payload);
  const bytes = arrayBytes(payload);
  if (bytes > BANK_LIMITS.maxQuestionBytes) {
    throw new ApiError(422, '单道题目超过容量上限', {
      code: 'BANK_QUESTION_TOO_LARGE',
      maxQuestionBytes: BANK_LIMITS.maxQuestionBytes,
    });
  }
  const existing = await client.query(
    `SELECT id, chapter_id, sort_order, deleted_at
       FROM user_bank_questions WHERE user_id = $1 AND qid = $2 FOR UPDATE`,
    [uid, qid]
  );
  const hasAnswer = Object.prototype.hasOwnProperty.call(op, 'answer');
  if (!existing.rows.length) {
    const sort = await nextSortOrder(client, 'user_bank_questions', uid, chapterId);
    await client.query(
      `INSERT INTO user_bank_questions
         (user_id, qid, chapter_id, sort_order, payload, answer, version, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW())`,
      [uid, qid, chapterId, sort, payload, hasAnswer ? normalizeAnswer(op.answer) : null, nextRev]
    );
    return;
  }
  const old = existing.rows[0];
  let sort = old.sort_order;
  if (old.deleted_at || old.chapter_id !== chapterId) {
    sort = await nextSortOrder(client, 'user_bank_questions', uid, chapterId);
  }
  await client.query(
    `UPDATE user_bank_questions
        SET chapter_id = $2, sort_order = $3, payload = $4,
            answer = CASE WHEN $5::boolean THEN $6::jsonb ELSE answer END,
            deleted_at = NULL, version = $7, updated_at = NOW()
      WHERE user_id = $1 AND qid = $8`,
    [uid, chapterId, sort, JSON.stringify(payload), hasAnswer, JSON.stringify(normalizeAnswer(op.answer)), nextRev, qid]
  );
}

async function applyQuestionAnswer(client, uid, op, nextRev) {
  const r = await client.query(
    `UPDATE user_bank_questions
        SET answer = $3::jsonb, version = $4, updated_at = NOW()
      WHERE user_id = $1 AND qid = $2 AND deleted_at IS NULL
      RETURNING qid`,
    [uid, String(op.qid), JSON.stringify(normalizeAnswer(op.answer)), nextRev]
  );
  if (!r.rows.length) throw new ApiError(422, '题目不存在，无法写入答案');
}

async function applyQuestionDelete(client, uid, op, nextRev) {
  const qid = String(op.qid);
  const cur = await client.query(
    `SELECT deleted_at FROM user_bank_questions
      WHERE user_id = $1 AND qid = $2 FOR UPDATE`,
    [uid, qid]
  );
  if (!cur.rows.length || cur.rows[0].deleted_at) return;

  // 轮次不保留孤儿题：删除题目时同步从所有轮次引用中移除（保持旧版“题库删除同步清轮次”语义）。
  const rounds = await client.query(
    `SELECT id, question_ids, user_answers, current_idx
       FROM user_bank_rounds
      WHERE user_id = $1 AND deleted_at IS NULL
        AND question_ids @> jsonb_build_array($2::text)`,
    [uid, qid]
  );
  for (const row of rounds.rows) {
    const qids = Array.isArray(row.question_ids) ? row.question_ids : [];
    const ans = Array.isArray(row.user_answers) ? row.user_answers : [];
    const nq = [];
    const na = [];
    for (let i = 0; i < qids.length; i++) {
      if (qids[i] === qid) continue;
      nq.push(qids[i]);
      na.push(ans[i] === undefined ? null : ans[i]);
    }
    if (nq.length === 0) {
      await client.query(
        `UPDATE user_bank_rounds
            SET deleted_at = NOW(), version = $3, updated_at = NOW()
          WHERE user_id = $1 AND id = $2`,
        [uid, row.id, nextRev]
      );
    } else {
      const ci = Math.max(0, Math.min(Number(row.current_idx) || 0, nq.length - 1));
      await client.query(
        `UPDATE user_bank_rounds
            SET question_ids = $3::jsonb, user_answers = $4::jsonb,
                current_idx = $5, version = $6, updated_at = NOW()
          WHERE user_id = $1 AND id = $2`,
        [uid, row.id, JSON.stringify(nq), JSON.stringify(na), ci, nextRev]
      );
    }
  }
  await client.query(
    `UPDATE user_bank_questions
        SET payload = '{}'::jsonb, answer = NULL, deleted_at = NOW(),
            version = $3, updated_at = NOW()
      WHERE user_id = $1 AND qid = $2`,
    [uid, qid, nextRev]
  );
}

async function applyRoundUpsert(client, uid, op, nextRev) {
  const rid = String(op.rid);
  const chapterId = String(op.chapterId);
  const questionIds = Array.isArray(op.questionIds) ? op.questionIds.map(String) : [];
  if (questionIds.length > BANK_LIMITS.maxRoundQuestions) {
    throw new ApiError(422, '单轮题目数量超过上限', {
      code: 'BANK_ROUND_TOO_LARGE',
      maxRoundQuestions: BANK_LIMITS.maxRoundQuestions,
    });
  }
  let answers = Array.isArray(op.userAnswers) ? op.userAnswers.slice() : [];
  answers = answers.slice(0, questionIds.length);
  while (answers.length < questionIds.length) answers.push(null);

  if (questionIds.length > 0) {
    const uniq = Array.from(new Set(questionIds));
    const found = await client.query(
      `SELECT qid FROM user_bank_questions
        WHERE user_id = $1 AND deleted_at IS NULL AND qid = ANY($2::text[])`,
      [uid, uniq]
    );
    const have = new Set(found.rows.map((x) => x.qid));
    const missing = uniq.find((qid) => !have.has(qid));
    if (missing) {
      throw new ApiError(422, '轮次引用了不存在的题目', {
        code: 'BANK_ROUND_QUESTION_MISSING',
        qid: missing,
      });
    }
  }

  const existing = await client.query(
    `SELECT id, chapter_id, sort_order, deleted_at
       FROM user_bank_rounds WHERE user_id = $1 AND rid = $2 FOR UPDATE`,
    [uid, rid]
  );
  const meta = (op.meta && typeof op.meta === 'object' && !Array.isArray(op.meta)) ? op.meta : {};
  const currentIdx = Math.max(0, Math.min(Number.isInteger(op.currentIdx) ? op.currentIdx : 0,
    Math.max(0, questionIds.length - 1)));
  if (!existing.rows.length) {
    const sort = await nextSortOrder(client, 'user_bank_rounds', uid, chapterId);
    await client.query(
      `INSERT INTO user_bank_rounds
         (user_id, rid, chapter_id, sort_order, question_ids, user_answers,
          current_idx, meta, version, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8::jsonb, $9, NOW(), NOW())`,
      [uid, rid, chapterId, sort, JSON.stringify(questionIds), JSON.stringify(answers),
        currentIdx, JSON.stringify(meta), nextRev]
    );
    return;
  }
  const old = existing.rows[0];
  const sort = (old.deleted_at || old.chapter_id !== chapterId)
    ? await nextSortOrder(client, 'user_bank_rounds', uid, chapterId)
    : old.sort_order;
  await client.query(
    `UPDATE user_bank_rounds
        SET chapter_id = $2, sort_order = $3, question_ids = $4::jsonb,
            user_answers = $5::jsonb, current_idx = $6, meta = $7::jsonb,
            deleted_at = NULL, version = $8, updated_at = NOW()
      WHERE user_id = $1 AND rid = $9`,
    [uid, chapterId, sort, JSON.stringify(questionIds), JSON.stringify(answers),
      currentIdx, JSON.stringify(meta), nextRev, rid]
  );
}

async function applyRoundDelete(client, uid, op, nextRev) {
  await client.query(
    `UPDATE user_bank_rounds
        SET deleted_at = NOW(), question_ids = '[]'::jsonb,
            user_answers = '[]'::jsonb, meta = '{}'::jsonb,
            version = $3, updated_at = NOW()
      WHERE user_id = $1 AND rid = $2 AND deleted_at IS NULL`,
    [uid, String(op.rid), nextRev]
  );
}

async function checkQuota(client, uid, allowOver) {
  const r = await client.query(
    `SELECT COUNT(*)::int AS cnt,
            COALESCE(SUM(octet_length(payload::text)), 0)::bigint AS bytes,
            COALESCE(SUM(octet_length(COALESCE(answer::text, 'null'))), 0)::bigint AS answer_bytes
       FROM user_bank_questions WHERE user_id = $1 AND deleted_at IS NULL`,
    [uid]
  );
  const rc = await client.query(
    `SELECT COUNT(*)::int AS cnt,
            COALESCE(SUM(octet_length(question_ids::text) + octet_length(user_answers::text)
              + octet_length(meta::text)), 0)::bigint AS bytes
       FROM user_bank_rounds WHERE user_id = $1 AND deleted_at IS NULL`,
    [uid]
  );
  const questionCount = Number(r.rows[0].cnt || 0);
  const questionBytes = Number(r.rows[0].bytes || 0);
  const answerBytes = Number(r.rows[0].answer_bytes || 0);
  const roundCount = Number(rc.rows[0].cnt || 0);
  const roundBytes = Number(rc.rows[0].bytes || 0);
  const usage = {
    questionCount,
    questionBytes,
    answerBytes,
    roundCount,
    roundBytes,
    usedBytes: questionBytes + answerBytes + roundBytes,
  };
  if (usage.questionCount > BANK_LIMITS.maxQuestions ||
      usage.usedBytes > BANK_LIMITS.maxBytes ||
      usage.roundCount > BANK_LIMITS.maxRounds) {
    // 删除类操作一定不会让用量变大：即使历史迁移数据已超过上限，也必须允许
    // 用户逐步删回限额以内，否则会陷入“超限 → 任何同步都失败 → 永远无法删”的死锁。
    if (!allowOver) throw bankLimitError(usage);
  }
  return usage;
}

/**
 * 批量应用题库增量操作。baseRev 与当前题库版本不符返回 409，
 * 由客户端拉增量后再提交，避免整库覆盖。
 */
async function applySync(userId, baseRev, ops) {
  const uid = Number(userId);
  await ensureBankInitialized(uid);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [BANK_LOCK_CLASS, uid]);
    const meta = await client.query(
      'SELECT rev FROM user_bank_meta WHERE user_id = $1 FOR UPDATE',
      [uid]
    );
    const currentRev = Number(meta.rows[0] ? meta.rows[0].rev : 1);
    if (Number(baseRev) !== currentRev) {
      throw new ApiError(409, '题库版本冲突', { current: { rev: currentRev } });
    }
    const list = Array.isArray(ops) ? ops : [];
    if (list.length === 0) {
      await client.query('COMMIT');
      return { rev: currentRev, applied: 0 };
    }
    const nextRev = currentRev + 1;
    for (const op of list) {
      if (!op || typeof op !== 'object') throw new ApiError(422, '题库操作格式不正确');
      switch (op.type) {
        case 'question.upsert':
          await applyQuestionUpsert(client, uid, op, nextRev);
          break;
        case 'question.answer':
          await applyQuestionAnswer(client, uid, op, nextRev);
          break;
        case 'question.delete':
          await applyQuestionDelete(client, uid, op, nextRev);
          break;
        case 'round.upsert':
          await applyRoundUpsert(client, uid, op, nextRev);
          break;
        case 'round.delete':
          await applyRoundDelete(client, uid, op, nextRev);
          break;
        default:
          throw new ApiError(422, '未知的题库操作类型');
      }
    }
    const onlyDeletes = list.every((op) => op.type === 'question.delete' || op.type === 'round.delete');
    const usage = await checkQuota(client, uid, onlyDeletes);
    await client.query(
      'UPDATE user_bank_meta SET rev = $2, updated_at = NOW() WHERE user_id = $1',
      [uid, nextRev]
    );
    await client.query('COMMIT');
    return { rev: nextRev, applied: list.length, usage };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw e;
  } finally {
    client.release();
  }
}

module.exports = {
  ensureBankInitialized,
  getOverview,
  listQuestions,
  listRounds,
  listChanges,
  applySync,
};
