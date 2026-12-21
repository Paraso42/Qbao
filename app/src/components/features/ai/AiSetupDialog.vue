<template>
  <Modal :open="ui.aiSetup.open" wide @close="close">
    <div class="setup">
      <header class="setup-hero">
        <span class="setup-badge"><Icon name="sparkle" :size="15" /> ChatECNU</span>
        <h3>用学校模型开启 AI 出题</h3>
        <p>Qbao 是个人项目，没有接入学校 OA，不能像 EduWork 一样一键配置。这里只需要你从学校开放平台复制一次 API Key，之后就能上传资料、自动出题。</p>
      </header>

      <div v-if="ui.aiSetup.message" class="setup-alert" role="alert">
        <Icon name="warning" :size="16" />
        <span>{{ ui.aiSetup.message }}</span>
      </div>

      <ol class="setup-steps">
        <li>
          <span class="step-num">1</span>
          <div class="step-body">
            <strong>打开学校开放平台，登录并获取 API Key</strong>
            <p>有的页面把 API Key 叫作「令牌」。如果页面要求登录，请在你自己的浏览器里完成学校统一身份认证——Qbao 不会索取或保存你的学校账号密码。</p>
            <a class="btn btn-secondary btn-small" :href="CHAT_ECNU.keyUrl" target="_blank" rel="noopener noreferrer">打开 API Key 页面</a>
            <a class="setup-text-link" :href="CHAT_ECNU.chatUrl" target="_blank" rel="noopener noreferrer">也可以在 ChatECNU 网页右上角头像 →「我的令牌」</a>
          </div>
        </li>
        <li>
          <span class="step-num">2</span>
          <div class="step-body">
            <strong>复制你的 API Key</strong>
            <p>只需复制密钥本身；不要复制页面说明文字或学校账号密码。如果页面提供「复制」按钮，优先使用它。</p>
          </div>
        </li>
        <li>
          <span class="step-num">3</span>
          <div class="step-body">
            <strong>回到这里粘贴，保存并测试</strong>
            <p>Qbao 会先向学校接口校验密钥，确认有效后才保存到本机。</p>
          </div>
        </li>
      </ol>

      <form class="setup-form" @submit.prevent="saveAndTest">
        <label class="setup-label" for="qbao-chatecnu-key">API Key</label>
        <div class="setup-key-row">
          <input
            id="qbao-chatecnu-key"
            v-model="apiKeyInput"
            class="input setup-key-input"
            :type="showKey ? 'text' : 'password'"
            placeholder="粘贴从学校开放平台复制的 API Key"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
          >
          <button type="button" class="btn btn-ghost btn-small" :title="showKey ? '隐藏' : '显示'" @click="showKey = !showKey">
            <Icon name="eye" :size="15" />
          </button>
        </div>
        <p v-if="hasSavedKey" class="setup-hint">当前设备已保存一个 ChatECNU API Key。留空不会删除；粘贴新的 Key 可以替换它。</p>

        <div class="setup-label setup-model-label">选择模型</div>
        <div class="setup-models" role="group" aria-label="ChatECNU 模型">
          <button
            v-for="m in CHAT_ECNU_MODELS"
            :key="m.id"
            type="button"
            class="setup-model"
            :class="{ 'setup-model-active': selectedModel === m.id }"
            :aria-pressed="selectedModel === m.id"
            @click="selectedModel = m.id"
          >
            <span class="setup-model-top">
              <strong>{{ m.name }}</strong>
              <span v-if="m.recommended" class="setup-recommend">推荐</span>
            </span>
            <span class="setup-model-desc">{{ m.description }}</span>
            <span class="setup-model-meta">{{ m.shortName }} · {{ m.concurrency }}</span>
          </button>
        </div>

        <div v-if="statusMsg" class="setup-status" :class="'setup-status-' + statusType" role="status">
          <Icon :name="statusType === 'ok' ? 'check' : statusType === 'err' ? 'warning' : 'info'" :size="15" />
          <span>{{ statusMsg }}</span>
        </div>

        <div class="setup-actions">
          <button type="submit" class="btn btn-primary" :disabled="testing">
            <Icon :name="testing ? 'refresh' : 'check'" :size="15" :class="{ spinning: testing }" />
            {{ testing ? '正在向 ChatECNU 校验…' : '保存并测试' }}
          </button>
          <button type="button" class="btn btn-secondary" @click="close">稍后再说</button>
        </div>
      </form>

      <p class="setup-privacy">
        <Icon name="lock" :size="14" />
        密钥只保存在当前设备，不写入 Qbao 数据库、不随云端同步。生成题目时会随请求头临时转发到 Qbao 后端，再发送给 ChatECNU。
      </p>

      <details class="setup-faq">
        <summary>为什么不能像 EduWork 一样，用学校账号一键配置？</summary>
        <p>EduWork 接入了学校 OA 认证；Qbao 作为个人项目没有接入这套认证，因此改为使用学校开放平台发放的 API Key。你的学校账号和密码只在学校官方页面里使用，Qbao 不会接手登录。</p>
        <p>模型方面：一般推荐 ecnu-max（DeepSeek Flash 系列旗舰，能力更强，适合复杂资料与高质量出题，额度消耗也更高）；想更省额度或更快响应时可选 ecnu-plus（千问 Qwen 系列）。具体以学校页面说明为准。</p>
      </details>

      <div class="setup-footer">
        <button type="button" class="btn btn-ghost btn-small" @click="openOtherProviders">使用其他 AI 服务商</button>
        <span class="setup-footer-links">
          <a :href="CHAT_ECNU.authDocsUrl" target="_blank" rel="noopener noreferrer">学校 API Key 说明</a>
          <a :href="CHAT_ECNU.docsUrl" target="_blank" rel="noopener noreferrer">ChatECNU 模型说明</a>
        </span>
      </div>
    </div>
  </Modal>
