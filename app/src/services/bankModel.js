// ============================================================
// bankModel.js — 客户端结构化题库模型
// 本地仍保留完整缓存用于离线答题；与服务端交换时使用：
//   question: {qid, payload, answer(用户答案)}
//   round:    {rid, qids[], answers[], currentIdx, meta}
// 题目对象仅额外带 _qid，轮次额外带 _rid；服务端会剔除这些内部字段。
// ============================================================

export function newBankId(prefix) {
  const p = prefix || 'q'
  let rnd = ''
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    rnd = crypto.randomUUID().replace(/-/g, '')
  } else {
    rnd = Date.now().toString(36) + Math.random().toString(36).slice(2) +
      Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)
  }
  return p + '_' + rnd.slice(0, 32)
}

export function questionSignature(q) {
  if (!q || typeof q !== 'object') {
    try { return 'raw:' + JSON.stringify(q) } catch (e) { return 'raw:' + String(q) }
  }
  return JSON.stringify([
    q.question,
    q.type,
    q.answer,
    Array.isArray(q.options) ? q.options.join('|') : '',
  ])
}

function payloadOf(q) {
  const out = {}
  if (q && typeof q === 'object') {
    Object.keys(q).forEach((k) => {
      if (k !== '_qid' && k !== '_rid') out[k] = q[k]
    })
  }
  return out
}

function roundMetaOf(set) {
  const meta = {}
  Object.keys(set || {}).forEach((k) => {
    if (k === 'questions' || k === 'userAnswers' || k === 'currentIdx' || k === '_rid') return
    meta[k] = set[k]
  })
  return meta
}

function normalizeAnswer(a) {
  return a === undefined ? null : a
}

function meaningfulAnswer(a) {
  return a !== undefined && a !== null && a !== -1
}

/**
 * 保证本地题库有稳定 ID，并把轮次里的题目对象回指同一份题库对象。
 * 只在已经确定服务端基线之后调用；首次迁移由签名匹配完成，不能先随机造 ID。
 */
export function ensureBankIdentity(state) {
  if (!state || !state.chapters) return false
  let changed = false
  const usedQids = new Set()
  const usedRids = new Set()
  Object.keys(state.chapters).forEach((cid) => {
    const ch = state.chapters[cid]
    if (!ch || typeof ch !== 'object') return
    if (!Array.isArray(ch.questions)) { ch.questions = []; changed = true }
    if (!Array.isArray(ch.userAnswers)) { ch.userAnswers = []; changed = true }
    if (!Array.isArray(ch.quizSets)) { ch.quizSets = []; changed = true }

    const poolByQid = new Map()
    const sigToQid = new Map()
    ch.questions.forEach((q) => {
      if (!q || typeof q !== 'object') return
      let qid = q._qid
      if (!qid || usedQids.has(qid)) {
        qid = newBankId('q')
        q._qid = qid
        changed = true
      }
      usedQids.add(qid)
      if (!poolByQid.has(qid)) poolByQid.set(qid, q)
      const sig = questionSignature(q)
      if (!sigToQid.has(sig)) sigToQid.set(sig, qid)
    })

    ch.quizSets.forEach((set) => {
      if (!set || typeof set !== 'object') return
      if (!Array.isArray(set.questions)) { set.questions = []; changed = true }
      if (!Array.isArray(set.userAnswers)) { set.userAnswers = []; changed = true }
      if (!set._rid || usedRids.has(set._rid)) {
        set._rid = newBankId('r')
        changed = true
      }
      usedRids.add(set._rid)
      for (let i = 0; i < set.questions.length; i++) {
        let q = set.questions[i]
        if (!q || typeof q !== 'object') continue
        let qid = q._qid
        if (!qid || !poolByQid.has(qid)) {
          const sig = questionSignature(q)
          if (!qid || !poolByQid.has(qid)) qid = sigToQid.get(sig) || null
          if (!qid) {
            qid = newBankId('q')
            q._qid = qid
            ch.questions.push(q)
            ch.userAnswers.push(undefined)
            if (!sigToQid.has(sig)) sigToQid.set(sig, qid)
            changed = true
          }
          const poolQ = poolByQid.get(qid)
          if (poolQ) {
            // 同题共用对象，修改标签等题面字段时各轮次保持一致。
            if (set.questions[i] !== poolQ) { set.questions[i] = poolQ; changed = true }
            q = poolQ
          }
        }
        if (q._qid !== qid) { q._qid = qid; changed = true }
        if (!poolByQid.has(qid)) {
          poolByQid.set(qid, q)
          if (!ch.questions.includes(q)) { ch.questions.push(q); ch.userAnswers.push(undefined); changed = true }
        }
      }
    })

    if (ch.userAnswers.length !== ch.questions.length) {
      ch.userAnswers.length = ch.questions.length
      changed = true
    }
    ch.quizSets.forEach((set) => {
      if (!Array.isArray(set.userAnswers)) set.userAnswers = []
      while (set.userAnswers.length < set.questions.length) set.userAnswers.push(undefined)
      if (set.userAnswers.length > set.questions.length) {
        set.userAnswers.length = set.questions.length
        changed = true
      }
    })
  })
  return changed
}

