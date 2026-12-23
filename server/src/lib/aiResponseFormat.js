'use strict';

// 统一决定「发往上游的结构化输出参数」。
// 任务队列与 /ai/generate 曾经各写一套（任务甚至没带 response_format），
// 导致同一 Provider 在两条链路拿到不同约束；集中后新增 Provider/模型时只改这里。
const { aiQuestionSchema } = require('./aiQuestionSchema');

function responseFormatFor({ provider, providerName, model, modelConfig }) {
  // Gemini 适配器使用 JSON MIME，不接收 OpenAI 风格 response_format。
  if (provider && provider.name === 'gemini') return null;

  // 用户高级设置覆盖模型能力后，以覆盖后的模型配置为准；这样用户可以给
  // 自定义模型明确开启/关闭 json_schema / json_object，而不必只依赖内置目录。
  // 若调用者只传了部分覆盖字段（例如仅 maxOutput），仍回落到原来的供应商默认。
  if (modelConfig) {
    if (modelConfig.jsonSchema === true) {
      return {
        type: 'json_schema',
        json_schema: { name: 'questions', schema: aiQuestionSchema },
      };
    }
    if (modelConfig.jsonObject === true) return { type: 'json_object' };
    if (typeof modelConfig.jsonSchema === 'boolean' || typeof modelConfig.jsonObject === 'boolean') return null;
  }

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
