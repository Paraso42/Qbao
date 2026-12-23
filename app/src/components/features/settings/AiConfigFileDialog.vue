<template>
  <Modal :open="open" wide @close="close">
    <div class="ai-cfg-dialog">
      <h3 class="ai-cfg-title">AI 配置文件</h3>
      <p class="ai-cfg-desc">这里包含当前提供商的 API 地址、协议、模型列表及模型能力，以及思考强度和 AI 自动判定。环境提示词在高级设置中单独保存，不包含在配置文件里。修改后点击「应用并保存」。</p>
      <div class="ai-cfg-warning">
        <strong>API Key 不会写入配置文件，环境提示词也不会被配置文件覆盖。</strong>自定义 API 地址会收到你的 API Key，请只填写可信的服务地址。
      </div>

      <textarea
        v-model="text"
        class="textarea ai-cfg-textarea"
        rows="22"
        spellcheck="false"
        autocomplete="off"
        aria-label="AI 配置 JSON"
        @input="onInput"
      ></textarea>

      <p v-if="shownError" class="ai-cfg-error">{{ shownError }}</p>
      <p v-else-if="notice" class="ai-cfg-notice">{{ notice }}</p>

      <div class="ai-cfg-actions">
        <button type="button" class="btn btn-secondary btn-small" @click="pickFile">从文件读取</button>
        <button type="button" class="btn btn-secondary btn-small" @click="download">导出 JSON</button>
        <button type="button" class="btn btn-secondary btn-small" @click="copy">复制</button>
        <button type="button" class="btn btn-secondary btn-small" @click="format">格式化</button>
        <span class="ai-cfg-spacer"></span>
        <button type="button" class="btn btn-secondary btn-small" @click="close">取消</button>
        <button type="button" class="btn btn-primary btn-small" :disabled="busy" @click="apply">
          {{ busy ? '应用中…' : '应用并保存' }}
        </button>
      </div>
      <input ref="fileInput" type="file" accept=".json,application/json" class="ai-cfg-file" @change="readFile">
    </div>
  </Modal>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import Modal from '../../ui/Modal.vue'

const props = defineProps({
  open: { type: Boolean, default: false },
  initialText: { type: String, default: '' },
  error: { type: String, default: '' },
  busy: { type: Boolean, default: false },
  fileName: { type: String, default: 'qbao-ai-config.json' },
})
const emit = defineEmits(['close', 'apply', 'dirty'])

const text = ref('')
const localError = ref('')
const notice = ref('')
const fileInput = ref(null)
const shownError = computed(() => localError.value || props.error)

watch(() => props.open, (open) => {
  if (!open) return
  text.value = props.initialText || ''
  localError.value = ''
  notice.value = ''
})

function onInput() {
  localError.value = ''
  notice.value = ''
  emit('dirty')
}

function close() {
  emit('close')
}

function apply() {
  emit('apply', text.value)
}

function pickFile() {
  if (fileInput.value) {
    fileInput.value.value = ''
    fileInput.value.click()
  }
}

function readFile(event) {
  const file = event.target.files && event.target.files[0]
  if (!file) return
  if (file.size > 2 * 1024 * 1024) {
    localError.value = '配置文件不能超过 2 MB'
    return
  }
  const reader = new FileReader()
  reader.onload = () => {
    text.value = String(reader.result || '')
    localError.value = ''
    notice.value = '已读取文件：' + file.name
    emit('dirty')
  }
  reader.onerror = () => { localError.value = '读取文件失败，请重试' }
  reader.readAsText(file, 'utf-8')
}

function download() {
  try {
    const blob = new Blob([text.value], { type: 'application/json;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = props.fileName
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    notice.value = '已导出配置文件'
  } catch (e) {
    localError.value = '导出失败：' + (e && e.message ? e.message : e)
  }
}

async function copy() {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text.value)
      localError.value = ''
      notice.value = '已复制到剪贴板'
      return
    }
  } catch (e) {}
  // 部分 WebView / 内嵌浏览器拒绝 Clipboard API，但允许传统复制命令。
  try {
    const helper = document.createElement('textarea')
    helper.value = text.value
    helper.setAttribute('readonly', '')
    helper.style.position = 'fixed'
    helper.style.opacity = '0'
    helper.style.pointerEvents = 'none'
    document.body.appendChild(helper)
    helper.focus()
    helper.select()
    const ok = document.execCommand('copy')
    helper.remove()
    if (!ok) throw new Error('浏览器不允许写入剪贴板')
    localError.value = ''
    notice.value = '已复制到剪贴板'
  } catch (e) {
    localError.value = '复制失败，请手动选择文本复制'
  }
}

function format() {
  try {
    text.value = JSON.stringify(JSON.parse(text.value), null, 2) + '\n'
    localError.value = ''
    notice.value = '已格式化 JSON'
    emit('dirty')
  } catch (e) {
    localError.value = 'JSON 格式错误：' + e.message
  }
}
</script>

<style scoped>
.ai-cfg-dialog { display: flex; flex-direction: column; gap: 10px; }
.ai-cfg-title { margin: 0 32px 0 0; font-size: var(--fs-lg); }
.ai-cfg-desc { margin: 0; color: var(--text-secondary); font-size: var(--fs-sm); line-height: 1.7; }
.ai-cfg-warning { padding: 10px 12px; border-radius: var(--radius-md); border: 1px solid rgba(234, 150, 20, 0.28); background: rgba(234, 150, 20, 0.08); color: var(--text-secondary); font-size: var(--fs-xs); line-height: 1.6; }
.ai-cfg-textarea { width: 100%; min-height: 46vh; flex: 1; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; line-height: 1.6; tab-size: 2; white-space: pre; }
.ai-cfg-error { margin: 0; color: var(--color-danger); font-size: var(--fs-sm); }
.ai-cfg-notice { margin: 0; color: var(--color-success); font-size: var(--fs-sm); }
.ai-cfg-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 4px; }
.ai-cfg-spacer { flex: 1; }
.ai-cfg-file { display: none; }
@media (max-width: 640px) {
  .ai-cfg-actions .btn { flex: 1 1 auto; }
  .ai-cfg-spacer { display: none; }
}
</style>
