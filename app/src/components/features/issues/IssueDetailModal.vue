<!--
  IssueDetailModal.vue — 工单详情弹窗（对应 legacy feedback.js：
  fbOpenIssueModal / fbRenderIssueDetail / fbRenderMessagesHTML / fbRenderActionBar /
  fbSendMessage / fbHandlePaste / fbUploadImage / fbPreviewImage / fbScrollChatToBottom / 状态流转）
-->
<template>
  <Modal :open="!!store.openIssueId" :wide="true" :closable="true" @close="store.closeDetail()">
    <div class="issue-modal">
      <h3 class="im-title">{{ issue ? issue.title : 'Issue 详情' }}</h3>

      <div v-if="store.detailLoading" class="im-status">加载中...</div>
      <div v-else-if="store.detailError" class="im-status im-error">{{ store.detailError }}</div>

      <template v-else-if="issue">
        <!-- 状态条 -->
        <div class="issue-header-bar">
          <span class="pill" :class="statusPillClass(issue.status)">{{ statusLabel(issue.status) }}</span>
          <span class="pill pill-muted">{{ categoryLabel(issue.category) }}</span>
          <span class="pill" :class="issue.severity === 'blocking' ? 'pill-fail' : 'pill-muted'">{{ severityLabel(issue.severity) }}</span>
          <span class="issue-header-meta">{{ issue.user_display_name || '用户' }} · {{ formatIssueTime(issue.created_at) }}</span>
        </div>
        <div v-if="hasContext" class="issue-context">
          <span>版本 {{ issue.context.version || '未知' }}</span>
          <span>{{ platformLabel(issue.context.platform) }}</span>
          <span v-if="issue.context.page">页面：{{ issue.context.page }}</span>
        </div>

        <div class="issue-status-banner" :class="'status-' + issue.status">
          <span class="issue-status-dot"></span>
          <div>
            <b>{{ statusLabel(issue.status) }}</b>
            <span>{{ statusHint(issue.status, isAdminAction) }}</span>
          </div>
        </div>

        <!-- 消息流 -->
        <div class="issue-chat-area" ref="chatRef">
          <template v-for="msg in issue.messages" :key="msg.id">
            <div v-if="msg.is_system" class="issue-message issue-message-system">
              <div class="issue-system-card" :class="'sys-' + systemTone(msg.content)">
                <div class="issue-system-label">处理进度</div>
                <div class="issue-system-text">{{ msg.content }}</div>
                <div class="issue-message-time">{{ formatIssueTime(msg.created_at) }}</div>
              </div>
            </div>
            <div
              v-else
              class="issue-message"
              :class="[
                isMine(msg) ? 'issue-message-mine' : 'issue-message-other',
                isUserMessage(msg) ? 'issue-message-user' : 'issue-message-staff'
              ]"
            >
              <div :class="isMine(msg) ? 'issue-msg-mine-wrap' : 'issue-msg-other-wrap'">
                <div class="issue-message-sender">
                  <span class="issue-role-badge" :class="isUserMessage(msg) ? 'role-user' : 'role-staff'">{{ isUserMessage(msg) ? '用户' : '管理员' }}</span>
                  <span v-if="senderName(msg)">{{ senderName(msg) }}</span>
                </div>
                <div v-if="imgList(msg).length" class="issue-images" :class="{ 'issue-images-mine': isMine(msg) }">
                  <template v-for="(url, i) in imgList(msg)" :key="i">
                    <div v-if="!url" class="issue-img-deleted">图片已删除</div>
                    <img v-else :src="resolveMediaSrc(url)" class="issue-img-msg" loading="lazy" @click="previewImage(url)" />
                  </template>
                </div>
                <div v-if="msg.content && msg.content.trim()" class="issue-message-bubble">{{ msg.content }}</div>
                <div class="issue-message-time">{{ formatIssueTime(msg.created_at) }}</div>
              </div>
            </div>
          </template>
        </div>

        <!-- 操作栏 -->
        <div class="issue-action-bar">
          <template v-if="!showNotFixed">
            <button v-if="isAdminAction && issue.status === 'unread'" class="btn btn-primary btn-small" @click="markRead">标记为已读</button>
            <button v-else-if="isAdminAction && issue.status === 'read'" class="btn btn-success btn-small" @click="markResolved">标记为处理完毕</button>
            <template v-if="isOwner && issue.status === 'resolved'">
              <button class="btn btn-success btn-small" @click="markFixed">已修复</button>
              <button class="btn btn-danger btn-small" @click="showNotFixed = true">未修复</button>
            </template>
            <span v-if="!hasAction" class="issue-status-hint">{{ statusHint(issue.status, isAdminAction) }}</span>
          </template>
          <div v-else class="issue-notfixed-reason">
            <input v-model="notFixedReason" class="input" type="text" placeholder="请说明未修复的具体情况..." @keydown.enter="submitNotFixed" />
            <button class="btn btn-danger btn-small" @click="submitNotFixed">提交</button>
            <button class="btn btn-secondary btn-small" @click="showNotFixed = false">取消</button>
          </div>
        </div>

        <!-- 输入区（closed 后不可发消息） -->
        <div v-if="issue.status !== 'closed'" class="issue-chat-input-area">
          <div class="ici-main">
            <div v-if="pendingThumbs.length" class="issue-img-preview">
              <div v-for="t in pendingThumbs" :key="t.key" class="issue-img-thumb">
                <div v-if="t.uploading" class="thumb-uploading">上传中...</div>
                <div v-else class="thumb-wrap">
                  <img :src="resolveMediaSrc(t.url)" alt="" @click="previewImage(t.url)" />
                  <span class="thumb-remove" @click.stop="removePending(t)">✕</span>
                </div>
              </div>
            </div>
            <div class="ici-row">
              <input ref="inputRef" v-model="draft" class="issue-chat-input" type="text" placeholder="输入消息...（可直接粘贴图片）"
                     @keydown.enter.prevent="send" @paste="onPaste"
                     @focus="store.detailInputFocused = true" @blur="store.detailInputFocused = false" />
              <button class="issue-chat-send" aria-label="发送" @click="send"><Icon name="send" :size="16" /></button>
            </div>
          </div>
        </div>
      </template>
    </div>
  </Modal>

  <!-- 图片大图预览 -->
  <Teleport to="body">
    <div v-if="previewUrl" class="image-overlay" @click="previewUrl = ''">
      <img :src="previewUrl" class="image-overlay-img" alt="" />
    </div>
  </Teleport>
