'use strict';

// /api/v1/ai/tasks 全链路（路由 → 服务端任务队列 → Provider 适配器 → 出题后处理 → 落库）
// 用可控假池 + 假 fetch 打通「创建任务 → worker 领取 → 调上游 → 校验/整理 → 完成」，
// 断言发往 ECNU 的请求体形态、题目类型/答案形态与任务终态，覆盖 queue worker 这条
// 与 /ai/generate 直连路径**不同**的代码路径（v3.27 起客户端默认走任务队列）。

const request = require('supertest');
const { createApp } = require('../app');
const { pool } = require('../src/db');
const { processNextAiTask } = require('../src/services/aiTaskService');
const { getAiTask } = require('../src/services/aiTaskService');

const app = createApp();
const { issueTestToken: signToken, respondTestSessionQuery } = require('./helpers');

const UPSTREAM = 'https://chat.ecnu.edu.cn/open/api/v1/chat/completions';

// —— 有状态假池：只实现 worker 全链路真正会碰到的 SQL ——
function installStatefulPool() {
  const db = { tasks: [], nextId: 1 };
  const query = async (sql, params = []) => {
    const sessionResponse = respondTestSessionQuery(sql, params);
    if (sessionResponse) return sessionResponse;
    const s = String(sql);
    if (/SELECT is_banned FROM users/.test(s)) return { rows: [] };
    if (/INSERT INTO ai_generation_locks/.test(s)) return { rows: [{ id: 1 }], rowCount: 1 };
    if (/DELETE FROM ai_generation_locks/.test(s)) return { rows: [], rowCount: 1 };
    if (/INSERT INTO ai_tasks/.test(s)) {
      const row = {
        id: db.nextId++,
        user_id: params[0],
        chapter_id: params[1] || null,
        status: params[2],
        request_json: JSON.parse(params[3]),
        client_request_id: params[4] || null,
        result_json: null,
        result_round_id: null,
        error: null,
        created_at: new Date().toISOString(),
        started_at: null,
        finished_at: null,
      };
      db.tasks.push(row);
      return { rows: [Object.assign({}, row)], rowCount: 1 };
    }
    if (/SELECT COUNT\(\*\)::int AS c FROM ai_tasks/.test(s)) return { rows: [{ c: 0 }] };
    if (/SELECT id FROM ai_tasks/.test(s)) {
      const t = db.tasks.find((x) => x.status === 'queued');
      return { rows: t ? [{ id: t.id }] : [] };
    }
    if (/UPDATE ai_tasks\s+SET status = \$2, started_at = NOW\(\)/.test(s)) {
      const t = db.tasks.find((x) => x.id === params[0]);
      if (t) { t.status = params[1]; t.started_at = new Date().toISOString(); }
      return { rows: [Object.assign({}, t)], rowCount: 1 };
    }
    if (/UPDATE ai_tasks\s+SET status = \$2, result_json/.test(s)) {
      const t = db.tasks.find((x) => x.id === params[0]);
      if (t) {
        t.status = params[1];
        t.result_json = JSON.parse(params[2]);
        t.result_round_id = params[3] || null;
        t.finished_at = new Date().toISOString();
      }
      return { rows: [Object.assign({}, t)], rowCount: 1 };
    }
    if (/SELECT \* FROM ai_tasks WHERE id = \$1\s+FOR UPDATE/.test(s)) {
      const t = db.tasks.find((x) => x.id === params[0]);
      return { rows: t ? [Object.assign({}, t)] : [] };
    }
    // 出题完成后的服务端落轮（用户题库）所需最小行为；轮次/题目正文由新集成测试
    // 在真实 PostgreSQL 语义上覆盖，这里仅让任务状态机走完。
    if (/SELECT rev FROM user_bank_meta/.test(s)) return { rows: [{ rev: 1 }] };
    if (/INSERT INTO user_bank_meta/.test(s)) return { rows: [], rowCount: 1 };
    if (/SELECT rid FROM user_bank_rounds WHERE user_id = \$1 AND origin_ai_task_id/.test(s)) return { rows: [] };
    if (/SELECT rid, question_ids, user_answers, meta/.test(s)) return { rows: [] };
    if (/SELECT COALESCE\(MAX\(sort_order\)/.test(s)) return { rows: [{ m: '0' }] };
    if (/INSERT INTO user_bank_questions/.test(s)) return { rows: [], rowCount: 1 };
    if (/INSERT INTO user_bank_rounds/.test(s)) return { rows: [], rowCount: 1 };
    if (/INSERT INTO answer_sessions/.test(s)) return { rows: [], rowCount: 1 };
    if (/UPDATE user_bank_meta SET rev/.test(s)) return { rows: [], rowCount: 1 };
    if (/UPDATE ai_tasks\s+SET status = \$2, error/.test(s)) {
      const t = db.tasks.find((x) => x.id === params[0]);
      if (t) { t.status = params[1]; t.error = params[2]; t.finished_at = new Date().toISOString(); }
      return { rows: [Object.assign({}, t)], rowCount: 1 };
    }
    if (/SELECT \* FROM ai_tasks WHERE id = \$1 AND user_id = \$2/.test(s)) {
      const t = db.tasks.find((x) => x.id === params[1] && x.user_id === params[0]);
      return { rows: t ? [Object.assign({}, t)] : [] };
    }
    if (/SELECT status FROM ai_tasks WHERE id = \$1/.test(s)) {
      const t = db.tasks.find((x) => x.id === params[0]);
      return { rows: t ? [{ status: t.status }] : [] };
    }
    if (/FROM ai_request_log/.test(s)) return { rows: [{ c: 0 }] };
    return { rows: [], rowCount: 0 };
  };
  pool.query = query;
  pool.connect = async () => ({
    query: async (sql, params = []) => {
      const s = String(sql).trim();
      if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(s)) return { rows: [] };
      if (/pg_advisory_xact_lock/.test(sql)) return { rows: [] };
      return query(sql, params);
    },
    release: () => {},
  });
  return db;
}

