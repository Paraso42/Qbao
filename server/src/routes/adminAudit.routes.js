'use strict';

const { pool } = require('../db');
const { requireAdmin } = require('../middleware');
const { asyncHandler } = require('../lib/errorHandler');
const { validate } = require('../lib/validate');
const { listAdminAuditQuerySchema } = require('../schemas/adminAudit.schema');

module.exports = function (app) {
  app.get('/api/v1/admin/audit', validate({ query: listAdminAuditQuerySchema }), requireAdmin, asyncHandler(async (req, res) => {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const offset = (page - 1) * limit;
    const where = [];
    const params = [];
    let pi = 0;

    if (req.query.action) {
      pi++;
      where.push('a.action = $' + pi);
      params.push(req.query.action);
    }
    if (req.query.targetType) {
      pi++;
      where.push('a.target_type = $' + pi);
      params.push(req.query.targetType);
    }
    if (req.query.search) {
      pi++;
      where.push('(u.username ILIKE $' + pi + ' OR u.display_name ILIKE $' + pi + ' OR a.target_id ILIKE $' + pi + ')');
      params.push('%' + req.query.search + '%');
    }

    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const countResult = await pool.query(
      `SELECT COUNT(*)::int AS total
       FROM admin_audit_log a
       LEFT JOIN users u ON u.id = a.actor_id${whereSql}`,
      params
    );
    const total = Number(countResult.rows[0] && countResult.rows[0].total) || 0;

    const result = await pool.query(
      `SELECT a.id, a.actor_id, a.action, a.target_type, a.target_id, a.detail, a.created_at,
              u.username AS actor_username, u.display_name AS actor_display_name
       FROM admin_audit_log a
       LEFT JOIN users u ON u.id = a.actor_id${whereSql}
       ORDER BY a.created_at DESC, a.id DESC
       LIMIT $${pi + 1} OFFSET $${pi + 2}`,
      params.concat([limit, offset])
    );

    res.json({
      items: result.rows.map((r) => ({
        id: r.id,
        actorId: r.actor_id,
        actorUsername: r.actor_username || null,
        actorDisplayName: r.actor_display_name || null,
        action: r.action,
        targetType: r.target_type,
        targetId: r.target_id,
        detail: r.detail || {},
        createdAt: r.created_at,
      })),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  }));
};
