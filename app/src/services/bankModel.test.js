import { describe, it, expect } from 'vitest'
import {
  ensureBankIdentity,
  buildBankSnapshot,
  baseFromSnapshot,
  diffBankOps,
  applyRemoteChanges,
  applyBankSnapshotToState,
  mergeInitialServerBank,
  reconcileFullServerBank,
} from './bankModel'

function q(text) {
  return { question: text, type: 'single', options: ['A', 'B'], answer: 'A' }
}

function serverSnap(chapterId, rows, rounds) {
  return {
    chapters: {
      [chapterId]: {
        questions: rows.map(([qid, payload, answer]) => ({ qid, payload, answer: answer == null ? null : answer })),
        rounds: (rounds || []).map((r) => ({
          rid: r.rid, qids: r.qids || [], answers: r.answers || [],
          currentIdx: r.currentIdx || 0, meta: r.meta || {},
        })),
      },
    },
  }
}

describe('bankModel identity and snapshot', () => {
  it('assigns stable ids and shares question objects between pool and rounds', () => {
    const q1 = q('一')
    const q2 = q('二')
    const state = {
      chapters: {
        c1: {
          id: 'c1',
          questions: [q1, q2],
          userAnswers: [1, undefined],
          quizSets: [{ questions: [q1], userAnswers: [1], currentIdx: 0 }],
        },
      },
    }
    expect(ensureBankIdentity(state)).toBe(true)
    const ch = state.chapters.c1
    expect(ch.questions[0]._qid).toMatch(/^q_/)
    expect(ch.questions[1]._qid).toMatch(/^q_/)
    expect(ch.quizSets[0]._rid).toMatch(/^r_/)
    expect(ch.quizSets[0].questions[0]).toBe(ch.questions[0])
    const qid = ch.questions[0]._qid
    const rid = ch.quizSets[0]._rid
    expect(ensureBankIdentity(state)).toBe(false)
    expect(ch.questions[0]._qid).toBe(qid)
    expect(ch.quizSets[0]._rid).toBe(rid)
  })

  it('keeps the active round by rid when remote rounds are inserted/deleted', () => {
    const q1 = q('一')
    const a = { questions: [q1], userAnswers: [undefined], currentIdx: 0, _rid: 'r_a' }
    const b = { questions: [q1], userAnswers: [undefined], currentIdx: 0, _rid: 'r_b' }
    const state = {
      chapters: {
        c1: {
          id: 'c1', questions: [q1], userAnswers: [undefined],
          quizSets: [a, b], currentQuizSetIdx: 1,
        },
      },
    }
    const snap = {
      chapters: {
        c1: {
          questions: [{ qid: 'q1', payload: q('一'), answer: null }],
          rounds: [
            { rid: 'r_new', qids: ['q1'], answers: [null], currentIdx: 0, meta: {} },
            { rid: 'r_b', qids: ['q1'], answers: [null], currentIdx: 0, meta: {} },
          ],
        },
      },
    }
    applyBankSnapshotToState(state, snap, ['c1'])
    expect(state.chapters.c1.quizSets.map((s) => s._rid)).toEqual(['r_new', 'r_b'])
    expect(state.chapters.c1.currentQuizSetIdx).toBe(1)
  })

  it('pins the explicitly selected round by id when a newer round arrives', () => {
    const q1 = q('一')
    const a = { questions: [q1], userAnswers: [0], currentIdx: 0, _rid: 'r_a' }
    const b = { questions: [q1], userAnswers: [null], currentIdx: 0, _rid: 'r_b' }
    const state = {
      chapters: {
        c1: {
          id: 'c1', questions: [q1], userAnswers: [0],
          quizSets: [a, b], currentQuizSetIdx: 0, currentQuizSetId: 'r_a',
        },
      },
    }
    const snap = {
      chapters: {
        c1: {
          questions: [{ qid: 'q1', payload: q('一'), answer: null }],
          rounds: [
            { rid: 'r_new', qids: ['q1'], answers: [null], currentIdx: 0, meta: {} },
            { rid: 'r_a', qids: ['q1'], answers: [0], currentIdx: 0, meta: {} },
            { rid: 'r_b', qids: ['q1'], answers: [null], currentIdx: 0, meta: {} },
          ],
        },
      },
    }
    applyBankSnapshotToState(state, snap, ['c1'])
    expect(state.chapters.c1.quizSets.map((s) => s._rid)).toEqual(['r_new', 'r_a', 'r_b'])
    expect(state.chapters.c1.currentQuizSetId).toBe('r_a')
    expect(state.chapters.c1.currentQuizSetIdx).toBe(1)
  })

  it('does not silently select another round when the pinned round was deleted', () => {
    const q1 = q('一')
    const b = { questions: [q1], userAnswers: [null], currentIdx: 0, _rid: 'r_b' }
    const state = {
      chapters: {
        c1: {
          id: 'c1', questions: [q1], userAnswers: [],
          quizSets: [b], currentQuizSetIdx: 0, currentQuizSetId: 'r_gone',
        },
      },
    }
    const snap = {
      chapters: {
        c1: {
          questions: [{ qid: 'q1', payload: q('一'), answer: null }],
          rounds: [
            { rid: 'r_new', qids: ['q1'], answers: [null], currentIdx: 0, meta: {} },
            { rid: 'r_b', qids: ['q1'], answers: [null], currentIdx: 0, meta: {} },
          ],
        },
      },
    }
    applyBankSnapshotToState(state, snap, ['c1'])
    expect(state.chapters.c1.currentQuizSetId).toBe('r_gone')
  })

  it('moves a round-only question into the shared pool', () => {
    const q1 = q('一')
    const roundQ = q('二')
    const state = {
      chapters: {
        c1: {
          id: 'c1', questions: [q1], userAnswers: [null],
          quizSets: [{ questions: [q1, roundQ], userAnswers: [null, null], currentIdx: 0 }],
        },
      },
    }
    ensureBankIdentity(state)
    expect(state.chapters.c1.questions).toContain(roundQ)
    expect(roundQ._qid).toMatch(/^q_/)
  })

  it('builds a snapshot without internal ids', () => {
    const q1 = q('一')
    const state = { chapters: { c1: { id: 'c1', questions: [q1], userAnswers: [1], quizSets: [{
      questions: [q1], userAnswers: [1], currentIdx: 1, createdAt: 7,
    }] } } }
    ensureBankIdentity(state)
    const snap = buildBankSnapshot(state)
    const row = snap.chapters.c1.questions[0]
    expect(row.qid).toBe(q1._qid)
    expect(row.payload._qid).toBeUndefined()
    expect(row.answer).toBe(1)
    expect(snap.chapters.c1.rounds[0].qids).toEqual([q1._qid])
    expect(snap.chapters.c1.rounds[0].meta.createdAt).toBe(7)
  })
})

