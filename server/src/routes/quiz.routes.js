'use strict';

const { pool } = require('../db');
const { requireAuth } = require('../middleware');
const { asyncHandler, ApiError } = require('../lib/errorHandler');
const { validate } = require('../lib/validate');
const { postSessionSchema, listSessionsQuerySchema, idParamsSchema } = require('../schemas/quiz.schema');
const pointsService = require('../services/pointsService');

// 完成结算：按 objCorrect 增量发分（每日上限截断；失败不阻塞接口）
async function awardQuizPoints(userId, chapterId, stats) {
  try {
    return await pointsService.awardQuizCompletion(pool, userId, chapterId, stats);
  } catch (e) {
    console.warn('[points] quiz award failed:', e.message);
    return null;
  }
}

function formatSession(row) {
  return {
    id: row.id, chapterId: row.chapter_id, subjectId: row.subject_id,
    sessionName: row.session_name, status: row.status,
    questions: row.questions, userAnswers: row.user_answers,
    stats: row.stats, roundId: row.round_id || null,
    createdAt: row.created_at, updatedAt: row.updated_at
  };
}

module.exports = function (app) {
  // POST /api/v1/quiz/session — create or update answer session
  app.post('/api/v1/quiz/session', validate({ body: postSessionSchema }), requireAuth, asyncHandler(async (req, res) => {
    const { chapterId, subjectId, setId, roundId, sessionName, questions, userAnswers, stats, status } = req.body;
    const newStatus = status || 'in_progress';

    // 旧轮次的延迟同步不能覆盖新轮次的答题会话。只有当前轮可以写入/完成；
    // 不提供 roundId 的旧客户端保持原先行为（新客户端始终携带）。
    if (roundId) {
      const currentRes = await pool.query(
        'SELECT round_id FROM answer_sessions WHERE user_id = $1 AND chapter_id = $2 LIMIT 1',
        [req.userId, chapterId]
      );
      const currentRoundId = currentRes.rows[0] && currentRes.rows[0].round_id;
      if (currentRoundId && currentRoundId !== roundId) {
        throw new ApiError(409, '答题会话已切换到新的一轮，请刷新本章节后再继续', {
          code: 'SESSION_ROUND_MISMATCH',
          roundId: currentRoundId,
        });
      }
    }

    // 完成：找到 in_progress 会话并更新为 completed
    if (newStatus === 'completed') {
      const existingRes = await pool.query(
        'SELECT id, status FROM answer_sessions WHERE user_id = $1 AND chapter_id = $2 AND status = \'in_progress\'',
        [req.userId, chapterId]
      );
      if (existingRes.rows.length > 0) {
        const row = existingRes.rows[0];
        const updRes = await pool.query(
          'UPDATE answer_sessions SET status = \'completed\', questions = $1::jsonb, user_answers = $2::jsonb, stats = $3::jsonb, updated_at = NOW() WHERE id = $4 RETURNING id, chapter_id, subject_id, session_name, questions, user_answers, stats, status, created_at, updated_at',
          [JSON.stringify(questions || []), JSON.stringify(userAnswers || []), JSON.stringify(stats || {}), row.id]
        );
        const updSession = formatSession(updRes.rows[0]);
        const updAward = await awardQuizPoints(req.userId, chapterId, stats || updSession.stats);
        return res.json({
          session: updSession,
          pointsAwarded: updAward ? updAward.points : 0,
          balance: updAward && typeof updAward.balance === 'number' ? updAward.balance : null
        });
      }
      // 无 in_progress 会话可完成 — 直接以 completed 建
      const compResult = await pool.query(
        'INSERT INTO answer_sessions (user_id, chapter_id, subject_id, session_name, questions, user_answers, stats, status) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, \'completed\') ON CONFLICT (user_id, chapter_id) DO UPDATE SET subject_id = $3, session_name = $4, questions = $5::jsonb, user_answers = $6::jsonb, stats = $7::jsonb, status = \'completed\', updated_at = NOW() RETURNING *',
        [req.userId, chapterId, subjectId || null, sessionName || '',
         JSON.stringify(questions || []), JSON.stringify(userAnswers || []), JSON.stringify(stats || {})]
      );
      const compSession = formatSession(compResult.rows[0]);
      const compAward = await awardQuizPoints(req.userId, chapterId, stats || compSession.stats);
      return res.json({
        session: compSession,
        pointsAwarded: compAward ? compAward.points : 0,
        balance: compAward && typeof compAward.balance === 'number' ? compAward.balance : null
      });
    }

    // in_progress：拒绝凭空创建"空题"会话（防 K3：有未做完的假象却进不去答题界面）。
    // 已有 in_progress 会话时的空题更新属于合法中间态，放行。
    if (newStatus === 'in_progress' && (!questions || !Array.isArray(questions) || questions.length === 0)) {
      const exIn = await pool.query(
        "SELECT id FROM answer_sessions WHERE user_id = $1 AND chapter_id = $2 AND status = 'in_progress'",
        [req.userId, chapterId]
      );
      if (exIn.rows.length === 0) {
        throw new ApiError(422, '题目为空，无法开始答题');
      }
    }

    // in_progress：若已有 completed 会话，则将其重置为新一轮 in_progress
    const checkRes = await pool.query(
      'SELECT id, status FROM answer_sessions WHERE user_id = $1 AND chapter_id = $2 AND status = \'completed\'',
      [req.userId, chapterId]
    );
    if (checkRes.rows.length > 0) {
      const completedId = checkRes.rows[0].id;
      // 新一轮开始：清空上一轮已发放的答对快照。否则本轮答对 1 题、上轮曾答对 3 题时
      // awardQuizCompletion 会算成 -2 的增量而不再发分；重做同一章节也永不再奖励。
      await pool.query(
        'UPDATE answer_sessions SET status = \'in_progress\', session_name = $1, questions = $2::jsonb, user_answers = $3::jsonb, stats = $4::jsonb, subject_id = $5, points_awarded_stats = NULL, updated_at = NOW() WHERE id = $6',
        [sessionName || '', JSON.stringify(questions || []), JSON.stringify(userAnswers || []),
         JSON.stringify(stats || {}), subjectId || null, completedId]
      );
      const fres = await pool.query('SELECT * FROM answer_sessions WHERE id = $1', [completedId]);
      return res.json({ session: formatSession(fres.rows[0]) });
    }

    // 常规 upsert（user_id + chapter_id 唯一）
    const result = await pool.query(
      'INSERT INTO answer_sessions (user_id, chapter_id, subject_id, session_name, questions, user_answers, stats, status) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, \'in_progress\') ON CONFLICT (user_id, chapter_id) DO UPDATE SET subject_id = $3, session_name = $4, questions = $5::jsonb, user_answers = $6::jsonb, stats = $7::jsonb, status = \'in_progress\', updated_at = NOW() RETURNING *',
      [req.userId, chapterId, subjectId || null, sessionName || '',
       JSON.stringify(questions || []), JSON.stringify(userAnswers || []), JSON.stringify(stats || {})]
    );
    res.json({ session: formatSession(result.rows[0]) });
  }));

  // GET /api/v1/quiz/sessions — 当前用户的会话列表
  app.get('/api/v1/quiz/sessions', validate({ query: listSessionsQuerySchema }), requireAuth, asyncHandler(async (req, res) => {
    let sql = 'SELECT id, chapter_id, subject_id, session_name, status,'
      + ' jsonb_array_length(questions) AS question_count,'
      + ' COALESCE((SELECT COUNT(*) FROM jsonb_array_elements_text(user_answers) WHERE value != \'null\'), 0) AS answered_count,'
      + ' created_at, updated_at'
      + ' FROM answer_sessions WHERE user_id = $1';
    const params = [req.userId];

    if (req.query.status) {
      params.push(req.query.status);
      sql += ' AND status = $' + params.length;
    }
    sql += ' ORDER BY updated_at DESC';

    const result = await pool.query(sql, params);
    res.json({ sessions: result.rows.map(function (r) {
      return {
        id: r.id, chapterId: r.chapter_id, subjectId: r.subject_id,
        sessionName: r.session_name, status: r.status,
        questionCount: parseInt(r.question_count), answeredCount: parseInt(r.answered_count),
        createdAt: r.created_at, updatedAt: r.updated_at
      };
    })});
  }));

  // GET /api/v1/quiz/session/:id — 会话详情
  app.get('/api/v1/quiz/session/:id', validate({ params: idParamsSchema }), requireAuth, asyncHandler(async (req, res) => {
    const result = await pool.query(
      'SELECT * FROM answer_sessions WHERE id = $1 AND user_id = $2',
      [req.params.id, req.userId]
    );
    if (result.rows.length === 0) throw new ApiError(404, '会话不存在');
    res.json({ session: formatSession(result.rows[0]) });
  }));

  // DELETE /api/v1/quiz/session/:id
  app.delete('/api/v1/quiz/session/:id', validate({ params: idParamsSchema }), requireAuth, asyncHandler(async (req, res) => {
    const result = await pool.query(
      'DELETE FROM answer_sessions WHERE id = $1 AND user_id = $2 RETURNING id',
      [req.params.id, req.userId]
    );
    if (result.rows.length === 0) throw new ApiError(404, '会话不存在');
    res.json({ ok: true });
  }));
};