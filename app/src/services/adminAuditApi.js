// 管理员操作记录（只读）
import { fetchWithAuth, readApiError } from './api'

async function request(path, fallback) {
  let res
  try {
    res = await fetchWithAuth(path, { method: 'GET' })
  } catch (e) {
    throw new Error('网络错误，请稍后重试')
  }
  if (!res) throw new Error('请先登录')
  if (!res.ok) throw new Error(await readApiError(res, fallback))
  return res.json()
}

export function getAdminAudit(params = {}) {
  const qs = new URLSearchParams()
  if (params.page) qs.set('page', String(params.page))
  if (params.limit) qs.set('limit', String(params.limit))
  if (params.action) qs.set('action', params.action)
  if (params.targetType) qs.set('targetType', params.targetType)
  if (params.search) qs.set('search', params.search)
  const q = qs.toString()
  return request('/admin/audit' + (q ? '?' + q : ''), '加载操作记录失败')
}
