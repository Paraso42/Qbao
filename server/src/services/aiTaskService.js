'use strict';

// 服务端 AI 任务队列 v1（v3.27）
// - 任务创建后先落库，再由进程内 worker 串行领取执行。
// - 用户 API Key 不落库，仅保存在当前进程内存；服务重启后未执行的旧任务会标记 failed。
// - v1 只处理非流式生成；流式生成仍使用 /api/v1/ai/generate SSE。
// v3.28 变更：
// - 创建任务前校验章节未完成规则（与 /ai/generate 一致，409）。
// - running 任务支持取消：DELETE 标记 canceled 并中止上游请求。
// - JSON 解析失败/0 题时附带纠正提示词重试（≤2 次）。
// - 进程启动时将遗留 queued/running 任务标记 failed。

const { pool } = require('../db');
const {
  resolveAiTarget,
  resolveReasoningOptions,
  calculateMaxTokens,
} = require('../lib/aiRequest');
const { ApiError } = require('../lib/errorHandler');
const { upstreamMessage } = require('../lib/aiErrors');
const { finalizeAiQuestions } = require('./aiQuestionFinalizer');
const { finalizeNewTopicBeta } = require('./aiNewTopicBeta');
const { buildQuestionContext } = require('./aiQuestionContext');
const { responseFormatFor } = require('../lib/aiResponseFormat');
const { requestNonStreamQuestions } = require('./aiQuestionRequest');
const { assertChapterCanGenerate } = require('./chapterSessionGuard');
const {
  acquireChapterGenerationLock,
  releaseChapterGenerationLock,
  sweepChapterGenerationLocks,
  CONFLICT_MESSAGE,
} = require('./chapterGenerationLock');
const pointsService = require('./pointsService');
const P = require('../config/points');
const { assertImagesSupported } = require('../lib/aiImages');
const { assertSafeAiBaseUrl } = require('../lib/aiEndpoint');
const { materializeTaskRound } = require('./aiRoundService');

const TASK_STATUS = {
  QUEUED: 'queued',
  RUNNING: 'running',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELED: 'canceled',
};

// taskId -> { apiKey, providerName, model }
const taskSecrets = new Map();
// taskId -> AbortController（running 任务取消用，进程内有效）
const runningAborters = new Map();
const WORKER_INTERVAL_MS = 3000;
let workerTimer = null;
let workerRunning = false;

// 兼容历史任务：旧版本曾把图片 base64 放进 request_json。对客户端只暴露
// 「有几张图」，不回传整段 base64，避免任务创建/列表响应被放大。
// 新任务已不把图片写库（见 createAiTask 的说明），这里仅作防御性收口。
function formatTaskRequest(request) {
  const out = request || {};
  const body = out.body;
  if (!body || !Array.isArray(body.imageUrls) || body.imageUrls.length === 0) return out;
  const imageCount = body.imageUrls.length;
  const publicBody = Object.assign({}, body, { imageCount });
  delete publicBody.imageUrls;
  return Object.assign({}, out, { body: publicBody });
}