</template>

<script setup>
import { ref, computed, watch, nextTick } from 'vue'
import Modal from '../../ui/Modal.vue'
import Icon from '../../ui/Icon.vue'
import { useIssuesStore } from '../../../stores/issues'
import { useUserStore } from '../../../stores/user'
import { useUiStore } from '../../../stores/ui'
import {
  statusLabel, statusHint, statusPillClass, formatIssueTime,
  categoryLabel, severityLabel, platformLabel
} from './helpers'
// P0-1：工单图片下载端点已加鉴权，<img> 无法带 Authorization 头 →
// 服务端在出站时签了短时效 ticket，这里把 ticket 透传到 src。
import { resolveMediaSrc } from '../../../services/utils'

const store = useIssuesStore()
const user = useUserStore()
const ui = useUiStore()

const chatRef = ref(null)
const inputRef = ref(null)
const draft = ref('')
const showNotFixed = ref(false)
const notFixedReason = ref('')
const pendingThumbs = ref([])
const previewUrl = ref('')

const issue = computed(() => store.openIssue)

// 管理员可处理所有工单；同时，提交者（包括管理员本人）保留确认修复的按钮。
const isAdminAction = computed(() => !!store.isAdmin)
const isOwner = computed(() => !!(issue.value &&
  Number(issue.value.user_id) === Number(user.userId)))

const hasContext = computed(() => {
  const c = issue.value && issue.value.context
  return !!(c && (c.version || c.platform || c.page))
})

const hasAction = computed(() => {
  if (!issue.value) return false
  return !!((isAdminAction.value && (issue.value.status === 'unread' || issue.value.status === 'read')) ||
    (isOwner.value && issue.value.status === 'resolved'))
})

