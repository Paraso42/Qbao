import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyFontSizes, getQuizOptionFontSize } from './fontSizes'

afterEach(() => vi.unstubAllGlobals())

describe('答题字号', () => {
  it('选项跟随同一个题干设置，默认比题干小 2px', () => {
    expect(getQuizOptionFontSize(17)).toBe(15)
    expect(getQuizOptionFontSize(28)).toBe(26)
  })

  it('设置变化时同时更新题干与选项的 CSS 变量', () => {
    const setProperty = vi.fn()
    vi.stubGlobal('document', {
      documentElement: { style: { setProperty } },
      querySelector: () => null,
    })

    applyFontSizes({ quizFontSize: 24 })

    expect(setProperty).toHaveBeenCalledWith('--quiz-font-size', '24px')
    expect(setProperty).toHaveBeenCalledWith('--quiz-option-font-size', '22px')
  })
})
