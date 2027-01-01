// P1.4 ai store 核心流转单测（AI 配置保存/密钥安全边界/队列前置校验）
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('../services/aiApi', () => ({
  fetchProvidersList: vi.fn(async () => []),
  aiTest: vi.fn(async () => ({ ok: true })),
  aiCheckEcnKey: vi.fn(async () => ({ ok: true })),
  aiUploadFiles: vi.fn(),
  aiStreamGenerate: vi.fn(),
  createAiServerTask: vi.fn(),
  getAiServerTask: vi.fn(),
  listAiServerTasks: vi.fn(async () => []),
  cancelAiServerTask: vi.fn(),
}))

import { useAiStore } from './ai'
import { useDataStore } from './data'
import { useUserStore } from './user'
import { useUiStore } from './ui'
import { getAiApiKey } from '../services/aiKeys'
import { reconcileLowAccuracyTagCategories } from '../services/tagClassification'
import { aiCheckEcnKey, aiTest, fetchProvidersList, createAiServerTask, listAiServerTasks } from '../services/aiApi'
import { listFiles } from '../services/filesApi'

vi.mock('../services/filesApi', () => ({
  listFiles: vi.fn(async () => ({ files: [] })),
  uploadFile: vi.fn(),
  assignFile: vi.fn(),
  unassignFileFromChapter: vi.fn(),
}))

vi.mock('../services/aiTasks', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, prepareUploadData: vi.fn(async () => ({ text: '上传的资料正文', images: [] })) }
})

function makeLocalStorageStub(seed = {}) {
  const map = new Map(Object.entries(seed))
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)) },
    removeItem: (k) => { map.delete(k) },
    _map: map,
  }
}

function makeSessionStorageStub(seed = {}) {
  const map = new Map(Object.entries(seed))
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)) },
    removeItem: (k) => { map.delete(k) },
    _map: map,
  }
}

function seedState() {
  return {
    subjects: { s1: { id: 's1', name: '科目', chapterIds: ['c1'], collapsed: false } },
    subjectOrder: ['s1'],
    currentSubjectId: 's1',
    currentChapterId: 'c1',
    chapters: {
      c1: {
        id: 'c1', name: '章一', questions: [],
        strategy: { errPct: 20, reviewPct: 50, newPct: 30, typeCounts: { single: 5, judge: 5, term: 3, short: 2 }, errorTags: [], reviewTags: [], newTopicTags: [], tagMeta: {} },
      },
    },
    history: [], lastScreen: 'start', generatedExams: {},
    achievements: { unlocked: [], history: [] }, settings: { darkMode: false },
    aiConfig: { provider: 'ecnu', model: 'ecnu-plus', providerKeys: undefined, apiKeySet: false, systemPrompt: '' },
    aiTaskQueue: [], importedServerTaskIds: [], chapterMaterials: {},
  }
}

function setupStores() {
  return { ai: useAiStore(), ui: useUiStore() }
}

