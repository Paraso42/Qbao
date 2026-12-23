'use strict';

// 登录失败计数：账号与来源分组，以及账号级累计。数据库保存的是带用途的
// HMAC 键；不落用户名、账号 ID 或 IP 明文。计数失败不能阻塞正常密码校验后的
// 成功登录判断，但数据库不可用时登录/下发凭证应当失败。
const crypto = require('crypto');
const { pool } = require('../db');
const { deriveKey } = require('../lib/keys');

const PAIR_WINDOW_MS = 15 * 60 * 1000;
const ACCOUNT_WINDOW_MS = 24 * 3600 * 1000;
const PAIR_SOFT = 5;
const PAIR_SOFT_LOCK_MS = 30 * 1000;
const PAIR_HARD = 10;
const PAIR_HARD_LOCK_MS = 5 * 60 * 1000;
const ACCOUNT_FAILURES = 50;
const ACCOUNT_LOCK_MS = 30 * 60 * 1000;

function keyFor(scope, value) {
  return crypto.createHmac('sha256', deriveKey('login-throttle-v1'))
    .update(scope + '\0' + value, 'utf8')
    .digest('hex');
}

function keysFor(username, ip) {
  // 用户名查询本身区分大小写与 Unicode 形式；限速键也保持原始标识，
  // 避免不同账号被合并计数而被用来锁死另一个账号。
  const identifier = String(username || '').trim();
  const source = String(ip || '');
  return {
    pair: keyFor('pair', identifier + '\0' + source),
    account: keyFor('account', identifier),
  };
}

function lockFor(scope, failures) {
  if (scope === 'pair') {
    if (failures >= PAIR_HARD) return PAIR_HARD_LOCK_MS;
    if (failures >= PAIR_SOFT) return PAIR_SOFT_LOCK_MS;
    return 0;
  }
  if (failures >= ACCOUNT_FAILURES) return ACCOUNT_LOCK_MS;
  return 0;
}

async function checkLoginThrottle(username, ip) {
  const { pair, account } = keysFor(username, ip);
  const result = await pool.query(
    `SELECT key_hash, failures, window_started_at, locked_until
       FROM login_attempts WHERE key_hash IN ($1, $2)`,
    [pair, account]
  );
  const byKey = new Map(result.rows.map((row) => [row.key_hash, row]));
  let retryAfterMs = 0;
  for (const key of [pair, account]) {
    const row = byKey.get(key);
    if (!row) continue;
    const lockedUntil = row.locked_until ? new Date(row.locked_until).getTime() : 0;
    if (lockedUntil > Date.now()) retryAfterMs = Math.max(retryAfterMs, lockedUntil - Date.now());
  }
  return { blocked: retryAfterMs > 0, retryAfterMs };
}

async function bump(key, windowMs, scope) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO login_attempts (key_hash) VALUES ($1)
       ON CONFLICT (key_hash) DO NOTHING`,
      [key]
    );
    const r = await client.query(
      'SELECT key_hash, failures, window_started_at, locked_until FROM login_attempts WHERE key_hash = $1 FOR UPDATE',
      [key]
    );
    const row = r.rows[0];
    const now = Date.now();
    const windowExpired = !row.window_started_at || now - new Date(row.window_started_at).getTime() >= windowMs;
    const failures = (windowExpired ? 0 : Number(row.failures) || 0) + 1;
    const lockMs = lockFor(scope, failures);
    const lockedUntil = lockMs ? new Date(now + lockMs) : null;
    await client.query(
      `UPDATE login_attempts
          SET failures = $2,
              window_started_at = CASE WHEN $3 THEN NOW() ELSE window_started_at END,
              locked_until = $4,
              updated_at = NOW()
        WHERE key_hash = $1`,
      [key, failures, windowExpired, lockedUntil]
    );
    await client.query('COMMIT');
    return lockedUntil;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw e;
  } finally {
    client.release();
  }
}

async function recordLoginFailure(username, ip) {
  const { pair, account } = keysFor(username, ip);
  const [pairLock, accountLock] = await Promise.all([
    bump(pair, PAIR_WINDOW_MS, 'pair'),
    bump(account, ACCOUNT_WINDOW_MS, 'account'),
  ]);
  const a = pairLock ? pairLock.getTime() : 0;
  const b = accountLock ? accountLock.getTime() : 0;
  return Math.max(a, b) > Date.now() ? Math.max(a, b) - Date.now() : 0;
}

async function clearLoginFailures(username, ip) {
  const { pair, account } = keysFor(username, ip);
  await pool.query('DELETE FROM login_attempts WHERE key_hash IN ($1, $2)', [pair, account]);
}

async function cleanupLoginAttempts() {
  await pool.query(
    `DELETE FROM login_attempts
      WHERE updated_at < NOW() - INTERVAL '2 days'
         OR (locked_until IS NOT NULL AND locked_until < NOW() - INTERVAL '2 days')`
  );
}

module.exports = {
  checkLoginThrottle,
  recordLoginFailure,
  clearLoginFailures,
  cleanupLoginAttempts,
  lockFor,
  keysFor,
  PAIR_SOFT,
  PAIR_HARD,
};
