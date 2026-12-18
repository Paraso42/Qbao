import { describe, it, expect } from 'vitest'
import { saveQuizHistory } from './history'

describe('history', () => {
  it('saveQuizHistory：正确/错误只统计客观题，主观题单列且不拉低正确率', () => {
    const state = { history: [] }
    saveQuizHistory(state, {
      setId: 'c1',
      setName: '第一章',
      questions: [
        { question: '单选', type: 'single', answer: 0 },
        { question: '判断', type: 'judge', answer: 1 },
        { question: '名解', type: 'term', answer: 0 },
        { question: '简答', type: 'short', answer: 0 }
      ],
      userAnswers: [0, 0, '我的回答', -1]
    })
    const r = state.history[0]
    expect(r.total).toBe(4)
    expect(r.correct).toBe(1)
    expect(r.wrong).toBe(1)
    expect(r.subjCount).toBe(1)
    expect(r.rate).toBe(50)
  })
})
