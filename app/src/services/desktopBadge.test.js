// 桌面端未读角标：角标文案与 IPC 数据形状。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

function makeCanvas() {
  const ctx = new Proxy({}, {
    get(target, prop) {
      if (prop === 'createLinearGradient') return () => ({ addColorStop() {} })
      if (prop in target) return target[prop]
      return () => {}
    },
    set(target, prop, value) { target[prop] = value; return true },
  })
  return {
    width: 0,
    height: 0,
    getContext: () => ctx,
    toDataURL: () => 'data:image/png;base64,AAAA',
  }
}

describe('desktopBadge', () => {
  const originalWindow = globalThis.window
  const originalDocument = globalThis.document
  let bridge

  beforeEach(() => {
    vi.resetModules()
    bridge = { setUnreadCount: vi.fn(async () => ({ ok: true })) }
    globalThis.window = {
      __QBAO_RUNTIME__: { apiBase: 'https://qbao.example/api/v1', isDesktop: true },
      __qbaoDesktop: bridge,
    }
    globalThis.document = { createElement: () => makeCanvas() }
  })

  afterEach(() => {
    if (originalWindow === undefined) delete globalThis.window
    else globalThis.window = originalWindow
    if (originalDocument === undefined) delete globalThis.document
    else globalThis.document = originalDocument
    vi.resetModules()
  })

  it('角标文案：0 为空，1-99 原样，超过 99 显示 99+', async () => {
    const { badgeText } = await import('./desktopBadge')
    expect(badgeText(0)).toBe('')
    expect(badgeText(1)).toBe('1')
    expect(badgeText(99)).toBe('99')
    expect(badgeText(100)).toBe('99+')
    expect(badgeText('5')).toBe('5')
  })

  it('有未读时向桌面壳发送数量和托盘/任务栏两张图标', async () => {
    const { syncDesktopUnreadBadge } = await import('./desktopBadge')
    syncDesktopUnreadBadge(7)
    await Promise.resolve()
    expect(bridge.setUnreadCount).toHaveBeenCalledTimes(1)
    const payload = bridge.setUnreadCount.mock.calls[0][0]
    expect(payload.count).toBe(7)
    expect(payload.tray).toMatch(/^data:image\/png;base64,/)
    expect(payload.overlay).toMatch(/^data:image\/png;base64,/)
  })

  it('未读清零时只发送 count=0，不附带图标', async () => {
    const { syncDesktopUnreadBadge } = await import('./desktopBadge')
    syncDesktopUnreadBadge(0)
    await Promise.resolve()
    expect(bridge.setUnreadCount).toHaveBeenCalledWith({ count: 0 })
  })
})
