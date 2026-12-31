// ============================================================
// filesApi.js — 文件池 API（自 legacy users.js 文件管理部分迁移）
// 上传用 FormData（file + chapterId）；错误统一 readApiError 取中文 message。
// ============================================================
import { fetchWithAuth, apiHandle } from './api'

// POST /files/upload  FormData: file + chapterId(可选)
export async function uploadFile(file, chapterId) {
  const form = new FormData()
  form.append('file', file)
  if (chapterId) form.append('chapterId', chapterId)
  return apiHandle(await fetchWithAuth('/files/upload', { method: 'POST', body: form }), '上传失败')
}

// GET /files?pool=true|false&chapter_id=
export async function listFiles({ pool, chapterId } = {}) {
  const qs = new URLSearchParams()
  if (pool !== undefined && pool !== null) qs.set('pool', pool ? 'true' : 'false')
  if (chapterId) qs.set('chapter_id', chapterId)
  const q = qs.toString()
  return apiHandle(await fetchWithAuth('/files' + (q ? '?' + q : '')), '加载文件失败')
}

// GET /files/usage — 账号级文件池用量
export async function getFileUsage() {
  return apiHandle(await fetchWithAuth('/files/usage'), '获取文件池用量失败')
}

// DELETE /files/:id
export async function deleteFile(id) {
  return apiHandle(await fetchWithAuth('/files/' + id, { method: 'DELETE' }), '删除失败')
}

// POST /files/:id/assign  { chapterId }
export async function assignFile(id, chapterId) {
  return apiHandle(await fetchWithAuth('/files/' + id + '/assign', { method: 'POST', body: JSON.stringify({ chapterId }) }), '分配失败')
}

// DELETE /files/:id/chapters/:chapterId — 只解除一个章节关联
export async function unassignFileFromChapter(id, chapterId) {
  return apiHandle(await fetchWithAuth('/files/' + id + '/chapters/' + encodeURIComponent(chapterId), { method: 'DELETE' }), '移除失败')
}

// POST /files/:id/unassign — 兼容旧客户端：解除全部章节关联
export async function unassignFile(id) {
  return apiHandle(await fetchWithAuth('/files/' + id + '/unassign', { method: 'POST' }), '移除失败')
}

// POST /files/:id/extend
export async function extendFile(id) {
  return apiHandle(await fetchWithAuth('/files/' + id + '/extend', { method: 'POST' }), '续期失败')
}

// 批量为本人当前有效的文件续期。所有文件都有效时才统一扣分；requestId 供重试幂等。
export async function extendFiles(fileIds, requestId) {
  return apiHandle(await fetchWithAuth('/files/extend-batch', {
    method: 'POST',
    body: JSON.stringify({ fileIds, requestId }),
  }), '续期失败')
}

// —— 展示辅助（纯逻辑，同 legacy） ——
export function formatDuration(ms) {
  if (ms <= 0) return '已过期'
  const d = Math.floor(ms / 86400000)
  if (d > 0) return d + ' 天'
  const h = Math.floor((ms % 86400000) / 3600000)
  if (h > 0) return h + ' 小时'
  const m = Math.floor((ms % 3600000) / 60000)
  return m + ' 分钟'
}

export function fileIconFor(mimeType) {
  if (/pdf/.test(mimeType)) return 'file'
  if (/word|doc/.test(mimeType)) return 'edit'
  if (/presentation|ppt/.test(mimeType)) return 'chart'
  if (/image/.test(mimeType)) return 'image'
  if (/text|markdown/.test(mimeType)) return 'file'
  return 'paperclip'
}
