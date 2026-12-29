// ============================================================
// aiTasks.js — AI 生成任务核心（v3.32 P2.1 自 stores/ai.js 拆分）
// 纯函数/无 store 依赖的生成逻辑：题目归一化、策略符合度核算、
// 非流式生成（含 JSON 纠错重试）、池文件诊断。store 只保留编排。
// ============================================================
import { API_BASE } from '../core/env'
// P1-2：必须用钉扎令牌（effectiveToken），不能用 getToken() 活读 localStorage —
// 多标签登录不同账号时会带上别的账号的令牌。
import { effectiveToken } from './api'
import { sleep, fetchWithRetry } from './utils'
import { idbGetMaterial } from './materialsDb'
import { aiUploadFiles, aiStreamGenerate } from './aiApi'
import { computeStrategyTargets } from './strategy'
import { compressImage } from './imageCompress'
import {
  AI_MAX_IMAGES,
  AI_IMAGE_MAX_DATA_URL_CHARS,
  AI_IMAGE_TOTAL_DATA_URL_CHARS,
  AI_IMAGE_MAX_EDGE,
  AI_IMAGE_QUALITY,
  blobToDataUrl,
  isAiImageName,
} from './aiImages'

export const AI_MAX_ATTEMPTS = 3

// 题目归一化：补 id、过滤空题干（生成侧与导入侧共用）
export function normalizeQuestions(questions) {
  return questions
    .map((q, i) => { if (!q.id) q.id = i + 1; return q })
    .filter((q) => q.question && q.question.trim().length > 2)
}

// 策略符合度核算：期望分布（strategySnapshot）vs 实际（按 strategy 字段统计）
export function applyStrategyCompliance(task, questions) {
  if (!questions || questions.length === 0) return
  const sc = { error: 0, review: 0, new: 0, unlabeled: 0 }
  questions.forEach((q) => {
    if (q.strategy && ['error', 'review', 'new'].indexOf(q.strategy) >= 0) sc[q.strategy]++
    else sc.unlabeled++
  })
  const st = task.strategySnapshot
  const totalQ2 = (st ? ['single', 'judge', 'multi', 'term', 'short'].reduce((sum, k) => sum + (Number(st.typeCounts[k]) || 0), 0) : questions.length) || questions.length
  // 与 generatePromptText 同一配额换算（取整 clamp、无标签并入 new）——期望值与提示词一致
  const target = computeStrategyTargets(
    totalQ2,
    st ? st.errPct : 60,
    st ? st.reviewPct : 20,
    st ? st.errorTags : [],
    st ? st.reviewTags : []
  )
  task.strategyCompliance = {
    expected: { error: target.error, review: target.review, new: target.new },
    actual: sc,
    ok: Math.abs(sc.error - target.error) <= 2 && Math.abs(sc.review - target.review) <= 2 && Math.abs(sc.new - target.new) <= 2
  }
}

// 非流式生成（重试在模块内，最多 AI_MAX_ATTEMPTS 次；JSON 解析失败自动纠错重试）
// deps: { aiSelfCheck: boolean }（生成时刻的 selfCheck 配置）
export async function nonStreamGenerate(task, opts, retryPromptBase, deps = {}) {
  let questions = null
  let lastJson = ''
  for (let attempt = 1; attempt <= AI_MAX_ATTEMPTS && !questions; attempt++) {
    if (attempt > 1) await sleep(2000 * (attempt - 1))
    const retryPrompt = attempt > 1
      ? retryPromptBase + '\n\n重要：你上次返回了无效JSON，错误是：' + lastJson + '。请修正后重新输出纯JSON数组。'
      : retryPromptBase
    const genRes = await fetchWithRetry(API_BASE + '/ai/generate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + effectiveToken(),
        'x-ai-api-key': opts.apiKey,
        'x-ai-model': opts.model,
        'x-ai-provider': opts.provider
      },
      body: JSON.stringify({
        textContent: opts.uploadData.text,
        imageUrls: opts.uploadData.images,
        typeCounts: opts.typeCounts,
        prompt: opts.finalPrompt + (attempt > 1 ? retryPrompt.slice(retryPromptBase.length) : ''),
        selfCheck: deps.aiSelfCheck === true,
        chapterHistory: opts.chapterHistory,
        chapterId: opts.chapterId,
        reasoning: opts.reasoning || { enabled: false },
        ...(opts.aiOverride ? { aiOverride: opts.aiOverride } : {})
      })
    }, 3, 5000)
    // P1-2：此前不检查 genRes.ok，401/403/422 的 { error } 会被当作「没有题目」，
    // 重试 3 次后报「AI未返回有效题目」，把一个鉴权问题伪装成业务问题（约 45s 才反馈）。
    if (!genRes || genRes.status === 401) throw new Error('登录已过期，请重新登录后再试')
    if (genRes.status === 403) throw new Error('没有权限使用 AI 生成，请检查账号状态')
    if (!genRes.ok) {
      let msg = ''
      try { msg = (await genRes.clone().json()).error || '' } catch (e) { msg = '' }
      throw new Error(msg || ('AI 服务返回错误（HTTP ' + genRes.status + '）'))
    }
    const genData = await genRes.json()
    if (genData.poolFilesStatus) task._poolFilesStatus = genData.poolFilesStatus
    let raw = genData.questions
    if (!raw && genData.output) raw = genData.output
    if (!raw && typeof genData === 'object') raw = Object.values(genData).find((v) => Array.isArray(v) || typeof v === 'string')
    if (typeof raw === 'string') {
      raw = raw.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim()
      try { questions = JSON.parse(raw) } catch (e) {
        lastJson = e.message
        if (attempt < AI_MAX_ATTEMPTS) continue
        else throw new Error('JSON格式错误: ' + e.message)
      }
    }
    if (Array.isArray(raw)) questions = raw
    if (!Array.isArray(questions) || questions.length === 0) {
      lastJson = '不是数组或为空'
      if (attempt < AI_MAX_ATTEMPTS) continue
      else throw new Error('AI未返回有效题目')
    }
    questions = normalizeQuestions(questions)
    if (questions.length === 0) {
      lastJson = '题目内容为空'
      if (attempt < AI_MAX_ATTEMPTS) continue
      else throw new Error('AI返回的题目全部为空')
    }
  }
  return questions
}