export function buildBankSnapshot(state) {
  const snap = { chapters: {} }
  if (!state || !state.chapters) return snap
  Object.keys(state.chapters).forEach((cid) => {
    const ch = state.chapters[cid]
    if (!ch || typeof ch !== 'object') return
    const questions = []
    const qByQid = new Map()
    ;(Array.isArray(ch.questions) ? ch.questions : []).forEach((q, i) => {
      if (!q || !q._qid || qByQid.has(q._qid)) return
      const entry = {
        qid: q._qid,
        payload: payloadOf(q),
        answer: normalizeAnswer((ch.userAnswers || [])[i]),
      }
      questions.push(entry)
      qByQid.set(entry.qid, entry)
    })
    const rounds = []
    ;(Array.isArray(ch.quizSets) ? ch.quizSets : []).forEach((set) => {
      if (!set || typeof set !== 'object') return
      const qids = []
      const answers = []
      ;(Array.isArray(set.questions) ? set.questions : []).forEach((q, i) => {
        const qid = q && q._qid
        if (!qid || !qByQid.has(qid)) return
        qids.push(qid)
        answers.push(normalizeAnswer((set.userAnswers || [])[i]))
      })
      if (!set._rid) return
      rounds.push({
        rid: set._rid,
        qids,
        answers,
        currentIdx: Number.isInteger(set.currentIdx) ? set.currentIdx : 0,
        meta: roundMetaOf(set),
      })
    })
    snap.chapters[cid] = { questions, rounds }
  })
  return snap
}

/**
 * 将规范化快照写回本地。只替换题库三个字段，章节元数据/策略不动。
 * 题目对象在题库和轮次间共享同一引用。
 */
export function applyBankSnapshotToState(state, snap, chapterIds) {
  if (!state || !state.chapters || !snap) return
  const ids = chapterIds || Object.keys(snap.chapters || {})
  ids.forEach((cid) => {
    const ch = state.chapters[cid]
    const sc = snap.chapters && snap.chapters[cid]
    if (!ch || !sc) return
    // 正在作答的轮次按 _rid 记忆；远端增删轮次后不能仅靠旧下标。
    const currentBefore = Array.isArray(ch.quizSets) ? ch.quizSets[ch.currentQuizSetIdx] : null
    const currentRid = ch.currentQuizSetId || (currentBefore && currentBefore._rid)
    const qMap = new Map()
    const questions = []
    const userAnswers = []
    ;(sc.questions || []).forEach((row) => {
      const q = (row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload))
        ? { ...row.payload }
        : { value: row.payload }
      q._qid = row.qid
      qMap.set(row.qid, q)
      questions.push(q)
      userAnswers.push(normalizeAnswer(row.answer))
    })
    const quizSets = []
    ;(sc.rounds || []).forEach((row) => {
      const qs = []
      const ans = []
      ;(row.qids || []).forEach((qid, i) => {
        const q = qMap.get(qid)
        if (!q) return
        qs.push(q)
        ans.push(normalizeAnswer((row.answers || [])[i]))
      })
      const set = { ...(row.meta || {}), questions: qs, userAnswers: ans, currentIdx: row.currentIdx || 0, _rid: row.rid }
      quizSets.push(set)
    })
    ch.questions = questions
    ch.userAnswers = userAnswers
    ch.quizSets = quizSets
    if (quizSets.length > 0) {
      if (currentRid) {
        const keptIdx = quizSets.findIndex((s) => s._rid === currentRid)
        ch.currentQuizSetId = currentRid
        if (keptIdx >= 0) {
          ch.currentQuizSetIdx = keptIdx
        } else {
          // 当前轮被删除时保持“无当前轮”，由界面提示选择；绝不因下标变化自动落到上一轮。
          const idx = ch.currentQuizSetIdx
          if (typeof idx !== 'number' || idx < 0 || idx >= quizSets.length) {
            ch.currentQuizSetIdx = Math.max(0, quizSets.length - 1)
          }
        }
      } else {
        const idx = ch.currentQuizSetIdx
        if (typeof idx !== 'number' || idx < 0 || idx >= quizSets.length) {
          ch.currentQuizSetIdx = quizSets.length - 1
        }
        const selected = quizSets[ch.currentQuizSetIdx]
        if (selected && selected._rid) ch.currentQuizSetId = selected._rid
      }
    } else {
      ch.currentQuizSetIdx = 0
      delete ch.currentQuizSetId
    }
  })
}

