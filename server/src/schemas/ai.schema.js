'use strict';

const { z } = require('zod');
const {
  MAX_AI_IMAGES,
  MAX_AI_IMAGE_TOTAL_CHARS,
  parseAiImageUrl,
  totalAiImageChars,
} = require('../lib/aiImages');
const { validateAiBaseUrl } = require('../lib/aiEndpoint');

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
  multi: z.number({ invalid_type_error: 'multi 必须是数字' }).int().min(0).max(50).optional(),
  term: z.number({ invalid_type_error: 'term 必须是数字' }).int().min(0).max(50).optional(),
  short: z.number({ invalid_type_error: 'short 必须是数字' }).int().min(0).max(50).optional(),
}).refine((value) => {
  const total = ['single', 'judge', 'multi', 'term', 'short'].reduce((sum, key) => sum + (value[key] || 0), 0);
  return total <= 200;
}, { message: '单次生成题目总数不能超过 200 道' })
  .refine((value) => {
    const total = ['single', 'judge', 'multi', 'term', 'short'].reduce((sum, key) => sum + (value[key] || 0), 0);
    return total > 0;
  }, { message: '至少需要设置一种题型的题量（不能全部为 0）' });

// 不定项选择题的生成/判定个性化设置。partialCredit 只作用于客户端判分，
// 其余字段约束 AI 生成：选项数 3~8、是否允许只有一个正确项、是否允许全部正确。
const multiQuestionSettingsSchema = z.object({
  optionCount: z.number({ invalid_type_error: '不定项选项数量必须是数字' }).int().min(3).max(8).optional(),
  partialCredit: z.boolean({ invalid_type_error: 'partialCredit 必须是布尔值' }).optional(),
  allowSingleCorrect: z.boolean({ invalid_type_error: 'allowSingleCorrect 必须是布尔值' }).optional(),
  allowAllCorrect: z.boolean({ invalid_type_error: 'allowAllCorrect 必须是布尔值' }).optional(),
});

const questionSettingsSchema = z.object({
  multi: multiQuestionSettingsSchema.optional(),
}).optional();

// ChatECNU 思考模式：关闭时不发送任何思考参数；开启后按模型支持的强度档位发送。
// 具体档位由 providers/catalog.js 校验（ecnu-max: low/high/max，
// ecnu-plus: low/high/xhigh）。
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

// 高级设置：允许用户覆盖当前 provider 的接口地址、协议和模型能力。
// 这些值会随每次生成请求暂存到任务 request_json；API Key 仍只在请求头/内存中。
const aiBaseUrlSchema = z.string({
  invalid_type_error: 'baseUrl 必须是字符串',
}).trim().max(2048, 'baseUrl 过长').superRefine((value, ctx) => {
  const result = validateAiBaseUrl(value);
  if (!result.ok) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: result.error });
  }
}).transform((value) => value.replace(/\/+$/, ''));

const reasoningEffortEnum = z.enum(['low', 'medium', 'high', 'xhigh', 'max'], {
  errorMap: () => ({ message: '思考强度必须是 low/medium/high/xhigh/max 之一' }),
});

const aiModelOverrideSchema = z.object({
  id: z.string({ invalid_type_error: '模型 id 必须是字符串' }).trim().min(1, '模型 id 不能为空').max(128, '模型 id 过长'),
  name: z.string().trim().max(200).optional(),
  context: z.number().int().min(1024, 'context 过小').max(10_000_000, 'context 过大').optional(),
  maxOutput: z.number().int().min(1, 'maxOutput 必须大于 0').max(1_000_000, 'maxOutput 过大').optional(),
  vision: z.boolean().optional(),
  thinking: z.boolean().optional(),
  reasoningEfforts: z.array(reasoningEffortEnum).max(8, '思考强度档位过多').optional(),
  defaultReasoningEffort: reasoningEffortEnum.optional(),
  jsonSchema: z.boolean().optional(),
  jsonObject: z.boolean().optional(),
  streaming: z.boolean().optional(),
  explicitThinkingDisable: z.boolean().optional(),
  aliasOf: z.string().trim().min(1).max(128).optional(),
}).superRefine((value, ctx) => {
  if (Array.isArray(value.reasoningEfforts)) {
    if (new Set(value.reasoningEfforts).size !== value.reasoningEfforts.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: '思考强度档位不能重复', path: ['reasoningEfforts'] });
    }
    if (value.defaultReasoningEffort && value.reasoningEfforts.length > 0 &&
      !value.reasoningEfforts.includes(value.defaultReasoningEffort)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '默认思考强度必须包含在 reasoningEfforts 中',
        path: ['defaultReasoningEffort'],
      });
    }
  }
});

const aiOverrideSchema = z.object({
  baseUrl: aiBaseUrlSchema.optional(),
  protocol: z.enum(['openai-compatible', 'gemini'], {
    errorMap: () => ({ message: '协议必须是 openai-compatible 或 gemini' }),
  }).optional(),
  modelConfig: aiModelOverrideSchema.optional(),
});

// 内测「新考点独立出题」的开关快照。字段只在用户已开启开关时由新版客户端提交；
// 缺省表示关闭。服务端只把它用于后台任务的新题部分，不改旧客户端的出题请求。
const newTopicBetaSchema = z.object({
  newTarget: z.number({ invalid_type_error: 'newTopicBeta.newTarget 必须是数字' }).int().min(0).max(200),
  errorTags: z.array(z.string().trim().min(1).max(200)).max(300).optional().default([]),
  reviewTags: z.array(z.string().trim().min(1).max(200)).max(300).optional().default([]),
  newTopicTags: z.array(z.string().trim().min(1).max(200)).max(300).optional().default([]),
}).strict();

const aiGenerateBodySchema = z.object({
  textContent: z.string({ invalid_type_error: 'textContent 必须是字符串' })
    .max(2_000_000, 'textContent 过长')
    .optional()
    .default(''),
  // 仅用于调用方明确提供的“独立正文”。页面出题的章节资料只能来自文件池；
  // 旧客户端未带该标志时，章节里提交的 textContent 会被忽略。
  inlineText: z.boolean().optional(),
  imageUrls: aiImageUrlsSchema,
  typeCounts: typeCountsSchema.optional(),
  questionSettings: questionSettingsSchema,
  prompt: z.string({ invalid_type_error: 'prompt 必须是字符串' })
    .max(20000, 'prompt 过长')
    .optional(),
  chapterHistory: chapterHistorySchema,
  chapterId: z.string().trim().max(64).nullable().optional(),
  // 客户端每次点击生成的幂等标识；同键重试只会得到原任务。
  clientRequestId: z.string().trim().min(8, '提交标识过短').max(80, '提交标识过长').optional(),
  selfCheck: z.boolean({ invalid_type_error: 'selfCheck 必须是布尔值' }).optional().default(false),
  newTopicBeta: newTopicBetaSchema.optional(),
  reasoning: reasoningSchema.optional(),
  aiOverride: aiOverrideSchema.optional(),
});

const aiTestBodySchema = z.object({
  message: z.string().max(2000).optional(),
  reasoning: reasoningSchema.optional(),
  aiOverride: aiOverrideSchema.optional(),
});

module.exports = {
  aiHeadersSchema,
  reasoningSchema,
  aiOverrideSchema,
  aiModelOverrideSchema,
  aiGenerateBodySchema,
  aiTestBodySchema,
};