// 假上游：ECNU OpenAI 兼容响应
function installUpstream({ questions, status = 200, statusText = 'OK', raw = null, scripts = null }) {
  const calls = [];
  const orig = global.fetch;
  global.fetch = async (url, opts) => {
    const call = { url: String(url), opts, body: JSON.parse((opts && opts.body) || '{}') };
    calls.push(call);
    const scripted = scripts ? scripts[Math.min(calls.length - 1, scripts.length - 1)] : null;
    if (scripted && scripted.raw !== undefined) {
      return { ok: true, status: 200, statusText: 'OK', text: async () => scripted.raw };
    }
    const payload = raw !== null
      ? raw
      : JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        model: 'ecnu-plus',
        choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(questions) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 120, completion_tokens: 340, total_tokens: 460 },
      });
    return { ok: status >= 200 && status < 300, status, statusText, text: async () => payload };
  };
  return { calls, restore: () => { global.fetch = orig; } };
}

async function drainWorker(max = 6) {
  for (let i = 0; i < max; i++) {
    const ran = await processNextAiTask();
    if (!ran) return;
  }
}

function sampleQuestions() {
  return [
    { id: 'q1', type: 'single', question: '以下哪项属于操作系统？', options: ['Windows', 'Word', 'Excel', 'Chrome'], answer: 0, tag: '操作系统', strategy: 'new', explanation: 'Windows 是操作系统。' },
    { id: 'q2', type: 'single', question: 'CPU 的中文全称是？', options: ['中央处理器', '内存', '硬盘', '显卡'], answer: 0, tag: '硬件', strategy: 'new', explanation: 'CPU = 中央处理器。' },
    { id: 'q3', type: 'judge', question: 'RAM 断电后数据会丢失。', options: ['正确', '错误'], answer: 0, tag: '存储器', strategy: 'new', explanation: 'RAM 是易失性存储。' },
    { id: 'q4', type: 'term', question: '请解释「进程」。', answer: '进程是程序在数据集合上的一次运行活动，是系统资源分配的基本单位。', tag: '进程', strategy: 'new', explanation: '' },
    { id: 'q5', type: 'short', question: '简述进程与线程的区别。', answer: '进程是资源分配的基本单位，线程是 CPU 调度的基本单位；同一进程内的线程共享地址空间。', tag: '进程', strategy: 'new', explanation: '' },
  ];
}

