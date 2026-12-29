import { describe, it, expect } from 'vitest'
import { isQuizPackMessage, defaultQuizPackTitle, quizPackTitleOf } from './quizPack'

describe('聊天题包识别与默认标题', () => {
  it('quiz_pack 与旧版多题分享都按题包处理，单题不按题包处理', () => {
    expect(isQuizPackMessage({ msg_type: 'quiz_pack', quiz_data: { questions: [{}, {}] } })).toBe(true)
    expect(isQuizPackMessage({ msg_type: 'quiz_share', quiz_data: { questions: [{}, {}] } })).toBe(true)
    expect(isQuizPackMessage({ msg_type: 'quiz_share', quiz_data: { questions: [{}] } })).toBe(false)
    expect(isQuizPackMessage({ msg_type: 'bank_share', quiz_data: { questions: [{}] } })).toBe(false)
    expect(isQuizPackMessage({ msg_type: 'quiz_pack', quiz_data: { questions: [] } })).toBe(false)
    expect(isQuizPackMessage({ msg_type: 'quiz_share' })).toBe(false)
  })

  it('标题优先用自拟标题，其次兼容旧 setName，最后用通用默认名', () => {
    expect(defaultQuizPackTitle(3)).toBe('题目分享（3题）')
    expect(quizPackTitleOf({ quiz_data: { title: ' 期末冲刺 ', questions: [{}, {}] } })).toBe('期末冲刺')
    expect(quizPackTitleOf({ quiz_data: { setName: '第 3 轮', questions: [{}, {}] } })).toBe('第 3 轮')
    expect(quizPackTitleOf({ quiz_data: { title: '   ', questions: [{}, {}, {}] } })).toBe('题目分享（3题）')
  })
})
