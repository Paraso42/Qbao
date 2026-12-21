// 反馈附带的自动上下文：只取版本、平台和当前页面，不读取聊天、文件或学习内容。
import pkg from '../../package.json'
import { IS_DESKTOP } from '../core/env'

const VERSION = pkg.version || ''

function detectPlatform() {
  if (IS_DESKTOP) return 'desktop'
  if (typeof window !== 'undefined') {
    const cap = window.Capacitor
    if (cap && typeof cap.getPlatform === 'function') {
      const p = String(cap.getPlatform() || '').toLowerCase()
      if (p === 'android' || p === 'ios') return p
    }
    if (typeof navigator !== 'undefined') {
      const ua = navigator.userAgent || ''
      if (/android/i.test(ua)) return 'android'
      if (/iphone|ipad|ipod/i.test(ua)) return 'ios'
    }
  }
  return 'web'
}

function normalizePage(page) {
  return String(page || '').trim().slice(0, 64) || '应用内'
}

export function buildIssueContext(page) {
  return {
    version: VERSION,
    platform: detectPlatform(),
    page: normalizePage(page)
  }
}