function formatTask(row) {
  if (!row) return null;
  const raw = row.result_json && typeof row.result_json === 'object' ? row.result_json : null;
  const questionCount = raw && Array.isArray(raw.questions) ? raw.questions.length : 0;
  // 题目正文只保存在服务端任务记录中供审计。客户端通过题库同步拿题，
  // 不再从任务结果导入；这里绝不能返回 questions，避免旧客户端再次复制轮次。
  const result = raw ? {
    questionCount,
    roundId: row.result_round_id || null,
    selfCheck: raw.selfCheck || null,
    usage: raw.usage || null,
  } : null;
  return {
    id: row.id,
    userId: row.user_id,
    chapterId: row.chapter_id,
    status: row.status,
    request: formatTaskRequest(row.request_json),
    result,
    resultRoundId: row.result_round_id || null,
    clientRequestId: row.client_request_id || null,
    error: row.error || null,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

async function createAiTask(userId, { providerName, model, apiKey, body }) {
  if (!body.chapterId) throw new ApiError(422, 'AI 出题任务必须指定章节');
  // 请求重试复用原任务，不能再消耗一次生成机会。必须先于章节锁与守卫执行：
  // 原任务已经完成后重放时，章节守卫看到的应是同一条任务而不是新建。
  if (body.clientRequestId) {
    const prior = await pool.query(
      'SELECT * FROM ai_tasks WHERE user_id = $1 AND client_request_id = $2 LIMIT 1',
      [userId, body.clientRequestId]
    );
    if (prior.rows[0]) {
      if ((prior.rows[0].chapter_id || null) !== (body.chapterId || null)) {
        throw new ApiError(409, '该提交标识已用于其他章节，请重新开始出题');
      }
      return formatTask(prior.rows[0]);
    }
  }

  // 章节未完成规则校验（与 /ai/generate 一致）：未做完题目不允许继续出题
  await assertChapterCanGenerate(userId, body.chapterId || null);

  // 高级设置里的自定义地址在落库前做公网 HTTPS 校验，避免任务排队很久后才失败。
  if (body.aiOverride && body.aiOverride.baseUrl) {
    await assertSafeAiBaseUrl(body.aiOverride.baseUrl);
  }
  // Provider/模型解析前置：未知 Provider 应尽早 422，不给锁表留副作用
  const target = resolveAiTarget(providerName, model, body.aiOverride);
  // 思考参数也前置校验，避免任务落库后执行时才因不支持的档位失败。
  resolveReasoningOptions(body.reasoning, target);
  const imageUrls = Array.isArray(body.imageUrls) ? body.imageUrls : [];
  assertImagesSupported(target, imageUrls);

  // 资料可用性前置校验：过期/抽取为空的资料不得落库任务，否则 worker 会按
  // “无资料”静默生成通用题，并且失败的 ai_tasks 行还会占用每日免费额度。
  // 这里与 worker 共用 buildQuestionContext；文件抽取有缓存，重复构建不会重复解析。
  await buildQuestionContext({
    userId,
    chapterId: body.chapterId,
    textContent: body.textContent,
    inlineText: body.inlineText === true,
    chapterHistory: body.chapterHistory,
    prompt: body.prompt,
    imageUrls,
    typeCounts: body.typeCounts,
    questionSettings: body.questionSettings,
    responseFormat: responseFormatFor({
      provider: target.provider,
      providerName: target.provider.name,
      model: target.model,
      modelConfig: target.modelConfig,
    }),
  });

  // round6 同章节互斥：任务路径与直连路径共用 ai_generation_locks。
  // 抢到锁才允许落库任务；锁随任务终态释放（worker 完成/失败、取消、启动清理）。
  // 彻底封堵"任务在跑时另一实例/旧版客户端用直连再生成一轮"。
  const releaseLock = await acquireChapterGenerationLock(userId, body.chapterId || null, 'task');
  try {
    // 同一章节已有进行中（queued/running）任务 → 409（round5.1 兜底，
    // 锁表抢锁后此处仅防御历史遗留/直连老任务）
    const activeSameChapter = await pool.query(
      "SELECT id FROM ai_tasks WHERE user_id = $1 AND chapter_id = $2 AND status IN ('queued', 'running') LIMIT 1",
      [userId, body.chapterId || null]
    );
    if (activeSameChapter.rows.length > 0) {
      throw new ApiError(409, CONFLICT_MESSAGE);
    }

    // 队列公平：每用户同时 queued+running 任务数上限（防一人占满串行 worker）
    const queueCount = await pool.query(
      "SELECT COUNT(*)::int AS c FROM ai_tasks WHERE user_id = $1 AND status IN ('queued', 'running')",
      [userId]
    );
    if ((queueCount.rows[0] && queueCount.rows[0].c) >= P.AI_TASK_USER_LIMIT) {
      throw new ApiError(429, 'AI 出题排队任务已达上限（' + P.AI_TASK_USER_LIMIT + '），请等待完成或取消旧任务');
    }

    // T6：任务创建不再预扣积分——改为 worker 成功完成时才计费（checkAndChargeAiQuota），
    // 失败/取消/重启中断不扣费；每日免费次数仍按 ai_tasks 创建记录计数（防滥用）。
    // 图片 data URL 只驻留进程内，不写 ai_tasks.request_json：
    // ① 任务记录/任务列表不该长期保存数 MB 的 base64；② 与 API Key 一样，
    // 进程重启会让任务失败，图片也就不需要再持久化。request 里只留 imageCount。
    const storedBody = Object.assign({}, body);
    const imageCount = imageUrls.length;
    if (imageCount > 0) delete storedBody.imageUrls;
    const request = {
      provider: target.providerConfig.id,
      model: target.model,
      body: imageCount > 0 ? Object.assign({}, storedBody, { imageCount }) : storedBody,
    };

    const result = await pool.query(
      'INSERT INTO ai_tasks (user_id, chapter_id, status, request_json, client_request_id) VALUES ($1, $2, $3, $4::jsonb, $5) RETURNING *',
      [userId, body.chapterId || null, TASK_STATUS.QUEUED, JSON.stringify(request), body.clientRequestId || null]
    );

    const task = result.rows[0];
    taskSecrets.set(task.id, {
      apiKey,
      providerName: target.providerConfig.id,
      model: target.model,
      images: imageUrls,
    });
    return formatTask(task);
  } catch (e) {
    // 抢锁成功但后续失败（409/429/DB 错误）→ 立即释放，避免锁泄漏
    if (releaseLock) await releaseLock();
    // 极端并发：两个相同 clientRequestId 同时落库，唯一索引只允许一个。
    // 落败方返回已创建的原任务，而不是把 23505 暴露成 500。
    if (e && e.code === '23505' && body.clientRequestId) {
      const prior = await pool.query(
        'SELECT * FROM ai_tasks WHERE user_id = $1 AND client_request_id = $2 LIMIT 1',
        [userId, body.clientRequestId]
      );
      if (prior.rows[0]) return formatTask(prior.rows[0]);
    }
    throw e;
  }
}

async function listAiTasks(userId, limit = 20) {
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));
  const result = await pool.query(
    `SELECT * FROM ai_tasks
     WHERE user_id = $1
     ORDER BY created_at DESC
     LIMIT $2`,
    [userId, safeLimit]
  );
  return result.rows.map(formatTask);
}

