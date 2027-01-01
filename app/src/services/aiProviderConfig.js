// AI 高级配置：provider 覆盖、模型能力与可导入/导出的 JSON 配置。
// 放在纯服务层，设置页、store、持久化迁移共用同一套归一化逻辑。

export const AI_PROTOCOL_OPTIONS = [
  { value: 'openai-compatible', label: 'OpenAI Chat Completions' },
  { value: 'gemini', label: 'Gemini API' },
]

export const AI_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
export const AI_MAX_MODELS = 64
// 华师大 turbo 已不再适合出题，新目录、旧覆盖和配置文件统一剔除。
// 旧配置里选中的 ecnu-turbo 由 store 迁移到 ecnu-plus。
export const AI_RETIRED_MODELS = new Map([['ecnu-turbo', 'ecnu-plus']])
const PROTOCOL_VALUES = new Set(AI_PROTOCOL_OPTIONS.map((item) => item.value))
const EFFORT_VALUES = new Set(AI_REASONING_EFFORTS)
const CONFIG_KEYS = new Set([
  'schemaVersion',
  'provider',
  'model',
  'baseUrl',
  'protocol',
  'models',
  'thinking',
  'reasoningEffort',
  'selfCheck',
  'newTopicBeta',
])

function asString(value, max, fallback = '') {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

function asInt(value, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const n = Math.floor(value)
  if (n < min || n > max) return undefined
  return n
}

function normalizeModel(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const id = asString(raw.id, 128)
  if (!id) return null

  const model = { id }
  const name = asString(raw.name, 200, id)
  model.name = name || id
  if (typeof raw.description === 'string' && raw.description.trim()) {
    model.description = asString(raw.description, 2000)
  }
  if (raw.recommended === true) model.recommended = true
  if (typeof raw.streaming === 'boolean') model.streaming = raw.streaming
  if (typeof raw.jsonSchema === 'boolean') model.jsonSchema = raw.jsonSchema
  if (typeof raw.jsonObject === 'boolean') model.jsonObject = raw.jsonObject
  if (typeof raw.vision === 'boolean') model.vision = raw.vision
  if (typeof raw.thinking === 'boolean') model.thinking = raw.thinking
  if (typeof raw.explicitThinkingDisable === 'boolean') {
    model.explicitThinkingDisable = raw.explicitThinkingDisable
  }
  if (Array.isArray(raw.reasoningEfforts)) {
    const efforts = []
    for (const item of raw.reasoningEfforts) {
      if (typeof item === 'string' && EFFORT_VALUES.has(item) && !efforts.includes(item)) efforts.push(item)
    }
    if (efforts.length > 0) {
      model.reasoningEfforts = efforts
      const def = typeof raw.defaultReasoningEffort === 'string' && efforts.includes(raw.defaultReasoningEffort)
        ? raw.defaultReasoningEffort
        : (raw.defaultReasoningEffort && efforts.includes(raw.defaultReasoningEffort) ? raw.defaultReasoningEffort : '')
      if (def) model.defaultReasoningEffort = def
    }
  } else if (typeof raw.defaultReasoningEffort === 'string' && EFFORT_VALUES.has(raw.defaultReasoningEffort)) {
    model.defaultReasoningEffort = raw.defaultReasoningEffort
  }
  const context = asInt(raw.context, 1024, 10000000)
  if (context) model.context = context
  const maxOutput = asInt(raw.maxOutput, 1, 1000000)
  if (maxOutput) model.maxOutput = maxOutput
  if (typeof raw.aliasOf === 'string' && raw.aliasOf.trim()) model.aliasOf = asString(raw.aliasOf, 128)
  if (raw.legacy === true) model.legacy = true
  const concurrency = asInt(raw.concurrency, 0, 100)
  if (concurrency !== undefined) model.concurrency = concurrency
  return model
}

export function normalizeModelList(raw) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const out = []
  for (const item of raw) {
    if (out.length >= AI_MAX_MODELS) break
    const model = normalizeModel(item)
    if (!model || AI_RETIRED_MODELS.has(model.id) || seen.has(model.id)) continue
    seen.add(model.id)
    out.push(model)
  }
  return out
}

export function migrateAiModelId(modelId) {
  const id = String(modelId || '').trim()
  return AI_RETIRED_MODELS.get(id) || id
}

