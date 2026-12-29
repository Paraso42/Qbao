// 通用工具（自 legacy utils.js + state.js 抽取，语义不变）
import { ref } from 'vue'
import { API_BASE } from '../core/env'
import { getActiveMultiSettings, normalizeMultiSettings } from './questionSettings'

// KaTeX 是外部脚本，首次访问时不阻塞应用启动；它异步就绪后递增此版本号。
// renderMarkdown 在渲染期间读取它，让已经挂载的公式视图自动重算一次，
// 这样「先出界面、后补公式排版」不会留下永久退化的公式。
const katexReadyRevision = ref(0)

export function notifyKatexReady() {
  katexReadyRevision.value += 1
}

export function isObjType(t) { return t === 'single' || t === 'judge' || t === 'multi' }

// 多选/不定项的答案集合：升序去重，兼容旧数据里的字符串（"A,C" 等）与数组。
export function normalizeIndexSet(answer) {
  if (typeof answer === 'string') {
    const text = answer.trim()
    if (!text) return []
    if (!/^[A-Ha-h0-9().,，、;；|/\\\-\s]+$/.test(text)) return []
    const out = []
    for (const ch of text) {
      if (ch >= 'A' && ch <= 'H') out.push(ch.charCodeAt(0) - 65)
      else if (ch >= 'a' && ch <= 'h') out.push(ch.charCodeAt(0) - 97)
      else if (ch >= '0' && ch <= '9') out.push(Number(ch))
    }
    return Array.from(new Set(out)).sort((a, b) => a - b)
  }
  if (!Array.isArray(answer)) return []
  const nums = []
  answer.forEach((v) => {
    if (typeof v === 'number') {
      if (Number.isInteger(v) && v >= 0) nums.push(v)
    } else if (typeof v === 'string') {
      // 数组元素也可能是 "A" / "C" / "A,C"：逐个按同一套规则解析，避免丢失字母答案。
      nums.push(...normalizeIndexSet(v))
    }
  })
  return Array.from(new Set(nums)).sort((a, b) => a - b)
}

export function correctIndices(q) {
  if (!q) return []
  if (q.type === 'multi') return normalizeIndexSet(q.answer)
  if (q.type === 'single' || q.type === 'judge') {
    return Number.isInteger(q.answer) && q.answer >= 0 ? [q.answer] : []
  }
  return []
}

export function indexLetters(indices, sep = '、') {
  return normalizeIndexSet(indices).map((i) => String.fromCharCode(65 + i)).join(sep)
}

// 三态判定：correct（绿）/ partial（黄）/ wrong（红）。未作答返回 null。
// 不定项默认「少选/多选都错」；开启 partialCredit 后，非空且未选错但漏选的答案记 partial。
export function getAnswerResult(q, answer, multiSettings) {
  if (!q) return 'wrong'
  if (q.type === 'term' || q.type === 'short') {
    if (answer === undefined || answer === null || answer === -1) return null
    return 'correct'
  }
  if (answer === undefined || answer === null || answer === -1) return null
  if (q.type === 'single' || q.type === 'judge') return answer === q.answer ? 'correct' : 'wrong'
  if (q.type === 'multi') {
    const correct = correctIndices(q)
    const chosen = normalizeIndexSet(answer)
    if (correct.length === 0 || chosen.length === 0) return 'wrong'
    const same = chosen.length === correct.length && chosen.every((i) => correct.includes(i))
    if (same) return 'correct'
    const settings = multiSettings ? normalizeMultiSettings(multiSettings) : getActiveMultiSettings()
    const noWrong = chosen.every((i) => correct.includes(i))
    if (settings.partialCredit && noWrong && chosen.length < correct.length) return 'partial'
    return 'wrong'
  }
  return null
}

