<!--
  AdminAuditSection.vue — 管理员操作记录（只读）
  服务端只追加、只提供读取；本页不提供删除或编辑入口。
-->
<template>
  <div class="subsection">
    <div class="subsection-head">
      <h4><Icon name="clock" :size="16" />操作记录</h4>
      <div class="head-actions">
        <button class="btn btn-secondary btn-small" :disabled="loading" @click="load(page)">
          <Icon name="refresh" :size="13" /> 刷新
        </button>
      </div>
    </div>

    <button class="filter-toggle btn btn-secondary btn-small" type="button" :aria-expanded="filtersOpen" @click="filtersOpen = !filtersOpen">
      <Icon name="search" :size="13" /> {{ filtersOpen ? '收起筛选' : '筛选' }}
    </button>
    <div class="audit-filters" :class="{ open: filtersOpen }">
      <input v-model="searchText" class="input search-input" type="search" maxlength="100" placeholder="搜索操作人或对象 ID..." @keydown.enter="applyFilters">
      <select v-model="actionFilter" class="select" aria-label="按操作筛选">
        <option value="">全部操作</option>
        <option v-for="item in actions" :key="item.value" :value="item.value">{{ item.label }}</option>
      </select>
      <select v-model="targetTypeFilter" class="select" aria-label="按对象类型筛选">
        <option value="">全部对象</option>
        <option v-for="item in targetTypes" :key="item.value" :value="item.value">{{ item.label }}</option>
      </select>
      <button class="btn btn-primary btn-small" :disabled="loading" @click="applyFilters">筛选</button>
      <button class="btn btn-text btn-small" @click="resetFilters">重置</button>
    </div>

    <div v-if="loading" class="loading">加载中...</div>
    <template v-else>
      <div v-if="items.length > 0" class="audit-list">
        <div v-for="item in items" :key="item.id" class="audit-row">
          <div class="audit-main">
            <span class="audit-action">{{ actionLabel(item.action) }}</span>
            <span class="audit-summary">{{ summary(item) }}</span>
          </div>
          <div class="audit-meta">
            <span>操作人 {{ actorName(item) }}</span>
            <span>{{ timeOf(item.createdAt) }}</span>
          </div>
        </div>
      </div>
      <p v-else class="empty">暂无操作记录</p>
    </template>

    <div class="audit-pager">
      <span class="pager-info">共 {{ total }} 条 · 第 {{ page }} / {{ totalPages }} 页</span>
      <div class="pager-actions">
        <button class="btn btn-secondary btn-small" :disabled="loading || page <= 1" @click="load(page - 1)">上一页</button>
        <button class="btn btn-secondary btn-small" :disabled="loading || page >= totalPages" @click="load(page + 1)">下一页</button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { onMounted, ref } from 'vue'
import Icon from '../../ui/Icon.vue'
import { useUiStore } from '../../../stores/ui'
import { getAdminAudit } from '../../../services/adminAuditApi'

const ui = useUiStore()

const actions = [
  { value: 'user.role_demote', label: '管理员降级' },
  { value: 'user.password_reset', label: '重置密码' },
  { value: 'user.profile_update', label: '修改用户资料' },
  { value: 'user.ban', label: '封禁用户' },
  { value: 'user.unban', label: '解封用户' },
  { value: 'points.adjust', label: '调整积分' },
  { value: 'notice.create', label: '新增公告' },
  { value: 'notice.update', label: '修改公告' },
  { value: 'notice.delete', label: '删除公告' },
  { value: 'notice.toggle', label: '切换公告状态' },
  { value: 'notice.sort', label: '调整公告排序' },
  { value: 'issue.delete', label: '删除反馈' },
  { value: 'issue.status', label: '修改反馈状态' }
]
const targetTypes = [
  { value: 'user', label: '用户' },
  { value: 'notice', label: '公告' },
  { value: 'issue', label: '反馈' }
]

const items = ref([])
const total = ref(0)
const page = ref(1)
const totalPages = ref(1)
const loading = ref(false)
const filtersOpen = ref(false)
const searchText = ref('')
const actionFilter = ref('')
const targetTypeFilter = ref('')

