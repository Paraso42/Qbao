'use strict';

const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { pool } = require('../db');
const { requireAuth, requireAdmin } = require('../middleware');
const { asyncHandler, ApiError } = require('../lib/errorHandler');
const { validate } = require('../lib/validate');
const {
  issueIdParamsSchema,
  createIssueSchema,
  updateIssueTitleSchema,
  issueMessageSchema,
  issueStatusSchema,
  adminIssueListQuerySchema,
} = require('../schemas/issues.schema');
const { recordAdminAction } = require('../services/adminAuditService');

const { IMAGE_ALLOWED_EXTS } = require('../config/files');
const { isTrustedUpload } = require('../lib/fileSniff');
const { mediaDownloadBudget, clientKey } = require('../lib/mediaLimits');
// 本轮复查 P0-1：工单图片下载必须鉴权（图片以 <img src> 渲染，故用签名 ticket）。
const { signUrl, sanitizeMessageRows, requireAuthOrMediaToken } = require('../lib/mediaToken');
const { sendMediaFile } = require('../lib/mediaCache');

const issueUploadDir = path.join(__dirname, '..', '..', '..', 'uploads', 'issues');
if (!fs.existsSync(issueUploadDir)) fs.mkdirSync(issueUploadDir, { recursive: true });

// T2 整改：扩展名白名单（不含 .svg）+ 落盘后 magic bytes 校验，拒绝 SVG/伪装图片。
const issueUpload = multer({
  storage: multer.diskStorage({
    destination: issueUploadDir,
    filename: function (req, file, cb) {
      const ext = path.extname(file.originalname || '').toLowerCase() || '.png';
      cb(null, 'issue_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) + ext);
    },
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: function (req, file, cb) {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!IMAGE_ALLOWED_EXTS.includes(ext)) {
      const error = new Error('仅支持 png/jpg/jpeg/gif/webp 图片');
      error.status = 422;
      return cb(error);
    }
    cb(null, true);
  },
});

async function validateIssueImage(file) {
  if (!file || !file.path || !fs.existsSync(file.path)) return file;
  const ext = path.extname(file.originalname || '').toLowerCase();
  const fd = fs.openSync(file.path, 'r');
  const buf = Buffer.alloc(16);
  fs.readSync(fd, buf, 0, 16, 0);
  fs.closeSync(fd);
  if (!isTrustedUpload(buf, ext)) {
    try { fs.unlinkSync(file.path); } catch (_) {}
    const error = new Error('文件内容与扩展名不符，已拒绝上传');
    error.status = 422;
    throw error;
  }
  return file;
}

function removeIssueImages(rows) {
  for (const row of rows) {
    const images = Array.isArray(row.images) ? row.images : [];
    for (const imageUrl of images) {
      if (typeof imageUrl !== 'string') continue;
      // 防御：路径可能带 ?t=<ticket> 查询串，basename 前先去掉查询部分。
      const filename = path.basename(imageUrl.split('?')[0]);
      const filePath = path.join(issueUploadDir, filename);
      try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch (_) {}
    }
  }
}

module.exports = function (app) {
  app.post('/api/v1/issues', validate({ body: createIssueSchema }), requireAuth, asyncHandler(async (req, res) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const issueResult = await client.query(
        `INSERT INTO issues
           (user_id, title, status, has_new_for_user, has_new_for_admin, category, severity, context)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
         RETURNING *`,
        [
          req.userId,
          req.body.title.trim(),
          'unread',
          false,
          true,
          req.body.category || 'other',
          req.body.severity || 'normal',
          JSON.stringify(req.body.context || {}),
        ]
      );
      await client.query(
        'INSERT INTO issue_messages (issue_id, user_id, content, is_system) VALUES ($1, $2, $3, $4)',
        [issueResult.rows[0].id, req.userId, req.body.content.trim(), false]
      );
      await client.query('COMMIT');
      res.status(201).json(issueResult.rows[0]);
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }));

  app.get('/api/v1/issues', requireAuth, asyncHandler(async (req, res) => {
    const result = await pool.query(
      `SELECT i.*,
              (SELECT u.display_name FROM users u WHERE u.id = i.user_id) AS user_display_name,
              (SELECT COUNT(*) FROM issue_messages WHERE issue_id = i.id) AS message_count
       FROM issues i
       WHERE i.user_id = $1
       ORDER BY i.updated_at DESC`,
      [req.userId]
    );
    res.json(result.rows);
  }));

  app.get('/api/v1/issues/updates', requireAuth, asyncHandler(async (req, res) => {
    const isAdmin = req.userRole === 'admin';
    const result = { user: {}, admin: {} };

    if (isAdmin) {
      const countResult = await pool.query("SELECT COUNT(*) AS cnt FROM issues WHERE status IN ('unread', 'read')");
      result.admin.unreadCount = parseInt(countResult.rows[0].cnt);

      const newResult = await pool.query(
        "SELECT id, title, user_id FROM issues WHERE status = 'unread' AND has_new_for_admin = true ORDER BY created_at DESC LIMIT 5"
      );
      result.admin.newIssues = newResult.rows;

      const updatedResult = await pool.query(
        "SELECT id FROM issues WHERE updated_at > NOW() - INTERVAL '30 seconds' ORDER BY updated_at DESC"
      );
      result.admin.updatedIssues = updatedResult.rows.map((r) => r.id);
    }

    const userCountResult = await pool.query(
      'SELECT COUNT(*) AS cnt FROM issues WHERE user_id = $1 AND has_new_for_user = true',
      [req.userId]
    );
    result.user.unreadCount = parseInt(userCountResult.rows[0].cnt);

    const userUpdatedResult = await pool.query(
      "SELECT id FROM issues WHERE user_id = $1 AND updated_at > NOW() - INTERVAL '30 seconds' ORDER BY updated_at DESC",
      [req.userId]
    );
    result.user.updatedIssues = userUpdatedResult.rows.map((r) => r.id);

    const newMsgResult = await pool.query(
      'SELECT issue_id, COUNT(*) AS cnt FROM issue_messages WHERE issue_id IN (SELECT id FROM issues WHERE user_id = $1 AND has_new_for_user = true) GROUP BY issue_id',
      [req.userId]
    );
    const newMessages = {};
    newMsgResult.rows.forEach((r) => { newMessages[r.issue_id] = parseInt(r.cnt); });
    result.user.newMessages = newMessages;

    res.json(result);
  }));

  app.delete('/api/v1/issues/:id', validate({ params: issueIdParamsSchema }), requireAdmin, asyncHandler(async (req, res) => {
    const id = req.params.id;
    const client = await pool.connect();
    let imagesToRemove = [];
    try {
      await client.query('BEGIN');
      const existing = await client.query('SELECT * FROM issues WHERE id = $1 FOR UPDATE', [id]);
      if (existing.rows.length === 0) throw new ApiError(404, 'Issue 不存在');
      if (existing.rows[0].status === 'closed') throw new ApiError(422, '已完成的 Issue 不可删除');

      const imgs = await client.query('SELECT images FROM issue_messages WHERE issue_id = $1', [id]);
      imagesToRemove = imgs.rows;
      await client.query('DELETE FROM issue_messages WHERE issue_id = $1', [id]);
      await client.query('DELETE FROM issues WHERE id = $1', [id]);
      await recordAdminAction(client, {
        actorId: req.userId,
        action: 'issue.delete',
        targetType: 'issue',
        targetId: String(id),
        detail: { previousStatus: existing.rows[0].status },
      });
      await client.query('COMMIT');
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw e;
    } finally {
      client.release();
    }

    // 磁盘图片删除放在 COMMIT 之后：日志或主键写入失败时，文件和工单都保持原样。
    removeIssueImages(imagesToRemove);
    res.json({ deleted: true });
  }));

  app.get('/api/v1/issues/admin', validate({ query: adminIssueListQuerySchema }), requireAdmin, asyncHandler(async (req, res) => {
    const where = [];
    const params = [];
    let pi = 0;

    if (req.query.search) {
      pi++;
      where.push('(i.title ILIKE $' + pi + ' OR u.username ILIKE $' + pi + ' OR u.display_name ILIKE $' + pi + ')');
      params.push('%' + req.query.search + '%');
    }
    if (req.query.status) {
      pi++;
      where.push('i.status = $' + pi);
      params.push(req.query.status);
    }
    if (req.query.category) {
      pi++;
      where.push('i.category = $' + pi);
      params.push(req.query.category);
    }

    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const selectSql = `SELECT i.*,
              u.display_name AS user_display_name,
              u.username AS user_username,
              (SELECT COUNT(*) FROM issue_messages WHERE issue_id = i.id) AS message_count
       FROM issues i
       LEFT JOIN users u ON i.user_id = u.id${whereSql}
       ORDER BY CASE i.status
                  WHEN 'unread' THEN 0
                  WHEN 'read' THEN 1
                  WHEN 'resolved' THEN 2
                  WHEN 'closed' THEN 3
                END,
                i.updated_at DESC`;

    // 旧客户端（v3.37.8 及更早）不希望分页，仍取完整数组；新管理台显式传
    // page/limit 时返回统一分页结构，避免升级管理台必须先升级服务端。
    const paginated = req.query.page !== undefined || req.query.limit !== undefined;
    if (!paginated) {
      const result = await pool.query(selectSql, params);
      res.json(result.rows);
      return;
    }

    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const offset = (page - 1) * limit;

    const countResult = await pool.query(
      'SELECT COUNT(*)::int AS total FROM issues i LEFT JOIN users u ON i.user_id = u.id' + whereSql,
      params
    );
    const total = Number(countResult.rows[0] && countResult.rows[0].total) || 0;
    const result = await pool.query(
      selectSql + ' LIMIT $' + (pi + 1) + ' OFFSET $' + (pi + 2),
      params.concat([limit, offset])
    );

    res.json({
      items: result.rows,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  }));

  app.post('/api/v1/issues/upload', requireAuth, issueUpload.single('image'), asyncHandler(async (req, res) => {
    if (!req.file) throw new ApiError(422, '请选择图片文件');
    // T2：magic bytes 二次校验（fileFilter 只拦扩展名，此处验真实内容）
    await validateIssueImage(req.file);
    res.json({ url: signUrl('/api/v1/issues/images/' + req.file.filename, req.sessionId), name: req.file.originalname, size: req.file.size });
  }));

  // 鉴权：Bearer 头 或 短时效签名 ticket（工单图片场景）。
  app.get('/api/v1/issues/images/:filename', requireAuthOrMediaToken, asyncHandler(async (req, res) => {
    const requested = req.params.filename;
    const filename = path.basename(requested);
    if (filename !== requested || filename.includes('..')) throw new ApiError(404, '图片不存在或已删除');

    const filePath = path.join(issueUploadDir, filename);
    if (!fs.existsSync(filePath)) throw new ApiError(404, '图片不存在或已删除');
    // v3.37.7：与聊天附件同一套流量闸门（ticket 可重放，只靠次数拦不住） 
    const stat = fs.statSync(filePath);
    const budgetKey = clientKey(req);
    if (!mediaDownloadBudget.allows(budgetKey, stat.size)) {
      throw new ApiError(429, '下载流量已超出限制，请稍后再试');
    }
    mediaDownloadBudget.consume(budgetKey, stat.size);
    res.setHeader('Content-Disposition', 'inline');
    // v3.37.5：与聊天附件一致的长缓存策略（见 lib/mediaCache.js）
    sendMediaFile(res, filePath);
  }));

  app.put('/api/v1/issues/:id', validate({ params: issueIdParamsSchema, body: updateIssueTitleSchema }), requireAuth, asyncHandler(async (req, res) => {
    const id = req.params.id;
    const existing = await pool.query('SELECT * FROM issues WHERE id = $1', [id]);
    if (existing.rows.length === 0) throw new ApiError(404, 'Issue 不存在');

    const issue = existing.rows[0];
    if (issue.user_id !== req.userId) throw new ApiError(403, '只能编辑自己的 Issue');
    if (issue.status === 'closed') throw new ApiError(422, '已关闭的 Issue 不可编辑');

    const result = await pool.query(
      'UPDATE issues SET title = $1, updated_at = now() WHERE id = $2 RETURNING *',
      [req.body.title.trim(), id]
    );
    res.json(result.rows[0]);
  }));

  app.get('/api/v1/issues/:id', validate({ params: issueIdParamsSchema }), requireAuth, asyncHandler(async (req, res) => {
    const id = req.params.id;
    const issueResult = await pool.query('SELECT * FROM issues WHERE id = $1', [id]);
    if (issueResult.rows.length === 0) throw new ApiError(404, 'Issue 不存在');

    const issue = issueResult.rows[0];
    if (issue.user_id !== req.userId && req.userRole !== 'admin') {
      throw new ApiError(403, '无权查看此 Issue');
    }

    const userResult = await pool.query('SELECT display_name FROM users WHERE id = $1', [issue.user_id]);
    issue.user_display_name = userResult.rows[0] ? userResult.rows[0].display_name : 'Unknown';

    const msgResult = await pool.query(
      `SELECT im.*, u.display_name AS sender_name
       FROM issue_messages im
       LEFT JOIN users u ON im.user_id = u.id
       WHERE im.issue_id = $1
       ORDER BY im.created_at ASC`,
      [id]
    );
    issue.messages = sanitizeMessageRows(msgResult.rows, req.sessionId);

    if (req.userRole === 'admin') {
      await pool.query('UPDATE issues SET has_new_for_admin = false WHERE id = $1', [id]);
    } else {
      await pool.query('UPDATE issues SET has_new_for_user = false WHERE id = $1', [id]);
    }

    res.json(issue);
  }));

  app.post('/api/v1/issues/:id/messages', validate({ params: issueIdParamsSchema, body: issueMessageSchema }), requireAuth, asyncHandler(async (req, res) => {
    const id = req.params.id;
    const content = (req.body.content || '').trim();
    // 入库前去查询串：前端 pendingImages 持有的是带 ticket 的签名 URL，
    // 若原样落库，删除附件时 basename 会带上 ?t=… 导致删不掉（残留孤儿文件）。
    const images = (Array.isArray(req.body.images) ? req.body.images : [])
      .filter((u) => typeof u === 'string' && u)
      .map((u) => u.split('?')[0]);
    if (!content && images.length === 0) throw new ApiError(422, '内容不能为空');

    const issueResult = await pool.query('SELECT * FROM issues WHERE id = $1', [id]);
    if (issueResult.rows.length === 0) throw new ApiError(404, 'Issue 不存在');

    const issue = issueResult.rows[0];
    if (issue.user_id !== req.userId && req.userRole !== 'admin') throw new ApiError(403, '无权在此 Issue 发送消息');
    if (issue.status === 'closed') throw new ApiError(422, '已关闭的 Issue 不可再发消息');

    const msgResult = await pool.query(
      'INSERT INTO issue_messages (issue_id, user_id, content, images, is_system) VALUES ($1, $2, $3, $4, false) RETURNING *',
      [id, req.userId, content, JSON.stringify(images)]
    );

    if (req.userRole === 'admin') {
      await pool.query('UPDATE issues SET has_new_for_user = true, updated_at = now() WHERE id = $1', [id]);
    } else {
      await pool.query('UPDATE issues SET has_new_for_admin = true, updated_at = now() WHERE id = $1', [id]);
    }

    res.status(201).json(sanitizeMessageRows(msgResult.rows, req.sessionId)[0]);
  }));

  app.patch('/api/v1/issues/:id/status', validate({ params: issueIdParamsSchema, body: issueStatusSchema }), requireAuth, asyncHandler(async (req, res) => {
    const id = req.params.id;
    const status = req.body.status;
    const reason = (req.body.reason || '').trim();

    const client = await pool.connect();
    try {
      // 状态机必须在事务内、且对目标行加锁后再判断：
      // 原实现先 SELECT（快照）→ 校验状态 → 才 BEGIN，两个并发的
      // PATCH /issues/:id/status 会同时读到 'read'，于是「read→resolved」与
      // 「read→unread」双双通过校验，产生两条互相矛盾的系统消息、
      // 且 issues.status 以后写入者为准（TOCTOU）。FOR UPDATE 串行化后，
      // 后到者读到已变更的状态并得到 422，与代码注释的语义一致。
      await client.query('BEGIN');
      const issueResult = await client.query('SELECT * FROM issues WHERE id = $1 FOR UPDATE', [id]);
      if (issueResult.rows.length === 0) throw new ApiError(404, 'Issue 不存在');

      const issue = issueResult.rows[0];
      const isOwner = issue.user_id === req.userId;
      // 管理员可以处理所有工单；但「确认修复 / 反馈未修复」只能由提交者发起。
      const isOwnerTransition = status === 'closed' || status === 'unread';
      const isAdminAction = req.userRole === 'admin' && !(isOwner && isOwnerTransition);
      if (!isAdminAction && !isOwner) throw new ApiError(403, '无权操作此 Issue');

      let systemMsg = '';
      if (isAdminAction) {
        if (status !== 'read' && status !== 'resolved') {
          throw new ApiError(422, '管理员只能将工单标记为已读或处理完毕');
        }
        if (status === 'read' && issue.status !== 'unread') throw new ApiError(422, '只能将未读的 Issue 标记为已读');
        if (status === 'resolved' && issue.status !== 'read') throw new ApiError(422, '只能将已读的 Issue 标记为处理完毕');
        if (status === 'read') systemMsg = '管理员已将状态改为"已读"';
        if (status === 'resolved') systemMsg = '管理员已将状态改为"处理完毕"，请验证修复结果';
      } else {
        // 提交者验证（包括管理员本人的工单）只能确认修复或反馈未修复。
        if (status !== 'closed' && status !== 'unread') {
          throw new ApiError(422, '用户只能确认修复或反馈未修复');
        }
        if (status === 'closed' && issue.status !== 'resolved') throw new ApiError(422, '只能对处理完毕的 Issue 进行验证');
        if (status === 'unread' && issue.status !== 'resolved') throw new ApiError(422, '只能对处理完毕的 Issue 反馈未修复');
        if (status === 'closed') systemMsg = '用户已确认修复，Issue 关闭';
        if (status === 'unread') {
          if (!reason) throw new ApiError(422, '请说明未修复的具体情况');
          systemMsg = '用户反馈未修复，原因：' + reason;
        }
      }

      if (issue.status === 'closed') throw new ApiError(422, '已关闭的 Issue 不可再修改状态');

      await client.query('UPDATE issues SET status = $1, updated_at = now() WHERE id = $2', [status, id]);
      await client.query(
        'INSERT INTO issue_messages (issue_id, user_id, content, is_system) VALUES ($1, $2, $3, true)',
        [id, req.userId, systemMsg]
      );
      if (isAdminAction) {
        await client.query('UPDATE issues SET has_new_for_user = true WHERE id = $1', [id]);
      } else {
        await client.query('UPDATE issues SET has_new_for_admin = true WHERE id = $1', [id]);
      }

      if (isAdminAction) {
        await recordAdminAction(client, {
          actorId: req.userId,
          action: 'issue.status',
          targetType: 'issue',
          targetId: String(id),
          detail: { from: issue.status, to: status },
        });
      }

      // 同事务内读回，避免用另一个连接读到未提交前的旧行
      const updated = await client.query('SELECT * FROM issues WHERE id = $1', [id]);
      await client.query('COMMIT');

      if (status === 'closed') {
        // 关单后清理附图（磁盘文件 + DB 引用）。
        // 刻意放在 COMMIT 之后、且用独立连接：清理属于尽力而为的副作用，
        // 失败只记日志，绝不能把已经生效的状态变更一起回滚。
        try {
          const imgs = await pool.query('SELECT images FROM issue_messages WHERE issue_id = $1', [id]);
          removeIssueImages(imgs.rows);
          await pool.query("UPDATE issue_messages SET images = '[]'::jsonb WHERE issue_id = $1", [id]);
        } catch (e) {
          console.warn('Issue image cleanup error:', e.message);
        }
      }

      res.json(updated.rows[0]);
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw e;
    } finally {
      client.release();
    }
  }));
};
