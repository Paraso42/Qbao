const { pool } = require('../db');
const { requireAuth } = require('../middleware');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { getAllProviders } = require('../providers');
const { asyncHandler, ApiError } = require('../lib/errorHandler');
const { validate } = require('../lib/validate');
const { aiGenerateBodySchema, aiTestBodySchema } = require('../schemas/ai.schema');
const {
  parseAiHeaders,
  resolveAiTarget,
  resolveReasoningOptions,
  calculateMaxTokens,
} = require('../lib/aiRequest');
const { finalizeAiQuestions } = require('../services/aiQuestionFinalizer');
const { buildQuestionContext } = require('../services/aiQuestionContext');
const { retryJsonQuestions, requestNonStreamQuestions } = require('../services/aiQuestionRequest');
const { assertChapterCanGenerate } = require('../services/chapterSessionGuard');
const { acquireChapterGenerationLock } = require('../services/chapterGenerationLock');
// P1-4：上传白名单统一走 config/files.js（此前 AI 上传通道完全没有白名单）
const { POOL_ALLOWED_EXTS, AI_UPLOAD_MAX_TOTAL_BYTES } = require('../config/files');
const { assertImagesSupported } = require('../lib/aiImages');
const { responseFormatFor } = require('../lib/aiResponseFormat');
const { AiQueueError } = require('../lib/aiConcurrencyGate');
const { upstreamStatus, upstreamMessage, upstreamClientStatus } = require('../lib/aiErrors');
const pointsService = require('../services/pointsService');
const aiQuestionParser = require('../services/aiQuestionParser');

// T6：AI 出题「成功计费」——仅当一次生成真正产出题目并返回成功时才扣费。
// 失败/取消/解析失败路径不扣费；扣费 DB 瞬时错误仅记日志，不阻塞结果返回
//（每日低峰 reconcileAll 以台账为准兜底）。
// quotaAt：本次直连生成请求的计时起点（略早于 started 审计行落库）。
// 计费时用它排除当前请求，避免第 10 次免费请求因“已用 10 次”被误扣。
async function chargeGenerateSuccess(userId, quotaAt) {
  try {
    await pointsService.checkAndChargeAiQuota(pool, userId, 'generate', quotaAt ? { before: quotaAt } : undefined);
  } catch (e) {
    console.warn('[points] charge on success failed:', e.message);
  }
}

// 所有「真正产出并返回题目」的出口统一走这里：先记成功审计，再计费。
// 流式早停、流式最终解析、JSON 纠错重试、非流式四条路径不得各自漏记或漏扣。
async function recordGenerationSuccess(userId, model, quotaAt) {
  await logAiRequest(userId, model, 'ok');
  await chargeGenerateSuccess(userId, quotaAt);
}

// v3.33.1：上游瞬时故障（401/429/5xx/网络错，如 ECNU 网关"获取第三方元数据失败"）
// 自动重试一次并给出友好提示；测试连接与讲解共用。
// 具体错误文案与状态映射集中在 lib/aiErrors.js，任务队列与直连路径保持同一口径。
function friendlyUpstreamError(e, providerName) {
  return upstreamMessage(e, providerName);
}

// 并发闸门/上游限流要返回可识别的 429，而不是被兜成 500：
// 客户端据此区分「可重试的繁忙」与「参数/权限错误」；队列满明确标 retryable=false，
// 避免前端在本地队列已满时继续叠加重试请求。
function aiRateLimitResponse(e) {
  if (e instanceof AiQueueError) {
    return { status: 429, body: { error: e.message, code: e.code, retryable: false } };
  }
  if (e && e.status === 429) {
    return { status: 429, body: { error: 'AI 服务当前繁忙（上游 429），请稍后重试', retryable: true } };
  }
  return null;
}
async function chatCompletionsWithRetry(provider, apiKey, model, messages, opts) {
  let lastErr = null
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await provider.chatCompletions(apiKey, model, messages, opts)
    } catch (e) {
      lastErr = e
      const st = upstreamStatus(e)
      // 429 已由支持限流的适配器（ECNU）内部退避/排队，这里不再叠一层重试；
      // 401 是确定性鉴权失败，重试一次只会多打一次无效请求。
      const providerHandles429 = !!(provider && provider.handlesRateLimit === true)
      const retryable = !(e && e.retryable === false) &&
        ((st >= 500 && st <= 599) || st === 0 || (st === 429 && !providerHandles429))
      if (retryable && attempt === 0) {
        console.log('[ai] upstream transient status=' + st + ', retrying once...')
        await new Promise((resolve) => setTimeout(resolve, 1200))
        continue
      }
      break
    }
  }
  throw lastErr
}