describe('diffBankOps', () => {
  function seeded() {
    const q1 = q('一')
    const q2 = q('二')
    const state = { chapters: { c1: {
      id: 'c1', questions: [q1, q2], userAnswers: [1, 2],
      quizSets: [{ questions: [q1, q2], userAnswers: [1, 2], currentIdx: 0 }],
    } } }
    ensureBankIdentity(state)
    const base = baseFromSnapshot(buildBankSnapshot(state), 1)
    return { state, ch: state.chapters.c1, base }
  }

  it('uploads only the changed answer as question.answer', () => {
    const { state, ch, base } = seeded()
    ch.userAnswers[0] = 0
    const ops = diffBankOps(state, base)
    expect(ops).toEqual([{ type: 'question.answer', qid: ch.questions[0]._qid, answer: 0 }])
  })

  it('uploads a changed question content and leaves the answer field', () => {
    const { state, ch, base } = seeded()
    ch.questions[0].question = '改过'
    const ops = diffBankOps(state, base)
    expect(ops).toHaveLength(1)
    expect(ops[0].type).toBe('question.upsert')
    expect(ops[0].payload.question).toBe('改过')
    expect(ops[0].answer).toBe(1)
  })

  it('uploads round answers as a round-only record', () => {
    const { state, ch, base } = seeded()
    ch.quizSets[0].userAnswers[1] = 0
    const ops = diffBankOps(state, base)
    expect(ops).toHaveLength(1)
    expect(ops[0].type).toBe('round.upsert')
    expect(ops[0].questionIds).toHaveLength(2)
    expect(ops[0].userAnswers[1]).toBe(0)
  })

  it('never turns an unloaded/empty chapter skeleton into delete-all operations', () => {
    const { base } = seeded()
    const state = { chapters: {} }
    const ops = diffBankOps(state, base)
    expect(ops.some((o) => o.type === 'question.delete')).toBe(false)
    expect(ops.some((o) => o.type === 'round.delete')).toBe(false)
    const cleared = diffBankOps(state, base, { allowEmptyDeletes: true })
    expect(cleared.some((o) => o.type === 'question.delete')).toBe(true)
    expect(cleared.some((o) => o.type === 'round.delete')).toBe(true)
  })

  it('默认不因本地章节为空而删除全部服务端题库，明确清空时才允许', () => {
    const { state, base } = seeded()
    Object.values(state.chapters).forEach((ch) => {
      ch.questions = []
      ch.userAnswers = []
      ch.quizSets = []
    })
    expect(diffBankOps(state, base).some((o) => o.type === 'delete' || o.type.endsWith('.delete'))).toBe(false)
    const allowed = diffBankOps(state, base, { allowEmptyDeletes: true })
    expect(allowed.some((o) => o.type === 'question.delete')).toBe(true)
    expect(allowed.some((o) => o.type === 'round.delete')).toBe(true)
  })

  it('deletes a removed question after deleting affected rounds', () => {
    const { state, ch, base } = seeded()
    const qid = ch.questions[1]._qid
    ch.questions.pop()
    ch.userAnswers.pop()
    const ops = diffBankOps(state, base)
    expect(ops.some((o) => o.type === 'round.upsert')).toBe(true)
    expect(ops.some((o) => o.type === 'question.delete' && o.qid === qid)).toBe(true)
  })
})

