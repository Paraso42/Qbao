import { describe, it, expect } from 'vitest'
import { calcStats, getQuestionId, simpleHash, reclassifyTagsByRound, rebuildChapterAnswersFromSets, flattenQbankSelection, applyQbankTag, questionAnswerState, qbankRoundKeys, qbankGroupKeys, selectionState, toggleSelectionKeys } from './questions'

describe('questions', () => {
  it('calcStats 统计客观/主观/错误', () => {
    const as = {
      questions: [
        { type: 'single', answer: 0 },
        { type: 'judge', answer: 1 },
        { type: 'term' },
        { type: 'short' }
      ],
      userAnswers: [0, 0, '答了', undefined]
    }
    const s = calcStats(as)
    expect(s.total).toBe(4)
    expect(s.answered).toBe(3)
    expect(s.objTotal).toBe(2)
    expect(s.objCorrect).toBe(1)
    expect(s.wrongCount).toBe(1)
    expect(s.subjCount).toBe(1)
  })

  it('calcStats 不把 null/-1（未答、跳过）算成已答或答错', () => {
    const as = {
      questions: [
        { type: 'single', answer: 0 },
        { type: 'judge', answer: 1 },
        { type: 'term' },
        { type: 'short' }
      ],
      userAnswers: [null, -1, undefined, -1]
    }
    const s = calcStats(as)
    expect(s.answered).toBe(0)
    expect(s.objCorrect).toBe(0)
    expect(s.wrongCount).toBe(0)
    expect(s.subjCount).toBe(0)
  })

  it('getQuestionId 由章节与题干哈希组成且稳定', () => {
    const a = getQuestionId('ch_1', { question: '1+1=?', type: 'single' })
    const b = getQuestionId('ch_1', { question: '1+1=?', type: 'judge' })
    expect(a).toBe(b)
    expect(a.startsWith('ch_1:')).toBe(true)
  })

  it('reclassifyTagsByRound 本轮有错进 error、全对进 review、未答完保留', () => {
    const s = {
      errorTags: ['t1'], reviewTags: ['t2'], newTopicTags: ['t3'], tagMeta: {},
      _roundTagStats: {
        t1: { total: 2, correct: 1, wrong: 1 },
        t2: { total: 2, correct: 2, wrong: 0 },
        t3: { total: 2, correct: 0, wrong: 0 }
      }
    }
    reclassifyTagsByRound(s)
    expect(s.errorTags).toContain('t1')
    expect(s.reviewTags).toContain('t2')
    expect(s.newTopicTags).toContain('t3')
  })

  it('simpleHash 稳定', () => {
    expect(simpleHash('hello')).toBe(simpleHash('hello'))
  })
})

describe('rebuildChapterAnswersFromSets 题库答案对齐', () => {
  it('题库经过去重（少于轮次总和）时，按题干对齐各轮答案，位置不错位', () => {
    const q = (text, ans) => ({ question: text, type: 'single', options: ['a','b','c','d'], answer: ans })
    // 3 轮 × 15 题含 3 道重复题干；题库池去重后 42 题（round3 的真实场景）
    const ch = {
      questions: [q('Q1', 0), q('Q2', 1), q('Q3', 2), q('DUP1', 3), q('DUP2', 0), q('DUP3', 1)],
      quizSets: [
        { questions: [q('Q1', 0), q('DUP1', 3), q('Q2', 1)], userAnswers: [0, 3, undefined] },
        { questions: [q('DUP2', 0), q('Q3', 2), q('DUP1', 3)], userAnswers: [undefined, 2, undefined] },
        { questions: [q('DUP3', 1), q('Q3', 2), q('DUP2', 0)], userAnswers: [1, undefined, 0] },
      ],
    }
    rebuildChapterAnswersFromSets(ch)
    // Q1←set1(0)；Q2 无任何轮次作答→undefined；Q3←set2(2)；DUP1←set1(3)；
    // DUP2←set3(0)；DUP3←set3(1)
    expect(ch.userAnswers).toEqual([0, undefined, 2, 3, 0, 1])
    expect(ch.userAnswers).toHaveLength(ch.questions.length)
  })

  it('-1（跳过）与 undefined 视为未答，会由其他轮的答案补位；已答位置不被 -1 覆盖', () => {
    const q = (text) => ({ question: text, type: 'single', options: ['a','b'], answer: 0 })
    const ch = {
      questions: [q('A'), q('B'), q('C')],
      quizSets: [
        { questions: [q('A'), q('B')], userAnswers: [-1, 0] },
        { questions: [q('B'), q('C')], userAnswers: [1, undefined] },
      ],
    }
    rebuildChapterAnswersFromSets(ch)
    // B: 第一轮已答 0 占位，第二轮 1 不覆盖；A：-1 视为空 → C 位置由第二轮补？C 在第二轮未答 → 保持 undefined
    expect(ch.userAnswers[0]).toBeUndefined()
    expect(ch.userAnswers[1]).toBe(0)
    expect(ch.userAnswers[2]).toBeUndefined()
  })

  it('无 quizSets 或题库为空时安全无副作用', () => {
    const ch = { questions: [{ question: 'A' }], userAnswers: [5] }
    rebuildChapterAnswersFromSets(ch)
    expect(ch.userAnswers).toEqual([5])
    const ch2 = { questions: [], quizSets: [{ questions: [{ question: 'A' }], userAnswers: [1] }] }
    rebuildChapterAnswersFromSets(ch2)
    expect(ch2.userAnswers).toEqual([])
    rebuildChapterAnswersFromSets(null)
  })
})

