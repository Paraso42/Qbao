<template>
  <section class="sm-tab">
    <div class="card">
      <div class="settings-section">
        <h4>AI API 配置</h4>
        <p class="ai-desc">选择 AI 提供商并配置对应 API 密钥，可在章节界面使用 AI 自动生成题目。密钥仅保存在本机，不随数据同步。</p>
        <p v-if="IS_DESKTOP" class="ai-help-note">桌面端：密钥由系统安全存储（Windows DPAPI / safeStorage）加密落盘，应用内不保留明文。</p>
        <p v-else class="ai-help-note">网页端：密钥仅以混淆形式保存在本地浏览器，无法达到系统级加密强度，请勿在公共设备保存密钥。</p>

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
            <option v-for="m in currentModels" :key="m.id" :value="m.id">{{ m.name }}</option>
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

        <details class="ai-advanced">
          <summary>高级设置</summary>
          <div class="ai-advanced-body">
            <div v-if="currentProvider" class="ai-provider-meta">
              <p v-if="currentProvider.description" class="ai-provider-desc">{{ currentProvider.description }}</p>
              <div class="cap-chips">
                <span v-if="currentProvider.capabilities && currentProvider.capabilities.streaming" class="cap-chip">流式</span>
                <span v-if="currentProvider.capabilities && currentProvider.capabilities.jsonSchema" class="cap-chip">JSON Schema</span>
                <span v-if="currentProvider.capabilities" class="cap-chip">{{ formatContext(currentProvider.capabilities.maxContext) }} 上下文</span>
                <span v-if="currentProvider.capabilities && currentProvider.capabilities.vision" class="cap-chip">图像理解</span>
                <span v-if="isProviderCustomized" class="cap-chip cap-chip-custom">已自定义</span>
              </div>
            </div>

            <div class="settings-col">
              <label class="col-label" for="ai-base-url">API 地址</label>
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
              <p class="col-hint">仅支持公网 HTTPS，不能包含账号密码、查询参数或片段。修改前请确认地址属于可信服务；测试或生成时 API Key 会发送到该地址。</p>
            </div>

            <div class="settings-row">
              <label for="ai-protocol">API 协议</label>
              <select id="ai-protocol" v-model="protocolDraft" class="select">
                <option v-for="item in protocolOptions" :key="item.value" :value="item.value">{{ item.label }}</option>
              </select>
              <span class="row-desc">切换协议不会自动改写 API 地址，请填写与该协议匹配的接口地址。</span>
            </div>

            <div class="settings-col">
              <label class="col-label" for="ai-models">模型列表</label>
              <p class="col-hint">每行一个模型 ID，也可用逗号分隔。新增模型会先继承当前模型的细节能力；上下文、输出上限、视觉、思考档位等可在「打开配置文件」中精确修改。</p>
              <textarea id="ai-models" v-model="modelsText" class="textarea" rows="4" spellcheck="false" autocomplete="off" placeholder="deepseek-flash&#10;deepseek-v4-pro"></textarea>
            </div>

            <div v-if="currentModel" class="ai-model-meta">
              <p v-if="currentModel.description" class="ai-model-desc">{{ currentModel.description }}</p>
              <div class="cap-chips">
                <span v-if="currentModel.context" class="cap-chip">{{ formatContext(currentModel.context) }} 上下文</span>
                <span v-if="currentModel.maxOutput" class="cap-chip">最多 {{ formatContext(currentModel.maxOutput) }} 输出</span>
                <span v-if="currentModel.vision" class="cap-chip">图像理解</span>
                <span v-if="currentModel.aliasOf" class="cap-chip">兼容别名 → {{ currentModel.aliasOf }}</span>
                <span v-if="currentModel.concurrency" class="cap-chip">并发上限 {{ currentModel.concurrency }}</span>
              </div>
            </div>

            <div v-if="currentModel && currentModel.thinking" class="settings-row">
              <label>思考强度</label>
              <select v-model="thinkingLevel" class="select reasoning-select">
                <option value="off">关闭</option>
                <option v-for="eff in reasoningEfforts" :key="eff" :value="eff">{{ reasoningLabel(eff) }}</option>
              </select>
              <span class="row-desc">开启后模型先推理再作答；强度越高推理越充分，但耗时与额度消耗会增加</span>
            </div>

            <div class="settings-row">
              <label>AI 自动判定</label>
              <span class="row-desc">生成后自动判定客观题（选择/判断）正误；主观题仍需你自行审核<em>（消耗一次额外调用）</em></span>
              <Toggle v-model="selfCheck" />
            </div>

            <div class="settings-col">
              <label class="col-label">环境提示词</label>
              <p class="col-hint">这段提示词将作为所有 AI 对话的基础上下文，用于稳定规范大模型行为。<span>{{ systemPrompt.length }} 字</span></p>
              <textarea v-model="systemPrompt" class="textarea" rows="4" maxlength="20000" placeholder="例如：你是一名专业的教育学教授助手，擅长根据教材内容生成高质量题目。"></textarea>
            </div>

            <div class="settings-col ai-file-entry">
              <label class="col-label">高级配置文件</label>
              <p class="col-hint">直接修改 API 地址、协议、模型列表、模型能力、思考强度与 AI 自动判定。环境提示词单独保存在高级设置中，不写入配置文件，也不会被配置文件读取/应用覆盖。配置文件仅包含当前提供商，不含 API Key。</p>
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

      <div class="settings-section">
        <h4>使用说明</h4>
        <div class="ai-help">
          <p>1. 学校用户默认选择 ChatECNU（华师大）；一般推荐 ecnu-max（能力更强），ecnu-plus 更快、更省额度</p>
          <p>2. 打开学校开放平台，登录后生成或复制自己的 API Key，粘贴到上方「API 密钥」</p>
          <p>3. 粘贴密钥后点击「测试连接」；连接成功会自动保存当前配置（也可先点「保存配置」）</p>
          <p>4. 回到章节页面，上传复习资料并点击「开始出题」</p>
          <p class="ai-help-note">Qbao 是个人项目，未接入学校 OA，不会索取或保存你的学校账号密码。</p>
          <p class="ai-help-note">密钥仅保存在本机{{ IS_DESKTOP ? '（系统加密存储）' : '（浏览器混淆存储）' }}，不写入数据库、不随数据同步；测试或生成时会随请求头临时发送到 Qbao 后端，再转发给所选服务商。</p>
          <p class="ai-help-note"><a :href="CHAT_ECNU.authDocsUrl" target="_blank" rel="noopener noreferrer">查看学校 API Key 说明</a> · <a :href="CHAT_ECNU.docsUrl" target="_blank" rel="noopener noreferrer">查看 ChatECNU 模型说明</a></p>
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
import { computed, onMounted, ref } from 'vue'
import { useAiStore } from '../../../stores/ai'
import { useDataStore } from '../../../stores/data'
import { useUiStore } from '../../../stores/ui'
import { IS_DESKTOP } from '../../../core/env'
import { getAiApiKey } from '../../../services/aiKeys'
import { CHAT_ECNU } from '../../../services/chatecnu'
import {
  AI_PROTOCOL_OPTIONS, buildAiConfigFile, modelIdsText, modelsFromIdText,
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
const systemPrompt = ref('')
const statusMsg = ref('')
const statusType = ref('')
const testing = ref(false)
const thinkingLevel = ref('off')
const baseUrlDraft = ref('')
const protocolDraft = ref('openai-compatible')
const modelsText = ref('')
const configOpen = ref(false)
const configText = ref('')
const configError = ref('')
const configBusy = ref(false)
const protocolOptions = AI_PROTOCOL_OPTIONS

const currentProvider = computed(() => ai.getProvider(providerId.value))
const isProviderCustomized = computed(() => !!ai.getProviderOverride(providerId.value))
// 旧别名仍保留在目录中兼容旧配置，但不再作为新用户的可选项；只有当前已选中时才显示。
const currentModels = computed(() => {
  const models = (currentProvider.value && currentProvider.value.models) || []
  return models.filter((m) => !m.legacy || m.id === modelId.value)
})
const currentModel = computed(() => currentModels.value.find((m) => m.id === modelId.value) || null)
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

function resetProviderDraft() {
  const p = currentProvider.value
  baseUrlDraft.value = (p && p.baseUrl) || ''
  protocolDraft.value = (p && p.apiStyle) || 'openai-compatible'
  modelsText.value = modelIdsText((p && p.models) || [])
}

// 打开设置/切换 tab 时由父组件调用（先保证 provider 目录就绪再回填表单）
function loadForm() {
  return ai.ensureProviders().then(() => {
    const ac = data.state.aiConfig || {}
    providerId.value = ac.provider || 'ecnu'
    const remembered = (data.state.aiConfig.modelByProvider || {})[providerId.value]
    modelId.value = remembered || ac.model || ai.defaultModelFor(providerId.value)
    const allModels = (currentProvider.value && currentProvider.value.models) || []
    if (allModels.length > 0 && !allModels.some((m) => m.id === modelId.value)) {
      modelId.value = ai.defaultModelFor(providerId.value)
    }
    resetProviderDraft()
    apiKeyInput.value = ''
    keyVisible.value = false
    selfCheck.value = ac.selfCheck === true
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
  modelId.value = ai.defaultModelFor(providerId.value)
  apiKeyInput.value = ''
  thinkingLevel.value = 'off'
  resetProviderDraft()
  statusMsg.value = ''
  ensureReasoningDefaults(true)
}

function onModelChange() {
  ensureReasoningDefaults()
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
  const models = modelsFromIdText(modelsText.value, provider.models || [], currentModel.value)
  if (models.length === 0) throw new Error('模型列表不能为空，请至少填写一个模型 ID')
  let model = modelId.value
  if (!models.some((m) => m.id === model)) {
    const fallback = models.find((m) => !m.legacy) || models[0]
    model = fallback.id
    modelId.value = model
    thinkingLevel.value = defaultThinkingLevel(fallback)
    ensureReasoningDefaults()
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

function formatContext(n) {
  if (!n) return ''
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(0) + 'M'
  if (n >= 1024) return Math.round(n / 1024) + 'K'
  return String(n)
}

defineExpose({ loadForm })
</script>

<style scoped>
.settings-row { display: flex; align-items: center; gap: var(--space-md); padding: var(--space-md) 0; border-bottom: 1px solid var(--border-light); }
.settings-row label:not(.toggle-switch) { min-width: 110px; font-size: var(--fs-base); color: var(--text-primary); flex-shrink: 0; }
.settings-row .toggle-switch { min-width: var(--track-width); max-width: var(--track-width); }
.row-desc { flex: 1; font-size: var(--fs-sm); color: var(--text-secondary); }
.row-desc em { color: var(--text-muted); font-style: normal; font-size: var(--fs-xs); }
.ai-desc { color: var(--text-secondary); font-size: var(--fs-sm); margin-bottom: var(--space-sm); }
.ecnu-onboard { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--space-md); margin: var(--space-md) 0; padding: var(--space-md); border: 1px solid rgba(65, 118, 230, 0.18); border-radius: var(--radius-md); background: rgba(65, 118, 230, 0.06); }
.ecnu-onboard-copy { min-width: 0; }
.ecnu-onboard-copy strong { display: block; margin-bottom: 4px; color: var(--text-primary); font-size: var(--fs-sm); }
.ecnu-onboard-copy p { margin: 0 0 4px; color: var(--text-secondary); font-size: var(--fs-xs); line-height: 1.65; }
.ecnu-onboard > .btn { flex-shrink: 0; text-decoration: none; }
@media (max-width: 640px) {
  .ecnu-onboard { flex-direction: column; }
}
.ai-provider-meta { margin: var(--space-sm) 0; }
.ai-model-meta { margin: 0 0 var(--space-sm); padding: var(--space-sm) var(--space-md); border: 1px solid var(--border-light); border-radius: var(--radius-md); background: var(--surface-hover); }
.ai-model-desc { margin: 0 0 6px; font-size: var(--fs-xs); color: var(--text-secondary); }
.reasoning-select { flex: 0 0 180px; max-width: 180px; }
.ai-meta-row { display: flex; align-items: center; gap: var(--space-sm); margin-bottom: var(--space-sm); }
.ai-meta-label { font-size: var(--fs-xs); color: var(--text-muted); min-width: 56px; }
.ai-meta-url { font-size: var(--fs-xs); color: var(--text-secondary); background: var(--surface-hover); padding: 2px 8px; border-radius: var(--radius-sm); word-break: break-all; }
.cap-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.cap-chip-custom { border-color: rgba(65, 118, 230, 0.35); color: var(--color-primary); }
.ai-provider-desc { margin: 0 0 8px; font-size: var(--fs-xs); color: var(--text-secondary); line-height: 1.65; }
.ai-file-entry { border-bottom: 0; }
.ai-file-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
.key-row { display: flex; gap: 6px; flex: 1; }
.key-input { flex: 1; }
.settings-col { padding: var(--space-md) 0; border-bottom: 1px solid var(--border-light); }
.col-label { font-size: var(--fs-base); display: block; margin-bottom: 4px; }
.col-hint { color: var(--text-muted); font-size: var(--fs-xs); margin-bottom: 8px; }
.ai-advanced { border-top: 1px solid var(--border-light); }
.ai-advanced > summary { cursor: pointer; list-style: none; padding: 12px 0 4px; color: var(--color-primary); font-size: var(--fs-sm); font-weight: 600; display: flex; align-items: center; gap: 6px; }
.ai-advanced > summary::-webkit-details-marker { display: none; }
.ai-advanced > summary::before { content: '▸'; font-size: 11px; transition: transform var(--transition-fast); }
.ai-advanced[open] > summary::before { transform: rotate(90deg); }
.ai-advanced-body { padding-top: 4px; }
.ai-actions { display: flex; gap: var(--space-sm); margin-top: var(--space-lg); }
.ai-status { margin-top: var(--space-sm); font-size: var(--fs-sm); color: var(--text-muted); }
.ai-status-ok { color: var(--color-success); }
.ai-status-err { color: var(--color-danger); }
.ai-status-info { color: var(--color-primary); }
.ai-help { font-size: var(--fs-sm); color: var(--text-secondary); line-height: 1.9; }
.ai-help-note { margin-top: 8px; color: var(--text-muted); font-size: var(--fs-xs); }
</style>
