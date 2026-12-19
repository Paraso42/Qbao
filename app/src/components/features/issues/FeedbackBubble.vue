<!--
  FeedbackBubble.vue — 客服反馈浮层面板（侧栏「客服反馈」入口打开）
  原右下悬浮按钮会遮挡内容，现改为导航内的明确入口；面板只在打开时覆盖界面。
-->
<template>
  <Teleport to="body">
    <Transition name="bubble-card">
      <div v-if="store.panelOpen" ref="panelRef" class="edge-bubble-panel" role="dialog" aria-label="客服反馈">
        <div class="edge-bubble-card">
          <button class="fb-panel-close" type="button" aria-label="关闭客服反馈" @click="store.closePanel()">
            <Icon name="x" :size="16" />
          </button>
          <FeedbackPanel v-if="user.isOnline && !store.isAdmin" />
          <IssueAdminPanel v-else-if="user.isOnline && store.isAdmin" />
          <div v-else class="fb-card-content">
            <div class="fb-issue-list-empty">请先登录</div>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>

  <IssueDetailModal />
</template>

<script setup>
import { ref, watch, onMounted, onBeforeUnmount } from 'vue'
import Icon from '../../ui/Icon.vue'
import { useIssuesStore } from '../../../stores/issues'
import { useUserStore } from '../../../stores/user'
import FeedbackPanel from './FeedbackPanel.vue'
import IssueAdminPanel from './IssueAdminPanel.vue'
import IssueDetailModal from './IssueDetailModal.vue'

const store = useIssuesStore()
const user = useUserStore()
const panelRef = ref(null)

// 点击面板外时关闭；侧栏入口用 @click.stop 控制开关，不会误触发这里。
function onDocumentClick(e) {
  if (!store.panelOpen) return
  if (panelRef.value && panelRef.value.contains(e.target)) return
  store.closePanel()
}

function onKeydown(e) {
  if (e.key === 'Escape' && store.panelOpen) store.closePanel()
}

// 登录后播种未读徽章；登出时清理
watch(() => user.isOnline, (online) => {
  if (online) store.refreshUnread()
  else { store.closePanel(); store.unreadCount = 0 }
}, { immediate: true })

onMounted(() => {
  document.addEventListener('click', onDocumentClick)
  document.addEventListener('keydown', onKeydown)
})
onBeforeUnmount(() => {
  document.removeEventListener('click', onDocumentClick)
  document.removeEventListener('keydown', onKeydown)
  store.stopPolling()
})
</script>

<style scoped>
.edge-bubble-panel {
  position: fixed;
  right: 20px;
  bottom: 20px;
  z-index: 8000;
  display: flex;
  justify-content: flex-end;
}
.edge-bubble-card {
  position: relative;
  width: 360px;
  max-height: min(520px, calc(100dvh - 48px));
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: var(--radius-xl);
  background: var(--surface-card);
  border: 1px solid var(--border-light);
  box-shadow: var(--shadow-lg);
}
.fb-panel-close {
  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 2;
  width: 30px;
  height: 30px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-md);
  color: var(--text-muted);
  background: var(--surface-card);
  transition: background var(--transition-fast), color var(--transition-fast);
}
.fb-panel-close:hover { background: var(--surface-hover); color: var(--text-primary); }
/* 给面板自带的标题栏右侧留出关闭按钮的位置 */
.edge-bubble-card :deep(.fb-card-header) { padding-right: 44px; }
.fb-card-content { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.fb-issue-list-empty {
  padding: var(--space-3xl) var(--space-lg);
  text-align: center;
  font-size: var(--fs-sm);
  color: var(--text-muted);
}
.bubble-card-enter-active, .bubble-card-leave-active { transition: opacity 0.22s ease, transform 0.22s ease; }
.bubble-card-enter-from, .bubble-card-leave-to { opacity: 0; transform: translateY(12px) scale(0.98); }
@media (max-width: 600px) {
  .edge-bubble-panel {
    left: 12px;
    right: 12px;
    bottom: calc(12px + env(safe-area-inset-bottom));
  }
  .edge-bubble-card {
    width: 100%;
    max-height: min(68dvh, 560px);
  }
}
</style>
