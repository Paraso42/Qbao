<!-- 对应 legacy chat.js：chatSendMessage/chatHandleKeydown/chatUploadFileToServer/分享车渲染（输入区） -->
<template>
  <div class="chat-input-area">
    <div class="chat-input-toolbar">
      <button class="chat-tool-btn" title="发送图片" @click="triggerImage">
        <Icon name="image" :size="16" />
      </button>
      <button class="chat-tool-btn" title="发送文件（单个最大 20MB）" @click="triggerFile">
        <Icon name="upload" :size="16" />
      </button>
      <button v-if="store.canShareQuiz" class="chat-tool-btn" title="分享题目" @click="store.openSharePicker()">
        <Icon name="share" :size="16" />
      </button>
      <input ref="imageInput" type="file" accept="image/*" multiple class="chat-hidden-input" @change="onImageSelect" />
      <input ref="fileInput" type="file" class="chat-hidden-input" @change="onFileSelect" />
    </div>

    <!-- 图片/文件预览 -->
    <div v-if="pendingImages.length > 0" class="chat-img-preview">
      <div v-for="img in pendingImages" :key="img.url" class="chat-img-preview-item">
        <img :src="img.url" />
        <button class="chat-img-preview-remove" @click="removeImage(img.url)">✕</button>
      </div>
    </div>
    <div v-if="pendingFile" class="chat-file-preview">
      <div class="chat-file-preview-item">
        <span><Icon name="file" :size="13" /> {{ pendingFile.name }}</span>
        <button class="chat-file-preview-remove" @click="removeFile()">✕</button>
      </div>
    </div>
    <!-- v3.37.5：图片先本地压缩再上传；进度可见，避免大图上传时界面「一动不动」 -->
    <div v-if="uploading" class="chat-uploading">{{ uploadingText }}</div>

    <!-- 分享车 -->
    <div v-if="store.quizCart.length > 0" class="chat-quiz-cart">
      <div class="chat-cart-header">
        <span><Icon name="cart" :size="14" /> 分享车 ({{ store.quizCart.length }}题)</span>
        <button class="chat-cart-clear" @click="store.clearQuizCart()">清空</button>
      </div>
      <div class="chat-cart-items">
        <div v-for="(item, i) in store.quizCart" :key="item.flatIdx" class="chat-cart-item">
          <span class="chat-cart-item-icon"><Icon :name="iconOf(item.question)" :size="13" /></span>
          <span class="chat-cart-item-text">{{ (item.question.question || '').substring(0, 30) }}</span>
          <button class="chat-cart-item-remove" @click="store.removeFromQuizCart(i)">×</button>
        </div>
      </div>
      <button class="chat-cart-share-btn" @click="store.shareQuizCart()"><Icon name="share" :size="13" /> 一键分享</button>
    </div>

    <div class="chat-input-row">
      <textarea
        ref="inputEl"
        v-model="draft"
        class="chat-input"
        placeholder="输入消息...（Enter 发送，Shift+Enter 换行）"
        rows="1"
        @keydown="onKeydown"
        @paste="onPaste"
      ></textarea>
      <button class="chat-send-btn" :disabled="!canSend" @click="doSend">发送</button>
    </div>
  </div>
</template>

<script setup>
import { ref, computed } from 'vue'
import Icon from '../../ui/Icon.vue'
import { useChatStore } from '../../../stores/chat'
import { useUiStore } from '../../../stores/ui'
import { compressImage } from '../../../services/imageCompress'
import { seedMedia } from '../../../services/mediaCache'
import { formatFileSize } from '../../../services/utils'

const store = useChatStore()
const ui = useUiStore()

const draft = ref('')
const pendingImages = ref([])
const pendingFile = ref(null)
const uploading = ref(false)
const uploadingText = ref('上传中...')
const imageInput = ref(null)
const fileInput = ref(null)
const inputEl = ref(null)

const typeIcon = { single: 'radio', judge: 'scale', multi: 'list', term: 'book', short: 'edit' }

// v3.37.7 聊天媒体加固：本地先拦一道，别把注定被拒的字节传上去。
// 口径与服务端 server/src/config/files.js 保持一致（CHAT_MAX_FILE_BYTES /
// CHAT_MAX_IMAGE_BYTES），改一处必须改两处。
const MAX_FILE_BYTES = 20 * 1024 * 1024
const MAX_IMAGE_BYTES = 8 * 1024 * 1024

const canSend = computed(() => {
  return draft.value.trim() !== '' || pendingImages.value.length > 0 || pendingFile.value !== null
})

function iconOf(q) {
  return typeIcon[q.type] || 'file'
}

function triggerImage() { imageInput.value && imageInput.value.click() }
function triggerFile() { fileInput.value && fileInput.value.click() }

