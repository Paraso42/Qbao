'use strict';

// 文件池续期：单份和批量共用同一事务。调用方先完成参数校验；本服务负责
// 所有权、有效期、积分与文件更新的一致性，不能由路由各写一套。

const { pool } = require('../db');
const { ApiError } = require('../lib/errorHandler');
const pointsService = require('./pointsService');
const P = require('../config/points');
const { formatFileRow } = require('./filePoolService');

function uniqueIds(fileIds) {
  const seen = new Set();
  const out = [];
  for (const raw of fileIds || []) {
    const id = Number(raw);
    if (!Number.isInteger(id) || id <= 0 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

async function queryFilesWithChapters(client, userId, ids) {
  const r = await client.query(
    `SELECT f.*,
       COALESCE(ARRAY(
         SELECT fc.chapter_id FROM user_files_chapters fc
         WHERE fc.file_id = f.id AND fc.user_id = f.user_id
         ORDER BY fc.created_at ASC, fc.id ASC
       ), '{}') AS chapter_ids
     FROM user_files f
     WHERE f.user_id = $1 AND f.id = ANY($2::int[])
     ORDER BY f.id`,
    [userId, ids]
  );
  return r.rows || [];
}

/**
 * 为本人当前有效的文件续期。全部成功或全部不变；有 requestId 时支持重放。
 * 返回 { files, balance, pointsSpent, replay? }。
 */
async function extendFiles(userId, fileIds, requestId) {
  const ids = uniqueIds(fileIds);
  if (ids.length === 0) throw new ApiError(422, '请选择要续期的文件');

  const client = await pool.connect();
  let committed = false;
  try {
    await client.query('BEGIN');
    // 同一账号的续期串行执行；同时保护同一个 requestId 的首次并发写入。
    await client.query(
      'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      ['file_pool_extend:' + userId]
    );
    if (requestId) {
      const prior = await client.query(
        'SELECT result FROM file_extend_batches WHERE user_id = $1 AND request_id = $2',
        [userId, requestId]
      );
      if (prior.rows.length > 0) {
        await client.query('COMMIT');
        committed = true;
        return { ...prior.rows[0].result, replay: true };
      }
    }

    // 行锁保证其他续期、删除、过期清理不会在本事务中途改变同一文件。
    const found = await client.query(
      `SELECT id, in_pool,
              (pool_expires_at IS NULL OR pool_expires_at > NOW()) AS not_expired
         FROM user_files
        WHERE user_id = $1 AND id = ANY($2::int[])
        ORDER BY id
        FOR UPDATE`,
      [userId, ids]
    );
    const rows = found.rows || [];
    const byId = new Map(rows.map((row) => [Number(row.id), row]));
    const invalid = ids.filter((id) => {
      const row = byId.get(id);
      return !row || row.in_pool !== true || row.not_expired !== true;
    });
    if (invalid.length > 0) {
      throw new ApiError(409, '所选文件中有已过期、已删除或不属于你的文件，本次未续期，也未扣除积分');
    }

    const cost = ids.length * P.FILE_EXTEND_COST;
    const spend = await pointsService.spendPoints(client, userId, cost, {
      reason: 'file_extend',
      note: '文件池续期：' + ids.length + ' 份 × ' + P.FILE_EXTEND_DAYS + ' 天',
    });
    await client.query(
      `UPDATE user_files
          SET pool_expires_at = pool_expires_at + ($3::int * INTERVAL '1 day'),
              points_extended = true
        WHERE user_id = $1 AND id = ANY($2::int[])`,
      [userId, ids, P.FILE_EXTEND_DAYS]
    );
    const updated = await queryFilesWithChapters(client, userId, ids);
    const result = {
      files: updated.map(formatFileRow),
      balance: spend.balance,
      pointsSpent: cost,
    };
    if (requestId) {
      await client.query(
        'INSERT INTO file_extend_batches (user_id, request_id, result) VALUES ($1, $2, $3::jsonb)',
        [userId, requestId, JSON.stringify(result)]
      );
    }
    await client.query('COMMIT');
    committed = true;
    return result;
  } catch (e) {
    if (!committed) await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

module.exports = { extendFiles, uniqueIds };