// 将 IndexedDB 中的图片 data URL 还原成 File：优先沿用 data URL 的 MIME，
// 缺失/非标准时按扩展名兜底；只允许 ChatECNU 图像理解支持的格式。
function aiImageFileFromDataUrl(dataUrl, name) {
  const raw = String(dataUrl || '')
  const comma = raw.indexOf(',')
  if (comma < 0 || !raw.toLowerCase().startsWith('data:image/')) {
    throw new Error('图片「' + name + '」数据无效，请重新添加')
  }
  const meta = raw.slice(0, comma)
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64$/i.exec(meta)
  if (!m) throw new Error('图片「' + name + '」数据无效，请重新添加')
  let mime = m[1].toLowerCase()
  if (mime === 'image/jpg') mime = 'image/jpeg'
  if (mime !== 'image/png' && mime !== 'image/jpeg' && mime !== 'image/webp') {
    throw new Error('图片「' + name + '」格式不支持，请使用 png/jpg/webp')
  }
  const bin = atob(raw.slice(comma + 1))
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new File([bytes], name, { type: mime })
}

// 压缩到适合随 JSON 请求发送的体积。先按 AI_IMAGE_MAX_EDGE/QUALITY，仍超限则
// 逐级降尺寸与质量；全部失败时抛错，不把一个必然被服务端 422 的大图发出去。
async function prepareImageDataUrl(dataUrl, name) {
  let file = aiImageFileFromDataUrl(dataUrl, name)
  const attempts = [
    { maxEdge: AI_IMAGE_MAX_EDGE, quality: AI_IMAGE_QUALITY },
    { maxEdge: 1600, quality: 0.72, skipBelowBytes: 0 },
    { maxEdge: 1280, quality: 0.65, skipBelowBytes: 0 },
  ]
  for (const opts of attempts) {
    const compressed = await compressImage(file, opts)
    if (!compressed || !compressed.file) continue
    const out = await blobToDataUrl(compressed.file)
    if (out.length <= AI_IMAGE_MAX_DATA_URL_CHARS) return out
    // 下一轮压缩的是上一轮产物，避免每次都从原始大图开始。
    if (compressed.file !== file) file = compressed.file
  }
  throw new Error('图片「' + name + '」压缩后仍过大，请更换较小的图片')
}

