// 答题键盘快捷键的纯判断逻辑（供 QuizView 与单测共用）。
// 默认开启；用户在设置里关闭后，选项字母/数字、方向键与回车快捷操作全部停用。
// 组合键（Ctrl+C / Cmd+C / Alt+…）永远不是“选择题选项”的快捷键，避免复制文本时误选 C。
export function readKeyboardShortcuts(settings) {
  return !(settings && settings.keyboardShortcuts === false)
}

export function hasShortcutModifier(event) {
  return !!(event && (event.ctrlKey || event.metaKey || event.altKey))
}

export function isEditableTarget(target) {
  if (!target) return false
  const tag = String(target.tagName || '').toUpperCase()
  return tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT' || target.isContentEditable === true
}

// 返回 true 表示这个按键不应触发答题快捷键。
export function shouldIgnoreQuizShortcut(event, settings, target) {
  if (!readKeyboardShortcuts(settings)) return true
  if (hasShortcutModifier(event)) return true
  if (isEditableTarget(target)) return true
  return false
}
