'use strict';

// /api/v1/ai/generate 直连路径回归：
// 共享上下文/请求层后，非流式请求必须带结构化输出约束；0 题不得记成功或计费。

const request = require('supertest');
const { createApp } = require('../app');
const { pool } = require('../src/db');
const { getProvider } = require('../src/providers');
const { AiQueueError } = require('../src/lib/aiConcurrencyGate');

const app = createApp();
const { issueTestToken: signToken, respondTestSessionQuery } = require('./helpers');
const ecnu = getProvider('ecnu');
const originalChatCompletions = ecnu.chatCompletions;

function installPool() {
  const db = { logs: [] };
  const query = async (sql, params = []) => {
    const sessionResponse = respondTestSessionQuery(sql, params);
    if (sessionResponse) return sessionResponse;
    const s = String(sql);
    if (/SELECT is_banned FROM users/.test(s)) return { rows: [] };
    if (/INSERT INTO ai_request_log/.test(s)) {
      db.logs.push({ status: params[2] });
      return { rows: [], rowCount: 1 };
    }
    if (/SELECT COUNT\(\*\)::int AS c FROM ai_request_log/.test(s)) return { rows: [{ c: 0 }] };
    if (/SELECT COUNT\(\*\)::int AS c FROM ai_tasks/.test(s)) return { rows: [{ c: 0 }] };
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

function installUpstream({ content, status = 200, raw = null }) {
  const calls = [];
  const orig = global.fetch;
  global.fetch = async (url, opts) => {
    const body = JSON.parse((opts && opts.body) || '{}');
    calls.push({ url: String(url), body });
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 200 ? 'OK' : 'Unauthorized',
      text: async () => raw !== null ? raw : JSON.stringify({
        id: 'chatcmpl-direct',
        object: 'chat.completion',
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 34, total_tokens: 46 },
      }),
    };
  };
  return { calls, restore: () => { global.fetch = orig; } };
}

function singleQuestion() {
  return [{
    id: 'q1',
    type: 'single',
    question: '1+1=?',
    options: ['1', '2', '3', '4'],
    answer: 1,
    tag: '算术',
    strategy: 'new',
    explanation: '1+1=2。',
  }];
}