// —— 本地资料上传解析（P2.1 拆分；materials 由调用方传入） ——
export async function prepareUploadData(materials, task) {
  const localMaterials = (materials || []).filter((m) => !m._poolFile)
  const files = []
  const images = []
  let totalImageChars = 0
  for (const m of localMaterials) {
    const isImage = isAiImageName(m.name)
    const dataUrl = await idbGetMaterial(m.id)
    if (!dataUrl) {
      if (isImage) {
        throw new Error('图片「' + m.name + '」本地无缓存，无法随本次出题使用；请在当前设备重新添加该图片')
      }
      if (task.log) task.log.push('资料 ' + m.name + ' 本地无缓存，将在服务端读取')
      continue
    }
    if (isImage) {
      if (images.length >= AI_MAX_IMAGES) {
        throw new Error('每章最多使用 ' + AI_MAX_IMAGES + ' 张图片，请先移除多余图片')
      }
      const prepared = await prepareImageDataUrl(dataUrl, m.name)
      if (totalImageChars + prepared.length > AI_IMAGE_TOTAL_DATA_URL_CHARS) {
        throw new Error('图片资料总体积过大，请减少图片数量或压缩后再试')
      }
      images.push(prepared)
      totalImageChars += prepared.length
      continue
    }
    const dec = atob(dataUrl.split(',')[1])
    const bin = new Uint8Array(dec.length)
    for (let j = 0; j < dec.length; j++) bin[j] = dec.charCodeAt(j)
    files.push(new Blob([bin], { type: m.type || 'application/octet-stream' }))
    files[files.length - 1]._name = m.name
  }
  let uploadData = { text: '', images }
  if (files.length > 0) {
    const named = files.map((blob, i) => new File([blob], blob._name || ('file' + i), { type: blob.type }))
    const uploaded = await aiUploadFiles(named)
    uploadData = { text: uploaded.text || '', images }
  }
  await sleep(1000)
  return uploadData
}

// —— 流式生成（v3.30.1 起停用，保留代码便于恢复；P2.1 拆分） ——
// deps: { data, abortSignal, aiSelfCheck }
export async function streamGenerate(task, opts, deps = {}) {
  const data = deps.data
  const ch = data.state.chapters[task.chapterId]
  // 空 set 预创建（原 store 内 createEmptyQuizSet 语义）
  let emptySet = null
  if (ch) {
    if (!ch.quizSets) ch.quizSets = []
    emptySet = { questions: [], userAnswers: [], currentIdx: 0, createdAt: Date.now() }
    ch.quizSets.push(emptySet)
    ch.currentQuizSetIdx = ch.quizSets.length - 1
  }
  task.streamSetRef = emptySet
  let lastSaveAt = 0

  const result = await aiStreamGenerate(
    {
      apiKey: opts.apiKey, provider: opts.provider, model: opts.model,
      aiOverride: opts.aiOverride,
      textContent: opts.uploadData.text,
      imageUrls: opts.uploadData.images,
      typeCounts: opts.typeCounts,
      prompt: opts.finalPrompt,
      chapterHistory: opts.chapterHistory,
      chapterId: opts.chapterId,
      selfCheck: deps.aiSelfCheck === true,
      reasoning: opts.reasoning
    },
    {
      signal: deps.abortSignal ? deps.abortSignal : undefined,
      onProgress: (newParsed, totalCount) => {
        task.streamQuestionCount = totalCount
        if (task.streamSetRef) {
          task.streamSetRef.questions.push.apply(task.streamSetRef.questions, newParsed)
          const undefs = newParsed.map(() => undefined)
          task.streamSetRef.userAnswers.push.apply(task.streamSetRef.userAnswers, undefs)
        }
        const now = Date.now()
        if (now - lastSaveAt > 1000) {
          lastSaveAt = now
          data.saveState()
        }
      },
      onChunk: async (evt) => {
        if (evt.done && evt.questions && Array.isArray(evt.questions)) {
          const oldAnswers = task.streamSetRef ? task.streamSetRef.userAnswers.slice() : []
          if (task.streamSetRef) {
            task.streamSetRef.questions = evt.questions.slice()
            task.streamSetRef.userAnswers = []
            for (let k = 0; k < evt.questions.length; k++) {
              task.streamSetRef.userAnswers.push(k < oldAnswers.length && oldAnswers[k] !== undefined ? oldAnswers[k] : undefined)
            }
          }
        }
        if (evt.poolFilesStatus) task._poolFilesStatus = evt.poolFilesStatus
      }
    }
  )

  if (result.poolFilesStatus) task._poolFilesStatus = result.poolFilesStatus
  if (task.streamSetRef && ch) {
    if (!ch.questions) ch.questions = []
    result.questions.forEach((q) => ch.questions.push(q))
    if (!ch.userAnswers) ch.userAnswers = []
    ch.userAnswers = ch.userAnswers.concat(result.questions.map(() => undefined))
  }
  return normalizeQuestions(result.questions)
}

// 池文件诊断：生成结果中的池文件状态 → 失败告警/成功计数（只跑一次）
export function processPoolDiagnostics(task) {
  if (task.poolFilesTotal !== undefined || !task._poolFilesStatus || !Array.isArray(task._poolFilesStatus)) return
  const pfs = task._poolFilesStatus
  const failed = pfs.filter((s) => !s.extracted || s.empty || s.error)
  if (failed.length > 0) {
    task.poolFileWarnings = failed.map((s) => s.name + ': ' + (s.error || (s.empty ? '内容为空' : '提取失败')))
  }
  const ok = pfs.filter((s) => s.extracted && !s.empty && !s.error)
  task.poolFilesUsed = ok.length
  task.poolFilesTotal = pfs.length
  delete task._poolFilesStatus
}