// 开始出题处的额度提示：平时不显示，避免给用户造成“官方 AI 免费/必扣费”的误解。
// 只有今日免积分次数用完、下一次出题会扣 Qbao 积分时才提示，并引导到积分页。
export function formatAiQuotaHint(quota, balance) {
  if (!quota) return ''
  const free = Math.max(0, Number(quota.aiGenerateFree) || 0)
  const used = Math.max(0, Number(quota.aiGenerateUsed) || 0)
  const cost = Math.max(0, Number(quota.aiGenerateOverCost) || 0)
  if (cost <= 0) return ''
  const left = Math.max(0, free - used)
  if (left > 0) return ''
  if (Number(balance) < cost) return '积分不足，本次需 ' + cost + ' 积分'
  return '本次出题将扣 ' + cost + ' 积分'
}