function chatReply(content, usage = { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 }) {
  return JSON.stringify({
    id: 'chatcmpl-beta', object: 'chat.completion', model: 'ecnu-plus',
    choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(content) }, finish_reason: 'stop' }],
    usage,
  });
}

describe('AI 出题全链路（任务队列）', () => {
  let token;
  let upstream;
  let db;

  beforeEach(() => {
    process.env.JWT_SECRET = 'test-secret-0123456789';
    token = signToken(1, 'user');
    db = installStatefulPool();
  });

  afterEach(() => { if (upstream) upstream.restore(); });

  it('创建任务 → worker 领取 → 上游出题 → 整理落库 → completed，且发往 ECNU 的请求形态正确', async () => {
    upstream = installUpstream({ questions: sampleQuestions() });

    const created = await request(app)
      .post('/api/v1/ai/tasks')
      .set('Authorization', 'Bearer ' + token)
      .set('x-ai-api-key', 'sk-test-key-0123456789')
      .set('x-ai-provider', 'ecnu')
      .set('x-ai-model', 'ecnu-plus')
      .send({
        inlineText: true,
        textContent: '操作系统是管理计算机硬件与软件资源的程序。CPU 是中央处理器，RAM 是随机存取存储器。',
        chapterId: 'ch-test',
        typeCounts: { single: 2, judge: 1, term: 1, short: 1 },
        selfCheck: false,
      });

    expect(created.status).toBe(202);
    expect(created.body.task.status).toBe('queued');
    expect(JSON.stringify(created.body.task)).not.toContain('sk-test-key-0123456789');

    await drainWorker();

    // 发往上游的请求形态（这是"正常 AI 出题过程"真正打到 ECNU 的那一跳）
    expect(upstream.calls.length).toBe(1);
    const call = upstream.calls[0];
    expect(call.url).toBe(UPSTREAM);
    expect(call.opts.method).toBe('POST');
    expect(call.opts.headers.Authorization).toBe('Bearer sk-test-key-0123456789');
    expect(call.opts.headers['Content-Type']).toBe('application/json');
    expect(call.body.model).toBe('ecnu-plus');
    expect(call.body.stream).toBe(false);
    expect(call.body.messages.length).toBe(2);
    expect(call.body.messages[0].role).toBe('system');
    expect(call.body.messages[1].role).toBe('user');
    expect(call.body.messages[1].content).toContain('操作系统是管理计算机硬件与软件资源的程序');
    expect(call.body.max_tokens).toBeGreaterThanOrEqual(1024);
    expect(call.body).not.toHaveProperty('thinking');
    expect(call.body).not.toHaveProperty('reasoning_effort');
    expect(call.opts.signal).toBeTruthy();

    // 任务终态与题目整理结果
    const task = await getAiTask(1, 1);
    expect(task.status).toBe('completed');
    expect(task.error).toBe(null);
    const result = task.result;
    // 任务 API 不再返回可导入的题目正文，防止旧客户端绕过服务端落轮。
    expect(result.questions).toBeUndefined();
    expect(result.questionCount).toBe(5);
    expect(task.resultRoundId).toBe('r_ai_1');
    const generated = db.tasks[0].result_json.questions;
    expect(Array.isArray(generated)).toBe(true);
    expect(generated.length).toBe(5);
    const byType = {};
    generated.forEach((q) => { byType[q.type] = (byType[q.type] || 0) + 1; });
    expect(byType).toEqual({ single: 2, judge: 1, term: 1, short: 1 });
    // 客观题答案必须是合法下标；判断题选项固定
    generated.filter((q) => q.type === 'single').forEach((q) => {
      expect(q.options.length).toBeGreaterThanOrEqual(2);
      expect(Number.isInteger(q.answer)).toBe(true);
      expect(q.answer).toBeGreaterThanOrEqual(0);
      expect(q.answer).toBeLessThan(q.options.length);
    });
    const judge = generated.find((q) => q.type === 'judge');
    expect(judge.options).toEqual(['正确', '错误']);
    expect([0, 1]).toContain(judge.answer);
    // 用量透传（前端显示 token 消耗）
    expect(result.usage).toEqual({ prompt_tokens: 120, completion_tokens: 340, total_tokens: 460 });
    expect(db.tasks[0].status).toBe('completed');
  });

  it('任务携带 reasoning → 上游请求带上 thinking / reasoning_effort，并落库请求参数', async () => {
    upstream = installUpstream({ questions: sampleQuestions() });

    const created = await request(app)
      .post('/api/v1/ai/tasks')
      .set('Authorization', 'Bearer ' + token)
      .set('x-ai-api-key', 'sk-test-key-0123456789')
      .set('x-ai-provider', 'ecnu')
      .set('x-ai-model', 'ecnu-max')
      .send({
        inlineText: true,
        textContent: '操作系统是管理计算机硬件与软件资源的程序。',
        chapterId: 'ch-test',
        typeCounts: { single: 2, judge: 1, term: 1, short: 1 },
        selfCheck: false,
        reasoning: { enabled: true, effort: 'max' },
      });

    expect(created.status).toBe(202);
    expect(created.body.task.request.body.reasoning).toEqual({ enabled: true, effort: 'max' });

    await drainWorker();

    expect(upstream.calls.length).toBe(1);
    const call = upstream.calls[0];
    expect(call.body.model).toBe('ecnu-max');
    expect(call.body.thinking).toEqual({ type: 'enabled' });
    expect(call.body.reasoning_effort).toBe('max');
  });

  it('任务携带 aiOverride → 使用自定义地址/模型能力，关闭 DeepSeek 思考时发送显式禁用参数', async () => {
    upstream = installUpstream({ questions: sampleQuestions() });

    const created = await request(app)
      .post('/api/v1/ai/tasks')
      .set('Authorization', 'Bearer ' + token)
      .set('x-ai-api-key', 'sk-test-key-0123456789')
      .set('x-ai-provider', 'deepseek')
      .set('x-ai-model', 'my-model')
      .send({
        inlineText: true,
        textContent: '操作系统是管理计算机硬件与软件资源的程序。',
        chapterId: 'ch-test',
        typeCounts: { single: 1, judge: 0, term: 0, short: 0 },
        selfCheck: false,
        reasoning: { enabled: false },
        aiOverride: {
          baseUrl: 'https://8.8.8.8/v1',
          protocol: 'openai-compatible',
          modelConfig: {
            id: 'my-model',
            name: '自定义模型',
            streaming: true,
            jsonSchema: true,
            jsonObject: true,
            vision: true,
            thinking: true,
            reasoningEfforts: ['low', 'high'],
            defaultReasoningEffort: 'high',
            context: 200000,
            maxOutput: 8192,
            explicitThinkingDisable: true,
          },
        },
      });

    expect(created.status).toBe(202);
    expect(created.body.task.request.body.aiOverride.baseUrl).toBe('https://8.8.8.8/v1');

    await drainWorker();

    expect(upstream.calls.length).toBe(1);
    const call = upstream.calls[0];
    expect(call.url).toBe('https://8.8.8.8/v1/chat/completions');
    expect(call.body.model).toBe('my-model');
    expect(call.body.thinking).toEqual({ type: 'disabled' });
    expect(call.body.response_format.type).toBe('json_schema');
    expect(call.body.messages[0].content).toContain('只输出纯JSON数组');
    expect(call.body.messages[0].content).not.toContain('必须输出一个合法的JSON对象');
    const task = await getAiTask(1, 1);
    expect(task.status).toBe('completed');
  });

  it('任务携带图片 → 上游收到多模态 content，任务响应不放大 base64', async () => {
    upstream = installUpstream({ questions: sampleQuestions() });
    const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lKqS5QAAAABJRU5ErkJggg==';

    const created = await request(app)
      .post('/api/v1/ai/tasks')
      .set('Authorization', 'Bearer ' + token)
      .set('x-ai-api-key', 'sk-test-key-0123456789')
      .set('x-ai-provider', 'ecnu')
      .set('x-ai-model', 'ecnu-plus')
      .send({
        inlineText: true,
        textContent: '',
        imageUrls: [image],
        chapterId: 'ch-test',
        typeCounts: { single: 1, judge: 0, term: 0, short: 0 },
        selfCheck: false,
      });

    expect(created.status).toBe(202);
    const publicBody = created.body.task.request.body;
    expect(publicBody).not.toHaveProperty('imageUrls');
    expect(publicBody.imageCount).toBe(1);
    // 数据库不持久化 base64：worker 从进程内 secret.images 取图，任务记录只留数量
    expect(db.tasks[0].request_json.body).not.toHaveProperty('imageUrls');
    expect(db.tasks[0].request_json.body.imageCount).toBe(1);
    expect(JSON.stringify(db.tasks[0].request_json)).not.toContain('data:image');

    await drainWorker();

    expect(upstream.calls.length).toBe(1);
    const userContent = upstream.calls[0].body.messages[1].content;
    expect(Array.isArray(userContent)).toBe(true);
    expect(userContent[0].type).toBe('text');
    expect(userContent[0].text).toContain('图片');
    expect(userContent[1]).toEqual({ type: 'image_url', image_url: { url: image } });
    const task = await getAiTask(1, 1);
    expect(task.status).toBe('completed');
  });

  it('不支持图像理解的模型 → 创建任务时 422，不进入队列', async () => {
    upstream = installUpstream({ questions: sampleQuestions() });
    const image = 'data:image/png;base64,AAAA';

    const created = await request(app)
      .post('/api/v1/ai/tasks')
      .set('Authorization', 'Bearer ' + token)
      .set('x-ai-api-key', 'sk-test-key-0123456789')
      .set('x-ai-provider', 'deepseek')
      .set('x-ai-model', 'deepseek-v4-pro')
      .send({
        inlineText: true,
        textContent: '资料',
        imageUrls: [image],
        chapterId: 'ch-test',
        typeCounts: { single: 1 },
      });

    expect(created.status).toBe(422);
    expect(created.body.error).toContain('不支持图像理解');
    expect(db.tasks.length).toBe(0);
  });

  it('任务携带不支持的思考强度 → 创建任务时 422，不进入队列', async () => {
    upstream = installUpstream({ questions: sampleQuestions() });

    const created = await request(app)
      .post('/api/v1/ai/tasks')
      .set('Authorization', 'Bearer ' + token)
      .set('x-ai-api-key', 'sk-test-key-0123456789')
      .set('x-ai-provider', 'ecnu')
      .set('x-ai-model', 'ecnu-max')
      .send({
        inlineText: true,
        textContent: '资料',
        chapterId: 'ch-test',
        typeCounts: { single: 1 },
        reasoning: { enabled: true, effort: 'medium' },
      });

    expect(created.status).toBe(422);
    expect(created.body.error).toContain('不支持思考强度');
    expect(upstream.calls.length).toBe(0);
    expect(db.tasks.length).toBe(0);
  });

  it('上游 401（Key 无效）→ 任务 failed 且转为可操作的 Key 修复提示，不误报为题目解析失败', async () => {
    upstream = installUpstream({ questions: null, status: 401, statusText: 'Unauthorized', raw: '{"detail":"invalid api key"}' });

    await request(app)
      .post('/api/v1/ai/tasks')
      .set('Authorization', 'Bearer ' + token)
      .set('x-ai-api-key', 'sk-bad-key-0123456789')
      .set('x-ai-provider', 'ecnu')
      .set('x-ai-model', 'ecnu-plus')
      .send({ inlineText: true, textContent: '资料', chapterId: 'ch-test', typeCounts: { single: 1, judge: 0, term: 0, short: 0 }, selfCheck: false });

    await drainWorker();

    const task = await getAiTask(1, 1);
    expect(task.status).toBe('failed');
    expect(task.error).toContain('401');
    expect(task.error).toContain('API Key 无效或已过期');
    expect(task.error).toContain('重新粘贴');
    expect(task.error).toContain('AI 配置');
  });

  it('上游首次返回非 JSON（HTTP 200）→ 触发纠正性重试，第二次拿到纯 JSON 后任务仍能 completed', async () => {
    upstream = installUpstream({
      scripts: [
        { raw: '抱歉，我无法完成该请求。' },
        { raw: JSON.stringify({ id: 'c2', object: 'chat.completion', model: 'ecnu-plus', choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify([{ id: 'q1', type: 'single', question: '1+1=?', options: ['1', '2', '3', '4'], answer: 1, tag: '算术', strategy: 'new', explanation: '等于 2。' }]) }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } }) },
      ],
    });

    await request(app)
      .post('/api/v1/ai/tasks')
      .set('Authorization', 'Bearer ' + token)
      .set('x-ai-api-key', 'sk-test-key-0123456789')
      .set('x-ai-provider', 'ecnu')
      .set('x-ai-model', 'ecnu-plus')
      .send({ inlineText: true, textContent: '资料', chapterId: 'ch-test', typeCounts: { single: 1, judge: 0, term: 0, short: 0 }, selfCheck: false });

    await drainWorker(10);

    // 关键回归：适配器曾把"HTTP 200 + 非 JSON"直接抛出，"纠正性重试"分支永远走不到，
    // 任务立刻 failed；修复后第一次的原始输出被带进纠正提示词，第二次正常出题。
    expect(upstream.calls.length).toBe(2);
    expect(upstream.calls[1].body.messages[1].content).toContain('抱歉，我无法完成该请求。');
    expect(upstream.calls[1].body.messages[1].content).toContain('上次返回了无效JSON');
    const task = await getAiTask(1, 1);
    expect(task.status).toBe('completed');
    expect(task.result.questionCount).toBe(1);
    expect(db.tasks[0].result_json.questions[0].question).toBe('1+1=?');
  });

  it('上游连续返回非 JSON 垃圾 → 重试后 0 题，任务必须 failed（不得报完成却 0 题）', async () => {
    upstream = installUpstream({ questions: null, raw: '抱歉，我无法完成该请求。' });

    await request(app)
      .post('/api/v1/ai/tasks')
      .set('Authorization', 'Bearer ' + token)
      .set('x-ai-api-key', 'sk-test-key-0123456789')
      .set('x-ai-provider', 'ecnu')
      .set('x-ai-model', 'ecnu-plus')
      .send({ inlineText: true, textContent: '资料', chapterId: 'ch-test', typeCounts: { single: 1, judge: 0, term: 0, short: 0 }, selfCheck: false });

    await drainWorker(10);

    // 1 次首次调用 + ≤2 次纠正性重试 + 题型缺口补题（top-up 两轮，各自重试）
    expect(upstream.calls.length).toBeGreaterThanOrEqual(3);
    // 前三次必须是"首次 + 纠正性重试"：原始垃圾输出被带进纠正提示词
    expect(upstream.calls[1].body.messages[1].content).toContain('上次返回了无效JSON');
    expect(upstream.calls[2].body.messages[1].content).toContain('上次返回了无效JSON');
    const task = await getAiTask(1, 1);
    expect(task.status).toBe('failed');
    expect(task.error).toContain('AI 未返回可用题目');
  });

  it('内测开关字段开启时：保留原错题/复习题，丢弃原 new，再由闭集流程补齐并落轮', async () => {
    const material = '光合作用的光反应在类囊体薄膜上进行。光反应为暗反应提供ATP和NADPH。';
    const oldError = { type: 'single', question: '下列关于旧错题的表述哪项正确？', options: ['甲', '乙', '丙', '丁'], answer: 0, tag: '旧错题标签', strategy: 'error', explanation: '原题。' };
    const oldReview = { type: 'single', question: '下列关于旧复习的表述哪项正确？', options: ['甲', '乙', '丙', '丁'], answer: 0, tag: '旧复习标签', strategy: 'review', explanation: '原题。' };
    const invented = { type: 'term', question: '原模型自造的新考点是什么？', tag: '原模型自造新标签', strategy: 'new', explanation: '不应进入最终轮。' };
    const candidateA = { label: '类囊体薄膜', claim: '光反应在类囊体薄膜上进行。', evidence: '光反应在类囊体薄膜上进行', kind: '场所' };
    const candidateB = { label: 'NADPH', claim: '光反应向暗反应提供ATP和NADPH。', evidence: '光反应为暗反应提供ATP和NADPH', kind: '物质' };
    upstream = installUpstream({
      scripts: [
        { raw: chatReply([oldError, oldReview, invented]) },
        { raw: chatReply({ candidates: [candidateA, candidateB] }) },
        { raw: chatReply({ verdicts: [
          { id: 'C1', decision: 'accept', code: 'ACCEPT', matchedOld: '', reason: '具体场所' },
          { id: 'C2', decision: 'accept', code: 'ACCEPT', matchedOld: '', reason: '具体物质' },
        ] }) },
        { raw: chatReply([
          { topicId: 'C1', type: 'term', question: '请解释类囊体薄膜。', explanation: '光反应场所。' },
        ]) },
      ],
    });

    const created = await request(app)
      .post('/api/v1/ai/tasks')
      .set('Authorization', 'Bearer ' + token)
      .set('x-ai-api-key', 'sk-test-key-0123456789')
      .set('x-ai-provider', 'ecnu')
      .set('x-ai-model', 'ecnu-plus')
      .send({
        inlineText: true, textContent: material, chapterId: 'ch-test',
        typeCounts: { single: 2, judge: 0, multi: 0, term: 1, short: 0 }, selfCheck: true,
        prompt: '按原方式出题；其中新考点探索 (new) 1 道。',
        newTopicBeta: { newTarget: 1, errorTags: ['旧错题标签'], reviewTags: ['旧复习标签'], newTopicTags: [] },
      });
    expect(created.status).toBe(202);
    expect(created.body.task.request.body.newTopicBeta).toMatchObject({ newTarget: 1 });

    await drainWorker(10);

    expect(upstream.calls).toHaveLength(4);
    expect(upstream.calls[0].body.messages[0].content).toContain('新考点探索');
    expect(upstream.calls[1].body.messages[0].content).toContain('可考点候选抽取器');
    expect(upstream.calls[2].body.messages[0].content).toContain('独立');
    expect(upstream.calls[3].body.messages[0].content).toContain('只能选择输入给出的新考点');
    expect(upstream.calls[3].body.response_format.json_schema.name).toBe('questions');

    const task = await getAiTask(1, 1);
    expect(task.status).toBe('completed');
    expect(task.result.questionCount).toBe(3);
    const generated = db.tasks[0].result_json.questions;
    expect(generated.map((q) => q.tag)).toEqual(['旧错题标签', '旧复习标签', '类囊体薄膜']);
    expect(generated.map((q) => q.strategy)).toEqual(['error', 'review', 'new']);
    expect(generated.some((q) => q.tag === '原模型自造新标签')).toBe(false);
    expect(db.tasks[0].result_json.newTopicBeta).toMatchObject({
      used: true, keptOld: 2, generatedNew: 1, accepted: 2, shortfall: 0,
    });
    // 原有调用 + 三个新阶段共四次真实上游响应都计入用量；selfCheck 未再发额外调用。
    expect(db.tasks[0].result_json.usage.total_tokens).toBe(560);
    expect(db.tasks[0].result_json.selfCheck).toMatchObject({ performed: false, skippedReason: 'new-topic-beta' });
    expect(task.result.usage.total_tokens).toBe(560);
  });

  it('内测在候选阶段失败时任务明确失败，不回退成原生成的新标签题，也不落半成品轮次', async () => {
    const original = [
      { type: 'single', question: '以下哪项是旧错题的正确表述？', options: ['甲', '乙', '丙', '丁'], answer: 0, tag: '旧错题标签', strategy: 'error', explanation: '保留原题。' },
      { type: 'term', question: '原模型绕过内测写出的新题是什么？', tag: '原模型自造新标签', strategy: 'new', explanation: '不能回退保留。' },
    ];
    upstream = installUpstream({ scripts: [
      { raw: chatReply(original) },
      { raw: '这不是合法的候选 JSON。' },
      { raw: '这仍然不是合法的候选 JSON。' },
    ] });
    await request(app)
      .post('/api/v1/ai/tasks')
      .set('Authorization', 'Bearer ' + token)
      .set('x-ai-api-key', 'sk-test-key-0123456789')
      .set('x-ai-provider', 'ecnu')
      .set('x-ai-model', 'ecnu-plus')
      .send({
        inlineText: true, textContent: '牛顿第一定律又称惯性定律。物体在不受外力时保持静止或匀速直线运动。',
        chapterId: 'ch-test', typeCounts: { single: 1, judge: 0, multi: 0, term: 1, short: 0 },
        newTopicBeta: { newTarget: 1, errorTags: ['旧错题标签'], reviewTags: [], newTopicTags: [] },
      });
    await drainWorker(10);

    expect(upstream.calls).toHaveLength(3); // 原生成一次，发现阶段按内测重试两次后停止
    const task = await getAiTask(1, 1);
    expect(task.status).toBe('failed');
    expect(task.error).toContain('discover');
    expect(task.resultRoundId).toBeNull();
    expect(db.tasks[0].result_json).toBeNull();
  });

  it('内测请求里获批的已有新题标签可作为种子；其余原自造标签仍丢弃且已够数时不再发现', async () => {
    const material = '胰高血糖素主要作用于肝细胞，促进肝糖原分解和糖异生，也能促进脂肪分解。';
    const seeded = { type: 'term', question: '简述胰高血糖素的作用。', tag: '胰高血糖素的作用', strategy: 'new', explanation: '主要作用于肝细胞，促进肝糖原分解和糖异生，也能促进脂肪分解。' };
    const invented = { type: 'term', question: '这不是获批的新标签。', tag: '原模型自造新标签', strategy: 'new', explanation: '不应保留。' };
    upstream = installUpstream({ scripts: [{ raw: chatReply([seeded, invented]) }] });
    await request(app)
      .post('/api/v1/ai/tasks')
      .set('Authorization', 'Bearer ' + token)
      .set('x-ai-api-key', 'sk-test-key-0123456789')
      .set('x-ai-provider', 'ecnu')
      .set('x-ai-model', 'ecnu-plus')
      .send({
        inlineText: true, textContent: material, chapterId: 'ch-test', typeCounts: { single: 0, judge: 0, multi: 0, term: 1, short: 0 },
        prompt: '已有新题标签只能占本轮新题名额的一部分。',
        newTopicBeta: { newTarget: 1, errorTags: [], reviewTags: ['仍留作复习的标签'], newTopicTags: ['胰高血糖素的作用'] },
      });
    await drainWorker(10);

    expect(upstream.calls).toHaveLength(1);
    const task = await getAiTask(1, 1);
    expect(task.status).toBe('completed');
    expect(db.tasks[0].result_json.questions.map((q) => q.tag)).toEqual(['胰高血糖素的作用']);
    expect(db.tasks[0].result_json.newTopicBeta).toMatchObject({ seededNew: 1, discoveredNew: 0, generatedNew: 1, shortfall: 0 });
  });
});
