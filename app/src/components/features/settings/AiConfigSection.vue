<template>
  <section class="sm-tab">
    <div class="card">
      <div class="settings-section">
        <h4>AI API 配置</h4>

        <div v-if="providerId === 'ecnu'" class="ecnu-onboard">
          <div class="ecnu-onboard-copy">
            <strong>第一次使用学校模型？</strong>
            <p>Qbao 是个人项目，没有接入学校 OA，不能像 EduWork 一样一键配置。请到学校开放平台复制自己的 API Key，再粘贴到下方。</p>
            <p>步骤：打开开放平台 → 复制 API Key → 粘贴到「API 密钥」→ 测试连接（成功后自动保存）。</p>
          </div>
          <a class="btn btn-secondary btn-small" :href="CHAT_ECNU.keyUrl" target="_blank" rel="noopener noreferrer">获取 API Key</a>
        </div>

        <div class="settings-row">
          <label>提供商</label>
          <select v-model="providerId" class="select" @change="onProviderChange">
            <option v-for="p in ai.providers" :key="p.id" :value="p.id">{{ p.name }}</option>
          </select>
        </div>

        <div class="settings-row">
          <label>模型</label>
          <select v-model="modelId" class="select" @change="onModelChange">
            <option v-for="m in currentModels" :key="m._key" :value="m.id">{{ m.name || m.id }}</option>
          </select>
        </div>

        <div class="settings-row">
          <label>API 密钥</label>
          <div class="key-row">
            <input v-model="apiKeyInput" class="input key-input" :type="keyVisible ? 'text' : 'password'" :placeholder="keyPlaceholder">
            <button type="button" class="btn btn-ghost btn-small" @click="keyVisible = !keyVisible" :title="keyVisible ? '隐藏' : '显示'"><Icon name="eye" :size="14" /></button>
            <button type="button" class="btn btn-ghost btn-small" @click="clearKey" title="清除已保存密钥"><Icon name="trash" :size="14" /></button>
          </div>
        </div>
        <p class="ai-field-hint ai-key-hint">API 密钥只保存在当前设备，不会随账号同步；在新设备上需要重新填写。环境提示词、供应商、模型及其他 AI 设置会随同一账号同步。</p>

        <details class="ai-advanced">
          <summary>高级设置</summary>
          <div class="ai-advanced-body">
            <div class="ai-field">
              <label class="ai-field-label" for="ai-base-url">API 地址</label>
              <input
                id="ai-base-url"
                v-model="baseUrlDraft"
                class="input"
                type="url"
                inputmode="url"
                autocomplete="off"
                spellcheck="false"
                placeholder="https://api.example.com/v1"
              >
            </div>

            <div class="ai-field">
              <label class="ai-field-label" for="ai-protocol">API 协议</label>
              <select id="ai-protocol" v-model="protocolDraft" class="select ai-select">
                <option v-for="item in protocolOptions" :key="item.value" :value="item.value">{{ item.label }}</option>
              </select>
            </div>

            <div class="ai-field">
              <div class="ai-models-head">
                <span class="ai-field-label">模型列表</span>
                <button
                  type="button"
                  class="btn btn-secondary btn-small"
                  :disabled="modelDrafts.length >= AI_MAX_MODELS"
                  @click="addModel"
                >
                  <Icon name="plus" :size="14" />添加模型
                </button>
              </div>
              <div ref="modelListRef" class="ai-model-list">
                <div v-if="modelDrafts.length === 0" class="ai-model-empty">暂无模型</div>
                <div
                  v-for="model in modelDrafts"
                  :key="model._key"
                  class="ai-model-entry"
                  :data-model-key="model._key"
                >
                  <div class="ai-model-row">
                    <input
                      class="input ai-model-id"
                      type="text"
                      autocomplete="off"
                      spellcheck="false"
                      placeholder="模型 ID"
                      aria-label="模型 ID"
                      :value="model.id"
                      @input="setModelId(model, $event.target.value)"
                      @blur="trimModelId(model)"
                    >
                    <button
                      type="button"
                      class="ai-icon-btn"
                      :aria-expanded="expandedModelKey === model._key"
                      :aria-label="expandedModelKey === model._key ? '收起模型设置' : '展开模型设置'"
                      :title="expandedModelKey === model._key ? '收起模型设置' : '展开模型设置'"
                      @click="toggleModelDetails(model)"
                    >
                      <Icon :name="expandedModelKey === model._key ? 'chevron-down' : 'chevron-right'" :size="14" />
                    </button>
                    <button
                      type="button"
                      class="ai-icon-btn ai-icon-btn-danger"
                      aria-label="删除模型"
                      title="删除模型"
                      @click="removeModel(model)"
                    >
                      <Icon name="trash" :size="14" />
                    </button>
                  </div>
                  <div v-if="expandedModelKey === model._key" class="ai-model-details">
                    <label class="ai-subfield">
                      <span>显示名称</span>
                      <input v-model="model.name" class="input" type="text" placeholder="显示名称">
                    </label>
                    <label class="ai-subfield">
                      <span>上下文大小</span>
                      <input
                        v-model.number="model.context"
                        class="input"
                        type="number"
                        inputmode="numeric"
                        min="1024"
                        max="10000000"
                        step="1"
                        placeholder="默认"
                      >
                    </label>
                    <label class="ai-subfield">
                      <span>并发上限</span>
                      <input
                        v-model.number="model.concurrency"
                        class="input"
                        type="number"
                        inputmode="numeric"
                        min="0"
                        max="100"
                        step="1"
                        placeholder="默认"
                      >
                    </label>
                  </div>
                </div>
              </div>
            </div>

            <div v-if="currentModel && currentModel.thinking" class="ai-field">
              <label class="ai-field-label" for="ai-thinking">思考强度</label>
              <select id="ai-thinking" v-model="thinkingLevel" class="select ai-select">
                <option value="off">关闭</option>
                <option v-for="eff in reasoningEfforts" :key="eff" :value="eff">{{ reasoningLabel(eff) }}</option>
              </select>
            </div>

            <div class="ai-toggle-field">
              <div class="ai-toggle-copy">
                <span class="ai-field-label">AI 自动判定</span>
                <span class="ai-toggle-desc">生成后自动判定客观题（选择/判断）正误；主观题仍需你自行审核<em>（消耗一次额外调用）</em></span>
              </div>
              <Toggle v-model="selfCheck" />
            </div>

            <div class="ai-toggle-field">
              <div class="ai-toggle-copy">
                <span class="ai-field-label">新考点独立出题（内测）</span>
                <span class="ai-toggle-desc">默认关闭。开启后，本轮的新考点题会先从资料找候选并审核，再只从通过的候选出题；题量不够时，代码会按还缺的题数和题型持续补找、补出，直到设定题量。补不齐时本轮会失败并提示，不保存少题结果；耗时和额度也更高。错题、复习题仍按原方式生成，仅对文字资料生效。</span>
              </div>
              <Toggle v-model="newTopicBeta" />
            </div>

            <div class="ai-field">
              <label class="ai-field-label" for="ai-system-prompt">环境提示词</label>
              <p class="ai-field-hint">这段提示词将作为所有 AI 对话的基础上下文，用于稳定规范大模型行为；保存后会随账号同步到其他设备。<span>{{ systemPrompt.length }} 字</span></p>
              <textarea
                id="ai-system-prompt"
                v-model="systemPrompt"
                class="textarea"
                rows="4"
                maxlength="20000"
                placeholder="例如：你是一名专业的教育学教授助手，擅长根据教材内容生成高质量题目。"
              ></textarea>
            </div>

            <div class="ai-field ai-file-entry">
              <span class="ai-field-label">配置文件</span>
              <div class="ai-file-actions">
                <button type="button" class="btn btn-secondary btn-small" @click="openConfigFile">
                  <Icon name="file" :size="14" />打开配置文件
                </button>
                <button v-if="isProviderCustomized" type="button" class="btn btn-ghost btn-small" @click="resetProviderDefaults">
                  重置本提供商自定义设置
                </button>
              </div>
            </div>
          </div>
        </details>

        <div class="ai-actions">
          <button class="btn btn-primary btn-small" @click="saveConfig"><Icon name="check" :size="14" />保存配置</button>
          <button class="btn btn-secondary btn-small" :disabled="testing" @click="testConfig"><Icon name="search" :size="14" />{{ testing ? '测试中…' : '测试连接' }}</button>
        </div>
        <div class="ai-status" :class="'ai-status-' + statusType">
          <span v-if="statusMsg">{{ statusMsg }}</span>
        </div>
      </div>
    </div>

    <AiConfigFileDialog
      :open="configOpen"
      :initial-text="configText"
      :error="configError"
      :busy="configBusy"
      :file-name="'qbao-ai-config-' + providerId + '.json'"
      @close="configOpen = false"
      @apply="applyConfigText"
      @dirty="configError = ''"
    />
  </section>
