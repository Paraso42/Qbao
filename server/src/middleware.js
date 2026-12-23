'use strict';

// 所有登录判断以数据库中的会话与用户当前状态为准。这里没有进程内
// 黑名单、封禁缓存，也没有从凭证里取出的角色。
const sessionService = require('./services/sessionService');

function bearerToken(req) {
  const header = req.headers.authorization || '';
  if (header.indexOf('Bearer ') !== 0) return '';
  return header.slice(7).trim();
}

async function requireAuth(req, res, next) {
  if (req.auth && req.userId) return next();
  const token = bearerToken(req);
  if (!token) return res.status(401).json({ error: '未登录' });

  let session;
  try {
    session = await sessionService.authenticateToken(token);
  } catch (e) {
    console.warn('[auth] session lookup failed:', e.message);
    return res.status(503).json({ error: '权限校验失败，请稍后再试' });
  }
  if (!session) return res.status(401).json({ error: '登录已失效，请重新登录' });
  if (session.is_banned) return res.status(403).json({ error: '账号已被封禁' });

  req.userId = Number(session.user_id);
  req.userRole = session.role === 'admin' ? 'admin' : 'user';
  req.sessionId = session.session_id;
  req.session = session;
  req.auth = true;
  // 活跃时间与闲置期限的顺带维护；不阻塞鉴权结果。
  sessionService.touchSession(session).catch(() => {});
  next();
}

// 公开入口的可选登录：只有有效、未撤销、未封禁的会话才会填 req.userId。
// 无效凭证按匿名继续，分享读取本身是公开能力。
async function optionalAuth(req, res, next) {
  const token = bearerToken(req);
  if (!token) return next();
  try {
    const session = await sessionService.authenticateToken(token);
    if (session && !session.is_banned) {
      req.userId = Number(session.user_id);
      req.userRole = session.role === 'admin' ? 'admin' : 'user';
      req.sessionId = session.session_id;
      req.session = session;
      req.auth = true;
      sessionService.touchSession(session).catch(() => {});
    }
  } catch (e) {
    console.warn('[auth] optional session lookup failed:', e.message);
  }
  next();
}

function requireAdmin(req, res, next) {
  requireAuth(req, res, (err) => {
    if (err) return next(err);
    if (req.userRole !== 'admin') {
      return res.status(403).json({ error: '需要管理员权限' });
    }
    next();
  });
}

function requireRecentAuth(attemptedAction) {
  return async function (req, res, next) {
    if (sessionService.hasRecentReauthentication(req.session)) return next();
    if (req.userRole === 'admin') {
      try {
        const { recordAdminAction } = require('./services/adminAuditService');
        const { pool } = require('./db');
        await recordAdminAction(pool, {
          actorId: req.userId,
          action: 'security.reauth_required',
          targetType: req.params && req.params.id ? 'user' : 'api',
          targetId: String((req.params && req.params.id) || (req.method + ' ' + req.path)).slice(0, 200),
          detail: { attempted: String(attemptedAction || '').slice(0, 80), method: req.method, path: req.path },
        });
      } catch (e) {
        console.warn('[audit] reauth denial not recorded:', e.message);
      }
    }
    return res.status(403).json({
      error: '需要重新验证当前密码',
      code: 'reauth_required',
    });
  };
}

// 默认拒绝：除显式登记的公开入口与媒体能力入口外，任何 /api/v1 请求都必须
// 先有登录会话。各业务处理器仍保留自己的 requireAuth（命中后直接复用已解析
// 的会话），但新路由即使忘了加，也不会因此变成匿名可访问。
const PUBLIC_API = [
  [/^\/api\/v1\/health$/, ['GET']],
  [/^\/api\/v1\/auth\/(login|register)$/, ['POST']],
  [/^\/api\/v1\/client-errors$/, ['POST']],
  [/^\/api\/v1\/notices$/, ['GET']],
  [/^\/api\/v1\/apps\/(manifest|download|stats)$/, ['GET']],
  [/^\/api\/v1\/desktop\/(manifest|latest|download|stats)$/, ['GET']],
  [/^\/api\/v1\/desktop\/update\/[^/]+\/latest\.yml$/, ['GET']],
  [/^\/api\/v1\/desktop\/update\/[^/]+\/[^/]+$/, ['GET']],
  [/^\/api\/v1\/share\/[^/]+$/, ['GET']],
  [/^\/api\/v1\/chat\/files\/[^/]+$/, ['GET']],
  [/^\/api\/v1\/issues\/images\/[^/]+$/, ['GET']],
];

function isPublicApi(req) {
  const method = req.method === 'HEAD' ? 'GET' : req.method;
  if (method === 'OPTIONS') return true;
  for (const [pattern, methods] of PUBLIC_API) {
    if (methods.includes(method) && pattern.test(req.path)) {
      // /share/my 是所有者列表，不是公开分享读取。
      if (req.path === '/api/v1/share/my') return false;
      return true;
    }
  }
  return false;
}

function requireApiSession(req, res, next) {
  if (!req.path || (req.path !== '/api/v1' && !req.path.startsWith('/api/v1/'))) return next();
  if (isPublicApi(req)) return next();
  requireAuth(req, res, next);
}

module.exports = {
  requireAuth,
  optionalAuth,
  requireAdmin,
  requireRecentAuth,
  requireApiSession,
  isPublicApi,
  bearerToken,
};
