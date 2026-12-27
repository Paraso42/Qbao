// aiServerTasks 服务端任务控制器：只查询/取消，不再导入或回写本地任务。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('../services/aiApi', () => ({
  listAiServerTasks: vi.fn(async () => []),
  cancelAiServerTask: vi.fn(async () => ({ ok: true })),
}))

import { createServerTaskController } from './aiServerTasks'
import { listAiServerTasks, cancelAiServerTask } from './aiApi'

describe('aiServerTasks 服务端任务控制器', () => {
  let ctl
  let ui

  beforeEach(() => {
    vi.clearAllMocks()
    ui = { toast: vi.fn() }
    ctl = createServerTaskController({ user: { isOnline: true, token: 't' }, ui })
  })
  afterEach(() => {
    ctl.stopServerTaskPolling()
    vi.useRealTimers()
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
})