async function uploadImage(file) {
  if (!file) return
  uploading.value = true
  uploadingText.value = '处理图片...'
  try {
    // 手机原图动辄数 MB，先本地压缩再上传：上行慢时这是「发送极慢」的主因。
    // thumb:true 会顺带生成列表用的小图（复用同一次解码，不额外解码原图）。
    const shrunk = await compressImage(file, { thumb: true })
    // 压缩后仍然超限（例如超长截图）：没必要走一趟上行再被服务端打回来
    if (shrunk.size > MAX_IMAGE_BYTES) {
      ui.toast('图片超过 ' + Math.round(MAX_IMAGE_BYTES / 1024 / 1024) + 'MB 上限，请裁剪后再发送', 'err')
      return
    }
    uploadingText.value = shrunk.compressed
      ? '上传中 ' + formatFileSize(shrunk.size) + '（原 ' + formatFileSize(shrunk.originalSize) + '，已压缩）'
      : '上传中 ' + formatFileSize(shrunk.size)
    const data = await store.uploadFile(shrunk.file, {
      thumb: shrunk.thumb,
      // 进度 100% 只代表字节交给了浏览器网络层，之后还要等服务端落盘返回，
      // 这一段以前显示「上传中 100%」不动，看着像卡死。
      onProgress: (p) => {
        if (p >= 100) uploadingText.value = '已发送，服务器处理中…'
        else if (p >= 0) uploadingText.value = '上传中 ' + p + '%'
      },
    })
    // 发送者自己的图：本地已有原图和小图，直接灌进本地缓存，
    // 发出去的图立刻可见，不必再从服务器下一遍（这一步最影响「发完等半天」的观感）。
    try {
      await seedMedia(data.url, shrunk.file)
      if (shrunk.thumb) await seedMedia(data.url + '&w=480', shrunk.thumb)
    } catch { /* 缓存失败不影响发送 */ }
    pendingImages.value.push(data)
  } catch (err) {
    ui.toast('上传失败: ' + (err.message || '请重试'), 'err')
  } finally {
    uploading.value = false
    uploadingText.value = '上传中...'
  }
}

async function onImageSelect(e) {
  const files = e.target.files
  if (!files || files.length === 0) return
  for (let i = 0; i < files.length; i++) {
    await uploadImage(files[i])
  }
  e.target.value = ''
}

async function onFileSelect(e) {
  const file = e.target.files[0]
  if (!file) return
  // v3.37.7：超大文件本地直接拒绝 —— 聊天只做「学习资料级别」的传递，
  // 传上去也会被服务端 413 拒绝，白白占用上行带宽。
  if (file.size > MAX_FILE_BYTES) {
    ui.toast('文件超过 ' + Math.round(MAX_FILE_BYTES / 1024 / 1024) + 'MB 上限，请压缩或分卷后再发送', 'err')
    e.target.value = ''
    return
  }
  uploading.value = true
  uploadingText.value = '上传中 ' + formatFileSize(file.size)
  try {
    pendingFile.value = await store.uploadFile(file, {
      onProgress: (p) => {
        if (p >= 0) uploadingText.value = '上传中 ' + p + '%'
      },
    })
  } catch (err) {
    ui.toast('上传失败: ' + (err.message || '请重试'), 'err')
  } finally {
    uploading.value = false
    uploadingText.value = '上传中...'
  }
  e.target.value = ''
}

function onPaste(e) {
  const items = (e.clipboardData || (e.originalEvent && e.originalEvent.clipboardData) || {}).items
  if (!items) return
  for (let i = 0; i < items.length; i++) {
    if (items[i].type.indexOf('image') !== -1) {
      e.preventDefault()
      const blob = items[i].getAsFile()
      uploadImage(blob)
      return
    }
  }
}

function removeImage(url) {
  pendingImages.value = pendingImages.value.filter((img) => img.url !== url)
}

function removeFile() {
  pendingFile.value = null
}

function onKeydown(e) {
  // v3.36：中文输入法组合期（选词）回车不发送
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault()
    doSend()
  }
}

async function doSend() {
  if (!store.openRoomId) return
  if (!canSend.value) return

  const content = draft.value.trim()
  let msgType = 'text'
  let images = []
  let fileInfo = null
  if (pendingFile.value) {
    msgType = 'file'
    fileInfo = pendingFile.value
  } else if (pendingImages.value.length > 0) {
    msgType = 'image'
    images = pendingImages.value.map((img) => img.url)
  }

  draft.value = ''
  pendingImages.value = []
  pendingFile.value = null

  const ok = await store.sendMessage({ roomId: store.openRoomId, content, images, fileInfo, msgType })
  if (ok) focusInput()
}

function focusInput() {
  setTimeout(() => { if (inputEl.value) inputEl.value.focus() }, 150)
}
</script>

