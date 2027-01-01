// 题目工具：id/忽略/统计/标签重分类（自 legacy quiz-engine/ai-workflow 抽取）
import { isObjType, getCi, getAnswerResult } from './utils'
import { getChStrategy } from './persistence'
import { reconcileLowAccuracyTagCategories } from './tagClassification'

export function simpleHash(str) {
  let h = 0
  for (let i = 0; i < str.length; i++) h = ((h << 5) - h + str.charCodeAt(i)) | 0
  return h.toString(36)
}

export function getQuestionId(chId, q) { return chId + ':' + simpleHash((q.question || '')) }

export function isQuestionIgnored(state, chId, q) {
  return state.ignoredQuestions && state.ignoredQuestions.includes(getQuestionId(chId, q))
}

// 题目在某一具体轮次/题库条目中的作答状态；未作答或跳过的题不参与正确/错误标记。
export function questionAnswerState(q, ans) {
  const answered = ans !== undefined && ans !== null && ans !== -1
  return { userAnswer: ans, ci: answered ? getCi(q, ans) : undefined }
}

export function calcStats(as) {
  if (!as || !as.questions) return { total: 0, answered: 0, objCorrect: 0, partialCount: 0, objTotal: 0, wrongCount: 0, subjCount: 0 }
  let total = as.questions.length, answered = 0, objCorrect = 0, partialCount = 0, objTotal = 0, wrongCount = 0, subjCount = 0
  as.questions.forEach((q, i) => {
    const ans = as.userAnswers && as.userAnswers[i]
    const real = ans !== undefined && ans !== null && ans !== -1
    if (real) answered++
    if (isObjType(q.type)) {
      objTotal++
      if (real) {
        const result = getAnswerResult(q, ans)
        if (result === 'correct') objCorrect++
        else if (result === 'partial') partialCount++
        else if (result === 'wrong') wrongCount++
      }
    } else {
      if (real) subjCount++
    }
  })
  return { total, answered, objCorrect, partialCount, objTotal, wrongCount, subjCount }
}

export function calcChapterStats(state, chapterId) {
  const result = { total: 0, answered: 0, objCorrect: 0, partialCount: 0, objTotal: 0, wrongCount: 0, subjCount: 0, completedSets: 0 }
  const ch = state.chapters[chapterId]
  if (!ch || !ch.quizSets) return result
  ch.quizSets.forEach(function (set) {
    const stats = calcStats(set)
    if (stats.answered >= stats.total && stats.total > 0) {
      result.total += stats.total
      result.answered += stats.answered
      result.objCorrect += stats.objCorrect
      result.partialCount += stats.partialCount
      result.objTotal += stats.objTotal
      result.wrongCount += stats.wrongCount
      result.subjCount += stats.subjCount
      result.completedSets++
    }
  })
  return result
}

// 基于本轮统计重新分类标签，同时保留不在本轮中的历史标签。
// 阈值分类直接写回标签数组：低正确率标签只在新题池，不再借道复习池。
export function reclassifyTagsByRound(s, thresholdValue) {
  const rts = s._roundTagStats || {}
  const keepError = (s.errorTags || []).filter((t) => !rts[t])
  const keepReview = (s.reviewTags || []).filter((t) => !rts[t])

  const pendingError = (s.errorTags || []).filter((t) => {
    if (!rts[t]) return false
    return (rts[t].correct + rts[t].wrong) < rts[t].total
  })
  const pendingReview = (s.reviewTags || []).filter((t) => {
    if (!rts[t]) return false
    return (rts[t].correct + rts[t].wrong) < rts[t].total
  })

  const autoError = [], autoReview = []
  Object.keys(rts).forEach(function (tag) {
    const rs = rts[tag]
    if (rs.correct + rs.wrong < rs.total) return
    if (rs.wrong > 0) autoError.push(tag)
    else autoReview.push(tag)
  })

  const errSet = {}, revSet = {}
  keepError.forEach((t) => { errSet[t] = true })
  pendingError.forEach((t) => { errSet[t] = true })
  keepReview.forEach((t) => { revSet[t] = true })
  pendingReview.forEach((t) => { revSet[t] = true })
  autoError.forEach((t) => { if (!revSet[t]) errSet[t] = true })
  autoReview.forEach((t) => { if (!errSet[t]) revSet[t] = true })

  s.errorTags = Object.keys(errSet)
  s.reviewTags = Object.keys(revSet)
  reconcileLowAccuracyTagCategories(s, thresholdValue)
}


