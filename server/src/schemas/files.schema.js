'use strict';

const { z } = require('zod');

const listFilesQuerySchema = z.object({
  pool: z.enum(['true', 'false']).optional(),
  chapter_id: z.string().trim().max(64).optional(),
});

const idParamsSchema = z.object({
  id: z.coerce.number({ invalid_type_error: 'id 必须是数字' })
    .int('id 必须是整数')
    .positive('id 必须为正数'),
});

const assignFileBodySchema = z.object({
  chapterId: z.string({ required_error: '缺少 chapterId' })
    .trim().min(1, '缺少 chapterId')
    .max(64, 'chapterId 过长'),
});

const fileChapterParamsSchema = idParamsSchema.extend({
  chapterId: z.string().trim().min(1, '缺少 chapterId').max(64, 'chapterId 过长'),
});

const extendBatchBodySchema = z.object({
  fileIds: z.array(z.coerce.number().int().positive()).min(1, '请选择要续期的文件').max(100, '一次最多续期 100 个文件'),
  requestId: z.string().trim().min(8).max(80).optional(),
});

module.exports = {
  listFilesQuerySchema,
  idParamsSchema,
  assignFileBodySchema,
  fileChapterParamsSchema,
  extendBatchBodySchema,
};
