// 桌面端任务栏/托盘未读角标
// 未读数来自聊天 store；桌面壳通过 preload IPC 收到数量和两张 PNG：
//   tray    —— 托盘图标（Q 图标 + 右上角红底数字）
//   overlay —— Windows 任务栏叠加角标（仅红底数字）
// 图标在这里用 canvas 生成，主进程只负责设置，不引入字体渲染依赖。
import { IS_DESKTOP, desktopBridge } from '../core/env'

export function badgeText(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return ''
  const count = Math.min(9999, Math.floor(n))
  return count > 99 ? '99+' : String(count)
}

function roundRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.arcTo(x + w, y, x + w, y + h, radius)
  ctx.arcTo(x + w, y + h, x, y + h, radius)
  ctx.arcTo(x, y + h, x, y, radius)
  ctx.arcTo(x, y, x + w, y, radius)
  ctx.closePath()
}

function drawQIcon(ctx, size) {
  const gradient = ctx.createLinearGradient(0, 0, size, size)
  gradient.addColorStop(0, '#4D6BFE')
  gradient.addColorStop(1, '#7C5CFF')
  roundRect(ctx, 0, 0, size, size, size * 0.22)
  ctx.fillStyle = gradient
  ctx.fill()
  ctx.fillStyle = '#FFFFFF'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'alphabetic'
  ctx.font = `700 ${Math.round(size * 0.594)}px Arial, Helvetica, sans-serif`
  ctx.fillText('Q', size * 0.5, size * 0.703)
}

function drawBadge(ctx, cx, cy, radius, label) {
  // 白色外圈让角标在深浅背景上都能看清。
  ctx.beginPath()
  ctx.arc(cx, cy, radius + 2, 0, Math.PI * 2)
  ctx.fillStyle = '#FFFFFF'
  ctx.fill()
  ctx.beginPath()
  ctx.arc(cx, cy, radius, 0, Math.PI * 2)
  ctx.fillStyle = '#F03D3D'
  ctx.fill()
  ctx.fillStyle = '#FFFFFF'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  const chars = label.length
  // 字号必须相对角标半径计算，不能按画布尺寸：99+ 三字符也要能放进圆内。
  const factor = chars >= 3 ? 0.82 : chars === 2 ? 1.05 : 1.4
  ctx.font = `700 ${Math.round(radius * factor)}px "Segoe UI", Arial, sans-serif`
  ctx.fillText(label, cx, cy + 0.5)
}

function makeCanvas(size) {
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  return canvas
}

export function buildBadgeImages(count) {
  const label = badgeText(count)
  if (!label) return { tray: '', overlay: '' }

  const tray = makeCanvas(64)
  const trayCtx = tray.getContext('2d')
  if (!trayCtx) throw new Error('canvas 2d context unavailable')
  drawQIcon(trayCtx, 64)
  drawBadge(trayCtx, 46, 17, 15, label)

  const overlay = makeCanvas(32)
  const overlayCtx = overlay.getContext('2d')
  if (!overlayCtx) throw new Error('canvas 2d context unavailable')
  drawBadge(overlayCtx, 16, 16, 14, label)

  return { tray: tray.toDataURL('image/png'), overlay: overlay.toDataURL('image/png') }
}

let cachedCount = -1
let cachedImages = { tray: '', overlay: '' }
let canvasWarned = false

export function syncDesktopUnreadBadge(value) {
  if (!IS_DESKTOP) return
  const bridge = desktopBridge()
  if (!bridge || typeof bridge.setUnreadCount !== 'function') return

  const n = Number.isFinite(Number(value)) ? Math.max(0, Math.min(9999, Math.floor(Number(value)))) : 0
  if (n === 0) {
    cachedCount = -1
    const sent = Promise.resolve(bridge.setUnreadCount({ count: 0 }))
    if (sent && typeof sent.catch === 'function') sent.catch((e) => console.warn('[desktop-badge] 清理未读角标失败', e && e.message))
    return
  }

  if (cachedCount !== n) {
    try {
      cachedImages = buildBadgeImages(n)
    } catch (e) {
      if (!canvasWarned) {
        canvasWarned = true
        console.warn('[desktop-badge] 生成未读角标图标失败', e && e.message)
      }
      cachedImages = { tray: '', overlay: '' }
    }
    cachedCount = n
  }

  const payload = { count: n }
  if (cachedImages.tray) payload.tray = cachedImages.tray
  if (cachedImages.overlay) payload.overlay = cachedImages.overlay
  const sent = Promise.resolve(bridge.setUnreadCount(payload))
  if (sent && typeof sent.catch === 'function') sent.catch((e) => console.warn('[desktop-badge] 设置未读角标失败', e && e.message))
}