describe('questionAnswerState', () => {
  const single = { type: 'single', answer: 1, options: ['A', 'B'] }
  it('未答、跳过不计为错题，作答后按题目判对错', () => {
    expect(questionAnswerState(single, undefined).ci).toBeUndefined()
    expect(questionAnswerState(single, null).ci).toBeUndefined()
    expect(questionAnswerState(single, -1).ci).toBeUndefined()
    expect(questionAnswerState(single, 1)).toEqual({ userAnswer: 1, ci: true })
    expect(questionAnswerState(single, 0)).toEqual({ userAnswer: 0, ci: false })
    expect(questionAnswerState({ type: 'short' }, '我的答案').ci).toBe(true)
  })
})

describe('题库批量操作', () => {
  it('flattenQbankSelection 从 rounds[].items 展平并按选中键还原', () => {
    const groups = [
      { cid: 'c1', rounds: [{ key: 'r1', items: [{ key: 'a' }, { key: 'b' }] }, { key: 'r0', items: [{ key: 'c' }] }] },
      { cid: 'c2', rounds: [] },
    ]
    const items = flattenQbankSelection(groups, new Set(['b', 'c', 'missing']))
    expect(items.map((it) => it.key)).toEqual(['b', 'c'])
    expect(flattenQbankSelection(null, new Set(['a']))).toEqual([])
  })

  it('整轮/整章可以一次加入或取消，部分已选时点击补齐该范围', () => {
    const round = { items: [{ key: 'a' }, { key: 'b' }] }
    const group = { rounds: [round, { items: [{ key: 'c' }] }] }
    expect(qbankRoundKeys(round)).toEqual(['a', 'b'])
    expect(qbankGroupKeys(group)).toEqual(['a', 'b', 'c'])
    expect(qbankRoundKeys(null)).toEqual([])

    const selected = new Set(['a'])
    expect(selectionState(['a', 'b'], selected)).toEqual({ count: 1, total: 2, all: false, partial: true })
    toggleSelectionKeys(selected, ['a', 'b'])
    expect(Array.from(selected)).toEqual(['a', 'b'])
    expect(selectionState(['a', 'b'], selected).all).toBe(true)
    toggleSelectionKeys(selected, ['a', 'b'])
    expect(selected.size).toBe(0)
    expect(selectionState([], selected)).toEqual({ count: 0, total: 0, all: false, partial: false })
  })

  it('applyQbankTag 定位选中轮次并同步同签名的题库副本，不误伤其他题', () => {
    const make = (tag) => ({ question: 'A', type: 'single', options: ['x', 'y'], answer: 0, tag })
    const ch = {
      questions: [make('old'), { question: 'B', type: 'single', answer: 0, tag: 'keep' }],
      quizSets: [
        { questions: [make('old')] },
        { questions: [make('other')] },
      ],
    }
    const state = { chapters: { c1: ch } }
    const item = { cid: 'c1', roundIdx: 1, qIdx: 0, q: ch.quizSets[1].questions[0] }
    expect(applyQbankTag(state, item, 'new')).toBe(true)
    expect(ch.quizSets[1].questions[0].tag).toBe('new')
    expect(ch.quizSets[0].questions[0].tag).toBe('new')
    expect(ch.questions[0].tag).toBe('new')
    expect(ch.questions[1].tag).toBe('keep')
    expect(applyQbankTag(state, { cid: 'c1', roundIdx: 9, qIdx: 0 }, 'x')).toBe(false)
  })
})