async function getAiTask(userId, taskId) {
  const result = await pool.query(
    'SELECT * FROM ai_tasks WHERE id = $1 AND user_id = $2',
    [taskId, userId]
  );
  return formatTask(result.rows[0]);
}

async function cancelAiTask(userId, taskId) {
  // 排队中 → 直接取消
  const queued = await pool.query(
    `UPDATE ai_tasks
     SET status = $3, error = $4, finished_at = NOW()
     WHERE id = $1 AND user_id = $2 AND status = 'queued'
     RETURNING *`,
    [taskId, userId, TASK_STATUS.CANCELED, '用户取消']
  );
  if (queued.rows[0]) {
    taskSecrets.delete(taskId);
    await releaseChapterGenerationLock(userId, queued.rows[0].chapter_id || null);
    return formatTask(queued.rows[0]);
  }

  // 运行中 → 标记取消 + 中止上游请求（进程内 abort，worker 发现后丢弃结果）
  const running = await pool.query(
    `UPDATE ai_tasks
     SET status = $3, error = $4, finished_at = NOW()
     WHERE id = $1 AND user_id = $2 AND status = 'running'
     RETURNING *`,
    [taskId, userId, TASK_STATUS.CANCELED, '用户取消']
  );
  if (running.rows[0]) {
    const aborter = runningAborters.get(taskId);
    if (aborter) {
      aborter.abort();
      runningAborters.delete(taskId);
    }
    taskSecrets.delete(taskId);
    console.log('[ai-task] cancel running task id=' + taskId + ' userId=' + userId);
    await releaseChapterGenerationLock(userId, running.rows[0].chapter_id || null);
    return formatTask(running.rows[0]);
  }

  // 已结束（completed/failed/canceled）→ 409；不存在 → 404
  const ended = await pool.query(
    'SELECT id FROM ai_tasks WHERE id = $1 AND user_id = $2',
    [taskId, userId]
  );
  if (ended.rows.length === 0) throw new ApiError(404, '任务不存在');
  throw new ApiError(409, '任务已结束，无法取消');
}

