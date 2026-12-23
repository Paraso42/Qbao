'use strict';

const { pool } = require('../db');
const { requireAuth } = require('../middleware');
const { asyncHandler, ApiError } = require('../lib/errorHandler');
const { validate } = require('../lib/validate');
const { putDataSchema } = require('../schemas/data.schema');
const { sanitizeStateJson } = require('../lib/aiStateSanitizer');
const { hasBankFields, stripBankFields } = require('../lib/bankState');
const { ensureBankInitialized } = require('../services/bankService');

// v3.38 账号状态接口：只同步题库之外的状态。题库通过 /api/v1/bank。
// 与旧 /api/v1/data 并存，旧客户端仍可读写旧表（不自动获得新题库）。
function validRev(v) {
  return (typeof v === 'number' && Number.isInteger(v) && v > 0) ? v : null;
}

async function ensureAccountRow(userId) {
  await ensureBankInitialized(userId);
  const r = await pool.query(
    `INSERT INTO user_account_state (user_id, state_json)
     VALUES ($1, '{}'::jsonb)
     ON CONFLICT (user_id) DO NOTHING
     RETURNING user_id`,
    [userId]
  );
  return r.rows[0] || null;
}

async function getAccount(userId) {
  await ensureAccountRow(userId);
  const r = await pool.query(
    'SELECT state_json, synced_at, rev FROM user_account_state WHERE user_id = $1',
    [userId]
  );
  const row = r.rows[0];
  if (!row) return { state_json: {}, synced_at: null, rev: 1 };
  return { state_json: stripBankFields(sanitizeStateJson(row.state_json)), synced_at: row.synced_at, rev: row.rev };
}

module.exports = function (app) {
  app.get('/api/v1/account', requireAuth, asyncHandler(async (req, res) => {
    res.json(await getAccount(req.userId));
  }));

  app.get('/api/v1/account/rev', requireAuth, asyncHandler(async (req, res) => {
    await ensureAccountRow(req.userId);
    const r = await pool.query(
      'SELECT rev, synced_at FROM user_account_state WHERE user_id = $1',
      [req.userId]
    );
    if (!r.rows.length) return res.json({ rev: 1, synced_at: null });
    res.json({ rev: r.rows[0].rev, synced_at: r.rows[0].synced_at });
  }));

  app.put('/api/v1/account', requireAuth, validate({ body: putDataSchema }),
    asyncHandler(async (req, res) => {
      const state_json = sanitizeStateJson(req.body.state_json);
      if (hasBankFields(state_json)) {
        throw new ApiError(422, '题库数据必须通过题库接口同步（/api/v1/bank）', {
          code: 'BANK_FIELDS_IN_ACCOUNT',
        });
      }
      await ensureAccountRow(req.userId);
      const clientRev = validRev(req.body.rev);
      if (clientRev) {
        if (clientRev === 1) {
          const upsert = await pool.query(
            `INSERT INTO user_account_state (user_id, state_json, rev)
             VALUES ($1, $2, 1)
             ON CONFLICT (user_id) DO UPDATE
               SET state_json = EXCLUDED.state_json,
                   rev = user_account_state.rev + 1,
                   synced_at = NOW()
               WHERE user_account_state.rev = 1
             RETURNING rev`,
            [req.userId, state_json]
          );
          if (upsert.rows.length) return res.json({ ok: true, rev: upsert.rows[0].rev });
          const cur = await getAccount(req.userId);
          throw new ApiError(409, '账号数据版本冲突', { current: cur });
        }
        const upd = await pool.query(
          `UPDATE user_account_state
              SET state_json = $2, rev = rev + 1, synced_at = NOW()
            WHERE user_id = $1 AND rev = $3 RETURNING rev`,
          [req.userId, state_json, clientRev]
        );
        if (upd.rows.length) return res.json({ ok: true, rev: upd.rows[0].rev });
        const cur = await getAccount(req.userId);
        throw new ApiError(409, '账号数据版本冲突', { current: cur });
      }
      // 无 rev 只允许首次写入；已有数据必须带 rev。
      const hasRow = await pool.query('SELECT rev FROM user_account_state WHERE user_id = $1', [req.userId]);
      if (hasRow.rows.length) {
        const cur = await getAccount(req.userId);
        throw new ApiError(409, '账号数据版本冲突', { current: cur });
      }
      const ins = await pool.query(
        'INSERT INTO user_account_state (user_id, state_json) VALUES ($1, $2) RETURNING rev',
        [req.userId, state_json]
      );
      res.json({ ok: true, rev: ins.rows[0].rev });
    }));
};
