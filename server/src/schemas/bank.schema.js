'use strict';

const { z } = require('zod');
const { BANK_LIMITS } = require('../config/bank');

const bankId = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_.:-]+$/, 'ID 格式不正确');
const chapterId = z.string().trim().min(1, 'chapterId 必填').max(128);

const questionUpsert = z.object({
  type: z.literal('question.upsert'),
  qid: bankId,
  chapterId,
  payload: z.record(z.unknown(), { invalid_type_error: '题目内容必须是对象' }),
  answer: z.unknown().optional(),
});

const questionAnswer = z.object({
  type: z.literal('question.answer'),
  qid: bankId,
  answer: z.unknown(),
});

const questionDelete = z.object({
  type: z.literal('question.delete'),
  qid: bankId,
});

const roundUpsert = z.object({
  type: z.literal('round.upsert'),
  rid: bankId,
  chapterId,
  questionIds: z.array(bankId).max(BANK_LIMITS.maxRoundQuestions, '单轮题目数量超过上限'),
  userAnswers: z.array(z.unknown()).max(BANK_LIMITS.maxRoundQuestions, '单轮答案数量超过上限'),
  currentIdx: z.number().int().min(0).optional(),
  meta: z.record(z.unknown()).optional(),
});

const roundDelete = z.object({
  type: z.literal('round.delete'),
  rid: bankId,
});

const bankOperationSchema = z.discriminatedUnion('type', [
  questionUpsert,
  questionAnswer,
  questionDelete,
  roundUpsert,
  roundDelete,
]);

const bankSyncSchema = z.object({
  baseRev: z.number({ invalid_type_error: 'baseRev 必须是数字' })
    .int('baseRev 必须是整数')
    .min(1, 'baseRev 必须为正数'),
  ops: z.array(bankOperationSchema).max(BANK_LIMITS.maxBatchOps, '单次题库操作数量超过上限'),
});

const bankListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  cursor: z.string().max(512).optional(),
});

const bankChangesQuerySchema = z.object({
  since: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

const bankChapterParamsSchema = z.object({
  chapterId: z.string().trim().min(1, 'chapterId 必填').max(128),
});

module.exports = {
  bankId,
  chapterId,
  bankOperationSchema,
  bankSyncSchema,
  bankListQuerySchema,
  bankChangesQuerySchema,
  bankChapterParamsSchema,
};
