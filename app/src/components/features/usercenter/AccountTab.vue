<!--
  AccountTab.vue — 账号管理（自 legacy users.js renderAccountPage/uploadAvatar/saveAccountChanges）
  头像（选图→裁剪→PUT）、显示名称、修改密码、存储积分。
-->
<template>
  <div class="account-tab">
    <div class="section">
      <h4><Icon name="image" :size="16" />头像</h4>
      <div class="avatar-upload-area">
        <div class="avatar-preview">
          <img v-if="avatarUrl && !avatarBroken" :src="avatarUrl" alt="" @error="avatarBroken = true">
          <span v-else>{{ initial }}</span>
        </div>
        <div class="avatar-actions">
          <button class="btn btn-primary btn-small" :disabled="avatarUploading" @click="pickAvatar">{{ avatarUploading ? '上传中…' : '上传头像' }}</button>
          <input ref="fileInputRef" type="file" accept="image/*" hidden @change="onPickFile">
        </div>
      </div>
    </div>

    <div class="section">
      <h4><Icon name="edit" :size="16" />显示名称</h4>
      <input v-model="displayName" class="input" type="text" placeholder="输入显示名称">
    </div>

    <div class="section">
      <h4><Icon name="lock" :size="16" />修改密码</h4>
      <div class="pw-fields">
        <input v-model="oldPassword" class="input" type="password" placeholder="当前密码" autocomplete="current-password">
        <input v-model="newPassword" class="input" type="password" placeholder="新密码（至少 10 位）" autocomplete="new-password">
        <input v-model="newPassword2" class="input" type="password" placeholder="确认新密码" autocomplete="new-password">
      </div>
    </div>

    <div class="section">
      <h4><Icon name="logout" :size="16" />登录会话</h4>
      <div class="session-row">
        <span class="session-hint">退出所有设备会撤销此账号的全部登录会话，当前设备也会立即退出。</span>
        <button class="btn btn-danger btn-small" :disabled="sessionBusy" @click="logoutAll">
          {{ sessionBusy ? '正在退出…' : '退出所有设备' }}
        </button>
      </div>
    </div>

    <div class="section">
      <h4><Icon name="folder" :size="16" />存储积分</h4>
      <div class="storage-row">
        <span class="storage-num">{{ users.storagePoints }}</span>
        <span class="storage-hint">积分可用于文件池续期（10积分/7天），可在积分页查看明细与获取方式</span>
        <button class="btn btn-text btn-small" @click="users.setTab('points')">查看明细 →</button>
      </div>
    </div>

    <div class="section">
      <h4><Icon name="folder" :size="16" />题库同步</h4>
      <div class="bank-row">
        <div class="bank-status">
          <span class="bank-state" :class="{ 'bank-state-err': !!sync.bank.lastError }">
            {{ bankStatusText }}
          </span>
          <span v-if="bankOverview" class="bank-count">
            {{ bankOverview.questionCount }} 题 · {{ bankOverview.roundCount }} 个答题轮次
          </span>
        </div>
        <button class="btn btn-text btn-small" :disabled="bankRefreshing" @click="refreshBank">
          {{ bankRefreshing ? '刷新中…' : '刷新用量' }}
        </button>
      </div>
      <template v-if="bankOverview && bankOverview.limits">
        <div class="bank-meter">
          <div class="bank-meter-fill" :style="{ width: bankPercent + '%' }"></div>
        </div>
        <div class="bank-hint">
          已用 {{ formatBytes(bankOverview.usedBytes) }} / {{ formatBytes(bankOverview.limits.maxBytes) }}，
          共 {{ bankOverview.questionCount }} / {{ bankOverview.limits.maxQuestions }} 题。
          题面、答案和答题轮次分别只存一份，按增量同步。
        </div>
      </template>
      <div v-else class="bank-hint">首次同步后会显示题库用量；题库与账号其他数据分开传输。</div>
    </div>

    <button class="btn btn-primary account-save" :disabled="users.accountBusy" @click="save">
      <Icon name="save" :size="15" /> {{ users.accountBusy ? '保存中…' : '保存更改' }}
    </button>

    <AvatarCropDialog :open="cropOpen" :src="cropSrc" @close="onCropClose" @confirm="onCropConfirm" @error="onCropError" />
  </div>