async function runTaskGeneration(task, secret, signal) {
  const request = task.request_json || {};
  const body = request.body || {};
  if (body.aiOverride && body.aiOverride.baseUrl) {
    await assertSafeAiBaseUrl(body.aiOverride.baseUrl);
  }
  const target = resolveAiTarget(request.provider, request.model, body.aiOverride);
  const reasoningOpts = resolveReasoningOptions(body.reasoning, target);
  const imageUrls = Array.isArray(secret.images)
    ? secret.images
    : (Array.isArray(body.imageUrls) ? body.imageUrls : []);
  assertImagesSupported(target, imageUrls);

  // 与 /ai/generate 共用同一套资料合并、默认提示词、历史提示与图片消息组装。
  const context = await buildQuestionContext({
    userId: task.user_id,
    chapterId: body.chapterId,
    textContent: body.textContent,
    inlineText: body.inlineText === true,
    chapterHistory: body.chapterHistory,
    prompt: body.prompt,
    imageUrls,
    typeCounts: body.typeCounts,
    questionSettings: body.questionSettings,
    responseFormat: responseFormatFor({
      provider: target.provider,
      providerName: target.provider.name,
      model: target.model,
      modelConfig: target.modelConfig,
    }),
  });
  console.log('[ai-task] task id=' + task.id + ' chapterId=' + (body.chapterId || 'none') +
    ' textContentLen=' + context.userText.length + ' poolFiles=' + context.poolFilesStatus.length +
    ' images=' + imageUrls.length);

  const maxTokens = calculateMaxTokens(
    context.userText.length,
    context.totalQuestions,
    target.providerConfig,
    target.modelConfig
  );
  const generation = await requestNonStreamQuestions({
    provider: target.provider,
    apiKey: secret.apiKey,
    model: target.model,
    modelConfig: target.modelConfig,
    providerName: target.providerConfig.id,
    systemPrompt: context.systemPrompt,
    userText: context.userText,
    maxTokens,
    reasoning: reasoningOpts,
    imageUrls,
    signal,
  });

  // 新考点内测是默认关闭的显式请求字段。只有用户开启开关后客户端才发送它，
  // 且本轮确需 new 题并有可校验的正文时才走新流程。关闭/旧客户端完全沿用下方
  // 原收口；图片-only 没有可回查正文，也回退原流程。
  const betaMeta = body.newTopicBeta && Number(body.newTopicBeta.newTarget) > 0 ? body.newTopicBeta : null;
  const useNewTopicBeta = !!(betaMeta && context.materialText);
  let finalized;
  let usage = generation.usage || null;
  let betaInfo = null;
  if (useNewTopicBeta) {
    const oldTags = [];
    for (const key of ['errorTags', 'reviewTags']) {
      if (Array.isArray(betaMeta[key])) oldTags.push(...betaMeta[key]);
    }
    finalized = await finalizeNewTopicBeta({
      rawQuestions: generation.questions,
      typeCounts: context.counts,
      questionSettings: context.questionSettings,
      newTarget: betaMeta.newTarget,
      oldTags,
      newTopicTags: Array.isArray(betaMeta.newTopicTags) ? betaMeta.newTopicTags : [],
      sourceText: context.materialText,
      baseUsage: generation.usage || null,
      provider: target.provider,
      apiKey: secret.apiKey,
      model: target.model,
      modelConfig: target.modelConfig,
      providerName: target.providerConfig.id,
      reasoning: reasoningOpts,
      signal,
    });
    usage = finalized.usage;
    betaInfo = finalized.newTopicBeta;
  } else {
    finalized = await finalizeAiQuestions({
      selfCheck: body.selfCheck === true,
      provider: target.provider,
      apiKey: secret.apiKey,
      model: target.model,
      modelConfig: target.modelConfig,
      sourceText: context.userText,
      rawQuestions: generation.questions,
      typeCounts: context.counts,
      questionSettings: context.questionSettings,
      reasoning: reasoningOpts,
      images: imageUrls,
    });
  }

  // 0 题不得记为"完成"：模型始终没吐出可用 JSON（纠正性重试也已用尽）时，
  // finalizeAiQuestions 会返回空数组 + 题型缺口，旧行为把这种任务标成 completed，
  // 客户端随后提示"服务端任务完成，已导入 0 题"——用户看到的是成功却拿不到任何题目。
  // 直连路径客户端（aiTasks.js）对空结果本来就按失败处理，这里与之一致。
  if (finalized.questions.length === 0) {
    throw new Error('AI 未返回可用题目（已重试），请检查 API Key / 模型名称，或稍后重试');
  }

  return {
    questions: finalized.questions,
    validation: finalized.validation || finalized.baseValidation,
    selfCheck: finalized.selfCheck,
    usage,
    poolFilesStatus: context.poolFilesStatus,
    ...(betaInfo ? { newTopicBeta: betaInfo } : {}),
  };
}

