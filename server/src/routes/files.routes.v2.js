'use strict';

const { pool } = require('../db');
const { requireAuth } = require('../middleware');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { asyncHandler, ApiError } = require('../lib/errorHandler');
const { validate } = require('../lib/validate');
const {
  listFilesQuerySchema,
  idParamsSchema,
  assignFileBodySchema,
  fileChapterParamsSchema,
} = require('../schemas/files.schema');
const {
  POOL_UPLOAD_DIR,
  uploadGate,
  getUsage,
  evaluateQuota,
  cleanupExpiredFiles,
} = require('../services/filePoolService');
const pointsService = require('../services/pointsService');
const P = require('../config/points');
const { POOL_ALLOWED_EXTS, POOL_MAX_FILE_BYTES, POOL_USER_TOTAL_BYTES } = require('../config/files');

const UPLOAD_BASE = POOL_UPLOAD_DIR;
if (!fs.existsSync(UPLOAD_BASE)) fs.mkdirSync(UPLOAD_BASE, { recursive: true });

// P1-4：白名单收敛到 config/files.js（此前本文件内联一份，AI 上传通道另一份，
// 容易漂移；chat/issues 已在用共享常量）。
const ALLOWED_FILE_EXTS = POOL_ALLOWED_EXTS;

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    const userDir = path.join(UPLOAD_BASE, String(req.userId));
    if (!fs.existsSync(userDir)) fs.mkdirSync(userDir, { recursive: true });
    cb(null, userDir);
  },
  filename: function (req, file, cb) {
    const ext = path.extname(file.originalname || '').toLowerCase();
    cb(null, crypto.randomBytes(12).toString('hex') + ext);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: POOL_MAX_FILE_BYTES },
  fileFilter: function (req, file, cb) {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!ALLOWED_FILE_EXTS.includes(ext)) {
      const error = new Error('不支持的文件类型：' + (ext || '未知') + '；仅支持 pdf/doc/docx/pptx/txt/md');
      error.status = 422;
      return cb(error);
    }
    cb(null, true);
  },
});

function removeUploadedFile(file) {
  if (file && file.path && fs.existsSync(file.path)) {
    try { fs.unlinkSync(file.path); } catch (_) {}
  }
}

// 过期文件清理统一走 services/filePoolService.js（与 AI 出题读池共用）

function formatFileRow(row) {
  return {
    id: row.id,
    originalName: row.original_name,
    storedName: row.stored_name,
    fileSize: parseInt(row.file_size),
    mimeType: row.mime_type,
    chapterId: row.chapter_id,
    chapterIds: Array.isArray(row.chapter_ids)
      ? row.chapter_ids
      : (row.chapter_id ? [row.chapter_id] : []),
    inPool: row.in_pool,
    poolExpiresAt: row.pool_expires_at,
    pointsExtended: row.points_extended,
    createdAt: row.created_at,
  };
}

