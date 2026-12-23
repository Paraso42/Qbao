import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const h = vi.hoisted(() => ({
  mem: new Map(),
  fetch: vi.fn(),
}))

vi.mock('./stateDb', () => ({
  loadMisc: vi.fn(async (key) => h.mem.get(key) ?? null),
  saveMisc: vi.fn(async (key, data) => {
    h.mem.set(key, JSON.parse(JSON.stringify(data)))
  }),
}))
vi.mock('./sync', () => ({
  isAccountSwitching: () => false,
  persistMergedState: vi.fn(),
}))
vi.mock('./api', () => ({
  fetchWithAuth: (path, opts) => h.fetch(path, opts),
  effectiveToken: () => 'test-token',
}))

import { createBankSyncEngine } from './bankSync'

function q(text) {
  return { question: text, type: 'single', options: ['A', 'B'], answer: 'A' }
}

function response(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

function makeEngine(holder, hooks = {}) {
  return createBankSyncEngine({
    getState: () => holder.state,
    isOnline: () => holder.online,
    accountId: () => 'u1',
    notify: hooks.notify || (() => {}),
    onStatus: hooks.onStatus || (() => {}),
    onOverview: hooks.onOverview || (() => {}),
    onQuota: hooks.onQuota || (() => {}),
  })
}

function baseState() {
  return {
    chapters: {
      c1: { id: 'c1', name: '章', questions: [], userAnswers: [], quizSets: [] },
    },
  }
}

function serverQuestion(overrides = {}) {
  return { qid: 'q_server', chapterId: 'c1', payload: q('服务端题'), answer: 1, deleted: false, ...overrides }
}

beforeEach(() => {
  process.env.VITE_TEST = '1'
  h.mem.clear()
  h.fetch.mockReset()
  globalThis.window = {}
  const ls = new Map()
  globalThis.localStorage = {
    getItem: (k) => (ls.has(k) ? ls.get(k) : null),
    setItem: (k, v) => ls.set(k, String(v)),
    removeItem: (k) => ls.delete(k),
  }
})

afterEach(() => {
  delete globalThis.window
  delete globalThis.localStorage
  vi.clearAllTimers?.()
})

describe('bankSync 初始化与增量上传', () => {
  it('首次初始化按分页恢复服务端题库并持久化基线', async () => {
    const holder = { state: baseState(), online: true }
    h.fetch.mockImplementation(async (path) => {
      if (path === '/bank/overview') {
        return response({
          rev: 3, questionCount: 1, roundCount: 1, usedBytes: 100,
          chapters: [{ chapterId: 'c1', questionCount: 1, roundCount: 1 }],
          limits: { maxQuestions: 100000, maxBytes: 1000 },
        })
      }
      if (path.startsWith('/bank/chapters/c1/questions')) {
        return response({ items: [serverQuestion()], nextCursor: null })
      }
      if (path.startsWith('/bank/chapters/c1/rounds')) {
        return response({ items: [{ rid: 'r1', questionIds: ['q_server'], userAnswers: [1], currentIdx: 0, meta: {} }], nextCursor: null })
      }
      if (path.startsWith('/bank/changes')) return response({ rev: 3, reset: false, questions: [], rounds: [] })
      throw new Error('unexpected ' + path)
    })
    const engine = makeEngine(holder)
    const ok = await engine.initialize()
    expect(ok).toBe(true)
    const ch = holder.state.chapters.c1
    expect(ch.questions).toHaveLength(1)
    expect(ch.questions[0]._qid).toBe('q_server')
    expect(ch.quizSets[0]._rid).toBe('r1')
    expect(ch.quizSets[0].questions[0]).toBe(ch.questions[0])
    expect(engine.getRev()).toBe(3)
    expect(engine.isInitialized()).toBe(true)
    // 基线写入是 500ms 防抖，等它落盘再断言。
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(h.mem.get('bank_base_v1').rev).toBe(3)
    // 只有读取，没有产生写请求
    expect(h.fetch.mock.calls.some(([p]) => String(p) === '/bank/sync')).toBe(false)
  })

  it('本地题库读取失败（空壳）但有旧基线 → 重新拉全量，绝不误删服务端', async () => {
    h.mem.set('bank_base_v1', { rev: 2, account: 'u1', q: { q_server: { c: 'x', a: 'y' } }, r: { r1: 'z' } })
    const holder = { state: baseState(), online: true }
    let syncCalls = 0
    h.fetch.mockImplementation(async (path) => {
      if (path === '/bank/overview') {
        return response({
          rev: 2, chapters: [{ chapterId: 'c1', questionCount: 1, roundCount: 1 }],
          limits: { maxQuestions: 100000, maxBytes: 1000 },
        })
      }
      if (path.startsWith('/bank/chapters/c1/questions')) return response({ items: [serverQuestion()], nextCursor: null })
      if (path.startsWith('/bank/chapters/c1/rounds')) {
        return response({ items: [{ rid: 'r1', questionIds: ['q_server'], userAnswers: [1], currentIdx: 0, meta: {} }], nextCursor: null })
      }
      if (path === '/bank/sync') { syncCalls++; return response({ rev: 3, applied: 1 }) }
      throw new Error('unexpected ' + path)
    })
    const engine = makeEngine(holder)
    await engine.initialize()
    expect(holder.state.chapters.c1.questions[0]._qid).toBe('q_server')
    expect(holder.state.chapters.c1.quizSets[0]._rid).toBe('r1')
    expect(syncCalls).toBe(0)
  })

  it('用户此前明确清空题库 → 重启后仍允许上传全部删除并清除意图', async () => {
    h.mem.set('bank_base_v1', { rev: 2, account: 'u1', q: { q_server: { c: 'x', a: 'y' } }, r: { r1: 'z' } })
    globalThis.localStorage.setItem('qbao_bank_clear_all_v1_u_u1', '1')
    const holder = { state: baseState(), online: true }
    let ops = null
    h.fetch.mockImplementation(async (path, opts = {}) => {
      if (path === '/bank/overview') {
        return response({
          rev: 2, chapters: [{ chapterId: 'c1', questionCount: 1, roundCount: 1 }],
          limits: { maxQuestions: 100000, maxBytes: 1000 },
        })
      }
      if (path.startsWith('/bank/changes')) return response({ rev: 2, reset: false, questions: [], rounds: [] })
      if (path === '/bank/sync') {
        ops = JSON.parse(opts.body).ops
        return response({ rev: 3, applied: ops.length })
      }
      throw new Error('unexpected ' + path)
    })
    const engine = makeEngine(holder)
    await engine.initialize()
    await engine.flush()
    expect(ops.some((o) => o.type === 'question.delete')).toBe(true)
    expect(ops.some((o) => o.type === 'round.delete')).toBe(true)
    expect(holder.state.chapters.c1.questions).toHaveLength(0)
    expect(globalThis.localStorage.getItem('qbao_bank_clear_all_v1_u_u1')).toBeNull()
  })

  it('本地新题/新轮次按 question.upsert + round.upsert 增量上传', async () => {
    const localQ = q('本地新题')
    const holder = {
      state: {
        chapters: {
          c1: {
            id: 'c1', questions: [localQ], userAnswers: [undefined],
            quizSets: [{ questions: [localQ], userAnswers: [undefined], currentIdx: 0, createdAt: 5 }],
          },
        },
      },
      online: true,
    }
    let syncCalls = 0
    h.fetch.mockImplementation(async (path, opts = {}) => {
      if (path === '/bank/overview') {
        return response({
          rev: 1, chapters: [{ chapterId: 'c1', questionCount: 0, roundCount: 0 }],
          limits: { maxQuestions: 100000, maxBytes: 1000 },
        })
      }
      if (path.startsWith('/bank/chapters/c1/questions')) return response({ items: [], nextCursor: null })
      if (path.startsWith('/bank/chapters/c1/rounds')) return response({ items: [], nextCursor: null })
      if (path.startsWith('/bank/changes')) return response({ rev: 1, reset: false, questions: [], rounds: [] })
      if (path === '/bank/sync') {
        syncCalls++
        expect(opts.method).toBe('POST')
        const body = JSON.parse(opts.body)
        expect(body.baseRev).toBe(1)
        expect(body.ops).toHaveLength(2)
        expect(body.ops[0].type).toBe('question.upsert')
        expect(body.ops[1].type).toBe('round.upsert')
        expect(body.ops[0].payload.question).toBe('本地新题')
        return response({ rev: 2, applied: 2 })
      }
      throw new Error('unexpected ' + path)
    })
    const engine = makeEngine(holder)
    await engine.initialize()
    await engine.flush()
    const ch = holder.state.chapters.c1
    expect(ch.questions[0]._qid).toMatch(/^q_/)
    expect(ch.quizSets[0]._rid).toMatch(/^r_/)
    expect(syncCalls).toBe(1)
    expect(engine.getRev()).toBe(2)
    expect(engine.hasPending()).toBe(false)
  })

  it('本次会话从有题删到无题（包括章节一起删掉）→ 记录清空意图并上传删除', async () => {
    h.mem.set('bank_base_v1', { rev: 2, account: 'u1', q: { q_server: { c: 'x', a: 'y' } }, r: {} })
    const localQ = q('本地题')
    localQ._qid = 'q_server'
    const holder = {
      state: { chapters: { c1: { id: 'c1', questions: [localQ], userAnswers: [1], quizSets: [] } } },
      online: true,
    }
    let ops = null
    h.fetch.mockImplementation(async (path, opts = {}) => {
      if (path === '/bank/overview') {
        return response({
          rev: 2, chapters: [{ chapterId: 'c1', questionCount: 1, roundCount: 0 }],
          limits: { maxQuestions: 100000, maxBytes: 1000 },
        })
      }
      if (path.startsWith('/bank/changes')) return response({ rev: 2, reset: false, questions: [], rounds: [] })
      if (path === '/bank/sync') {
        ops = JSON.parse(opts.body).ops
        return response({ rev: 3, applied: ops.length })
      }
      throw new Error('unexpected ' + path)
    })
    const engine = makeEngine(holder)
    await engine.initialize()
    holder.state.chapters = {}
    engine.scheduleSync(0)
    expect(globalThis.localStorage.getItem('qbao_bank_clear_all_v1_u_u1')).toBe('1')
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(ops && ops.some((o) => o.type === 'question.delete')).toBe(true)
    expect(globalThis.localStorage.getItem('qbao_bank_clear_all_v1_u_u1')).toBeNull()
  })

  it('409 后拉增量、保留本地答案、用新 baseRev 重试成功', async () => {
    const holder = { state: baseState(), online: true }
    let changesCalls = 0
    let syncCalls = 0
    h.fetch.mockImplementation(async (path, opts = {}) => {
      if (path === '/bank/overview') {
        return response({
          rev: 1, chapters: [{ chapterId: 'c1', questionCount: 1, roundCount: 1 }],
          limits: { maxQuestions: 100000, maxBytes: 1000 },
        })
      }
      if (path.startsWith('/bank/chapters/c1/questions')) return response({ items: [serverQuestion()], nextCursor: null })
      if (path.startsWith('/bank/chapters/c1/rounds')) {
        return response({ items: [{ rid: 'r1', questionIds: ['q_server'], userAnswers: [1], currentIdx: 0, meta: {} }], nextCursor: null })
      }
      if (path.startsWith('/bank/changes')) {
        changesCalls++
        if (changesCalls === 1) return response({ rev: 1, reset: false, questions: [], rounds: [] })
        return response({ rev: 2, reset: false, questions: [serverQuestion({ answer: 5, version: 2 })], rounds: [] })
      }
      if (path === '/bank/sync') {
        syncCalls++
        const body = JSON.parse(opts.body)
        if (syncCalls === 1) return response({ error: '题库版本冲突', current: { rev: 2 } }, 409)
        expect(body.baseRev).toBe(2)
        expect(body.ops).toHaveLength(1)
        expect(body.ops[0].type).toBe('question.answer')
        expect(body.ops[0].answer).toBe(9)
        return response({ rev: 3, applied: 1 })
      }
      throw new Error('unexpected ' + path)
    })
    const engine = makeEngine(holder)
    await engine.initialize()
    const ch = holder.state.chapters.c1
    expect(ch.userAnswers[0]).toBe(1)
    ch.userAnswers[0] = 9
    await engine.flush()
    expect(syncCalls).toBe(2)
    expect(ch.userAnswers[0]).toBe(9)
    expect(engine.getRev()).toBe(3)
    expect(engine.hasPending()).toBe(false)
  })
})

describe('bankSync 错误与离线', () => {
  it('配额 422 → 不自动重试、保留 pending 并上报配额', async () => {
    const holder = {
      state: {
        chapters: { c1: { id: 'c1', questions: [q('超大')], userAnswers: [], quizSets: [] } },
      },
      online: true,
    }
    const notifications = []
    const quotas = []
    let syncCalls = 0
    h.fetch.mockImplementation(async (path) => {
      if (path === '/bank/overview') {
        return response({
          rev: 1, chapters: [{ chapterId: 'c1', questionCount: 0, roundCount: 0 }],
          limits: { maxQuestions: 1, maxBytes: 100 },
        })
      }
      if (path.startsWith('/bank/chapters/c1/questions')) return response({ items: [], nextCursor: null })
      if (path.startsWith('/bank/chapters/c1/rounds')) return response({ items: [], nextCursor: null })
      if (path.startsWith('/bank/changes')) return response({ rev: 1, reset: false, questions: [], rounds: [] })
      if (path === '/bank/sync') {
        syncCalls++
        return response({
          error: '题库容量已超出上限', code: 'BANK_QUOTA_EXCEEDED',
          usage: { questionCount: 2, questionBytes: 50, roundCount: 0, roundBytes: 0, usedBytes: 50 },
          limits: { maxQuestions: 1, maxBytes: 100 },
        }, 422)
      }
      throw new Error('unexpected ' + path)
    })
    const engine = makeEngine(holder, {
      notify: (m) => notifications.push(m),
      onQuota: (data) => quotas.push(data),
    })
    await engine.initialize()
    await engine.flush()
    expect(syncCalls).toBe(1)
    expect(engine.hasPending()).toBe(true)
    expect(quotas).toHaveLength(1)
    expect(notifications.at(-1)).toContain('容量')
  })

  it('已有基线但增量拉取失败 → 初始化保持未完成，不拿旧基线上传覆盖', async () => {
    h.mem.set('bank_base_v1', { rev: 2, account: 'u1', q: { q_server: { c: 'x', a: 'y' } }, r: {} })
    const localQ = q('本地题')
    localQ._qid = 'q_server'
    const holder = {
      state: { chapters: { c1: { id: 'c1', questions: [localQ], userAnswers: [1], quizSets: [] } } },
      online: true,
    }
    const notifications = []
    h.fetch.mockImplementation(async (path) => {
      if (path === '/bank/overview') {
        return response({
          rev: 3, chapters: [{ chapterId: 'c1', questionCount: 1, roundCount: 0 }],
          limits: { maxQuestions: 100000, maxBytes: 1000 },
        })
      }
      if (path.startsWith('/bank/changes')) return response({ error: '数据库暂不可用' }, 500)
      throw new Error('unexpected ' + path)
    })
    const engine = makeEngine(holder, { notify: (m) => notifications.push(m) })
    const ok = await engine.initialize()
    expect(ok).toBe(false)
    expect(engine.isInitialized()).toBe(false)
    expect(engine.getRev()).toBe(2)
    expect(h.fetch.mock.calls.some(([p]) => p === '/bank/sync')).toBe(false)
    expect(notifications.at(-1)).toContain('数据库暂不可用')
  })

  it('离线初始化不发请求且不破坏本地题库', async () => {
    const localQ = q('离线题')
    const holder = {
      state: { chapters: { c1: { id: 'c1', questions: [localQ], userAnswers: [1], quizSets: [] } } },
      online: false,
    }
    const engine = makeEngine(holder)
    const ok = await engine.initialize()
    expect(ok).toBe(false)
    expect(h.fetch).not.toHaveBeenCalled()
    expect(holder.state.chapters.c1.questions[0]).toBe(localQ)
  })
})
