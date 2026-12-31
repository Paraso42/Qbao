'use strict';

// 文件池公共服务（v3.28）：
// - cleanupExpiredFiles 从 routes/files.routes.js / files.routes.v2.js 迁出，
//   供文件接口与 AI 出题（ai.routes.js）共用，保证读池前先清理过期文件。
// - 账号级留存配额与整机磁盘水位（本轮加固）：上传前预检、落盘后按真实
//   大小在事务内复核；无法只在路由里做，因为并发上传会绕过单次检查。
// - 每小时回收过期文件，避免「只有访问时才清理」导致磁盘长期被占满。

const { pool } = require('../db');
const { ApiError } = require('../lib/errorHandler');
const limits = require('../config/files');
const fs = require('fs');
const path = require('path');

const UPLOAD_BASE = path.join(__dirname, '../../../uploads'); // server/uploads 共享文件池根
const POOL_UPLOAD_DIR = path.join(UPLOAD_BASE, 'pool');

function formatMB(bytes) {
  return Math.round((Number(bytes) || 0) / (1024 * 1024)) + 'MB';
}

// 文件接口的统一公开形状。续期和列表必须返回同一套字段，前端才能原地更新。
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

function removeFileAt(absPath) {
  try { if (absPath && fs.existsSync(absPath)) fs.unlinkSync(absPath); } catch (_) { /* 清理失败不阻断主流程 */ }
}

async function removeExpiredRows(rows) {
  for (const row of rows || []) {
    removeFileAt(path.join(UPLOAD_BASE, row.file_path));
  }
  return (rows || []).length;
}

// 清理某用户所有已过期文件池文件（DB 记录 + 磁盘文件），返回清理条数。
async function cleanupExpiredFiles(userId) {
  try {
    const result = await pool.query(
      `DELETE FROM user_files WHERE user_id = $1 AND in_pool = true
       AND pool_expires_at IS NOT NULL AND pool_expires_at < NOW() RETURNING file_path`,
      [userId]
    );
    const removed = await removeExpiredRows(result.rows);
    if (removed > 0) {
      console.log('[file-pool] cleanupExpiredFiles userId=' + userId + ' removed=' + removed);
    }
    return removed;
  } catch (e) {
    console.error('cleanupExpiredFiles error:', e.message);
    return 0;
  }
}

// 全局回收：供每小时定时任务调用。故意不吞数据库异常，让定时器能打日志。
async function sweepExpiredFiles() {
  const result = await pool.query(
    `DELETE FROM user_files WHERE in_pool = true
     AND pool_expires_at IS NOT NULL AND pool_expires_at < NOW() RETURNING file_path`
  );
  const removed = await removeExpiredRows(result.rows);
  if (removed > 0) console.log('[file-pool] sweepExpiredFiles removed=' + removed);
  return removed;
}

// 账号级留存用量：所有未到期文件都计入（包括已经分配到章节的文件）。
async function getUsage(userId, db) {
  const result = await (db || pool).query(
    `SELECT COALESCE(SUM(file_size), 0)::bigint AS used_bytes, COUNT(*)::int AS file_count
     FROM user_files
     WHERE user_id = $1 AND (pool_expires_at IS NULL OR pool_expires_at > NOW())`,
    [userId]
  );
  const row = (result.rows && result.rows[0]) || {};
  const usedBytes = Number(row.used_bytes) || 0;
  const limitBytes = limits.POOL_USER_TOTAL_BYTES;
  return {
    usedBytes,
    limitBytes,
    remainingBytes: Math.max(0, limitBytes - usedBytes),
    fileCount: Number(row.file_count) || 0,
    maxFileBytes: limits.POOL_MAX_FILE_BYTES,
  };
}

// 纯函数：配额判定。incomingBytes 为 0 时代表「上传前预检」。
function evaluateQuota(usage, incomingBytes, limitBytes) {
  const used = Number(usage && usage.usedBytes) || 0;
  const incoming = Math.max(0, Number(incomingBytes) || 0);
  const limit = Number(limitBytes) || limits.POOL_USER_TOTAL_BYTES;
  if (used >= limit || used + incoming > limit) {
    return {
      ok: false,
      status: 413,
      error: '文件池空间不足（上限 ' + formatMB(limit) + '，已用 ' + formatMB(used) +
        '）。请删除不需要的文件，或等待到期文件自动清理后重试',
    };
  }
  return { ok: true };
}

function freeBytesOf(dir, statfs) {
  const fn = statfs || (typeof fs.statfsSync === 'function' ? fs.statfsSync : null);
  if (!fn) return null;
  try {
    const st = fn(dir);
    return Number(st.bavail) * Number(st.bsize);
  } catch (err) {
    void err;
    return null;
  }
}

// 整机磁盘水位：探测能力不可用时放行，不因运行环境限制误伤正常上传。
function assertDiskHeadroom(options) {
  const o = options || {};
  const limit = o.limitBytes || limits.POOL_MIN_FREE_BYTES;
  const free = freeBytesOf(o.dir || POOL_UPLOAD_DIR, o.statfs);
  if (free === null) return null;
  if (free < limit) {
    console.error('[file-pool] 磁盘水位告警：剩余 ' + formatMB(free) + ' < 阈值 ' + formatMB(limit));
    throw new ApiError(503, '服务器存储空间不足，暂时无法上传，请稍后再试');
  }
  return free;
}

// 上传闸门（在 multer 之前）：过期回收 → 磁盘水位 → 账号配额预检。
// 被拒的请求不会写进磁盘；上传后的真实大小还会在事务里二次校验。
function uploadGate(options) {
  const o = options || {};
  return async function (req, res, next) {
    try {
      await cleanupExpiredFiles(req.userId);
      assertDiskHeadroom(o);
      const usage = await getUsage(req.userId);
      const check = evaluateQuota(usage, 0, limits.POOL_USER_TOTAL_BYTES);
      if (!check.ok) throw new ApiError(check.status, check.error);
      next();
    } catch (e) {
      next(e);
    }
  };
}

let filePoolTimer = null;
let sweepRunning = false;

function startFilePoolJob() {
  if (filePoolTimer) return filePoolTimer;
  const run = function () {
    if (sweepRunning) return;
    sweepRunning = true;
    sweepExpiredFiles()
      .catch(function (e) { console.error('[file-pool] 回收任务失败:', e.message); })
      .finally(function () { sweepRunning = false; });
  };
  run();
  filePoolTimer = setInterval(run, limits.POOL_CLEANUP_INTERVAL_MS);
  if (typeof filePoolTimer.unref === 'function') filePoolTimer.unref();
  console.log('[file-pool] 过期清理任务已启动：每 ' +
    Math.round(limits.POOL_CLEANUP_INTERVAL_MS / 60000) + ' 分钟一次；单文件 ' +
    formatMB(limits.POOL_MAX_FILE_BYTES) + '、每人 ' + formatMB(limits.POOL_USER_TOTAL_BYTES));
  return filePoolTimer;
}

function stopFilePoolJob() {
  if (filePoolTimer) clearInterval(filePoolTimer);
  filePoolTimer = null;
}

module.exports = {
  UPLOAD_BASE,
  POOL_UPLOAD_DIR,
  formatMB,
  formatFileRow,
  cleanupExpiredFiles,
  sweepExpiredFiles,
  getUsage,
  evaluateQuota,
  freeBytesOf,
  assertDiskHeadroom,
  uploadGate,
  startFilePoolJob,
  stopFilePoolJob,
};