// AI 请求审计：所有路径都记录 status，失败也不影响主流程。
async function logAiRequest(userId, model, status) {
  try {
    await pool.query(
      'INSERT INTO ai_request_log (user_id, model, status) VALUES ($1, $2, $3)',
      [userId, model, status]
    );
  } catch (e) {
    console.warn('[ai-audit] log failed:', e.message);
  }
}

// T16: 上传根目录统一为仓库级 uploads/（与 chat/issues/pool/avatars 一致）
const uploadDir = path.join(__dirname, '../../../uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
// P1-4：AI 出题资料上传此前只有体积上限、没有类型白名单 ——
// 任意扩展名（含 .exe/.svg/.html）都会被 multer 落盘到 uploads/，
// 再由 extractText() 的 default 分支回一句「不支持的文件类型」，文件却已落盘。
// 与 files/chat/issues 三条通道对齐：扩展名白名单在 multer 阶段就拦掉，
// 非法请求连一个字节都不写盘。
const upload = multer({
  dest: uploadDir,
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: function (req, file, cb) {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!POOL_ALLOWED_EXTS.includes(ext)) {
      const err = new ApiError(422, '不支持的文件类型：' + (ext || '未知') + '；仅支持 ' + POOL_ALLOWED_EXTS.join('/').slice(1));
      return cb(err);
    }
    cb(null, true);
  },
});

// Pre-check document parsing dependencies
var mammothAvailable = false;
try { require('mammoth'); mammothAvailable = true; } catch(e) {
  console.error('CRITICAL: mammoth package not installed. DOCX files will fail to extract.');
}
var pdfParseAvailable = false;
try { require('pdf-parse'); pdfParseAvailable = true; } catch(e) {
  console.error('CRITICAL: pdf-parse package not installed. PDF files will fail to extract.');
}
var unzipperAvailable = false;
try { require('unzipper'); unzipperAvailable = true; } catch(e) {
  console.error('CRITICAL: unzipper package not installed. PPTX files will fail to extract.');
}