</template>

<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useAiStore } from '../../../stores/ai'
import { useUiStore } from '../../../stores/ui'
import { normalizeAiApiKeyInput } from '../../../services/aiKeys'
import { CHAT_ECNU, CHAT_ECNU_MODELS } from '../../../services/chatecnu'
import Modal from '../../ui/Modal.vue'
import Icon from '../../ui/Icon.vue'

const ai = useAiStore()
const ui = useUiStore()

const apiKeyInput = ref('')
const selectedModel = ref(CHAT_ECNU.defaultModel)
const showKey = ref(false)
const testing = ref(false)
const statusMsg = ref('')
const statusType = ref('')
let closeTimer = null

const hasSavedKey = computed(() => ai.hasKeyForProvider('ecnu'))

watch(() => ui.aiSetup.open, (open) => {
  if (!open) return
  clearTimeout(closeTimer)
  const current = ai.aiConfig && ai.aiConfig.model
  // 没有 Key 的新手直接默认 ecnu-max；已保存 Key 但校验失败时保留用户原来的模型选择。
  const keepCurrent = hasSavedKey.value && CHAT_ECNU_MODELS.some((m) => m.id === current)
  selectedModel.value = keepCurrent ? current : CHAT_ECNU.defaultModel
  apiKeyInput.value = ''
  showKey.value = false
  testing.value = false
  statusType.value = ''
  statusMsg.value = ''
})

function close() {
  clearTimeout(closeTimer)
  ui.closeAiSetup()
}

function openOtherProviders() {
  close()
  ui.openSettings('aiconfig')
}

async function saveAndTest() {
  const key = normalizeAiApiKeyInput(apiKeyInput.value)
  if (!key) {
    statusType.value = 'err'
    statusMsg.value = '请先粘贴学校开放平台提供的 API Key。'
    return
  }
  if (key.length < 10) {
    statusType.value = 'err'
    statusMsg.value = '这个 API Key 太短，可能没有复制完整。请回到学校开放平台重新复制完整的 Key。'
    return
  }
  if (/\s/.test(key)) {
    statusType.value = 'err'
    statusMsg.value = 'API Key 中不应有空格或换行。请只复制密钥本身，不要带上页面说明文字。'
    return
  }

  // 用户已开始重新校验；入口处带入的旧报错不再代表当前状态。
  ui.aiSetup.message = ''
  testing.value = true
  statusType.value = 'info'
  statusMsg.value = '正在向 ChatECNU 校验 API Key，不消耗出题额度…'
  try {
    const res = await ai.checkKey({ provider: 'ecnu', model: selectedModel.value, apiKey: key })
    if (res && res.modelAvailable === false) {
      statusType.value = 'err'
      statusMsg.value = 'API Key 有效，但学校当前没有返回所选模型。请改选另一个模型，或稍后再试。'
      return
    }
    ai.saveAiConfig({
      provider: 'ecnu',
      model: selectedModel.value,
      apiKey: key,
      thinking: true,
      reasoningEffort: 'high',
    })
    apiKeyInput.value = ''
    statusType.value = 'ok'
    statusMsg.value = 'API Key 已验证并保存。正在为你关闭引导，接下来上传复习资料并点击「开始出题」即可。'
    ui.toast('ChatECNU 已就绪，可以开始 AI 出题了', 'ok')
    closeTimer = window.setTimeout(close, 1100)
  } catch (e) {
    statusType.value = 'err'
    statusMsg.value = (e && e.message) || 'API Key 校验失败，请稍后再试。'
  } finally {
    testing.value = false
  }
}

onBeforeUnmount(() => clearTimeout(closeTimer))
</script>

