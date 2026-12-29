// ============================================================
// sharedQuiz store — 聊天题包的作答、进度保存与导入
// 题包作答独立于章节：不改章节统计/历史，只有用户主动「导入」才进题库。
// ============================================================
import { defineStore } from 'pinia'
import { reactive } from 'vue'
import { useChatStore } from './chat'
import { useDataStore } from './data'
import { useUiStore } from './ui'
import { saveQuizAttempt } from '../services/chatApi'
import { isQuizPackMessage, quizPackTitleOf } from '../services/quizPack'

function isAnswered(answer) {
  return answer !== undefined && answer !== null && answer !== -1
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value))
}

export const useSharedQuizStore = defineStore('sharedQuiz', () => {
  const chat = useChatStore()
  const data = useDataStore()
  const ui = useUiStore()

  const session = reactive({
    open: false,
    mode: 'quiz', // quiz：作答；review：查看结果
    messageId: null,
    roomId: null,
    title: '',
    fromUserName: '',
    fromUserId: null,
    questions: [],
    userAnswers: [],
    currentIdx: 0,
    status: '',
    attempt: null,
    saving: false,
    savedAt: 0,
    saveFailed: false
  })

  const importState = reactive({
    open: false,
    messageId: null,
    title: '',
    questions: [],
    attempt: null
  })

  let dirty = false
  let inFlight = null
  let pendingStatus = null

  function resetSaveState() {
    dirty = false
    inFlight = null
    pendingStatus = null
    session.saving = false
    session.savedAt = 0
    session.saveFailed = false
  }

  function snapshotPayload() {
    return {
      user_answers: session.userAnswers.map((a) => (a === undefined ? null : a)),
      current_idx: session.currentIdx,
      status: pendingStatus || session.status || 'in_progress'
    }
  }

  function applyAttempt(attempt) {
    if (!attempt) return
    session.attempt = attempt
    if (attempt.status) session.status = attempt.status
    if (attempt.status === 'completed') pendingStatus = null
    chat.applyQuizAttempt(session.messageId, attempt)
  }

  // 串行保存：避免连续答题时旧请求后返回、把新进度覆盖掉。
  function queueSave(statusOverride) {
    if (!session.open || !session.messageId) return Promise.resolve(false)
    if (statusOverride) pendingStatus = statusOverride
    dirty = true
    if (inFlight) return inFlight

    session.saving = true
    inFlight = (async () => {
      let ok = true
      while (dirty) {
        dirty = false
        const payload = snapshotPayload()
        try {
          const attempt = await saveQuizAttempt(session.messageId, payload)
          applyAttempt(attempt)
          session.savedAt = Date.now()
          session.saveFailed = false
        } catch {
          ok = false
          session.saveFailed = true
          pendingStatus = null
          ui.toast('保存答题进度失败，请稍后重试', 'err')
          break
        }
      }
      return ok
    })().finally(() => {
      inFlight = null
      session.saving = false
    })
    return inFlight
  }

  function openPack(message) {
    if (!isQuizPackMessage(message)) return
    const qd = message.quiz_data || {}
    const qs = Array.isArray(qd.questions) ? qd.questions.slice() : []
    const attempt = message.quiz_attempt || null
    session.open = true
    session.mode = attempt && attempt.status === 'completed' ? 'review' : 'quiz'
    session.messageId = message.id
    session.roomId = message.room_id || chat.openRoomId
    session.title = quizPackTitleOf(message)
    session.fromUserName = qd.fromUserName || message.sender_name || '好友'
    session.fromUserId = qd.fromUserId || message.user_id || null
    session.questions = qs
    session.userAnswers = new Array(qs.length).fill(undefined)
    if (attempt && Array.isArray(attempt.user_answers)) {
      for (let i = 0; i < Math.min(attempt.user_answers.length, qs.length); i++) {
        const value = attempt.user_answers[i]
        session.userAnswers[i] = value === null ? undefined : value
      }
    }
    const lastIdx = Math.max(0, qs.length - 1)
    session.currentIdx = Math.min(lastIdx, Math.max(0, Number(attempt && attempt.current_idx) || 0))
    session.status = (attempt && attempt.status) || ''
    session.attempt = attempt
    resetSaveState()
    // resetSaveState 会清掉 attempt 状态以外的 UI 标记，重新挂上当前 attempt。
    session.attempt = attempt
    session.status = (attempt && attempt.status) || ''
  }

  function setAnswer(index, value) {
    if (index < 0 || index >= session.questions.length) return
    if (session.mode !== 'quiz') return
    session.userAnswers[index] = value
    queueSave()
  }

  function goTo(index) {
    if (index < 0 || index >= session.questions.length) return
    if (session.currentIdx === index) return
    session.currentIdx = index
    if (session.mode === 'quiz') queueSave()
  }

  function hasAnyAnswer() {
    return session.userAnswers.some((a) => isAnswered(a))
  }

  async function finishPack() {
    if (session.mode !== 'quiz') return false
    if (!session.questions.length) return false
    if (!session.questions.every((q, i) => isAnswered(session.userAnswers[i]))) {
      ui.toast('还有题目未作答', 'info')
      return false
    }
    const ok = await queueSave('completed')
    if (!ok) return false
    session.mode = 'review'
    return true
  }

  async function closePack() {
    if (session.open && session.mode === 'quiz' && session.messageId && (session.attempt || hasAnyAnswer())) {
      await queueSave()
    }
    session.open = false
  }

  function openImport(message) {
    if (!isQuizPackMessage(message)) return
    if (session.open) session.open = false
    const qd = message.quiz_data || {}
    importState.open = true
    importState.messageId = message.id
    importState.title = quizPackTitleOf(message)
    importState.questions = Array.isArray(qd.questions) ? qd.questions.slice() : []
    importState.attempt = message.quiz_attempt || null
  }

  function closeImport() {
    importState.open = false
  }

  // 导入后沿用答题进度：已完成的题包导入后就是已完成轮次；未完成则保留断点。
  function importToChapter(chapterId) {
    const ch = data.state.chapters && data.state.chapters[chapterId]
    if (!ch) {
      ui.toast('目标章节不存在', 'err')
      return false
    }
    if (!importState.questions.length) return false
    const wasCount = (ch.quizSets || []).length
    const set = data.createQuizSetForChapter(cloneJson(importState.questions), chapterId)
    if (!set) return false
    const created = ((ch.quizSets || []).length > wasCount)
    const attempt = importState.attempt
    const localHasAnswers = !!(set.userAnswers && set.userAnswers.some((a) => isAnswered(a)))

    if (created) set.title = importState.title
    else if (!set.title) set.title = importState.title

    if (attempt && Array.isArray(attempt.user_answers) && !localHasAnswers) {
      const answers = new Array(set.questions.length).fill(undefined)
      for (let i = 0; i < Math.min(answers.length, attempt.user_answers.length); i++) {
        const v = attempt.user_answers[i]
        answers[i] = v === null ? undefined : v
      }
      set.userAnswers = answers
      set.currentIdx = Math.min(
        Math.max(0, set.questions.length - 1),
        Math.max(0, Number(attempt.current_idx) || 0)
      )
      if (attempt.status === 'completed') set._finalized = true
    }
    data.saveState()
    importState.open = false
    ui.toast('已导入到「' + ch.name + '」' + (created ? '' : '（本轮已存在）'), 'ok')
    return true
  }

  return {
    session,
    importState,
    openPack,
    setAnswer,
    goTo,
    finishPack,
    closePack,
    openImport,
    closeImport,
    importToChapter
  }
})
