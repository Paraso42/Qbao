'use strict';

// 出题 JSON Schema（v3.28）
// 从 ai.routes.js 迁出，供主生成路径与补题（top-up）/纠正性重试共用。

const aiQuestionSchema = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      type: { type: 'string', enum: ['single', 'judge', 'multi', 'term', 'short'] },
      question: { type: 'string' },
      options: { type: 'array', items: { type: 'string' } },
      // 单选/判断用整数；不定项用整数数组。anyOf 是 OpenAI 兼容结构化输出较通用的写法。
      answer: {
        anyOf: [
          { type: 'integer' },
          { type: 'array', items: { type: 'integer' }, minItems: 1 }
        ]
      },
      tag: { type: 'string' },
      strategy: { type: 'string', enum: ['error', 'review', 'new'] },
      explanation: { type: 'string' }
    },
    required: ['type', 'question', 'tag', 'strategy', 'explanation']
  }
};

module.exports = { aiQuestionSchema };