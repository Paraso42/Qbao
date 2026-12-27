'use strict';

// 出题任务与服务端题目轮次的唯一连接点。
// 一个 AI 任务最多生成一轮题目；轮次由服务端在任务完成事务内创建，
// 客户端只同步题库，不再拥有“导入出题结果”的权限。

function normalizedAnswer(value) {
  return value === undefined ? null : value;
}

function answeredCount(questionIds, userAnswers) {
  const answers = Array.isArray(userAnswers) ? userAnswers : [];
  let answered = 0;
  for (let i = 0; i < (questionIds || []).length; i++) {
    const value = answers[i];
    if (value !== undefined && value !== null && value !== -1) answered++;
  }
  return answered;
}

// 服务端真实轮次是出题守卫的唯一来源。已完成或用户明确结束的轮次不阻塞下一轮。
async function findUnfinishedRound(db, userId, chapterId) {
  if (!chapterId) return null;
  const result = await db.query(
    `SELECT rid, question_ids, user_answers, meta
       FROM user_bank_rounds
      WHERE user_id = $1 AND chapter_id = $2 AND deleted_at IS NULL
      ORDER BY sort_order DESC, id DESC`,
    [userId, chapterId]
  );
  for (const row of result.rows || []) {
    const ids = Array.isArray(row.question_ids) ? row.question_ids : [];
    if (ids.length === 0) continue;
    const meta = row.meta && typeof row.meta === 'object' ? row.meta : {};
    if (meta._finalized === true) continue;
    const answered = answeredCount(ids, row.user_answers);
    if (answered < ids.length) return { rid: row.rid, answered, total: ids.length };
  }
  return null;
}

function unfinishedRoundMessage(round) {
  const detail = round && round.total
    ? '（已答 ' + round.answered + '/' + round.total + ' 题）'
    : '';
  return '本章节仍有未做完的题目' + detail + '，请先完成本轮答题';
}

// 在任务完成事务内把最终题目物化为一轮，并绑定 origin_ai_task_id。
// 调用方必须已持有任务行锁；本函数不提交事务。
async function materializeTaskRound(client, task, result) {
  const chapterId = task.chapter_id || null;
  const questions = Array.isArray(result && result.questions) ? result.questions : [];
  if (!chapterId) throw new Error('任务缺少章节，无法生成题目轮次');
  if (questions.length === 0) throw new Error('AI 未返回可保存的题目');

  // 与题库同步共用同一把 meta 行锁：守卫检查和本轮落库期间不会被另一端写入插队。
  let metaRow = await client.query(
    'SELECT rev FROM user_bank_meta WHERE user_id = $1 FOR UPDATE',
    [task.user_id]
  );
  if (!metaRow.rows.length) {
    await client.query(
      'INSERT INTO user_bank_meta (user_id, rev, initialized_at, updated_at) VALUES ($1, 1, NOW(), NOW())',
      [task.user_id]
    );
    metaRow = await client.query(
      'SELECT rev FROM user_bank_meta WHERE user_id = $1 FOR UPDATE',
      [task.user_id]
    );
  }
  const nextRev = Number((metaRow.rows[0] && metaRow.rows[0].rev) || 1) + 1;

  // 重放只返回已落地的那一轮；唯一来源绑定避免再次插入。
  const existingRound = await client.query(
    'SELECT rid FROM user_bank_rounds WHERE user_id = $1 AND origin_ai_task_id = $2 AND deleted_at IS NULL LIMIT 1',
    [task.user_id, task.id]
  );
  if (existingRound.rows[0]) {
    return { roundId: existingRound.rows[0].rid, questionCount: questions.length };
  }

  // 第二阶段守卫：任务开始后、落轮前，其他设备仍可能完成了另一轮或留下未完成轮次。
  const unfinished = await findUnfinishedRound(client, task.user_id, chapterId);
  if (unfinished) throw new Error(unfinishedRoundMessage(unfinished));

  const rid = 'r_ai_' + task.id;

  const qids = questions.map((_, i) => 'q_ai_' + task.id + '_' + (i + 1));
  const qSort = await client.query(
    'SELECT COALESCE(MAX(sort_order), -1)::bigint AS m FROM user_bank_questions WHERE user_id = $1 AND chapter_id = $2',
    [task.user_id, chapterId]
  );
  let nextQuestionSort = Number(qSort.rows[0] && qSort.rows[0].m || -1) + 1;
  for (let i = 0; i < questions.length; i++) {
    await client.query(
      `INSERT INTO user_bank_questions
         (user_id, qid, chapter_id, sort_order, payload, answer, version, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, NULL, $6, NOW(), NOW())
       ON CONFLICT (user_id, qid) DO NOTHING`,
      [task.user_id, qids[i], chapterId, nextQuestionSort++, JSON.stringify(questions[i] || {}), nextRev]
    );
  }

  const rSort = await client.query(
    'SELECT COALESCE(MAX(sort_order), -1)::bigint AS m FROM user_bank_rounds WHERE user_id = $1 AND chapter_id = $2',
    [task.user_id, chapterId]
  );
  const roundSort = Number(rSort.rows[0] && rSort.rows[0].m || -1) + 1;
  // 先保留原始结果在任务表供审计；对客户端的响应不包含可导入的题目正文。
  const meta = {
    _createdAt: Date.now(),
    _source: 'ai_task',
    _aiTaskId: task.id,
  };
  const answers = questions.map(() => null);
  await client.query(
    `INSERT INTO user_bank_rounds
       (user_id, rid, chapter_id, sort_order, question_ids, user_answers,
        current_idx, meta, version, created_at, updated_at, origin_ai_task_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, 0, $7::jsonb, $8, NOW(), NOW(), $9)
     ON CONFLICT (user_id, rid) DO NOTHING`,
    [task.user_id, rid, chapterId, roundSort, JSON.stringify(qids), JSON.stringify(answers), JSON.stringify(meta), nextRev, task.id]
  );

  // 保留兼容的“当前答题会话”供积分结算读取；它不再是轮次选择或出题守卫的来源。
  const questionsForSession = questions;
  await client.query(
    `INSERT INTO answer_sessions
       (user_id, chapter_id, session_name, questions, user_answers, stats, status, round_id, updated_at)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, '{}'::jsonb, 'in_progress', $6, NOW())
     ON CONFLICT (user_id, chapter_id) DO UPDATE
       SET session_name = EXCLUDED.session_name,
           questions = EXCLUDED.questions,
           user_answers = EXCLUDED.user_answers,
           stats = '{}'::jsonb,
           status = 'in_progress',
           points_awarded_stats = NULL,
           round_id = EXCLUDED.round_id,
           updated_at = NOW()`,
    [task.user_id, chapterId, 'AI 出题 · ' + questionsForSession.length + ' 题',
      JSON.stringify(questionsForSession), JSON.stringify(answers), rid]
  );

  await client.query(
    'UPDATE user_bank_meta SET rev = $2, updated_at = NOW() WHERE user_id = $1',
    [task.user_id, nextRev]
  );

  return { roundId: rid, questionCount: questions.length };
}

module.exports = {
  findUnfinishedRound,
  unfinishedRoundMessage,
  materializeTaskRound,
};
