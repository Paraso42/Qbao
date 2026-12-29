// ============================================================
// quiz store — 答题引擎编排（自 legacy quiz-engine/quiz-report 迁移）
// 负责：答题会话状态、答案提交、结算（历史/成就/服务端同步）、
//       大考卷的答题入口、报告数据准备。
// ============================================================
import { defineStore } from 'pinia'
import { computed, reactive } from 'vue'
import { useDataStore } from './data'
import { useUserStore } from './user'
import { useUiStore } from './ui'
import { usePointsStore } from './points'
import { fetchWithAuth } from '../services/api'
import {
  calcStats, syncSingleAnswerToTagMeta, autoUpdateChapterWeakTags,
  rebuildChapterAnswersFromSets
} from '../services/questions'
import { saveQuizHistory } from '../services/history'
import { checkAchievements } from '../services/achievements'
import { normalizeIndexSet } from '../services/utils'

let _lastSyncTime = 0
let _syncPendingTimer = null
let _firstSyncDone = false
let _lifecycleBound = false

export const useQuizStore = defineStore('quiz', () => {
  const data = useDataStore()
  const user = useUserStore()
  const ui = useUiStore()
  const points = usePointsStore()

  const session = reactive({
    modalOpen: false,
    view: 'quiz', // quiz | report
    wrongOnly: false,
    endedFromExam: false
  })

  const activeSet = computed(() => data.getActiveSet())
  const currentQuestion = computed(() => {
    const as = activeSet.value
    if (!as || !as.questions || !as.questions.length) return null
    const idx = Math.max(0, Math.min(as.currentIdx, as.questions.length - 1))
    return as.questions[idx] || null
  })
  const currentAnswer = computed(() => {
    const as = activeSet.value
    if (!as) return undefined
    return as.userAnswers ? as.userAnswers[as.currentIdx] : undefined
  })
  const hasAnswer = computed(() => {
    const a = currentAnswer.value
    return a !== undefined && a !== -1 && a !== null
  })
  const stats = computed(() => calcStats(activeSet.value))

  // 只有服务端原子落下的 AI 轮次才携带 roundId 守卫；手工导入的轮次没有
  // answer_sessions.round_id 绑定，继续沿用旧会话同步语义，避免被误判为旧轮。
  function guardedRoundId(as) {
    const set = as && as._ref
    return (set && set._rid && set.meta && set.meta._source === 'ai_task') ? set._rid : undefined
  }

  // —— 服务端答题会话同步（节流 5s，语义同 legacy） ——
  function syncAnswerToServer(opts) {
    if (!user.isOnline || !user.token) return
    const keepalive = !!(opts && opts.keepalive)
    const now = Date.now()
    if (!_firstSyncDone) {
      _firstSyncDone = true
    } else if (now - _lastSyncTime < 5000) {
      if (_syncPendingTimer) clearTimeout(_syncPendingTimer)
      _syncPendingTimer = setTimeout(() => syncAnswerToServer(opts), 5000 - (now - _lastSyncTime))
      return
    }
    _lastSyncTime = now
    const as = activeSet.value
    if (!as || !as.questions || !as.questions.length) return
    const ch = data.getCh()
    const chapterId = as.setId || (ch ? ch.id : null)
    if (!chapterId) return
    const subj = data.getSubj()
    const subjectId = as.subjectId || (subj ? subj.id : null)
    const statsNow = calcStats(as)
    const syncAnswers = as.userAnswers.map((a) => (a === -1 || a === null) ? undefined : a)
    const answered = syncAnswers.filter((a) => a !== undefined).length
    const syncStatus = (answered >= as.questions.length) ? 'completed' : 'in_progress'
    fetchWithAuth('/quiz/session', {
      method: 'POST',
      keepalive,
      body: JSON.stringify({
        chapterId,
        subjectId,
        setId: as.setId,
        roundId: guardedRoundId(as),
        sessionName: as.setName || (ch ? ch.name : ''),
        questions: as.questions,
        userAnswers: syncAnswers,
        stats: statsNow,
        status: syncStatus
      })
    })
      // 结算（completed）响应带最新余额 → 实时同步积分显示
      .then((res) => (res && res.ok ? res.json().catch(() => null) : null))
      .then((d) => {
        if (d && typeof d.balance === 'number') points.applyBalance(d.balance)
        // 已答全部题目且服务端确认完成 → 标记本轮已结算（供补结算钩子跳过）
        if (syncStatus === 'completed' && d && d.session && as._ref) as._ref._serverCompleted = true
      })
      .catch((e) => console.warn('syncAnswerToServer failed:', e))
  }

  function syncAnswerToServerFinal() {
    if (!user.isOnline || !user.token) return
    if (_syncPendingTimer) { clearTimeout(_syncPendingTimer); _syncPendingTimer = null }
    _lastSyncTime = 0
    _firstSyncDone = false
    const as = activeSet.value
    if (!as || !as.questions || !as.questions.length) return
    const ch = data.getCh()
    const chapterId = as.setId || (ch ? ch.id : null)
    if (!chapterId) return
    const subj = data.getSubj()
    const subjectId = as.subjectId || (subj ? subj.id : null)
    fetchWithAuth('/quiz/session', {
      method: 'POST',
      body: JSON.stringify({
        chapterId,
        subjectId,
        setId: as.setId,
        roundId: guardedRoundId(as),
        sessionName: as.setName || (ch ? ch.name : ''),
        questions: as.questions,
        userAnswers: as.userAnswers,
        stats: calcStats(as),
        status: 'completed'
      })
    })
      // 结算响应带最新余额 → 实时同步积分显示
      .then((res) => (res && res.ok ? res.json().catch(() => null) : null))
      .then((d) => {
        if (d && typeof d.balance === 'number') points.applyBalance(d.balance)
        if (d && d.session && as._ref) as._ref._serverCompleted = true
      })
      .catch((e) => console.warn('syncAnswerToServerFinal failed:', e))
  }

  // 一轮新题刚导入时立即在服务端登记为 in_progress（即使还没开始作答）。
  // 否则多标签页/旧状态实例看不到本轮，服务端的“未做完”守卫也无从判断，
  // 会在上一轮完成后再次创建生成任务，导致同章节重复出题。
  function syncRoundStarted(chapterId, set) {
    if (!user.isOnline || !user.token || !chapterId || !set) return Promise.resolve()
    const ch = data.state.chapters[chapterId]
    const questions = Array.isArray(set.questions) ? set.questions : []
    if (!ch || questions.length === 0) return Promise.resolve()
    // 去重复用到一个已答完的旧 set 时不要把它重新登记成 in_progress
    const hasUnanswered = questions.some((_, i) => {
      const a = Array.isArray(set.userAnswers) ? set.userAnswers[i] : undefined
      return a === undefined || a === null || a === -1
    })
    if (!hasUnanswered) return Promise.resolve()
    let subjectId = null
    const order = Array.isArray(data.state.subjectOrder) ? data.state.subjectOrder : []
    for (let i = 0; i < order.length; i++) {
      const subj = data.state.subjects && data.state.subjects[order[i]]
      if (subj && Array.isArray(subj.chapterIds) && subj.chapterIds.includes(chapterId)) {
        subjectId = order[i]
        break
      }
    }
    const userAnswers = (Array.isArray(set.userAnswers) ? set.userAnswers : [])
      .map((a) => (a === -1 || a === null) ? undefined : a)
    return fetchWithAuth('/quiz/session', {
      method: 'POST',
      body: JSON.stringify({
        chapterId,
        subjectId,
        setId: chapterId,
        sessionName: ch.name || '',
        questions,
        userAnswers,
        stats: calcStats(set),
        status: 'in_progress'
      })
    })
      .then((res) => (res && res.ok ? res.json().catch(() => null) : null))
      .then((d) => {
        if (d && typeof d.balance === 'number') points.applyBalance(d.balance)
      })
      .catch((e) => console.warn('syncRoundStarted failed:', e))
  }

  function flushBeforeUnload() {
    if (_syncPendingTimer) { clearTimeout(_syncPendingTimer); _syncPendingTimer = null }
    _firstSyncDone = true
    _lastSyncTime = 0
    // keepalive：页面销毁期间请求不被浏览器取消，尽力把当前进度/完成态送到服务端
    syncAnswerToServer({ keepalive: true })
  }

  // 本轮题目已全部作答（或用户已点“完成本轮”并留下主动跳过的 -1）
  // 但尚未收到服务端“completed”确认（离线作答、结算请求中断、刷新打断等）
  // → 补发一次最终结算，避免服务端 in_progress 残留导致“开始出题”被 409 锁死；
  // 服务端按增量结算，重复发送幂等。
  let _lastEnsureAt = 0
  function ensureActiveSetCompleted() {
    if (!user.isOnline || !user.token) return
    const as = activeSet.value
    if (!as || !as.questions || !as.questions.length) return
    if (as._ref && as._ref._serverCompleted) return
    const answered = (as.userAnswers || []).filter((a) => a !== undefined && a !== null && a !== -1).length
    const finalizedWithSkips = !!(as._ref && as._ref._finalized)
    if (answered < as.questions.length && !finalizedWithSkips) return
    syncAnswerToServerFinal()
  }

  function bindLifecycle() {
    if (_lifecycleBound) return
    _lifecycleBound = true
    window.addEventListener('beforeunload', flushBeforeUnload)
    // 回到页面/恢复在线：本地已全答完但未收到结算确认 → 自动补结算
    window.addEventListener('online', () => {
      if (Date.now() - _lastEnsureAt < 15000) return
      _lastEnsureAt = Date.now()
      ensureActiveSetCompleted()
    })
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') { flushBeforeUnload(); return }
      if (Date.now() - _lastEnsureAt < 15000) return
      _lastEnsureAt = Date.now()
      ensureActiveSetCompleted()
    })
  }

  // —— 服务端恢复（语义同 legacy restoreQuizFromServer/_restoreOneSession） ——
  async function restoreQuizFromServer(restoreAll) {
    if (!user.isOnline || !user.token) return
    try {
      const sRes = await fetchWithAuth('/quiz/sessions?status=in_progress')
      if (!sRes || !sRes.ok) return
      const sData = await sRes.json()
      const sessions = sData.sessions || []
      if (sessions.length === 0) return
      if (restoreAll) {
        for (const sess of sessions) await restoreOneSession(sess)
      } else {
        const as = activeSet.value
        const ch = data.getCh()
        const chapterId = as ? (as.setId || (ch ? ch.id : null)) : (ch ? ch.id : null)
        if (!chapterId) return
        for (const sess of sessions) {
          if (sess.chapterId === chapterId) { await restoreOneSession(sess); break }
        }
      }
    } catch (e) { console.warn('restoreQuizFromServer failed:', e) }
  }

  async function restoreOneSession(sessionMeta) {
    const dRes = await fetchWithAuth('/quiz/session/' + sessionMeta.id)
    if (!dRes || !dRes.ok) return
    const dData = await dRes.json()
    const srv = dData.session
    if (!srv || !srv.userAnswers || !Array.isArray(srv.userAnswers)) return
    const srvQs = srv.questions || []
    if (srvQs.length === 0) {
      // 空题会话：无实际题目却占着 in_progress，自动清理，避免"有未做完却进不去答题界面"（K3）
      fetchWithAuth('/quiz/session/' + sessionMeta.id, { method: 'DELETE' }).catch(() => {})
      ui.toast('发现空答题会话，已自动清理', 'info')
      return
    }

    const ch = data.state.chapters[sessionMeta.chapterId]
    if (!ch) return
    if (!ch.quizSets) ch.quizSets = []

    let matchingSet = null
    // 优先按稳定轮次 ID 匹配；旧会话没有 roundId 时才退回题干舍入匹配。
    if (srv.roundId) {
      matchingSet = ch.quizSets.find((qs) => qs && qs._rid === srv.roundId) || null
    }
    if (!matchingSet) {
      for (let si = ch.quizSets.length - 1; si >= 0; si--) {
        const qs = ch.quizSets[si]
        if (qs && qs.questions && qs.questions.length === srvQs.length) {
          if (qs.questions[0] && srvQs[0] && qs.questions[0].question === srvQs[0].question) {
            matchingSet = qs
            break
          }
        }
      }
    }

    // 只把进度并入同一轮，绝不在这里改当前轮。新轮由题库同步带来，
    // 章节页/恢复的延迟响应不能把正在作答的界面切回旧轮。
    if (matchingSet) {
      for (let j = 0; j < matchingSet.userAnswers.length && j < srv.userAnswers.length; j++) {
        const srvAns = srv.userAnswers[j]
        if (srvAns !== -1 && srvAns !== null && srvAns !== undefined) {
          const localAns = matchingSet.userAnswers[j]
          if (localAns === undefined || localAns === -1 || localAns === null) matchingSet.userAnswers[j] = srvAns
        }
        if (matchingSet.userAnswers[j] === null) matchingSet.userAnswers[j] = undefined
      }
      data.saveState()
    }
  }

  // —— 答题流程 ——
  function startSession() {
    _firstSyncDone = false
    const ch = data.getCh()
    if (!ch) return
    // 章节入口进入答题时，清掉可能遗留的大考卷指针。data.getActiveSet() 优先返回
    // 考卷；不清会让章节的“开始答题”被旧考卷接管（R2-1）。考卷本身仍保留在
    // generatedExams，可从“大考卷”历史里续答或查看报告。
    if (data.state.currentExamId) {
      data.state.currentExamId = null
      data.saveState()
    }
    session.endedFromExam = false
    if (ch.quizSets && ch.quizSets.length > 0) {
      const qs = data.getCurrentQuizSet()
      if (!qs && ch.currentQuizSetId) {
        ui.toast('当前轮次已不存在，请回到章节页重新选择题目', 'err')
        return
      }
      if (qs && qs.questions && qs.questions.length > 0) {
        const answered = qs.userAnswers ? qs.userAnswers.filter((a) => a !== undefined && a !== null && a !== -1).length : 0
        if (answered >= qs.questions.length && qs.questions.length > 0) { endExam(); return }
        if (answered === 0 && qs.userAnswers) {
          qs.userAnswers = new Array(qs.questions.length).fill(undefined)
          qs.currentIdx = 0
          data.saveState()
        }
        if (answered > 0 && answered < qs.questions.length && qs.userAnswers) {
          for (let j = 0; j < qs.userAnswers.length; j++) {
            if (qs.userAnswers[j] === -1 || qs.userAnswers[j] === null) qs.userAnswers[j] = undefined
          }
          data.saveState()
        }
        // 初始化/重置本轮标签统计
        const s = data.getChStrategy(ch.id)
        if (s) {
          s._roundTagStats = {}
          qs.questions.forEach((q) => {
            if (!q.tag) return
            if (!s._roundTagStats[q.tag]) s._roundTagStats[q.tag] = { correct: 0, wrong: 0, total: 0 }
            s._roundTagStats[q.tag].total++
          })
          if (qs._tagSynced) {
            for (let k = 0; k < qs._tagSynced.length; k++) {
              if (qs.userAnswers[k] === undefined) qs._tagSynced[k] = false
            }
          }
        }
        openQuiz('quiz')
        return
      }
    }
    if (ch.questions && ch.questions.length > 0) { openQuiz('quiz'); return }
    ui.toast('暂无题目', 'info')
  }

  // 标签同步标记必须落在真实 set 上：getActiveSet() 每次都会返回新的包装对象，
  // 若把 _tagSynced 写在包装对象上，结算时拿到的新包装对象看不到标记，会把已计分题再计一次。
  function getTagSyncFlags(as) {
    if (!as || !as._ref) return null
    if (!Array.isArray(as._ref._tagSynced)) as._ref._tagSynced = []
    return as._ref._tagSynced
  }

  function openQuiz(view) {
    session.modalOpen = true
    session.view = view || 'quiz'
  }
  function closeQuiz() {
    session.modalOpen = false
    session.wrongOnly = false
    // 已结束的大考卷：报告关闭后清掉 currentExamId（残留会遮蔽章节轮次的答题上下文）；
    // 未结束的考卷（答到一半关闭）保留以便续答
    if (session.endedFromExam && data.state.currentExamId) {
      data.state.currentExamId = null
      session.endedFromExam = false
      data.saveState()
    }
  }

  // 一次作答落库（含标签统计）。selectOption 与 confirmMultiAnswer 共用，
  // 保证不定项在点「确定」之前绝不会被计入已答/标签/积分同步。
  function commitCurrentAnswer(q, value) {
    const as = activeSet.value
    if (!as) return
    as.userAnswers[as.currentIdx] = value
    const ch = data.getCh()
    if (ch && as._isSet) {
      const tagSynced = getTagSyncFlags(as)
      if (!tagSynced[as.currentIdx]) {
        syncSingleAnswerToTagMeta(data.state, ch.id, q, value)
        tagSynced[as.currentIdx] = true
      }
    }
    data.saveState()
    syncAnswerToServer()
  }

  function selectOption(idx) {
    const as = activeSet.value
    if (!as || (as.userAnswers[as.currentIdx] !== undefined && as.userAnswers[as.currentIdx] !== null)) return
    const q = as.questions[as.currentIdx]
    // 不定项的选择是草稿，必须由 QuizView 的点选/快捷键切换后按「确定」提交。
    if (q && q.type === 'multi') return
    commitCurrentAnswer(q, idx)
    checkAchievements(data.state)
  }

  function submitAnswer(subjectiveText) {
    const as = activeSet.value
    if (!as || !as.questions || !as.questions.length) return
    const q = as.questions[as.currentIdx]
    if (!q || (as.userAnswers[as.currentIdx] !== undefined && as.userAnswers[as.currentIdx] !== null)) return
    if (q.type === 'multi') { confirmMultiAnswer(subjectiveText); return }
    if (q.type === 'term' || q.type === 'short') {
      const text = String(subjectiveText || '').trim()
      if (!text) { ui.toast('请输入答案', 'err'); return }
      as.userAnswers[as.currentIdx] = text
    } else {
      if (as.userAnswers[as.currentIdx] === undefined) { ui.toast('请选择选项', 'err'); return }
    }
    const ch = data.getCh()
    if (ch && as._isSet && as.userAnswers[as.currentIdx] !== undefined && as.userAnswers[as.currentIdx] !== null) {
      const tagSynced = getTagSyncFlags(as)
      if (!tagSynced[as.currentIdx]) {
        syncSingleAnswerToTagMeta(data.state, ch.id, as.questions[as.currentIdx], as.userAnswers[as.currentIdx])
        tagSynced[as.currentIdx] = true
      }
    }
    data.saveState()
    checkAchievements(data.state)
    syncAnswerToServer()
  }

  // 不定项：确认提交草稿（升序去重）。空选择不是「少选」，必须至少选一项。
  function confirmMultiAnswer(selected) {
    const as = activeSet.value
    if (!as || !as.questions || !as.questions.length) return false
    const q = as.questions[as.currentIdx]
    if (!q || q.type !== 'multi') return false
    if (as.userAnswers[as.currentIdx] !== undefined && as.userAnswers[as.currentIdx] !== null) return false
    const chosen = normalizeIndexSet(selected)
    const max = q.options ? q.options.length : 0
    if (chosen.length === 0) { ui.toast('请至少选择一个选项', 'err'); return false }
    if (chosen.some((i) => i >= max)) { ui.toast('选项超出范围', 'err'); return false }
    commitCurrentAnswer(q, chosen)
    checkAchievements(data.state)
    return true
  }

  function nextQuestion() {
    const as = activeSet.value
    if (!as) return
    if (as.currentIdx < as.questions.length - 1) {
      as.setCurrentIdx(as.currentIdx + 1)
      data.saveState()
    }
  }

  function goToQuestion(idx) {
    const as = activeSet.value
    if (!as || idx < 0 || idx >= as.questions.length) return
    as.setCurrentIdx(idx)
    data.saveState()
  }

  function markDontKnow() {
    const as = activeSet.value
    if (!as) return
    const q = as.questions[as.currentIdx]
    if (!q) return
    if (q.type === 'multi') {
      // 空数组是「我已作答但不会」的明确答案：计入作答、判错；不等同于未作答的 undefined。
      if (as.userAnswers[as.currentIdx] !== undefined && as.userAnswers[as.currentIdx] !== null) return
      commitCurrentAnswer(q, [])
      checkAchievements(data.state)
      return
    }
    if (q.type !== 'single' && q.type !== 'judge') return
    let wrongIdx = -1
    if (q.options && Array.isArray(q.options)) {
      for (let i = 0; i < q.options.length; i++) {
        if (i !== q.answer) { wrongIdx = i; break }
      }
    }
    if (wrongIdx === -1) return
    as.userAnswers[as.currentIdx] = wrongIdx
    const ch = data.getCh()
    if (ch && as._isSet) {
      const tagSynced = getTagSyncFlags(as)
      if (!tagSynced[as.currentIdx]) {
        syncSingleAnswerToTagMeta(data.state, ch.id, q, wrongIdx)
        tagSynced[as.currentIdx] = true
      }
    }
    data.saveState()
    syncAnswerToServer()
  }

  function resetQuiz() {
    const as = activeSet.value
    if (!as) return
    as.userAnswers = new Array(as.questions.length).fill(undefined)
    as.setCurrentIdx(0)
    if (as._ref) {
      delete as._ref._finalized
      delete as._ref._serverCompleted
      if (as._isSet) as._ref._tagSynced = []
    }
    data.saveState()
    if (as._isSet) { openQuiz('quiz'); return }
    closeQuiz()
  }

  function finalizeUnanswered(as) {
    if (!as || !as.questions || !as.userAnswers) return
    for (let i = 0; i < as.questions.length; i++) {
      const a = as.userAnswers[i]
      if (a === undefined || a === null) as.userAnswers[i] = -1
    }
  }

  function syncSetAnswersToChapter(ch, as) {
    if (!as._isSet || !ch || !ch.quizSets) return
    // 多端合并后题库可能经过去重（ch.questions 与各轮拼接不同序不同长），
    // 逐位置偏移写入会串题；改为按题干把各轮答案重新对齐到题库
    rebuildChapterAnswersFromSets(ch)
  }

  // v3.36：章节轮次答完不再弹「本轮报告」（查看报告功能已移除，回顾去答题历史）。
  // 大考卷报告流程不受影响（endExamGenerated / openExamReport 保持）。
  function finishSetAndClose() {
    ui.toast('本轮已完成，可在「答题历史」中查看回顾', 'info', 4000)
    closeQuiz()
  }

  function endExam() {
    const as = activeSet.value
    if (!as) return
    // 双击“查看报告/结束”防重：本轮只结算一次，避免重复历史记录/重复请求
    if (isSetFinalized(as)) { finishSetAndClose(); return }
    if (as._isSet) { endQuizSessionForSet(as); return }
    if (as.isExam) { endExamGenerated(); return }
    // 兼容旧数据路径
    autoUpdateChapterWeakTags(data.state, as._ref, as)
    saveQuizHistory(data.state, as)
    checkAchievements(data.state)
    syncAnswerToServerFinal()
    data.saveState()
    session.endedFromExam = false
    markSetFinalized(as)
    finishSetAndClose()
  }

  function isSetFinalized(as) { return !!(as && as._ref && as._ref._finalized) }
  function markSetFinalized(as) { if (as && as._ref) as._ref._finalized = true }

  function endQuizSessionForSet(as) {
    // 检测流式任务是否仍在运行
    const streamStillRunning = (data.state.aiTaskQueue || []).some((t) => t.streamSetRef === as._ref && t.status === 'running')
    const ch = data.getCh()

    if (streamStillRunning) {
      const answeredCopy = { questions: as.questions.slice(), userAnswers: as.userAnswers.slice() }
      finalizeUnanswered(answeredCopy)
      syncSetAnswersToChapter(ch, as)
      saveQuizHistory(data.state, answeredCopy)
      if (answeredCopy.setId) autoUpdateChapterWeakTags(data.state, data.state.chapters[answeredCopy.setId])
      checkAchievements(data.state)
      syncAnswerToServerFinal()
      data.saveState()
      markSetFinalized(as)
      finishSetAndClose()
      return
    }
    syncSetAnswersToChapter(ch, as)
    finalizeUnanswered(as)
    saveQuizHistory(data.state, as)
    if (as.setId) autoUpdateChapterWeakTags(data.state, data.state.chapters[as.setId])
    checkAchievements(data.state)
    syncAnswerToServerFinal()
    data.saveState()
    session.endedFromExam = false
    markSetFinalized(as)
    finishSetAndClose()
  }

  function endExamGenerated() {
    const as = activeSet.value
    if (!as) return
    checkAchievements(data.state)
    syncAnswerToServerFinal()
    // 关键：报告视图的 activeSet 依赖 currentExamId 指向本考卷——
    // 此处若清空，报告会回落到“当前章节的轮次”，出现题目对不上的错报（B1）。
    // 上下文保留到报告关闭时由 closeQuiz 清理。
    session.endedFromExam = true
    data.saveState()
    openQuiz('report')
  }

  // —— 大考卷入口 ——
  function startExam(examId) {
    const ex = data.state.generatedExams[examId]
    if (!ex) return
    data.state.currentExamId = examId
    session.endedFromExam = false
    data.saveState()
    openQuiz('quiz')
  }

  // 已结束考卷的「查看报告」入口：activeSet 指向该考卷并直接进入报告视图
  function openExamReport(examId) {
    const ex = data.state.generatedExams[examId]
    if (!ex) return
    data.state.currentExamId = examId
    session.endedFromExam = true
    data.saveState()
    openQuiz('report')
  }

  return {
    session,
    activeSet, currentQuestion, currentAnswer, hasAnswer, stats,
    openQuiz, closeQuiz,
    startSession, selectOption, submitAnswer, confirmMultiAnswer, nextQuestion, goToQuestion,
    markDontKnow, resetQuiz, endExam,
    startExam, openExamReport,
    restoreQuizFromServer, syncAnswerToServer, syncAnswerToServerFinal, syncRoundStarted,
    ensureActiveSetCompleted,
    bindLifecycle
  }
})