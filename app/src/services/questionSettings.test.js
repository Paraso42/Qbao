import { describe, it, expect } from 'vitest'
import {
  DEFAULT_MULTI_SETTINGS, normalizeMultiSettings,
  setActiveMultiSettings, getActiveMultiSettings, buildQuestionSettingsPayload, getMultiCorrectBounds
} from './questionSettings'
import { getAnswerResult, getCi, normalizeIndexSet, correctIndices, isObjType } from './utils'
import { calcStats } from './questions'
import { parseJsonQuestions, parseCsvQuestions, normalizeQuestionType, normalizeMultiImportAnswer, QUESTION_TYPES } from './importExport'

const q = {
  type: 'multi',
  question: '下列说法正确的有哪些？',
  options: ['A 项', 'B 项', 'C 项', 'D 项'],
  answer: [0, 2],
  tag: 't',
  explanation: '解析'
}

describe('不定项选择题设置', () => {
  it('默认值与 3~8 边界规范化', () => {
    expect(normalizeMultiSettings(null)).toEqual(DEFAULT_MULTI_SETTINGS)
    expect(normalizeMultiSettings({ optionCount: 2 }).optionCount).toBe(3)
    expect(normalizeMultiSettings({ optionCount: 99 }).optionCount).toBe(8)
    expect(normalizeMultiSettings({ optionCount: 6, partialCredit: true }).optionCount).toBe(6)
    expect(normalizeMultiSettings({ optionCount: 5.5 }).optionCount).toBe(4)
  })

  it('设置 payload 与正确项范围随开关变化', () => {
    expect(buildQuestionSettingsPayload({ multiChoice: { optionCount: 6, partialCredit: true } })).toEqual({
      multi: { optionCount: 6, partialCredit: true, allowSingleCorrect: true, allowAllCorrect: true }
    })
    expect(getMultiCorrectBounds({ optionCount: 4 })).toEqual({ min: 1, max: 4 })
    expect(getMultiCorrectBounds({ optionCount: 4, allowSingleCorrect: false, allowAllCorrect: false })).toEqual({ min: 2, max: 3 })
  })

  it('active 设置影响判分，且可被 data 层刷新', () => {
    setActiveMultiSettings({ optionCount: 4, partialCredit: false })
    expect(getAnswerResult(q, [0])).toBe('wrong')
    setActiveMultiSettings({ optionCount: 4, partialCredit: true })
    expect(getActiveMultiSettings().partialCredit).toBe(true)
    expect(getAnswerResult(q, [0])).toBe('partial')
    expect(getAnswerResult(q, [0, 2])).toBe('correct')
    expect(getAnswerResult(q, [0, 1])).toBe('wrong')
    expect(getAnswerResult(q, [0, 1, 2])).toBe('wrong')
    expect(getAnswerResult(q, [])).toBe('wrong')
    expect(getAnswerResult(q, undefined)).toBe(null)
    expect(getAnswerResult(q, [0, 2], { partialCredit: false })).toBe('correct')
    expect(getAnswerResult(q, [0], { partialCredit: false })).toBe('wrong')
  })

  it('少选只在不选错的前提下算 partial；默认多选少选都错', () => {
    expect(getAnswerResult(q, [2], { optionCount: 4, partialCredit: true })).toBe('partial')
    expect(getAnswerResult(q, [1], { optionCount: 4, partialCredit: true })).toBe('wrong')
    expect(getAnswerResult(q, [1, 0, 2], { optionCount: 4, partialCredit: true })).toBe('wrong')
  })
})

describe('不定项答案归一化与统计', () => {
  it('兼容数组/字母/分隔文本并升序去重', () => {
    expect(normalizeIndexSet([2, 0, 2])).toEqual([0, 2])
    expect(normalizeIndexSet('C, A')).toEqual([0, 2])
    expect(normalizeIndexSet('01')).toEqual([0, 1])
    expect(normalizeIndexSet(['A', 'C'])).toEqual([0, 2])
    expect(normalizeIndexSet('')).toEqual([])
    expect(correctIndices(q)).toEqual([0, 2])
    expect(isObjType('multi')).toBe(true)
  })

  it('getCi 只把完全命中的不定项视为 true', () => {
    setActiveMultiSettings({ optionCount: 4, partialCredit: true })
    expect(getCi(q, [0, 2])).toBe(true)
    expect(getCi(q, [0])).toBe(false)
  })

  it('calcStats 分别统计完全正确、部分正确与错误，objCorrect 保持严格口径', () => {
    const set = {
      questions: [q, q, q, { type: 'short', question: '简答', answer: '略' }],
      userAnswers: [[0, 2], [0], [0, 1], '我会']
    }
    setActiveMultiSettings({ optionCount: 4, partialCredit: true })
    const s = calcStats(set)
    expect(s.objCorrect).toBe(1)
    expect(s.partialCount).toBe(1)
    expect(s.wrongCount).toBe(1)
    expect(s.subjCount).toBe(1)
    expect(s.answered).toBe(4)
  })
})

describe('不定项导入导出兼容', () => {
  it('JSON 导入接受数组或字母答案并校验范围', () => {
    expect(QUESTION_TYPES).toContain('multi')
    expect(normalizeQuestionType('不定项选择题')).toBe('multi')
    const parsed = parseJsonQuestions(JSON.stringify([
      { type: 'multi', question: '多选题干', options: ['a', 'b', 'c', 'd'], answer: ['A', 'C'] },
      { type: 'multi', question: '第二道多选题', options: ['a', 'b', 'c'], answer: 'B' }
    ]))
    expect(parsed.map((x) => x.answer)).toEqual([[0, 2], [1]])
    expect(() => parseJsonQuestions(JSON.stringify([
      { type: 'multi', question: '越界题', options: ['a', 'b'], answer: [0, 2] }
    ]))).toThrow('answer 超出选项范围')
  })

  it('CSV 导入支持 AC / A|C 写法', () => {
    const parsed = parseCsvQuestions('type,question,options,answer,tag,explanation\nmulti,多选题干,a|b|c|d,AC,t,e')
    expect(parsed[0].answer).toEqual([0, 2])
    expect(normalizeMultiImportAnswer('A、C')).toEqual([0, 2])
    expect(normalizeMultiImportAnswer('[0,2]')).toEqual([0, 2])
  })
})
