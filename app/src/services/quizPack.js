// 聊天题包（多题打包分享）的纯判断与展示辅助。
// 兼容旧版「整轮分享」：它仍是 quiz_share，但 questions 多于 1 道。
export function isQuizPackMessage(m) {
  if (!m || !m.quiz_data) return false
  const qs = Array.isArray(m.quiz_data.questions) ? m.quiz_data.questions : []
  if (m.msg_type === 'quiz_pack') return qs.length > 0
  return (m.msg_type === 'quiz_share' || m.msg_type === 'bank_share') && qs.length > 1
}

export function defaultQuizPackTitle(count) {
  return '题目分享（' + (Number(count) || 0) + '题）'
}

export function quizPackTitleOf(m) {
  const data = (m && m.quiz_data) || {}
  const title = typeof data.title === 'string' ? data.title.trim() : ''
  if (title) return title
  const legacy = typeof data.setName === 'string' ? data.setName.trim() : ''
  if (legacy) return legacy
  return defaultQuizPackTitle((data.questions || []).length)
}
