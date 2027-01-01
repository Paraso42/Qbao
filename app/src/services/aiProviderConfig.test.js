import { describe, it, expect } from 'vitest'
import {
  AI_PROTOCOL_OPTIONS, applyProviderOverride, buildAiConfigFile, buildProviderOverride,
  migrateAiModelId, modelIdsText, modelsFromIdText, normalizeModelList, normalizeProviderOverride,
  normalizeProviderOverrides, parseAiConfigFile, runtimeOverrideFrom, validateAiBaseUrlInput,
} from './aiProviderConfig'

const baseProvider = {
  id: 'deepseek',
  name: 'DeepSeek',
  baseUrl: 'https://api.deepseek.com',
  apiStyle: 'openai-compatible',
  capabilities: { maxContext: 1048576 },
  defaults: { maxTokens: 4096 },
  models: [
    {
      id: 'deepseek-flash', name: 'deepseek-flash', streaming: true, jsonSchema: false,
      jsonObject: true, vision: true, thinking: true, reasoningEfforts: ['low', 'high', 'max'],
      defaultReasoningEffort: 'high', context: 1048576, maxOutput: 393216,
    },
    {
      id: 'deepseek-v4-flash', name: 'deepseek-v4-flash', legacy: true, aliasOf: 'deepseek-flash',
      streaming: true, jsonSchema: false, jsonObject: true, vision: true, thinking: true,
      reasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'high',
      context: 1048576, maxOutput: 393216,
    },
  ],
}

function makeConfig(overrides = {}) {
  return buildAiConfigFile({
    provider: 'deepseek',
    model: 'deepseek-flash',
    baseUrl: 'https://api.deepseek.com',
    protocol: 'openai-compatible',
    models: baseProvider.models,
    thinking: true,
    reasoningEffort: 'high',
    selfCheck: false,
    ...overrides,
  })
}

