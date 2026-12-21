'use strict';

// 管理员操作只追加日志。调用方必须在与业务写入相同的事务里调用本函数；
// 日志写入失败会抛错，让整个事务回滚，避免出现「操作生效但没有留痕」。
async function recordAdminAction(db, entry) {
  const e = entry || {};
  if (!db || typeof db.query !== 'function') throw new Error('admin audit: db required');
  if (!e.actorId) throw new Error('admin audit: actorId required');
  if (!e.action) throw new Error('admin audit: action required');
  if (!e.targetType) throw new Error('admin audit: targetType required');

  const detail = e.detail && typeof e.detail === 'object' ? e.detail : {};
  await db.query(
    `INSERT INTO admin_audit_log (actor_id, action, target_type, target_id, detail)
     VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [
      e.actorId,
      String(e.action).slice(0, 64),
      String(e.targetType).slice(0, 32),
      e.targetId === undefined || e.targetId === null ? null : String(e.targetId).slice(0, 200),
      JSON.stringify(detail),
    ]
  );
}

module.exports = { recordAdminAction };