// 章节题库答案对齐：题库（ch.questions）可能经多端去重合并（按题干并集），
// 与各轮 quizSets 的拼接顺序不再一一对应。按题干把各轮已答答案回填到题库
// 对应位置（轮次顺序优先，早轮先占位），保证 ch.userAnswers 与 ch.questions
// 始终同序同长——章节正确率/错题统计/大考卷报告才不串位。
export function rebuildChapterAnswersFromSets(ch) {
  if (!ch || !Array.isArray(ch.quizSets) || ch.quizSets.length === 0) return
  if (!Array.isArray(ch.questions) || ch.questions.length === 0) { ch.userAnswers = []; return }
  const ans = new Array(ch.questions.length).fill(undefined)
  const byText = new Map()
  ch.questions.forEach((q, i) => {
    if (q && q.question && !byText.has(q.question)) byText.set(q.question, i)
  })
  for (const set of ch.quizSets) {
    if (!set || !Array.isArray(set.questions)) continue
    const ua = set.userAnswers
    set.questions.forEach((q, i) => {
      if (!q || !q.question) return
      const poolIdx = byText.get(q.question)
      if (poolIdx === undefined) return
      const a = ua && ua[i]
      if (a === undefined || a === null || a === -1) return
      const cur = ans[poolIdx]
      if (cur === undefined || cur === null) ans[poolIdx] = a
    })
  }
  ch.userAnswers = ans
}

// 单题标签统计更新 — 每道题作答后立即更新
export function syncSingleAnswerToTagMeta(state, chapterId, question, answerVal) {
  if (!question || !question.tag) return
  const s = getChStrategy(state, chapterId)
  if (!s) return
  if (!s._roundTagStats) s._roundTagStats = {}
  if (!s._roundTagStats[question.tag]) s._roundTagStats[question.tag] = { correct: 0, wrong: 0, total: 0 }
  const ci = isObjType(question.type) ? getCi(question, answerVal) : (answerVal !== undefined && answerVal !== null && answerVal !== -1)
  if (ci === true) s._roundTagStats[question.tag].correct++
  else s._roundTagStats[question.tag].wrong++
  if (!s.tagMeta) s.tagMeta = {}
  if (!s.tagMeta[question.tag]) s.tagMeta[question.tag] = { totalQ: 0, correct: 0 }
  s.tagMeta[question.tag].totalQ++
  if (ci === true) s.tagMeta[question.tag].correct++
  s.tagMeta[question.tag].lastAnswer = Date.now()
  reclassifyTagsByRound(s, state.settings && state.settings.lowAccuracyReviewThreshold)
}

// 结算时覆盖未被单题函数处理的答案（如直接点"结束"跳过的题目）
export function autoUpdateChapterWeakTags(state, ch, as) {
  if (!ch) return
  const s = getChStrategy(state, ch.id)
  if (!s) return
  if (!as || !as.questions) {
    const sets = ch.quizSets || []
    as = sets.length > 0 ? sets[sets.length - 1] : null
  }
  if (!as) return
  // 单题作答时标记真实 set（as._ref），这里必须从同一对象读取，
  // 否则每次 getActiveSet() 返回的新包装对象会把已计分题再结算一次。
  let tagSynced = as._ref && Array.isArray(as._ref._tagSynced) ? as._ref._tagSynced : as._tagSynced
  if (!tagSynced) {
    tagSynced = []
    if (as._ref) as._ref._tagSynced = tagSynced
    else as._tagSynced = tagSynced
  }
  ;(as.questions || []).forEach(function (q, qi) {
    if (!q.tag) return
    if (tagSynced[qi]) return
    const ans = as.userAnswers && as.userAnswers[qi]
    if (ans === undefined || ans === -1 || ans === null) return
    if (!s._roundTagStats) s._roundTagStats = {}
    if (!s._roundTagStats[q.tag]) s._roundTagStats[q.tag] = { correct: 0, wrong: 0, total: 0 }
    const ci = isObjType(q.type) ? getCi(q, ans) : (ans !== undefined && ans !== null && ans !== -1)
    if (ci === true) s._roundTagStats[q.tag].correct++
    else s._roundTagStats[q.tag].wrong++
    if (!s.tagMeta) s.tagMeta = {}
    if (!s.tagMeta[q.tag]) s.tagMeta[q.tag] = { totalQ: 0, correct: 0 }
    s.tagMeta[q.tag].totalQ++
    if (ci === true) s.tagMeta[q.tag].correct++
    s.tagMeta[q.tag].lastAnswer = Date.now()
    tagSynced[qi] = true
  })
  reclassifyTagsByRound(s, state.settings && state.settings.lowAccuracyReviewThreshold)
  if (!s.newTopicTags) s.newTopicTags = []
}

