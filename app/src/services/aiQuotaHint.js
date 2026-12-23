// 开始出题处的额度提示：只描述 Qbao 站内积分，避免被理解为“免费使用官方 AI”。
// 模型调用始终使用用户自己的 API Key，模型平台是否计费与这里的 Qbao 积分无关。
export const AI_QUOTA_SCOPE_NOTE = 'Qbao 积分与模型平台费用分开计算：出题调用你自备的 API Key，模型平台可能按其规则另行计费。'

export function formatAiQuotaHint(quota, balance) {
  if (!quota) return ''
  const free = Math.max(0, Number(quota.aiGenerateFree) || 0)
  const used = Math.max(0, Number(quota.aiGenerateUsed) || 0)
  const cost = Math.max(0, Number(quota.aiGenerateOverCost) || 0)
  const left = Math.max(0, free - used)
  if (left > 0) return 'Qbao 出题次数：今日剩余 ' + left + ' 次，不扣 Qbao 积分'
  if (Number(balance) >= cost) return 'Qbao 出题次数：今日免积分次数已用完，本次扣 ' + cost + ' Qbao 积分'
  return 'Qbao 出题次数：今日免积分次数已用完，积分不足（本次需 ' + cost + ' Qbao 积分）'
}
