// UI 状态：侧栏/视图/弹窗/toast
import { defineStore } from 'pinia'

let toastSeq = 0

export const useUiStore = defineStore('ui', {
  state: () => ({
    sidebarOpen: false,
    activeScreen: 'start',
    settingsOpen: false,
    settingsTab: 'personalize',
    aiSetup: { open: false, reason: '', message: '' },
    userCenterOpen: false,
    userCenterTab: 'account',
    importOpen: false,
    toasts: [],
    confirm: { open: false, title: '', message: '', okText: '', resolve: null },
    prompt: { open: false, title: '', message: '', value: '', password: false, resolve: null },
    quizShare: { open: false, data: null }
  }),
  actions: {
    toggleSidebar() { this.sidebarOpen = !this.sidebarOpen },
    closeSidebar() { this.sidebarOpen = false },
    showScreen(name) { this.activeScreen = name; this.closeSidebar() },
    openSettings(tab) { this.settingsOpen = true; this.settingsTab = tab || 'personalize' },
    closeSettings() { this.settingsOpen = false },
    setSettingsTab(tab) { this.settingsTab = tab },
    openAiSetup(payload = {}) {
      this.aiSetup = {
        open: true,
        reason: (payload && payload.reason) || 'guide',
        message: (payload && payload.message) || ''
      }
    },
    closeAiSetup() { this.aiSetup = { open: false, reason: '', message: '' } },
    // 默认回到账号页；传入事件对象（模板 @click 直绑）时按默认处理。
    openUserCenter(tab) {
      this.userCenterTab = (typeof tab === 'string' && tab) || 'account'
      this.userCenterOpen = true
    },
    closeUserCenter() { this.userCenterOpen = false },
    openImport() { this.importOpen = true },
    closeImport() { this.importOpen = false },
    toast(message, type = 'info', duration = 4000) {
      const id = ++toastSeq
      this.toasts.push({ id, message, type })
      // 队列治理：同屏最多 2 条，溢出时移除最早的非错误提示
      while (this.toasts.length > 2) {
        const dropIdx = this.toasts.findIndex((t) => t.type !== 'err' && t.type !== 'error')
        if (dropIdx < 0) this.toasts.shift()
        else this.toasts.splice(dropIdx, 1)
      }
      setTimeout(() => { this.dismissToast(id) }, duration)
    },
    dismissToast(id) {
      const idx = this.toasts.findIndex((t) => t.id === id)
      if (idx >= 0) this.toasts.splice(idx, 1)
    },
    // Promise 化的确认框（替代原生 confirm）
    openConfirm(title, message, okText, opts) {
      return new Promise((resolve) => {
        this.confirm = { open: true, title, message: message || '', okText: okText || '', danger: !!(opts && opts.danger), resolve }
      })
    },
    closeConfirm() { this.confirm.open = false },
    // Promise 化的输入框（替代原生 prompt / showInlinePrompt）
    openPrompt(title, value, opts) {
      const o = opts || {}
      return new Promise((resolve) => {
        this.prompt = {
          open: true,
          title,
          message: o.message || '',
          value: value || '',
          password: !!o.password,
          resolve
        }
      })
    },
    closePrompt() { this.prompt.open = false },
    openQuizShare(data) { this.quizShare = { open: true, data } },
    closeQuizShare() { this.quizShare = { open: false, data: null } }
  }
})