// 题库批量选择：groups 是章节分组，题目挂在 group.rounds[].items[]。
// 选中项按 key 还原，顺序跟随选中的 Set，丢失的分组/条目直接忽略。
export function flattenQbankSelection(groups, selectedKeys) {
  const byKey = new Map()
  ;(Array.isArray(groups) ? groups : []).forEach((g) => {
    ;(g && Array.isArray(g.rounds) ? g.rounds : []).forEach((r) => {
      ;(r && Array.isArray(r.items) ? r.items : []).forEach((it) => {
        if (it && it.key) byKey.set(it.key, it)
      })
    })
  })
  return Array.from(selectedKeys || []).map((k) => byKey.get(k)).filter(Boolean)
}

// 分享范围选择：整轮/整章都以题库条目的 key 为准；部分已选时再次点击会补齐，全部已选时清空该范围。
export function qbankRoundKeys(round) {
  if (!round || !Array.isArray(round.items)) return []
  return round.items.map((it) => it && it.key).filter(Boolean)
}

export function qbankGroupKeys(group) {
  if (!group || !Array.isArray(group.rounds)) return []
  return group.rounds.flatMap(qbankRoundKeys)
}

export function selectionState(keys, selectedKeys) {
  const unique = Array.from(new Set((keys || []).filter(Boolean)))
  const count = unique.reduce((n, k) => n + (selectedKeys && selectedKeys.has(k) ? 1 : 0), 0)
  return {
    count,
    total: unique.length,
    all: unique.length > 0 && count === unique.length,
    partial: count > 0 && count < unique.length
  }
}

export function toggleSelectionKeys(selectedKeys, keys) {
  const unique = Array.from(new Set((keys || []).filter(Boolean)))
  if (unique.length === 0) return false
  const all = unique.every((k) => selectedKeys.has(k))
  unique.forEach((k) => { if (all) selectedKeys.delete(k); else selectedKeys.add(k) })
  return !all
}

// 题库设标签：按选中条目定位到具体轮次/旧题库条目，并同步该章节内
// 同题干、同题型、同答案的题库副本，避免题库显示与聚合题库脱节。
export function applyQbankTag(state, item, tag) {
  if (!state || !item || !item.cid) return false
  const ch = state.chapters && state.chapters[item.cid]
  if (!ch) return false
  const source = item.roundIdx >= 0
    ? ch.quizSets && ch.quizSets[item.roundIdx] && ch.quizSets[item.roundIdx].questions
      ? ch.quizSets[item.roundIdx].questions[item.qIdx]
      : null
    : ch.questions && ch.questions[item.qIdx]
  if (!source) return false
  const sig = JSON.stringify([source.question, source.type, source.answer])
  let changed = 0
  const apply = (q) => {
    if (!q || JSON.stringify([q.question, q.type, q.answer]) !== sig) return
    q.tag = tag
    changed++
  }
  ;(ch.questions || []).forEach(apply)
  ;(ch.quizSets || []).forEach((set) => {
    if (set && Array.isArray(set.questions)) set.questions.forEach(apply)
  })
  return changed > 0
}