// 双 32 位字符串哈希（64 位），用于判断本地条目有没有相对基线变化。
export function bankHash(str) {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  const s = String(str)
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 16777619)
    h2 = Math.imul(h2 ^ c, 0x85ebca6b)
    h2 ^= h2 >>> 13
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0')
}

function answerHash(a) {
  return bankHash(JSON.stringify(normalizeAnswer(a)))
}

function snapshotHashes(snap) {
  const q = {}
  const r = {}
  Object.keys((snap && snap.chapters) || {}).forEach((cid) => {
    const sc = snap.chapters[cid]
    ;(sc.questions || []).forEach((entry) => {
      q[entry.qid] = {
        c: bankHash(JSON.stringify([cid, entry.payload])),
        a: answerHash(entry.answer),
      }
    })
    ;(sc.rounds || []).forEach((entry) => {
      r[entry.rid] = bankHash(JSON.stringify([
        cid,
        entry.qids,
        (entry.answers || []).map(normalizeAnswer),
        entry.currentIdx || 0,
        entry.meta || {},
      ]))
    })
  })
  return { q, r }
}

export function baseFromSnapshot(snap, rev) {
  const h = snapshotHashes(snap)
  return { rev: rev || 1, q: h.q, r: h.r }
}

export function currentBaseFromState(state) {
  return baseFromSnapshot(buildBankSnapshot(state), 0)
}

function isDirtyRound(local, baseVal) {
  return !!local && local !== baseVal
}

function qEntryByQid(snap) {
  const index = new Map()
  Object.keys(snap.chapters || {}).forEach((cid) => {
    ;(snap.chapters[cid].questions || []).forEach((entry) => index.set(entry.qid, { cid, entry }))
  })
  return index
}

function roundEntryByRid(snap) {
  const index = new Map()
  Object.keys(snap.chapters || {}).forEach((cid) => {
    ;(snap.chapters[cid].rounds || []).forEach((entry) => index.set(entry.rid, { cid, entry }))
  })
  return index
}

function removeQuestion(snap, qid) {
  const idx = qEntryByQid(snap).get(qid)
  if (!idx) return false
  const list = snap.chapters[idx.cid].questions
  const p = list.indexOf(idx.entry)
  if (p < 0) return false
  list.splice(p, 1)
  return true
}

function addQuestion(snap, chapterId, entry) {
  if (!snap.chapters[chapterId]) snap.chapters[chapterId] = { questions: [], rounds: [] }
  const c = snap.chapters[chapterId]
  if (!c.questions.some((q) => q.qid === entry.qid)) c.questions.push(entry)
}

function removeRound(snap, rid) {
  const idx = roundEntryByRid(snap).get(rid)
  if (!idx) return false
  const list = snap.chapters[idx.cid].rounds
  const p = list.indexOf(idx.entry)
  if (p < 0) return false
  list.splice(p, 1)
  return true
}

function addRound(snap, chapterId, entry) {
  if (!snap.chapters[chapterId]) snap.chapters[chapterId] = { questions: [], rounds: [] }
  const c = snap.chapters[chapterId]
  const old = c.rounds.findIndex((r) => r.rid === entry.rid)
  if (old >= 0) c.rounds[old] = entry
  else c.rounds.push(entry)
}

// 删除题目后清理所有轮次里的悬空引用。返回有改动的章节目录。
function cleanRoundReferences(snap) {
  const changed = new Set()
  Object.keys(snap.chapters || {}).forEach((cid) => {
    const sc = snap.chapters[cid]
    const qids = new Set((sc.questions || []).map((q) => q.qid))
    ;(sc.rounds || []).forEach((round) => {
      let touched = false
      const qids2 = []
      const ans2 = []
      ;(round.qids || []).forEach((qid, i) => {
        if (!qids.has(qid)) { touched = true; return }
        qids2.push(qid)
        ans2.push(normalizeAnswer((round.answers || [])[i]))
      })
      if (touched) {
        round.qids = qids2
        round.answers = ans2
        round.currentIdx = Math.max(0, Math.min(Number(round.currentIdx) || 0, Math.max(0, qids2.length - 1)))
        changed.add(cid)
      }
    })
    // 变为空轮的记录直接删除（若客户端仍持有，它会在增量上传中删除）。
    const before = sc.rounds.length
    sc.rounds = sc.rounds.filter((round) => Array.isArray(round.qids) && round.qids.length > 0)
    if (sc.rounds.length !== before) changed.add(cid)
  })
  return changed
}

