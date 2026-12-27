// ============================================================
// aiServerTasks.js — 服务端 AI 任务控制器
// 服务端拥有任务与题库轮次；客户端只查询状态和取消，不再导入任务结果。
// ============================================================
import { ref } from 'vue'
import { listAiServerTasks, cancelAiServerTask } from './aiApi'

const SERVER_POLL_MS = 8000

export function createServerTaskController({ user, ui }) {
  const serverTasks = ref([])
  const serverTasksLoading = ref(false)
  const serverPollTimer = ref(null)
  const queueDialogOpen = ref(false)

  async function refreshServerTasks() {
    if (!user.isOnline || !user.token) return serverTasks.value
    serverTasksLoading.value = true
    try {
      serverTasks.value = await listAiServerTasks(50)
      if (hasActiveServerTasks()) startServerTaskPolling()
      else if (!queueDialogOpen.value) stopServerTaskPolling()
    } catch (e) {
      console.warn('[ai] refreshServerTasks failed:', e.message)
    } finally {
      serverTasksLoading.value = false
    }
    return serverTasks.value
  }

  function hasActiveServerTasks() {
    return (serverTasks.value || []).some((st) => st.status === 'queued' || st.status === 'running')
  }

  async function pollServerTasksOnce() {
    // 后台标签页不轮询；回到前台时由弹窗/章节页的刷新或题库同步补一次。
    if (typeof document !== 'undefined' && document.hidden) return
    await refreshServerTasks()
    if (!hasActiveServerTasks() && !queueDialogOpen.value) stopServerTaskPolling()
  }

  function startServerTaskPolling() {
    if (serverPollTimer.value) return
    serverPollTimer.value = setInterval(pollServerTasksOnce, SERVER_POLL_MS)
    if (serverPollTimer.value && typeof serverPollTimer.value.unref === 'function') {
      serverPollTimer.value.unref()
    }
  }

  function stopServerTaskPolling() {
    if (serverPollTimer.value) clearInterval(serverPollTimer.value)
    serverPollTimer.value = null
  }

  async function cancelServerTask(taskId) {
    try {
      await cancelAiServerTask(taskId)
      await refreshServerTasks()
      ui.toast('已取消出题任务', 'info')
    } catch (e) {
      ui.toast(e.message, 'err')
    }
  }

  function openQueueDialog() {
    queueDialogOpen.value = true
    refreshServerTasks()
    startServerTaskPolling()
  }

  function closeQueueDialog() {
    queueDialogOpen.value = false
    if (!hasActiveServerTasks()) stopServerTaskPolling()
  }

  return {
    serverTasks, serverTasksLoading, serverPollTimer, queueDialogOpen,
    refreshServerTasks, hasActiveServerTasks, pollServerTasksOnce,
    startServerTaskPolling, stopServerTaskPolling,
    cancelServerTask, openQueueDialog, closeQueueDialog,
  }
}
