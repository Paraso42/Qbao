import { describe, it, expect } from 'vitest'
import { distributeCounts, getExamSettings, composeSubjExam } from './exam'

describe('exam distribute', () => {
  it('按权重分配且总和守恒（最大余数法）', () => {
    const r = distributeCounts(10, ['a', 'b', 'c'], [20, 30, 50])
    expect(r.reduce((a, b) => a + b, 0)).toBe(10)
    expect(r[2]).toBe(5)
  })
  it('count 为 0 返回全零', () => {
    expect(distributeCounts(0, ['a', 'b'], [50, 50])).toEqual([0, 0])
  })
})

describe('大考卷不定项兼容', () => {
  function state() {
    const multi = {
      question: '不定项一', type: 'multi', options: ['a', 'b', 'c', 'd'], answer: [0, 2],
      tag: 't', strategy: 'new', explanation: ''
    }
    return {
      subjects: { s1: { id: 's1', name: '科目' } },
      chapters: { c1: { id: 'c1', questions: [multi], userAnswers: [undefined] } },
      history: [],
      generatedExams: {},
      _examSettings: {}
    }
  }

  it('旧的大考卷设置缺少 multi 时默认 0，不把新题型偷偷带进旧考卷', () => {
    const s = state()
    s._examSettings.s1 = { typeCounts: { single: 10, judge: 5, term: 2, short: 1 } }
    expect(getExamSettings(s, 's1').typeCounts.multi).toBe(0)
  })

  it('设置多选数量后可以组卷', () => {
    const s = state()
    const r = composeSubjExam(s, 's1', ['c1'], { single: 0, judge: 0, multi: 1, term: 0, short: 0 }, [100])
    expect(r.error).toBeUndefined()
    expect(r.exam.questions).toHaveLength(1)
    expect(r.exam.questions[0].type).toBe('multi')
    expect(s.currentExamId).toBe(r.exam.id)
  })
})