describe('applyRemoteChanges three-way merge', () => {
  function seeded() {
    const q1 = q('一')
    const q2 = q('二')
    const state = { chapters: { c1: {
      id: 'c1', questions: [q1, q2], userAnswers: [1, 2],
      quizSets: [{ questions: [q1, q2], userAnswers: [1, 2], currentIdx: 0 }],
    } } }
    ensureBankIdentity(state)
    const base = baseFromSnapshot(buildBankSnapshot(state), 3)
    return { state, ch: state.chapters.c1, base }
  }

  it('applies a remote content change when local is clean', () => {
    const { state, ch, base } = seeded()
    const qid = ch.questions[0]._qid
    applyRemoteChanges(state, base, { questions: [{
      qid, chapterId: 'c1', payload: { ...q('一改'), _qid: 'ignored' }, answer: 1,
    }], rounds: [] })
    expect(ch.questions[0].question).toBe('一改')
    expect(ch.questions[0]._qid).toBe(qid)
  })

  it('keeps a locally changed answer while applying remote content', () => {
    const { state, ch, base } = seeded()
    const qid = ch.questions[0]._qid
    ch.userAnswers[0] = 9
    applyRemoteChanges(state, base, { questions: [{
      qid, chapterId: 'c1', payload: q('一改'), answer: 1,
    }], rounds: [] })
    expect(ch.questions[0].question).toBe('一改')
    expect(ch.userAnswers[0]).toBe(9)
    const ops = diffBankOps(state, base)
    expect(ops).toContainEqual({ type: 'question.answer', qid, answer: 9 })
  })

  it('removes a clean question and cleans round references on remote delete', () => {
    const { state, ch, base } = seeded()
    const qid = ch.questions[1]._qid
    applyRemoteChanges(state, base, { questions: [{ qid, deleted: true }], rounds: [] })
    expect(ch.questions.map((x) => x._qid)).not.toContain(qid)
    expect(ch.quizSets[0].questions.map((x) => x._qid)).not.toContain(qid)
    expect(ch.quizSets[0].userAnswers).toHaveLength(1)
  })

  it('does not delete a question with a local answer change and re-creates it with upsert', () => {
    const { state, ch, base } = seeded()
    const qid = ch.questions[1]._qid
    ch.userAnswers[1] = 9
    applyRemoteChanges(state, base, { questions: [{ qid, deleted: true }], rounds: [] })
    expect(ch.questions.map((x) => x._qid)).toContain(qid)
    const ops = diffBankOps(state, base)
    expect(ops).toContainEqual(expect.objectContaining({ type: 'question.upsert', qid }))
  })

  it('applies a remote chapter move without overwriting a locally changed answer', () => {
    const { state, ch, base } = seeded()
    state.chapters.c2 = { id: 'c2', questions: [], userAnswers: [], quizSets: [] }
    const qid = ch.questions[0]._qid
    ch.userAnswers[0] = 9
    applyRemoteChanges(state, base, { questions: [{
      qid, chapterId: 'c2', payload: q('一'), answer: 1,
    }], rounds: [] })
    expect(ch.questions.map((x) => x._qid)).not.toContain(qid)
    expect(state.chapters.c2.userAnswers[0]).toBe(9)
    const ops = diffBankOps(state, base)
    expect(ops).toContainEqual({ type: 'question.answer', qid, answer: 9 })
  })

  it('applies a remote round upsert when local round is clean', () => {
    const { state, ch, base } = seeded()
    const rid = ch.quizSets[0]._rid
    applyRemoteChanges(state, base, { questions: [], rounds: [{
      rid, chapterId: 'c1', questionIds: ch.questions.map((x) => x._qid),
      userAnswers: [7, 8], currentIdx: 1, meta: { createdAt: 8 }, deleted: false,
    }] })
    expect(ch.quizSets[0].userAnswers).toEqual([7, 8])
    expect(ch.quizSets[0].currentIdx).toBe(1)
  })
})

