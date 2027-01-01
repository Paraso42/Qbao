// ============================================================
// ai store — AI 出题编排
// 所有出题都走服务端任务；任务完成由服务端落题库，客户端只同步结果。
// ============================================================
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { useDataStore } from './data'
import { useUserStore } from './user'
import { useUiStore } from './ui'
import {
  fetchProvidersList, aiTest, aiCheckEcnKey, createAiServerTask,
} from '../services/aiApi'
import { getAiApiKey, setAiApiKey, removeAiApiKey, hasAnyAiApiKey, normalizeAiApiKeyInput } from '../services/aiKeys'
import { touchAiConfigSync } from '../services/aiConfigSync'
import { computeStrategyTargets, generatePromptText, resolveStrategyTagRouting } from '../services/strategy'
import { buildQuestionSettingsPayload } from '../services/questionSettings'
import { formatFileSize } from '../services/utils'
// v3.32 (P2.1)：生成核心与历史统计拆分到独立服务模块，store 只保留编排
import { collectChapterHistory } from '../services/aiHistory'
import { prepareUploadData } from '../services/aiTasks'
import { createServerTaskController } from '../services/aiServerTasks'
import { createMaterialManager } from '../services/aiMaterials'
import {
  applyProviderOverride, buildProviderOverride, migrateAiModelId, normalizeProviderOverride,
  runtimeOverrideFrom,
} from '../services/aiProviderConfig'

