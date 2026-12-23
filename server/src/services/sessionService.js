'use strict';

// 登录会话：数据库是撤销与否的唯一事实源。令牌明文只回给客户端一次，
// 数据库仅保存 SHA-256；任何角色或封禁判断都读当前 users 行。
const crypto = require('crypto');
const { pool } = require('../db');

const TOKEN_PREFIX = 'qbs_';
const TOKEN_RE = /^qbs_[A-Za-z0-9_-]{43}$/;
const ABSOLUTE_TTL_MS = 30 * 24 * 3600 * 1000;
const IDLE_TTL_MS = 14 * 24 * 3600 * 1000;
const REAUTH_WINDOW_MS = 10 * 60 * 1000;
const TOUCH_INTERVAL_MS = 5 * 60 * 1000;

const SESSION_AUTH_SQL = `/* qbao-auth-session */
  SELECT s.id AS session_id, s.user_id, s.expires_at, s.idle_expires_at,
         s.last_seen_at, s.reauthenticated_until, u.role, u.is_banned
    FROM user_sessions s
    JOIN users u ON u.id = s.user_id
   WHERE s.token_hash = $1 AND s.revoked_at IS NULL
     AND s.expires_at > NOW() AND s.idle_expires_at > NOW()`;

const SESSION_BY_ID_SQL = `/* qbao-auth-media-session */
  SELECT s.id AS session_id, s.user_id, s.expires_at, s.idle_expires_at,
         s.reauthenticated_until, u.role, u.is_banned
    FROM user_sessions s
    JOIN users u ON u.id = s.user_id
   WHERE s.id = $1 AND s.revoked_at IS NULL
     AND s.expires_at > NOW() AND s.idle_expires_at > NOW()`;

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}

function newToken() {
  return TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
}

async function createSession(userId) {
  const id = crypto.randomUUID();
  const token = newToken();
  const tokenHash = hashToken(token);
  const absolute = new Date(Date.now() + ABSOLUTE_TTL_MS);
  const idle = new Date(Date.now() + IDLE_TTL_MS);
  await pool.query(
    `INSERT INTO user_sessions
       (id, user_id, token_hash, expires_at, idle_expires_at, last_seen_at, reauthenticated_until)
     VALUES ($1, $2, $3, $4, $5, NOW(), NOW() + ($6::bigint * INTERVAL '1 millisecond'))`,
    [id, userId, tokenHash, absolute, idle, REAUTH_WINDOW_MS]
  );
  return { id, token, expiresAt: absolute, idleExpiresAt: idle };
}

async function authenticateToken(token) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
  const result = await pool.query(SESSION_AUTH_SQL, [hashToken(token)]);
  return result.rows[0] || null;
}

async function findActiveSessionById(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  const result = await pool.query(SESSION_BY_ID_SQL, [sessionId]);
  return result.rows[0] || null;
}

async function touchSession(session) {
  if (!session || !session.session_id) return;
  const last = session.last_seen_at ? new Date(session.last_seen_at).getTime() : 0;
  if (last && Date.now() - last < TOUCH_INTERVAL_MS) return;
  try {
    await pool.query(
      `UPDATE user_sessions
          SET idle_expires_at = GREATEST(idle_expires_at, NOW() + ($2::bigint * INTERVAL '1 millisecond')),
              last_seen_at = NOW()
        WHERE id = $1 AND revoked_at IS NULL
          AND expires_at > NOW() AND idle_expires_at > NOW()`,
      [session.session_id, IDLE_TTL_MS]
    );
  } catch (e) {
    // 活跃时间是顺手维护的；写失败不能把已经验证通过的请求变成失败。
    console.warn('[session] touch failed:', e.message);
  }
}

async function revokeSession(sessionId, reason) {
  if (!sessionId) return;
  await pool.query(
    'UPDATE user_sessions SET revoked_at = NOW(), revoked_reason = $2 WHERE id = $1 AND revoked_at IS NULL',
    [sessionId, reason || 'logout']
  );
}

async function revokeOtherSessions(userId, currentSessionId, reason, executor) {
  const db = executor || pool;
  await db.query(
    `UPDATE user_sessions SET revoked_at = NOW(), revoked_reason = $3
      WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL`,
    [userId, currentSessionId, reason || 'password_changed']
  );
}

async function revokeAllUserSessions(userId, reason, executor) {
  const db = executor || pool;
  await db.query(
    `UPDATE user_sessions SET revoked_at = NOW(), revoked_reason = $2
      WHERE user_id = $1 AND revoked_at IS NULL`,
    [userId, reason || 'account_security']
  );
}

async function markReauthenticated(sessionId) {
  await pool.query(
    `UPDATE user_sessions
        SET reauthenticated_until = LEAST(expires_at, NOW() + ($2::bigint * INTERVAL '1 millisecond'))
      WHERE id = $1 AND revoked_at IS NULL AND expires_at > NOW()`,
    [sessionId, REAUTH_WINDOW_MS]
  );
}

function hasRecentReauthentication(session) {
  if (!session || !session.reauthenticated_until) return false;
  return new Date(session.reauthenticated_until).getTime() > Date.now();
}

// 过期会话按批次清理。撤销记录也在这个宽限期后删除，不长期保留设备活动信息。
async function cleanupExpiredSessions(limit) {
  const n = Math.min(5000, Math.max(1, Number(limit) || 1000));
  await pool.query(
    `DELETE FROM user_sessions
      WHERE id IN (
        SELECT id FROM user_sessions
         WHERE expires_at < NOW() - INTERVAL '7 days'
            OR idle_expires_at < NOW() - INTERVAL '7 days'
            OR revoked_at < NOW() - INTERVAL '7 days'
         LIMIT $1
      )`,
    [n]
  );
}

module.exports = {
  createSession,
  authenticateToken,
  findActiveSessionById,
  touchSession,
  revokeSession,
  revokeOtherSessions,
  revokeAllUserSessions,
  markReauthenticated,
  hasRecentReauthentication,
  cleanupExpiredSessions,
  hashToken,
  TOKEN_PREFIX,
  TOKEN_RE,
  ABSOLUTE_TTL_MS,
  IDLE_TTL_MS,
  REAUTH_WINDOW_MS,
  TOUCH_INTERVAL_MS,
};
