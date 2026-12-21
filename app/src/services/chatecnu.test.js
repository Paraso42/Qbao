import { describe, it, expect } from 'vitest'
import { CHAT_ECNU, CHAT_ECNU_MODELS } from './chatecnu'

describe('ChatECNU 模型推荐', () => {
  it('新用户默认选择并优先展示 ecnu-max', () => {
    expect(CHAT_ECNU.defaultModel).toBe('ecnu-max')
    expect(CHAT_ECNU_MODELS[0].id).toBe('ecnu-max')
    expect(CHAT_ECNU_MODELS[0].recommended).toBe(true)
  })

  it('ecnu-plus 保留为更省额度的备选项，不抢默认推荐', () => {
    const plus = CHAT_ECNU_MODELS.find((m) => m.id === 'ecnu-plus')
    expect(plus).toBeTruthy()
    expect(plus.recommended).toBeUndefined()
    expect(plus.description).toContain('省')
  })
})
