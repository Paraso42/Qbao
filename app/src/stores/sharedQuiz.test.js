import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('../services/chatApi', () => ({
  saveQuizAttempt: vi.fn(async (id, body) => ({
    message_id: id,
    user_id: 1,
    user_answers: body.user_answers,
    current_idx: body.current_idx,
    status: body.status,
    updated_at: new Date().toISOString()
  }))
}))

import { useSharedQuizStore } from './sharedQuiz'
import { useChatStore } from './chat'
import { useDataStore } from './data'
import * as chatApi from '../services/chatApi'

function makeLocalStorageStub(seed = {}) {
  const map = new Map(Object.entries(seed))
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)) },
    removeItem: (k) => { map.delete(k) }
  }
}

function makePack(extra = {}) {
  return {
    id: 88,
    msg_type: 'quiz_pack',
    user_id: 2,
    sender_name: '小北',
    room_id: 9,
    quiz_data: {
      title: '期末冲刺',
      fromUserName: '小北',
      fromUserId: 2,
      questions: [
        { type: 'single', question: '1+1=?', options: ['1', '2'], answer: 1 },
        { type: 'judge', question: '地球是圆的', options: ['正确', '错误'], answer: 0 }
      ]
    },
    ...extra
  }
}

describe('sharedQuiz 题包作答与导入', () => {
  let storage
  beforeEach(() => {
    storage = makeLocalStorageStub({
      qbao_token: 'tok',
      qbao_user: JSON.stringify({ id: 1, username: 'alice', displayName: 'Alice' })
    })
    globalThis.localStorage = storage
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })
  afterEach(() => { delete globalThis.localStorage })

  it('打开新题包：独立初始化进度，不写章节题库', () => {
    const chat = useChatStore()
    const message = makePack()
    chat.messages = [message]
    const sq = useSharedQuizStore()
    sq.openPack(message)
    expect(sq.session.open).toBe(true)
    expect(sq.session.mode).toBe('quiz')
    expect(sq.session.title).toBe('期末冲刺')
    expect(sq.session.userAnswers).toEqual([undefined, undefined])
    expect(useDataStore().state.chapters.c1).toBeUndefined()
  })

  it('已有完成记录时打开为查看模式', () => {
    const chat = useChatStore()
    const message = makePack({
      quiz_attempt: { status: 'completed', user_answers: [1, 0], current_idx: 1 }
    })
    chat.messages = [message]
    const sq = useSharedQuizStore()
    sq.openPack(message)
    expect(sq.session.mode).toBe('review')
    expect(sq.session.userAnswers).toEqual([1, 0])
    expect(sq.session.currentIdx).toBe(1)
  })

  it('未完成题包按保存的进度继续作答', () => {
    const chat = useChatStore()
    const message = makePack({
      quiz_attempt: { status: 'in_progress', user_answers: [1, null], current_idx: 1 }
    })
    chat.messages = [message]
    const sq = useSharedQuizStore()
    sq.openPack(message)
    expect(sq.session.mode).toBe('quiz')
    expect(sq.session.userAnswers).toEqual([1, undefined])
    expect(sq.session.currentIdx).toBe(1)
    expect(sq.session.status).toBe('in_progress')
  })

  it('作答后保存进度，并完成本轮写回聊天消息', async () => {
    const chat = useChatStore()
    const message = makePack()
    chat.messages = [message]
    const sq = useSharedQuizStore()
    sq.openPack(message)
    sq.setAnswer(0, 1)
    sq.setAnswer(1, 0)
    expect(await sq.finishPack()).toBe(true)
    expect(sq.session.mode).toBe('review')
    const lastCall = chatApi.saveQuizAttempt.mock.calls.at(-1)
    expect(lastCall[1]).toMatchObject({ status: 'completed', user_answers: [1, 0] })
    expect(chat.messages[0].quiz_attempt.status).toBe('completed')
  })

  it('答案解析与查看模式共用同一份用户进度', () => {
    const chat = useChatStore()
    const message = makePack({
      quiz_attempt: { status: 'completed', user_answers: [0, 0], current_idx: 0 }
    })
    chat.messages = [message]
    const sq = useSharedQuizStore()
    sq.openPack(message)
    expect(sq.session.userAnswers[0]).toBe(0)
    expect(sq.session.userAnswers[1]).toBe(0)
  })

  it('导入到章节：创建轮次、沿用标题和当前答题进度', () => {
    const chat = useChatStore()
    const message = makePack({
      quiz_attempt: { status: 'in_progress', user_answers: [1, null], current_idx: 0 }
    })
    chat.messages = [message]
    const data = useDataStore()
    data.state.chapters = {
      c1: { id: 'c1', name: '第一章', quizSets: [], questions: [], userAnswers: [] }
    }
    const sq = useSharedQuizStore()
    sq.openImport(message)
    expect(sq.importState.open).toBe(true)
    expect(sq.importToChapter('c1')).toBe(true)
    const set = data.state.chapters.c1.quizSets[0]
    expect(set.title).toBe('期末冲刺')
    expect(set.questions).toHaveLength(2)
    expect(set.userAnswers).toEqual([1, undefined])
    expect(set._finalized).toBeUndefined()
    expect(sq.importState.open).toBe(false)
  })

  it('已完成题包导入：标记轮次完成；重复导入不为同一题集再造轮次', () => {
    const chat = useChatStore()
    const message = makePack({
      quiz_attempt: { status: 'completed', user_answers: [1, 0], current_idx: 1 }
    })
    chat.messages = [message]
    const data = useDataStore()
    data.state.chapters = {
      c1: { id: 'c1', name: '第一章', quizSets: [], questions: [], userAnswers: [] }
    }
    const sq = useSharedQuizStore()
    sq.openImport(message)
    sq.importToChapter('c1')
    const first = data.state.chapters.c1.quizSets[0]
    expect(first._finalized).toBe(true)
    expect(first.userAnswers).toEqual([1, 0])
    sq.openImport(message)
    sq.importToChapter('c1')
    expect(data.state.chapters.c1.quizSets).toHaveLength(1)
  })
})