export function normalizeProviderOverride(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const out = {}
  if (typeof raw.baseUrl === 'string' && raw.baseUrl.trim()) {
    out.baseUrl = asString(raw.baseUrl, 2048)
  }
  if (typeof raw.protocol === 'string' && PROTOCOL_VALUES.has(raw.protocol)) {
    out.protocol = raw.protocol
  }
  if (Array.isArray(raw.models)) {
    const models = normalizeModelList(raw.models)
    if (models.length > 0) out.models = models
  }
  return Object.keys(out).length > 0 ? out : null
}

export function normalizeProviderOverrides(raw) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [providerId, value] of Object.entries(raw)) {
    if (!providerId || providerId.length > 64) continue
    const normalized = normalizeProviderOverride(value)
    if (normalized) out[providerId] = normalized
  }
  return out
}

export function applyProviderOverride(provider, override) {
  if (!provider) return null
  const normalized = normalizeProviderOverride(override)
  const baseModels = normalizeModelList(provider.models)
  const models = normalized && normalized.models ? normalized.models.map((m) => ({ ...m })) : baseModels
  const apiStyle = (normalized && normalized.protocol) || provider.apiStyle || 'openai-compatible'
  return {
    ...provider,
    baseUrl: (normalized && normalized.baseUrl) || provider.baseUrl || '',
    apiStyle,
    protocol: apiStyle,
    capabilities: { ...(provider.capabilities || {}) },
    defaults: { ...(provider.defaults || {}) },
    models,
  }
}

export function modelIdsText(models) {
  return (Array.isArray(models) ? models : []).map((m) => m && m.id).filter(Boolean).join('\n')
}

// 把「每行一个 ID」变成完整模型对象。已有模型保留其能力配置；
// 新 ID 继承当前模型的细节能力（更多参数可在配置文件中继续修改）。
export function modelsFromIdText(text, currentModels, templateModel) {
  const ids = String(text || '')
    .split(/[\r\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean)
  const unique = []
  for (const id of ids) {
    if (AI_RETIRED_MODELS.has(id)) {
      throw new Error(id + ' 已不再支持，请改用 ' + AI_RETIRED_MODELS.get(id))
    }
    if (!unique.includes(id)) unique.push(id)
  }
  if (unique.length > AI_MAX_MODELS) {
    throw new Error('模型列表最多 ' + AI_MAX_MODELS + ' 个')
  }
  const existing = normalizeModelList(currentModels)
  const template = normalizeModel(
    templateModel || existing[0] || {
      id: 'custom-model',
      name: 'custom-model',
      streaming: true,
      jsonSchema: false,
      jsonObject: true,
      vision: false,
      thinking: false,
      context: 128000,
      maxOutput: 8192,
    }
  )
  return unique.map((id) => {
    const found = existing.find((m) => m.id === id)
    if (found) return { ...found }
    const model = { ...template, id, name: id }
    delete model.aliasOf
    delete model.legacy
    delete model.recommended
    delete model.concurrency
    return model
  })
}

// 归一到服务端可接受的 baseUrl。只做同步格式/保留地址判断；域名解析拦截由服务端完成。
export function validateAiBaseUrlInput(raw) {
  const input = String(raw || '').trim()
  if (!input) return { ok: false, error: 'API 地址不能为空' }
  if (input.length > 2048) return { ok: false, error: 'API 地址过长' }

  let url
  try {
    url = new URL(input)
  } catch {
    return { ok: false, error: 'API 地址不是有效的 URL' }
  }
  if (url.protocol !== 'https:') {
    return { ok: false, error: 'API 地址必须使用 HTTPS（为保护 API Key）' }
  }
  if (url.username || url.password) return { ok: false, error: 'API 地址不能包含账号或密码' }
  if (url.search || url.hash) return { ok: false, error: 'API 地址不能包含查询参数或片段（#）' }

  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!host) return { ok: false, error: 'API 地址缺少域名' }
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
    host.endsWith('.internal') || host.endsWith('.lan') || host.endsWith('.home') ||
    host.endsWith('.test') || host.endsWith('.invalid') || host.endsWith('.example')) {
    return { ok: false, error: 'API 地址不能指向本机、内网或保留域名' }
  }
  if (!host.includes('.') && !host.includes(':')) {
    return { ok: false, error: 'API 地址必须使用公网域名或公网 IP' }
  }
  if (isPrivateIpLiteral(host)) {
    return { ok: false, error: 'API 地址不能指向本机、内网或保留 IP 地址' }
  }
  return { ok: true, value: url.toString().replace(/\/+$/, '') }
}

