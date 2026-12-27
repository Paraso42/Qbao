'use strict';

// PGlite 真实 PostgreSQL 语义：验证任务完成时原子落轮、唯一来源、守卫与单活轮次。
const fs = require('node:fs');
const path = require('node:path');
const { materializeTaskRound, findUnfinishedRound } = require('../src/services/aiRoundService');

let db = null;

beforeAll(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  db = new PGlite();
  await db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY);
    CREATE TABLE answer_sessions (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      chapter_id VARCHAR(64) NOT NULL,
      session_name VARCHAR(256) NOT NULL DEFAULT '',
      questions JSONB NOT NULL DEFAULT '[]'::jsonb,
      user_answers JSONB NOT NULL DEFAULT '[]'::jsonb,
      stats JSONB NOT NULL DEFAULT '{}'::jsonb,
      status VARCHAR(16) NOT NULL DEFAULT 'in_progress',
      points_awarded_stats JSONB,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
      UNIQUE(user_id, chapter_id)
    );
    CREATE TABLE ai_tasks (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      chapter_id VARCHAR(64),
      status VARCHAR(16) NOT NULL DEFAULT 'queued',
      request_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      result_json JSONB,
      error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      started_at TIMESTAMPTZ,
      finished_at TIMESTAMPTZ
    );
  `);
  for (const file of ['024_user_bank.sql', '025_server_ai_rounds.sql']) {
    await db.exec(fs.readFileSync(path.join(__dirname, '../sql', file), 'utf8'));
  }
  await db.query('INSERT INTO users (id) VALUES (1)');
});

afterAll(async () => {
  if (db) await db.close();
});

async function insertTask(id, chapterId = 'c1') {
  await db.query(
    "INSERT INTO ai_tasks (id, user_id, chapter_id, status, started_at) VALUES ($1, 1, $2, 'running', NOW())",
    [id, chapterId]
  );
  const r = await db.query('SELECT * FROM ai_tasks WHERE id = $1', [id]);
  return r.rows[0];
}

const questions = [
  { question: 'Q1', type: 'single', options: ['A', 'B'], answer: 0 },
  { question: 'Q2', type: 'judge', options: ['正确', '错误'], answer: 1 },
];

async function inTransaction(fn) {
  await db.exec('BEGIN');
  try {
    const out = await fn();
    await db.exec('COMMIT');
    return out;
  } catch (e) {
    await db.exec('ROLLBACK');
    throw e;
  }
}

describe('服务端出题落轮（PGlite）', () => {
  it('完成一个任务只生成一轮，题目/轮次/会话同版本，重复调用不再生成', async () => {
    const task = await insertTask(1);
    const first = await inTransaction(() => materializeTaskRound(db, task, { questions }));
    expect(first).toEqual({ roundId: 'r_ai_1', questionCount: 2 });

    const again = await inTransaction(() => materializeTaskRound(db, task, { questions }));
    expect(again.roundId).toBe('r_ai_1');

    const rounds = await db.query('SELECT * FROM user_bank_rounds WHERE user_id = 1');
    expect(rounds.rows).toHaveLength(1);
    expect(rounds.rows[0].rid).toBe('r_ai_1');
    expect(rounds.rows[0].origin_ai_task_id).toBe(1);
    expect(rounds.rows[0].question_ids).toEqual(['q_ai_1_1', 'q_ai_1_2']);
    expect(rounds.rows[0].user_answers).toEqual([null, null]);
    expect(rounds.rows[0].version).toBe(2);

    const qs = await db.query('SELECT qid, version FROM user_bank_questions WHERE user_id = 1 ORDER BY sort_order');
    expect(qs.rows.map((q) => q.qid)).toEqual(['q_ai_1_1', 'q_ai_1_2']);
    expect(qs.rows.every((q) => q.version === 2)).toBe(true);

    const meta = await db.query('SELECT rev FROM user_bank_meta WHERE user_id = 1');
    expect(meta.rows[0].rev).toBe(2);

    const session = await db.query('SELECT * FROM answer_sessions WHERE user_id = 1 AND chapter_id = $1', ['c1']);
    expect(session.rows).toHaveLength(1);
    expect(session.rows[0].round_id).toBe('r_ai_1');
    expect(session.rows[0].status).toBe('in_progress');
  });

  it('未完成轮次阻止下一任务落轮；答完后第二任务生成新的独立轮次', async () => {
    const task2 = await insertTask(2);
    await expect(inTransaction(() => materializeTaskRound(db, task2, { questions }))).rejects.toThrow('未做完');

    // 第一轮全部答完后才放行；第二轮生成独立 qid/rid，不动第一轮。
    await db.query(
      "UPDATE user_bank_rounds SET user_answers = '[0,1]'::jsonb WHERE user_id = 1 AND rid = 'r_ai_1'"
    );
    const second = await inTransaction(() => materializeTaskRound(db, task2, { questions }));
    expect(second.roundId).toBe('r_ai_2');

    const rounds = await db.query('SELECT rid, user_answers FROM user_bank_rounds WHERE user_id = 1 ORDER BY sort_order');
    expect(rounds.rows.map((r) => r.rid)).toEqual(['r_ai_1', 'r_ai_2']);
    expect(rounds.rows[0].user_answers).toEqual([0, 1]);
    expect(rounds.rows[1].user_answers).toEqual([null, null]);
  });

  it('守卫按轮次判断：空轮跳过、_finalized 跳过、其余未答阻塞', async () => {
    await db.query("UPDATE user_bank_rounds SET meta = '{\"_finalized\":true}'::jsonb WHERE user_id = 1 AND rid = 'r_ai_2'");
    await expect(findUnfinishedRound(db, 1, 'c1')).resolves.toBeNull();

    await db.query(
      "INSERT INTO user_bank_rounds (user_id, rid, chapter_id, sort_order, question_ids, user_answers, version) VALUES (1, 'r_empty', 'c1', 99, '[]', '[]', 3)"
    );
    await expect(findUnfinishedRound(db, 1, 'c1')).resolves.toBeNull();

    await db.query(
      "INSERT INTO user_bank_rounds (user_id, rid, chapter_id, sort_order, question_ids, user_answers, version) VALUES (1, 'r_open', 'c1', 100, '[\"qx\"]', '[null]', 3)"
    );
    await expect(findUnfinishedRound(db, 1, 'c1')).resolves.toMatchObject({ rid: 'r_open', answered: 0, total: 1 });
  });
});
