'use strict';

const { ApiError } = require('./ApiError');
const { aiHeadersSchema, aiOverrideSchema } = require('../schemas/ai.schema');
const {
  getProviderByModel,
  getProviderConfig,
  getModelConfig,
  resolveProviderByProtocol,
} = require('../providers');

function parseAiHeaders(req) {
  const parsed = aiHeadersSchema.safeParse(req.headers || {});
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const path = first.path.join('.');
    throw new ApiError(422, path ? first.message + '（' + path + '）' : first.message);
  }

  const headers = parsed.data;
  const apiKey = headers['x-ai-api-key'];
  if (!apiKey) {
    // 应用配置缺失，不是 Qbao 登录失效；必须与 requireAuth 的 401 区分，
    // 否则前端会把 AI Key 问题误判成登录过期并清掉登录态。
    throw new ApiError(422, '缺少 AI API Key，请在设置中配置');
  }
  const model = headers['x-ai-model'] || '';
  const providerName = headers['x-ai-provider'] || getProviderByModel(model) || 'ecnu';
  const useStream = headers['x-ai-stream'] === 'true';

  return { apiKey, model, providerName, useStream };
}

function parseOverride(aiOverride) {
  if (!aiOverride) return null;
  const parsed = aiOverrideSchema.safeParse(aiOverride);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const path = first.path.join('.');
    throw new ApiError(422, path ? first.message + '（' + path + '）' : first.message);
  }
  return parsed.data;
}

// 自定义地址仅用于用户覆盖的 baseUrl；注入到每次适配器调用，避免在最终补题、
// 自检等分支遗漏 options.baseUrl。redirect:error 同时阻断「公网 → 内网」跳转。
function withCustomBaseUrl(provider, baseUrl, rejectRedirects) {
  if (!baseUrl && !rejectRedirects) return provider;
  const wrapped = Object.assign({}, provider);
  if (typeof provider.chatCompletions === 'function') {
    wrapped.chatCompletions = function (apiKey, model, messages, options) {
      return provider.chatCompletions(
        apiKey,
        model,
        messages,
        Object.assign({}, options || {}, { baseUrl, rejectRedirects })
      );
    };
  }
  if (typeof provider.streamChatCompletions === 'function') {
    wrapped.streamChatCompletions = function (apiKey, model, messages, options, onEvent, signal) {
      return provider.streamChatCompletions(
        apiKey,
        model,
        messages,
        Object.assign({}, options || {}, { baseUrl, rejectRedirects }),
        onEvent,
        signal
      );
    };
  }
  return wrapped;
}

// 校验 provider/model，并返回实现适配器与目录配置。
// 任何不匹配都返回 422，不再静默回退到 ECNU。
// aiOverride 来自高级设置：baseUrl / protocol / 单个模型能力覆盖。
function resolveAiTarget(providerName, model, aiOverride) {
  const baseProviderConfig = getProviderConfig(providerName);
  if (!baseProviderConfig) {
    throw new ApiError(422, '未知 AI 供应商：' + providerName);
  }

  const override = parseOverride(aiOverride);
  const protocol = (override && override.protocol) || baseProviderConfig.apiStyle;
  const baseUrl = (override && override.baseUrl) || baseProviderConfig.baseUrl;
  const hasCustomBaseUrl = !!(override && override.baseUrl);

  const providerConfig = Object.assign({}, baseProviderConfig, {
    apiStyle: protocol,
    protocol,
    baseUrl,
    capabilities: Object.assign({}, baseProviderConfig.capabilities || {}),
  });

  const effectiveModel = model || providerConfig.models[0]?.id;
  const catalogModel = effectiveModel ? getModelConfig(providerName, effectiveModel) : null;
  const overrideModel = override && override.modelConfig;
  if (overrideModel && overrideModel.id !== effectiveModel) {
    throw new ApiError(422, '模型覆盖配置与请求模型不一致：' + overrideModel.id + ' ≠ ' + effectiveModel);
  }
  const modelConfig = overrideModel
    ? Object.assign({ id: effectiveModel, name: effectiveModel }, catalogModel || {}, overrideModel)
    : catalogModel;
  if (!effectiveModel || !modelConfig) {
    throw new ApiError(422, '模型与供应商不匹配：' + providerName + '/' + model);
  }

  const provider = resolveProviderByProtocol(providerName, protocol);
  if (!provider) {
    throw new ApiError(422, 'AI 接口协议不支持：' + protocol);
  }

  // 历史别名（如 ecnu-turbo）在调用上游前收敛到规范模型名，避免依赖上游保留旧名。
  const providerModel = modelConfig.aliasOf || effectiveModel;
  return {
    provider: withCustomBaseUrl(provider, baseUrl, hasCustomBaseUrl),
    providerConfig,
    model: providerModel,
    modelConfig,
    isCustomBaseUrl: hasCustomBaseUrl,
  };
}

