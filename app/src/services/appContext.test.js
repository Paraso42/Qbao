import { describe, it, expect } from 'vitest'
import pkg from '../../package.json'
import { buildIssueContext } from './appContext'

describe('反馈自动上下文', () => {
  it('携带应用版本、白名单平台和页面名称', () => {
    const ctx = buildIssueContext('答题历史')
    expect(ctx.version).toBe(pkg.version)
    expect(['web', 'desktop', 'android', 'ios']).toContain(ctx.platform)
    expect(ctx.page).toBe('答题历史')
    expect(JSON.stringify(ctx).length).toBeLessThan(200)
  })

  it('页面为空时给默认值，超长页面名截断到 64 字', () => {
    expect(buildIssueContext('').page).toBe('应用内')
    expect(buildIssueContext('页'.repeat(100)).page).toHaveLength(64)
  })
})