function isMine(msg) { return msg.user_id === user.userId }
function isUserMessage(msg) { return msg.user_id === (issue.value && issue.value.user_id) }
function senderName(msg) {
  return msg.sender_name || (isUserMessage(msg) ? '用户' : '管理员')
}
function systemTone(content) {
  const text = String(content || '')
  if (text.includes('未修复')) return 'danger'
  if (text.includes('处理完毕') || text.includes('已修复')) return 'ok'
  if (text.includes('已读')) return 'info'
  return 'neutral'
}
function imgList(msg) { return Array.isArray(msg.images) ? msg.images : [] }

// 打开/切换工单时重置本地状态
watch(() => store.openIssueId, (id) => {
  if (id != null) {
    draft.value = ''
    showNotFixed.value = false
    notFixedReason.value = ''
    pendingThumbs.value = []
    previewUrl.value = ''
  }
})

// 消息变化后滚动到底部
watch(() => store.openIssue && store.openIssue.messages, () => {
  nextTick(scrollToBottom)
}, { deep: true })

function scrollToBottom() {
  if (chatRef.value) chatRef.value.scrollTop = chatRef.value.scrollHeight
}

async function markRead() { await doStatus('read') }
async function markResolved() { await doStatus('resolved') }
async function markFixed() {
  try { await store.markFixed(issue.value.id) } catch (e) { ui.toast(e.message, 'err') }
}
async function doStatus(status) {
  try { await store.changeStatus(issue.value.id, status) } catch (e) { ui.toast(e.message, 'err') }
}

async function submitNotFixed() {
  const reason = notFixedReason.value.trim()
  if (!reason) { ui.toast('请说明未修复的具体情况', 'err'); return }
  try {
    await store.markNotFixed(issue.value.id, reason)
    showNotFixed.value = false
    notFixedReason.value = ''
  } catch (e) { ui.toast(e.message, 'err') }
}

function onPaste(e) {
  const cd = e.clipboardData || (e.originalEvent && e.originalEvent.clipboardData)
  const items = cd && cd.items
  if (!items) return
  for (let i = 0; i < items.length; i++) {
    if (items[i].type.indexOf('image') !== -1) {
      e.preventDefault()
      const blob = items[i].getAsFile()
      addImage(blob, 'paste_' + Date.now() + '.png')
      return
    }
  }
}