/**
 * 应用服务端增量变更（含墓碑）。采用按字段三方合并：
 * - 本地相对基线改过的字段保持本地（随后增量上传，服务端不丢其他端修改）
 * - 本地未改的字段采用服务端值
 * 返回值：新的变更章节集合；base 会被直接更新，调用方需在成功后持久化。
 */
export function applyRemoteChanges(state, base, remote) {
  if (!remote || !Array.isArray(remote.questions) || !Array.isArray(remote.rounds)) {
    return { changedChapters: [], base }
  }
  const snap = buildBankSnapshot(state)
  const localHashes = snapshotHashes(snap).q
  const localRounds = snapshotHashes(snap).r
  const qIndex = qEntryByQid(snap)
  const rIndex = roundEntryByRid(snap)
  const changedChapters = new Set()

  ;(remote.questions || []).forEach((item) => {
    if (!item || !item.qid) return
    const local = qIndex.get(item.qid)
    const b = base.q[item.qid]
    // q 的答案与内容分开判断；本地改过的字段保留，未改的采用服务端值。
    const localC = local ? localHashes[item.qid].c : null
    const localA = local ? localHashes[item.qid].a : null
    const contentDirty = local ? (b ? localC !== b.c : true) : false
    const answerDirty = local ? (b ? localA !== b.a : true) : false

    if (item.deleted) {
      if (local) {
        if (!contentDirty && !answerDirty) {
          removeQuestion(snap, item.qid)
          changedChapters.add(local.cid)
        }
        // 本地未改 → 删除；本地有改动 → 保留。
        // 无论哪种情况，服务端都不存在这道题了：移除基线，后续用 upsert 复活，
        // 否则只改过答案的本地题会错误地发送 question.answer 并被服务端拒绝。
      }
      delete base.q[item.qid]
      return
    }
    if (!item.payload || typeof item.payload !== 'object' || Array.isArray(item.payload)) return
    const rHash = {
      c: bankHash(JSON.stringify([item.chapterId, item.payload])),
      a: answerHash(item.answer),
    }
    const targetCid = item.chapterId
    if (!local) {
      if (state.chapters && state.chapters[targetCid]) {
        addQuestion(snap, targetCid, { qid: item.qid, payload: item.payload, answer: normalizeAnswer(item.answer) })
        changedChapters.add(targetCid)
        base.q[item.qid] = rHash
      }
      return
    }
    let target = local
    if (targetCid !== local.cid && state.chapters && state.chapters[targetCid] && !contentDirty) {
      // 章节迁移时也要保留本地未上传的答案；否则会把刚答的题覆盖成服务端旧答案。
      const keepAnswer = answerDirty ? local.entry.answer : normalizeAnswer(item.answer)
      removeQuestion(snap, item.qid)
      addQuestion(snap, targetCid, { qid: item.qid, payload: item.payload, answer: keepAnswer })
      changedChapters.add(local.cid)
      changedChapters.add(targetCid)
      const nb = b ? { ...b } : {}
      nb.c = rHash.c
      if (!answerDirty) nb.a = rHash.a
      else delete nb.a
      base.q[item.qid] = nb
      return
    }
    if (!contentDirty) {
      target.entry.payload = item.payload
      changedChapters.add(target.cid)
      if (!b || b.c !== rHash.c) base.q[item.qid] = { ...(base.q[item.qid] || {}), c: rHash.c }
    }
    if (!answerDirty) {
      target.entry.answer = normalizeAnswer(item.answer)
      changedChapters.add(target.cid)
      if (!b || b.a !== rHash.a) base.q[item.qid] = { ...(base.q[item.qid] || {}), a: rHash.a }
    }
  })

  ;(remote.rounds || []).forEach((item) => {
    if (!item || !item.rid) return
    const local = rIndex.get(item.rid)
    const b = base.r[item.rid]
    const dirty = local ? isDirtyRound(localRounds[item.rid], b) : false
    if (item.deleted) {
      if (local && !dirty) {
        removeRound(snap, item.rid)
        delete base.r[item.rid]
        changedChapters.add(local.cid)
      } else if (!local) {
        delete base.r[item.rid]
      }
      return
    }
    const qids = Array.isArray(item.questionIds) ? item.questionIds : []
    const qmap = qEntryByQid(snap)
    if (qids.some((qid) => !qmap.has(qid))) return // 引用题尚未对齐，交给下次全量/增量
    const entry = {
      rid: item.rid,
      qids,
      answers: (item.userAnswers || []).map(normalizeAnswer),
      currentIdx: item.currentIdx || 0,
      meta: (item.meta && typeof item.meta === 'object' && !Array.isArray(item.meta)) ? item.meta : {},
    }
    const hash = bankHash(JSON.stringify([item.chapterId, entry.qids, entry.answers, entry.currentIdx, entry.meta]))
    if (!local) {
      if (state.chapters && state.chapters[item.chapterId]) {
        addRound(snap, item.chapterId, entry)
        changedChapters.add(item.chapterId)
        base.r[item.rid] = hash
      }
      return
    }
    if (dirty) return
    if (local.cid !== item.chapterId) {
      removeRound(snap, item.rid)
      addRound(snap, item.chapterId, entry)
      changedChapters.add(local.cid)
      changedChapters.add(item.chapterId)
    } else {
      const idx = snap.chapters[local.cid].rounds.indexOf(local.entry)
      if (idx >= 0) snap.chapters[local.cid].rounds[idx] = entry
      changedChapters.add(local.cid)
    }
    base.r[item.rid] = hash
  })

  if (changedChapters.size > 0) {
    cleanRoundReferences(snap).forEach((cid) => changedChapters.add(cid))
    applyBankSnapshotToState(state, snap, Array.from(changedChapters))
  }
  return { changedChapters: Array.from(changedChapters), base }
}