</template>

<script setup>
// P2.2：AI 配置区块（自 SettingsModal.vue 拆出）— 状态走 store，交互留在区块内
import { computed, nextTick, onMounted, ref } from 'vue'
import { useAiStore } from '../../../stores/ai'
import { useDataStore } from '../../../stores/data'
import { useUiStore } from '../../../stores/ui'
import { getAiApiKey } from '../../../services/aiKeys'
import { CHAT_ECNU } from '../../../services/chatecnu'
import {
  AI_MAX_MODELS, AI_PROTOCOL_OPTIONS, AI_RETIRED_MODELS, buildAiConfigFile, normalizeModelList,
  parseAiConfigFile, runtimeOverrideForDraft, validateAiBaseUrlInput,
} from '../../../services/aiProviderConfig'
import Icon from '../../ui/Icon.vue'
import Toggle from '../../ui/Toggle.vue'
import AiConfigFileDialog from './AiConfigFileDialog.vue'

const ai = useAiStore()
const data = useDataStore()
const ui = useUiStore()

const providerId = ref('ecnu')
const modelId = ref('')
const apiKeyInput = ref('')
const keyVisible = ref(false)
const selfCheck = ref(false)
const newTopicBeta = ref(false)
const systemPrompt = ref('')
const statusMsg = ref('')
const statusType = ref('')
const testing = ref(false)
const thinkingLevel = ref('off')
const baseUrlDraft = ref('')
const protocolDraft = ref('openai-compatible')
const modelDrafts = ref([])
const expandedModelKey = ref(null)
const modelListRef = ref(null)
let modelKeySeed = 0
const configOpen = ref(false)
const configText = ref('')
const configError = ref('')
const configBusy = ref(false)
const protocolOptions = AI_PROTOCOL_OPTIONS

