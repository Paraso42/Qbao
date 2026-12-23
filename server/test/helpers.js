'use strict';

const crypto = require('crypto');
const { pool } = require('../src/db');

// 测试专用会话登记表。生产鉴权查询数据库；假连接池在测试中把带会话注释的
// 查询指向这里，避免每个最小化路由用例都要维护一整张会话表。
const testSessions = new Map();

function issueTestSession(userId, role, opts) {
  const options = opts || {};
  const token = 'qbs_' + crypto.randomBytes(32).toString('base64url');
  const session = {
    session_id: options.sessionId || crypto.randomUUID(),
    user_id: Number(userId),
    role: role || 'user',
    is_banned: !!options.banned,
    expires_at: new Date(Date.now() + 30 * 86400000),
    idle_expires_at: new Date(Date.now() + 14 * 86400000),
    last_seen_at: new Date(),
    reauthenticated_until: new Date(Date.now() + (options.reauthenticated === false ? -1000 : 10 * 60000)),
    revoked: !!options.revoked,
  };
  const tokenHash = crypto.createHash('sha256').update(token, 'utf8').digest('hex');
  testSessions.set(tokenHash, session);
  return { token, sessionId: session.session_id, session, tokenHash };
}

function issueTestToken(userId, role, opts) {
  return issueTestSession(userId, role, opts).token;
}

function testSession(token) {
  const tokenHash = crypto.createHash('sha256').update(String(token || ''), 'utf8').digest('hex');
  return testSessions.get(tokenHash) || null;
}

function revokeTestSession(token, reason) {
  const s = testSession(token);
  if (s) { s.revoked = true; s.revoked_reason = reason || 'test'; }
}

function resetTestSessions() {
  testSessions.clear();
}

// 用可控假查询替换连接池查询（测试不触真实数据库）。
// matchers: [正则, handler(sql, params)][]，按顺序匹配；无匹配返回空结果。
// 登录会话与媒体会话查询由测试会话登记表自动应答，其余查询走 matchers。
function respondTestSessionQuery(sql, params) {
  if (/INSERT INTO user_sessions/.test(sql)) {
    const s = {
      session_id: params[0],
      user_id: Number(params[1]),
      role: 'user',
      is_banned: false,
      expires_at: new Date(params[3]),
      idle_expires_at: new Date(params[4]),
      last_seen_at: new Date(),
      reauthenticated_until: new Date(Date.now() + Number(params[5] || 0)),
      revoked: false,
    };
    testSessions.set(String(params[2]), s);
    return { rows: [], rowCount: 1 };
  }
  if (/UPDATE user_sessions[\s\S]*SET revoked_at = NOW\(\), revoked_reason = \$2[\s\S]*WHERE id = \$1/.test(sql)) {
    for (const s of testSessions.values()) {
      if (s.session_id === params[0]) { s.revoked = true; s.revoked_reason = params[1]; }
    }
    return { rows: [], rowCount: 1 };
  }
  if (/UPDATE user_sessions[\s\S]*SET revoked_at = NOW\(\), revoked_reason = \$3[\s\S]*WHERE user_id = \$1 AND id <> \$2/.test(sql)) {
    for (const s of testSessions.values()) {
      if (s.user_id === Number(params[0]) && s.session_id !== params[1]) { s.revoked = true; s.revoked_reason = params[2]; }
    }
    return { rows: [], rowCount: 1 };
  }
  if (/UPDATE user_sessions[\s\S]*SET revoked_at = NOW\(\), revoked_reason = \$2[\s\S]*WHERE user_id = \$1/.test(sql)) {
    for (const s of testSessions.values()) {
      if (s.user_id === Number(params[0])) { s.revoked = true; s.revoked_reason = params[1]; }
    }
    return { rows: [], rowCount: 1 };
  }
  if (/UPDATE user_sessions[\s\S]*SET reauthenticated_until = LEAST/.test(sql)) {
    for (const s of testSessions.values()) {
      if (s.session_id === params[0]) s.reauthenticated_until = new Date(Date.now() + Number(params[1] || 0));
    }
    return { rows: [], rowCount: 1 };
  }
  if (/\/\* qbao-auth-session \*\//.test(sql)) {
    const s = testSessions.get(String((params && params[0]) || ''));
    if (!s || s.revoked || s.expires_at.getTime() <= Date.now() || s.idle_expires_at.getTime() <= Date.now()) {
      return { rows: [] };
    }
    return { rows: [{
      session_id: s.session_id,
      user_id: s.user_id,
      expires_at: s.expires_at,
      idle_expires_at: s.idle_expires_at,
      last_seen_at: s.last_seen_at,
      reauthenticated_until: s.reauthenticated_until,
      role: s.role,
      is_banned: s.is_banned,
    }] };
  }
  if (/\/\* qbao-auth-media-session \*\//.test(sql)) {
    const wanted = String((params && params[0]) || '');
    for (const s of testSessions.values()) {
      if (s.session_id !== wanted || s.revoked || s.expires_at.getTime() <= Date.now() || s.idle_expires_at.getTime() <= Date.now()) continue;
      return { rows: [{
        session_id: s.session_id,
        user_id: s.user_id,
        expires_at: s.expires_at,
        idle_expires_at: s.idle_expires_at,
        reauthenticated_until: s.reauthenticated_until,
        role: s.role,
        is_banned: s.is_banned,
      }] };
    }
    return { rows: [] };
  }
  if (/UPDATE user_sessions[\s\S]*SET idle_expires_at = GREATEST/.test(sql)) {
    const s = [...testSessions.values()].find((x) => x.session_id === params[0]);
    if (s) s.last_seen_at = new Date();
    return { rows: [], rowCount: s ? 1 : 0 };
  }
  return null;
}

function installFakePool(matchers) {
  const fn = async (sql, params) => {
    const sessionResponse = respondTestSessionQuery(sql, params);
    if (sessionResponse) return sessionResponse;
    for (const [pattern, handler] of matchers) {
      if (pattern.test(sql)) return handler(sql, params);
    }
    return { rows: [] };
  };
  pool.query = fn;
  pool.connect = async () => ({
    query: async (sql, params = []) => {
      const s = String(sql).trim();
      if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(s)) return { rows: [] };
      if (/pg_advisory_xact_lock/.test(sql)) return { rows: [] };
      return fn(sql, params);
    },
    release: () => {},
  });
  return fn;
}

module.exports = {
  installFakePool,
  issueTestToken,
  issueTestSession,
  testSession,
  revokeTestSession,
  resetTestSessions,
  respondTestSessionQuery,
};
