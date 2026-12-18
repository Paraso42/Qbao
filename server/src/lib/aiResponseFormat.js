'use strict';

// 统一决定「发往上游的结构化输出参数」。
// 任务队列与 /ai/generate 曾经各写一套（任务甚至没带 response_format），
// 导致同一 Provider 在两条链路拿到不同约束；集中后新增 Provider/模型时只改这里。
const { aiQuestionSchema } = require('./aiQuestionSchema');

function responseFormatFor({ provider, providerName, model }) {
  if (provider && typeof provider.supportsJsonSchema === 'function' && provider.supportsJsonSchema(model)) {
    return {
      type: 'json_schema',
      json_schema: { name: 'questions', schema: aiQuestionSchema },
    };
  }
  if (providerName === 'deepseek') {
    return { type: 'json_object' };
  }
  return null;
}

module.exports = { responseFormatFor };
