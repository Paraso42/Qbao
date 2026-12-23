'use strict';

// /api/v1/ai/generate 流式路径：流式早停解析成功后，必须记成功审计并走成功计费出口；
// 0 题结果不得记成功。这里直接替换 Provider 的流式方法，避免真实上游。

const request = require('supertest');
const { createApp } = require('../app');
const { pool } = require('../src/db');
const { getProvider } = require('../src/providers');

const app = createApp();
const { issueTestToken: signToken, respondTestSessionQuery } = require('./helpers');
const ecnu = getProvider('ecnu');
const originalStream = ecnu.streamChatCompletions;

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

describe('AI 出题流式路径', () => {
  let token;
  let db;

  beforeEach(() => {
    process.env.JWT_SECRET = 'test-secret-0123456789';
    token = signToken(1, 'user');
    db = installPool();
  });

  afterEach(() => { ecnu.streamChatCompletions = originalStream; });

  it('流式早停解析出题目 → 记 ok，返回 done 与题目', async () => {
    const full = JSON.stringify(singleQuestion());
    let streamCalls = 0;
    ecnu.streamChatCompletions = async (apiKey, model, messages, opts, onEvent) => {
      streamCalls++;
      expect(opts.response_format.type).toBe('json_schema');
      onEvent({ content: full, full, deltaCount: 2 });
      return { content: full };
    };

    const res = await request(app)
      .post('/api/v1/ai/generate')
      .set('Authorization', 'Bearer ' + token)
      .set('x-ai-api-key', 'sk-test-key-0123456789')
      .set('x-ai-provider', 'ecnu')
      .set('x-ai-model', 'ecnu-plus')
      .set('x-ai-stream', 'true')
      .send({
        textContent: '算术资料：一加一等于二。',
        typeCounts: { single: 1, judge: 0, term: 0, short: 0 },
        selfCheck: false,
      });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.text).toContain('"done":true');
    expect(res.text).toContain('1+1=?');
    expect(streamCalls).toBe(1);
    expect(db.logs.map((l) => l.status)).toEqual(['started', 'ok']);
  });
});
