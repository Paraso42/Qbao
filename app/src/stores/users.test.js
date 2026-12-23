// P1.4 users store 核心流转单测（文件池过滤/公告保存/备份历史上限）
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('../services/usersApi', () => ({
  getUsers: vi.fn(async () => ({ users: [], total: 0 })),
  getUsersStats: vi.fn(async () => null),
  updateUser: vi.fn(async () => ({ ok: true })),
  getUser: vi.fn(async () => ({})),
  setUserBan: vi.fn(async () => ({})),
  getAllNotices: vi.fn(async () => []),
  createNotice: vi.fn(async () => ({ ok: true })),
  updateNotice: vi.fn(async () => ({ ok: true })),
  toggleNotice: vi.fn(async () => ({})),
  deleteNotice: vi.fn(async () => ({})),
  reauth: vi.fn(async () => ({ ok: true })),
  getUsersApi: undefined,
}))
vi.mock('../services/filesApi', () => ({
  listFiles: vi.fn(async () => ({ files: [] })),
  uploadFile: vi.fn(async () => ({ ok: true })),
  assignFile: vi.fn(async () => ({ file: {} })),
  unassignFile: vi.fn(async () => ({})),
  unassignFileFromChapter: vi.fn(async () => ({})),
  getFileUsage: vi.fn(async () => ({ usedBytes: 0, limitBytes: 500 * 1024 * 1024, remainingBytes: 500 * 1024 * 1024, fileCount: 0 })),
  deleteFile: vi.fn(async () => ({})),
  extendFile: vi.fn(async () => ({})),
  uploadAvatar: vi.fn(async () => ({ user: {} })),
}))
vi.mock('../services/api', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual }
})
import { useUsersStore } from './users'
import { useUiStore } from './ui'
import * as filesApi from '../services/filesApi'
import * as usersApi from '../services/usersApi'

function makeLocalStorageStub(seed = {}) {
  const map = new Map(Object.entries(seed))
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)) },
    removeItem: (k) => { map.delete(k) },
    _map: map,
  }
}

function fakeFile(name, size) { return { name, size } }