describe('ai store 核心流转 (P1.4/P1.3 路径)', () => {
  let storage
  beforeEach(() => {
    storage = makeLocalStorageStub({})
    globalThis.localStorage = storage
      globalThis.sessionStorage = makeSessionStorageStub()
    setActivePinia(createPinia())
    storage.setItem('qbao_user', JSON.stringify({ id: 'u1', username: 'a' }))
    storage.setItem('quizEngineState_cloud_u1', JSON.stringify(seedState()))
    useDataStore()
    vi.clearAllMocks()
    listFiles.mockResolvedValue({ files: [] })
  })
  afterEach(() => { delete globalThis.localStorage; delete globalThis.sessionStorage; vi.restoreAllMocks() })

  it('saveAiConfig：模型记忆 + 密钥走 aiKeys 存储（state 不含明文）+ apiKeySet 置位', () => {
    const { ai } = setupStores()
    ai.saveAiConfig({ provider: 'deepseek', model: 'deepseek-v4-pro', apiKey: 'sk-ds-1', systemPrompt: '你是助教' })
    const data = useDataStore()
    expect(data.state.aiConfig.provider).toBe('deepseek')
    expect(data.state.aiConfig.model).toBe('deepseek-v4-pro')
    expect(data.state.aiConfig.modelByProvider.deepseek).toBe('deepseek-v4-pro')
    expect(data.state.aiConfig.apiKeySet).toBe(true)
    expect(data.state.aiConfig.apiKey).toBeUndefined()
    expect(data.state.aiConfig.providerKeys).toBeUndefined()
    expect(getAiApiKey('deepseek')).toBe('sk-ds-1')
    // 下次读取 effectiveModel 记忆模型优先
    expect(ai.effectiveModel()).toBe('deepseek-v4-pro')
  })

  it('clearApiKey：清除后 apiKeySet 同步为 false', () => {
    const { ai } = setupStores()
    const data = useDataStore()
    ai.saveAiConfig({ provider: 'ecnu', apiKey: 'sk-e' })
    expect(data.state.aiConfig.apiKeySet).toBe(true)
    ai.clearApiKey('ecnu')
    expect(getAiApiKey('ecnu')).toBe('')
    expect(data.state.aiConfig.apiKeySet).toBe(false)
  })

  it('保存设置时记录可同步字段的写入时间；仅录入或清除本机密钥不算修改账号设置', () => {
    const { ai } = setupStores()
    const data = useDataStore()
    ai.saveAiConfig({ apiKey: 'sk-only-local-key-1234567890' })
    expect(data.state.aiConfig._sync).toBeUndefined()
    expect(data.state.aiConfig.apiKeySet).toBe(true)

    ai.saveAiConfig({ systemPrompt: '请多用例子解释。', thinking: true })
    const t = data.state.aiConfig._sync.updatedAt
    expect(t.systemPrompt).toBeGreaterThan(0)
    expect(t.thinking).toBe(t.systemPrompt)
    expect(t.apiKey).toBeUndefined()
    const before = t.systemPrompt
    ai.clearApiKey('ecnu')
    expect(data.state.aiConfig._sync.updatedAt.systemPrompt).toBe(before)
  })

  it('testConnection：未配置密钥时抛出可读错误（不裸奔到网络层）', async () => {
    const { ai } = setupStores()
    const data = useDataStore()
    data.state.aiConfig.provider = 'ecnu'
    await expect(ai.testConnection()).rejects.toThrow('请先保存 API 密钥')
  })

  it('testConnection：设置页测试临时 Key 不覆盖已保存 Key，模型按表单选择', async () => {
    const { ai } = setupStores()
    ai.saveAiConfig({ provider: 'ecnu', model: 'ecnu-max', apiKey: 'sk-old-key-1234567890' })
    const r = await ai.testConnection({
      provider: 'ecnu',
      model: 'ecnu-plus',
      apiKey: 'Bearer sk-new-key-1234567890'
    })
    expect(aiTest).toHaveBeenCalledWith({
      apiKey: 'sk-new-key-1234567890',
      provider: 'ecnu',
      model: 'ecnu-plus',
      message: 'ping'
    })
    expect(getAiApiKey('ecnu')).toBe('sk-old-key-1234567890')
    expect(r).toMatchObject({ provider: 'ecnu', model: 'ecnu-plus' })
  })

  it('出题前预检：没有 Key → 明确返回 AI_KEY_MISSING，不把空 Key 发给后端', async () => {
    const { ai } = setupStores()
    const data = useDataStore()
    data.state.aiConfig.provider = 'ecnu'
    const res = await ai.validateKeyForGeneration()
    expect(res.ok).toBe(false)
    expect(res.code).toBe('AI_KEY_MISSING')
    expect(res.message).toContain('ChatECNU API Key')
    expect(aiCheckEcnKey).not.toHaveBeenCalled()
    expect(ai.keyCheck.state).toBe('missing')
  })

  it('出题前预检：无效 Key → 不消耗出题额度，返回服务端修复文案', async () => {
    const { ai } = setupStores()
    const data = useDataStore()
    data.state.aiConfig.provider = 'ecnu'
    ai.saveAiConfig({ provider: 'ecnu', model: 'ecnu-plus', apiKey: 'sk-test-key-1234567890' })
    aiCheckEcnKey.mockRejectedValueOnce(new Error('ChatECNU API Key 无效或已过期（401）'))
    const res = await ai.validateKeyForGeneration()
    expect(res.ok).toBe(false)
    expect(res.code).toBe('AI_KEY_INVALID')
    expect(res.message).toContain('API Key 无效')
    expect(ai.keyCheck.state).toBe('invalid')
    expect(aiCheckEcnKey).toHaveBeenCalledWith({ apiKey: 'sk-test-key-1234567890', provider: 'ecnu', model: 'ecnu-plus' })
  })

  it('高级设置保存最小覆盖，并合并到 provider/模型目录与请求参数', async () => {
    const { ai } = setupStores()
    fetchProvidersList.mockResolvedValueOnce([{
      id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com',
      apiStyle: 'openai-compatible',
      capabilities: { streaming: true, jsonSchema: false, jsonObject: true, vision: false, thinking: true, maxContext: 1048576, maxOutput: 393216 },
      models: [{
        id: 'deepseek-flash', name: 'deepseek-flash', streaming: true, jsonSchema: false,
        jsonObject: true, vision: true, thinking: true, reasoningEfforts: ['low', 'high', 'max'],
        defaultReasoningEffort: 'high', context: 1048576, maxOutput: 393216,
      }],
    }])
    await ai.ensureProviders()
    ai.saveAdvancedAiConfig({
      provider: 'deepseek',
      model: 'my-model',
      baseUrl: 'https://8.8.8.8/v1',
      protocol: 'gemini',
      models: [
        {
          id: 'deepseek-flash', name: 'deepseek-flash', streaming: true, jsonSchema: false,
          jsonObject: true, vision: true, thinking: true, reasoningEfforts: ['low', 'high', 'max'],
          defaultReasoningEffort: 'high', context: 1048576, maxOutput: 393216,
        },
        {
          id: 'my-model', name: '我的模型', streaming: true, jsonSchema: true,
          jsonObject: true, vision: true, thinking: true, reasoningEfforts: ['low', 'high'],
          defaultReasoningEffort: 'high', context: 200000, maxOutput: 8192, concurrency: 2,
        },
      ],
      thinking: true,
      reasoningEffort: 'high',
      selfCheck: true,
      systemPrompt: '测试提示词',
    })

    const data = useDataStore()
    expect(data.state.aiConfig.provider).toBe('deepseek')
    expect(data.state.aiConfig.modelByProvider.deepseek).toBe('my-model')
    expect(data.state.aiConfig.providerOverrides.deepseek).toMatchObject({
      baseUrl: 'https://8.8.8.8/v1',
      protocol: 'gemini',
    })
    expect(data.state.aiConfig.providerOverrides.deepseek.models).toHaveLength(2)
    expect(ai.getProvider('deepseek').baseUrl).toBe('https://8.8.8.8/v1')
    expect(ai.getProvider('deepseek').apiStyle).toBe('gemini')
    expect(ai.getProvider('deepseek').models.some((m) => m.id === 'my-model')).toBe(true)
    expect(ai.getProvider('deepseek').models.find((m) => m.id === 'my-model')).toMatchObject({ context: 200000, concurrency: 2 })
    expect(ai.effectiveModel()).toBe('my-model')

    aiTest.mockClear()
    await ai.testConnection({ apiKey: 'sk-test-key-1234567890' })
    expect(aiTest).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'deepseek',
      model: 'my-model',
      aiOverride: expect.objectContaining({
        baseUrl: 'https://8.8.8.8/v1',
        protocol: 'gemini',
        modelConfig: expect.objectContaining({ id: 'my-model', jsonSchema: true, context: 200000, concurrency: 2 }),
      }),
    }))
  })

  it('高级设置改成自定义地址后，出题前的学校预检不把 Key 发到学校接口', async () => {
    const { ai } = setupStores()
    ai.saveAiConfig({ provider: 'ecnu', model: 'ecnu-plus', apiKey: 'sk-test-key-1234567890' })
    ai.saveProviderOverride('ecnu', { baseUrl: 'https://8.8.8.8/v1' })
    aiCheckEcnKey.mockClear()

    const res = await ai.validateKeyForGeneration()
    expect(res).toMatchObject({ ok: true })
    expect(aiCheckEcnKey).not.toHaveBeenCalled()
    expect(ai.keyCheck.state).toBe('unverified')
  })

  it('保存 Key 后 hasKeyForProvider 立即刷新（不依赖重新加载页面）', () => {
    const { ai } = setupStores()
    expect(ai.hasKeyForProvider('ecnu')).toBe(false)
    ai.saveAiConfig({ provider: 'ecnu', apiKey: 'sk-test-key-1234567890' })
    expect(ai.hasKeyForProvider('ecnu')).toBe(true)
    ai.clearApiKey('ecnu')
    expect(ai.hasKeyForProvider('ecnu')).toBe(false)
  })

  it('rememberModel/recalledModel 按 provider 记忆模型', () => {
    const { ai } = setupStores()
    const data = useDataStore()
    data.state.aiConfig.modelByProvider = undefined
    expect(ai.recalledModel('ecnu')).toBe('ecnu-max') // 默认回退（一般推荐 max）
    ai.rememberModel('gemini', 'gemini-2.0-flash')
    expect(ai.recalledModel('gemini')).toBe('gemini-2.0-flash')
  })

  it('旧配置中的 ecnu-turbo 自动迁移为 ecnu-plus', () => {
    const { ai } = setupStores()
    const data = useDataStore()
    data.state.aiConfig.model = 'ecnu-turbo'
    data.state.aiConfig.modelByProvider = { ecnu: 'ecnu-turbo' }
    expect(ai.effectiveModel()).toBe('ecnu-plus')
    expect(ai.recalledModel('ecnu')).toBe('ecnu-plus')
    ai.saveAiConfig({ provider: 'ecnu', model: 'ecnu-turbo' })
    expect(data.state.aiConfig.model).toBe('ecnu-plus')
    expect(data.state.aiConfig.modelByProvider.ecnu).toBe('ecnu-plus')
  })
})

