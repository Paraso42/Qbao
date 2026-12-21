<!--
  AdminFeedbackSection.vue — 管理员专区的用户反馈队列
  搜索与筛选在服务端执行；列表按页加载，详情仍复用 IssueDetailModal。
-->
<template>
  <div class="subsection">
    <div class="subsection-head">
      <h4>
        <Icon name="chat" :size="16" />用户反馈
        <span v-if="store.adminUnreadCount > 0" class="queue-count">{{ store.adminUnreadCount }} 条待处理</span>
      </h4>
      <div class="head-actions">
        <button class="btn btn-secondary btn-small" :disabled="store.adminLoading" @click="refresh">
          <Icon name="refresh" :size="13" /> 刷新
        </button>
      </div>
    </div>

    <button class="filter-toggle btn btn-secondary btn-small" type="button" :aria-expanded="filtersOpen" @click="filtersOpen = !filtersOpen">
      <Icon name="search" :size="13" /> {{ filtersOpen ? '收起筛选' : '筛选' }}
    </button>
    <div class="queue-filters" :class="{ open: filtersOpen }">
      <input
        v-model="searchText"
        class="input search-input"
        type="search"
        maxlength="100"
        placeholder="搜索标题或用户..."
        @keydown.enter="applyFilters"
      >
      <select v-model="statusFilter" class="select" aria-label="按状态筛选">
        <option value="">全部状态</option>
        <option value="unread">未读</option>
        <option value="read">已读</option>
        <option value="resolved">处理完毕</option>
        <option value="closed">已关闭</option>
      </select>
      <select v-model="categoryFilter" class="select" aria-label="按类别筛选">
        <option value="">全部类别</option>
        <option v-for="item in categories" :key="item.value" :value="item.value">{{ item.label }}</option>
      </select>
      <button class="btn btn-primary btn-small" :disabled="store.adminLoading" @click="applyFilters">筛选</button>
      <button class="btn btn-text btn-small" @click="resetFilters">重置</button>
    </div>

    <div v-if="store.adminLoading" class="loading">加载中...</div>
    <template v-else>
      <div v-if="store.adminIssues.length > 0" class="fb-admin-list">
        <IssueListItem
          v-for="issue in store.adminIssues"
          :key="issue.id"
          :issue="issue"
          :admin="true"
          @open="open(issue)"
          @delete="onDelete(issue)"
        />
      </div>
      <p v-else class="empty">暂无符合条件的反馈</p>
    </template>

    <div class="queue-pager">
      <span class="pager-info">
        共 {{ store.adminTotal }} 条 · 第 {{ store.adminPage }} / {{ store.adminTotalPages }} 页
      </span>
      <div class="pager-actions">
        <button class="btn btn-secondary btn-small" :disabled="store.adminLoading || store.adminPage <= 1" @click="goPage(store.adminPage - 1)">上一页</button>
        <button class="btn btn-secondary btn-small" :disabled="store.adminLoading || store.adminPage >= store.adminTotalPages" @click="goPage(store.adminPage + 1)">下一页</button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { onMounted, ref } from 'vue'
import { useIssuesStore } from '../../../stores/issues'
import { useUiStore } from '../../../stores/ui'
import { ISSUE_CATEGORIES } from '../issues/helpers'
import IssueListItem from '../issues/IssueListItem.vue'
import Icon from '../../ui/Icon.vue'

const store = useIssuesStore()
const ui = useUiStore()

const categories = ISSUE_CATEGORIES
const searchText = ref(store.adminFilters.search || '')
const statusFilter = ref(store.adminFilters.status || '')
const categoryFilter = ref(store.adminFilters.category || '')
const filtersOpen = ref(false)

async function load(page = 1) {
  try {
    await store.loadAdminIssues({ page })
  } catch (e) {
    ui.toast(e.message || '加载反馈队列失败', 'err')
  }
}

async function refresh() {
  await Promise.all([store.refreshUnread(), load(store.adminPage)])
}

async function applyFilters() {
  store.setAdminFilters({
    search: searchText.value,
    status: statusFilter.value,
    category: categoryFilter.value
  })
  await load(1)
}

async function resetFilters() {
  searchText.value = ''
  statusFilter.value = ''
  categoryFilter.value = ''
  store.setAdminFilters({ search: '', status: '', category: '' })
  await load(1)
}

function goPage(page) {
  if (page < 1 || page > store.adminTotalPages) return
  load(page)
}

function open(issue) { store.openDetail(issue.id) }

async function onDelete(issue) {
  const ok = await ui.openConfirm('删除反馈', '确定删除此反馈？删除后用户端将同步移除，且无法恢复。', '删除', { danger: true })
  if (!ok) return
  try {
    await store.remove(issue.id)
    ui.toast('反馈已删除', 'ok')
    if (store.adminIssues.length === 0 && store.adminPage > 1) await load(store.adminPage - 1)
  } catch (e) { ui.toast(e.message, 'err') }
}

onMounted(() => {
  store.refreshUnread()
  load(1)
})
</script>

<style scoped>
.queue-count { font-size: var(--fs-xs); font-weight: 500; color: var(--color-danger); background: var(--color-danger-light); border-radius: var(--radius-full); padding: 2px 8px; }
.filter-toggle { display: none; align-self: flex-start; }
.queue-filters { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-sm); }
.queue-filters .search-input { flex: 1; min-width: 180px; }
.queue-filters .select { width: 130px; flex-shrink: 0; }
.fb-admin-list { border: 1px solid var(--border-light); border-radius: var(--radius-md); overflow: hidden; }
.queue-pager { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-sm); }
.pager-actions { display: flex; gap: var(--space-sm); }
.loading, .empty { text-align: center; color: var(--text-muted); padding: var(--space-lg); font-size: var(--fs-sm); }
@media (max-width: 768px) {
  .filter-toggle { display: inline-flex; }
  .queue-filters { display: none; align-items: stretch; }
  .queue-filters.open { display: flex; flex-direction: column; }
  .queue-filters .search-input, .queue-filters .select { width: 100%; min-width: 0; flex: initial; }
  .queue-pager { align-items: stretch; flex-direction: column; }
  .pager-actions { justify-content: space-between; }
}
</style>