// 将服务端返回的相对媒体 URL（avatars/…、/avatars/…、uploads/…、/uploads/…）
// 解析为可访问的绝对 URL：网页版取当前 origin，桌面版取 API_BASE origin。
// 绝对 URL 仅放行白名单协议（http/https、图片 data:、blob:），其余带 scheme 的
// 伪协议（javascript:/vbscript:/data:text/html 等）一律返回空串，防止被注入
// 到 src/href（T4 整改）。无 scheme 的相对路径保持原语义。
export function resolveMediaUrl(url) {
  if (!url || typeof url !== 'string') return ''
  if (/^(https?:|blob:)/i.test(url)) return url
  if (/^data:image\/(png|jpe?g|gif|webp);/i.test(url)) return url
  // 形如 "scheme:..." 的非白名单协议（伪协议）→ 拒绝。
  // 先 trim 再检测：浏览器解析 href/src 时会忽略首尾空白，防 "  javascript:..." 绕过。
  const trimmed = url.trim()
  if (trimmed && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return ''
  let origin = ''
  if (/^https?:/i.test(API_BASE)) {
    try { origin = new URL(API_BASE).origin } catch (e) { origin = '' }
  }
  if (!origin && typeof location !== 'undefined') origin = location.origin
  if (url.charAt(0) === '/') return origin + url
  if (url.indexOf('avatars/') === 0 || url.indexOf('uploads/') === 0) return origin + '/' + url
  return url
}

// —— 受保护媒体（本轮复查 P0-1）——
// 聊天附件 / 工单图片的下载端点已加鉴权（requireAuthOrMediaToken）。这些资源用
// <img src> 渲染，浏览器不会为 <img> 附带 Authorization 头，因此由服务端在出站
// 时（上传响应、消息列表）签一个短时效 ticket（?t=exp.sig）。这里只判断路径、
// 不生成任何凭证：ticket 由服务端下发，前端原样保留。
const MEDIA_PATHS = ['/api/v1/chat/files/', '/api/v1/issues/images/']
export const MEDIA_TICKET_PARAM = 't'

// 自身 API 的 origin（网页版=同源；桌面版=注入的 apiBase origin）。
function apiOrigin() {
  if (/^https?:/i.test(API_BASE)) {
    try { return new URL(API_BASE).origin } catch (e) { return '' }
  }
  return typeof location !== 'undefined' ? location.origin : ''
}

// 判断是否为「本服务」的受保护媒体路径。
// 兼容两种形态：数据库里存的相对路径（/api/v1/…），以及 resolveMediaUrl 解析后的绝对
// URL（网页版同源、桌面版 apiBase origin）。**必须是自身 origin**：否则一旦消息里混入
// 指向外部主机的同形路径，就会把本服务的 ticket 泄露给第三方主机。
export function isMediaPath(url) {
  if (!url || typeof url !== 'string') return false
  const clean = url.split('?')[0].split('#')[0]
  for (const p of MEDIA_PATHS) {
    if (clean.indexOf(p) === 0) return true
    // 绝对 URL：与自身 origin 拼接后再比对
    const origin = apiOrigin()
    if (origin && clean.indexOf(origin + p) === 0) return true
  }
  return false
}

// 给签名 URL 补 ticket。**幂等**：已带 ticket、非受保护路径、服务端未签发时原样返回。
// mediaUrl 为服务端下发的带 ticket 版本（同一次会话内生成，故直接复用）。
//
// v3.37.2 事故修复：本函数曾被「入参本身就是服务端下发的带票 URL」的调用形态命中，
// 于是 ticket 被追加第二次（?t=X&t=X）。服务端拿到的 req.query.t 变成 "X,X"，验签必然
// 失败 → 聊天图片与工单截图全部 401 裂图（上传预览正常、发出后看不见）。因此这里保证：
//   ① 入参已带 ticket → 不再追加，原样返回；
//   ② 追加前先剥掉入参里可能存在的旧 ticket，最终地址里只会有一个 t 参数。
export function withMediaTicket(url, mediaUrl) {
  if (!isMediaPath(url)) return url
  const ticketRe = new RegExp('[?&]' + MEDIA_TICKET_PARAM + '=[^&#]*')
  if (ticketRe.test(url)) return url
  const m = new RegExp('[?&]' + MEDIA_TICKET_PARAM + '=([^&#]+)').exec(mediaUrl || '')
  if (!m) return url
  const sep = url.indexOf('?') === -1 ? '?' : '&'
  return url + sep + MEDIA_TICKET_PARAM + '=' + m[1]
}

// 供组件直接使用：解析相对路径为绝对可访问 URL，并带上媒体 ticket。
// clean 允许两种形态：① 服务端下发的带票 URL（消息列表/上传响应，ticket 原样保留）；
// ② 干净路径 + 服务端带票版本（本地数据中心化场景）。两种形态都只会得到一个 t 参数。
export function resolveMediaSrc(clean, mediaUrl) {
  return withMediaTicket(resolveMediaUrl(clean), mediaUrl || clean)
}

export function getCi(q, answer) {
  if (!q) return false
  if (answer === -1) return false // 未作答判为错误
  if (q.type === 'term' || q.type === 'short') return true
  if (q.type === 'single' || q.type === 'judge' || q.type === 'multi') {
    // 兼容旧调用：部分正确不等于完全正确，这里只返回 true（完美命中）。
    return getAnswerResult(q, answer) === 'correct'
  }
  return null
}

export function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

export function formatFileSize(bytes) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB'
  return (bytes / 1048576).toFixed(1) + ' MB'
}