/**
 * 用完整服务端快照做三方合并（reset 或首次迁移）。
 * 本地领先基线的改动保留并等待上传；本地未改的实体采用服务端。
 */
export function reconcileFullServerBank(state, base, serverSnap, rev) {
  const snap = buildBankSnapshot(state)
  const localHashes = snapshotHashes(snap)
  const oldQ = base.q
  const oldR = base.r
  const remoteQ = new Map()
  const remoteR = new Map()
  Object.keys(serverSnap.chapters || {}).forEach((cid) => {
    ;(serverSnap.chapters[cid].questions || []).forEach((row) => remoteQ.set(row.qid, { cid, row }))
    ;(serverSnap.chapters[cid].rounds || []).forEach((row) => remoteR.set(row.rid, { cid, row }))
  })
  const changed = new Set()
  const qIndex = qEntryByQid(snap)

  // 1) 本地已有题目：服务端有则字段合并；服务端无则按墓碑/本地新增决策。
  qIndex.forEach(({ cid, entry }, qid) => {
    const remote = remoteQ.get(qid)
    const localH = localHashes.q[qid]
    const b = oldQ[qid]
    if (!remote) {
      if (b) {
        const dirty = localH.c !== b.c || localH.a !== b.a
        if (!dirty) {
          removeQuestion(snap, qid)
          changed.add(cid)
        }
        // 服务端完整快照已无此题：基线删除。本地有改动时下次用 upsert 复活；
        // 只改过答案也必须 upsert，不能发 answer 去更新一个已被删除的 qid。
        delete base.q[qid]
      }
      // base 不存在 → 本地新增，保留上传
      return
    }
    const rHash = {
      c: bankHash(JSON.stringify([remote.cid, remote.row.payload])),
      a: answerHash(remote.row.answer),
    }
    const contentDirty = b ? localH.c !== b.c : true
    const answerDirty = b ? localH.a !== b.a : true
    if (remote.cid !== cid && !contentDirty) {
      removeQuestion(snap, qid)
      addQuestion(snap, remote.cid, {
        qid,
        payload: remote.row.payload,
        answer: answerDirty ? entry.answer : normalizeAnswer(remote.row.answer),
      })
      changed.add(cid); changed.add(remote.cid)
    } else {
      if (!contentDirty) entry.payload = remote.row.payload
      if (!answerDirty) entry.answer = normalizeAnswer(remote.row.answer)
      changed.add(cid)
    }
    const nb = b ? { ...b } : {}
    if (!contentDirty) nb.c = rHash.c
    else delete nb.c
    if (!answerDirty) nb.a = rHash.a
    else delete nb.a
    if (nb.c === undefined && nb.a === undefined) delete base.q[qid]
    else base.q[qid] = nb
  })
  // 2) 服务端新增题目（或本地缺失）
  remoteQ.forEach((remote, qid) => {
    if (qIndex.has(qid)) return
    if (state.chapters && state.chapters[remote.cid]) {
      addQuestion(snap, remote.cid, { qid, payload: remote.row.payload, answer: normalizeAnswer(remote.row.answer) })
      changed.add(remote.cid)
      base.q[qid] = {
        c: bankHash(JSON.stringify([remote.cid, remote.row.payload])),
        a: answerHash(remote.row.answer),
      }
    }
  })

  // 3) 轮次合并
  const rIndex = roundEntryByRid(snap)
  rIndex.forEach(({ cid, entry }, rid) => {
    const remote = remoteR.get(rid)
    const h = localHashes.r[rid]
    const b = oldR[rid]
    if (!remote) {
      if (b) {
        const dirty = h !== b
        if (!dirty) {
          removeRound(snap, rid); delete base.r[rid]; changed.add(cid)
        }
      }
      return
    }
    const dirty = b ? h !== b : true
    if (dirty) return
    const qmap = qEntryByQid(snap)
    const qids = remote.row.qids || []
    if (qids.some((qid) => !qmap.has(qid))) return
    const newEntry = {
      rid,
      qids,
      answers: (remote.row.answers || []).map(normalizeAnswer),
      currentIdx: remote.row.currentIdx || 0,
      meta: remote.row.meta || {},
    }
    const idx = snap.chapters[cid].rounds.indexOf(entry)
    if (idx >= 0) snap.chapters[cid].rounds[idx] = newEntry
    changed.add(cid)
    base.r[rid] = bankHash(JSON.stringify([
      remote.cid, newEntry.qids, newEntry.answers, newEntry.currentIdx, newEntry.meta,
    ]))
  })
  remoteR.forEach((remote, rid) => {
    if (rIndex.has(rid)) return
    const qmap = qEntryByQid(snap)
    const qids = remote.row.qids || []
    if (qids.some((qid) => !qmap.has(qid))) return
    if (!state.chapters || !state.chapters[remote.cid]) return
    addRound(snap, remote.cid, {
      rid,
      qids,
      answers: (remote.row.answers || []).map(normalizeAnswer),
      currentIdx: remote.row.currentIdx || 0,
      meta: remote.row.meta || {},
    })
    changed.add(remote.cid)
    base.r[rid] = bankHash(JSON.stringify([
      remote.cid, qids, (remote.row.answers || []).map(normalizeAnswer),
      remote.row.currentIdx || 0, remote.row.meta || {},
    ]))
  })

  if (changed.size > 0) {
    cleanRoundReferences(snap).forEach((cid) => changed.add(cid))
    applyBankSnapshotToState(state, snap, Array.from(changed))
  }
  base.rev = rev || base.rev || 1
  return { changedChapters: Array.from(changed), base }
}

