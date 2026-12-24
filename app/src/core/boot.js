// ============================================================
// boot.js — 应用初始化编排：同步引擎接线、云端恢复、暗色模式
// ============================================================
import { watch } from 'vue'
import { useDataStore } from '../stores/data'
import { useUserStore } from '../stores/user'
import { useSyncStore } from '../stores/sync'
import { useUiStore } from '../stores/ui'
import { createSyncEngine } from '../services/sync'
import { createBankSyncEngine } from '../services/bankSync'
import { setPersistWarningHook, hydrateState, setStateSource, flushBigFieldsNow, getStateOwnerUid, isAccountStorageCrossChange } from '../services/persistence'
import { getToken, pinToken, setAuthStaleHook } from '../services/api'
import { setAccountSwitching } from '../services/sync'
import { initSecureKeyStore } from '../services/aiKeys'
import { useQuizStore } from '../stores/quiz'
import { useAiStore } from '../stores/ai'
import { useChatStore } from '../stores/chat'
import { syncDesktopUnreadBadge } from '../services/desktopBadge'
import { applyFontSizes } from './fontSizes'
import { IS_DESKTOP } from './env'

let engine = null
let bankEngine = null

export function getSyncEngine() { return engine }
export function getBankSyncEngine() { return bankEngine }

export function initApp(pinia) {
  const data = useDataStore(pinia)
  const user = useUserStore(pinia)
  const syncStore = useSyncStore(pinia)
  const ui = useUiStore(pinia)

  // v3.37.1 会话令牌钉扎：引擎创建前先钉住本页账号令牌（此后所有请求/写盘只认本页身份，
  // 其他标签页切换账号不会让本页的旧账号内存漂移到新账号键/云端）
  pinToken(user.token || null)

  // T12: 持久化失败/接近上限 → 用户可见提示（不再静默丢数据）
  setPersistWarningHook((msg, fatal) => ui.toast(msg, fatal ? 'err' : 'info'))

  // aiStore 在下方才创建（引用后置，onMerged 回调延迟取用）
  let aiStoreRef = null
  engine = createSyncEngine({
    getState: () => data.state,
    replaceState: (merged) => data.replaceState(merged),
    isOnline: () => user.isOnline,
    // v3.36.1 账户隔离：引擎武装账号 = 内存数据属主；账号变更（切换冻结期/重建）即停摆
    accountId: () => getStateOwnerUid(),
    onStatus: (s) => {
      syncStore.setSyncing(s.syncing)
      if (typeof s.lastSyncAt === 'number') syncStore.lastSyncAt = s.lastSyncAt
    },
    notify: (msg) => ui.toast(msg, 'info'),
    // 每次云端合并后重新裁决 AI 任务队列：恢复/失败标记不被云端旧状态回滚，
    // 未完成的任务继续执行（修复“出题中途刷新后永远卡在排队”）
    onMerged: () => { if (aiStoreRef) { try { aiStoreRef.reconcileQueue() } catch (e) { console.warn('[boot] reconcileQueue failed:', e && e.message) } } }
  })
  bankEngine = createBankSyncEngine({
    getState: () => data.state,
    isOnline: () => user.isOnline,
    accountId: () => getStateOwnerUid(),
    notify: (msg, level, ms) => ui.toast(msg, level || 'info', ms || 5000),
    onStatus: (s) => syncStore.setBankStatus(s),
    onOverview: (o) => syncStore.setBankOverview(o),
    onQuota: (data) => {
      if (data && data.usage) syncStore.setBankOverview({
        ...(syncStore.bank.overview || {}),
        ...data.usage,
        limits: data.limits || (syncStore.bank.overview && syncStore.bank.overview.limits),
      })
    },
  })
  data.setSyncHook(() => {
    engine.scheduleSync()
    bankEngine.scheduleSync()
  })

  syncStore.setOnline(user.isOnline)

  // v3.30：启动门闩 — 本地 IDB 回填 + 云端恢复完成前禁止同步推送
  // （防止骨架态（无题目）被 flushSync 推上服务器覆盖云端数据）
  //
  // P1-3：原实现是 hydrateState(...).catch(() => {}) —— 本地 IDB 回填失败被完全吞掉。
  // IDB 打不开（隐私模式/配额耗尽/库损坏）恰恰是最需要告知用户的场景：此时界面会呈现
  // 空数据，用户会误以为「资料全丢了」甚至去重新导入覆盖。失败必须可见。
  hydrateState(data.state)
    .catch((e) => {
      console.error('[boot] 本地数据回填失败:', e)
      ui.toast('本地数据读取失败，本次以云端数据为准（请勿重复导入）', 'err', 10000)
    })
    .then(() => {
      const bootRestore = user.isOnline ? restoreFromCloud() : Promise.resolve()
      // P1-3：云端恢复失败同样不能静默 —— 否则同步引擎照常放行、后续推送会用
      // 本地（可能较旧）状态覆盖云端。失败时给出提示由用户决定是否重试。
      bootRestore.catch((e) => {
        console.error('[boot] 云端恢复失败:', e)
        ui.toast('云端数据恢复失败，已暂停同步以避免覆盖，请刷新重试', 'err', 10000)
      }).finally(() => {
        engine.setSyncingReady(true)
        if (user.isOnline) {
          engine.resumePendingSync()
          bankEngine.resumePendingSync()
        }
        // 刷新后直接处于章节页而非切章进入 → 也恢复该章服务端进行中的答题会话
        if (user.isOnline) quiz.restoreQuizFromServer(false)
      })
    })

  watch(() => user.isOnline, (online) => {
    syncStore.setOnline(online)
    if (online) {
      engine.setSyncingReady(true)
      // P1.3：登录账号变化后重载该账号的 AI Key（桌面端按 uid 分账号加密存储）
      initSecureKeyStore().catch(() => {}).then(() => restoreFromCloud().then(() => {
        engine.resumePendingSync()
        bankEngine.resumePendingSync()
      }))
    }
  })

  // 桌面端：聊天轮询常驻，窗口隐藏到托盘后仍能收到新消息；未读数同步到托盘/任务栏角标。
  // 网页端保持原有行为（只在聊天弹窗打开时轮询），不增加后台网络请求。
  const chat = useChatStore(pinia)
  if (IS_DESKTOP) {
    watch(() => user.isOnline, (online) => {
      if (online) chat.startPolling({ background: true })
      else chat.reset()
    }, { immediate: true })
    watch(() => chat.totalUnread, (count) => {
      syncDesktopUnreadBadge(user.isOnline ? count : 0)
    }, { immediate: true })
  }

  // 跨端快速同步：定期轮询云端版本 + 焦点/可见性即时拉取
  engine.startPolling(20000)
  engine.bindVisibilityLifecycle()
  // T10: 页面关闭前 keepalive 尽力推送未同步数据
  engine.bindUnloadKeepalive()
  // 题库独立轮询/前台拉取：账号版本号变化不再触发整库读取。
  bankEngine.startPolling(20000)
  bankEngine.bindLifecycle()

  // 答题引擎：页面生命周期同步（beforeunload/visibilitychange）
  const quiz = useQuizStore(pinia)
  quiz.bindLifecycle()
  // 出题队列恢复：刷新后自动续跑未开始/服务端任务，已发起 AI 请求的本地任务标记失败
  const aiStore = useAiStore(pinia)
  aiStoreRef = aiStore
  aiStore.resumeQueuedTasks()
  // 页面销毁前把题目/考卷/历史大字段强写一次 IndexedDB（空闲回调可能被卸载丢弃）
  setStateSource(() => data.state)
  window.addEventListener('pagehide', flushBigFieldsNow)

  // v3.37.1 跨标签页账号守卫：其他标签页登录/登出/切换账号 → 本页内存数据属主已过期，
  // 冻结同步引擎并整页重建（本页从旧账号内存里消失，杜绝旧数据写入新账号键）
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', (e) => {
      if (!isAccountStorageCrossChange(e, getStateOwnerUid())) return
      try {
        setAccountSwitching(true)
      } catch (err) { /* 忽略 */ }
      try { window.location.reload() } catch (err) { /* 忽略 */ }
    })
    // 钉扎令牌失效（其他标签页重登/删除令牌）→ 同样整页重建对齐档案登录态
    setAuthStaleHook(() => {
      try { setAccountSwitching(true) } catch (err) { /* 忽略 */ }
      try { window.location.reload() } catch (err) { /* 忽略 */ }
    })
  }

  applyDarkMode()
  applyFontSizes(data.state.settings)
  watch(() => data.state.settings.darkMode, applyDarkMode)
  watch(() => data.state.settings, () => applyFontSizes(data.state.settings), { deep: true })
}

// 启动/恢复后：总是拉取云端并合并（本地优先并集，云端独有实体并入）。
// 修复：旧逻辑仅在本地无缓存时恢复，导致"桌面端生成 → 网页端本地缓存旧 → 永不显示"。
async function restoreFromCloud() {
  const user = useUserStore()
  const syncStore = useSyncStore()
  const ui = useUiStore()
  if (!user.isOnline || !getToken()) return
  await engine.pullAndMerge()
  // 账号状态已经就绪后再初始化题库；题库失败不阻塞账号同步，但界面要可见。
  try {
    const ok = await bankEngine.initialize()
    if (!ok) syncStore.setBankStatus({ initialized: false, lastError: '题库尚未同步' })
  } catch (e) {
    console.error('[boot] 云端题库恢复失败:', e)
    syncStore.setBankStatus({ initialized: false, lastError: (e && e.message) || '题库同步失败' })
    ui.toast('题库恢复失败，本次答题仍使用本地缓存；联网后会自动重试', 'err', 10000)
  }
}

function applyDarkMode() {
  const data = useDataStore()
  const dark = !!(data.state.settings && data.state.settings.darkMode)
  document.documentElement.classList.toggle('dark-mode', dark)
}