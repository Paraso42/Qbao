'use strict';

const { pool } = require('../db');
const { hashPassword, comparePassword, needsRehash, verifyDummy, isAdminUsername } = require('../auth');
const sessionService = require('../services/sessionService');
const loginGuard = require('../services/loginGuard');
const { requireAuth } = require('../middleware');
const { asyncHandler, ApiError } = require('../lib/errorHandler');
const { validate } = require('../lib/validate');
const { registerSchema, loginSchema, reauthSchema } = require('../schemas/auth.schema');
const pointsService = require('../services/pointsService');
const { recordAdminAction } = require('../services/adminAuditService');
const runtime = require('../config/runtime');

function userToObj(row) {
  return {
    id: row.id, username: row.username,
    displayName: row.display_name, role: row.role,
    avatarUrl: row.avatar_url || null,
    storagePoints: parseInt(row.storage_points) || 0
  };
}

function throttleResponse(res, retryAfterMs) {
  res.set('Retry-After', String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
  return res.status(429).json({ error: '登录尝试过于频繁，请稍后再试' });
}

module.exports = function (app) {
  // POST /api/v1/auth/register
  app.post('/api/v1/auth/register', validate({ body: registerSchema }), asyncHandler(async (req, res) => {
    const { username, password, displayName } = req.body;
    let role = 'user';
    if (runtime.autoAdminEnabled()) {
      role = 'admin';
    } else {
      const adminResult = await pool.query("SELECT 1 FROM users WHERE role = 'admin' LIMIT 1");
      role = (adminResult.rows.length === 0 && isAdminUsername(username)) ? 'admin' : 'user';
    }
    const hash = await hashPassword(password);
    const name = (displayName || username).trim();
    let result;
    try {
      result = await pool.query(
        'INSERT INTO users (username, password_hash, display_name, role) VALUES ($1, $2, $3, $4) RETURNING id, username, display_name, role, avatar_url, storage_points',
        [username, hash, name, role]
      );
    } catch (e) {
      if (e.code === '23505') throw new ApiError(409, '用户名已存在');
      throw e;
    }
    const user = result.rows[0];
    const session = await sessionService.createSession(user.id);
    pointsService.awardSignupBonus(pool, user.id).catch((e) => console.warn('[points] signup bonus failed:', e.message));
    res.json({ user: userToObj(user), token: session.token, expiresAt: session.expiresAt });
  }));

  // POST /api/v1/auth/login
  app.post('/api/v1/auth/login', validate({ body: loginSchema }), asyncHandler(async (req, res) => {
    const { username, password } = req.body;
    const ip = req.ip || '';
    const blocked = await loginGuard.checkLoginThrottle(username, ip);
    if (blocked.blocked) return throttleResponse(res, blocked.retryAfterMs);

    const result = await pool.query('SELECT * FROM users WHERE username = $1', [username]);
    const user = result.rows[0];
    if (!user) {
      await verifyDummy(password);
      try { await loginGuard.recordLoginFailure(username, ip); } catch (e) {
        console.warn('[auth] failure counter unavailable:', e.message);
      }
      throw new ApiError(401, '用户名或密码错误');
    }

    let ok = false;
    try { ok = await comparePassword(password, user.password_hash); } catch (e) {
      console.warn('[auth] password compare failed:', e.message);
    }
    if (!ok) {
      try { await loginGuard.recordLoginFailure(username, ip); } catch (e) {
        console.warn('[auth] failure counter unavailable:', e.message);
      }
      throw new ApiError(401, '用户名或密码错误');
    }
    if (user.is_banned) throw new ApiError(403, '账号已被封禁');

    if (needsRehash(user.password_hash)) {
      try {
        const upgraded = await hashPassword(password);
        await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [upgraded, user.id]);
      } catch (e) {
        // 算法升级失败不阻止已验证的用户登录，旧哈希仍能工作；下一次会再尝试。
        console.warn('[auth] password hash upgrade failed:', e.message);
      }
    }
    await loginGuard.clearLoginFailures(username, ip);
    await pool.query('UPDATE users SET last_login_at = NOW() WHERE id = $1', [user.id]);
    pointsService.awardDailyLoginIfNewDay(pool, user.id).catch((e) => console.warn('[points] daily login bonus failed:', e.message));
    const session = await sessionService.createSession(user.id);
    res.json({ user: userToObj(user), token: session.token, expiresAt: session.expiresAt });
  }));

  // POST /api/v1/auth/reauth — 用当前密码提升本会话的敏感操作时效。
  app.post('/api/v1/auth/reauth', validate({ body: reauthSchema }), requireAuth, asyncHandler(async (req, res) => {
    const ip = req.ip || '';
    const blocked = await loginGuard.checkLoginThrottle(req.userId + ':' + (req.sessionId || ''), ip);
    if (blocked.blocked) return throttleResponse(res, blocked.retryAfterMs);
    const r = await pool.query('SELECT password_hash, is_banned FROM users WHERE id = $1', [req.userId]);
    const user = r.rows[0];
    if (!user) throw new ApiError(401, '账号不存在或已失效');
    if (user.is_banned) throw new ApiError(403, '账号已被封禁');
    const ok = await comparePassword(req.body.password, user.password_hash);
    if (!ok) {
      try { await loginGuard.recordLoginFailure(req.userId + ':' + (req.sessionId || ''), ip); } catch (e) {
        console.warn('[auth] reauth counter unavailable:', e.message);
      }
      throw new ApiError(403, '当前密码错误', { code: 'password_incorrect' });
    }
    await loginGuard.clearLoginFailures(req.userId + ':' + (req.sessionId || ''), ip);
    await sessionService.markReauthenticated(req.sessionId);
    try {
      await recordAdminAction(pool, {
        actorId: req.userId,
        action: 'auth.reauthenticated',
        targetType: 'user',
        targetId: String(req.userId),
        detail: { session: String(req.sessionId || '').slice(0, 64) },
      });
    } catch (e) {
      console.warn('[audit] reauth not recorded:', e.message);
    }
    res.json({ ok: true, reauthenticated: true });
  }));

  // POST /api/v1/auth/logout — 只撤销当前登录会话，重复调用也安全。
  app.post('/api/v1/auth/logout', requireAuth, asyncHandler(async (req, res) => {
    await sessionService.revokeSession(req.sessionId, 'logout');
    res.status(204).end();
  }));

  // POST /api/v1/auth/logout-all — 撤销该用户的全部会话（含当前会话）。
  app.post('/api/v1/auth/logout-all', requireAuth, asyncHandler(async (req, res) => {
    await sessionService.revokeAllUserSessions(req.userId, 'logout_all');
    res.status(204).end();
  }));

  // GET /api/v1/auth/me
  app.get('/api/v1/auth/me', requireAuth, asyncHandler(async (req, res) => {
    const result = await pool.query(
      'SELECT id, username, display_name, role, created_at, avatar_url, last_login_at, last_active_at, storage_points FROM users WHERE id = $1',
      [req.userId]
    );
    if (result.rows.length === 0) throw new ApiError(404, '用户不存在');
    const u = result.rows[0];
    res.json({
      id: u.id, username: u.username, displayName: u.display_name,
      role: u.role, createdAt: u.created_at,
      avatarUrl: u.avatar_url || null,
      lastLoginAt: u.last_login_at, lastActiveAt: u.last_active_at,
      storagePoints: parseInt(u.storage_points) || 0
    });
  }));
};
