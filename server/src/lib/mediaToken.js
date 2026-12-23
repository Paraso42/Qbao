'use strict';

// 媒体能力票据：绑定会话 ID、文件名和过期时间。签名只证明票据由本服务
// 签发；实际使用时还要查数据库确认会话仍有效、账号未封禁。票据不含登录令牌。
const crypto = require('crypto');
const { ApiError } = require('./errorHandler');
const sessionService = require('../services/sessionService');
const { deriveKey } = require('./keys');

const TTL_MS = 60 * 60 * 1000;
const BUCKET_MS = 30 * 60 * 1000;
const VERSION = 'v2';

function key() {
  return deriveKey('media-ticket-v1');
}

function signToken(filename, sessionId, ttlMs) {
  if (!filename || !sessionId) return '';
  const exp = ttlMs
    ? Date.now() + ttlMs
    : Math.floor(Date.now() / BUCKET_MS) * BUCKET_MS + TTL_MS + BUCKET_MS;
  const mac = crypto.createHmac('sha256', key())
    .update(VERSION + '|' + filename + '|' + sessionId + '|' + exp)
    .digest('base64url');
  return VERSION + '.' + exp + '.' + sessionId + '.' + mac;
}

function verifySignature(filename, token) {
  if (!filename || !token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== VERSION) return null;
  const exp = Number(parts[1]);
  const sessionId = parts[2];
  const mac = parts[3];
  if (!Number.isFinite(exp) || exp <= Date.now() || !sessionId) return null;
  if (!/^[A-Za-z0-9-]+$/.test(sessionId)) return null;
  const expect = crypto.createHmac('sha256', key())
    .update(VERSION + '|' + filename + '|' + sessionId + '|' + exp)
    .digest('base64url');
  const a = Buffer.from(mac);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return { sessionId, expiresAt: exp };
}

async function verifyToken(filename, token) {
  const parsed = verifySignature(filename, token);
  if (!parsed) return false;
  try {
    const session = await sessionService.findActiveSessionById(parsed.sessionId);
    return !!(session && !session.is_banned);
  } catch (_) {
    return false;
  }
}

function signUrl(url, sessionId) {
  if (typeof url !== 'string' || !url) return url;
  if (url.indexOf('/api/v1/chat/files/') !== 0 && url.indexOf('/api/v1/issues/images/') !== 0) return url;
  const name = url.slice(url.lastIndexOf('/') + 1);
  const t = signToken(name, sessionId);
  if (!t) return url;
  return url + (url.indexOf('?') === -1 ? '?' : '&') + 't=' + t;
}

async function requireAuthOrMediaToken(req, res, next) {
  const header = req.headers.authorization || '';
  if (header.indexOf('Bearer ') === 0) {
    return require('../middleware').requireAuth(req, res, next);
  }
  const parsed = verifySignature(req.params.filename, req.query && req.query.t);
  if (!parsed) return next(new ApiError(401, '请先登录'));
  let session;
  try {
    session = await sessionService.findActiveSessionById(parsed.sessionId);
  } catch (e) {
    return next(new ApiError(503, '权限校验失败，请稍后再试'));
  }
  if (!session || session.is_banned) return next(new ApiError(401, '媒体链接已失效'));
  req.userId = Number(session.user_id);
  req.userRole = session.role === 'admin' ? 'admin' : 'user';
  req.sessionId = session.session_id;
  req.session = session;
  req.auth = true;
  sessionService.touchSession(session).catch(() => {});
  next();
}

function sanitizeMediaUrl(url, sessionId) {
  if (typeof url !== 'string' || !url) return url;
  if (url.indexOf('/api/v1/chat/files/') !== 0 && url.indexOf('/api/v1/issues/images/') !== 0) return url;
  const q = url.indexOf('?');
  const clean = q === -1 ? url : url.slice(0, q);
  return signUrl(clean, sessionId);
}

function sanitizeMessageRows(rows, sessionId) {
  if (!Array.isArray(rows)) return rows;
  for (const m of rows) {
    if (!m || typeof m !== 'object') continue;
    if (Array.isArray(m.images)) m.images = m.images.map((url) => sanitizeMediaUrl(url, sessionId));
    if (m.file_info && typeof m.file_info === 'object' && m.file_info.url) {
      m.file_info = Object.assign({}, m.file_info, { url: sanitizeMediaUrl(m.file_info.url, sessionId) });
    }
  }
  return rows;
}

module.exports = {
  signToken,
  verifySignature,
  verifyToken,
  signUrl,
  sanitizeMediaUrl,
  sanitizeMessageRows,
  requireAuthOrMediaToken,
  TTL_MS,
  BUCKET_MS,
  VERSION,
};