describe('AI 高级配置：覆盖与配置文件', () => {
  it('协议选项使用 DSH 产品名', () => {
    expect(AI_PROTOCOL_OPTIONS).toEqual([
      { value: 'openai-compatible', label: 'OpenAI Chat Completions' },
      { value: 'gemini', label: 'Gemini API' },
    ])
  })

  it('ecnu-turbo 从模型列表剔除，旧选择迁移到 ecnu-plus', () => {
    const turbo = {
      id: 'ecnu-turbo', name: 'ecnu-turbo', aliasOf: 'ecnu-plus', legacy: true,
      context: 524288, concurrency: 5,
    }
    expect(normalizeModelList([baseProvider.models[0], turbo]).map((m) => m.id)).toEqual(['deepseek-flash'])
    expect(migrateAiModelId('ecnu-turbo')).toBe('ecnu-plus')
    expect(migrateAiModelId('ecnu-max')).toBe('ecnu-max')
    expect(applyProviderOverride(baseProvider, { models: [baseProvider.models[0], turbo] }).models
      .some((m) => m.id === 'ecnu-turbo')).toBe(false)
    expect(() => modelsFromIdText('ecnu-turbo', baseProvider.models, baseProvider.models[0]))
      .toThrow(/ecnu-turbo 已不再支持/)
    const file = makeConfig()
    file.models.push(turbo)
    expect(() => parseAiConfigFile(JSON.stringify(file), { providerIds: ['deepseek'] }))
      .toThrow(/ecnu-turbo 已不再支持/)
  })

  it('新考点内测开关默认关闭，可随配置导出/导入，旧配置文件仍按关闭读取', () => {
    expect(makeConfig().newTopicBeta).toBe(false)
    const enabled = makeConfig({ newTopicBeta: true })
    expect(parseAiConfigFile(JSON.stringify(enabled), { providerIds: ['deepseek'] }).newTopicBeta).toBe(true)
    const oldFile = makeConfig()
    delete oldFile.newTopicBeta
    expect(parseAiConfigFile(JSON.stringify(oldFile), { providerIds: ['deepseek'] }).newTopicBeta).toBe(false)
    expect(() => parseAiConfigFile(JSON.stringify({ ...enabled, newTopicBeta: 'yes' }), { providerIds: ['deepseek'] }))
      .toThrow(/newTopicBeta 必须是布尔值/)
  })

  it('模型上下文与并发上限随高级设置保存并往返', () => {
    const models = [
      { ...baseProvider.models[0], context: 524288, concurrency: 2 },
      baseProvider.models[1],
    ]
    const override = buildProviderOverride(baseProvider, {
      baseUrl: baseProvider.baseUrl,
      protocol: baseProvider.apiStyle,
      models,
    })
    expect(override.models[0]).toMatchObject({ context: 524288, concurrency: 2 })
    const runtime = runtimeOverrideFrom(override, 'deepseek-flash')
    expect(runtime.modelConfig).toMatchObject({ context: 524288, concurrency: 2 })
    const parsed = parseAiConfigFile(JSON.stringify(makeConfig({ models })), { providerIds: ['deepseek'] })
    expect(parsed.models[0]).toMatchObject({ context: 524288, concurrency: 2 })
  })

  it('覆盖只保存与基础目录不同的字段，模型能力按稳定结构比较', () => {
    expect(buildProviderOverride(baseProvider, {
      baseUrl: 'https://api.deepseek.com',
      protocol: 'openai-compatible',
      models: baseProvider.models,
    })).toBeNull()

    const changed = buildProviderOverride(baseProvider, {
      baseUrl: 'https://8.8.8.8/v1',
      protocol: 'gemini',
      models: baseProvider.models,
    })
    expect(changed).toEqual({ baseUrl: 'https://8.8.8.8/v1', protocol: 'gemini' })
    expect(changed).not.toHaveProperty('models')
  })

  it('合并后保留基础目录信息，只替换地址/协议/模型列表', () => {
    const merged = applyProviderOverride(baseProvider, {
      baseUrl: 'https://8.8.8.8/v1',
      protocol: 'gemini',
    })
    expect(merged.name).toBe('DeepSeek')
    expect(merged.baseUrl).toBe('https://8.8.8.8/v1')
    expect(merged.apiStyle).toBe('gemini')
    expect(merged.capabilities).toEqual({ maxContext: 1048576 })
    expect(merged.models).toHaveLength(2)
    expect(applyProviderOverride(baseProvider, null)).not.toBe(baseProvider)
  })

  it('模型列表按 ID 保留已有能力，新 ID 继承当前模板并去掉别名/旧版标记', () => {
    expect(modelIdsText(baseProvider.models)).toBe('deepseek-flash\ndeepseek-v4-flash')
    const models = modelsFromIdText(
      'deepseek-flash,my-model\ndeepseek-flash',
      baseProvider.models,
      baseProvider.models[0]
    )
    expect(models.map((m) => m.id)).toEqual(['deepseek-flash', 'my-model'])
    expect(models[1].name).toBe('my-model')
    expect(models[1].thinking).toBe(true)
    expect(models[1].reasoningEfforts).toEqual(['low', 'high', 'max'])
    expect(models[1]).not.toHaveProperty('legacy')
    expect(models[1]).not.toHaveProperty('aliasOf')
  })

  it('运行时只携带当前模型覆盖，不包含密钥字段', () => {
    const override = {
      baseUrl: 'https://8.8.8.8/v1',
      protocol: 'gemini',
      models: [{ id: 'my-model', thinking: true, reasoningEfforts: ['high'] }],
    }
    const runtime = runtimeOverrideFrom(override, 'my-model')
    expect(runtime).toMatchObject({
      baseUrl: 'https://8.8.8.8/v1',
      protocol: 'gemini',
      modelConfig: { id: 'my-model' },
    })
    expect(JSON.stringify(runtime)).not.toContain('apiKey')
    expect(() => runtimeOverrideFrom(override, 'missing-model')).toThrow(/当前模型不在自定义模型列表/)

    expect(normalizeProviderOverrides({ deepseek: { apiKey: 'sk-secret', protocol: 'gemini' } }))
      .toEqual({ deepseek: { protocol: 'gemini' } })
    expect(normalizeProviderOverride({ baseUrl: '', models: [] })).toBeNull()
  })

  it('配置文件往返保留模型细节，且不包含 API Key', () => {
    const file = makeConfig({
      models: [
        ...baseProvider.models,
        { id: 'my-model', name: '我的模型', thinking: true, reasoningEfforts: ['low', 'high'], jsonSchema: true, context: 256000, concurrency: 2 },
      ],
    })
    const text = JSON.stringify(file, null, 2)
    expect(text).not.toContain('apiKey')
    expect(file).not.toHaveProperty('systemPrompt')

    const parsed = parseAiConfigFile(text, { providerIds: ['deepseek'] })
    expect(parsed).toEqual(file)
    expect(parsed.models.find((m) => m.id === 'my-model').jsonSchema).toBe(true)
    expect(parsed.models.find((m) => m.id === 'my-model')).toMatchObject({ context: 256000, concurrency: 2 })
    expect(parsed.reasoningEffort).toBe('high')
  })

  it('导入时拒绝密钥字段、未知字段、无效地址、空模型和越界思考档位', () => {
    expect(() => parseAiConfigFile(JSON.stringify({ ...makeConfig(), apiKey: 'sk-secret' }), { providerIds: ['deepseek'] }))
      .toThrow(/API Key 不写入配置文件/)
    expect(() => parseAiConfigFile(JSON.stringify({ ...makeConfig(), unexpected: true }), { providerIds: ['deepseek'] }))
      .toThrow(/不支持的字段/)
    expect(() => parseAiConfigFile(JSON.stringify({ ...makeConfig(), systemPrompt: '你在配置文件里' }), { providerIds: ['deepseek'] }))
      .toThrow(/环境提示词不在配置文件中/)
    const httpFile = makeConfig()
    httpFile.baseUrl = 'http://api.deepseek.com'
    expect(() => parseAiConfigFile(JSON.stringify(httpFile), { providerIds: ['deepseek'] }))
      .toThrow(/HTTPS/)
    const emptyModels = makeConfig()
    emptyModels.models = []
    expect(() => parseAiConfigFile(JSON.stringify(emptyModels), { providerIds: ['deepseek'] }))
      .toThrow(/models 必须是非空数组/)
    expect(() => parseAiConfigFile(JSON.stringify(makeConfig({ reasoningEffort: 'medium' })), { providerIds: ['deepseek'] }))
      .toThrow(/reasoningEffort/)
    const missingModel = makeConfig()
    missingModel.model = 'missing-model'
    expect(() => parseAiConfigFile(JSON.stringify(missingModel), { providerIds: ['deepseek'] }))
      .toThrow(/当前 model 不在 models 列表中/)
  })

  it('自定义 API 地址只允许公网 HTTPS', () => {
    expect(validateAiBaseUrlInput('https://api.deepseek.com/v1/').value).toBe('https://api.deepseek.com/v1')
    expect(validateAiBaseUrlInput('http://api.deepseek.com/v1').ok).toBe(false)
    expect(validateAiBaseUrlInput('https://localhost/v1').ok).toBe(false)
    expect(validateAiBaseUrlInput('https://127.0.0.1/v1').ok).toBe(false)
    expect(validateAiBaseUrlInput('https://10.0.0.1/v1').ok).toBe(false)
    expect(validateAiBaseUrlInput('https://api.deepseek.com/v1?key=x').ok).toBe(false)
  })
})