function isPrivateIpLiteral(host) {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (v4) {
    const octets = v4.slice(1).map(Number)
    if (octets.some((n) => n < 0 || n > 255)) return false
    const a = octets[0]
    const b = octets[1]
    return a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51) ||
      (a === 203 && b === 0) ||
      a >= 224
  }
  if (host.includes(':')) {
    const ip = host.split('%')[0]
    return ip === '::' || ip === '::1' || ip.startsWith('fe80:') || ip.startsWith('fc') ||
      ip.startsWith('fd') || ip.startsWith('ff') || ip.startsWith('2001:db8:') ||
      ip.startsWith('64:ff9b:') || ip.startsWith('::ffff:')
  }
  return false
}

export function buildProviderOverride(baseProvider, draft) {
  if (!baseProvider) return null
  const baseUrl = validateAiBaseUrlInput(draft.baseUrl)
  if (!baseUrl.ok) throw new Error(baseUrl.error)
  if (!PROTOCOL_VALUES.has(draft.protocol)) throw new Error('协议必须是 OpenAI Chat Completions 或 Gemini API')
  const draftModels = normalizeModelList(draft.models)
  if (draftModels.length === 0) throw new Error('模型列表不能为空')

  const override = {}
  if (baseUrl.value !== String(baseProvider.baseUrl || '').trim().replace(/\/+$/, '')) {
    override.baseUrl = baseUrl.value
  }
  if (draft.protocol !== baseProvider.apiStyle) override.protocol = draft.protocol
  const baseModels = normalizeModelList(baseProvider.models)
  if (JSON.stringify(baseModels) !== JSON.stringify(draftModels)) override.models = draftModels
  return Object.keys(override).length > 0 ? override : null
}

