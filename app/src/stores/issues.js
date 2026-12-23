// ============================================================
// issues.js — Issue/反馈 store（自 legacy feedback.js 迁移）
// 语义保留：状态机、轮询、分组排序、图片上传、状态流转、admin 删除。
// ============================================================
import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { useUserStore } from './user'
import {
  createIssue, getIssues, getIssueUpdates, getIssue, renameIssue,
  sendIssueMessage, updateIssueStatus, deleteIssue, getAdminIssues, uploadIssueImage
} from '../services/issuesApi'

const POLL_INTERVAL = 30000

export const useIssuesStore = defineStore('issues', () => {
  const user = useUserStore()

  const issues = ref([])        // 我的工单列表
  const adminIssues = ref([])   // 管理员工单队列当前页
  const unreadCount = ref(0)    // 我的反馈未读徽章
  const adminUnreadCount = ref(0) // 管理员队列未读/待处理数量（与个人未读分开）
  const adminTotal = ref(0)
  const adminPage = ref(1)
  const adminLimit = ref(20)
  const adminTotalPages = ref(1)
  const adminFilters = ref({ search: '', status: '', category: '' })
  const adminLoading = ref(false)
  let adminLoaded = false
  const openIssueId = ref(null)
  const openIssue = ref(null)
  const detailLoading = ref(false)
  const detailError = ref('')
  const detailInputFocused = ref(false) // 详情输入框聚焦时跳过轮询刷新
  const pendingImages = ref([]) // 待发送图片 { url, name, size }
  const panelOpen = ref(false)

  let pollTimer = null

  const isAdmin = computed(() => user.isAdmin())

  // 侧栏「客服反馈」入口徽章：管理员看用户反馈队列待处理数，普通用户看自己的未读数。
  const feedbackBadge = computed(() => (isAdmin.value ? adminUnreadCount.value : unreadCount.value))

  // 用户端分组：active 按 updated_at 降序
  const userGroups = computed(() => {
    const active = issues.value.filter(i => i.status === 'unread' || i.status === 'read')
    const resolved = issues.value.filter(i => i.status === 'resolved')
    const closed = issues.value.filter(i => i.status === 'closed')
    active.sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at))
    return { active, resolved, closed }
  })

  function hasNew(issue) {
    return isAdmin.value ? issue.has_new_for_admin : issue.has_new_for_user
  }

  async function loadUserIssues() {
    try { issues.value = await getIssues() } catch (e) { /* 静默，同 legacy */ }
  }

  async function loadAdminIssues(params = {}) {
    if (!isAdmin.value) return null
    if (params.page !== undefined) adminPage.value = Math.max(1, Number(params.page) || 1)
    adminLoading.value = true
    try {
      const result = await getAdminIssues({
        search: adminFilters.value.search,
        status: adminFilters.value.status,
        category: adminFilters.value.category,
        page: adminPage.value,
        limit: adminLimit.value
      })
      if (Array.isArray(result)) {
        // 服务端旧版本没有分页信封：仍可展示，退化为单页。
        adminIssues.value = result
        adminTotal.value = result.length
        adminTotalPages.value = 1
      } else {
        adminIssues.value = (result && result.items) || []
        adminTotal.value = Number(result && result.total) || 0
        adminTotalPages.value = Number(result && result.totalPages) || 1
        if (result && result.page) adminPage.value = result.page
      }
      adminLoaded = true
      // 筛选/删除后当前页可能被清空（例如在「未读」筛选下把最后一条读掉）：
      // 自动退回最后一个有效页；总数变成 0 时回到第 1 页，避免显示「第 3/1 页」。
      if (adminIssues.value.length === 0 && adminPage.value > adminTotalPages.value) {
        adminPage.value = adminTotalPages.value
        return await loadAdminIssues()
      }
      return adminIssues.value
    } finally {
      adminLoading.value = false
    }
  }

  function setAdminFilters(next) {
    adminFilters.value = {
      search: String((next && next.search) || '').trim(),
      status: (next && next.status) || '',
      category: (next && next.category) || ''
    }
    adminPage.value = 1
  }

  async function refreshAdminList() {
    if (!isAdmin.value || !adminLoaded) return
    try { await loadAdminIssues() } catch (e) { /* 后台刷新不打断当前操作 */ }
  }

  // 管理台和侧栏个人反馈互不影响：个人列表始终取自己的工单，管理员队列单独刷新。
  async function refreshList() {
    await loadUserIssues()
    await refreshAdminList()
  }

  // —— 新建工单 ——
  async function submitIssue(raw, meta = {}) {
    const content = (raw || '').trim()
    if (!content) return
    const lines = content.split('\n')
    let title = lines[0].substring(0, 80)
    if (lines.length > 1 || content.length > 80) title += '...'
    await createIssue(title, content, meta)
    await loadUserIssues()
    return true
  }

  // —— 打开详情 ——
  async function openDetail(id) {
    openIssueId.value = id
    detailLoading.value = true
    detailError.value = ''
    openIssue.value = null
    pendingImages.value = []
    try {
      let issue = await getIssue(id)
      // admin 打开未读工单时自动流转为已读（backend GET 仅清 has_new_for_admin）
      if (isAdmin.value && Number(issue.user_id) !== Number(user.userId) && issue.status === 'unread') {
        try { await updateIssueStatus(id, 'read') } catch (e) { /* 忽略，按钮仍可手动流转 */ }
        issue = await getIssue(id)
      }
      openIssue.value = issue
      refreshList()
    } catch (e) {
      detailError.value = e.message || '加载失败'
    } finally {
      detailLoading.value = false
    }
  }

  function closeDetail() {
    openIssueId.value = null
    openIssue.value = null
    detailError.value = ''
    pendingImages.value = []
    detailInputFocused.value = false
  }

  async function refreshDetail(id) {
    if (detailInputFocused.value) return
    try {
      openIssue.value = await getIssue(id)
    } catch (e) { /* 静默 */ }
  }

  // —— 消息 ——
  async function sendMessage(content) {
    const id = openIssueId.value
    if (!id) return
    if (!content && pendingImages.value.length === 0) return
    const images = pendingImages.value.map(img => img.url)
    pendingImages.value = []
    await sendIssueMessage(id, content, images)
    await refreshDetail(id)
    refreshList()
  }

  async function uploadImage(file, filename) {
    const data = await uploadIssueImage(file, filename)
    pendingImages.value.push(data)
    return data
  }

  function removePendingImage(url) {
    pendingImages.value = pendingImages.value.filter(img => img.url !== url)
  }

  // —— 标题重命名 ——
  async function rename(id, title) {
    await renameIssue(id, title)
    refreshList()
  }

  // —— 删除（admin） ——
  async function remove(id) {
    await deleteIssue(id)
    if (openIssueId.value === id) closeDetail()
    await refreshList()
  }

  // —— 状态流转 ——
  async function changeStatus(id, status, reason) {
    await updateIssueStatus(id, status, reason)
    if (openIssueId.value === id && status !== 'closed') {
      await refreshDetail(id)
    }
    refreshList()
  }

  async function markFixed(id) {
    await changeStatus(id, 'closed')
    closeDetail()
  }

  async function markNotFixed(id, reason) {
    await changeStatus(id, 'unread', reason)
  }

  // —— 轮询 ——
  function startPolling() {
    stopPolling()
    poll()
    pollTimer = setInterval(poll, POLL_INTERVAL)
  }

  function stopPolling() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
  }

  async function poll() {
    if (!user.isOnline) return
    try {
      const data = await getIssueUpdates()
      handlePollResult(data)
    } catch (e) { /* 静默 */ }
  }

  function handlePollResult(data) {
    if (data && data.admin) {
      adminUnreadCount.value = data.admin.unreadCount || 0
      if (openIssueId.value && data.admin.updatedIssues && data.admin.updatedIssues.indexOf(openIssueId.value) !== -1) {
        refreshDetail(openIssueId.value)
      }
    }
    if (data && data.user) {
      unreadCount.value = data.user.unreadCount || 0
      if (openIssueId.value && data.user.updatedIssues && data.user.updatedIssues.indexOf(openIssueId.value) !== -1) {
        refreshDetail(openIssueId.value)
      }
    }
  }

  // —— 面板开关（启停轮询 + 打开刷新） ——
  function openPanel() {
    panelOpen.value = true
    refreshList()
    startPolling()
  }

  function closePanel() {
    panelOpen.value = false
    // 面板关闭后仍保持后台轮询：管理员要靠侧栏红点在收到新反馈时得到提醒，
    // 用户也要看到客服回复后的未读徽章。轮询只在退出登录/组件卸载时停止。
  }

  // 一次性刷新未读计数（气泡挂载/登录后播种徽章）
  async function refreshUnread() {
    await poll()
  }

  return {
    issues, adminIssues, unreadCount, adminUnreadCount, adminTotal, adminPage, adminLimit,
    adminTotalPages, adminFilters, adminLoading, openIssueId, openIssue, detailLoading, detailError,
    detailInputFocused, pendingImages, panelOpen,
    isAdmin, feedbackBadge, userGroups, hasNew,
    loadUserIssues, loadAdminIssues, setAdminFilters, refreshAdminList, refreshList, submitIssue,
    openDetail, closeDetail, refreshDetail, sendMessage, uploadImage, removePendingImage,
    rename, remove, changeStatus, markFixed, markNotFixed,
    startPolling, stopPolling, poll, refreshUnread, openPanel, closePanel
  }
})
