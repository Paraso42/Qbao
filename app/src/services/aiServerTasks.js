// ============================================================
// aiServerTasks.js — 服务端 AI 任务控制器
// 服务端拥有任务与题库轮次；客户端只查询状态和取消，不再导入任务结果。
// ============================================================
import { ref } from 'vue'
import { listAiServerTasks, cancelAiServerTask } from './aiApi'

const SERVER_POLL_MS = 8000
// 失败提醒按账号保存在浏览器本地：任务失败后，顶栏/侧栏的红色入口会一直保留，
// 直到用户打开「出题任务」查看失败原因。账号切换由页面重建隔离，不跨账号。
const SEEN_FAILURE_KEY_PREFIX = 'qbao_ai_task_fail_seen_v1'
const MAX_SEEN_FAILURES = 200

function failureStorageKey(user) {
  const uid = (user && (user.userId || (user.user && user.user.id))) || ''
  return uid ? SEEN_FAILURE_KEY_PREFIX + '_u_' + uid : ''
}

function readSeenFailures(storageKey) {
  if (!storageKey || typeof localStorage === 'undefined') return new Set()
  try {
    const raw = localStorage.getItem(storageKey)
    const list = raw ? JSON.parse(raw) : []
    return new Set(Array.isArray(list) ? list.map((id) => String(id)) : [])
  } catch (e) {
    return new Set()
  }
}

function taskId(task) {
  return task && task.id !== undefined && task.id !== null ? String(task.id) : ''
}

export function createServerTaskController({ user, ui, data }) {
  const serverTasks = ref([])
  const serverTasksLoading = ref(false)
  const serverPollTimer = ref(null)
  const queueDialogOpen = ref(false)
  const unreadFailureIds = ref([])
  let seenFailures = null
  let seenFailuresKey = ''
  let initialRefreshDone = false
  // 本次运行中已经弹过 toast 的失败任务，避免每 8 秒轮询重复打扰。
  const notifiedFailures = new Set()
  // 完成提醒同样只弹一次；首次加载的既有完成任务只入表，不再提醒。
  const notifiedCompletions = new Set()

  function seenSet() {
    const key = failureStorageKey(user)
    if (!seenFailures || key !== seenFailuresKey) {
      seenFailures = readSeenFailures(key)
      seenFailuresKey = key
    }
    return seenFailures
  }

  function persistSeen() {
    if (!seenFailuresKey || typeof localStorage === 'undefined') return
    try {
      const ids = Array.from(seenSet())
      while (ids.length > MAX_SEEN_FAILURES) {
        const dropped = ids.shift()
        seenFailures.delete(dropped)
      }
      localStorage.setItem(seenFailuresKey, JSON.stringify(ids))
    } catch (e) { /* 本地存储受限时仍保留本次运行内的已读状态 */ }
  }

  function chapterName(task) {
    const chapters = data && data.state && data.state.chapters
    const ch = chapters && chapters[task.chapterId]
    return ch && ch.name ? '「' + ch.name + '」' : '章节 #' + task.chapterId
  }

  function acknowledgeFailedTasks() {
    const seen = seenSet()
    let changed = false
    for (const task of serverTasks.value || []) {
      if (task && task.status === 'failed') {
        const id = taskId(task)
        if (id && !seen.has(id)) {
          seen.add(id)
          changed = true
        }
      }
    }
    if (changed) persistSeen()
    unreadFailureIds.value = []
  }

  function syncTaskAlerts() {
    const tasks = serverTasks.value || []
    // 任务列表打开时，失败原因已在列表中，视为已读；新失败不重复弹 toast。
    if (queueDialogOpen.value) acknowledgeFailedTasks()
    const failed = tasks.filter((task) => task && task.status === 'failed')
    const seen = seenSet()
    const unread = failed.filter((task) => {
      const id = taskId(task)
      return id && !seen.has(id)
    })
    unreadFailureIds.value = unread.map(taskId)

    const fresh = unread.filter((task) => !notifiedFailures.has(taskId(task)))
    for (const task of fresh) notifiedFailures.add(taskId(task))
    // 首次加载只保留红色入口，不在用户刚打开应用时弹出一串历史失败；
    // 当前页面的章节失败提示仍会展示。
    if (initialRefreshDone && !queueDialogOpen.value && fresh.length > 0) {
      const newest = fresh[0]
      const reason = newest.error || '服务端未提供具体原因'
      if (fresh.length === 1) {
        ui.toast('出题失败：' + chapterName(newest) + ' · ' + reason, 'err', 12000)
      } else {
        ui.toast('有 ' + fresh.length + ' 个出题任务失败，最近：' + chapterName(newest) + ' · ' + reason, 'err', 12000)
      }
    }

    const freshCompleted = tasks.filter((task) => task && task.status === 'completed' && taskId(task) && !notifiedCompletions.has(taskId(task)))
    for (const task of tasks) {
      if (task && task.status === 'completed' && taskId(task)) notifiedCompletions.add(taskId(task))
    }
    if (initialRefreshDone && !queueDialogOpen.value && freshCompleted.length > 0) {
      const newest = freshCompleted[0]
      const count = (newest.result && newest.result.questionCount) || 0
      const tail = count ? ' · 生成 ' + count + ' 题' : ''
      if (freshCompleted.length === 1) {
        ui.toast('出题完成：' + chapterName(newest) + tail, 'ok', 8000)
      } else {
        ui.toast('有 ' + freshCompleted.length + ' 个出题任务完成，最近：' + chapterName(newest) + tail, 'ok', 8000)
      }
    }

  }

  async function refreshServerTasks() {
    if (!user.isOnline || !user.token) return serverTasks.value
    serverTasksLoading.value = true
    try {
      serverTasks.value = await listAiServerTasks(50)
      syncTaskAlerts()
      initialRefreshDone = true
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
    startServerTaskPolling()
    return refreshServerTasks()
  }

  function closeQueueDialog() {
    queueDialogOpen.value = false
    if (!hasActiveServerTasks()) stopServerTaskPolling()
  }

  return {
    serverTasks, serverTasksLoading, serverPollTimer, queueDialogOpen, unreadFailureIds,
    refreshServerTasks, hasActiveServerTasks, pollServerTasksOnce,
    startServerTaskPolling, stopServerTaskPolling,
    cancelServerTask, openQueueDialog, closeQueueDialog,
  }
}