export const useAiStore = defineStore('ai', () => {
  const data = useDataStore()
  const user = useUserStore()
  const ui = useUiStore()

  const rawProviders = ref([])
  const providersLoaded = ref(false)
  // 密钥保存在 aiKeys 的同步存储里（非 Pinia 响应式）；用版本号把保存/清除动作
  // 传播到依赖它的界面，保证引导卡片能在保存 Key 后立即消失。
  const keyRevision = ref(0)
  // 最近一次密钥检查的瞬时结果，仅用于出题前反馈，不落库、不参与同步。
  const keyCheck = ref({ state: 'idle', provider: '', message: '', checkedAt: 0 })
  // 服务端任务列表/轮询由独立 controller 提供；客户端不再导入结果。
  const {
    serverTasks, serverTasksLoading, queueDialogOpen, unreadFailureIds,
    refreshServerTasks, hasActiveServerTasks, startServerTaskPolling, stopServerTaskPolling,
    cancelServerTask, openQueueDialog, closeQueueDialog,
  } = createServerTaskController({ user, ui, data })
  const submittingChapters = ref([])
  // v3.32 (P2.1)：章节资料管理（元数据/IDB/文件池关联）独立成 manager
  const {
    getChapterMaterials, saveChapterMaterials, getExtIcon,
    addMaterialFiles, removeMaterial, reconcilePoolMaterials, assignPoolFileToChapter,
    isUsableMaterial, refreshPoolMaterials, retryMaterial,
  } = createMaterialManager({ data, ui })

  const aiConfig = computed(() => data.state.aiConfig || {})
  // 服务端目录是基础，用户覆盖只保存与基础目录不同的字段，这样未来更新默认值时不会被旧配置冻结。
  const providers = computed(() => {
    const overrides = aiConfig.value.providerOverrides || {}
    return rawProviders.value.map((provider) => applyProviderOverride(provider, overrides[provider.id]))
  })

  const providersError = ref('')
  async function ensureProviders(force = false) {
    if (providersLoaded.value && !force) return providers.value
    try {
      rawProviders.value = await fetchProvidersList()
      providersError.value = ''
    } catch (e) {
      rawProviders.value = []
      providersError.value = (e && e.message) || '无法连接 AI 服务'
      console.warn('[ai] fetchProviders failed:', e && e.message)
    } finally {
      providersLoaded.value = true
    }
    return providers.value
  }

  function getProvider(id) {
    return providers.value.find((p) => p.id === id) || null
  }
  // 未叠加用户覆盖的目录项，用于计算覆盖差异（保存最少的自定义字段）。
  function getBaseProvider(id) {
    return rawProviders.value.find((p) => p.id === id) || null
  }
  function getProviderOverride(id) {
    return (aiConfig.value.providerOverrides || {})[id] || null
  }
  function saveProviderOverride(providerId, override) {
    if (!providerId) return
    const cfg = data.state.aiConfig
    if (!cfg) data.state.aiConfig = {}
    if (!cfg.providerOverrides) cfg.providerOverrides = {}
    const normalized = normalizeProviderOverride(override)
    if (normalized) cfg.providerOverrides[providerId] = normalized
    else delete cfg.providerOverrides[providerId]
    touchAiConfigSync(cfg, ['providerOverrides'])
    data.saveState()
  }
  function runtimeAiOverride(providerId, modelId) {
    if (!providerId || !modelId) return undefined
    return runtimeOverrideFrom(getProviderOverride(providerId), modelId)
  }
  function defaultModelFor(providerId) {
    const p = getProvider(providerId)
    if (p && p.models && p.models.length > 0) {
      const preferred = p.models.find((m) => !m.legacy) || p.models[0]
      return preferred.id
    }
    return 'ecnu-max'
  }
  function rememberModel(providerId, modelId) {
    if (!data.state.aiConfig.modelByProvider) data.state.aiConfig.modelByProvider = {}
    data.state.aiConfig.modelByProvider[providerId] = migrateAiModelId(modelId)
    touchAiConfigSync(data.state.aiConfig, ['modelByProvider'])
    data.saveState()
  }
  function recalledModel(providerId) {
    const map = data.state.aiConfig.modelByProvider || {}
    return migrateAiModelId(map[providerId]) || defaultModelFor(providerId)
  }
  function effectiveModel() {
    const ac = aiConfig.value
    const provider = ac.provider || 'ecnu'
    const p = getProvider(provider)
    const validModel = (id) => !p || !p.models || p.models.length === 0 || p.models.some((m) => m.id === id)
    const remembered = migrateAiModelId((data.state.aiConfig.modelByProvider || {})[provider])
    if (remembered && validModel(remembered)) return remembered
    const configured = migrateAiModelId(ac.model)
    if (configured && validModel(configured)) return configured
    return defaultModelFor(provider)
  }

  // —— AI 配置保存/测试 ——
  function hasKeyForProvider(providerId) {
    keyRevision.value // 建立响应式依赖：saveAiConfig / clearApiKey 会递增
    return !!getAiApiKey(providerId || aiConfig.value.provider || 'ecnu')
  }

  function providerLabel(providerId) {
    if (!providerId || providerId === 'ecnu') return 'ChatECNU'
    const provider = getProvider(providerId)
    return (provider && provider.name) || providerId
  }

  function keyFailure(code, message) {
    const err = new Error(message)
    err.code = code
    return err
  }

  // 校验 API Key；不消耗出题额度。apiKey 参数用于「先测试、确认有效后再保存」的引导流程，
  // 不传则读取当前 provider 已保存的密钥。
  async function checkKey({ provider, model, apiKey } = {}) {
    const providerId = provider || aiConfig.value.provider || 'ecnu'
    const rawKey = apiKey === undefined ? getAiApiKey(providerId) : apiKey
    const key = normalizeAiApiKeyInput(rawKey)
    const providerName = providerLabel(providerId)
    const fail = (code, message) => {
      keyCheck.value = { state: code === 'AI_KEY_MISSING' ? 'missing' : 'invalid', provider: providerId, message, checkedAt: Date.now() }
      throw keyFailure(code, message)
    }
    if (!key) {
      fail('AI_KEY_MISSING', '还没有填写 ' + providerName + ' API Key。' + (providerId === 'ecnu' ? '请按引导从学校开放平台获取自己的 API Key，再粘贴保存。' : '请到「设置 → AI 配置」填写。'))
    }
    if (key.length < 10) {
      fail('AI_KEY_INVALID', '这个 API Key 太短，可能没有复制完整。请回到学校开放平台重新复制完整的 Key。')
    }
    // 当前只为学校官方接口提供不消耗额度的远端预检；其它服务商、或者
    // 学校接口被改成自定义地址/协议时，先做本地完整性检查，
    // 真正的有效性在首次「测试连接」或生成时由服务端判定。
    const providerOverride = getProviderOverride(providerId)
    const customEndpoint = !!(providerOverride && (providerOverride.baseUrl || providerOverride.protocol))
    if (providerId !== 'ecnu' || customEndpoint) {
      keyCheck.value = { state: 'unverified', provider: providerId, message: '', checkedAt: Date.now() }
      return { ok: true, provider: providerId, verified: false }
    }
    keyCheck.value = { state: 'checking', provider: providerId, message: '', checkedAt: Date.now() }
    try {
      const resolvedModel = migrateAiModelId(model || effectiveModel())
      const res = await aiCheckEcnKey({
        apiKey: key,
        provider: providerId,
        model: resolvedModel,
        aiOverride: runtimeAiOverride(providerId, resolvedModel),
      })
      keyCheck.value = { state: 'valid', provider: providerId, message: '', checkedAt: Date.now() }
      return { ...res, ok: true, provider: providerId, verified: true }
    } catch (e) {
      const message = (e && e.message) || 'API Key 校验失败，请稍后再试'
      keyCheck.value = { state: 'invalid', provider: providerId, message, checkedAt: Date.now() }
      throw keyFailure('AI_KEY_INVALID', message)
    }
  }

  // 出题前预检：返回结构化结果给界面决定是否弹出引导，避免后端/上游的 401 被误当登录过期。
  async function validateKeyForGeneration() {
    try {
      await checkKey()
      return { ok: true, provider: aiConfig.value.provider || 'ecnu' }
    } catch (e) {
      return { ok: false, code: e.code || 'AI_KEY_INVALID', message: e.message || '请检查 API Key 配置' }
    }
  }

  function saveAiConfig({ provider, model, apiKey, systemPrompt, selfCheck, newTopicBeta, useServerQueue, taskInterval, thinking, reasoningEffort }) {
    const ac = data.state.aiConfig
    if (!ac) data.state.aiConfig = {}
    const cfg = data.state.aiConfig
    const syncFields = []
    if (provider) {
      cfg.provider = provider
      syncFields.push('provider')
      if (model) rememberModel(provider, model)
      cfg.model = model ? migrateAiModelId(model) : effectiveModel()
      syncFields.push('model')
    }
    if (typeof apiKey === 'string' && apiKey.trim()) {
      setAiApiKey(cfg.provider || 'ecnu', apiKey.trim())
    }
    cfg.apiKeySet = hasAnyAiApiKey()
    if (typeof systemPrompt === 'string') { cfg.systemPrompt = systemPrompt; syncFields.push('systemPrompt') }
    if (typeof selfCheck === 'boolean') { cfg.selfCheck = selfCheck; syncFields.push('selfCheck') }
    if (typeof newTopicBeta === 'boolean') { cfg.newTopicBeta = newTopicBeta; syncFields.push('newTopicBeta') }
    if (typeof useServerQueue === 'boolean') { cfg.useServerQueue = useServerQueue; syncFields.push('useServerQueue') }
    if (typeof taskInterval === 'number') { cfg.taskInterval = taskInterval; syncFields.push('taskInterval') }
    if (typeof thinking === 'boolean') { cfg.thinking = thinking; syncFields.push('thinking') }
    if (typeof reasoningEffort === 'string') { cfg.reasoningEffort = reasoningEffort; syncFields.push('reasoningEffort') }
    if (syncFields.length > 0) touchAiConfigSync(cfg, syncFields)
    // v3.30.1：流式输出暂时停用（见 executeTask 注释）；不再强制开启
    // cfg.streamMode = true
    keyRevision.value += 1
    keyCheck.value = { state: 'idle', provider: '', message: '', checkedAt: 0 }
    data.saveState()
  }

  function clearApiKey(providerId) {
    removeAiApiKey(providerId)
    data.state.aiConfig.apiKeySet = hasAnyAiApiKey()
    keyRevision.value += 1
    keyCheck.value = { state: 'idle', provider: '', message: '', checkedAt: 0 }
    data.saveState()
  }

  // 设置页可在保存前用表单中的临时 Key 测试；成功后再保存，避免错误 Key 覆盖已保存的有效 Key。
  async function testConnection({ provider, model, apiKey, aiOverride } = {}) {
    const ac = aiConfig.value
    const providerId = provider || ac.provider || 'ecnu'
    const key = apiKey === undefined
      ? getAiApiKey(providerId)
      : normalizeAiApiKeyInput(apiKey)
    if (!key) throw new Error('请先保存 API 密钥')
    const modelId = migrateAiModelId(model || (providerId === (ac.provider || 'ecnu') ? effectiveModel() : defaultModelFor(providerId)))
    const runtimeOverride = aiOverride === undefined ? runtimeAiOverride(providerId, modelId) : aiOverride
    const res = await aiTest({ apiKey: key, provider: providerId, model: modelId, message: 'ping', aiOverride: runtimeOverride })
    return { ...res, provider: providerId, model: modelId }
  }

  // 高级设置与配置文件导入共用：先算「相对服务端默认目录的最小覆盖」，再保存。
  function saveAdvancedAiConfig({
    provider, model, apiKey, baseUrl, protocol, models,
    thinking, reasoningEffort, selfCheck, newTopicBeta, systemPrompt,
  }) {
    const baseProvider = getBaseProvider(provider)
    if (!baseProvider) throw new Error('未知 AI 供应商：' + provider)
    const override = buildProviderOverride(baseProvider, { baseUrl, protocol, models })
    saveProviderOverride(provider, override)
    saveAiConfig({
      provider,
      model,
      apiKey,
      systemPrompt,
      selfCheck,
      newTopicBeta,
      useServerQueue: true,
      thinking,
      reasoningEffort: thinking ? reasoningEffort : '',
    })
    return { override }
  }

  // —— 服务端出题任务 ——
  function hasTaskForChapter(chapterId) {
    return (serverTasks.value || []).some(
      (t) => t.chapterId === chapterId && (t.status === 'queued' || t.status === 'running')
    )
  }

  function isSubmitting(chapterId) {
    return submittingChapters.value.includes(chapterId)
  }

  function setSubmitting(chapterId, value) {
    const current = submittingChapters.value
    submittingChapters.value = value
      ? Array.from(new Set([...current, chapterId]))
      : current.filter((id) => id !== chapterId)
  }

  function newClientRequestId() {
    try {
      if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return 'ai-' + crypto.randomUUID()
      }
    } catch (e) { /* ignore */ }
    return 'ai-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)
  }

  function buildReasoningOpts() {
    const ac = aiConfig.value
    if (ac.thinking !== true) return { enabled: false }
    const reasoning = { enabled: true }
    if (ac.reasoningEffort) reasoning.effort = ac.reasoningEffort
    return reasoning
  }

  // 点击一次只提交一个服务端任务。章节、题型、资料和历史都在 await 前固定，
  // 提交期间切换到其他章节也不会把任务/错误提示落到新章节。
  async function enqueueGenerate(chapterId, typeCounts) {
    const ch = data.state.chapters[chapterId]
    if (!ch) { ui.toast('章节不存在', 'err'); return false }
    if (!user.isOnline || !user.token) { ui.toast('请先登录', 'err'); return false }
    if (isSubmitting(chapterId) || hasTaskForChapter(chapterId)) {
      ui.toast('该章节已有出题任务', 'info')
      return false
    }
    if (data.hasUnfinishedQuizSet(ch)) {
      ui.toast('本章节还有未做完的题目，请先完成本轮答题', 'err')
      return false
    }

    const providerId = aiConfig.value.provider || 'ecnu'
    if (!hasKeyForProvider(providerId)) {
      ui.toast('请先配置 AI API Key', 'err')
      if (providerId === 'ecnu') ui.openAiSetup({ reason: 'start', message: '' })
      else ui.openSettings('aiconfig')
      return false
    }

    const strategy = data.getChStrategy(chapterId)
    if (strategy && typeCounts) {
      strategy.typeCounts = { ...typeCounts }
      data.saveState()
    }
    const counts = typeCounts || (strategy && strategy.typeCounts) || {}
    const totalQ = ['single', 'judge', 'multi', 'term', 'short'].reduce((sum, key) => sum + (Number(counts[key]) || 0), 0)
    if (totalQ === 0) { ui.toast('请至少设置一道题目的数量', 'err'); return false }

    // 文档以服务端文件池为准。提交前静默核对，过期/已删除文件不再被误当成资料。
    const refreshed = await refreshPoolMaterials(chapterId)
    const materials = (getChapterMaterials(chapterId) || []).slice()
    if (!refreshed && materials.some((m) => m._poolFile || m._needsResave)) {
      ui.toast('暂时无法向文件池确认文档是否仍在有效期，本次未出题。请检查网络后重试。', 'err')
      return false
    }
    if (!materials.some(isUsableMaterial)) {
      ui.toast('本章节没有仍在有效期内的复习资料，请重新上传后再出题', 'err')
      return false
    }
    const ac = aiConfig.value
    const model = effectiveModel()
    const envPrompt = ac.systemPrompt ? (ac.systemPrompt.trim() + '\n\n') : ''
    const routedTags = strategy
      ? resolveStrategyTagRouting(strategy, data.state.settings && data.state.settings.lowAccuracyReviewThreshold)
      : null
    const taskSnapshot = {
      chapterId,
      chapterName: ch.name,
      log: [],
      promptText: generatePromptText(data.state, chapterId),
      strategySnapshot: strategy ? JSON.parse(JSON.stringify(strategy)) : null,
    }
    // 内测开关默认关闭；只有显式开启且本轮确有 new 配额时，才在任务里带快照。
    // 服务端见不到该字段就完全走原路径，旧客户端/旧任务无需迁移。
    const betaAllocation = ac.newTopicBeta === true && routedTags
      ? computeStrategyTargets(totalQ, strategy.errPct || 0, strategy.reviewPct || 0, routedTags.errorTags, routedTags.reviewTags)
      : null
    const newTopicBeta = betaAllocation && betaAllocation.new > 0
      ? {
          newTarget: betaAllocation.new,
          errorTags: routedTags.errorTags.slice(),
          reviewTags: routedTags.reviewTags.slice(),
          newTopicTags: routedTags.newTopicTags.slice(),
        }
      : undefined
    const bodyBase = {
      typeCounts: { ...counts },
      questionSettings: buildQuestionSettingsPayload(data.state.settings),
      prompt: envPrompt + taskSnapshot.promptText,
      chapterHistory: collectChapterHistory(data.state, chapterId),
      chapterId,
      selfCheck: ac.selfCheck === true,
      ...(newTopicBeta ? { newTopicBeta } : {}),
      reasoning: buildReasoningOpts(),
      aiOverride: runtimeAiOverride(providerId, model),
      clientRequestId: newClientRequestId(),
    }
    const apiKey = getAiApiKey(providerId)

    setSubmitting(chapterId, true)
    try {
      const uploadData = await prepareUploadData(materials, taskSnapshot)
      await createAiServerTask({
        apiKey,
        provider: providerId,
        model,
        body: {
          ...bodyBase,
          // 不再提交文档正文：只带本机图片，服务端只从该章当前有效的文件池取文本。
          imageUrls: uploadData.images,
        },
      })
      if (ch._hasNewFilesSinceLastGen) {
        ch._hasNewFilesSinceLastGen = false
        ch._lastGenTime = Date.now()
        data.saveState()
      }
      await refreshServerTasks()
      startServerTaskPolling()
      ui.toast(ch.name + ' 已提交到服务端出题', 'info')
      return true
    } catch (e) {
      ui.toast((e && e.message) || '提交出题任务失败', 'err', 6000)
      return false
    } finally {
      setSubmitting(chapterId, false)
    }
  }

  // 启动/登录后恢复服务端任务状态；旧本地任务不再执行，也不自动重新提交。
  async function resumeQueuedTasks() {
    if (!user.isOnline || !user.token) return
    await refreshServerTasks()
    if (hasActiveServerTasks()) startServerTaskPolling()
  }

  return {
    providers, providersLoaded, providersError,
    queueDialogOpen, serverTasks, serverTasksLoading, unreadFailureIds,
    aiConfig, keyRevision, keyCheck,
    getChapterMaterials, saveChapterMaterials,
    ensureProviders, getProvider, getBaseProvider, getProviderOverride, defaultModelFor, rememberModel, recalledModel, effectiveModel,
    hasKeyForProvider, checkKey, validateKeyForGeneration,
    saveAiConfig, saveProviderOverride, saveAdvancedAiConfig, clearApiKey, testConnection, runtimeAiOverride,
    enqueueGenerate, hasTaskForChapter, isSubmitting,
    refreshServerTasks, cancelServerTask, openQueueDialog, closeQueueDialog,
    startServerTaskPolling, stopServerTaskPolling, hasActiveServerTasks, resumeQueuedTasks,
    addMaterialFiles, removeMaterial, assignPoolFileToChapter, reconcilePoolMaterials, getExtIcon,
    isUsableMaterial, refreshPoolMaterials, retryMaterial,
    formatFileSize
  }
})