async function finishTask(taskId, result) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // 与删除/取消竞争：以持锁读到的最新状态为准，取消后绝不落轮。
    const taskRes = await client.query('SELECT * FROM ai_tasks WHERE id = $1 FOR UPDATE', [taskId]);
    const task = taskRes.rows[0];
    if (!task) {
      await client.query('ROLLBACK');
      return null;
    }
    if (task.status === TASK_STATUS.CANCELED) {
      await client.query('ROLLBACK');
      return null;
    }
    if (task.status === TASK_STATUS.COMPLETED && task.result_round_id) {
      await client.query('COMMIT');
      taskSecrets.delete(taskId);
      return { roundId: task.result_round_id };
    }
    if (task.status !== TASK_STATUS.RUNNING) {
      await client.query('ROLLBACK');
      return null;
    }

    const materialized = await materializeTaskRound(client, task, result);
    await client.query(
      `UPDATE ai_tasks
       SET status = $2, result_json = $3::jsonb, result_round_id = $4, finished_at = NOW()
       WHERE id = $1`,
      [taskId, TASK_STATUS.COMPLETED, JSON.stringify(result || {}), materialized.roundId]
    );
    await client.query('COMMIT');
    taskSecrets.delete(taskId);
    return materialized;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw e;
  } finally {
    client.release();
  }
}

async function failTask(taskId, error) {
  await pool.query(
    `UPDATE ai_tasks
     SET status = $2, error = $3, finished_at = NOW()
     WHERE id = $1`,
    [taskId, TASK_STATUS.FAILED, String(error || '任务失败').slice(0, 2000)]
  );
  taskSecrets.delete(taskId);
}

