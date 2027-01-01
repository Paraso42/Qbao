import { describe, it, expect } from 'vitest'
import { mergeAiConfig, touchAiConfigSync } from './aiConfigSync'

const phoneDefault = () => ({
  provider: 'ecnu', model: 'ecnu-max', systemPrompt: '', thinking: true, reasoningEffort: 'high',
  apiKeySet: false,
})

const desktopCloud = () => ({
  provider: 'deepseek', model: 'deepseek-v4-pro',
  modelByProvider: { deepseek: 'deepseek-v4-pro', ecnu: 'ecnu-plus' },
  providerOverrides: { deepseek: { baseUrl: 'https://api.deepseek.com' } },
  systemPrompt: '你是我的教育学助教，先给例子再提问。', selfCheck: true,
  thinking: true, reasoningEffort: 'high', apiKeySet: true,
})

describe('AI 设置跨设备合并', () => {
  it('旧版云端已有提示词和模型：新手机默认值不再覆盖它们', () => {
    const merged = mergeAiConfig(phoneDefault(), desktopCloud())
    expect(merged.systemPrompt).toContain('教育学助教')
    expect(merged.provider).toBe('deepseek')
    expect(merged.model).toBe('deepseek-v4-pro')
    expect(merged.providerOverrides.deepseek.baseUrl).toBe('https://api.deepseek.com')
    expect(merged.selfCheck).toBe(true)
    // 不修改传入状态
    expect(phoneDefault().systemPrompt).toBe('')
    expect(desktopCloud().systemPrompt).toContain('教育学助教')
  })

  it('手机只改提示词后，桌面端拿到新提示词；桌面后来改的模型不会回退', () => {
    const base = desktopCloud()
    touchAiConfigSync(base, ['systemPrompt'], 100)
    const phone = mergeAiConfig(phoneDefault(), base)
    phone.systemPrompt = '手机上改的新提示词'
    touchAiConfigSync(phone, ['systemPrompt'], 200)
    const desktop = mergeAiConfig({ ...base, model: 'deepseek-v4-pro' }, phone)
    expect(desktop.systemPrompt).toBe('手机上改的新提示词')

    desktop.model = 'deepseek-chat'
    touchAiConfigSync(desktop, ['model'], 300)
    const onPhone = mergeAiConfig(phone, desktop)
    expect(onPhone.model).toBe('deepseek-chat')
    expect(onPhone.systemPrompt).toBe('手机上改的新提示词')
  })

  it('内测开关按账号字段同步：一台设备显式开启后另一台也读到，之后可以再关闭', () => {
    const base = desktopCloud()
    const phone = mergeAiConfig(phoneDefault(), base)
    expect(phone.newTopicBeta).toBeUndefined()
    phone.newTopicBeta = true
    touchAiConfigSync(phone, ['newTopicBeta'], 1000)
    const desktop = mergeAiConfig(base, phone)
    expect(desktop.newTopicBeta).toBe(true)
    desktop.newTopicBeta = false
    touchAiConfigSync(desktop, ['newTopicBeta'], 2000)
    expect(mergeAiConfig(phone, desktop).newTopicBeta).toBe(false)
  })

  it('两台设备修改不同字段：逐字段取较新的值', () => {
    const cloud = { provider: 'ecnu', model: 'ecnu-max', systemPrompt: '旧提示词', thinking: false }
    const local = { provider: 'deepseek', model: 'deepseek-v4-pro', systemPrompt: '旧提示词', thinking: true }
    touchAiConfigSync(cloud, ['model', 'thinking'], 200)
    touchAiConfigSync(local, ['provider'], 300)
    const merged = mergeAiConfig(local, cloud)
    expect(merged.provider).toBe('deepseek') // 本机较新
    expect(merged.model).toBe('ecnu-max') // 云端较新
    expect(merged.thinking).toBe(false) // 云端较新
    expect(merged.systemPrompt).toBe('旧提示词')
  })

  it('同一时间戳的并发冲突按值确定唯一赢家，两端不会来回覆盖', () => {
    const a = { systemPrompt: 'A' }
    const b = { systemPrompt: 'B' }
    touchAiConfigSync(a, ['systemPrompt'], 500)
    touchAiConfigSync(b, ['systemPrompt'], 500)
    const ab = mergeAiConfig(a, b)
    const ba = mergeAiConfig(b, a)
    expect(ab.systemPrompt).toBe('A')
    expect(ba.systemPrompt).toBe('A')
  })

  it('密钥、旧密钥容器和 apiKeySet 都不从云端合入；本机是否有密钥只由本机决定', () => {
    const cloud = { ...desktopCloud(), apiKey: 'sk-cloud-secret', providerKeys: { ecnu: 'sk-cloud-secret' }, apiKeySet: true }
    const local = { ...phoneDefault(), apiKeySet: false }
    const merged = mergeAiConfig(local, cloud)
    expect(merged.apiKeySet).toBe(false)
    expect(merged.apiKey).toBeUndefined()
    expect(merged.providerKeys).toBeUndefined()
    expect(JSON.stringify(merged)).not.toContain('sk-cloud-secret')
  })

  it('本机迁移标记不因旧云端没有同名字段而丢失；新旧混合字段也能继续接收云端更新', () => {
    const local = { ...phoneDefault(), reasoningDefaultsVersion: 1 }
    touchAiConfigSync(local, ['systemPrompt'], 100)
    const cloud = { ...desktopCloud(), systemPrompt: '云端新提示词' }
    touchAiConfigSync(cloud, ['systemPrompt'], 200)
    const merged = mergeAiConfig(local, cloud)
    expect(merged.reasoningDefaultsVersion).toBe(1)
    expect(merged.systemPrompt).toBe('云端新提示词')
  })

  it('同一设备连续写入同字段，后写时间严格大于前写', () => {
    const cfg = {}
    touchAiConfigSync(cfg, ['systemPrompt'], 1000)
    const first = cfg._sync.updatedAt.systemPrompt
    touchAiConfigSync(cfg, ['systemPrompt'], 1000)
    expect(cfg._sync.updatedAt.systemPrompt).toBe(first + 1)
  })
})