module.exports = function (app) {
  app.post('/api/v1/files/upload', requireAuth, uploadGate(), upload.single('file'), asyncHandler(async (req, res) => {
    if (!req.file) throw new ApiError(422, '未上传文件');

    const userId = req.userId;
    const originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
    const storedName = req.file.filename;
    const fileSize = req.file.size;
    const mimeType = req.file.mimetype || '';
    const chapterId = req.body.chapterId || null;

    const relPath = 'pool/' + userId + '/' + storedName;
    const poolExpiresAt = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
    let client = null;
    let committed = false;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      // 同一用户的上传串行化：配额读取、重复检查与插入处于同一事务，
      // 两个并发上传不可能各自看到旧的已用量后同时通过。
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['file_pool_quota:' + userId]);

      const dupCheck = await client.query(
        `SELECT id FROM user_files
         WHERE user_id = $1 AND original_name = $2 AND file_size = $3
           AND pool_expires_at > NOW()
         LIMIT 1`,
        [userId, originalName, fileSize]
      );
      if (dupCheck.rows.length > 0) {
        throw new ApiError(409, '文件 "' + originalName + '" 已存在于文件池中（名称、大小、格式完全一致），请勿重复上传');
      }

      const usage = await getUsage(userId, client);
      const check = evaluateQuota(usage, fileSize, POOL_USER_TOTAL_BYTES);
      if (!check.ok) throw new ApiError(check.status, check.error);

      const result = await client.query(
        `INSERT INTO user_files (user_id, original_name, stored_name, file_size, file_path, mime_type, chapter_id, pool_expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING *`,
        [userId, originalName, storedName, fileSize, relPath, mimeType, chapterId, poolExpiresAt]
      );
      const row = result.rows[0];
      // v3.30 多章节关联：上传时若带 chapterId，同步写入关联表
      if (chapterId && row) {
        await client.query(
          'INSERT INTO user_files_chapters (user_id, file_id, chapter_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          [userId, row.id, chapterId]
        );
        row.chapter_ids = [chapterId];
      }
      await client.query('COMMIT');
      committed = true;
      res.status(201).json({ file: formatFileRow(row) });
    } catch (e) {
      if (!committed) {
        if (client) {
          try { await client.query('ROLLBACK'); } catch (_) {}
        }
        removeUploadedFile(req.file);
      }
      throw e;
    } finally {
      if (client) client.release();
    }
  }));

  app.get('/api/v1/files/usage', requireAuth, asyncHandler(async (req, res) => {
    await cleanupExpiredFiles(req.userId);
    res.json(await getUsage(req.userId));
  }));

  app.get('/api/v1/files', validate({ query: listFilesQuerySchema }), requireAuth, asyncHandler(async (req, res) => {
    await cleanupExpiredFiles(req.userId);

    let sql = `SELECT f.*,
      COALESCE(ARRAY(
        SELECT fc.chapter_id
        FROM user_files_chapters fc
        WHERE fc.file_id = f.id AND fc.user_id = f.user_id
        ORDER BY fc.created_at ASC, fc.id ASC
      ), '{}') AS chapter_ids
      FROM user_files f WHERE f.user_id = $1`;
    const params = [req.userId];
    let pi = 1;

    if (req.query.pool === 'true') {
      pi++;
      sql += ' AND in_pool = $' + pi;
      params.push(true);
    }
    if (req.query.chapter_id) {
      // v3.30 多章节关联：按关联表过滤（user_id 复用 $1）
      pi++;
      sql += ' AND id IN (SELECT file_id FROM user_files_chapters WHERE user_id = $1 AND chapter_id = $' + pi + ')';
      params.push(req.query.chapter_id);
    }
    sql += ' ORDER BY created_at DESC';

    const result = await pool.query(sql, params);
    res.json({ files: result.rows.map(formatFileRow) });
  }));

  app.delete('/api/v1/files/:id', validate({ params: idParamsSchema }), requireAuth, asyncHandler(async (req, res) => {
    const result = await pool.query(
      'DELETE FROM user_files WHERE id = $1 AND user_id = $2 RETURNING file_path',
      [req.params.id, req.userId]
    );
    if (result.rows.length === 0) throw new ApiError(404, '文件不存在');

    const absPath = path.join(UPLOAD_BASE, '..', result.rows[0].file_path);
    try { if (fs.existsSync(absPath)) fs.unlinkSync(absPath); } catch (_) {}

    res.json({ ok: true });
  }));

  app.post('/api/v1/files/:id/assign', validate({ params: idParamsSchema, body: assignFileBodySchema }), requireAuth, asyncHandler(async (req, res) => {
    const client = await pool.connect();
    let row;
    try {
      await client.query('BEGIN');
      const owned = await client.query(
        'SELECT id FROM user_files WHERE id = $1 AND user_id = $2 FOR UPDATE',
        [req.params.id, req.userId]
      );
      if (owned.rows.length === 0) throw new ApiError(404, '文件不存在或不属于你');

      const result = await client.query(
        'UPDATE user_files SET chapter_id = $1 WHERE id = $2 AND user_id = $3 RETURNING *',
        [req.body.chapterId, req.params.id, req.userId]
      );
      await client.query(
        'INSERT INTO user_files_chapters (user_id, file_id, chapter_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [req.userId, req.params.id, req.body.chapterId]
      );
      const links = await client.query(
        `SELECT chapter_id FROM user_files_chapters
         WHERE file_id = $1 AND user_id = $2
         ORDER BY created_at ASC, id ASC`,
        [req.params.id, req.userId]
      );
      row = { ...result.rows[0], chapter_ids: links.rows.map((x) => x.chapter_id) };
      await client.query('COMMIT');
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw e;
    } finally {
      client.release();
    }
    res.json({ file: formatFileRow(row) });
  }));

  // 兼容旧客户端：从全部章节移除。
  app.post('/api/v1/files/:id/unassign', validate({ params: idParamsSchema }), requireAuth, asyncHandler(async (req, res) => {
    const client = await pool.connect();
    let row;
    try {
      await client.query('BEGIN');
      const owned = await client.query(
        'SELECT id FROM user_files WHERE id = $1 AND user_id = $2 FOR UPDATE',
        [req.params.id, req.userId]
      );
      if (owned.rows.length === 0) throw new ApiError(404, '文件不存在或不属于你');

      await client.query(
        'DELETE FROM user_files_chapters WHERE file_id = $1 AND user_id = $2',
        [req.params.id, req.userId]
      );
      const result = await client.query(
        'UPDATE user_files SET chapter_id = NULL, in_pool = true WHERE id = $1 AND user_id = $2 RETURNING *',
        [req.params.id, req.userId]
      );
      row = { ...result.rows[0], chapter_ids: [] };
      await client.query('COMMIT');
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw e;
    } finally {
      client.release();
    }
    res.json({ file: formatFileRow(row) });
  }));

  // 只解除一个章节；其他章节关联与文件池中的文件保持不变。
  app.delete('/api/v1/files/:id/chapters/:chapterId', validate({ params: fileChapterParamsSchema }), requireAuth, asyncHandler(async (req, res) => {
    const client = await pool.connect();
    let row;
    try {
      await client.query('BEGIN');
      const owned = await client.query(
        'SELECT id FROM user_files WHERE id = $1 AND user_id = $2 FOR UPDATE',
        [req.params.id, req.userId]
      );
      if (owned.rows.length === 0) throw new ApiError(404, '文件不存在或不属于你');

      const removed = await client.query(
        `DELETE FROM user_files_chapters
         WHERE file_id = $1 AND user_id = $2 AND chapter_id = $3
         RETURNING id`,
        [req.params.id, req.userId, req.params.chapterId]
      );
      if (removed.rows.length === 0) throw new ApiError(404, '文件未关联该章节');

      const links = await client.query(
        `SELECT chapter_id FROM user_files_chapters
         WHERE file_id = $1 AND user_id = $2
         ORDER BY created_at ASC, id ASC`,
        [req.params.id, req.userId]
      );
      const chapterIds = links.rows.map((x) => x.chapter_id);
      const latest = chapterIds.length ? chapterIds[chapterIds.length - 1] : null;
      const result = await client.query(
        `UPDATE user_files
         SET chapter_id = $1,
             in_pool = CASE WHEN $1::text IS NULL THEN true ELSE in_pool END
         WHERE id = $2 AND user_id = $3 RETURNING *`,
        [latest, req.params.id, req.userId]
      );
      row = { ...result.rows[0], chapter_ids: chapterIds };
      await client.query('COMMIT');
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw e;
    } finally {
      client.release();
    }
    res.json({ file: formatFileRow(row) });
  }));

  // POST /api/v1/files/:id/extend — 文件池续期（消耗积分 10/7天）
  app.post('/api/v1/files/:id/extend', validate({ params: idParamsSchema }), requireAuth, asyncHandler(async (req, res) => {
    const fid = req.params.id;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const fr = await client.query(
        'SELECT * FROM user_files WHERE id = $1 AND user_id = $2 AND in_pool = true',
        [fid, req.userId]
      );
      if (fr.rows.length === 0) throw new ApiError(404, '文件不在文件池中或不属于你');

      const file = fr.rows[0];
      // 扣积分（余额不足 → 400，事务回滚）
      const spend = await pointsService.spendPoints(client, req.userId, P.FILE_EXTEND_COST, {
        reason: 'file_extend',
        note: '文件池续期：' + file.original_name,
      });

      const baseDate = file.pool_expires_at && new Date(file.pool_expires_at) > new Date()
        ? new Date(file.pool_expires_at)
        : new Date();
      const newExpiry = new Date(baseDate.getTime() + P.FILE_EXTEND_DAYS * 24 * 3600 * 1000).toISOString();

      const result = await client.query(
        'UPDATE user_files SET pool_expires_at = $1, points_extended = true WHERE id = $2 AND user_id = $3 RETURNING *',
        [newExpiry, fid, req.userId]
      );
      await client.query('COMMIT');
      res.json({ file: formatFileRow(result.rows[0]), balance: spend.balance, pointsSpent: P.FILE_EXTEND_COST });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }));

};