const currentProvider = computed(() => ai.getProvider(providerId.value))
const isProviderCustomized = computed(() => !!ai.getProviderOverride(providerId.value))
// 旧别名仍保留在目录中兼容旧配置，但不再作为新用户的可选项；只有当前已选中时才显示。
const currentModels = computed(() => modelDrafts.value.filter((m) => m.id && (!m.legacy || m.id === modelId.value)))
const currentModel = computed(() => modelDrafts.value.find((m) => m.id === modelId.value) || null)
const reasoningEfforts = computed(() => {
  const m = currentModel.value
  return m && m.thinking && Array.isArray(m.reasoningEfforts) ? m.reasoningEfforts : []
})
const keyPlaceholder = computed(() => {
  ai.keyRevision.value // 保存/清除后本机密钥变化时，刷新输入框占位提示
  const saved = getAiApiKey(providerId.value)
  return saved ? '已保存 (长度 ' + saved.length + ' 字符)' : '粘贴 ' + (currentProvider.value ? currentProvider.value.name : '') + ' API Key'
})

const REASONING_LABELS = { low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高' }
function reasoningLabel(effort) {
  return (REASONING_LABELS[effort] || effort) + '（' + effort + '）'
}

function defaultThinkingLevel(m) {
  const efforts = (m && Array.isArray(m.reasoningEfforts)) ? m.reasoningEfforts : []
  return m && m.thinking ? (m.defaultReasoningEffort || efforts[0] || 'off') : 'off'
}

function ensureReasoningDefaults(reset = false) {
  const m = currentModel.value
  if (!m || !m.thinking) {
    thinkingLevel.value = 'off'
    return
  }
  if (reset) {
    thinkingLevel.value = defaultThinkingLevel(m)
    return
  }
  if (thinkingLevel.value !== 'off' && !reasoningEfforts.value.includes(thinkingLevel.value)) {
    thinkingLevel.value = defaultThinkingLevel(m)
  }
}

function reasoningPayload(model) {
  const m = model || currentModel.value
  const supported = !!(m && m.thinking)
  const level = supported ? thinkingLevel.value : 'off'
  return {
    thinking: level !== 'off',
    reasoningEffort: level !== 'off' ? level : ''
  }
}

function newModelKey() {
  modelKeySeed += 1
  return 'model-' + modelKeySeed
}

function resetProviderDraft() {
  const p = currentProvider.value
  baseUrlDraft.value = (p && p.baseUrl) || ''
  protocolDraft.value = (p && p.apiStyle) || 'openai-compatible'
  modelDrafts.value = normalizeModelList((p && p.models) || []).map((m) => ({ ...m, _key: newModelKey() }))
  expandedModelKey.value = null
}

// 打开设置/切换 tab 时由父组件调用（先保证 provider 目录就绪再回填表单）
function loadForm() {
  return ai.ensureProviders().then(() => {
    const ac = data.state.aiConfig || {}
    providerId.value = ac.provider || 'ecnu'
    resetProviderDraft()
    modelId.value = ai.recalledModel(providerId.value)
    if (modelDrafts.value.length > 0 && !modelDrafts.value.some((m) => m.id === modelId.value)) {
      modelId.value = ai.defaultModelFor(providerId.value)
    }
    apiKeyInput.value = ''
    keyVisible.value = false
    selfCheck.value = ac.selfCheck === true
    newTopicBeta.value = ac.newTopicBeta === true
    systemPrompt.value = ac.systemPrompt || ''
    statusMsg.value = ''
    const canThink = !!(currentModel.value && currentModel.value.thinking)
    if (canThink && typeof ac.thinking === 'boolean') {
      thinkingLevel.value = ac.thinking
        ? (reasoningEfforts.value.includes(ac.reasoningEffort) ? ac.reasoningEffort : defaultThinkingLevel(currentModel.value))
        : 'off'
    } else if (canThink) {
      thinkingLevel.value = defaultThinkingLevel(currentModel.value)
    } else {
      thinkingLevel.value = 'off'
    }
    ensureReasoningDefaults()
  })
}

function onProviderChange() {
  resetProviderDraft()
  modelId.value = ai.defaultModelFor(providerId.value)
  apiKeyInput.value = ''
  thinkingLevel.value = 'off'
  statusMsg.value = ''
  ensureReasoningDefaults(true)
}

function onModelChange() {
  ensureReasoningDefaults()
}

function toggleModelDetails(model) {
  expandedModelKey.value = expandedModelKey.value === model._key ? null : model._key
}

function setModelId(model, raw) {
  const oldId = model.id || ''
  const nextId = String(raw || '')
  if (!model.name || model.name === oldId) model.name = nextId
  model.id = nextId
  if (modelId.value === oldId) modelId.value = nextId
}

function trimModelId(model) {
  const raw = String(model.id || '')
  const trimmed = raw.trim()
  if (trimmed === raw) return
  if (!model.name || model.name === raw) model.name = trimmed
  model.id = trimmed
  if (modelId.value === raw) modelId.value = trimmed
}

async function addModel() {
  if (modelDrafts.value.length >= AI_MAX_MODELS) return
  const providerModels = (currentProvider.value && currentProvider.value.models) || []
  const template = currentModel.value || providerModels.find((m) => !m.legacy) || providerModels[0] || null
  const normalizedTemplate = template ? normalizeModelList([template])[0] : null
  const draft = normalizedTemplate
    ? { ...normalizedTemplate }
    : {
        streaming: true,
        jsonSchema: false,
        jsonObject: true,
        vision: false,
        thinking: false,
        context: 128000,
        maxOutput: 8192,
      }
  draft.id = ''
  draft.name = ''
  draft._key = newModelKey()
  for (const key of ['description', 'recommended', 'aliasOf', 'legacy', 'concurrency']) delete draft[key]
  modelDrafts.value.push(draft)
  expandedModelKey.value = draft._key
  await nextTick()
  const input = modelListRef.value && modelListRef.value.querySelector('[data-model-key="' + draft._key + '"] .ai-model-id')
  if (input) {
    input.focus()
    if (typeof input.scrollIntoView === 'function') input.scrollIntoView({ block: 'nearest' })
  }
}

function removeModel(model) {
  const index = modelDrafts.value.indexOf(model)
  if (index < 0) return
  const wasSelected = !!model.id && model.id === modelId.value
  if (expandedModelKey.value === model._key) expandedModelKey.value = null
  modelDrafts.value.splice(index, 1)
  if (!wasSelected) return
  const fallback = modelDrafts.value.find((m) => m.id && !m.legacy) || modelDrafts.value.find((m) => m.id) || null
  modelId.value = fallback ? fallback.id : ''
  if (fallback) {
    thinkingLevel.value = defaultThinkingLevel(fallback)
    ensureReasoningDefaults()
  } else {
    thinkingLevel.value = 'off'
  }
}

// v3.33.1 修复：Modal 关闭即销毁内容（v-if），重开/切 tab 时父组件 watch 在
// pre-flush 阶段触发、aiCfgRef 尚为 null，loadForm 被跳过 → 模型选择一栏空白。
// 改为挂载即回填（幂等，与父组件 watch 兼容）。
onMounted(() => { loadForm() })

function collectFormDraft() {
  const provider = currentProvider.value
  if (!provider) throw new Error('AI 提供商目录尚未加载')
  const baseUrl = validateAiBaseUrlInput(baseUrlDraft.value)
  if (!baseUrl.ok) throw new Error(baseUrl.error)
  if (!protocolOptions.some((item) => item.value === protocolDraft.value)) {
    throw new Error('请选择有效的 API 协议')
  }

  const prepared = []
  const seen = new Set()
  for (const draft of modelDrafts.value) {
    const id = String(draft.id || '').trim()
    if (!id) throw new Error('模型 ID 不能为空')
    if (id.length > 128) throw new Error('模型 ID 不能超过 128 个字符')
    if (AI_RETIRED_MODELS.has(id)) {
      throw new Error(id + ' 已不再支持，请改用 ' + AI_RETIRED_MODELS.get(id))
    }
    if (seen.has(id)) throw new Error('模型 ID 不能重复：' + id)
    seen.add(id)

    if (draft.context !== undefined && draft.context !== null && draft.context !== '') {
      if (!Number.isInteger(draft.context) || draft.context < 1024 || draft.context > 10000000) {
        throw new Error('模型 ' + id + ' 的上下文大小需为 1024 到 10000000 的整数')
      }
    }
    if (draft.concurrency !== undefined && draft.concurrency !== null && draft.concurrency !== '') {
      if (!Number.isInteger(draft.concurrency) || draft.concurrency < 0 || draft.concurrency > 100) {
        throw new Error('模型 ' + id + ' 的并发上限需为 0 到 100 的整数')
      }
    }
    const copy = { ...draft, id }
    delete copy._key
    prepared.push(copy)
  }
  if (prepared.length === 0) throw new Error('模型列表不能为空，请至少填写一个模型 ID')
  if (prepared.length > AI_MAX_MODELS) throw new Error('模型列表最多 ' + AI_MAX_MODELS + ' 个')
  const models = normalizeModelList(prepared)
  if (models.length !== prepared.length) throw new Error('模型配置无效，请检查模型 ID 与能力字段')

  let model = String(modelId.value || '').trim()
  if (!models.some((m) => m.id === model)) {
    const fallback = models.find((m) => !m.legacy) || models[0]
    model = fallback.id
    modelId.value = model
    thinkingLevel.value = defaultThinkingLevel(fallback)
    ensureReasoningDefaults()
  } else if (modelId.value !== model) {
    modelId.value = model
  }
  return {
    provider: providerId.value,
    model,
    baseUrl: baseUrl.value,
    protocol: protocolDraft.value,
    models,
  }
}

function saveFormDraft(draft, apiKey, model) {
  const selected = model || draft.models.find((m) => m.id === draft.model) || currentModel.value
  ai.saveAdvancedAiConfig({
    provider: draft.provider,
    model: draft.model,
    apiKey,
    baseUrl: draft.baseUrl,
    protocol: draft.protocol,
    models: draft.models,
    systemPrompt: systemPrompt.value,
    selfCheck: selfCheck.value,
    newTopicBeta: newTopicBeta.value,
    ...reasoningPayload(selected),
  })
}

async function saveConfig() {
  try {
    const draft = collectFormDraft()
    const selected = draft.models.find((m) => m.id === draft.model)
    saveFormDraft(draft, apiKeyInput.value, selected)
    apiKeyInput.value = ''
    await loadForm()
    statusMsg.value = '配置已保存'
    statusType.value = 'ok'
  } catch (e) {
    statusMsg.value = (e.message || '保存失败')
    statusType.value = 'err'
  }
}

async function testConfig() {
  statusMsg.value = '正在通过后端测试连接…'
  statusType.value = 'info'
  testing.value = true
  const typedKey = apiKeyInput.value.trim()
  try {
    const draft = collectFormDraft()
    const selected = draft.models.find((m) => m.id === draft.model)
    const baseProvider = ai.getBaseProvider(providerId.value)
    // 显式传 null 表示「本次测试不使用已保存的覆盖」：否则用户把表单恢复默认、
    // 尚未保存就测试时，store 会回退到旧的持久化覆盖并测试错误地址。
    const aiOverride = runtimeOverrideForDraft(baseProvider, draft, draft.model) || null
    // 先验证（表单里新粘贴的 Key 优先生效），成功后才保存，避免错误 Key 覆盖有效配置。
    const r = await ai.testConnection({
      provider: providerId.value,
      model: draft.model,
      apiKey: typedKey || undefined,
      aiOverride
    })
    saveFormDraft(draft, typedKey, selected)
    apiKeyInput.value = ''
    await loadForm()
    statusMsg.value = '连接成功 (' + r.provider + '/' + r.model + ')，耗时 ' + (r.latencyMs || '?') + 'ms；配置已保存'
    statusType.value = 'ok'
  } catch (e) {
    statusMsg.value = (e.message || '测试失败')
    statusType.value = 'err'
  } finally {
    testing.value = false
  }
}

function openConfigFile() {
  try {
    const draft = collectFormDraft()
    const selected = draft.models.find((m) => m.id === draft.model)
    const reasoning = reasoningPayload(selected)
    const file = buildAiConfigFile({
      provider: draft.provider,
      model: draft.model,
      baseUrl: draft.baseUrl,
      protocol: draft.protocol,
      models: draft.models,
      thinking: reasoning.thinking,
      reasoningEffort: reasoning.reasoningEffort,
      selfCheck: selfCheck.value,
      newTopicBeta: newTopicBeta.value,
    })
    configText.value = JSON.stringify(file, null, 2) + '\n'
    configError.value = ''
    configOpen.value = true
  } catch (e) {
    statusMsg.value = (e.message || '无法生成配置文件')
    statusType.value = 'err'
  }
}

async function applyConfigText(text) {
  configBusy.value = true
  configError.value = ''
  try {
    const providerIds = new Set(ai.providers.map((p) => p.id))
    const parsed = parseAiConfigFile(text, { providerIds })
    const baseProvider = ai.getBaseProvider(parsed.provider)
    if (!baseProvider) throw new Error('未知 AI 供应商：' + parsed.provider)
    ai.saveAdvancedAiConfig({
      provider: parsed.provider,
      model: parsed.model,
      baseUrl: parsed.baseUrl,
      protocol: parsed.protocol,
      models: parsed.models,
      thinking: parsed.thinking,
      reasoningEffort: parsed.reasoningEffort,
      selfCheck: parsed.selfCheck,
      newTopicBeta: parsed.newTopicBeta,
      systemPrompt: systemPrompt.value,
    })
    configOpen.value = false
    await loadForm()
    statusMsg.value = '配置文件已应用并保存（' + parsed.provider + ' / ' + parsed.model + '）'
    statusType.value = 'ok'
  } catch (e) {
    configError.value = (e.message || '配置文件无法应用')
  } finally {
    configBusy.value = false
  }
}

async function resetProviderDefaults() {
  const base = ai.getBaseProvider(providerId.value)
  if (!base) return
  const ok = await ui.openConfirm(
    '重置本提供商自定义设置',
    '将移除当前提供商的 API 地址、协议和模型列表自定义，恢复为 Qbao 内置目录。已保存的 API Key 和其他运营设置不受影响。',
    '重置',
    { danger: true }
  )
  if (!ok) return
  ai.saveProviderOverride(providerId.value, null)
  await loadForm()
  statusMsg.value = '已恢复默认 API 地址、协议和模型列表'
  statusType.value = 'ok'
}

async function clearKey() {
  const ok = await ui.openConfirm('清除 API 密钥', '清除后将无法使用 AI 出题功能，需要重新配置密钥。确定清除？', '清除', { danger: true })
  if (!ok) return
  ai.clearApiKey(providerId.value)
  ui.toast('已清除 ' + providerId.value + ' 的密钥', 'info')
}

defineExpose({ loadForm })
</script>

<style scoped>
.settings-row { display: flex; align-items: center; gap: var(--space-md); padding: var(--space-md) 0; border-bottom: 1px solid var(--border-light); }
.settings-row label:not(.toggle-switch) { min-width: 110px; font-size: var(--fs-base); color: var(--text-primary); flex-shrink: 0; }
.ecnu-onboard { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--space-md); margin: var(--space-md) 0; padding: var(--space-md); border: 1px solid rgba(65, 118, 230, 0.18); border-radius: var(--radius-md); background: rgba(65, 118, 230, 0.06); }
.ecnu-onboard-copy { min-width: 0; }
.ecnu-onboard-copy strong { display: block; margin-bottom: 4px; color: var(--text-primary); font-size: var(--fs-sm); }
.ecnu-onboard-copy p { margin: 0 0 4px; color: var(--text-secondary); font-size: var(--fs-xs); line-height: 1.65; }
.ecnu-onboard > .btn { flex-shrink: 0; text-decoration: none; }
@media (max-width: 640px) {
  .ecnu-onboard { flex-direction: column; }
}
.key-row { display: flex; gap: 6px; flex: 1; }
.key-input { flex: 1; }
.ai-advanced { border-top: 1px solid var(--border-light); }
.ai-advanced > summary { cursor: pointer; list-style: none; padding: 12px 0 4px; color: var(--color-primary); font-size: var(--fs-sm); font-weight: 600; display: flex; align-items: center; gap: 6px; }
.ai-advanced > summary::-webkit-details-marker { display: none; }
.ai-advanced > summary::before { content: '▸'; font-size: 11px; transition: transform var(--transition-fast); }
.ai-advanced[open] > summary::before { transform: rotate(90deg); }
.ai-advanced-body { padding-top: 4px; display: flex; flex-direction: column; }
.ai-key-hint { margin: -6px 0 var(--space-md) 110px; }
.ai-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; padding: var(--space-md) 0; border-bottom: 1px solid var(--border-light); }
.ai-field-label { font-size: var(--fs-base); color: var(--text-primary); }
.ai-field-hint { margin: 0; color: var(--text-muted); font-size: var(--fs-xs); line-height: 1.65; }
.ai-field-hint span { margin-left: 4px; }
.ai-select { max-width: 260px; }
.ai-models-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-sm); }
.ai-model-list { border: 1px solid var(--border-light); border-radius: var(--radius-md); overflow: hidden; }
.ai-model-empty { padding: 18px 12px; text-align: center; color: var(--text-muted); font-size: var(--fs-sm); }
.ai-model-entry { border-bottom: 1px solid var(--border-light); }
.ai-model-entry:last-child { border-bottom: 0; }
.ai-model-row { display: flex; align-items: center; gap: 2px; padding: 4px 4px 4px 8px; }
.ai-model-id { flex: 1; min-width: 0; }
.ai-icon-btn { display: inline-flex; align-items: center; justify-content: center; flex: 0 0 28px; width: 28px; height: 28px; padding: 0; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--text-muted); cursor: pointer; }
.ai-icon-btn:hover { background: var(--surface-hover); color: var(--text-primary); }
.ai-icon-btn-danger:hover { color: var(--color-danger); }
.ai-model-details { display: grid; grid-template-columns: minmax(0, 1.4fr) repeat(2, minmax(0, 1fr)); gap: 10px 12px; padding: 2px 8px 12px; }
.ai-subfield { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.ai-subfield > span { font-size: var(--fs-xs); color: var(--text-muted); }
.ai-toggle-field { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--space-md); padding: var(--space-md) 0; border-bottom: 1px solid var(--border-light); }
.ai-toggle-copy { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.ai-toggle-desc { color: var(--text-secondary); font-size: var(--fs-sm); line-height: 1.65; }
.ai-toggle-desc em { color: var(--text-muted); font-style: normal; font-size: var(--fs-xs); }
.ai-file-entry { border-bottom: 0; }
.ai-file-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.ai-actions { display: flex; gap: var(--space-sm); margin-top: var(--space-lg); }
.ai-status { margin-top: var(--space-sm); font-size: var(--fs-sm); color: var(--text-muted); }
.ai-status-ok { color: var(--color-success); }
.ai-status-err { color: var(--color-danger); }
.ai-status-info { color: var(--color-primary); }
@media (max-width: 640px) {
  .ai-select { max-width: none; }
  .ai-model-details { grid-template-columns: 1fr; }
  .ai-key-hint { margin-left: 0; }
}
</style>