<style scoped>
.chat-input-area {
  background: var(--surface-card);
  border-top: 1px solid var(--border-light);
  padding: 8px 12px;
  flex-shrink: 0;
}
.chat-input-toolbar { display: flex; gap: 2px; margin-bottom: 6px; }
.chat-tool-btn {
  width: 30px;
  height: 30px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: none;
  cursor: pointer;
  border-radius: var(--radius-sm);
  color: var(--text-secondary);
  transition: background var(--transition-fast), color var(--transition-fast);
}
.chat-tool-btn:hover { background: var(--surface-hover); color: var(--color-primary); }
.chat-hidden-input { display: none; }

.chat-img-preview,
.chat-file-preview {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  margin-bottom: 6px;
}
.chat-img-preview-item {
  position: relative;
  width: 64px;
  height: 64px;
  flex-shrink: 0;
}
.chat-img-preview-item img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-light);
}
.chat-img-preview-remove {
  position: absolute;
  top: -6px;
  right: -6px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--color-danger);
  color: #fff;
  border: none;
  font-size: 10px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  line-height: 1;
}
.chat-file-preview-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  background: var(--surface-hover);
  border-radius: var(--radius-sm);
  font-size: 11px;
  color: var(--text-secondary);
  max-width: 200px;
}
.chat-file-preview-item span {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.chat-file-preview-remove {
  background: none;
  border: none;
  color: var(--color-danger);
  cursor: pointer;
  font-size: 14px;
  padding: 0 2px;
  line-height: 1;
}
.chat-uploading {
  font-size: 11px;
  color: var(--text-muted);
  margin-bottom: 6px;
}

/* 分享车 */
.chat-quiz-cart {
  background: var(--surface-hover);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  padding: 8px;
  margin-bottom: 6px;
}
.chat-cart-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  color: var(--text-secondary);
  margin-bottom: 4px;
}
.chat-cart-clear {
  background: none;
  border: none;
  color: var(--text-muted);
  cursor: pointer;
  font-size: 10px;
  font-family: inherit;
  padding: 1px 4px;
}
.chat-cart-clear:hover { color: var(--color-danger); }
.chat-cart-items {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-bottom: 6px;
  max-height: 120px;
  overflow-y: auto;
}
.chat-cart-item {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  background: var(--surface-card);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-sm);
  font-size: 11px;
  color: var(--text-primary);
  max-width: 100%;
}
.chat-cart-item-icon { flex-shrink: 0; }
.chat-cart-item-text {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 150px;
}
.chat-cart-item-remove {
  background: none;
  border: none;
  color: var(--text-muted);
  cursor: pointer;
  font-size: 12px;
  padding: 0 2px;
  line-height: 1;
  flex-shrink: 0;
}
.chat-cart-item-remove:hover { color: var(--color-danger); }
.chat-cart-share-btn {
  width: 100%;
  padding: 5px 0;
  border: none;
  border-radius: var(--radius-sm);
  background: var(--color-primary);
  color: #fff;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  font-family: inherit;
}
.chat-cart-share-btn:hover { background: var(--color-primary-hover); }

/* 输入胶囊 + 聚焦环 */
.chat-input-row {
  display: flex;
  gap: 8px;
  align-items: flex-end;
}
.chat-input {
  flex: 1;
  padding: 8px 14px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-full);
  font-size: var(--fs-sm);
  font-family: inherit;
  resize: none;
  outline: none;
  color: var(--text-primary);
  background: var(--surface-bg);
  height: 38px;
  min-height: 38px;
  max-height: 96px;
  line-height: 1.5;
  overflow-y: auto;
  transition: border-color var(--transition-fast), box-shadow var(--transition-fast);
  box-sizing: border-box;
}
.chat-input:focus {
  border-color: var(--color-primary);
  box-shadow: var(--shadow-glow);
}
.chat-input::placeholder { color: var(--text-muted); }
.chat-send-btn {
  padding: 8px 20px;
  border: none;
  border-radius: var(--radius-full);
  background: var(--color-primary);
  color: #fff;
  font-size: var(--fs-sm);
  font-weight: 500;
  cursor: pointer;
  font-family: inherit;
  transition: background var(--transition-fast), opacity var(--transition-fast);
  white-space: nowrap;
  flex-shrink: 0;
  height: 38px;
}
.chat-send-btn:hover:not(:disabled) { background: var(--color-primary-hover); }
.chat-send-btn:disabled { opacity: 0.5; cursor: not-allowed; }

/* v3.36 手机竖屏：16px 输入防 iOS 聚焦缩放；44px 触控目标 */
@media (max-width: 768px) {
  .chat-input { font-size: 16px; height: auto; min-height: 44px; padding: 10px 14px; }
  .chat-send-btn { height: 44px; padding: 0 22px; }
  .chat-tool-btn { width: 40px; height: 40px; }
  .chat-img-preview-remove, .chat-file-preview-remove { width: 26px; height: 26px; font-size: 12px; }
}
</style>