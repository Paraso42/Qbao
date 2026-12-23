// Provider factory — selects the correct AI provider implementation
const {
  getProviderCatalogEntry,
  getModelCatalogEntry,
  getAllProviderCatalogEntries,
} = require('./catalog');
const { createOpenAICompatibleProvider } = require('./openaiCompatible');

// ECNU/DeepSeek/OpenAI 共享 OpenAI-compatible 实现。
const OPENAI_COMPATIBLE_PROVIDERS = {
  ecnu: createOpenAICompatibleProvider({
    name: 'ecnu',
    baseUrl: 'https://chat.ecnu.edu.cn/open/api/v1',
    defaultModel: 'ecnu-plus',
    envKey: 'ECNU_API_KEY',
    supportsJsonSchema(model) {
      return !!(getModelCatalogEntry('ecnu', model) || {}).jsonSchema;
    },
    supportsStreamWithJsonSchema(model) {
      return !!(getModelCatalogEntry('ecnu', model) || {}).jsonSchema;
    },
    // ChatECNU 的并发限制按「用户令牌 + 模型」分别计算：
    // ecnu-max 3 路，ecnu-plus（含 ecnu-turbo 别名）5 路。适配器会按此建队列，
    // 超限时排队并在上游返回 429 时退避重试。
    concurrencyForModel(model) {
      return Number((getModelCatalogEntry('ecnu', model) || {}).concurrency) || 0;
    },
    retryOn429: true,
    queue: { maxQueue: 20, maxWaitMs: 120000 },
  }),
  deepseek: createOpenAICompatibleProvider({
    name: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    defaultModel: 'deepseek-flash',
    envKey: 'DEEPSEEK_API_KEY',
    // 官方 DeepSeek 不支持 json_schema，由 responseFormatFor 默认降级为 json_object；
    // 自定义模型显式开启 jsonSchema 时应原样下发（例如把该记录指向支持 schema 的兼容服务）。
    supportsJsonSchema() { return false; },
    supportsStreamWithJsonSchema() { return true; },
  }),
  openai: createOpenAICompatibleProvider({
    name: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o',
    envKey: 'OPENAI_API_KEY',
    supportsJsonSchema() { return true; },
    supportsStreamWithJsonSchema() { return true; },
  }),
};

function getProvider(name) {
  if (!name) return OPENAI_COMPATIBLE_PROVIDERS.ecnu;
  const id = name.toLowerCase();
  if (OPENAI_COMPATIBLE_PROVIDERS[id]) return OPENAI_COMPATIBLE_PROVIDERS[id];
  if (id === 'gemini') return require('./gemini');
  return OPENAI_COMPATIBLE_PROVIDERS.ecnu; // 兼容旧调用；生成/测试接口已通过 resolveProvider 严格校验。
}

function getProviderByModel(model) {
  if (!model) return 'ecnu';
  if (model.startsWith('ecnu-')) return 'ecnu';
  if (model.startsWith('deepseek-')) return 'deepseek';
  if (model.startsWith('gpt-') || model.startsWith('o1') || model.startsWith('o3')) return 'openai';
  if (model.startsWith('gemini-')) return 'gemini';
  return 'ecnu';
}

function getProviderConfig(name) {
  return getProviderCatalogEntry(name);
}

function getAllProviders() {
  return getAllProviderCatalogEntries();
}

// 按接口协议选择适配器。内置 provider 的默认 apiStyle 与目录一致；高级设置
// 允许覆盖 protocol（openai-compatible / gemini），因此不能在解析目标时只看 provider id。
// 例如 Gemini 协议被改到 DeepSeek 记录上时，仍必须使用 Gemini 的请求/响应格式。
function resolveProviderByProtocol(name, protocol) {
  const config = getProviderConfig(name);
  if (!config) return null;
  const style = String(protocol || config.apiStyle || '').toLowerCase();
  if (style === 'gemini') return require('./gemini');
  if (style === 'openai-compatible') {
    if (isOpenAICompatibleProviderId(config.id)) return OPENAI_COMPATIBLE_PROVIDERS[config.id];
    // Gemini 记录切到 OpenAI 兼容协议时，使用通用 OpenAI 适配器；baseUrl
    // 会由请求目标注入，不需要在这里改模块级默认值。
    return OPENAI_COMPATIBLE_PROVIDERS.openai;
  }
  return null;
}

function isOpenAICompatibleProviderId(id) {
  return id === 'ecnu' || id === 'deepseek' || id === 'openai';
}

// 严格解析：未知 provider 返回 null，供生成/测试接口做 422 校验。
function resolveProvider(name) {
  const config = getProviderConfig(name);
  if (!config) return null;
  return resolveProviderByProtocol(config.id, config.apiStyle);
}

function getModelConfig(providerName, modelId) {
  return getModelCatalogEntry(providerName, modelId);
}

module.exports = {
  getProvider,
  getProviderByModel,
  getProviderConfig,
  getAllProviders,
  getModelConfig,
  resolveProvider,
  resolveProviderByProtocol,
};