describe('AI 出题只提交服务端任务', () => {
  let storage
  beforeEach(() => {
    storage = makeLocalStorageStub({})
    globalThis.localStorage = storage
    globalThis.sessionStorage = makeSessionStorageStub()
    setActivePinia(createPinia())
    storage.setItem('qbao_user', JSON.stringify({ id: 'u1', username: 'a' }))
    storage.setItem('quizEngineState_cloud_u1', JSON.stringify(seedState()))
    useDataStore()
    useUserStore().applyAuth({ token: 't', user: { id: 1, username: 'test' } })
    vi.clearAllMocks()
  })
  afterEach(() => { delete globalThis.localStorage; delete globalThis.sessionStorage; vi.restoreAllMocks() })
  const activePool = () => ({ files: [{ id: 1, originalName: '资料.pdf', fileSize: 10, chapterIds: ['c1'], poolExpiresAt: new Date(Date.now() + 86400000).toISOString() }] })

  function ready(ai) {
    const { ui } = setupStores()
    ai.saveAiConfig({ provider: 'ecnu', model: 'ecnu-plus', apiKey: 'sk-test-key-1234567890' })
    const data = useDataStore()
    data.state.chapterMaterials.c1 = [{ id: 'pool_1', name: '资料.pdf', size: 10, _poolFile: true, _poolFileId: 1 }]
    listFiles.mockResolvedValue(activePool())
    return { ai, ui, data }
  }

  it('没有资料/未答完时拒绝提交；全部答完才允许', async () => {
    const { ai, ui } = setupStores()
    ai.saveAiConfig({ provider: 'ecnu', model: 'ecnu-plus', apiKey: 'sk-test-key-1234567890' })
    await ai.enqueueGenerate('c1', { single: 1, judge: 0, term: 0, short: 0 })
    expect(ui.toasts.some((t) => t.message.includes('没有仍在有效期内的复习资料'))).toBe(true)
    expect(createAiServerTask).not.toHaveBeenCalled()

    const data = useDataStore()
    data.state.chapterMaterials.c1 = [{ id: 'pool_1', name: '资料.pdf', size: 10, _poolFile: true, _poolFileId: 1 }]
    listFiles.mockResolvedValue(activePool())
    const ch = data.state.chapters.c1
    ch.quizSets = [
      { questions: [{ question: '旧题', type: 'single', options: ['A', 'B'], answer: 0 }], userAnswers: [null], currentIdx: 0, createdAt: 1 },
    ]
    await ai.enqueueGenerate('c1', { single: 1, judge: 0, term: 0, short: 0 })
    expect(ui.toasts.some((t) => t.message.includes('还有未做完的题目'))).toBe(true)
    expect(createAiServerTask).not.toHaveBeenCalled()
  })

  it('一次点击只发一个服务端任务，带幂等 key 与资料快照，不创建本地队列', async () => {
    const { ai } = ready(useAiStore())
    await ai.enqueueGenerate('c1', { single: 2, judge: 0, term: 0, short: 0 })
    expect(createAiServerTask).toHaveBeenCalledTimes(1)
    const payload = createAiServerTask.mock.calls[0][0]
    expect(payload.provider).toBe('ecnu')
    expect(payload.body.chapterId).toBe('c1')
    expect(payload.body.typeCounts).toEqual({ single: 2, judge: 0, term: 0, short: 0 })
    expect(payload.body.clientRequestId).toMatch(/^ai-/)
    expect(payload.body.textContent).toBeUndefined()
    expect(payload.body).not.toHaveProperty('newTopicBeta')
    expect(useDataStore().state.aiTaskQueue).toBeUndefined()
    expect(ai.isSubmitting('c1')).toBe(false)
  })

  it('新考点内测默认关闭；显式开启才随本轮提交标签/配额快照，关闭后请求恢复原样', async () => {
    const { ai, data } = ready(useAiStore())
    const strategy = data.state.chapters.c1.strategy
    strategy.errPct = 20
    strategy.reviewPct = 50
    strategy.newPct = 30
    strategy.errorTags = ['旧错题标签']
    strategy.reviewTags = ['旧复习标签']
    strategy.newTopicTags = ['已有新考点标签']
    const counts = { single: 2, judge: 0, term: 0, short: 0 }

    await ai.enqueueGenerate('c1', counts)
    expect(createAiServerTask.mock.calls[0][0].body).not.toHaveProperty('newTopicBeta')

    ai.saveAiConfig({ newTopicBeta: true })
    await ai.enqueueGenerate('c1', counts)
    expect(createAiServerTask.mock.calls[1][0].body.newTopicBeta).toEqual({
      newTarget: 1,
      errorTags: ['旧错题标签'],
      reviewTags: ['旧复习标签'],
      newTopicTags: ['已有新考点标签'],
    })

    ai.saveAiConfig({ newTopicBeta: false })
    await ai.enqueueGenerate('c1', counts)
    expect(createAiServerTask.mock.calls[2][0].body).not.toHaveProperty('newTopicBeta')
  })

  it('按已落盘的低正确率分类提交内测快照，点击时不再临时改标签或附加划转说明', async () => {
    const { ai, data } = ready(useAiStore())
    const strategy = data.state.chapters.c1.strategy
    strategy.errPct = 0; strategy.reviewPct = 0; strategy.newPct = 100
    strategy.errorTags = []
    strategy.reviewTags = ['低分复习', '临界复习']
    strategy.newTopicTags = []
    strategy.tagMeta = { 低分复习: { totalQ: 5, correct: 2 }, 临界复习: { totalQ: 5, correct: 3 } }
    data.state.settings.lowAccuracyReviewThreshold = 60
    reconcileLowAccuracyTagCategories(strategy, 60)
    expect(strategy.reviewTags).toEqual(['临界复习'])
    expect(strategy.newTopicTags).toEqual(['低分复习'])
    ai.saveAiConfig({ newTopicBeta: true })
    const counts = { single: 6, judge: 0, term: 0, short: 0 }
    await ai.enqueueGenerate('c1', counts)
    let body = createAiServerTask.mock.calls[0][0].body
    expect(body.newTopicBeta).toEqual({ newTarget: 6, errorTags: [], reviewTags: ['临界复习'], newTopicTags: ['低分复习'] })
    expect(body.prompt).toContain('本轮合计最多使用 2 道')
    expect(body.prompt).toContain('其他全新考点：本轮至少 4 道')
    expect(body.prompt).not.toContain('自动划入')
    expect(body.prompt).not.toContain('→新题')
    expect(strategy.reviewTags).toEqual(['临界复习'])
    expect(strategy.newTopicTags).toEqual(['低分复习'])

    data.state.settings.lowAccuracyReviewThreshold = 0
    reconcileLowAccuracyTagCategories(strategy, 0)
    await ai.enqueueGenerate('c1', counts)
    body = createAiServerTask.mock.calls[1][0].body
    expect(body.newTopicBeta).toEqual({ newTarget: 6, errorTags: [], reviewTags: ['临界复习', '低分复习'], newTopicTags: [] })
    expect(body.prompt).toContain('其他全新考点：本轮至少 6 道')
    expect(body.prompt).not.toContain('自动划入')
    expect(body.prompt).not.toContain('→新题')
  })

  it('点击后立刻切换章节，任务仍按点击时的章节提交，提示/状态不归到新章节', async () => {
    const { ai, data } = ready(useAiStore())
    const pending = ai.enqueueGenerate('c1', { single: 1, judge: 0, term: 0, short: 0 })
    data.state.currentChapterId = 'c2'
    await pending
    expect(createAiServerTask).toHaveBeenCalledTimes(1)
    expect(createAiServerTask.mock.calls[0][0].body.chapterId).toBe('c1')
    expect(ai.isSubmitting('c1')).toBe(false)
    expect(ai.isSubmitting('c2')).toBe(false)
    expect(data.state.currentChapterId).toBe('c2')
  })

  it('hasTaskForChapter 只看服务端任务，运行中的任务阻止重复提交', async () => {
    const { ai } = ready(useAiStore())
    ai.serverTasks = [{ id: 1, chapterId: 'c1', status: 'running' }]
    expect(ai.hasTaskForChapter('c1')).toBe(true)
    expect(ai.hasTaskForChapter('c2')).toBe(false)
    await ai.enqueueGenerate('c1', { single: 1, judge: 0, term: 0, short: 0 })
    expect(createAiServerTask).not.toHaveBeenCalled()
    ai.serverTasks = [{ id: 1, chapterId: 'c1', status: 'completed' }]
    expect(ai.hasTaskForChapter('c1')).toBe(false)
  })

  it('刷新恢复只拉服务端任务，旧本地队列不会被重提', async () => {
    const { ai, data } = ready(useAiStore())
    data.state.aiTaskQueue = [{ id: 'old', chapterId: 'c1', status: 'pending' }]
    await ai.resumeQueuedTasks()
    expect(listAiServerTasks).toHaveBeenCalled()
    expect(createAiServerTask).not.toHaveBeenCalled()
  })
})