const actionMap = actions.reduce((map, item) => { map[item.value] = item.label; return map }, {})
function actionLabel(action) { return actionMap[action] || action }
function actorName(item) {
  return item.actorDisplayName || (item.actorUsername ? '@' + item.actorUsername : '#' + item.actorId)
}
function timeOf(ts) {
  try { return new Date(ts).toLocaleString('zh-CN') } catch (e) { return '' }
}
function statusText(status) {
  const map = { unread: '未读', read: '已读', resolved: '处理完毕', closed: '已关闭' }
  return map[status] || status
}
function summary(item) {
  const d = item.detail || {}
  const target = item.targetId || ''
  if (item.action === 'user.ban') return '封禁用户 @' + (d.username || target)
  if (item.action === 'user.unban') return '解封用户 @' + (d.username || target)
  if (item.action === 'user.password_reset') return '重置用户 @' + (d.username || target) + ' 的密码'
  if (item.action === 'user.role_demote') return '用户 @' + (d.username || target) + ' 由管理员降为普通用户'
  if (item.action === 'user.profile_update') return '更新用户 @' + (d.username || target) + ' 的资料'
  if (item.action === 'points.adjust') {
    const delta = Number(d.delta) || 0
    return '用户 #' + target + ' 积分 ' + (delta >= 0 ? '+' : '') + delta + (d.balance !== undefined ? '，调整后 ' + d.balance : '')
  }
  if (item.action === 'notice.create') return '新增公告 #' + target
  if (item.action === 'notice.update') return '修改公告 #' + target
  if (item.action === 'notice.delete') return '删除公告 #' + target
  if (item.action === 'notice.toggle') return (d.enabled ? '启用' : '停用') + '公告 #' + target
  if (item.action === 'notice.sort') return '调整公告顺序（' + (d.count || 0) + ' 条）'
  if (item.action === 'issue.delete') return '删除反馈 #' + target
  if (item.action === 'issue.status') return '反馈 #' + target + '：' + statusText(d.from) + ' → ' + statusText(d.to)
  return (item.targetType || '对象') + ' #' + target
}

async function load(p) {
  if (p < 1 || p > totalPages.value) return
  loading.value = true
  try {
    const res = await getAdminAudit({
      page: p,
      limit: 20,
      search: searchText.value,
      action: actionFilter.value,
      targetType: targetTypeFilter.value
    })
    items.value = (res && res.items) || []
    total.value = Number(res && res.total) || 0
    page.value = (res && res.page) || p
    totalPages.value = (res && res.totalPages) || 1
  } catch (e) {
    ui.toast(e.message || '加载操作记录失败', 'err')
  } finally { loading.value = false }
}
function applyFilters() { load(1) }
function resetFilters() {
  searchText.value = ''
  actionFilter.value = ''
  targetTypeFilter.value = ''
  load(1)
}

onMounted(() => load(1))
</script>

<style scoped>
.audit-filters { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-sm); }
.audit-filters .search-input { flex: 1; min-width: 180px; }
.audit-filters .select { width: 150px; flex-shrink: 0; }
.filter-toggle { display: none; align-self: flex-start; }
.audit-list { border: 1px solid var(--border-light); border-radius: var(--radius-md); overflow: hidden; }
.audit-row { padding: var(--space-sm) var(--space-md); border-bottom: 1px solid var(--border-light); }
.audit-row:last-child { border-bottom: none; }
.audit-main { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-sm); }
.audit-action { font-size: var(--fs-xs); color: var(--color-primary); background: var(--color-primary-light); border-radius: var(--radius-full); padding: 2px 8px; }
.audit-summary { font-size: var(--fs-sm); color: var(--text-primary); }
.audit-meta { display: flex; flex-wrap: wrap; justify-content: space-between; gap: var(--space-sm); margin-top: 4px; font-size: var(--fs-xs); color: var(--text-muted); }
.audit-pager { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-sm); }
.pager-actions { display: flex; gap: var(--space-sm); }
.loading, .empty { text-align: center; color: var(--text-muted); padding: var(--space-lg); font-size: var(--fs-sm); }
@media (max-width: 768px) {
  .filter-toggle { display: inline-flex; }
  .audit-filters { display: none; align-items: stretch; }
  .audit-filters.open { display: flex; flex-direction: column; }
  .audit-filters .search-input, .audit-filters .select { width: 100%; min-width: 0; flex: initial; }
  .audit-pager { align-items: stretch; flex-direction: column; }
  .pager-actions { justify-content: space-between; }
}
</style>
