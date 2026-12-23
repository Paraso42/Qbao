'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');
const { pool } = require('../db');
const { hashPassword, comparePassword, passwordPolicyError } = require('../auth');
const sessionService = require('../services/sessionService');
const loginGuard = require('../services/loginGuard');
const {
  requireAuth,
  requireAdmin,
  requireRecentAuth,
} = require('../middleware');
const { asyncHandler, ApiError } = require('../lib/errorHandler');
const { validate } = require('../lib/validate');
const {
  userIdParamsSchema,
  updateMeSchema,
  avatarBodySchema,
  adminListUsersQuerySchema,
  adminUpdateUserSchema,
  banUserSchema,
} = require('../schemas/users.schema');
const { recordAdminAction } = require('../services/adminAuditService');

const AVATAR_DIR = path.join(__dirname, '../../../uploads/avatars');
if (!fs.existsSync(AVATAR_DIR)) fs.mkdirSync(AVATAR_DIR, { recursive: true });
const MAX_AVATAR_BYTES = 1024 * 1024;
const MAX_AVATAR_DIMENSION = 4096;

function userRow(row) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    avatarUrl: row.avatar_url || null,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
    lastActiveAt: row.last_active_at,
    isOnline: !!(row.is_online),
    isBanned: row.is_banned,
    storagePoints: parseInt(row.storage_points) || 0,
  };
}

function parseStats(stateJson) {
  if (!stateJson) return { subjects: 0, chapters: 0, totalQuestions: 0 };
  try {
    const subjects = stateJson.subjects || {};
    const chapters = stateJson.chapters || {};
    let totalQuestions = 0;
    Object.values(chapters).forEach((chapter) => {
      if (chapter.questions && Array.isArray(chapter.questions)) {
        totalQuestions += chapter.questions.length;
      }
    });
    return { subjects: Object.keys(subjects).length, chapters: Object.keys(chapters).length, totalQuestions };
  } catch (_) {
    return { subjects: 0, chapters: 0, totalQuestions: 0 };
  }
}

// 头像不直接信任客户端文件：先限制解码体积和像素数，再按真实内容解码，
// 去掉动画与元数据后统一输出 webp，文件名随机且与用户 ID 不相关。
async function normalizeAvatarDataUrl(avatar) {
  if (typeof avatar !== 'string') throw new ApiError(422, '头像数据无效');
  const matches = avatar.match(/^data:image\/(jpeg|png|gif|webp);base64,([A-Za-z0-9+/=]+)$/);
  if (!matches) throw new ApiError(422, '头像必须是 jpeg/png/gif/webp 的 base64 图片');
  const buf = Buffer.from(matches[2], 'base64');
  if (buf.length === 0) throw new ApiError(422, '头像数据无效');
  if (buf.length > MAX_AVATAR_BYTES) throw new ApiError(422, '头像文件不能超过 1MB');
  try {
    const input = sharp(buf, { limitInputPixels: MAX_AVATAR_DIMENSION * MAX_AVATAR_DIMENSION, animated: false });
    const meta = await input.metadata();
    if (!['jpeg', 'png', 'gif', 'webp'].includes(meta.format)) throw new Error('unsupported image');
    if ((meta.width || 0) * (meta.height || 0) > MAX_AVATAR_DIMENSION * MAX_AVATAR_DIMENSION) throw new Error('image too large');
    if ((meta.pages || 1) > 1) throw new ApiError(422, '不支持动态头像，请上传静态图片');
    return await sharp(buf, { limitInputPixels: MAX_AVATAR_DIMENSION * MAX_AVATAR_DIMENSION, animated: false })
      .rotate()
      .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 85 })
      .toBuffer();
  } catch (e) {
    if (e instanceof ApiError) throw e;
    throw new ApiError(422, '头像图片无法解析');
  }
}