</template>

<script setup>
import { ref, computed, watch } from 'vue'
import { useUserStore } from '../../../stores/user'
import { useUsersStore } from '../../../stores/users'
import { useUiStore } from '../../../stores/ui'
import { useSyncStore } from '../../../stores/sync'
import Icon from '../../ui/Icon.vue'
import AvatarCropDialog from './AvatarCropDialog.vue'
import { resolveMediaUrl } from '../../../services/utils'
import { getBankSyncEngine } from '../../../core/boot'

const user = useUserStore()
const users = useUsersStore()
const ui = useUiStore()
const sync = useSyncStore()

const bankOverview = computed(() => sync.bank.overview)
const bankRefreshing = ref(false)
const bankPercent = computed(() => {
  const o = bankOverview.value
  if (!o || !o.limits || !o.limits.maxBytes) return 0
  return Math.max(0, Math.min(100, Math.round((o.usedBytes || 0) / o.limits.maxBytes * 100)))
})
const bankStatusText = computed(() => {
  if (sync.bank.lastError) return '同步异常：' + sync.bank.lastError
  if (sync.bank.syncing) return '正在同步题库…'
  if (sync.bank.pending) return '有本地改动等待同步'
  if (sync.bank.lastSyncAt) {
    const t = new Date(sync.bank.lastSyncAt)
    return '已同步 ' + t.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
  }
  return '尚未同步'
})
function formatBytes(n) {
  const v = Number(n) || 0
  if (v >= 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + ' MB'
  if (v >= 1024) return (v / 1024).toFixed(1) + ' KB'
  return v + ' B'
}
async function refreshBank() {
  bankRefreshing.value = true
  try {
    const engine = getBankSyncEngine()
    if (engine && engine.refreshOverview) await engine.refreshOverview()
  } finally {
    bankRefreshing.value = false
  }
}

const displayName = ref((user.user && user.user.displayName) || '')
const oldPassword = ref('')
const newPassword = ref('')
const newPassword2 = ref('')

const fileInputRef = ref(null)
const cropOpen = ref(false)
const cropSrc = ref('')
const objectUrl = ref(null)
const avatarUploading = ref(false)
const sessionBusy = ref(false)

const avatarUrl = computed(() => resolveMediaUrl((user.user && (user.user.avatarUrl || user.user.avatar)) || ''))
const avatarBroken = ref(false)
watch(avatarUrl, () => { avatarBroken.value = false })
const initial = computed(() => ((user.user && (user.user.displayName || user.user.username)) || '?').charAt(0).toUpperCase())

function pickAvatar() { if (fileInputRef.value) fileInputRef.value.click() }

function revokeObjectUrl() {
  if (objectUrl.value) { URL.revokeObjectURL(objectUrl.value); objectUrl.value = null }
}

function onPickFile(e) {
  const file = e.target.files && e.target.files[0]
  e.target.value = ''
  if (!file) return
  if (!file.type || !file.type.startsWith('image/')) { ui.toast('请选择图片文件（jpg/png/gif/webp）', 'err'); return }
  if (['image/jpeg', 'image/png', 'image/gif', 'image/webp'].indexOf(file.type) === -1) {
    ui.toast('图片格式仅支持 jpg/png/gif/webp', 'err')
    return
  }
  if (file.size > 5 * 1024 * 1024) {
    ui.toast('图片超过 5MB，无法上传，请先压缩图片', 'err')
    return
  }
  revokeObjectUrl()
  objectUrl.value = URL.createObjectURL(file)
  cropSrc.value = objectUrl.value
  cropOpen.value = true
}

function onCropClose() {
  cropOpen.value = false
  revokeObjectUrl()
  cropSrc.value = ''
}

function onCropError(message) {
  cropOpen.value = false
  revokeObjectUrl()
  cropSrc.value = ''
  ui.toast(message || '图片处理失败，请更换图片重试', 'err')
}

async function onCropConfirm(dataUrl) {
  cropOpen.value = false
  revokeObjectUrl()
  cropSrc.value = ''
  avatarUploading.value = true
  try {
    await users.uploadAvatarData(dataUrl)
  } finally {
    avatarUploading.value = false
  }
}

async function logoutAll() {
  const ok = await ui.openConfirm(
    '退出所有设备',
    '这将撤销此账号在所有设备上的登录会话，当前设备也会退出。确定继续吗？',
    '全部退出'
  )
  if (!ok) return
  sessionBusy.value = true
  try {
    const revoked = await user.logout({ all: true })
    ui.closeUserCenter()
    if (revoked) ui.toast('已退出所有设备', 'info')
    else ui.toast('已在本机退出，但未能通知服务器撤销全部会话', 'err', 6000)
  } finally {
    sessionBusy.value = false
  }
}

async function save() {
  const name = displayName.value.trim()
  if (!name) { ui.toast('显示名称不能为空', 'err'); return }
  if (oldPassword.value || newPassword.value || newPassword2.value) {
    if (!oldPassword.value) { ui.toast('修改密码需输入当前密码', 'err'); return }
    const normalizedPw = newPassword.value.normalize('NFKC')
    if (Array.from(normalizedPw).length < 10) { ui.toast('新密码至少 10 个字符', 'err'); return }
    if (Array.from(normalizedPw).length > 128) { ui.toast('新密码最多 128 个字符', 'err'); return }
    if (normalizedPw.toLowerCase() === (user.user && user.user.username || '').toLowerCase()) {
      ui.toast('密码不能与用户名相同', 'err'); return
    }
    if (newPassword.value !== newPassword2.value) { ui.toast('两次输入的新密码不一致', 'err'); return }
  }
  const res = await users.saveAccount({ displayName: name, oldPassword: oldPassword.value, newPassword: newPassword.value })
  if (res && res.ok) {
    oldPassword.value = ''
    newPassword.value = ''
    newPassword2.value = ''
    ui.toast('保存成功', 'ok')
  }
}
</script>

<style scoped>
.account-tab { display: flex; flex-direction: column; gap: var(--space-md); }
.section {
  background: var(--surface-bg);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  padding: var(--space-lg);
}
.section h4 {
  margin: 0 0 var(--space-md);
  font-size: var(--fs-base);
  font-weight: 600;
  color: var(--text-primary);
  display: flex;
  align-items: center;
  gap: var(--space-sm);
}
.avatar-upload-area { display: flex; align-items: center; gap: var(--space-md); }
.avatar-preview {
  width: 60px;
  height: 60px;
  border-radius: 50%;
  background: var(--surface-hover);
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  flex-shrink: 0;
}
.avatar-preview img { width: 100%; height: 100%; object-fit: cover; }
.avatar-preview span { font-size: 24px; color: var(--text-muted); }
.avatar-actions { display: flex; flex-direction: column; gap: var(--space-xs); }
.pw-fields { display: flex; flex-direction: column; gap: var(--space-sm); }
.session-row { display: flex; align-items: center; gap: var(--space-md); flex-wrap: wrap; }
.session-hint { flex: 1; font-size: var(--fs-sm); color: var(--text-secondary); line-height: 1.5; }
.storage-row { display: flex; align-items: center; gap: var(--space-md); }
.storage-num { font-size: var(--fs-2xl); font-weight: 700; color: var(--color-primary); }
.storage-hint { font-size: var(--fs-sm); color: var(--text-secondary); }
.bank-row { display: flex; align-items: center; justify-content: space-between; gap: var(--space-md); flex-wrap: wrap; }
.bank-status { display: flex; flex-direction: column; gap: 4px; }
.bank-state { font-size: var(--fs-sm); font-weight: 600; color: var(--text-primary); }
.bank-state-err { color: var(--color-danger); }
.bank-count { font-size: var(--fs-sm); color: var(--text-secondary); }
.bank-meter { height: 6px; margin-top: var(--space-md); border-radius: 999px; background: var(--surface-hover); overflow: hidden; }
.bank-meter-fill { height: 100%; min-width: 2px; border-radius: 999px; background: var(--color-primary); transition: width .25s ease; }
.bank-hint { margin-top: var(--space-sm); font-size: var(--fs-sm); color: var(--text-secondary); line-height: 1.5; }
.account-save { width: 100%; display: inline-flex; align-items: center; justify-content: center; gap: 6px; }
</style>