function normalizeTypeCounts(raw) {
  const input = raw || {};
  const counts = {
    single: clampCount(input.single, 10),
    judge: clampCount(input.judge, 5),
    multi: clampCount(input.multi, 0),
    term: clampCount(input.term, 2),
    short: clampCount(input.short, 1),
  };

  const total = counts.single + counts.judge + counts.multi + counts.term + counts.short;
  if (total === 0) {
    throw new ApiError(422, '至少需要设置一种题型的题量（不能全部为 0）');
  }

  return { counts, total };
}

function clampCount(value, defaultValue) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return defaultValue;
  return Math.max(0, Math.min(50, Math.floor(value)));
}

// 单次出题请求的输出上限。ChatECNU 单模型已支持 128K/256K 输出，但 Qbao
// 一次最多生成 200 道题，按 200×300 + 4096 估算约 64K 已足够。这里保留
// 应用级上限，避免大段输入把 max_tokens 推到官方极限而带来不必要的时间/额度消耗。
const MAX_QUESTION_OUTPUT_TOKENS = 65536;

// 由文本长度和题量估算所需输出 token，并受 provider/model 最大输出限制。
function calculateMaxTokens(textLength, totalQuestions, providerConfig, modelConfig) {
  const baseTokens = Math.max(4096, Math.ceil((textLength || 0) / 2) * 3);
  const perQuestionTokens = 300;
  const needed = baseTokens + totalQuestions * perQuestionTokens;

  const providerMax = Number(
    modelConfig?.maxOutput ||
    providerConfig?.defaults?.maxTokens ||
    providerConfig?.capabilities?.maxOutput ||
    4096
  );

  return Math.min(providerMax, MAX_QUESTION_OUTPUT_TOKENS, Math.max(1024, needed));
}

// 校验并生成传给 OpenAI-compatible 适配器的思考参数。
// 关闭思考时忽略强度；开启时先检查模型能力，再落到模型自己的档位。
function resolveReasoningOptions(requested, target) {
  const input = requested || {};
  const enabled = input.enabled === true;
  if (!enabled) {
    if (input.effort) {
      throw new ApiError(422, 'reasoning.effort 仅在开启思考模式（reasoning.enabled=true）时生效');
    }
    const modelConfig = target && target.modelConfig;
    // DeepSeek 等供应商默认开启思考；仅在模型明确声明了「关闭需要显式参数」时
    // 发送 thinking_disabled，避免等字节的模型错误收到 disabled 字段。
    return modelConfig && modelConfig.explicitThinkingDisable === true
      ? { thinking: false, thinking_disabled: true }
      : { thinking: false };
  }

  const modelConfig = target && target.modelConfig;
  const providerConfig = target && target.providerConfig;
  if (!modelConfig || !modelConfig.thinking) {
    throw new ApiError(
      422,
      '当前模型不支持思考模式：' +
        ((providerConfig && providerConfig.id) || '?') +
        '/' +
        ((target && target.model) || '?')
    );
  }

  const efforts = Array.isArray(modelConfig.reasoningEfforts) ? modelConfig.reasoningEfforts : [];
  const effort = input.effort || modelConfig.defaultReasoningEffort || efforts[0];
  if (effort && efforts.length > 0 && efforts.indexOf(effort) === -1) {
    throw new ApiError(
      422,
      '当前模型不支持思考强度 ' + effort + '，可选：' + efforts.join('/')
    );
  }

  return { thinking: true, reasoning_effort: effort };
}

module.exports = {
  parseAiHeaders,
  resolveAiTarget,
  resolveReasoningOptions,
  normalizeTypeCounts,
  calculateMaxTokens,
  MAX_QUESTION_OUTPUT_TOKENS,
};
