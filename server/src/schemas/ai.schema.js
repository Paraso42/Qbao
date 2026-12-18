'use strict';

const { z } = require('zod');
const {
  MAX_AI_IMAGES,
  MAX_AI_IMAGE_TOTAL_CHARS,
  parseAiImageUrl,
  totalAiImageChars,
} = require('../lib/aiImages');

// 用户自持 AI Key，由前端放在请求头中；服务端只校验不落库。
const aiHeadersSchema = z.object({
  'x-ai-api-key': z.string({
    required_error: '缺少 AI API Key',
    invalid_type_error: 'x-ai-api-key 必须是字符串',
  }).trim().min(10, 'AI API Key 过短').max(512, 'AI API Key 过长').optional(),
  'x-ai-model': z.string({ invalid_type_error: 'x-ai-model 必须是字符串' })
    .trim().min(1, '缺少模型').max(128, '模型名过长')
    .optional(),
  'x-ai-provider': z.string({ invalid_type_error: 'x-ai-provider 必须是字符串' })
    .trim().min(1, '缺少供应商').max(64, '供应商名过长')
    .optional(),
  'x-ai-stream': z.enum(['true', 'false']).optional(),
});

const typeCountsSchema = z.object({
  single: z.number({ invalid_type_error: 'single 必须是数字' }).int().min(0).max(50).optional(),
  judge: z.number({ invalid_type_error: 'judge 必须是数字' }).int().min(0).max(50).optional(),
  term: z.number({ invalid_type_error: 'term 必须是数字' }).int().min(0).max(50).optional(),
  short: z.number({ invalid_type_error: 'short 必须是数字' }).int().min(0).max(50).optional(),
}).refine((value) => {
  const total = ['single', 'judge', 'term', 'short'].reduce((sum, key) => sum + (value[key] || 0), 0);
  return total <= 200;
}, { message: '单次生成题目总数不能超过 200 道' });

// ChatECNU 思考模式：关闭时不发送任何思考参数；开启后按模型支持的强度档位发送。
// 具体档位由 providers/catalog.js 校验（ecnu-max: low/high/max，
// ecnu-plus: low/medium/xhigh）。
const reasoningSchema = z.object({
  enabled: z.boolean({ invalid_type_error: 'reasoning.enabled 必须是布尔值' }).optional(),
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max'], {
    errorMap: () => ({ message: 'reasoning.effort 必须是 low/medium/high/xhigh/max 之一' }),
  }).optional(),
});

// 图像输入：只接受公开 http(s) 链接或 png/jpeg/webp 的 base64 data URL。
// 前端会先压缩；这里再兜一层数量/单图/总量上限（防绕过客户端直接打接口）。
const aiImageUrlSchema = z.string({
  invalid_type_error: 'imageUrls 必须是图片地址字符串数组',
}).trim().superRefine((value, ctx) => {
  const result = parseAiImageUrl(value);
  if (!result.ok) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: result.error });
  }
});

const aiImageUrlsSchema = z.array(aiImageUrlSchema)
  .max(MAX_AI_IMAGES, '一次最多提供 ' + MAX_AI_IMAGES + ' 张图片')
  .superRefine((urls, ctx) => {
    if (totalAiImageChars(urls) > MAX_AI_IMAGE_TOTAL_CHARS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '图片资料总体积过大，请减少图片数量或压缩后再试',
      });
    }
  })
  .optional();

const chapterHistorySchema = z.object({
  totalQuestions: z.number().int().min(0).optional(),
  totalAnswered: z.number().int().min(0).optional(),
  totalWrong: z.number().int().min(0).optional(),
  tagStats: z.record(z.object({
    total: z.number().int().min(0).optional(),
    correct: z.number().int().min(0).optional(),
    wrong: z.number().int().min(0).optional(),
  })).optional(),
  topWrongTags: z.array(z.string().max(128)).max(20).optional(),
}).optional();

const aiGenerateBodySchema = z.object({
  textContent: z.string({ invalid_type_error: 'textContent 必须是字符串' })
    .max(2_000_000, 'textContent 过长')
    .optional()
    .default(''),
  imageUrls: aiImageUrlsSchema,
  typeCounts: typeCountsSchema.optional(),
  prompt: z.string({ invalid_type_error: 'prompt 必须是字符串' })
    .max(20000, 'prompt 过长')
    .optional(),
  chapterHistory: chapterHistorySchema,
  chapterId: z.string().trim().max(64).nullable().optional(),
    selfCheck: z.boolean({ invalid_type_error: 'selfCheck 必须是布尔值' }).optional().default(false),
    reasoning: reasoningSchema.optional(),
});

const aiTestBodySchema = z.object({
  message: z.string().max(2000).optional(),
  reasoning: reasoningSchema.optional(),
});

module.exports = {
  aiHeadersSchema,
  reasoningSchema,
  aiGenerateBodySchema,
  aiTestBodySchema,
};
