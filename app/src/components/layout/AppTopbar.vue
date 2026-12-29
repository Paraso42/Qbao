<!-- 顶栏（全局入口：品牌/通知/同步状态/消息/账号/设置） -->
<template>
  <header id="topbar">
    <button class="tb-icon-btn" aria-label="菜单" @click="ui.toggleSidebar"><Icon name="menu" :size="20" /></button>
    <span class="tb-brand" role="img" aria-label="Qbao">
      <span class="tb-brand-mark" aria-hidden="true">Q</span>
      <span class="tb-wordmark">Qbao</span>
    </span>
    <NoticeBar />

    <span class="tb-pill" :class="syncClass" :title="sync.label">
      <span class="tb-pill-dot"></span><span class="tb-label">{{ syncShort }}</span>
    </span>

    <button class="tb-item" aria-label="用户中心" @click="ui.openUserCenter">
      <span class="tb-avatar">
        <img v-if="avatarUrl" :src="avatarUrl" :alt="user.shortName" @error="avatarUrl = ''" />
        <span v-else>{{ user.shortName }}</span>
      </span>
    </button>
    <button v-if="user.isOnline" class="tb-item tb-chat" aria-label="好友消息" @click="onChatClick">
      <Icon name="chat" :size="15" /><span class="tb-label"> 好友</span>
      <span v-if="chatBadge > 0" class="tb-chat-badge">{{ chatBadge > 99 ? '99+' : chatBadge }}</span>
    </button>
    <button class="tb-item" aria-label="设置" @click="ui.openSettings"><Icon name="settings" :size="15" /><span class="tb-label"> 设置</span></button>
    <button v-if="aiRunning > 0" class="tb-ai" title="AI 任务正在进行" @click="ai.openQueueDialog">
      <Icon name="sparkle" :size="14" /><span class="tb-label"> {{ aiRunning }}</span>
    </button>
    <button v-if="aiFailed > 0" class="tb-ai tb-ai-fail" :title="aiFailed + ' 个出题任务失败，点击查看原因'" :aria-label="aiFailed + ' 个出题任务失败，点击查看原因'" @click="ai.openQueueDialog">
      <Icon name="warning" :size="14" /><span class="tb-label"> 失败 {{ aiFailed }}</span>
    </button>
  </header>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import { useUiStore } from '../../stores/ui'
import { useUserStore } from '../../stores/user'
import { useSyncStore } from '../../stores/sync'
import { useDataStore } from '../../stores/data'
import { useAiStore } from '../../stores/ai'
import { useChatStore } from '../../stores/chat'
import Icon from '../ui/Icon.vue'
import NoticeBar from '../features/notices/NoticeBar.vue'
import { resolveMediaUrl } from '../../services/utils'

const ui = useUiStore()
const user = useUserStore()
const sync = useSyncStore()
const data = useDataStore()
const ai = useAiStore()
const chat = useChatStore()

const avatarUrl = ref(resolveMediaUrl((user.user && (user.user.avatarUrl || user.user.avatar)) || ''))
watch(() => (user.user && (user.user.avatarUrl || user.user.avatar)) || '', (v) => { avatarUrl.value = resolveMediaUrl(v) })

const chatBadge = computed(() => (chat.totalUnread || 0) + (chat.pendingRequests || 0))
const aiRunning = computed(() => {
  const tasks = ai.serverTasks || []
  return tasks.filter((t) => t.status === 'queued' || t.status === 'running').length
})
const aiFailed = computed(() => (ai.unreadFailureIds || []).length)
const syncShort = computed(() => {
  if (!sync.online) return '离线'
  if (sync.syncing) return '同步中'
  return '已同步'
})
const syncClass = computed(() => ({ online: sync.online, syncing: sync.syncing }))

function onChatClick() {
  chat.openChatModal()
}
</script>

