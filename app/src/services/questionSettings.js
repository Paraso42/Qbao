// 题型个性化设置：不定项选择题的选项数、判分方式与允许的正确项形态。
// 同一份规范化逻辑同时用于设置页、出题提示词、服务端校验与本地判分。
import { ref } from 'vue'
export const MULTI_OPTION_MIN = 3
export const MULTI_OPTION_MAX = 8

export const DEFAULT_MULTI_SETTINGS = Object.freeze({
  optionCount: 4,
  partialCredit: false,
  allowSingleCorrect: true,
  allowAllCorrect: true
})

export function normalizeMultiSettings(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const optionCount = Number.isInteger(input.optionCount)
    ? Math.max(MULTI_OPTION_MIN, Math.min(MULTI_OPTION_MAX, input.optionCount))
    : DEFAULT_MULTI_SETTINGS.optionCount
  return {
    optionCount,
    partialCredit: typeof input.partialCredit === 'boolean' ? input.partialCredit : DEFAULT_MULTI_SETTINGS.partialCredit,
    allowSingleCorrect: typeof input.allowSingleCorrect === 'boolean' ? input.allowSingleCorrect : DEFAULT_MULTI_SETTINGS.allowSingleCorrect,
    allowAllCorrect: typeof input.allowAllCorrect === 'boolean' ? input.allowAllCorrect : DEFAULT_MULTI_SETTINGS.allowAllCorrect
  }
}

export function normalizeQuestionSettings(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  return {
    multi: normalizeMultiSettings(input.multi || input.multiChoice)
  }
}

// 让 utils / 统计等纯函数能在不显式传 state 的情况下读到当前判分配置。
// 由 data store 在启动、切换账号、同步合并和保存设置时刷新。
// 用 ref 承载：科目总览、历史回顾、答题结果等 computed 依赖它，切换设置后能立即重算。
const activeMultiSettings = ref({ ...DEFAULT_MULTI_SETTINGS })

export function setActiveMultiSettings(raw) {
  activeMultiSettings.value = normalizeMultiSettings(raw)
  return activeMultiSettings.value
}

export function getActiveMultiSettings() {
  return activeMultiSettings.value
}

export function buildQuestionSettingsPayload(settings) {
  const s = settings || {}
  return { multi: normalizeMultiSettings(s.multiChoice || s.multi) }
}

export function getMultiCorrectBounds(settings) {
  const s = normalizeMultiSettings(settings)
  const min = s.allowSingleCorrect ? 1 : 2
  const max = s.allowAllCorrect ? s.optionCount : s.optionCount - 1
  return { min, max }
}