async function extractText(filePath, ext) {
  // Image files — return empty with diagnostic info
  if (['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext)) {
    return { type: 'text', content: '', extracted: true, empty: true };
  }
  // Plain text files
  if (['txt', 'md'].includes(ext)) {
    var txtContent = fs.readFileSync(filePath, 'utf-8');
    return { type: 'text', content: txtContent, extracted: true, empty: !txtContent.trim() };
  }
  // PDF
  if (ext === 'pdf') {
    if (!pdfParseAvailable) {
      return { type: 'text', content: '', extracted: false, error: 'pdf-parse 包未安装' };
    }
    try {
      const pdf = require('pdf-parse');
      const raw = fs.readFileSync(filePath);
      const data = await pdf(raw);
      if (!data.text || data.text.trim().length === 0) {
        return { type: 'text', content: '', extracted: true, empty: true, warning: '未提取到文字内容' };
      }
      return { type: 'text', content: data.text, extracted: true, empty: false };
    } catch (e) {
      return { type: 'text', content: '', extracted: false, error: 'PDF解析失败: ' + e.message };
    }
  }
  // DOCX
  if (['docx'].includes(ext)) {
    if (!mammothAvailable) {
      return { type: 'text', content: '', extracted: false, error: 'mammoth 包未安装' };
    }
    try {
      const mammoth = require('mammoth');
      const result = await mammoth.extractRawText({ path: filePath });
      var dEmpty = !result.value || !result.value.trim();
      return { type: 'text', content: result.value || '', extracted: true, empty: dEmpty,
        warning: dEmpty ? 'DOCX文件未提取到文字内容' : undefined };
    } catch (e) {
      return { type: 'text', content: '', extracted: false, error: 'DOCX解析失败: ' + e.message };
    }
  }
  // DOC (old format, not supported)
  if (ext === 'doc') {
    return { type: 'text', content: '', extracted: false, error: '旧版.doc格式不支持，请转换为.docx后重新上传' };
  }
  // PPTX
  if (['pptx'].includes(ext)) {
    if (!unzipperAvailable) {
      return { type: 'text', content: '', extracted: false, error: 'unzipper 包未安装' };
    }
    try {
      const unzip = require('unzipper');
      const extracted = await unzip.Open.file(filePath);
      let text = '';
      for (const entry of extracted.files) {
        if (entry.path.match(/^ppt\/slides\/slideshow\d+\.xml$/)) {
          const xml = await entry.buffer().then(b => b.toString('utf-8'));
          const matches = xml.match(/<a:t[^>]*>([^<]+)<\/a:t>/g);
          if (matches) {
            matches.forEach(m => { text += m.replace(/<a:t[^>]*>|<\/a:t>/g, '') + '\n'; });
          }
        }
      }
      var pEmpty = !text.trim();
      return { type: 'text', content: text || '', extracted: true, empty: pEmpty,
        warning: pEmpty ? 'PPTX文件未提取到文字内容' : undefined };
    } catch (e) {
      return { type: 'text', content: '', extracted: false, error: 'PPTX解析失败: ' + e.message };
    }
  }
  // Unknown type
  return { type: 'unknown', extracted: false, error: '不支持的文件类型: .' + ext };
}

module.exports = function (app) {
  // List available providers and models
  // T15: 统一错误层（原裸 try/catch 回显 e.message，泄露内部细节）
  // P1-5：本端点回显「服务端配置了哪些 provider / 模型」，属于部署信息；
  // 匿名可读等于把上游选型暴露给任意扫描者（且无任何匿名调用场景：
  // 前端只在登录后的设置页使用）。与其它业务端点一致加 requireAuth。
  app.get('/api/v1/ai/providers', requireAuth, asyncHandler(async (req, res) => {
    const providers = getAllProviders();
    // Also add backward-compatible model listing
    const allModels = [];
    providers.forEach(function (p) {
      p.models.forEach(function (m) { allModels.push(m.id); });
    });
    res.json({ providers, models: allModels });
  }));

  // ChatECNU API Key 预检：只读取官方 /models，不生成题目、不消耗出题额度。
  // 前端在「开始出题」前调用，用于把空白/失效 Key 在入队之前挡住并给出修复指引。
  app.post('/api/v1/ai/ecnu/check-key', requireAuth, asyncHandler(async (req, res) => {
    const parsed = parseAiHeaders(req);
    if (parsed.providerName !== 'ecnu') {
      throw new ApiError(422, '当前仅支持校验 ChatECNU 的 API Key');
    }
    const target = resolveAiTarget(parsed.providerName, parsed.model);
    const endpoint = String(target.providerConfig.baseUrl || '').replace(/\/+$/, '') + '/models';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);

    let response;
    try {
      response = await fetch(endpoint, {
        method: 'GET',
        headers: {
          'Authorization': 'Bearer ' + parsed.apiKey,
          'Accept': 'application/json',
          // 与对话适配器一致：ECNU WAF 复用连接时偶发 CONNECT_TIMEOUT
          'Connection': 'close',
        },
        signal: controller.signal,
      });
    } catch (e) {
      if (e && e.name === 'AbortError') {
        throw new ApiError(504, '校验 ChatECNU API Key 超时，请稍后重试');
      }
      throw new ApiError(502, '无法连接 ChatECNU 校验 API Key，请检查网络后重试');
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    if (!response.ok) {
      const upstreamErr = new Error(response.status + ' ' + (response.statusText || '') + ': ' + String(text || '').slice(0, 200));
      upstreamErr.status = response.status;
      upstreamErr.upstream = true;
      throw new ApiError(
        upstreamClientStatus(upstreamErr),
        upstreamMessage(upstreamErr, 'ecnu')
      );
    }

    let modelIds = [];
    try {
      const data = JSON.parse(text);
      modelIds = (data && Array.isArray(data.data) ? data.data : [])
        .map((m) => (m && typeof m.id === 'string' ? m.id : ''))
        .filter(Boolean);
    } catch (_) {
      // /models 正常应返回 JSON；返回 HTML 多是被网关拦截，不应把密钥误判为有效或无效。
      throw new ApiError(502, 'ChatECNU 返回了无法识别的模型列表，请稍后重试');
    }

    res.json({
      ok: true,
      provider: 'ecnu',
      keyValid: true,
      model: target.model,
      modelAvailable: modelIds.length ? modelIds.includes(target.model) : null,
      models: modelIds.slice(0, 50),
      checkedAt: new Date().toISOString(),
    });
  }));

  // T15: 统一错误层 — 积分不足→400、multer 类型白名单→422、其余→通用 500（不泄内部细节）
  app.post('/api/v1/ai/upload', requireAuth, upload.array('files', 10), asyncHandler(async (req, res) => {
    // 积分配额：每日免费解析次数内不扣分；超出后按次预扣（失败不阻塞上传主流程）
    let quotaError = null;
    try {
      await pointsService.checkAndChargeAiQuota(pool, req.userId, 'upload').catch((e) => {
        if (e instanceof ApiError) throw e;
        console.warn('[points] ai upload quota check failed:', e.message);
      });
    } catch (e) {
      quotaError = e;
    }
    if (quotaError) {
      // P0.8：配额/校验抛错时清理 multer 已落盘文件，防磁盘残留（此前会遗留文件）
      if (req.files && req.files.length) {
        for (const f of req.files) {
          try { if (fs.existsSync(f.path)) fs.unlinkSync(f.path); } catch (_) { /* 忽略单个清理失败 */ }
        }
      }
      throw quotaError;
    }

    if (!req.files || req.files.length === 0) return res.status(422).json({ error: '未上传文件' });

    // P1-4：总体积上限。multer 的 fileSize 只约束「单文件」，10 × 20MB = 200MB
    // 仍可被单次请求吃满内存/磁盘。超限时清理本请求已落盘文件后 413。
    const totalBytes = req.files.reduce((n, f) => n + (f.size || 0), 0);
    if (totalBytes > AI_UPLOAD_MAX_TOTAL_BYTES) {
      for (const f of req.files) {
        try { if (fs.existsSync(f.path)) fs.unlinkSync(f.path); } catch (_) { /* 忽略单个清理失败 */ }
      }
      throw new ApiError(413, '单次上传总体积过大（上限 ' + Math.round(AI_UPLOAD_MAX_TOTAL_BYTES / 1024 / 1024) + 'MB）');
    }

    const results = [];
    for (const file of req.files) {
      try {
        const ext = path.extname(file.originalname).slice(1).toLowerCase();
        const extracted = await extractText(file.path, ext);
        results.push({ name: file.originalname, ...extracted });
      } finally {
        if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
      }
    }
    const text = results.filter(r => r.type === 'text').map(r => r.content).join('\n\n');
    // 配额计数（model='upload' 计入 ai_request_log，供每日免费额度核算）
    logAiRequest(req.userId, 'upload', 'ok').catch(() => {});
    res.json({ text, images: [], fileCount: results.length, items: results.map(r => ({ name: r.name, type: r.type })) });
  }));

  app.post('/api/v1/ai/generate', validate({ body: aiGenerateBodySchema }), requireAuth, async (req, res) => {
    let releaseGenLock = null
    try {
      const parsed = parseAiHeaders(req); const target = resolveAiTarget(parsed.providerName, parsed.model); const apiKey = parsed.apiKey;
      const model = target.model;
        req.aiModel = model;
      const providerName = target.providerConfig.id;
      req.aiProviderName = providerName;
      const reasoningOpts = resolveReasoningOptions(req.body.reasoning, target);
      const imageUrls = Array.isArray(req.body.imageUrls) ? req.body.imageUrls : [];
      assertImagesSupported(target, imageUrls);
      const { textContent, typeCounts, prompt, chapterHistory, chapterId, selfCheck } = req.body;
      const useStream = parsed.useStream;

      // T6：积分配额改为「成功计费」——生成成功出口（本文件各 'ok' 路径）统一调用
      // chargeGenerateSuccess()；失败/取消/解析失败不扣费。
      // 章节未完成规则校验（与任务队列一致）：仍有未做完的题目不允许继续出题（409）
      await assertChapterCanGenerate(req.userId, chapterId || null);

      const provider = target.provider;
      console.log('AI generate: provider=' + providerName + ', model=' + model +
        ', textContentLen=' + (textContent ? textContent.length : 0) +
        ', images=' + imageUrls.length +
        ', stream=' + useStream +
        ', typeCounts=', JSON.stringify(typeCounts) + ', chapterId=' + (chapterId || 'none'));

      // P0-6：审计行必须在「参数校验通过之后」才写。
      // 旧顺序先 logAiRequest('started') 再校验 apiKey，导致每个未配置 Key 的
      // 401/422 请求都留下一条 started 记录，且 catch 分支因 req.aiModel 已赋值
      // 再补一条 error —— 单次失败请求产生两条审计噪音，污染 ai_request_log
      // 的统计口径。这里统一移到校验之后（校验失败只剩 catch 的一条 error）。
      if (!apiKey || apiKey.length < 10) {
        // 422：AI Key 缺失是应用配置问题，不是 Qbao 登录过期。
        // 若继续返回 401，前端 apiFetch 会把用户踢回登录页，无法看到真正的修复指引。
        return res.status(422).json({ error: '缺少 AI API Key，请在设置中配置' });
      }

      // round6 同章节互斥：直连路径也在 ai_generation_locks 登记（任务路径
      // createAiTask 抢到同一把锁直至任务终态）。旧版/多端实例并发直连生成
      // 同一章节 → 第二次 409，一次出题只能产生一轮。请求结束(finally)释放。
      if (chapterId) {
        releaseGenLock = await acquireChapterGenerationLock(req.userId, chapterId, 'direct')
      }

      const context = await buildQuestionContext({
        userId: req.userId,
        chapterId,
        textContent,
        chapterHistory,
        prompt,
        imageUrls,
        typeCounts,
        providerName,
      });
      const safeTc = context.counts;
      const totalQ = context.totalQuestions;
      const systemPrompt = context.systemPrompt;
      const userText = context.userText;
      const messages = context.messages;
      const poolFilesStatus = context.poolFilesStatus;
      // 资料校验通过后才记为实际开始，避免无资料/过期资料的失败请求占用免费额度。
      // quotaAt 略早于 started 审计行落库，成功计费时据此排除当前请求，保证第 10 次免费。
      const quotaAt = new Date();
      await logAiRequest(req.userId, model, 'started');
      const maxTokens = calculateMaxTokens(
        typeof userText === 'string' ? userText.length : 0,
        context.totalQuestions,
        target.providerConfig,
        target.modelConfig
      );

      if (useStream) {
        const streamAborter = new AbortController();
        var accumulatedQuestions = [];
        var lastParsedLength = 0;
        var finalFullContent = '';
        var streamDone = false;
        var streamError = null;

        // Auto-select response_format based on provider capability
        var streamOpts = { temperature: 0.7, max_tokens: maxTokens, ...reasoningOpts };
        var streamFormat = responseFormatFor({ provider, providerName, model });
        if (streamFormat) streamOpts.response_format = streamFormat;
        // Gemini: no response_format — prompt-only JSON enforcement

        // Set up SSE response
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders();

        // 客户端断连检测：连接关闭且在正常结束前 → 中止上游流，避免继续消耗
        // （修复"短线/退出后服务端仍生成 10~18s"问题；正常 res.end() 后由 writableEnded 守卫忽略）
        var clientClosed = false;
        var onResClose = function () {
          if (res.writableEnded || streamDone) return;
          clientClosed = true;
          streamAborter.abort();
        };
        res.on('close', onResClose);

        try {
          // 流式提前终止条件：每种题型配额均已满足时即可停止；否则最多流式到安全上限，
          // 避免单/判断题的过量产出把名词解释、简答题截断（修复"5:5:3:2 实际 9:6:0:0"）。
          var safetyCap = Math.max(totalQ * 2, 40);
          var result = await provider.streamChatCompletions(apiKey, model, messages, streamOpts, function(evt) {
            finalFullContent = evt.full;
            if (evt.deltaCount % 2 === 0) {
              var cleaned = evt.full.trim();
              var newQs = tryExtractCompletedObjects(cleaned, lastParsedLength);
              if (newQs && newQs.length > 0) {
                lastParsedLength += newQs.length;
                accumulatedQuestions = accumulatedQuestions.concat(newQs);
                if (lastParsedLength >= safetyCap || typeQuotaSatisfied(accumulatedQuestions, safeTc)) {
                  console.log('[stream] early abort: parsed=' + lastParsedLength + ' totalQ=' + totalQ + ' safetyCap=' + safetyCap + ', types=' + JSON.stringify(countTypes(accumulatedQuestions)) + ', model=' + model);
                  streamAborter.abort();
                  streamDone = true;
                }
                try {
                  res.write('data: ' + JSON.stringify({ content: evt.content, newParsed: newQs, parsedCount: lastParsedLength }) + '\n\n');
                } catch (e) { /* connection closed */ }
                return;
              }
            }
            try {
              res.write('data: ' + JSON.stringify({ content: evt.content, full: evt.full }) + '\n\n');
            } catch (e) { /* connection closed */ }
          }, streamAborter.signal);

          finalFullContent = result.content || finalFullContent;
        } catch (e) {
          streamError = e;
          if (!res.headersSent) {
            return res.status(500).json({ error: e.message });
          }
          if (clientClosed) {
            // 客户端已断开：立即停止，不再解析/落库，审计记为 cancelled
            await logAiRequest(req.userId, model, 'cancelled');
            console.log('[stream] client disconnected, stream aborted: model=' + model);
            res.removeListener('close', onResClose);
            return;
          }
          console.error('Stream error:', e.message);
        }

        if (streamDone) {
          const typeDist = countTypes(accumulatedQuestions);
          console.log('[stream] early done: model=' + model + ', questions=' + accumulatedQuestions.length + ', types=' + JSON.stringify(typeDist));
          try {
            const finalized = await finalizeAiQuestions({
              selfCheck, provider, apiKey, model, modelConfig: target.modelConfig,
              sourceText: userText, rawQuestions: accumulatedQuestions, typeCounts: safeTc,
              reasoning: reasoningOpts, images: imageUrls,
            });
            await writeFinalStreamResult({ res, userId: req.userId, model, finalized, poolFilesStatus, quotaAt });
          } catch (e) {
            console.error('[stream] early finalize failed:', e.message);
            await logAiRequest(req.userId, model, 'error');
            try {
              res.write('data: ' + JSON.stringify({ done: true, error: 'AI 处理失败，请稍后重试', poolFilesStatus }) + '\n\n');
              res.end();
            } catch { /* connection already closed */ }
          }
          res.removeListener('close', onResClose);
          return;
        }

        // Parse final output
        var finalClean = finalFullContent.trim();
        finalClean = finalClean.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
        var jsonMatch = finalClean.match(/\[[\s\S]*\]/);
        if (jsonMatch) finalClean = jsonMatch[0];
        while (finalClean.trimEnd().endsWith(',')) finalClean = finalClean.trimEnd().slice(0, -1);

        // 正常解析 → 统一收口（含自检/补题/成功计费）
        try {
          const questions = normalizeQuestions(JSON.parse(repairJson(finalClean)));
          const finalizedFinal = await finalizeAiQuestions({
            selfCheck, provider, apiKey, model, modelConfig: target.modelConfig,
            sourceText: userText, rawQuestions: questions, typeCounts: safeTc,
            reasoning: reasoningOpts, images: imageUrls,
          });
          const typeDist3 = {};
          (finalizedFinal.questions || []).forEach(function (q) { typeDist3[q.type || '?'] = (typeDist3[q.type || '?'] || 0) + 1; });
          console.log('[stream] final parse: model=' + model + ', questions=' + finalizedFinal.questions.length + ', types=' + JSON.stringify(typeDist3));
          await writeFinalStreamResult({ res, userId: req.userId, model, finalized: finalizedFinal, poolFilesStatus, quotaAt });
          res.removeListener('close', onResClose);
          return;
        } catch (e) {
          // 解析或收口失败 → 继续走兜底
        }

        // 截断 JSON 补右括号后再试一次
        try {
          const repairedClean = finalClean.endsWith(']') ? finalClean : finalClean + ']';
          const repaired = normalizeQuestions(JSON.parse(repairJson(repairedClean)));
          if (repaired.length > 0) {
            const finalizedRepaired = await finalizeAiQuestions({
              selfCheck, provider, apiKey, model, modelConfig: target.modelConfig,
              sourceText: userText, rawQuestions: repaired, typeCounts: safeTc,
              reasoning: reasoningOpts, images: imageUrls,
            });
            await writeFinalStreamResult({ res, userId: req.userId, model, finalized: finalizedRepaired, poolFilesStatus, quotaAt });
            res.removeListener('close', onResClose);
            return;
          }
        } catch (e) {
          // 继续提取完整对象
        }

        // Fallback: extract individual complete objects from partially malformed JSON
        const extracted = tryExtractCompletedObjects(finalFullContent, 0);
        if (extracted && extracted.length > 0) {
          const finalizedFallback = await finalizeAiQuestions({
            selfCheck, provider, apiKey, model, modelConfig: target.modelConfig,
            sourceText: userText, rawQuestions: extracted, typeCounts: safeTc,
            reasoning: reasoningOpts, images: imageUrls,
          });
          console.log('[stream] fallback extract: model=' + model + ', questions=' + finalizedFallback.questions.length);
          await writeFinalStreamResult({ res, userId: req.userId, model, finalized: finalizedFallback, poolFilesStatus, quotaAt });
          res.removeListener('close', onResClose);
          return;
        }

        // JSON 解析失败/0 题 → 纠正性重试（≤2 次非流式），仍失败才报错
        const retried = await retryJsonQuestions({
          provider, apiKey, model, providerName, systemPrompt, userText,
          maxTokens, reasoning: reasoningOpts, imageUrls,
          signal: streamAborter.signal, lastRaw: finalFullContent,
        });
        if (retried && retried.length > 0) {
          const finalizedRetry = await finalizeAiQuestions({
            selfCheck, provider, apiKey, model, modelConfig: target.modelConfig,
            sourceText: userText, rawQuestions: retried, typeCounts: safeTc,
            reasoning: reasoningOpts, images: imageUrls,
          });
          console.log('[stream] json retry ok: model=' + model + ', questions=' + finalizedRetry.questions.length);
          await writeFinalStreamResult({ res, userId: req.userId, model, finalized: finalizedRetry, poolFilesStatus, quotaAt });
          res.removeListener('close', onResClose);
          return;
        }
        await logAiRequest(req.userId, model, 'parse_error');
        res.write('data: ' + JSON.stringify({ done: true, error: 'JSON解析失败', raw: finalFullContent, poolFilesStatus: poolFilesStatus }) + '\n\n');
        res.end();
        res.removeListener('close', onResClose);
      } else {
        // Non-streaming path — 与任务队列共用请求层
        const generation = await requestNonStreamQuestions({
          provider, apiKey, model, providerName, systemPrompt, userText,
          maxTokens, reasoning: reasoningOpts, imageUrls,
        });
        const finalized = await finalizeAiQuestions({
          selfCheck, provider, apiKey, model, modelConfig: target.modelConfig,
          sourceText: userText, rawQuestions: generation.questions, typeCounts: safeTc,
          reasoning: reasoningOpts, images: imageUrls,
        });
        if (finalized.questions.length === 0) {
          throw new ApiError(502, 'AI 未返回可用题目（已重试），请检查 API Key / 模型名称，或稍后重试');
        }
        await recordGenerationSuccess(req.userId, model, quotaAt);
        res.json({
          questions: finalized.questions,
          usage: generation.usage,
          poolFilesStatus,
          validation: finalized.validation || finalized.baseValidation,
          selfCheck: finalized.selfCheck,
          typeShortfall: finalized.typeShortfall,
        });
      }
    } catch (e) {
        if (req.aiModel) { await logAiRequest(req.userId, req.aiModel, 'error'); }
        if (e instanceof ApiError) {
          if (!res.headersSent) return res.status(e.status).json({ error: e.message });
          console.error('AI generate ApiError after headers sent:', e.status, e.message);
          return;
        }
        const rateLimited = aiRateLimitResponse(e);
        if (rateLimited && !res.headersSent) {
          return res.status(rateLimited.status).json(rateLimited.body);
        }
        // 上游 401/403 是 API Key/权限配置问题：落成 422 并给出可操作的修复提示。
        // 不把上游 401 透传给前端，避免 apiFetch 误判为 Qbao 登录失效。
        const us = upstreamStatus(e);
        if ((us === 401 || us === 403) && !res.headersSent) {
          return res.status(upstreamClientStatus(e)).json({
            error: upstreamMessage(e, req.aiProviderName || 'ecnu'),
            code: 'AI_KEY_OR_PERMISSION',
          });
        }
        console.error('AI generate error:', e.message, 'statusCode:', e ? e.status : undefined, 'code:', e ? e.code : undefined);
        if (!res.headersSent) return res.status(500).json({ error: '服务器内部错误' });
        console.error('AI generate error after headers sent:', e.message);
        return;
    } finally {
      // round6：无论成功/失败/客户端断连，直连生成结束即释放章节锁
      if (releaseGenLock) {
        await releaseGenLock()
      }
    }
  });

    // POST /api/v1/ai/test — 最小化连接测试，不生成题目、不污染业务日志语义。
    app.post('/api/v1/ai/test', validate({ body: aiTestBodySchema }), requireAuth, asyncHandler(async (req, res) => {
      const parsed = parseAiHeaders(req);
      const target = resolveAiTarget(parsed.providerName, parsed.model);
      const reasoningOpts = resolveReasoningOptions(req.body && req.body.reasoning, target);

      const startedAt = Date.now();
      const testMessages = [
        { role: 'system', content: 'You are a connectivity test assistant. Reply with exactly: OK' },
        { role: 'user', content: (req.body && req.body.message) || 'ping' },
      ];

      let completion;
        try {
          completion = await chatCompletionsWithRetry(
        target.provider,
        parsed.apiKey,
        target.model,
        testMessages,
        { temperature: 0, max_tokens: Math.min(16, Number(target.modelConfig.maxOutput) || 16), ...reasoningOpts }
      );
        } catch (e) {
          throw new ApiError(502, 'AI 连接测试失败：' + friendlyUpstreamError(e, target.providerConfig.id));
        }

      const content = completion && completion.choices && completion.choices[0]
        ? completion.choices[0].message && completion.choices[0].message.content
        : '';

      await pool.query(
        'INSERT INTO ai_request_log (user_id, model, status) VALUES ($1, $2, $3)',
        [req.userId, target.model, 'test_ok']
      );

      res.json({
        ok: true,
        provider: target.providerConfig.id,
        model: target.model,
        latencyMs: Date.now() - startedAt,
        content: typeof content === 'string' ? content.slice(0, 200) : '',
      });
    }));

};


// Helper: normalize questions from providers that don't support json_schema (e.g. DeepSeek)
// Handles various output formats: nested {multipleChoice: [...], trueFalse: [...]}
// options as object {A:..., B:...} → array [...], answer letter A/B → index 0/1
function normalizeQuestions(raw) {
  return aiQuestionParser.normalizeQuestions(raw);
}
// Helper: repair common DeepSeek JSON syntax errors before parse
function repairJson(text) {
  return aiQuestionParser.repairJson(text);
}
// Helper: extract completed JSON objects from streaming accumulated text
// JSON state machine — tracks both {} and [] nesting, handles json_object wrapper
function tryExtractCompletedObjects(text, knownCount) {
  return aiQuestionParser.tryExtractCompletedObjects(text, knownCount);
}

// Helper: count produced questions by type (for logging / early-abort decisions)
function countTypes(questions) {
  const dist = {};
  (questions || []).forEach((q) => {
    dist[q && q.type ? q.type : '?'] = (dist[q && q.type ? q.type : '?'] || 0) + 1;
  });
  return dist;
}

// Helper: 每种题型的配额是否都已满足（用于流式提前终止判断）
function typeQuotaSatisfied(questions, safeTc) {
  const need = {
    single: (safeTc && safeTc.single) || 0,
    judge: (safeTc && safeTc.judge) || 0,
    term: (safeTc && safeTc.term) || 0,
    short: (safeTc && safeTc.short) || 0,
  };
  const have = { single: 0, judge: 0, term: 0, short: 0 };
  (questions || []).forEach((q) => {
    if (q && q.type && have[q.type] !== undefined) have[q.type]++;
  });
  if (need.single > 0 && have.single < need.single) return false;
  if (need.judge > 0 && have.judge < need.judge) return false;
  if (need.term > 0 && have.term < need.term) return false;
  if (need.short > 0 && have.short < need.short) return false;
  return true;
}

// 流式出口唯一收口：0 题不记成功、不计费；只有真正返回题目的路径才记审计并扣费。
async function writeFinalStreamResult({ res, userId, model, finalized, poolFilesStatus, quotaAt }) {
  const questions = (finalized && finalized.questions) || [];
  if (questions.length === 0) {
    await logAiRequest(userId, model, 'parse_error');
    try {
      res.write('data: ' + JSON.stringify({ done: true, error: 'AI 未返回可用题目', poolFilesStatus }) + '\n\n');
      res.end();
    } catch { /* connection already closed */ }
    return false;
  }

  await recordGenerationSuccess(userId, model, quotaAt);
  try {
    res.write('data: ' + JSON.stringify({
      done: true,
      questions,
      validation: finalized.validation || finalized.baseValidation,
      selfCheck: finalized.selfCheck,
      topUp: finalized.topUp,
      typeShortfall: finalized.typeShortfall,
      usage: {},
      poolFilesStatus,
    }) + '\n\n');
    res.end();
  } catch { /* connection already closed */ }
  return true;
}