describe('initial migration and full reset', () => {
  it('aligns local legacy questions with server qids and keeps local-only questions', () => {
    const q1 = q('共同题')
    const qLocal = q('本地新题')
    const state = { chapters: { c1: {
      id: 'c1', questions: [q1, qLocal], userAnswers: [9, undefined],
      quizSets: [{ questions: [q1], userAnswers: [9], currentIdx: 0 }],
    } } }
    const snap = serverSnap('c1', [
      ['q_server', q('共同题'), 1],
      ['q_other', q('服务端独有'), null],
    ], [{ rid: 'r_server', qids: ['q_server'], answers: [1] }])
    mergeInitialServerBank(state, snap)
    const ch = state.chapters.c1
    expect(ch.questions.map((x) => x._qid)).toEqual(['q_server', 'q_other', expect.stringMatching(/^q_/)])
    expect(ch.questions[0]._qid).toBe('q_server')
    expect(ch.userAnswers[0]).toBe(9)
    expect(ch.quizSets[0]._rid).toBe('r_server')
    expect(ch.quizSets[0].userAnswers[0]).toBe(9)
    expect(ch.questions.some((x) => x.question === '本地新题')).toBe(true)
  })

  it('reconciles a full snapshot while keeping locally dirty fields', () => {
    const q1 = q('一')
    const q2 = q('二')
    const state = { chapters: { c1: {
      id: 'c1', questions: [q1, q2], userAnswers: [9, 2],
      quizSets: [{ questions: [q1, q2], userAnswers: [1, 2], currentIdx: 0 }],
    } } }
    ensureBankIdentity(state)
    const base = baseFromSnapshot(buildBankSnapshot(state), 3)
    const q1id = state.chapters.c1.questions[0]._qid
    const q2id = state.chapters.c1.questions[1]._qid
    const qLocal = q('本地新题')
    state.chapters.c1.questions.push(qLocal)
    state.chapters.c1.userAnswers.push(5)
    ensureBankIdentity(state)
    state.chapters.c1.userAnswers[0] = 7 // local dirty answer
    const snap = serverSnap('c1', [
      [q1id, q('一改'), 9],
    ], [])
    reconcileFullServerBank(state, base, snap, 4)
    const ch = state.chapters.c1
    expect(ch.questions[0].question).toBe('一改')
    expect(ch.userAnswers[0]).toBe(7)
    expect(ch.questions.some((x) => x.question === '二改')).toBe(false)
    expect(ch.questions.some((x) => x.question === '本地新题')).toBe(true)
    const ops = diffBankOps(state, base)
    expect(ops.some((o) => o.type === 'question.answer' && o.qid === q1id)).toBe(true)
    expect(ops.some((o) => o.type === 'question.delete' && o.qid === q2id)).toBe(false)
    expect(ops.some((o) => o.type === 'question.upsert' && o.payload.question === '本地新题')).toBe(true)
  })
})