export function generateMaterialId() {
  return 'mat_' + Date.now().toString(36) + '_' + Math.random().toString(36).substr(2, 6)
}

export function generateId(prefix) {
  return (prefix || 'id') + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).substr(2, 6)
}

export function escapeHtml(text) {
  if (typeof text !== 'string') return String(text ?? '')
  // 无 DOM 环境（vitest node 单测/SSR）退化为等价转义：textContent→innerHTML 只转义 & < >
  if (typeof document === 'undefined') {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  }
  const d = document.createElement('div')
  d.textContent = text
  return d.innerHTML
}

// KaTeX + Markdown 渲染（同 legacy renderMarkdown；katex 为全局脚本注入）
export function renderMarkdown(text) {
  if (typeof text !== 'string') return escapeHtml(String(text ?? ''))
  // 在 Vue 渲染/计算属性中读取：KaTeX 晚到也会触发公式重新排版。
  void katexReadyRevision.value
  const katexLib = (typeof window !== 'undefined' && window.katex) || null

  // P0.6: 每次渲染生成不可预测的占位符盐——用户输入伪造 %%DM..%%/%%IM..%% 时
  // 不会被误还原成 undefined 或错位的 KaTeX HTML（此前越界索引会输出 "undefined"）。
  const salt = Math.random().toString(36).slice(2, 10)
  const dmTok = (i) => '%%DM' + salt + i + '%%'
  const imTok = (i) => '%%IM' + salt + i + '%%'

  // Step 1: $$...$$ display math 占位
  const displayMath = []
  let s = text.replace(/\$\$([\s\S]+?)\$\$/g, (_, m) => {
    if (katexLib) {
      try { displayMath.push(katexLib.renderToString(m.trim(), { displayMode: true, throwOnError: false })) }
      catch (e) { displayMath.push('<code class="katex-error">' + escapeHtml(m.trim()) + '</code>') }
    } else {
      displayMath.push('<code>' + escapeHtml(m.trim()) + '</code>')
    }
    return dmTok(displayMath.length - 1)
  })

  // Step 2: $...$ inline math 占位
  const inlineMath = []
  s = s.replace(/\$([^\$]+?)\$/g, (_, m) => {
    if (katexLib) {
      try { inlineMath.push(katexLib.renderToString(m.trim(), { displayMode: false, throwOnError: false })) }
      catch (e) { inlineMath.push('<code class="katex-error">' + escapeHtml(m.trim()) + '</code>') }
    } else {
      inlineMath.push('<code>' + escapeHtml(m.trim()) + '</code>')
    }
    return imTok(inlineMath.length - 1)
  })

  // Step 3: 其余文本转义
  s = escapeHtml(s)

  // Step 4: 恢复 KaTeX HTML（带盐精确匹配；索引越界兜底返回原 token，不输出 undefined）
  s = s.replace(new RegExp('%%DM' + salt + '(\\d+)%%', 'g'), (m, i) => displayMath[parseInt(i)] !== undefined ? displayMath[parseInt(i)] : m)
  s = s.replace(new RegExp('%%IM' + salt + '(\\d+)%%', 'g'), (m, i) => inlineMath[parseInt(i)] !== undefined ? inlineMath[parseInt(i)] : m)

  // Step 5: 安全的 Markdown 标记
  s = s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
  s = s.replace(/\*(.+?)\*/g, '<em>$1</em>')
  s = s.replace(/`([^`]+)`/g, '<code>$1</code>')
  s = s.replace(/\n/g, '<br>')
  return s
}

// 带重试的 fetch（自 legacy ai-workflow.js fetchWithRetry 语义）
export async function fetchWithRetry(url, options, maxAttempts = 3, retryDelayMs = 5000) {
  let lastErr = null
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(url, options)
      if (!res.ok) {
        // 本轮复查 P1-2：4xx 是确定性失败（401 过期、403、422 参数错），重试无意义，
        // 且此前会把 { error: '登录已过期' } 当作正常响应返回给调用方，导致
        // 「登录过期」被上游报成「AI未返回有效题目」。这里只对 5xx/429 重试。
        let retryable = res.status >= 500 || res.status === 429
        // 并发队列满属于确定性拒绝，服务端会返回 { retryable: false }；
        // 此时再自动重试只会叠压已经满载的队列。只读 clone，保留原响应体给调用方。
        if (retryable && res.status === 429 && typeof res.clone === 'function') {
          try {
            const body = await res.clone().json()
            if (body && body.retryable === false) retryable = false
          } catch {
            // 非 JSON 错误体：保持旧的 429 重试策略
          }
        }
        lastErr = new Error('HTTP ' + res.status)
        if (retryable && attempt < maxAttempts) { await sleep(retryDelayMs * attempt); continue }
        return res
      }
      return res
    } catch (e) {
      lastErr = e
      if (attempt < maxAttempts) { await sleep(retryDelayMs * attempt); continue }
      throw e
    }
  }
  throw lastErr
}

export function clamp(v, min, max) { return Math.max(min, Math.min(max, v)) }

// 头像裁剪导出参数（AvatarCropDialog 使用）：把正方形裁剪视口（边长 viewport）按“所见即所得”
// 映射到图片自然坐标。fit 为 cover 适配后的几何 { naturalW, naturalH, displayW, displayH, offsetX, offsetY }，
// zoomPct 为当前缩放百分比。返回 { srcX, srcY, srcSize, displayW, displayH }：
// - 视口左上角 (0,0) 对应图片自然坐标 (srcX, srcY)（可为负，drawImage 会裁剪图片外的透明区域）
// - srcSize 为视口边长对应的图片自然边长；导出中心恒等于视口中心映射点
export function avatarCropSource(fit, zoomPct, viewport = 280) {
  const s = zoomPct / 100
  const displayW = fit.displayW * s
  const displayH = fit.displayH * s
  // 归一化 -0 → 0（避免 canvas drawImage 源矩形出现 -0）
  const zero = (v) => (v === 0 ? 0 : v)
  return {
    srcX: zero(-fit.offsetX / displayW * fit.naturalW),
    srcY: zero(-fit.offsetY / displayH * fit.naturalH),
    srcSize: viewport / displayW * fit.naturalW,
    displayW,
    displayH
  }
}