<style scoped>
#topbar {
  height: var(--topbar-height);
  background: var(--topbar-bg);
  border-bottom: 1px solid var(--border-light);
  box-shadow: 0 1px 0 rgba(15, 23, 42, 0.02);
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 20px;
  flex-shrink: 0;
  font-size: var(--topbar-font-size, 14px);
}
.tb-icon-btn {
  display: none;
  width: 38px; height: 38px;
  border-radius: var(--radius-md);
  color: var(--text-secondary);
  transition: background var(--transition-fast), color var(--transition-fast);
}
.tb-icon-btn:hover { background: var(--surface-hover); color: var(--text-primary); }
.tb-brand {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
  line-height: 1;
}
.tb-brand-mark {
  width: 32px;
  height: 32px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 10px;
  background: var(--gradient-primary);
  color: #fff;
  font-size: 18px;
  font-weight: 800;
  letter-spacing: -0.04em;
  box-shadow: 0 6px 14px rgba(65, 118, 230, 0.26);
}
.tb-wordmark {
  font-size: var(--fs-lg);
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--text-primary);
}
.tb-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: var(--radius-full);
  font-size: var(--fs-xs);
  color: var(--text-muted);
  background: var(--surface-hover);
  cursor: default;
  flex-shrink: 0;
}
.tb-pill-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--status-muted); }
.tb-pill.online .tb-pill-dot { background: var(--status-ok); }
.tb-pill.syncing .tb-pill-dot { background: var(--status-run); animation: pulse 1.2s infinite; }
@keyframes pulse { 50% { opacity: 0.4; } }
.tb-item {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 6px 10px;
  border-radius: var(--radius-md);
  color: var(--text-secondary);
  transition: background var(--transition-fast), color var(--transition-fast);
  white-space: nowrap;
  position: relative;
  flex-shrink: 0;
}
.tb-item:hover { background: var(--surface-hover); color: var(--text-primary); }
.tb-avatar {
  width: 28px; height: 28px;
  border-radius: 50%;
  background: var(--gradient-primary);
  color: #fff;
  display: flex; align-items: center; justify-content: center;
  font-size: var(--fs-sm); font-weight: 600;
  overflow: hidden;
}
.tb-avatar img { width: 100%; height: 100%; border-radius: 50%; object-fit: cover; }
.tb-chat { position: relative; }
.tb-chat-badge {
  position: absolute;
  top: 2px;
  right: 2px;
  min-width: 15px;
  height: 15px;
  padding: 0 4px;
  border-radius: var(--radius-full);
  background: var(--color-danger);
  color: #fff;
  font-size: 9px;
  font-weight: 600;
  line-height: 15px;
  text-align: center;
}
.tb-ai {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: var(--radius-full);
  background: var(--color-primary-light);
  color: var(--color-primary);
  font-size: var(--fs-sm);
  font-weight: 500;
}
.tb-ai:hover { background: var(--color-primary); color: #fff; }
.tb-ai-fail {
  background: var(--color-danger-light);
  color: var(--color-danger);
}
.tb-ai-fail:hover { background: var(--color-danger); color: #fff; }
@media (max-width: 900px) {
  .tb-icon-btn { display: inline-flex; align-items: center; justify-content: center; }
}
@media (max-width: 768px) {
  #topbar { padding: 0 16px; }
  .tb-pill { display: none; }
  .tb-item { padding: 8px; min-width: 40px; }
  .tb-label { display: none; }
  .tb-ai { padding: 6px 10px; }
  .tb-ai .tb-label { display: inline; }
}
@media (max-width: 600px) {
  #topbar { padding: 0 12px; gap: 8px; }
  .tb-wordmark { display: none; }
  .tb-brand-mark { width: 30px; height: 30px; border-radius: 9px; font-size: 17px; }
  .tb-icon-btn { width: 36px; height: 36px; }
  .tb-item { width: 36px; height: 36px; min-width: 36px; padding: 0; }
  .tb-avatar { width: 26px; height: 26px; }
  .tb-ai { padding: 5px 8px; }
}
</style>
