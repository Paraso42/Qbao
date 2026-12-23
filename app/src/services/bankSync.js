// ============================================================
// bankSync.js — 题库独立同步引擎
// 账号状态由 sync.js 同步；本引擎只传输题目/轮次/答案的增量变更，
// 并按“本地优先、字段级三方合并”处理多端冲突。
// ============================================================
import { fetchWithAuth, effectiveToken } from './api'
import { loadMisc, saveMisc } from './stateDb'
import { isAccountSwitching, persistMergedState } from './sync'
import {
  ensureBankIdentity,
  baseFromSnapshot,
  diffBankOps,
  applyRemoteChanges,
  reconcileFullServerBank,
  mergeInitialServerBank,
  bankHash,
} from './bankModel'

const BASE_KEY = 'bank_base_v1'
const CLEAR_KEY_PREFIX = 'qbao_bank_clear_all_v1'
const BATCH_OPS = 200
const MAX_BATCH_BYTES = 8 * 1024 * 1024
const MAX_BATCHES_PER_FLUSH = 100

function errorText(data, fallback) {
  return (data && (data.error || data.message)) || fallback
}

function hashAnswer(a) {
  return bankHash(JSON.stringify(a === undefined ? null : a))
}

function hashQuestionPayload(chapterId, payload) {
  return bankHash(JSON.stringify([chapterId, payload]))
}

function hashRound(op) {
  return bankHash(JSON.stringify([
    op.chapterId,
    op.questionIds,
    (op.userAnswers || []).map((a) => (a === undefined ? null : a)),
    op.currentIdx || 0,
    op.meta || {},
  ]))
}

function jsonBytes(value) {
  const s = JSON.stringify(value)
  try {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s).length
  } catch (e) { /* ignore */ }
  return s.length * 2
}

// 单题允许 512 KiB，500 条批量可能超过服务端 16 MiB 请求上限；按字节再切一次。
function takeBatch(ops) {
  const out = []
  let bytes = 0
  for (const op of ops) {
    const n = jsonBytes(op) + 1
    if (out.length >= BATCH_OPS) break
    if (out.length > 0 && bytes + n > MAX_BATCH_BYTES) break
    out.push(op)
    bytes += n
  }
  return out
}

function readBase(raw) {
  if (!raw || typeof raw !== 'object') return null
  if (!raw.q || typeof raw.q !== 'object' || Array.isArray(raw.q)) return null
  if (!raw.r || typeof raw.r !== 'object' || Array.isArray(raw.r)) return null
  if (!Number.isFinite(Number(raw.rev)) || Number(raw.rev) < 1) return null
  return raw
}

function sameAccount(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) return true
  return String(a) === String(b)
}

function clearIntentKey(account) {
  return CLEAR_KEY_PREFIX + (account ? '_u_' + String(account) : '')
}
function hasClearIntent(account) {
  try { return typeof localStorage !== 'undefined' && localStorage.getItem(clearIntentKey(account)) === '1' } catch (e) { return false }
}
function setClearIntent(account, v) {
  try {
    if (typeof localStorage === 'undefined') return
    if (v) localStorage.setItem(clearIntentKey(account), '1')
    else localStorage.removeItem(clearIntentKey(account))
  } catch (e) { /* ignore */ }
}

function localHasBankData(state) {
  if (!state || !state.chapters) return false
  return Object.keys(state.chapters).some((cid) => {
    const ch = state.chapters[cid]
    return !!ch && ((Array.isArray(ch.questions) && ch.questions.length > 0) ||
      (Array.isArray(ch.quizSets) && ch.quizSets.length > 0))
  })
}

function baseHasEntries(base) {
  return !!base && (Object.keys(base.q || {}).length > 0 || Object.keys(base.r || {}).length > 0)
}


