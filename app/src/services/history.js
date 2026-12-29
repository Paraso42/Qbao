// 答题历史（自 legacy history.js，纯逻辑 + 渲染数据准备）
import { getCi, getAnswerResult } from './utils'
import { calcStats } from './questions'

export function saveQuizHistory(state, as) {
  if (!as || !as.questions || !as.questions.length) return
  const stats = calcStats(as)
  const objectiveAnswered = stats.objCorrect + stats.partialCount + stats.wrongCount
  const record = {
    id: Date.now().toString(36),
    chapterId: as.setId,
    chapterName: as.setName,
    date: new Date().toLocaleString('zh-CN'),
    total: stats.total,
    correct: stats.objCorrect,
    partial: stats.partialCount,
    wrong: stats.wrongCount,
    subjCount: stats.subjCount,
    rate: objectiveAnswered > 0 ? Math.round((stats.objCorrect / objectiveAnswered) * 100) : 0,
    questions: as.questions.map((q, i) => {
      const ans = as.userAnswers && as.userAnswers[i]
      const result = getAnswerResult(q, ans)
      return {
        question: q.question, type: q.type, tag: q.tag,
        userAnswer: ans,
        answer: q.answer, explanation: q.explanation, options: q.options,
        isCorrect: getCi(q, ans),
        answerResult: result
      }
    })
  }
  if (!state.history) state.history = []
  state.history.push(record)
  if (state.history.length > 100) state.history = state.history.slice(-100)
}