export function runtimeOverrideFrom(providerOverride, modelId) {
  const normalized = normalizeProviderOverride(providerOverride)
  if (!normalized) return undefined
  const out = {}
  if (normalized.baseUrl) out.baseUrl = normalized.baseUrl
  if (normalized.protocol) out.protocol = normalized.protocol
  if (Array.isArray(normalized.models)) {
    const modelConfig = normalized.models.find((m) => m.id === modelId)
    if (!modelConfig) {
      throw new Error('当前模型不在自定义模型列表中：' + modelId)
    }
    out.modelConfig = { ...modelConfig }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function runtimeOverrideForDraft(baseProvider, draft, modelId) {
  const override = buildProviderOverride(baseProvider, draft)
  return runtimeOverrideFrom(override, modelId)
}

export function buildAiConfigFile({
  provider,
  model,
  baseUrl,
  protocol,
  models,
  thinking,
  reasoningEffort,
  selfCheck,
  newTopicBeta = false,
}) {
  const normalizedBase = validateAiBaseUrlInput(baseUrl)
  if (!normalizedBase.ok) throw new Error(normalizedBase.error)
  if (!PROTOCOL_VALUES.has(protocol)) throw new Error('协议必须是 OpenAI Chat Completions 或 Gemini API')
  const normalizedModels = normalizeModelList(models)
  if (normalizedModels.length === 0) throw new Error('模型列表不能为空')
  if (!normalizedModels.some((m) => m.id === model)) throw new Error('当前模型不在模型列表中')
  if (typeof thinking !== 'boolean' || typeof selfCheck !== 'boolean') {
    throw new Error('thinking 与 selfCheck 必须是布尔值')
  }
  if (typeof newTopicBeta !== 'boolean') throw new Error('newTopicBeta 必须是布尔值')
  const effort = thinking ? String(reasoningEffort || '') : ''
  if (thinking && !effort) throw new Error('开启思考模式时必须指定 reasoningEffort')
  return {
    schemaVersion: 1,
    provider,
    model,
    baseUrl: normalizedBase.value,
    protocol,
    models: normalizedModels,
    thinking,
    reasoningEffort: effort,
    selfCheck,
    newTopicBeta,
  }
}

export function parseAiConfigFile(text, options = {}) {
  let raw
  try {
    raw = JSON.parse(String(text || ''))
  } catch (e) {
    throw new Error('JSON 格式错误：' + e.message)
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('配置文件顶层必须是 JSON 对象')
  }
  if ('apiKey' in raw || 'providerKeys' in raw) {
    throw new Error('API Key 不写入配置文件，请仍在设置的「API 密钥」中填写')
  }
  if ('systemPrompt' in raw) {
    throw new Error('环境提示词不在配置文件中，请在高级设置中单独修改')
  }
  const unknown = Object.keys(raw).filter((key) => !CONFIG_KEYS.has(key))
  if (unknown.length > 0) {
    throw new Error('配置文件包含不支持的字段：' + unknown.join('、'))
  }
  if (raw.schemaVersion !== 1) {
    throw new Error('不支持配置文件的 schemaVersion（当前仅支持 1）')
  }
  const providerIds = options.providerIds instanceof Set ? options.providerIds : new Set(options.providerIds || [])
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : ''
  if (!provider || !providerIds.has(provider)) {
    throw new Error('未知 AI 供应商：' + (provider || '(空)'))
  }
  if (typeof raw.model !== 'string' || !raw.model.trim()) throw new Error('model 不能为空')
  const model = raw.model.trim()
  if (!Array.isArray(raw.models) || raw.models.length === 0) throw new Error('models 必须是非空数组')
  if (raw.models.length > AI_MAX_MODELS) throw new Error('模型列表最多 ' + AI_MAX_MODELS + ' 个')
  const seen = new Set()
  for (const item of raw.models) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id.trim()) {
      throw new Error('models 中每个模型都必须有非空 id')
    }
    const id = item.id.trim()
    if (AI_RETIRED_MODELS.has(id)) {
      throw new Error(id + ' 已不再支持，请改用 ' + AI_RETIRED_MODELS.get(id))
    }
    if (seen.has(id)) throw new Error('模型 ID 重复：' + id)
    seen.add(id)
  }
  const models = normalizeModelList(raw.models)
  if (models.length !== raw.models.length) throw new Error('models 中存在无法识别的模型配置')
  const selected = models.find((m) => m.id === model)
  if (!selected) throw new Error('当前 model 不在 models 列表中')

  const base = validateAiBaseUrlInput(raw.baseUrl)
  if (!base.ok) throw new Error(base.error)
  if (typeof raw.protocol !== 'string' || !PROTOCOL_VALUES.has(raw.protocol)) {
    throw new Error('protocol 必须是 openai-compatible 或 gemini')
  }
  if (typeof raw.thinking !== 'boolean') throw new Error('thinking 必须是布尔值')
  if (typeof raw.selfCheck !== 'boolean') throw new Error('selfCheck 必须是布尔值')
  // 旧版导出的文件没有这个内测字段：按默认关闭读取，不因升级丢失旧配置。
  if (raw.newTopicBeta !== undefined && typeof raw.newTopicBeta !== 'boolean') {
    throw new Error('newTopicBeta 必须是布尔值')
  }

  let effort = typeof raw.reasoningEffort === 'string' ? raw.reasoningEffort.trim() : ''
  if (raw.thinking) {
    if (selected.thinking !== true) throw new Error('当前模型未声明支持思考模式（models[].thinking）')
    if (!Array.isArray(selected.reasoningEfforts) || selected.reasoningEfforts.length === 0) {
      throw new Error('开启思考模式时，当前模型必须声明 reasoningEfforts')
    }
    if (!effort) effort = selected.defaultReasoningEffort || selected.reasoningEfforts[0]
    if (!selected.reasoningEfforts.includes(effort)) {
      throw new Error('reasoningEffort 必须是当前模型支持的档位：' + selected.reasoningEfforts.join('/'))
    }
  } else {
    effort = ''
  }

  return {
    schemaVersion: 1,
    provider,
    model,
    baseUrl: base.value,
    protocol: raw.protocol,
    models,
    thinking: raw.thinking,
    reasoningEffort: effort,
    selfCheck: raw.selfCheck,
    newTopicBeta: raw.newTopicBeta === true,
  }
}