describe('AI 出题直连路径', () => {
  let token;
  let db;
  let upstream;

  beforeEach(() => {
    process.env.JWT_SECRET = 'test-secret-0123456789';
    token = signToken(1, 'user');
    db = installPool();
  });

  afterEach(() => {
    if (upstream) upstream.restore();
    ecnu.chatCompletions = originalChatCompletions;
  });

  it('非流式成功：上游带 json_schema，返回题目并记 ok', async () => {
    upstream = installUpstream({ content: JSON.stringify(singleQuestion()) });

    const res = await request(app)
      .post('/api/v1/ai/generate')
      .set('Authorization', 'Bearer ' + token)
      .set('x-ai-api-key', 'sk-test-key-0123456789')
      .set('x-ai-provider', 'ecnu')
      .set('x-ai-model', 'ecnu-plus')
      .send({
        textContent: '算术资料：一加一等于二。',
        typeCounts: { single: 1, judge: 0, term: 0, short: 0 },
        selfCheck: false,
      });

    expect(res.status).toBe(200);
    expect(res.body.questions).toHaveLength(1);
    expect(res.body.questions[0].question).toBe('1+1=?');
    expect(upstream.calls).toHaveLength(1);
    expect(upstream.calls[0].body.response_format.type).toBe('json_schema');
    expect(upstream.calls[0].body.response_format.json_schema.name).toBe('questions');
    expect(upstream.calls[0].body.max_tokens).toBeGreaterThanOrEqual(1024);
    expect(upstream.calls[0].body).not.toHaveProperty('thinking');
    expect(db.logs.map((l) => l.status)).toEqual(['started', 'ok']);
  });

  it('没有可用资料 → 422，不调用模型、不记 started（不占免费额度）', async () => {
    upstream = installUpstream({ content: JSON.stringify(singleQuestion()) });

    const res = await request(app)
      .post('/api/v1/ai/generate')
      .set('Authorization', 'Bearer ' + token)
      .set('x-ai-api-key', 'sk-test-key-0123456789')
      .set('x-ai-provider', 'ecnu')
      .set('x-ai-model', 'ecnu-plus')
      .send({
        textContent: '   ',
        typeCounts: { single: 1, judge: 0, term: 0, short: 0 },
        selfCheck: false,
      });

    expect(res.status).toBe(422);
    expect(res.body.error).toContain('没有可用的复习资料');
    expect(upstream.calls).toHaveLength(0);
    expect(db.logs.some((l) => l.status === 'started')).toBe(false);
    expect(db.logs.some((l) => l.status === 'ok')).toBe(false);
  });

  it('上游始终返回 0 题：502，且不记成功、不计费', async () => {
    upstream = installUpstream({ content: '[]' });

    const res = await request(app)
      .post('/api/v1/ai/generate')
      .set('Authorization', 'Bearer ' + token)
      .set('x-ai-api-key', 'sk-test-key-0123456789')
      .set('x-ai-provider', 'ecnu')
      .set('x-ai-model', 'ecnu-plus')
      .send({
        textContent: '算术资料：一加一等于二。',
        typeCounts: { single: 1, judge: 0, term: 0, short: 0 },
        selfCheck: false,
      });

    expect(res.status).toBe(502);
    expect(res.body.error).toContain('未返回可用题目');
    expect(db.logs.some((l) => l.status === 'ok')).toBe(false);
    expect(db.logs[0].status).toBe('started');
    expect(db.logs[db.logs.length - 1].status).toBe('error');
  });

  it('并发队列满 → 429，带可识别 code 且 retryable=false', async () => {
    ecnu.chatCompletions = async () => {
      throw new AiQueueError('AI 模型并发请求已满，排队数量超出上限，请稍后重试', 'AI_QUEUE_FULL');
    };

    const res = await request(app)
      .post('/api/v1/ai/generate')
      .set('Authorization', 'Bearer ' + token)
      .set('x-ai-api-key', 'sk-test-key-0123456789')
      .set('x-ai-provider', 'ecnu')
      .set('x-ai-model', 'ecnu-plus')
      .send({ textContent: '资料', typeCounts: { single: 1, judge: 0, term: 0, short: 0 } });

    expect(res.status).toBe(429);
    expect(res.body.code).toBe('AI_QUEUE_FULL');
    expect(res.body.retryable).toBe(false);
    expect(res.body.error).toContain('并发请求已满');
    expect(db.logs.some((l) => l.status === 'ok')).toBe(false);
  });

  it('上游 401 → 422（AI Key 配置错误），不误报为 Qbao 登录过期', async () => {
    upstream = installUpstream({ status: 401, raw: '{"detail":"invalid api key"}' });

    const res = await request(app)
      .post('/api/v1/ai/generate')
      .set('Authorization', 'Bearer ' + token)
      .set('x-ai-api-key', 'sk-test-key-0123456789')
      .set('x-ai-provider', 'ecnu')
      .set('x-ai-model', 'ecnu-plus')
      .send({ textContent: '资料', typeCounts: { single: 1, judge: 0, term: 0, short: 0 }, selfCheck: false });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe('AI_KEY_OR_PERMISSION');
    expect(res.body.error).toContain('ChatECNU API Key 无效或已过期');
    expect(res.body.error).not.toContain('登录已过期');
  });

  it('上游 429 → 429 且 retryable=true，供客户端退避重试', async () => {
    ecnu.chatCompletions = async () => {
      const err = new Error('429 Too Many Requests: upstream busy');
      err.status = 429;
      err.upstream = true;
      throw err;
    };

    const res = await request(app)
      .post('/api/v1/ai/generate')
      .set('Authorization', 'Bearer ' + token)
      .set('x-ai-api-key', 'sk-test-key-0123456789')
      .set('x-ai-provider', 'ecnu')
      .set('x-ai-model', 'ecnu-plus')
      .send({ textContent: '资料', typeCounts: { single: 1, judge: 0, term: 0, short: 0 } });

    expect(res.status).toBe(429);
    expect(res.body.retryable).toBe(true);
    expect(res.body.error).toContain('繁忙');
  });
});