<style scoped>
.setup { display: flex; flex-direction: column; gap: var(--space-lg); }
.setup-hero h3 { margin: 8px 0 6px; font-size: 22px; color: var(--text-primary); }
.setup-hero p { margin: 0; color: var(--text-secondary); font-size: var(--fs-sm); line-height: 1.7; }
.setup-badge { display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px; border-radius: 999px; color: var(--color-primary); background: rgba(65, 118, 230, 0.1); font-size: var(--fs-xs); font-weight: 700; letter-spacing: .02em; }
.setup-alert { display: flex; align-items: flex-start; gap: 8px; padding: 10px 12px; border: 1px solid rgba(200, 60, 60, .22); border-radius: var(--radius-md); background: rgba(200, 60, 60, .07); color: var(--color-danger); font-size: var(--fs-sm); line-height: 1.55; }
.setup-alert .icon { margin-top: 2px; flex-shrink: 0; }
.setup-steps { display: flex; flex-direction: column; gap: 14px; margin: 0; padding: 0; list-style: none; }
.setup-steps li { display: flex; gap: 12px; align-items: flex-start; }
.step-num { width: 24px; height: 24px; flex: 0 0 24px; display: inline-flex; align-items: center; justify-content: center; border-radius: 50%; background: var(--color-primary); color: #fff; font-size: 13px; font-weight: 700; }
.step-body { min-width: 0; display: flex; flex-direction: column; gap: 5px; align-items: flex-start; }
.step-body strong { color: var(--text-primary); font-size: var(--fs-sm); }
.step-body p { margin: 0; color: var(--text-secondary); font-size: var(--fs-sm); line-height: 1.65; }
.step-body .btn { margin-top: 4px; text-decoration: none; }
.setup-text-link { color: var(--color-primary); font-size: var(--fs-xs); line-height: 1.55; }
.setup-form { padding: var(--space-lg); border: 1px solid var(--border-light); border-radius: var(--radius-lg); background: var(--surface-hover); }
.setup-label { display: block; margin-bottom: 6px; color: var(--text-primary); font-size: var(--fs-sm); font-weight: 600; }
.setup-key-row { display: flex; gap: 6px; }
.setup-key-input { flex: 1; min-width: 0; }
.setup-hint { margin: 6px 0 0; color: var(--text-muted); font-size: var(--fs-xs); line-height: 1.55; }
.setup-model-label { margin-top: var(--space-md); }
.setup-models { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.setup-model { display: flex; flex-direction: column; align-items: flex-start; gap: 5px; padding: 12px; border: 1px solid var(--border-light); border-radius: var(--radius-md); background: var(--surface-card); color: var(--text-primary); text-align: left; cursor: pointer; transition: border-color .16s ease, box-shadow .16s ease; }
.setup-model:hover { border-color: var(--color-primary); }
.setup-model-active { border-color: var(--color-primary); box-shadow: 0 0 0 2px rgba(65, 118, 230, .12); }
.setup-model-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; font-size: var(--fs-sm); }
.setup-recommend { flex-shrink: 0; padding: 1px 6px; border-radius: 999px; background: var(--color-primary); color: #fff; font-size: 11px; font-weight: 600; }
.setup-model-desc { color: var(--text-secondary); font-size: var(--fs-xs); line-height: 1.55; }
.setup-model-meta { color: var(--text-muted); font-size: var(--fs-xs); }
.setup-status { display: flex; align-items: flex-start; gap: 7px; margin-top: 12px; font-size: var(--fs-sm); line-height: 1.55; }
.setup-status-ok { color: var(--color-success); }
.setup-status-err { color: var(--color-danger); }
.setup-status-info { color: var(--color-primary); }
.setup-actions { display: flex; gap: var(--space-sm); margin-top: var(--space-md); }
.setup-privacy { display: flex; align-items: flex-start; gap: 7px; margin: 0; color: var(--text-muted); font-size: var(--fs-xs); line-height: 1.65; }
.setup-privacy .icon { flex-shrink: 0; margin-top: 2px; }
.setup-faq { padding-top: var(--space-sm); border-top: 1px solid var(--border-light); color: var(--text-secondary); font-size: var(--fs-xs); line-height: 1.65; }
.setup-faq summary { cursor: pointer; color: var(--color-primary); font-weight: 600; }
.setup-faq p { margin: 8px 0 0; }
.setup-footer { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; padding-top: var(--space-sm); border-top: 1px solid var(--border-light); }
.setup-footer-links { display: flex; flex-wrap: wrap; gap: 12px; font-size: var(--fs-xs); }
.setup-footer-links a { color: var(--text-secondary); }
.spinning { animation: setup-spin 1s linear infinite; }
@keyframes setup-spin { to { transform: rotate(360deg); } }
@media (max-width: 560px) {
  .setup-models { grid-template-columns: 1fr; }
  .setup-actions { flex-wrap: wrap; }
  /* 移动端主操作达到 44px 触控标准；密钥显隐按钮与输入框同高，便于点按。 */
  .setup-actions .btn { min-height: 44px; flex: 1 1 140px; }
  .setup-key-row .btn { min-width: 44px; min-height: 44px; }
}
</style>