function localAvatarFile(avatarUrl) {
  if (typeof avatarUrl !== 'string' || !avatarUrl) return '';
  const clean = avatarUrl.split('?')[0];
  if (clean.indexOf('avatars/') !== 0) return '';
  const name = path.basename(clean);
  if (!/^[a-zA-Z0-9._-]+\.(webp|jpe?g|png|gif)$/i.test(name)) return '';
  return path.join(AVATAR_DIR, name);
}

function removeAvatarFile(avatarUrl) {
  const file = localAvatarFile(avatarUrl);
  if (file && file.startsWith(AVATAR_DIR + path.sep)) {
    try { fs.unlinkSync(file); } catch (_) {}
  }
}

module.exports = function (app) {
  app.get('/api/v1/users/me', requireAuth, asyncHandler(async (req, res) => {
    const r = await pool.query(
      `SELECT id, username, display_name, role, created_at, avatar_url,
              last_login_at, last_active_at, is_banned, storage_points
       FROM users WHERE id = $1`,
      [req.userId]
    );
    if (r.rows.length === 0) throw new ApiError(404, '用户不存在');

    const u = r.rows[0];
    res.json({
      id: u.id,
      username: u.username,
      displayName: u.display_name,
      role: u.role,
      createdAt: u.created_at,
      avatarUrl: u.avatar_url || null,
      lastLoginAt: u.last_login_at,
      lastActiveAt: u.last_active_at,
      isBanned: u.is_banned,
      storagePoints: parseInt(u.storage_points) || 0,
    });
  }));

  app.put('/api/v1/users/me', validate({ body: updateMeSchema }), requireAuth, asyncHandler(async (req, res) => {
    const { displayName, password, newPassword } = req.body;
    const updates = [];
    const params = [];
    let i = 0;
    const current = await pool.query('SELECT username, password_hash FROM users WHERE id = $1', [req.userId]);
    if (current.rows.length === 0) throw new ApiError(404, '用户不存在');
    const currentUser = current.rows[0];

    if (displayName !== undefined) {
      i++;
      updates.push('display_name = $' + i);
      params.push(displayName.trim());
    }

    let passwordChanged = false;
    if (newPassword) {
      if (!password) throw new ApiError(422, '请提供当前密码');
      const throttleName = 'self-password:' + req.userId;
      const blocked = await loginGuard.checkLoginThrottle(throttleName, req.ip || '');
      if (blocked.blocked) {
        res.set('Retry-After', String(Math.max(1, Math.ceil(blocked.retryAfterMs / 1000))));
        return res.status(429).json({ error: '尝试过于频繁，请稍后再试' });
      }
      const ok = await comparePassword(password, currentUser.password_hash);
      if (!ok) {
        try { await loginGuard.recordLoginFailure(throttleName, req.ip || ''); } catch (_) {}
        // 登录会话仍有效，只是这次敏感操作未获重新验证；不要用 401 让客户端误清登录态。
        throw new ApiError(403, '当前密码错误', { code: 'password_incorrect' });
      }
      await loginGuard.clearLoginFailures(throttleName, req.ip || '');
      const policyError = passwordPolicyError(newPassword, currentUser.username);
      if (policyError) throw new ApiError(422, policyError);
      i++;
      updates.push('password_hash = $' + i);
      params.push(await hashPassword(newPassword));
      passwordChanged = true;
    }

    if (updates.length === 0) throw new ApiError(422, '没有需要更新的字段');
    params.push(req.userId);

    let updated;
    if (passwordChanged) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await client.query(
          'UPDATE users SET ' + updates.join(', ') + ' WHERE id = $' + params.length + ' RETURNING id, username, display_name, role, avatar_url',
          params
        );
        if (result.rows.length === 0) throw new ApiError(404, '用户不存在');
        await sessionService.revokeOtherSessions(req.userId, req.sessionId, 'password_changed', client);
        await client.query('COMMIT');
        updated = result.rows[0];
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        throw e;
      } finally {
        client.release();
      }
      try { await sessionService.markReauthenticated(req.sessionId); } catch (_) {}
    } else {
      const result = await pool.query(
        'UPDATE users SET ' + updates.join(', ') + ' WHERE id = $' + params.length + ' RETURNING id, username, display_name, role, avatar_url',
        params
      );
      if (result.rows.length === 0) throw new ApiError(404, '用户不存在');
      updated = result.rows[0];
    }

    const u = updated;
    res.json({
      user: { id: u.id, username: u.username, displayName: u.display_name, role: u.role, avatarUrl: u.avatar_url || null },
    });
  }));

  app.put('/api/v1/users/me/avatar', validate({ body: avatarBodySchema }), requireAuth, asyncHandler(async (req, res) => {
    if (!Object.prototype.hasOwnProperty.call(req.body, 'avatar')) throw new ApiError(422, '缺少 avatar 字段');
    const avatar = req.body.avatar;
    let storedUrl = null;
    let newFile = '';

    if (avatar !== null && avatar !== '') {
      const normalized = await normalizeAvatarDataUrl(avatar);
      newFile = path.join(AVATAR_DIR, crypto.randomUUID() + '.webp');
      const temp = newFile + '.tmp';
      fs.writeFileSync(temp, normalized, { mode: 0o600 });
      fs.renameSync(temp, newFile);
      storedUrl = 'avatars/' + path.basename(newFile);
    }

    const before = await pool.query('SELECT avatar_url FROM users WHERE id = $1', [req.userId]);
    if (before.rows.length === 0) {
      if (newFile) removeAvatarFile(storedUrl);
      throw new ApiError(404, '用户不存在');
    }
    let result;
    try {
      result = await pool.query(
        'UPDATE users SET avatar_url = $1 WHERE id = $2 RETURNING id, avatar_url',
        [storedUrl, req.userId]
      );
      if (result.rows.length === 0) throw new ApiError(404, '用户不存在');
    } catch (e) {
      if (newFile) removeAvatarFile(storedUrl);
      throw e;
    }
    // 只有新值成功落库后才清理旧文件；旧值可能是历史 data/http URL，不碰外部资源。
    if (before.rows[0].avatar_url && before.rows[0].avatar_url !== storedUrl) removeAvatarFile(before.rows[0].avatar_url);
    res.json({ user: { id: result.rows[0].id, avatarUrl: result.rows[0].avatar_url || null } });
  }));

  app.patch('/api/v1/users/me/active', requireAuth, asyncHandler(async (req, res) => {
    await pool.query('UPDATE users SET last_active_at = NOW() WHERE id = $1', [req.userId]);
    res.json({ ok: true });
  }));

  app.get('/api/v1/users', validate({ query: adminListUsersQuerySchema }), requireAdmin, asyncHandler(async (req, res) => {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const offset = (page - 1) * limit;

    const where = [];
    const params = [];
    let pi = 0;

    if (req.query.role) { pi++; where.push('role = $' + pi); params.push(req.query.role); }
    if (req.query.banned !== undefined) { pi++; where.push('is_banned = $' + pi); params.push(req.query.banned === 'true'); }
    if (req.query.search) { pi++; where.push('(username ILIKE $' + pi + ' OR display_name ILIKE $' + pi + ')'); params.push('%' + req.query.search + '%'); }

    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const countR = await pool.query('SELECT COUNT(*) FROM users' + whereSql, params);
    const total = parseInt(countR.rows[0].count);

    const dataR = await pool.query(
      `SELECT id, username, display_name, role, created_at, avatar_url, last_login_at,
              last_active_at, is_banned, storage_points,
              (last_active_at > NOW() - INTERVAL '5 minutes') AS is_online
       FROM users${whereSql}
       ORDER BY created_at DESC
       LIMIT $${pi + 1} OFFSET $${pi + 2}`,
      params.concat([limit, offset])
    );

    res.json({ total, page, limit, users: dataR.rows.map(userRow) });
  }));

  app.get('/api/v1/users/stats', requireAdmin, asyncHandler(async (req, res) => {
    const r = await pool.query(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN role='admin' THEN 1 ELSE 0 END),0) AS adminCount,
              COALESCE(SUM(CASE WHEN role='user' THEN 1 ELSE 0 END),0) AS userCount,
              COALESCE(SUM(CASE WHEN is_banned THEN 1 ELSE 0 END),0) AS bannedCount,
              COALESCE(SUM(CASE WHEN last_active_at > NOW()-INTERVAL '5 minutes' THEN 1 ELSE 0 END),0) AS onlineNow,
              COALESCE(SUM(CASE WHEN last_login_at::date=CURRENT_DATE THEN 1 ELSE 0 END),0) AS todayLogins
       FROM users`
    );
    const row = r.rows[0];
    res.json({
      totalUsers: Number(row.total || 0),
      adminCount: Number(row.admincount || 0),
      userCount: Number(row.usercount || 0),
      bannedCount: Number(row.bannedcount || 0),
      onlineNow: Number(row.onlinenow || 0),
      todayLogins: Number(row.todaylogins || 0),
    });
  }));

  app.get('/api/v1/users/:id', validate({ params: userIdParamsSchema }), requireAdmin, asyncHandler(async (req, res) => {
    const uid = req.params.id;
    const ur = await pool.query(
      `SELECT id, username, display_name, role, created_at, avatar_url, last_login_at,
              last_active_at, is_banned, storage_points,
              (last_active_at > NOW()-INTERVAL '5 minutes') AS is_online
       FROM users WHERE id = $1`,
      [uid]
    );
    if (ur.rows.length === 0) throw new ApiError(404, '用户不存在');

    const [sr, shar, air, dr] = await Promise.all([
      pool.query('SELECT COUNT(*) AS c FROM backups WHERE user_id = $1', [uid]),
      pool.query('SELECT COUNT(*) AS c FROM shared_banks WHERE owner_id = $1', [uid]),
      pool.query('SELECT COUNT(*) AS c FROM ai_request_log WHERE user_id = $1', [uid]),
      pool.query('SELECT state_json FROM user_data WHERE user_id = $1', [uid]),
    ]);

    const stateStats = parseStats(dr.rows.length > 0 ? dr.rows[0].state_json : null);
    res.json({
      ...userRow(ur.rows[0]),
      stats: {
        ...stateStats,
        totalBackups: parseInt(sr.rows[0].c),
        totalShares: parseInt(shar.rows[0].c),
        totalAiRequests: parseInt(air.rows[0].c),
      },
    });
  }));

  app.put('/api/v1/users/:id', validate({ params: userIdParamsSchema, body: adminUpdateUserSchema }), requireAdmin, requireRecentAuth('user.update'), asyncHandler(async (req, res) => {
    const uid = req.params.id;
    const { displayName, role, password } = req.body;
    const isSelf = Number(uid) === req.userId;
    const client = await pool.connect();
    let updatedUser;
    try {
      await client.query('BEGIN');
      const tr = await client.query('SELECT id, username, role FROM users WHERE id = $1 FOR UPDATE', [uid]);
      if (tr.rows.length === 0) throw new ApiError(404, '用户不存在');
      const target = tr.rows[0];
      if (role !== undefined) {
        if (!isSelf) throw new ApiError(403, '用户角色仅能通过后台脚本调整（防管理台提权）');
        if (role !== 'user') throw new ApiError(403, '仅支持自行放弃管理员身份（role=user）');
      }
      if (password && target.role === 'admin' && !isSelf) {
        throw new ApiError(403, '不能重置管理员账号的密码（防管理员互害）');
      }
      if (password) {
        const policyError = passwordPolicyError(password, target.username);
        if (policyError) throw new ApiError(422, policyError);
      }

      const roleChanged = role !== undefined && role !== target.role;
      if (roleChanged) {
        const admins = await client.query("SELECT id FROM users WHERE role = 'admin' ORDER BY id FOR UPDATE");
        const hasOtherAdmin = admins.rows.some((row) => Number(row.id) !== Number(uid));
        if (!hasOtherAdmin) {
          throw new ApiError(409, '至少需要保留一名管理员，不能移除最后一位管理员');
        }
      }

      const updates = [];
      const params = [];
      let i = 0;
      if (displayName !== undefined) { i++; updates.push('display_name = $' + i); params.push(displayName.trim()); }
      if (role) { i++; updates.push('role = $' + i); params.push(role); }
      if (password) { i++; updates.push('password_hash = $' + i); params.push(await hashPassword(password)); }
      if (updates.length === 0) throw new ApiError(422, '没有需要更新的字段');

      params.push(uid);
      const result = await client.query(
        'UPDATE users SET ' + updates.join(', ') + ' WHERE id = $' + params.length + ' RETURNING id, username, display_name, role, avatar_url',
        params
      );
      if (result.rows.length === 0) throw new ApiError(404, '用户不存在');

      if (password || roleChanged) {
        await sessionService.revokeAllUserSessions(uid, password ? 'admin_password_reset' : 'role_changed', client);
      }
      if (displayName !== undefined) {
        await recordAdminAction(client, {
          actorId: req.userId,
          action: 'user.profile_update',
          targetType: 'user',
          targetId: String(uid),
          detail: { username: target.username, fields: ['displayName'] },
        });
      }
      if (password) {
        await recordAdminAction(client, {
          actorId: req.userId,
          action: 'user.password_reset',
          targetType: 'user',
          targetId: String(uid),
          detail: { username: target.username, sessionsRevoked: true },
        });
      }
      if (roleChanged) {
        await recordAdminAction(client, {
          actorId: req.userId,
          action: 'user.role_demote',
          targetType: 'user',
          targetId: String(uid),
          detail: { username: target.username, fromRole: target.role, toRole: role, sessionsRevoked: true },
        });
      }

      await client.query('COMMIT');
      updatedUser = result.rows[0];
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw e;
    } finally {
      client.release();
    }

    const u = updatedUser;
    res.json({ user: { id: u.id, username: u.username, displayName: u.display_name, role: u.role, avatarUrl: u.avatar_url || null } });
  }));

  app.patch('/api/v1/users/:id/ban', validate({ params: userIdParamsSchema, body: banUserSchema }), requireAdmin, requireRecentAuth('user.ban'), asyncHandler(async (req, res) => {
    const uid = req.params.id;
    const client = await pool.connect();
    let bannedUser;
    try {
      await client.query('BEGIN');
      const ur = await client.query('SELECT id, username, role, is_banned FROM users WHERE id = $1 FOR UPDATE', [uid]);
      if (ur.rows.length === 0) throw new ApiError(404, '用户不存在');

      const u = ur.rows[0];
      if (u.role === 'admin') throw new ApiError(403, '管理员账号不受封禁管理（防管理员互害，仅后台可处理）');
      if (Number(uid) === Number(req.userId)) throw new ApiError(403, '不能封禁自己');
      await client.query('UPDATE users SET is_banned = $1 WHERE id = $2', [req.body.banned, uid]);
      if (req.body.banned) {
        await sessionService.revokeAllUserSessions(uid, 'banned', client);
      }
      await recordAdminAction(client, {
        actorId: req.userId,
        action: req.body.banned ? 'user.ban' : 'user.unban',
        targetType: 'user',
        targetId: String(uid),
        detail: { username: u.username, banned: !!req.body.banned, sessionsRevoked: !!req.body.banned },
      });
      await client.query('COMMIT');
      bannedUser = u;
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw e;
    } finally {
      client.release();
    }

    const u = bannedUser;
    res.json({
      user: { id: u.id, username: u.username, isBanned: req.body.banned },
      message: (req.body.banned ? '已封禁' : '已解封') + '用户 ' + u.username,
    });
  }));
};