/**
 * 用本地题库生成待上传操作。base 可为空（全部新增）。
 */
export function diffBankOps(state, base, options) {
  const snap = buildBankSnapshot(state)
  const qNow = snapshotHashes(snap).q
  const rNow = snapshotHashes(snap).r
  const bq = (base && base.q) || {}
  const br = (base && base.r) || {}
  const upserts = []
  const answers = []
  const deletes = []
  const roundDeletes = []
  const roundUpserts = []

  Object.keys(snap.chapters || {}).forEach((cid) => {
    const sc = snap.chapters[cid]
    ;(sc.questions || []).forEach((entry) => {
      const b = bq[entry.qid]
      if (!b || b.c !== qNow[entry.qid].c) {
        upserts.push({
          type: 'question.upsert', qid: entry.qid, chapterId: cid,
          payload: entry.payload, answer: normalizeAnswer(entry.answer),
        })
      } else if (b.a !== qNow[entry.qid].a) {
        answers.push({
          type: 'question.answer', qid: entry.qid,
          answer: normalizeAnswer(entry.answer),
        })
      }
    })
    ;(sc.rounds || []).forEach((entry) => {
      const b = br[entry.rid]
      const h = rNow[entry.rid]
      if (!b || b !== h) {
        roundUpserts.push({
          type: 'round.upsert', rid: entry.rid, chapterId: cid,
          questionIds: entry.qids, userAnswers: entry.answers.map(normalizeAnswer),
          currentIdx: entry.currentIdx || 0, meta: entry.meta || {},
        })
      }
    })
  })
  // 极端保护：若本地章节骨架整体不存在（不是“清空题目”，而是账号状态未加载），
  // 绝不能把服务端题库误判为全部删除。正常章节内删题不受影响。
  // 若本地题库整体为空而基线有数据，默认同样视为“数据还没加载”，只有调用方
  // 明确记录了用户清空意图时才允许全部删除。
  const hasAnyChapter = Object.keys(snap.chapters || {}).length > 0
  const emptyLocal = Object.keys(qNow).length === 0 && Object.keys(rNow).length === 0
  const baseHasData = Object.keys(bq).length > 0 || Object.keys(br).length > 0
  const allowEmptyDelete = !baseHasData || emptyLocal === false || !!(options && options.allowEmptyDeletes)
  // 明确清空意图下，连章节骨架被一起删除时也要允许清理服务端题库；
  // 没有该意图时，无章节骨架仍视为账号状态未加载，保持保护。
  const allowDelete = hasAnyChapter || !!(options && options.allowEmptyDeletes)
  if (allowDelete && allowEmptyDelete) {
    Object.keys(bq).forEach((qid) => {
      if (!qNow[qid]) deletes.push({ type: 'question.delete', qid })
    })
    Object.keys(br).forEach((rid) => {
      if (!rNow[rid]) roundDeletes.push({ type: 'round.delete', rid })
    })
  }
  // 依赖顺序：先建题，再写答案；先删轮，再删题；最后写轮次。
  return [...upserts, ...answers, ...roundDeletes, ...deletes, ...roundUpserts]
}

