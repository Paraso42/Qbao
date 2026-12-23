// 反馈 store：个人与管理员未读计数分离、管理员队列分页筛选、管理员仍走个人提交。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const mockUser = vi.hoisted(() => ({
  isAdmin: vi.fn(() => true),
  isOnline: true,
  userId: 9,
}))
vi.mock('./user', () => ({ useUserStore: () => mockUser }))

vi.mock('../services/issuesApi', () => ({
  createIssue: vi.fn(async () => ({ id: 1 })),
  getIssues: vi.fn(async () => [{ id: 1, status: 'read' }]),
  getIssueUpdates: vi.fn(async () => ({
    user: { unreadCount: 1, updatedIssues: [] },
    admin: { unreadCount: 4, updatedIssues: [] },
  })),
  getIssue: vi.fn(async () => ({ id: 1 })),
  renameIssue: vi.fn(async () => ({})),
  sendIssueMessage: vi.fn(async () => ({})),
  updateIssueStatus: vi.fn(async () => ({})),
  deleteIssue: vi.fn(async () => ({})),
  getAdminIssues: vi.fn(async () => ({ items: [], total: 0, page: 1, limit: 20, totalPages: 1 })),
  uploadIssueImage: vi.fn(async () => ({})),
}))

import { useIssuesStore } from './issues'
import { createIssue, getAdminIssues, getIssueUpdates, getIssue, updateIssueStatus } from '../services/issuesApi'

describe('issues store 管理台队列', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mockUser.isAdmin.mockReturnValue(true)
  })

  it('轮询同时更新管理员与个人未读，两个计数互不覆盖', async () => {
    const store = useIssuesStore()
    await store.poll()
    expect(getIssueUpdates).toHaveBeenCalled()
    expect(store.adminUnreadCount).toBe(4)
    expect(store.unreadCount).toBe(1)
  })

  it('关闭反馈面板后仍后台轮询，管理员红点能及时收到新反馈', async () => {
    vi.useFakeTimers()
    try {
      const store = useIssuesStore()
      store.startPolling()
      await vi.advanceTimersByTimeAsync(0)
      expect(getIssueUpdates).toHaveBeenCalledTimes(1)
      store.closePanel()
      await vi.advanceTimersByTimeAsync(30000)
      expect(getIssueUpdates).toHaveBeenCalledTimes(2)
      store.stopPolling()
    } finally {
      vi.useRealTimers()
    }
  })

  it('侧栏徽章：管理员显示用户反馈待处理数，普通用户显示个人未读数', async () => {
    const adminStore = useIssuesStore()
    await adminStore.poll()
    expect(adminStore.feedbackBadge).toBe(4)

    mockUser.isAdmin.mockReturnValue(false)
    setActivePinia(createPinia())
    const userStore = useIssuesStore()
    userStore.unreadCount = 1
    userStore.adminUnreadCount = 4
    expect(userStore.feedbackBadge).toBe(1)
  })

  it('管理员队列把筛选和分页参数交给服务端', async () => {
    getAdminIssues.mockResolvedValueOnce({ items: [{ id: 9 }], total: 21, page: 2, limit: 10, totalPages: 3 })
    const store = useIssuesStore()
    store.adminLimit = 10
    store.setAdminFilters({ search: '登录', status: 'unread', category: 'account' })
    await store.loadAdminIssues({ page: 2 })
    expect(getAdminIssues).toHaveBeenCalledWith({
      search: '登录', status: 'unread', category: 'account', page: 2, limit: 10,
    })
    expect(store.adminIssues).toHaveLength(1)
    expect(store.adminTotal).toBe(21)
    expect(store.adminPage).toBe(2)
    expect(store.adminTotalPages).toBe(3)
  })

  it('服务端返回旧数组时退化为单页，不破坏旧接口兼容', async () => {
    getAdminIssues.mockResolvedValueOnce([{ id: 1 }, { id: 2 }])
    const store = useIssuesStore()
    await store.loadAdminIssues()
    expect(store.adminIssues).toHaveLength(2)
    expect(store.adminTotal).toBe(2)
    expect(store.adminTotalPages).toBe(1)
  })

  it('删除到总数为 0 时从不存在的页码回到第 1 页', async () => {
    getAdminIssues
      .mockResolvedValueOnce({ items: [], total: 0, page: 3, limit: 20, totalPages: 1 })
      .mockResolvedValueOnce({ items: [], total: 0, page: 1, limit: 20, totalPages: 1 })
    const store = useIssuesStore()
    await store.loadAdminIssues({ page: 3 })
    expect(getAdminIssues).toHaveBeenCalledTimes(2)
    expect(getAdminIssues).toHaveBeenLastCalledWith(expect.objectContaining({ page: 1 }))
    expect(store.adminPage).toBe(1)
  })

  it('管理员提交自己的反馈时仍走个人 createIssue，并携带分类/严重程度/上下文', async () => {
    const store = useIssuesStore()
    await store.submitIssue('标题行\n详细内容', {
      category: 'account',
      severity: 'blocking',
      context: { version: '3.37.8', platform: 'android', page: '开始页' },
    })
    expect(createIssue).toHaveBeenCalledWith('标题行...', '标题行\n详细内容', {
      category: 'account',
      severity: 'blocking',
      context: { version: '3.37.8', platform: 'android', page: '开始页' },
    })
  })

  it('管理员打开他人未读反馈时自动标记已读', async () => {
    getIssue.mockResolvedValueOnce({ id: 8, user_id: 2, status: 'unread' })
      .mockResolvedValueOnce({ id: 8, user_id: 2, status: 'read' })
    const store = useIssuesStore()
    await store.openDetail(8)
    expect(updateIssueStatus).toHaveBeenCalledWith(8, 'read')
    expect(store.openIssue.status).toBe('read')
  })

  it('管理员打开自己的未读反馈时不冒充管理员自动置已读', async () => {
    getIssue.mockResolvedValueOnce({ id: 9, user_id: 9, status: 'unread' })
    const store = useIssuesStore()
    await store.openDetail(9)
    expect(updateIssueStatus).not.toHaveBeenCalled()
    expect(store.openIssue.status).toBe('unread')
  })
})
