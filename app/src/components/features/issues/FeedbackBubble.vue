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
        <h3>{{ store.isAdmin && adminView === 'queue' ? '用户反馈处理' : '客服反馈' }}</h3>
      </div>
    </div>
    <template v-if="user.isOnline">
      <template v-if="store.isAdmin">
        <div class="fb-view-tabs" role="tablist" aria-label="反馈视图">
          <button class="fb-view-tab" :class="{ active: adminView === 'queue' }" type="button" role="tab"
            :aria-selected="adminView === 'queue'" @click="adminView = 'queue'">
            用户反馈
            <span v-if="store.adminUnreadCount > 0" class="fb-tab-count">{{ store.adminUnreadCount > 99 ? '99+' : store.adminUnreadCount }}</span>
          </button>
          <button class="fb-view-tab" :class="{ active: adminView === 'mine' }" type="button" role="tab"
            :aria-selected="adminView === 'mine'" @click="adminView = 'mine'">我的反馈</button>
        </div>
        <AdminFeedbackSection v-if="adminView === 'queue'" />
        <FeedbackPanel v-else />
      </template>
      <FeedbackPanel v-else />
    </template>
    <div v-else class="fb-login-empty">请先登录后提交和查看反馈。</div>
  </Modal>

  <IssueDetailModal />
</template>

<script setup>
import { ref, watch, onBeforeUnmount } from 'vue'
import Icon from '../../ui/Icon.vue'
import Modal from '../../ui/Modal.vue'
import { useIssuesStore } from '../../../stores/issues'
import { useUserStore } from '../../../stores/user'
import FeedbackPanel from './FeedbackPanel.vue'
import IssueDetailModal from './IssueDetailModal.vue'
import AdminFeedbackSection from '../usercenter/AdminFeedbackSection.vue'

const store = useIssuesStore()
const user = useUserStore()
const adminView = ref('queue')

// 管理员从侧栏打开时直达用户反馈处理队列；需要提交自己的反馈时再切到「我的反馈」。
watch(() => store.panelOpen, (open) => {
  if (open && store.isAdmin) {
    adminView.value = 'queue'
    // 从侧栏直接处理反馈：每次都以完整队列打开，避免上次筛选把新反馈隐藏掉。
    store.setAdminFilters({})
  }
})

// 登录后持续轮询未读徽章（不依赖反馈面板是否打开）；登出时清理
watch(() => user.isOnline, (online) => {
  if (online) store.startPolling()
  else { store.closePanel(); store.stopPolling(); store.unreadCount = 0; store.adminUnreadCount = 0 }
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
.fb-view-tabs { display: flex; gap: 4px; margin: -6px 0 var(--space-md); border-bottom: 1px solid var(--border-light); }
.fb-view-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 14px;
  border: 0;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--fs-sm);
  cursor: pointer;
}
.fb-view-tab:hover { color: var(--text-primary); }
.fb-view-tab.active { color: var(--color-primary); border-bottom-color: var(--color-primary); font-weight: 600; }
.fb-tab-count { min-width: 18px; padding: 0 5px; border-radius: var(--radius-full); background: var(--color-danger); color: #fff; font-size: 11px; line-height: 18px; text-align: center; }
.fb-login-empty { padding: var(--space-3xl) var(--space-lg); text-align: center; font-size: var(--fs-sm); color: var(--text-muted); }
</style>