describe('users store 核心流转 (P1.4)', () => {
  let storage
  beforeEach(() => {
    storage = makeLocalStorageStub({
      qbao_token: 'tok',
      qbao_user: JSON.stringify({ id: 'u1', username: 'alice', displayName: 'Alice', role: 'admin' }),
    })
    globalThis.localStorage = storage
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })
  afterEach(() => { delete globalThis.localStorage })

  it('loadFiles 会加载账号级用量；剩余空间不足时上传前跳过', async () => {
    const users = useUsersStore()
    const ui = useUiStore()
    filesApi.getFileUsage.mockResolvedValueOnce({
      usedBytes: 499 * 1024 * 1024,
      limitBytes: 500 * 1024 * 1024,
      remainingBytes: 1 * 1024 * 1024,
      fileCount: 1,
    })
    await users.loadFiles()
    expect(users.fileUsage.usedBytes).toBe(499 * 1024 * 1024)
    const res = await users.uploadFiles([fakeFile('new.pdf', 2 * 1024 * 1024)])
    expect(res).toEqual({ success: 0, fail: 1 })
    expect(filesApi.uploadFile).not.toHaveBeenCalled()
    expect(ui.toasts.some((t) => t.message.includes('剩余空间'))).toBe(true)
  })

  it('unassignFileFromChapter 调用单章节接口后重新载入文件列表', async () => {
    const users = useUsersStore()
    await users.unassignFileFromChapter(7, 'ch1')
    expect(filesApi.unassignFileFromChapter).toHaveBeenCalledWith(7, 'ch1')
    expect(filesApi.listFiles).toHaveBeenCalled()
  })

  it('uploadFiles：类型/大小白名单过滤，非法文件跳过不调上传', async () => {
    const users = useUsersStore()
    const ui = useUiStore()
    const res = await users.uploadFiles([
      fakeFile('evil.exe', 1024),
      fakeFile('big.pdf', 30 * 1024 * 1024),
      fakeFile('notes.md', 2048),
    ])
    expect(res).toEqual({ success: 1, fail: 2 })
    expect(filesApi.uploadFile).toHaveBeenCalledTimes(1)
    const uploaded = filesApi.uploadFile.mock.calls[0][0]
    expect(uploaded.name).toBe('notes.md')
    // 两条错误提示（类型不支持 + 超 20MB）
    const errs = ui.toasts.filter((t) => t.type === 'err').map((t) => t.message)
    expect(errs.some((m) => m.includes('类型不支持'))).toBe(true)
    expect(errs.some((m) => m.includes('超过 20MB'))).toBe(true)
  })

  it('saveNotice：duration 下限 2000ms，link/expire_at 附带；无 id 走创建', async () => {
    const users = useUsersStore()
    const ok = await users.saveNotice({ content: '系统维护', type: 'notice', durationSeconds: 0.3 })
    expect(ok).toBe(true)
    expect(usersApi.createNotice).toHaveBeenCalledWith({
      content: '系统维护', type: 'notice', duration: 2000,
    })
    const ok2 = await users.saveNotice({ id: 'n1', content: '更新', type: 'update', durationSeconds: 4.5, link: 'https://x.example', expire_at: '2099-01-01' })
    expect(ok2).toBe(true)
    expect(usersApi.updateNotice).toHaveBeenCalledWith('n1', {
      content: '更新', type: 'update', duration: 4500, link: 'https://x.example', expire_at: '2099-01-01',
    })
  })

  it('敏感管理操作遇到 reauth_required：验证当前密码后只重试一次，成功后刷新', async () => {
    const users = useUsersStore()
    const ui = useUiStore()
    const err = Object.assign(new Error('需要重新验证'), { code: 'reauth_required' })
    usersApi.setUserBan.mockRejectedValueOnce(err).mockResolvedValueOnce({ ok: true, message: '已封禁' })
    ui.openConfirm = vi.fn(async () => true)
    ui.openPrompt = vi.fn(async () => 'Current-Pass-12345')
    usersApi.reauth.mockResolvedValueOnce({ ok: true })
    const ok = await users.toggleBan({ id: 7, role: 'user', isBanned: false, displayName: 'Bob' })
    expect(ok).toBe(true)
    expect(ui.openPrompt).toHaveBeenCalledTimes(1)
    expect(usersApi.reauth).toHaveBeenCalledWith('Current-Pass-12345')
    expect(usersApi.setUserBan).toHaveBeenCalledTimes(2)
    expect(usersApi.setUserBan).toHaveBeenLastCalledWith(7, true)
  })

  it('取消重新验证时不再重试敏感操作', async () => {
    const users = useUsersStore()
    const ui = useUiStore()
    usersApi.setUserBan.mockRejectedValueOnce(Object.assign(new Error('需要重新验证'), { code: 'reauth_required' }))
    ui.openConfirm = vi.fn(async () => true)
    ui.openPrompt = vi.fn(async () => null)
    const ok = await users.toggleBan({ id: 7, role: 'user', isBanned: false, displayName: 'Bob' })
    expect(ok).toBe(false)
    expect(usersApi.setUserBan).toHaveBeenCalledTimes(1)
    expect(usersApi.reauth).not.toHaveBeenCalled()
  })

  it('restoreFromText：migrate 后整体回档并修正当前科目/章节指针', () => {
    const users = useUsersStore()
    const state = {
      subjects: { s1: { id: 's1', name: '科目', chapterIds: ['c1'], collapsed: false } },
      chapters: { c1: { id: 'c1', name: '章', strategy: null } },
      currentSubjectId: null,
      currentChapterId: null,
      history: [],
    }
    const res = users.restoreFromText(JSON.stringify({ backupVersion: 8, state }))
    expect(res.ok).toBe(true)
    // 通过重新读 localStorage 骨架验证回档已落盘（seed 登录态 → 账号专属键）
    const saved = JSON.parse(storage.getItem('quizEngineState_cloud_u1'))
    expect(saved.subjects.s1.name).toBe('科目')
    expect(saved.currentSubjectId).toBe('s1')
  })

  it('restoreFromText：非法备份报错不落盘', () => {
    const users = useUsersStore()
    const res = users.restoreFromText('{"foo":1}')
    expect(res.ok).toBe(false)
    expect(res.error).toBeTruthy()
    expect(storage.getItem('quizEngineState_v7')).toBeNull()
  })
})
