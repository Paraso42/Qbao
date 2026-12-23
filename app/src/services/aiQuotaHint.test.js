// 出题额度提示：正常使用不显示，只有下一次会扣 Qbao 积分时才出现。
import { describe, it, expect } from 'vitest'
import { formatAiQuotaHint } from './aiQuotaHint'

const quota = (used, free = 10, over = 2) => ({
  aiGenerateUsed: used,
  aiGenerateFree: free,
  aiGenerateOverCost: over,
})

describe('formatAiQuotaHint', () => {
  it('未加载配额时不显示', () => {
    expect(formatAiQuotaHint(null, 0)).toBe('')
  })

  it('还有免积分次数时完全不显示文案', () => {
    expect(formatAiQuotaHint(quota(3), 0)).toBe('')
    expect(formatAiQuotaHint(quota(9), 0)).toBe('')
  })

  it('用完时提示本次会扣多少积分', () => {
    const text = formatAiQuotaHint(quota(10), 20)
    expect(text).toBe('本次出题将扣 2 积分')
    expect(text).not.toContain('免费额度')
  })

  it('积分不足时说明本次所需积分', () => {
    const text = formatAiQuotaHint(quota(10), 1)
    expect(text).toContain('积分不足')
    expect(text).toContain('本次需 2 积分')
  })

  it('超额不扣积分时不显示', () => {
    expect(formatAiQuotaHint(quota(10, 10, 0), 20)).toBe('')
  })
})
