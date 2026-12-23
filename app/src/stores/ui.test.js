// UI store：用户中心入口支持直接落到指定页（如 AI 积分提示进「积分」页）。
import { describe, it, expect, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useUiStore } from './ui'

describe('ui 用户中心入口', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('指定积分页打开时记住目标页签', () => {
    const ui = useUiStore()
    ui.openUserCenter('points')
    expect(ui.userCenterOpen).toBe(true)
    expect(ui.userCenterTab).toBe('points')
  })

  it('普通打开仍回到账号页，模板 @click 传入事件对象也不会误当页签', () => {
    const ui = useUiStore()
    ui.openUserCenter()
    expect(ui.userCenterTab).toBe('account')
    ui.openUserCenter({ type: 'click' })
    expect(ui.userCenterTab).toBe('account')
  })
})
