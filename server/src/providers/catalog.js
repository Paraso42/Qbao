'use strict';

// AI Provider/Model 能力目录（v3.27）
// 这是后端 AI 配置的唯一事实源。
// 前端 GET /api/v1/ai/providers 读取这里，不再维护不准确的本地 fallback；
// ai.routes.js 在生成/测试前用这里校验 provider 与 model 的匹配关系。

const AI_PROVIDER_CATALOG = {
  ecnu: {
    id: 'ecnu',
    name: 'ChatECNU（华师大）',
    description: '华东师范大学官方模型服务。个人项目不接入学校 OA，使用学校开放平台的 API Key 即可调用。',
    apiStyle: 'openai-compatible',
    authStyle: 'bearer',
    baseUrl: 'https://chat.ecnu.edu.cn/open/api/v1',
    supportsCustomBaseUrl: true,
    keyHelpUrl: 'https://aiconsole.ecnu.edu.cn/#/api-key',
    docsUrl: 'https://developer.ecnu.edu.cn/vitepress/llm/model.html',
    // 2026-12-21 核对官方开发者文档：当前对话模型收敛为 ecnu-max
    // （DeepSeek-V4.1-Flash-1214）与 ecnu-plus（Qwen4-35B-A3B）。
    // 两者均支持图像理解、结构化输出与思考模式，上下文 512K / 输出上限 256K。
    // 思考强度：max 为 low/high/max，plus 为 low/high/xhigh。
    // 历史名称 ecnu-turbo 仍作为 ecnu-plus 的兼容别名保留，避免旧配置失效。
    capabilities: {
      streaming: true,
      jsonSchema: true,
      jsonObject: true,
      vision: true,
      thinking: true,
      maxContext: 524288,
      maxOutput: 262144,
    },
    defaults: { temperature: 0.7, maxTokens: 4096 },
    models: [
      {
        id: 'ecnu-max',
        name: 'ecnu-max（旗舰 · 推荐）',
        description: 'DeepSeek Flash 系列（DeepSeek-V4.1-Flash-1214），能力更强，适合复杂资料与高质量出题；额度消耗高于 ecnu-plus',
        recommended: true,
        streaming: true,
        jsonSchema: true,
        jsonObject: true,
        vision: true,
        thinking: true,
        reasoningEfforts: ['low', 'high', 'max'],
        defaultReasoningEffort: 'high',
        context: 524288,
        maxOutput: 262144,
        concurrency: 3,
      },
      {
        id: 'ecnu-plus',
        name: 'ecnu-plus（通用 · 更省额度）',
        description: 'Qwen 系列模型（Qwen4-35B-A3B），响应快、额度消耗更省，适合日常出题',
        streaming: true,
        jsonSchema: true,
        jsonObject: true,
        vision: true,
        thinking: true,
        reasoningEfforts: ['low', 'high', 'xhigh'],
        defaultReasoningEffort: 'high',
        context: 524288,
        maxOutput: 262144,
        concurrency: 5,
      },
      {
        id: 'ecnu-turbo',
        name: 'ecnu-turbo（旧版兼容）',
        description: 'ecnu-plus 的历史兼容别名，仅保留给旧配置',
        aliasOf: 'ecnu-plus',
        legacy: true,
        streaming: true,
        jsonSchema: true,
        jsonObject: true,
        vision: true,
        thinking: true,
        reasoningEfforts: ['low', 'high', 'xhigh'],
        defaultReasoningEffort: 'high',
        context: 524288,
        maxOutput: 262144,
        concurrency: 5,
      },
    ],
  },

  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    apiStyle: 'openai-compatible',
    authStyle: 'bearer',
    baseUrl: 'https://api.deepseek.com',
    supportsCustomBaseUrl: true,
    // 2026-12-23 跟进 DeepSeek 当前目录：
    // - deepseek-flash 对应 DeepSeek-V4.1-Flash-1214，支持图像理解与思考模式；
    // - deepseek-v4-pro 对应 DeepSeek-V4-Pro-0813，不支持图像理解；
    // - 两者上下文 1M、最大输出 384K，思考默认开启，强度可选 low/high/max；
    // - 旧名 deepseek-v4-flash 仍可调用并映射到 deepseek-flash，保留为兼容别名。
    // - DeepSeek 默认开启思考，因此关闭时必须显式发送 thinking={type:'disabled'}。
    capabilities: {
      streaming: true,
      jsonSchema: false,
      jsonObject: true,
      vision: true,
      thinking: true,
      maxContext: 1048576,
      maxOutput: 393216,
    },
    defaults: { temperature: 0.7, maxTokens: 4096 },
    keyHelpUrl: 'https://platform.deepseek.com/api_keys',
    docsUrl: 'https://api-docs.deepseek.com/zh-cn/',
    models: [
      {
        id: 'deepseek-flash',
        name: 'deepseek-flash（V4.1 Flash · 推荐）',
        description: 'DeepSeek-V4.1-Flash-1214，支持图像理解与思考模式，1M 上下文、最大输出 384K',
        recommended: true,
        streaming: true,
        jsonSchema: false,
        jsonObject: true,
        vision: true,
        thinking: true,
        reasoningEfforts: ['low', 'high', 'max'],
        defaultReasoningEffort: 'high',
        context: 1048576,
        maxOutput: 393216,
        explicitThinkingDisable: true,
      },
      {
        id: 'deepseek-v4-pro',
        name: 'deepseek-v4-pro（V4 Pro）',
        description: 'DeepSeek-V4-Pro-0813，支持思考模式，1M 上下文、最大输出 384K',
        streaming: true,
        jsonSchema: false,
        jsonObject: true,
        vision: false,
        thinking: true,
        reasoningEfforts: ['low', 'high', 'max'],
        defaultReasoningEffort: 'high',
        context: 1048576,
        maxOutput: 393216,
        explicitThinkingDisable: true,
      },
      {
        id: 'deepseek-v4-flash',
        name: 'deepseek-v4-flash（旧名兼容）',
        description: 'deepseek-flash 的历史兼容别名，仅保留给旧配置',
        aliasOf: 'deepseek-flash',
        legacy: true,
        streaming: true,
        jsonSchema: false,
        jsonObject: true,
        vision: true,
        thinking: true,
        reasoningEfforts: ['low', 'high', 'max'],
        defaultReasoningEffort: 'high',
        context: 1048576,
        maxOutput: 393216,
        explicitThinkingDisable: true,
      },
    ],
  },

  openai: {
    id: 'openai',
    name: 'OpenAI ChatGPT',
    apiStyle: 'openai-compatible',
    authStyle: 'bearer',
    baseUrl: 'https://api.openai.com/v1',
    supportsCustomBaseUrl: true,
    capabilities: {
      streaming: true,
      jsonSchema: true,
      jsonObject: true,
      vision: true,
      maxContext: 128000,
      maxOutput: 16384,
    },
    defaults: { temperature: 0.7, maxTokens: 4096 },
    models: [
      { id: 'gpt-4o', name: 'gpt-4o', streaming: true, jsonSchema: true, context: 128000, maxOutput: 16384 },
      { id: 'gpt-4o-mini', name: 'gpt-4o-mini', streaming: true, jsonSchema: true, context: 128000, maxOutput: 16384 },
      { id: 'gpt-4.1', name: 'gpt-4.1', streaming: true, jsonSchema: true, context: 1048576, maxOutput: 32768 },
    ],
  },

  gemini: {
    id: 'gemini',
    name: 'Google Gemini',
    apiStyle: 'gemini',
    authStyle: 'query-param',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    supportsCustomBaseUrl: true,
    capabilities: {
      streaming: true,
      jsonSchema: false,
      jsonObject: true,
      vision: true,
      maxContext: 1048576,
      maxOutput: 8192,
    },
    defaults: { temperature: 0.7, maxTokens: 4096 },
    models: [
      { id: 'gemini-2.5-flash', name: 'gemini-2.5-flash', streaming: true, jsonSchema: false, context: 1048576, maxOutput: 8192 },
      { id: 'gemini-2.5-pro', name: 'gemini-2.5-pro', streaming: true, jsonSchema: false, context: 1048576, maxOutput: 65536 },
    ],
  },
};

function getProviderCatalogEntry(providerName) {
  const id = String(providerName || '').toLowerCase();
  return AI_PROVIDER_CATALOG[id] || null;
}

function getModelCatalogEntry(providerName, modelId) {
  const provider = getProviderCatalogEntry(providerName);
  if (!provider) return null;
  const model = String(modelId || '').trim();
  return provider.models.find((m) => m.id === model) || null;
}

function getAllProviderCatalogEntries() {
  return Object.values(AI_PROVIDER_CATALOG).map((provider) => ({
    id: provider.id,
    name: provider.name,
    description: provider.description || '',
    apiStyle: provider.apiStyle,
    authStyle: provider.authStyle,
    baseUrl: provider.baseUrl,
    supportsCustomBaseUrl: provider.supportsCustomBaseUrl,
    keyHelpUrl: provider.keyHelpUrl || '',
    docsUrl: provider.docsUrl || '',
    capabilities: { ...provider.capabilities },
    defaults: { ...provider.defaults },
    models: provider.models.map((model) => ({ ...model })),
  }));
}

module.exports = {
  AI_PROVIDER_CATALOG,
  getProviderCatalogEntry,
  getModelCatalogEntry,
  getAllProviderCatalogEntries,
};
