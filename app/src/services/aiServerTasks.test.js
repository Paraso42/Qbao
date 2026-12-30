// aiServerTasks 服务端任务控制器：只查询/取消，不再导入或回写本地任务。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('../services/aiApi', () => ({
  listAiServerTasks: vi.fn(async () => []),
  cancelAiServerTask: vi.fn(async () => ({ ok: true })),
}))

import { createServerTaskController } from './aiServerTasks'
import { listAiServerTasks, cancelAiServerTask } from './aiApi'

function makeLocalStorageStub() {
  const map = new Map()
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)) },
    removeItem: (k) => { map.delete(k) },
    _map: map,
  }
}

describe('aiServerTasks 服务端任务控制器', () => {
  let ctl
  let ui
  let storage
  const user = { isOnline: true, token: 't', userId: 7 }
  const data = { state: { chapters: { c1: { id: 'c1', name: '干细胞' } } } }
  const makeController = (uiStub = ui) => createServerTaskController({ user, ui: uiStub, data })

  beforeEach(() => {
    vi.clearAllMocks()
    storage = makeLocalStorageStub()
    vi.stubGlobal('localStorage', storage)
    ui = { toast: vi.fn() }
    ctl = makeController()
  })
  afterEach(() => {
    ctl.stopServerTaskPolling()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('刷新保留完成/失败历史，并暴露给界面；没有导入方法', async () => {
    listAiServerTasks.mockResolvedValue([
      { id: 'st_completed_1', chapterId: 'c1', status: 'completed', resultRoundId: 'r_1', result: { questionCount: 5 } },
      { id: 'st_failed_1', chapterId: 'c1', status: 'failed', error: 'boom' },
      { id: 'st_active_1', chapterId: 'c1', status: 'queued' },
    ])
    await ctl.refreshServerTasks()
    expect(ctl.serverTasks.value.map((t) => t.id)).toEqual(['st_completed_1', 'st_failed_1', 'st_active_1'])
    expect(ctl.importServerTaskResult).toBeUndefined()
    expect(ctl.isServerTaskImported).toBeUndefined()
    expect(ctl.unreadFailureIds.value).toEqual(['st_failed_1'])
  })

  it('存在进行中任务才启动轮询，全部完成后停止', async () => {
    vi.useFakeTimers()
    listAiServerTasks.mockResolvedValue([{ id: 'st1', chapterId: 'c1', status: 'running' }])
    await ctl.refreshServerTasks()
    expect(ctl.hasActiveServerTasks()).toBe(true)
    expect(ctl.serverPollTimer.value).toBeTruthy()

    listAiServerTasks.mockResolvedValue([{ id: 'st1', chapterId: 'c1', status: 'completed' }])
    await ctl.pollServerTasksOnce()
    expect(ctl.hasActiveServerTasks()).toBe(false)
    expect(ctl.serverPollTimer.value).toBeNull()
  })

  it('取消成功只提示并刷新，不创建任何本地任务/题目', async () => {
    listAiServerTasks.mockResolvedValue([{ id: 'st1', chapterId: 'c1', status: 'canceled' }])
    await ctl.cancelServerTask('st1')
    expect(cancelAiServerTask).toHaveBeenCalledWith('st1')
    expect(listAiServerTasks).toHaveBeenCalled()
    expect(ui.toast).toHaveBeenCalledWith('已取消出题任务', 'info')
  })

  it('首次加载的历史失败只保留未读入口，不重复弹 toast', async () => {
    listAiServerTasks.mockResolvedValue([
      { id: 'st_failed_old', chapterId: 'c1', status: 'failed', error: '旧的失败' },
    ])
    await ctl.refreshServerTasks()
    await ctl.refreshServerTasks()
    expect(ctl.unreadFailureIds.value).toEqual(['st_failed_old'])
    expect(ui.toast).not.toHaveBeenCalled()
  })

  it('首次加载已有的完成历史不弹提醒', async () => {
    listAiServerTasks.mockResolvedValue([
      { id: 'st_done_old', chapterId: 'c1', status: 'completed', resultRoundId: 'r_1', result: { questionCount: 5 } },
    ])
    await ctl.refreshServerTasks()
    await ctl.refreshServerTasks()
    expect(ui.toast).not.toHaveBeenCalled()
  })

  it('任务由进行中变为失败时弹出明显提示并保留未读入口', async () => {
    listAiServerTasks.mockResolvedValue([{ id: 'st1', chapterId: 'c1', status: 'running' }])
    await ctl.refreshServerTasks()
    expect(ui.toast).not.toHaveBeenCalled()

    listAiServerTasks.mockResolvedValue([{
      id: 'st1',
      chapterId: 'c1',
      status: 'failed',
      error: 'ChatECNU 服务暂时不可用（HTTP 503），请稍后重试。',
    }])
    await ctl.pollServerTasksOnce()

    expect(ctl.unreadFailureIds.value).toEqual(['st1'])
    expect(ui.toast).toHaveBeenCalledWith(
      expect.stringContaining('出题失败：「干细胞」'),
      'err',
      12000
    )
    expect(ui.toast.mock.calls[0][0]).toContain('ChatECNU 服务暂时不可用（HTTP 503）')
  })

  it('任务由进行中变为完成时只提醒一次', async () => {
    listAiServerTasks.mockResolvedValue([{ id: 'st1', chapterId: 'c1', status: 'running' }])
    await ctl.refreshServerTasks()
    expect(ui.toast).not.toHaveBeenCalled()

    listAiServerTasks.mockResolvedValue([{
      id: 'st1',
      chapterId: 'c1',
      status: 'completed',
      resultRoundId: 'r_1',
      result: { questionCount: 5 },
    }])
    await ctl.pollServerTasksOnce()
    expect(ui.toast).toHaveBeenCalledWith('出题完成：「干细胞」 · 生成 5 题', 'ok', 8000)

    await ctl.refreshServerTasks()
    expect(ui.toast).toHaveBeenCalledTimes(1)
  })

  it('打开任务列表即视为已读，清除未读入口并持久化到账号本地存储', async () => {
    listAiServerTasks.mockResolvedValue([
      { id: 'st_failed_1', chapterId: 'c1', status: 'failed', error: 'ChatECNU 服务暂时不可用（HTTP 503），请稍后重试。' },
    ])
    await ctl.refreshServerTasks()
    expect(ctl.unreadFailureIds.value).toEqual(['st_failed_1'])

    await ctl.openQueueDialog()
    expect(ctl.unreadFailureIds.value).toEqual([])
    expect(ui.toast).not.toHaveBeenCalled()
    ctl.closeQueueDialog()

    const saved = JSON.parse(storage.getItem('qbao_ai_task_fail_seen_v1_u_7'))
    expect(saved).toContain('st_failed_1')

    const secondUi = { toast: vi.fn() }
    const secondCtl = makeController(secondUi)
    await secondCtl.refreshServerTasks()
    expect(secondCtl.unreadFailureIds.value).toEqual([])
    expect(secondUi.toast).not.toHaveBeenCalled()
    secondCtl.stopServerTaskPolling()
  })
})
