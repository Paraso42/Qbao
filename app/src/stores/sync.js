// 同步状态（乐观锁引擎在 services/sync.js，阶段 2 迁移）
import { defineStore } from 'pinia'

export const useSyncStore = defineStore('sync', {
  state: () => ({
    online: false,
    syncing: false,
    lastSyncAt: null,
    // v3.38 题库独立同步状态（与账号状态同步互不阻塞）
    bank: {
      syncing: false,
      pending: false,
      initialized: false,
      rev: null,
      lastSyncAt: null,
      lastError: '',
      overview: null
    }
  }),
  getters: {
    label(state) {
      if (!state.online) return '离线'
      if (state.syncing) return '同步中…'
      if (state.lastSyncAt) {
        const t = new Date(state.lastSyncAt)
        return '已同步 ' + t.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
      }
      return '未同步'
    }
  },
  actions: {
    setOnline(v) { this.online = v },
    setSyncing(v) { this.syncing = v },
    markSynced() { this.lastSyncAt = Date.now() },
    setBankStatus(s) {
      if (!s) return
      if (typeof s.syncing === 'boolean') this.bank.syncing = s.syncing
      if (typeof s.pending === 'boolean') this.bank.pending = s.pending
      if (typeof s.initialized === 'boolean') this.bank.initialized = s.initialized
      if (s.rev !== undefined) this.bank.rev = s.rev
      if (typeof s.lastSyncAt === 'number') this.bank.lastSyncAt = s.lastSyncAt
      if (s.lastError !== undefined) this.bank.lastError = s.lastError
    },
    setBankOverview(o) {
      if (o) this.bank.overview = o
    }
  }
})
