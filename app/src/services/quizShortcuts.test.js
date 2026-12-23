// 答题快捷键：设置关闭后全部停用；Ctrl/Meta/Alt 组合键不得被当成选项字母。
import { describe, it, expect } from 'vitest'
import { readKeyboardShortcuts, hasShortcutModifier, shouldIgnoreQuizShortcut, isEditableTarget } from './quizShortcuts'

const OPTION_BODY = { tagName: 'DIV' }

describe('quizShortcuts', () => {
  it('默认开启，只有明确设为 false 才关闭', () => {
    expect(readKeyboardShortcuts(undefined)).toBe(true)
    expect(readKeyboardShortcuts({})).toBe(true)
    expect(readKeyboardShortcuts({ keyboardShortcuts: true })).toBe(true)
    expect(readKeyboardShortcuts({ keyboardShortcuts: false })).toBe(false)
  })

  it('Ctrl+C / Cmd+C / Alt+字母 不算答题快捷键', () => {
    expect(hasShortcutModifier({ ctrlKey: true })).toBe(true)
    expect(hasShortcutModifier({ metaKey: true })).toBe(true)
    expect(hasShortcutModifier({ altKey: true })).toBe(true)
    expect(hasShortcutModifier({ shiftKey: true })).toBe(false)
    expect(shouldIgnoreQuizShortcut({ key: 'c', ctrlKey: true }, {}, OPTION_BODY)).toBe(true)
    expect(shouldIgnoreQuizShortcut({ key: 'c', metaKey: true }, {}, OPTION_BODY)).toBe(true)
    expect(shouldIgnoreQuizShortcut({ key: 'c', altKey: true }, {}, OPTION_BODY)).toBe(true)
  })

  it('普通 C 键仍可选择题选项', () => {
    expect(shouldIgnoreQuizShortcut({ key: 'c', ctrlKey: false, metaKey: false, altKey: false }, {}, OPTION_BODY)).toBe(false)
  })

  it('设置关闭后连方向键、回车与数字键都不再触发', () => {
    const settings = { keyboardShortcuts: false }
    expect(shouldIgnoreQuizShortcut({ key: 'ArrowRight' }, settings, OPTION_BODY)).toBe(true)
    expect(shouldIgnoreQuizShortcut({ key: 'Enter' }, settings, OPTION_BODY)).toBe(true)
    expect(shouldIgnoreQuizShortcut({ key: '1' }, settings, OPTION_BODY)).toBe(true)
  })

  it('输入控件内不触发答题快捷键', () => {
    expect(isEditableTarget({ tagName: 'TEXTAREA' })).toBe(true)
    expect(isEditableTarget({ tagName: 'INPUT' })).toBe(true)
    expect(isEditableTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true)
    expect(isEditableTarget({ tagName: 'DIV' })).toBe(false)
    expect(shouldIgnoreQuizShortcut({ key: 'Enter' }, {}, { tagName: 'TEXTAREA' })).toBe(true)
  })
})
