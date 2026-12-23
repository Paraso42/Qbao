'use strict';

const { z } = require('zod');
const { newPasswordSchema } = require('./password.schema');

const userIdParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
});

const updateMeSchema = z.object({
  displayName: z.string().trim().min(1, '昵称不能为空').max(128, '昵称最多 128 个字符').optional(),
  password: z.string().min(1).max(256).optional(),
  newPassword: newPasswordSchema.optional(),
}).strict();

const avatarBodySchema = z.object({
  avatar: z.string().max(2_000_000, '头像编码过大').nullable().optional(),
}).strict();

const adminListUsersQuerySchema = z.object({
  page: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  role: z.enum(['admin', 'user']).optional(),
  banned: z.enum(['true', 'false']).optional(),
  search: z.string().trim().max(100).optional(),
}).strict();

const adminUpdateUserSchema = z.object({
  displayName: z.string().trim().min(1, '昵称不能为空').max(128).optional(),
  role: z.enum(['admin', 'user']).optional(),
  password: newPasswordSchema.optional(),
}).strict();

const banUserSchema = z.object({
  banned: z.boolean({ required_error: '缺少 banned 字段' }),
}).strict();

module.exports = {
  userIdParamsSchema,
  updateMeSchema,
  avatarBodySchema,
  adminListUsersQuerySchema,
  adminUpdateUserSchema,
  banUserSchema,
};
