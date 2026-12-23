// 出题额度提示必须说清：这是 Qbao 积分，不是官方 AI 免费额度；模型 API 费用另计。
import { describe, it, expect } from 'vitest'
import { formatAiQuotaHint, AI_QUOTA_SCOPE_NOTE } from './aiQuotaHint'

const quota = (used, free = 10, over = 2) => ({
  aiGenerateUsed: used,
  aiGenerateFree: free,
  aiGenerateOverCost: over,
})

describe('formatAiQuotaHint', () => {
  it('未加载配额时不显示', () => {
    expect(formatAiQuotaHint(null, 0)).toBe('')
  })

  it('还有免积分次数时只显示 Qbao 出题次数，不再出现“免费额度”字样', () => {
    const text = formatAiQuotaHint(quota(3), 0)
    expect(text).toContain('今日剩余 7 次')
    expect(text).toContain('Qbao 积分')
    expect(text).not.toContain('免费额度')
  })

  it('用完时明确写扣 Qbao 积分及数量', () => {
    const text = formatAiQuotaHint(quota(10), 20)
    expect(text).toContain('免积分次数已用完')
    expect(text).toContain('本次扣 2 Qbao 积分')
  })

  it('积分不足时说明本次所需积分', () => {
    const text = formatAiQuotaHint(quota(10), 1)
    expect(text).toContain('积分不足')
    expect(text).toContain('本次需 2 Qbao 积分')
  })

  it('范围说明点明自备 API Key 与模型平台费用', () => {
    expect(AI_QUOTA_SCOPE_NOTE).toContain('API Key')
    expect(AI_QUOTA_SCOPE_NOTE).toContain('模型平台')
    expect(AI_QUOTA_SCOPE_NOTE).toContain('Qbao 积分')
  })
})