async function addImage(file, filename) {
  const entry = { key: 'img_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6), uploading: true, url: '' }
  pendingThumbs.value.push(entry)
  try {
    const data = await store.uploadImage(file, filename)
    entry.uploading = false
    entry.url = data.url
  } catch (e) {
    pendingThumbs.value = pendingThumbs.value.filter(t => t !== entry)
    ui.toast(e.message, 'err')
  }
}

function removePending(t) {
  store.removePendingImage(t.url)
  pendingThumbs.value = pendingThumbs.value.filter(x => x !== t)
}

async function send() {
  const content = draft.value.trim()
  if (!content && store.pendingImages.length === 0) return
  draft.value = ''
  pendingThumbs.value = []
  try {
    await store.sendMessage(content)
    scrollToBottom()
    nextTick(() => { if (inputRef.value) inputRef.value.focus() })
  } catch (e) {
    ui.toast(e.message, 'err')
  }
}

function previewImage(url) { previewUrl.value = resolveMediaSrc(url) }
</script>

<style scoped>
.issue-modal {
  display: flex;
  flex-direction: column;
  height: 78vh;
  max-height: calc(86vh - 48px);
}
.im-title { flex-shrink: 0; margin: 0 0 var(--space-md); padding-right: 28px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.im-status { flex: 1; display: flex; align-items: center; justify-content: center; color: var(--text-muted); }
.im-status.im-error { color: var(--color-danger); }

.issue-header-bar {
  flex-shrink: 0;
  padding: 10px 0;
  border-bottom: 1px solid var(--border-light);
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-start;
  align-items: center;
  gap: 6px;
  font-size: var(--fs-sm);
}
.issue-header-meta { margin-left: auto; font-size: 11px; color: var(--text-muted); }
.issue-context {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--border-light);
  font-size: 11px;
  color: var(--text-muted);
}
.issue-status-banner {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  margin-top: 10px;
  padding: 9px 12px;
  border-radius: var(--radius-md);
  border: 1px solid transparent;
  background: var(--surface-hover);
  font-size: var(--fs-xs);
  color: var(--text-secondary);
  flex-shrink: 0;
}
.issue-status-banner b { display: block; margin-bottom: 2px; font-size: var(--fs-sm); color: var(--text-primary); }
.issue-status-dot { width: 8px; height: 8px; margin-top: 4px; border-radius: 50%; background: var(--status-muted); flex-shrink: 0; }
.issue-status-banner.status-unread { background: var(--color-danger-light); border-color: rgba(239, 68, 68, 0.18); }
.issue-status-banner.status-unread .issue-status-dot { background: var(--color-danger); }
.issue-status-banner.status-read { background: var(--color-primary-light); border-color: rgba(65, 118, 230, 0.18); }
.issue-status-banner.status-read .issue-status-dot { background: var(--color-primary); }
.issue-status-banner.status-resolved { background: var(--color-success-light); border-color: rgba(34, 197, 94, 0.2); }
.issue-status-banner.status-resolved .issue-status-dot { background: var(--color-success); }
.issue-status-banner.status-closed .issue-status-dot { background: var(--status-muted); }
@media (max-width: 600px) {
  .issue-header-meta { margin-left: 0; width: 100%; }
}

.issue-chat-area {
  flex: 1;
  overflow-y: auto;
  min-height: 0;
  padding: var(--space-lg) 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.issue-message { display: flex; margin-bottom: 12px; }
.issue-message-mine { justify-content: flex-end; }
.issue-message-other { justify-content: flex-start; }
.issue-message-system { justify-content: center; margin: 10px 0; }
.issue-msg-mine-wrap { max-width: 72%; display: flex; flex-direction: column; align-items: flex-end; }
.issue-msg-other-wrap { max-width: 72%; display: flex; flex-direction: column; align-items: flex-start; }
.issue-message-bubble {
  max-width: 100%;
  padding: 10px 14px;
  border-radius: 14px;
  font-size: var(--fs-sm);
  line-height: var(--lh-normal);
  word-break: break-word;
}
/* 用户发言保持中性白底；管理员回复使用蓝色气泡，身份区分更明显。 */
.issue-message-user .issue-message-bubble {
  background: var(--surface-card);
  color: var(--text-primary);
  border: 1px solid var(--border-light);
}
.issue-message-staff .issue-message-bubble {
  background: var(--color-primary);
  color: #fff;
  border: 1px solid transparent;
}
.issue-message-mine .issue-message-bubble { border-bottom-right-radius: 4px; }
.issue-message-other .issue-message-bubble { border-bottom-left-radius: 4px; }
.issue-message-sender {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-weight: 600;
  margin-bottom: 4px;
  color: var(--text-secondary);
}
.issue-role-badge { font-size: 10px; font-weight: 600; line-height: 16px; padding: 0 6px; border-radius: var(--radius-full); }
.issue-role-badge.role-user { background: var(--surface-hover); color: var(--text-secondary); }
.issue-role-badge.role-staff { background: var(--color-primary-light); color: var(--color-primary); }
.issue-message-time { font-size: 10px; color: var(--text-muted); margin-top: 4px; text-align: right; }
.issue-message-other .issue-message-time { text-align: left; }
.issue-message-system .issue-message-time { text-align: right; }
.issue-system-card {
  width: min(100%, 520px);
  padding: 8px 10px 7px 13px;
  border-left: 3px solid var(--border-default);
  border-radius: 0 var(--radius-md) var(--radius-md) 0;
  background: var(--surface-hover);
  color: var(--text-secondary);
  font-size: var(--fs-xs);
  line-height: 1.5;
}
.issue-system-label { font-size: 10px; font-weight: 600; color: var(--text-muted); letter-spacing: 0.04em; margin-bottom: 2px; }
.issue-system-card.sys-info { background: var(--color-primary-light); border-left-color: var(--color-primary); }
.issue-system-card.sys-info .issue-system-label { color: var(--color-primary); }
.issue-system-card.sys-ok { background: var(--color-success-light); border-left-color: var(--color-success); }
.issue-system-card.sys-ok .issue-system-label { color: var(--color-success); }
.issue-system-card.sys-danger { background: var(--color-danger-light); border-left-color: var(--color-danger); }
.issue-system-card.sys-danger .issue-system-label { color: var(--color-danger); }

/* 图片 2 列网格 */
.issue-images { display: grid; grid-template-columns: repeat(2, 1fr); gap: 6px; max-width: 300px; margin-bottom: 6px; }
.issue-img-msg {
  width: 100%;
  aspect-ratio: 1;
  object-fit: cover;
  border-radius: var(--radius-md);
  cursor: pointer;
  transition: opacity var(--transition-fast);
}
.issue-img-msg:hover { opacity: 0.85; }
.issue-img-deleted {
  font-size: var(--fs-xs);
  color: var(--text-muted);
  padding: 10px 14px;
  background: var(--surface-hover);
  border-radius: var(--radius-md);
  font-style: italic;
}

.issue-action-bar {
  flex-shrink: 0;
  padding: 10px 0;
  border-top: 1px solid var(--border-light);
  display: flex;
  gap: var(--space-sm);
  align-items: center;
  flex-wrap: wrap;
}
.issue-status-hint { font-size: var(--fs-xs); color: var(--text-muted); }
.issue-notfixed-reason { display: flex; gap: var(--space-sm); align-items: center; flex: 1; min-width: 260px; }

.issue-chat-input-area {
  flex-shrink: 0;
  padding: 10px 0 0;
  border-top: 1px solid var(--border-light);
  display: flex;
  gap: var(--space-sm);
  align-items: center;
}
.ici-main { flex: 1; display: flex; flex-direction: column; gap: 6px; }
.issue-img-preview { display: flex; flex-wrap: wrap; gap: 6px; padding: 4px 0; }
.issue-img-thumb { display: inline-flex; flex-shrink: 0; }
.thumb-uploading {
  width: 80px;
  height: 80px;
  background: var(--surface-hover);
  border-radius: var(--radius-sm);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: var(--fs-xs);
  color: var(--text-muted);
}
.thumb-wrap { position: relative; display: inline-block; }
.thumb-wrap img {
  width: 80px;
  height: 80px;
  object-fit: cover;
  border-radius: var(--radius-sm);
  cursor: pointer;
}
.thumb-remove {
  position: absolute;
  top: -8px;
  right: -8px;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: var(--color-danger);
  color: #fff;
  font-size: 12px;
  line-height: 20px;
  text-align: center;
  cursor: pointer;
}
.ici-row { display: flex; gap: var(--space-sm); align-items: center; }
.issue-chat-input {
  flex: 1;
  padding: 8px 12px;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-full);
  font-size: var(--fs-sm);
  font-family: inherit;
  outline: none;
  transition: border-color var(--transition-fast), background var(--transition-fast);
  background: var(--surface-card);
  color: var(--text-primary);
}
.issue-chat-input:focus { border-color: var(--color-primary); }
.issue-chat-send {
  flex-shrink: 0;
  width: 36px;
  height: 36px;
  border-radius: 50%;
  border: none;
  background: var(--gradient-primary);
  color: #fff;
  cursor: pointer;
  transition: opacity var(--transition-fast), transform var(--transition-fast);
  display: flex;
  align-items: center;
  justify-content: center;
}
.issue-chat-send:hover { opacity: 0.9; }
.issue-chat-send:active { transform: scale(0.92); }

.image-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.85);
  z-index: 99999;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.image-overlay-img { max-width: 90vw; max-height: 90vh; object-fit: contain; border-radius: var(--radius-md); }

@media (max-width: 768px) {
  .issue-modal { height: calc(100dvh - 32px); max-height: none; }
}
</style>
