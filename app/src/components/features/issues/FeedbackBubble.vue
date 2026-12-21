<!--
  FeedbackBubble.vue — 客服反馈弹窗（侧栏「客服反馈」入口打开）
  使用统一的顶层对话框，不再从右下角弹出小卡片；保留未读徽章刷新。
-->
<template>
  <Modal :open="store.panelOpen" wide @close="store.closePanel()">
    <div class="fb-modal-head">
      <span class="fb-modal-icon"><Icon name="chat" :size="20" /></span>
      <div class="fb-modal-titles">
        <div class="fb-modal-eyebrow">帮助与反馈</div>
        <h3>客服反馈</h3>
      </div>
    </div>
    <FeedbackPanel v-if="user.isOnline" />
    <div v-else class="fb-login-empty">请先登录后提交和查看反馈。</div>
  </Modal>

  <IssueDetailModal />
</template>

<script setup>
import { watch, onBeforeUnmount } from 'vue'
import Icon from '../../ui/Icon.vue'
import Modal from '../../ui/Modal.vue'
import { useIssuesStore } from '../../../stores/issues'
import { useUserStore } from '../../../stores/user'
import FeedbackPanel from './FeedbackPanel.vue'
import IssueDetailModal from './IssueDetailModal.vue'

const store = useIssuesStore()
const user = useUserStore()

// 登录后播种未读徽章；登出时清理
watch(() => user.isOnline, (online) => {
  if (online) store.refreshUnread()
  else { store.closePanel(); store.unreadCount = 0; store.adminUnreadCount = 0 }
}, { immediate: true })

onBeforeUnmount(() => {
  store.stopPolling()
})
</script>

<style scoped>
.fb-modal-head {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: var(--space-lg);
  padding-right: 34px;
}
.fb-modal-icon {
  width: 40px;
  height: 40px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  border-radius: 12px;
  background: var(--color-primary-light);
  color: var(--color-primary);
}
.fb-modal-titles { min-width: 0; }
.fb-modal-eyebrow { font-size: 11px; color: var(--text-muted); letter-spacing: 0.06em; margin-bottom: 2px; }
.fb-modal-titles h3 { margin: 0; font-size: var(--fs-xl); }
.fb-login-empty { padding: var(--space-3xl) var(--space-lg); text-align: center; font-size: var(--fs-sm); color: var(--text-muted); }
</style>
