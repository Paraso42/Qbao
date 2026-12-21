'use strict';

const { z } = require('zod');

const listAdminAuditQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  action: z.string().trim().max(64).optional(),
  targetType: z.string().trim().max(32).optional(),
  search: z.string().trim().max(100).optional(),
});

module.exports = { listAdminAuditQuerySchema };