export function createBankSyncEngine(ctx) {
  let _base = null
  let _initialized = false
  let _enabled = false
  let _pending = false
  let _syncInFlight = false
  let _initPromise = null
  let _syncTimer = null
  let _retryTimer = null
  let _pollTimer = null
  let _baseSaveTimer = null
  let _visBound = false
  let _dirtyAfterSync = false
  let _overview = null
  let _lastSyncAt = null
  let _lastError = ''
  let _lastLocalNonEmpty = false
  const _armedAccount = (typeof ctx.accountId === 'function') ? ctx.accountId() : null
  let _visHook = null
  let _focusHook = null
  let _pagehideHook = null

  function canSync() {
    if (isAccountSwitching()) return false
    if (_armedAccount === null || _armedAccount === undefined) return true
    let cur = null
    try { if (typeof ctx.accountId === 'function') cur = ctx.accountId() } catch (e) { /* ignore */ }
    return cur === null || cur === _armedAccount
  }

  function online() {
    if (!ctx.isOnline || !ctx.isOnline()) return false
    if (!effectiveToken()) return false
    return canSync()
  }

  function updateStatus() {
    if (ctx.onStatus) {
      try {
        ctx.onStatus({
          syncing: _syncInFlight,
          pending: _pending,
          initialized: _initialized,
          rev: _base ? _base.rev : null,
          lastSyncAt: _lastSyncAt,
          lastError: _lastError,
        })
      } catch (e) { /* ignore */ }
    }
  }

  function publishOverview() {
    if (_overview && ctx.onOverview) {
      try { ctx.onOverview(_overview) } catch (e) { /* ignore */ }
    }
  }

  function scheduleBaseSave() {
    if (!_base) return
    _base.account = _armedAccount
    if (typeof window === 'undefined') return
    if (_baseSaveTimer) return
    _baseSaveTimer = setTimeout(() => {
      _baseSaveTimer = null
      saveMisc(BASE_KEY, _base).catch(() => {})
    }, 500)
  }

  function flushBaseNow() {
    if (_baseSaveTimer) {
      clearTimeout(_baseSaveTimer)
      _baseSaveTimer = null
    }
    if (_base) {
      _base.account = _armedAccount
      saveMisc(BASE_KEY, _base).catch(() => {})
    }
  }

  async function loadBase() {
    if (_base) return _base
    const raw = await loadMisc(BASE_KEY).catch(() => null)
    const b = readBase(raw)
    if (b && sameAccount(b.account, _armedAccount)) _base = b
    return _base
  }

  function scheduleSync(delay) {
    _pending = true
    _dirtyAfterSync = true
    if (!_initialized) return
    // 记录“用户把整个题库删空”的明确意图：只有本次会话里从有题变成无题才记。
    // 启动时本地大字段读取失败也会呈现空题库，绝不能据此把服务端全部删除。
    const nowHas = localHasBankData(ctx.getState())
    if (!nowHas && _lastLocalNonEmpty && baseHasEntries(_base)) {
      setClearIntent(_armedAccount, true)
    }
    _lastLocalNonEmpty = nowHas
    if (_syncTimer) return
    _syncTimer = setTimeout(() => {
      _syncTimer = null
      flush().catch(() => {})
    }, typeof delay === 'number' ? delay : 2000)
  }

  function scheduleRetry() {
    if (_retryTimer) return
    _retryTimer = setTimeout(() => {
      _retryTimer = null
      if (online()) flush().catch(() => {})
    }, 30000)
  }

  async function fetchFullBank(overview) {
    const snap = { chapters: {} }
    const chapters = (overview && Array.isArray(overview.chapters)) ? overview.chapters : []
    for (const c of chapters) {
      const cid = c.chapterId
      const questions = []
      const rounds = []
      let cursor = null
      do {
        const qs = new URLSearchParams({ limit: '1000' })
        if (cursor) qs.set('cursor', cursor)
        const res = await fetchWithAuth('/bank/chapters/' + encodeURIComponent(cid) + '/questions?' + qs.toString())
        if (!res) throw new Error('unauthorized')
        if (!res.ok) throw new Error('读取题库失败 (' + res.status + ')')
        const page = await res.json()
        ;(page.items || []).forEach((row) => {
          questions.push({ qid: row.qid, payload: row.payload, answer: row.answer === undefined ? null : row.answer })
        })
        cursor = page.nextCursor || null
      } while (cursor)
      cursor = null
      do {
        const qs = new URLSearchParams({ limit: '200' })
        if (cursor) qs.set('cursor', cursor)
        const res = await fetchWithAuth('/bank/chapters/' + encodeURIComponent(cid) + '/rounds?' + qs.toString())
        if (!res) throw new Error('unauthorized')
        if (!res.ok) throw new Error('读取答题轮次失败 (' + res.status + ')')
        const page = await res.json()
        ;(page.items || []).forEach((row) => {
          rounds.push({
            rid: row.rid,
            qids: Array.isArray(row.questionIds) ? row.questionIds : [],
            answers: Array.isArray(row.userAnswers) ? row.userAnswers : [],
            currentIdx: row.currentIdx || 0,
            meta: row.meta || {},
          })
        })
        cursor = page.nextCursor || null
      } while (cursor)
      snap.chapters[cid] = { questions, rounds }
    }
    return snap
  }

  async function pullRemote() {
    if (!_base) return { ok: false, noBase: true }
    const since = _base.rev || 1
    const res = await fetchWithAuth('/bank/changes?since=' + encodeURIComponent(String(since)) + '&limit=1000')
    if (!res) return { ok: false, unauthorized: true }
    if (!res.ok) {
      let data = null
      try { data = await res.json() } catch (e) { /* ignore */ }
      _lastError = errorText(data, '读取题库变更失败')
      return { ok: false, failed: true, status: res.status }
    }
    const change = await res.json()
    let changedChapters = []
    if (change.reset) {
      const ov = await fetchWithAuth('/bank/overview')
      if (!ov) return { ok: false, unauthorized: true }
      if (!ov.ok) return { ok: false, failed: true, status: ov.status }
      _overview = await ov.json()
      publishOverview()
      const snap = await fetchFullBank(_overview)
      const rec = reconcileFullServerBank(ctx.getState(), _base, snap, change.rev)
      changedChapters = rec.changedChapters || []
    } else {
      const rec = applyRemoteChanges(ctx.getState(), _base, change)
      changedChapters = rec.changedChapters || []
      _base.rev = change.rev
    }
    if (change.rev) _base.rev = change.rev
    if (changedChapters.length > 0) {
      try { persistMergedState(ctx.getState()) } catch (e) { /* ignore */ }
    }
    scheduleBaseSave()
    return { ok: true, changed: changedChapters.length > 0, rev: change.rev }
  }

  async function initialize() {
    if (_initialized) return true
    if (_initPromise) return _initPromise
    _initPromise = (async () => {
      await loadBase()
      if (!online()) {
        _enabled = false
        return false
      }
      const ovRes = await fetchWithAuth('/bank/overview')
      if (!ovRes) return false
      if (!ovRes.ok) {
        let data = null
        try { data = await ovRes.json() } catch (e) { /* ignore */ }
        _lastError = errorText(data, '服务端题库不可用')
        if (_lastError && ctx.notify) ctx.notify(_lastError, 'err', 5000)
        return false
      }
      _overview = await ovRes.json()
      publishOverview()
      const state = ctx.getState()
      const hadLocalBank = localHasBankData(state)
      const clearIntent = hasClearIntent(_armedAccount)
      // 本地大字段读取失败时，账户骨架还在、题库却为空；若继续用旧基线，
      // 会把本地“空”误判成删除并通过增量同步清空服务端。没有明确的清空意图时
      // 丢弃旧基线，从服务端全量恢复。
      if (_base && baseHasEntries(_base) && !hadLocalBank && !clearIntent) {
        _base = null
      }
      if (clearIntent) _pending = true
      let fullSnap = null
      if (!_base) {
        fullSnap = await fetchFullBank(_overview)
        const rec = mergeInitialServerBank(state, fullSnap)
        if (rec.missingServerChapters && rec.missingServerChapters.length > 0) {
          console.warn('[bank] 服务端章节缺少本地账号元数据:', rec.missingServerChapters)
        }
        _base = baseFromSnapshot(fullSnap, _overview.rev)
        _base.account = _armedAccount
        _pending = _pending || hadLocalBank
      } else if (Number(_overview.rev) !== Number(_base.rev)) {
        // 版本已变：按增量拉取；服务端变更过大时 pullRemote 会改为全量合并。
        const pulled = await pullRemote()
        if (!pulled || !pulled.ok) {
          if (_lastError && ctx.notify) ctx.notify(_lastError, 'err', 5000)
          return false
        }
      }
      // 每次初始化后都写回本地：本地字段读取失败时这里是唯一能把服务端题库恢复进
      // IndexedDB 的时机；正常启动也确保离线缓存与基线一致。
      scheduleBaseSave()
      try { persistMergedState(state) } catch (e) { /* ignore */ }
      _lastLocalNonEmpty = localHasBankData(state)
      _base.account = _armedAccount
      _initialized = true
      _enabled = true
      scheduleBaseSave()
      updateStatus()
      // 首次迁移保留的本地独有题目/答案由 boot 的 resumePendingSync 在门闩打开后上传，
      // 避免初始化内部再发起未等待的后台请求。
      return true
    })()
    try {
      return await _initPromise
    } finally {
      _initPromise = null
    }
  }

  function applySentOpsToBase(ops) {
    if (!_base) return
    ;(ops || []).forEach((op) => {
      if (op.type === 'question.upsert') {
        _base.q[op.qid] = {
          c: hashQuestionPayload(op.chapterId, op.payload),
          a: hashAnswer(op.answer),
        }
      } else if (op.type === 'question.answer') {
        _base.q[op.qid] = { ...(_base.q[op.qid] || {}), a: hashAnswer(op.answer) }
      } else if (op.type === 'question.delete') {
        delete _base.q[op.qid]
      } else if (op.type === 'round.upsert') {
        _base.r[op.rid] = hashRound(op)
      } else if (op.type === 'round.delete') {
        delete _base.r[op.rid]
      }
    })
  }

  async function flush() {
    if (!_initialized) return
    if (_syncInFlight) { _dirtyAfterSync = true; return }
    if (!online()) { scheduleRetry(); return }
    _syncInFlight = true
    updateStatus()
    let failed = false
    let retryable = false
    try {
      const pull = await pullRemote()
      if (pull && (pull.unauthorized || pull.failed)) {
        failed = true
        retryable = !pull.unauthorized
        if (retryable) scheduleRetry()
        return
      }
      let batches = 0
      for (;;) {
        if (!online()) { failed = true; break }
        if (ensureBankIdentity(ctx.getState())) {
          try { persistMergedState(ctx.getState()) } catch (e) { /* ignore */ }
        }
        const ops = diffBankOps(ctx.getState(), _base, { allowEmptyDeletes: hasClearIntent(_armedAccount) })
        if (ops.length === 0) {
          _pending = false
          break
        }
        if (batches >= MAX_BATCHES_PER_FLUSH) {
          _pending = true
          scheduleSync(1000)
          break
        }
        const batch = takeBatch(ops)
        if (batch.length === 0) break
        const res = await fetchWithAuth('/bank/sync', {
          method: 'POST',
          body: JSON.stringify({ baseRev: _base.rev, ops: batch }),
        })
        if (!res) { failed = true; break }
        if (res.status === 409) {
          // 版本冲突：拉取增量并三方合并后重试，绝不整库覆盖。
          const conflictPull = await pullRemote()
          if (conflictPull && (conflictPull.failed || conflictPull.unauthorized)) {
            failed = true
            retryable = !conflictPull.unauthorized
            break
          }
          batches++
          continue
        }
        if (!res.ok) {
          let data = null
          try { data = await res.json() } catch (e) { /* ignore */ }
          if (data && data.code === 'BANK_QUOTA_EXCEEDED') {
            _lastError = data.error || '题库容量已超出上限'
            if (ctx.onQuota) { try { ctx.onQuota(data) } catch (e) { /* ignore */ } }
          } else {
            _lastError = errorText(data, '上传题库失败')
          }
          if (ctx.notify) ctx.notify(_lastError, 'err', 6000)
          failed = true
          // 4xx（配额/参数/数据不一致）不自动重试，等待用户删除或修改后再次触发同步。
          retryable = res.status >= 500 || res.status === 429
          break
        }
        const data = await res.json().catch(() => ({}))
        if (typeof data.rev === 'number') _base.rev = data.rev
        applySentOpsToBase(batch)
        batches++
        _lastError = ''
        scheduleBaseSave()
        updateStatus()
      }
      _pending = failed ? true : _pending
      if (!failed) {
        _lastSyncAt = Date.now()
        if (!_pending) setClearIntent(_armedAccount, false)
        if (_pending) scheduleRetry()
        _lastLocalNonEmpty = localHasBankData(ctx.getState())
      }
      if (failed && retryable) scheduleRetry()
    } catch (e) {
      failed = true
      _lastError = (e && e.message) || '题库同步失败'
      scheduleRetry()
    } finally {
      _syncInFlight = false
      _dirtyAfterSync = false
      updateStatus()
    }
  }

  function resumePendingSync() {
    _enabled = true
    if (!_initialized) return
    if (_pending || _dirtyAfterSync) scheduleSync(100)
    else flush().catch(() => {})
  }

  function startPolling(intervalMs) {
    const ms = Math.max(5000, Number(intervalMs) || 20000)
    if (_pollTimer) clearInterval(_pollTimer)
    _pollTimer = setInterval(() => {
      if (!online()) return
      if (!_initialized) { initialize().then(() => { if (_initialized) resumePendingSync() }).catch(() => {}); return }
      flush().catch(() => {})
    }, ms)
  }

  function bindLifecycle() {
    if (typeof window === 'undefined' || typeof document === 'undefined' || _visBound) return
    _visBound = true
    _visHook = () => {
      if (document.visibilityState === 'visible' && online()) {
        if (!_initialized) initialize().then(() => { if (_initialized) resumePendingSync() }).catch(() => {})
        else flush().catch(() => {})
      }
    }
    _focusHook = () => { if (online()) flush().catch(() => {}) }
    _pagehideHook = () => flushBaseNow()
    document.addEventListener('visibilitychange', _visHook)
    window.addEventListener('focus', _focusHook)
    window.addEventListener('pagehide', _pagehideHook)
  }

  async function refreshOverview() {
    if (!online()) return null
    const res = await fetchWithAuth('/bank/overview')
    if (!res || !res.ok) return null
    _overview = await res.json()
    publishOverview()
    return _overview
  }

  return {
    initialize,
    scheduleSync,
    flush,
    resumePendingSync,
    startPolling,
    bindLifecycle,
    refreshOverview,
    stopPolling: () => { if (_pollTimer) { clearInterval(_pollTimer); _pollTimer = null } },
    getRev: () => (_base ? _base.rev : null),
    getOverview: () => _overview,
    isInitialized: () => _initialized,
    isSyncing: () => _syncInFlight,
    hasPending: () => _pending,
  }
}