/**
 * 首次迁移：将服务端题库按题目签名与本机旧题库对齐，
 * 保留本地独有题目/轮次和本地较完整答案；匹配到的题面采用服务端版本。
 */
export function mergeInitialServerBank(state, serverSnap) {
  const merged = { chapters: {} }
  const serverChapters = serverSnap.chapters || {}
  const serverUsedQid = new Set()
  const serverUsedRid = new Set()

  Object.keys(serverChapters).forEach((cid) => {
    merged.chapters[cid] = { questions: [], rounds: [] }
  })

  Object.keys(state.chapters || {}).forEach((cid) => {
    const ch = state.chapters[cid]
    const localPool = Array.isArray(ch.questions) ? ch.questions : []
    const localAnswers = Array.isArray(ch.userAnswers) ? ch.userAnswers : []
    const server = serverChapters[cid] || { questions: [], rounds: [] }
    const serverQ = new Map()
    server.questions.forEach((row) => serverQ.set(row.qid, row))
    const queueBySig = new Map()
    server.questions.forEach((row) => {
      const sig = questionSignature(row.payload)
      if (!queueBySig.has(sig)) queueBySig.set(sig, [])
      queueBySig.get(sig).push(row)
    })
    const qObjToQid = new WeakMap()
    const qidToEntry = new Map()
    const localOnlyOrder = []
    const usedLocalQids = new Set()

    const takeServerFor = (q, preferQid) => {
      if (preferQid && serverQ.has(preferQid) && !serverUsedQid.has(preferQid)) {
        serverUsedQid.add(preferQid)
        return serverQ.get(preferQid)
      }
      const sig = questionSignature(q)
      const queue = queueBySig.get(sig) || []
      while (queue.length) {
        const row = queue.shift()
        if (!serverUsedQid.has(row.qid)) {
          serverUsedQid.add(row.qid)
          return row
        }
      }
      return null
    }
    const addEntry = (row, localAns, isLocal) => {
      let entry = qidToEntry.get(row.qid)
      if (!entry) {
        entry = {
          qid: row.qid,
          payload: isLocal ? payloadOf(row.payload) : row.payload,
          answer: isLocal ? normalizeAnswer(localAns) : normalizeAnswer(row.answer),
        }
        if (isLocal && meaningfulAnswer(localAns)) entry.answer = normalizeAnswer(localAns)
        qidToEntry.set(row.qid, entry)
      }
      return entry
    }
    // 本地题面池
    localPool.forEach((q, i) => {
      if (!q || typeof q !== 'object') return
      const pref = q._qid && !serverUsedQid.has(q._qid) ? q._qid : null
      const srv = takeServerFor(q, pref)
      if (srv) {
        qObjToQid.set(q, srv.qid)
        const entry = addEntry(srv, localAnswers[i], false)
        if (meaningfulAnswer(localAnswers[i])) entry.answer = normalizeAnswer(localAnswers[i])
      } else {
        let qid = (q._qid && !usedLocalQids.has(q._qid)) ? q._qid : newBankId('q')
        usedLocalQids.add(qid)
        const entry = { qid, payload: payloadOf(q), answer: normalizeAnswer(localAnswers[i]) }
        qidToEntry.set(qid, entry)
        qObjToQid.set(q, qid)
        localOnlyOrder.push(entry)
      }
    })
    // 轮次题目对象（可能来自题面池外）
    ;(ch.quizSets || []).forEach((set) => {
      ;((set && set.questions) || []).forEach((q) => {
        if (!q || typeof q !== 'object' || qObjToQid.has(q)) return
        const pref = q._qid && !serverUsedQid.has(q._qid) ? q._qid : null
        const srv = takeServerFor(q, pref)
        if (srv) {
          qObjToQid.set(q, srv.qid)
          addEntry(srv, undefined, false)
        } else {
          let qid = (q._qid && !usedLocalQids.has(q._qid)) ? q._qid : newBankId('q')
          usedLocalQids.add(qid)
          const entry = { qid, payload: payloadOf(q), answer: null }
          qidToEntry.set(qid, entry)
          qObjToQid.set(q, qid)
          localOnlyOrder.push(entry)
        }
      })
    })
    // 服务端独有的题目
    server.questions.forEach((row) => {
      if (serverUsedQid.has(row.qid)) return
      serverUsedQid.add(row.qid)
      qidToEntry.set(row.qid, { qid: row.qid, payload: row.payload, answer: normalizeAnswer(row.answer) })
    })
    // 最终题目顺序：服务端顺序 + 本地独有
    const finalQuestions = []
    server.questions.forEach((row) => {
      const e = qidToEntry.get(row.qid)
      if (e) finalQuestions.push(e)
    })
    localOnlyOrder.forEach((e) => { if (!finalQuestions.includes(e)) finalQuestions.push(e) })
    // 题面池里本地独有的题若已经在服务端顺序里也加入
    qidToEntry.forEach((e) => { if (!finalQuestions.includes(e)) finalQuestions.push(e) })

    // 轮次匹配
    const serverRQueue = new Map()
    server.rounds.forEach((row) => {
      const key = (row.qids || []).join('\u0001')
      if (!serverRQueue.has(key)) serverRQueue.set(key, [])
      serverRQueue.get(key).push(row)
    })
    const finalRounds = []
    ;(ch.quizSets || []).forEach((set) => {
      if (!set || !Array.isArray(set.questions)) return
      const qids = []
      set.questions.forEach((q) => {
        const qid = qObjToQid.get(q)
        if (qid) qids.push(qid)
      })
      if (qids.length === 0) return
      const key = qids.join('\u0001')
      const queue = serverRQueue.get(key) || []
      let srv = null
      while (queue.length) {
        const row = queue.shift()
        if (!serverUsedRid.has(row.rid)) { srv = row; break }
      }
      if (srv) {
        serverUsedRid.add(srv.rid)
        const answers = qids.map((qid, i) => {
          const localA = (set.userAnswers || [])[i]
          const srvA = (srv.answers || [])[i]
          return meaningfulAnswer(localA) ? normalizeAnswer(localA) : normalizeAnswer(srvA)
        })
        finalRounds.push({
          rid: srv.rid,
          qids,
          answers,
          currentIdx: Number.isInteger(set.currentIdx) && set.currentIdx >= 0 ? set.currentIdx : (srv.currentIdx || 0),
          meta: { ...(srv.meta || {}), ...roundMetaOf(set) },
        })
      } else {
        let rid = set._rid && !serverUsedRid.has(set._rid) ? set._rid : newBankId('r')
        serverUsedRid.add(rid)
        finalRounds.push({
          rid,
          qids,
          answers: qids.map((_, i) => normalizeAnswer((set.userAnswers || [])[i])),
          currentIdx: Number.isInteger(set.currentIdx) ? set.currentIdx : 0,
          meta: roundMetaOf(set),
        })
      }
    })
    // 服务端独有轮次（排在后）
    server.rounds.forEach((row) => {
      if (serverUsedRid.has(row.rid)) return
      // 如果服务端轮次的 qids 里有刚被本地对齐的题，仍然保留服务端版本
      const exists = finalRounds.some((r) => r.rid === row.rid)
      if (!exists) {
        finalRounds.push({
          rid: row.rid,
          qids: row.qids || [],
          answers: (row.answers || []).map(normalizeAnswer),
          currentIdx: row.currentIdx || 0,
          meta: row.meta || {},
        })
        serverUsedRid.add(row.rid)
      }
    })
    // 去掉题面引用缺失的轮次题
    const qidsSet = new Set(finalQuestions.map((q) => q.qid))
    finalRounds.forEach((round) => {
      const nq = []
      const na = []
      round.qids.forEach((qid, i) => {
        if (!qidsSet.has(qid)) return
        nq.push(qid)
        na.push(normalizeAnswer((round.answers || [])[i]))
      })
      round.qids = nq
      round.answers = na
    })
    merged.chapters[cid] = {
      questions: finalQuestions,
      rounds: finalRounds.filter((r) => r.qids.length > 0),
    }
  })

  // 服务端有、本地账号里没有的章节：没有章节元数据时不建立，否则会变成无归属孤儿。
  const missingServerChapters = []
  Object.keys(serverChapters).forEach((cid) => {
    if (!state.chapters || !state.chapters[cid]) {
      missingServerChapters.push(cid)
      merged.chapters[cid] = {
        questions: (serverChapters[cid].questions || []).map((row) => ({
          qid: row.qid, payload: row.payload, answer: normalizeAnswer(row.answer),
        })),
        rounds: (serverChapters[cid].rounds || []).map((row) => ({
          rid: row.rid,
          qids: row.qids || [],
          answers: (row.answers || []).map(normalizeAnswer),
          currentIdx: row.currentIdx || 0,
          meta: row.meta || {},
        })),
      }
    }
  })
  applyBankSnapshotToState(state, merged, Object.keys(state.chapters || {}))
  return { merged, missingServerChapters }
}

export function questionPayloadOf(q) { return payloadOf(q) }