async function processNextAiTask() {
  if (workerRunning) return false;
  workerRunning = true;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const selected = await client.query(
      `SELECT id FROM ai_tasks
       WHERE status = 'queued'
       ORDER BY id ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED`
    );
    if (selected.rows.length === 0) {
      await client.query('COMMIT');
      return false;
    }

    const claim = await client.query(
      `UPDATE ai_tasks
       SET status = $2, started_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [selected.rows[0].id, TASK_STATUS.RUNNING]
    );
    await client.query('COMMIT');

    const task = claim.rows[0];
    if (!task) return false;

    // 注册运行中任务的 AbortController（先于任何后续 await，保证取消请求能立即中止上游）
    const controller = new AbortController();
    runningAborters.set(task.id, controller);

    const secret = taskSecrets.get(task.id);
    if (!secret) {
      runningAborters.delete(task.id);
      await failTask(task.id, '服务重启后 API Key 不再可用，请重新创建任务');
      await releaseChapterGenerationLock(task.user_id, task.chapter_id || null);
      return true;
    }

    try {
      const result = await runTaskGeneration(task, secret, controller.signal);
      // 竞态防护：生成期间可能已被取消（canceled），此时丢弃结果，不覆盖取消状态
      const statusCheck = await pool.query('SELECT status FROM ai_tasks WHERE id = $1', [task.id]);
      if (statusCheck.rows[0] && statusCheck.rows[0].status === TASK_STATUS.CANCELED) {
        console.log('[ai-task] task id=' + task.id + ' canceled during generation, result discarded');
        taskSecrets.delete(task.id);
        return true;
      }
      // 先在一个事务里生成轮次并标记任务完成；落轮失败（例如章节守卫）不得计费。
      const finished = await finishTask(task.id, result);
      // T6：成功计费（与 /ai/generate 一致：成功才扣，失败/取消不扣；DB 瞬时错误仅日志）
      if (finished) {
        try {
          await pointsService.checkAndChargeAiQuota(pool, task.user_id, 'generate', { before: task.created_at });
        } catch (e) {
          console.warn('[points] ai task charge on success failed:', e.message);
        }
      }
    } catch (e) {
      console.error('[ai-task] generation failed:', e.message);
      const statusCheck = await pool.query('SELECT status FROM ai_tasks WHERE id = $1', [task.id]);
      const st = statusCheck.rows[0] && statusCheck.rows[0].status;
      if (st === TASK_STATUS.CANCELED) {
        // 取消引发的中止（AbortError → '已取消'）不算失败，保持 canceled 状态
        console.log('[ai-task] task id=' + task.id + ' canceled, abort ignored');
        taskSecrets.delete(task.id);
        return true;
      }
      // 队列任务在后台失败时，用户只会看到 task.error。上游 401/403 等
      // 必须转成能指导操作的文案，而不是把裸 HTTP 错误塞回界面。
      await failTask(task.id, upstreamMessage(e, secret.providerName));
    } finally {
      runningAborters.delete(task.id);
      // round6：任务进入终态（完成/失败/取消）→ 释放同章节生成锁
      await releaseChapterGenerationLock(task.user_id, task.chapter_id || null);
    }
    return true;
  } catch (e) {
    console.error('[ai-task] worker error:', e.message);
    try { await client.query('ROLLBACK'); } catch (_) {}
    return false;
  } finally {
    client.release();
    workerRunning = false;
  }
}

// 进程启动清理：把上次进程遗留的 queued/running 任务标记为 failed
// （内存中的 API Key 已丢失，且 running 任务无法继续执行）。
async function markStaleTasksFailed() {
  try {
    const result = await pool.query(
      `UPDATE ai_tasks
       SET status = 'failed', error = '服务重启，任务中断，请重新创建', finished_at = NOW()
       WHERE status IN ('queued', 'running')`
    );
    if (result.rowCount > 0) {
      console.log('[ai-task] startup cleanup: ' + result.rowCount + ' stale task(s) marked failed');
    }
    // round6：进程重启后所有生成锁作废（直连在途必然中断；任务锁随上一步任务终态化）
    await sweepChapterGenerationLocks();
    console.log('[gen-lock] startup sweep done');
  } catch (e) {
    console.error('[ai-task] startup cleanup failed:', e.message);
  }
}

// P1-7：优雅停机时需要知道「此刻有没有任务正在跑」。
// 有则在停止轮询后等待其自然结束（等待窗口由 server.js 控制），
// 避免重启把一条正在生成的 ai_task 留在 running 态直到下次启动才被判失败。
let inFlight = Promise.resolve();
let inFlightCount = 0;

function pendingTaskCount() { return inFlightCount; }

function startAiTaskWorker() {
  if (workerTimer) return;
  workerTimer = setInterval(() => {
    inFlightCount++;
    inFlight = processNextAiTask()
      .catch((e) => {
        console.error('[ai-task] worker loop error:', e.message);
      })
      .finally(() => { inFlightCount--; });
  }, WORKER_INTERVAL_MS);
  // 不阻止进程退出；HTTP server 本身会维持事件循环。
  if (typeof workerTimer.unref === 'function') workerTimer.unref();
}

function stopAiTaskWorker() {
  if (workerTimer) clearInterval(workerTimer);
  workerTimer = null;
}

// P1-7：等待在途任务收尾（最多 timeoutMs），返回是否已全部结束
async function drainAiTaskWorker(timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 0);
  while (inFlightCount > 0 && Date.now() < deadline) {
    const remaining = deadline - Date.now();
    await Promise.race([
      inFlight.catch(() => {}),
      new Promise((r) => setTimeout(r, Math.min(200, Math.max(1, remaining)))),
    ]);
  }
  return inFlightCount === 0;
}

module.exports = {
  TASK_STATUS,
  createAiTask,
  listAiTasks,
  getAiTask,
  cancelAiTask,
  markStaleTasksFailed,
  processNextAiTask,
  startAiTaskWorker,
  stopAiTaskWorker,
  drainAiTaskWorker,
  pendingTaskCount,
};
