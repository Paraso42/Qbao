// ============================================================
// aiImages.js — AI 资料图片的共享限制（前端）
// 与服务端 lib/aiImages.js 的上限保持一致；图片在本机压缩后作为
// data URL 随 /ai/generate 或 /ai/tasks 请求发送。
// ============================================================

export const AI_IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'webp']
export const AI_IMAGE_ACCEPT = '.png,.jpg,.jpeg,.webp'
export const AI_MAX_IMAGES = 6
export const AI_IMAGE_MAX_BYTES = 10 * 1024 * 1024
// 单张 / 全部图片 data URL 的字符上限（与服务端一致）
export const AI_IMAGE_MAX_DATA_URL_CHARS = 8 * 1024 * 1024
export const AI_IMAGE_TOTAL_DATA_URL_CHARS = 8.5 * 1024 * 1024

// 聊天图片已有 1600px 压缩；AI 出题需要识别细小文字，允许略大一些。
export const AI_IMAGE_MAX_EDGE = 1920
export const AI_IMAGE_QUALITY = 0.82

export function imageExt(name) {
  return String(name || '').split('.').pop().toLowerCase()
}

export function isAiImageName(name) {
  return AI_IMAGE_EXTS.indexOf(imageExt(name)) !== -1
}

export function aiImageMime(name) {
  const ext = imageExt(name)
  if (ext === 'png') return 'image/png'
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg'
  if (ext === 'webp') return 'image/webp'
  return ''
}

// Blob/File → data URL（浏览器 FileReader）。
export function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    if (typeof FileReader === 'undefined') return reject(new Error('当前环境不支持读取图片'))
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(reader.error || new Error('读取图片失败'))
    reader.readAsDataURL(blob)
  })
}
