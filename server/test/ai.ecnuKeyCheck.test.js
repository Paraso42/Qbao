'use strict';

const request = require('supertest');
const { installFakePool, issueTestToken: signToken } = require('./helpers');
const { createApp } = require('../app');

const app = createApp();

function fakeFetch({ status = 200, statusText = 'OK', body = '{}' } = {}) {
  const calls = [];
  const original = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), opts });
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText,
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    };
  };
  return { calls, restore: () => { global.fetch = original; } };
}

describe('ChatECNU API Key 预检', () => {
  let token;

  beforeEach(() => {
    process.env.JWT_SECRET = 'test-secret-0123456789';
    token = signToken(1, 'user');
    installFakePool([[/SELECT is_banned FROM users/, async () => ({ rows: [] })]]);
  });

  it('空密钥 → 422，提示配置而不是 401 登录过期', async () => {
    const res = await request(app)
      .post('/api/v1/ai/ecnu/check-key')
      .set('Authorization', 'Bearer ' + token)
      .set('x-ai-provider', 'ecnu')
      .set('x-ai-model', 'ecnu-plus');

    expect(res.status).toBe(422);
    expect(res.body.error).toContain('AI API Key');
  });

  it('只接受 ChatECNU，不把其它 provider 的密钥发给学校接口', async () => {
    const upstream = fakeFetch();
    try {
      const res = await request(app)
        .post('/api/v1/ai/ecnu/check-key')
        .set('Authorization', 'Bearer ' + token)
        .set('x-ai-api-key', 'sk-test-key-1234567890')
        .set('x-ai-provider', 'deepseek')
        .set('x-ai-model', 'deepseek-v4-pro');

      expect(res.status).toBe(422);
      expect(res.body.error).toContain('ChatECNU');
      expect(upstream.calls).toHaveLength(0);
    } finally {
      upstream.restore();
    }
  });

  it('自定义 API 地址或协议不走学校预检，避免把 Key 发错服务（提示改用测试连接）', async () => {
    const upstream = fakeFetch();
    try {
      const res = await request(app)
        .post('/api/v1/ai/ecnu/check-key')
        .set('Authorization', 'Bearer ' + token)
        .set('x-ai-api-key', 'sk-test-key-1234567890')
        .set('x-ai-provider', 'ecnu')
        .set('x-ai-model', 'ecnu-plus')
        .send({ aiOverride: { baseUrl: 'https://8.8.8.8/v1' } });

      expect(res.status).toBe(422);
      expect(res.body.error).toContain('测试连接');
      expect(upstream.calls).toHaveLength(0);
    } finally {
      upstream.restore();
    }
  });

  it('有效密钥 → 200，并返回模型可用性（不发出题请求）', async () => {
    const upstream = fakeFetch({
      body: JSON.stringify({ object: 'list', data: [{ id: 'ecnu-plus' }, { id: 'ecnu-max' }] }),
    });
    try {
      const res = await request(app)
        .post('/api/v1/ai/ecnu/check-key')
        .set('Authorization', 'Bearer ' + token)
        .set('x-ai-api-key', 'sk-test-key-1234567890')
        .set('x-ai-provider', 'ecnu')
        .set('x-ai-model', 'ecnu-plus');

      expect(res.status).toBe(200);
      expect(res.body.keyValid).toBe(true);
      expect(res.body.modelAvailable).toBe(true);
      expect(res.body.models).toEqual(['ecnu-plus', 'ecnu-max']);
      expect(upstream.calls[0].url).toBe('https://chat.ecnu.edu.cn/open/api/v1/models');
      expect(upstream.calls[0].opts.headers.Authorization).toBe('Bearer sk-test-key-1234567890');
      expect(upstream.calls[0].opts.method).toBe('GET');
    } finally {
      upstream.restore();
    }
  });

  it('上游 401 → 422 和可操作的修复文案', async () => {
    const upstream = fakeFetch({ status: 401, statusText: 'Unauthorized', body: '{"detail":"token 无效或已过期"}' });
    try {
      const res = await request(app)
        .post('/api/v1/ai/ecnu/check-key')
        .set('Authorization', 'Bearer ' + token)
        .set('x-ai-api-key', 'sk-test-key-1234567890')
        .set('x-ai-provider', 'ecnu')
        .set('x-ai-model', 'ecnu-plus');

      expect(res.status).toBe(422);
      expect(res.body.error).toContain('API Key 无效或已过期');
      expect(res.body.error).toContain('学校开放平台');
    } finally {
      upstream.restore();
    }
  });

  it('兼容旧别名 ecnu-turbo 时，用规范模型校验收到的模型列表', async () => {
    const upstream = fakeFetch({
      body: JSON.stringify({ data: [{ id: 'ecnu-plus' }] }),
    });
    try {
      const res = await request(app)
        .post('/api/v1/ai/ecnu/check-key')
        .set('Authorization', 'Bearer ' + token)
        .set('x-ai-api-key', 'sk-test-key-1234567890')
        .set('x-ai-provider', 'ecnu')
        .set('x-ai-model', 'ecnu-turbo');

      expect(res.status).toBe(200);
      expect(res.body.model).toBe('ecnu-plus');
      expect(res.body.modelAvailable).toBe(true);
    } finally {
      upstream.restore();
    }
  });

  it('上游 429 → 保留可重试语义', async () => {
    const upstream = fakeFetch({ status: 429, statusText: 'Too Many Requests', body: '{"detail":"rate limit"}' });
    try {
      const res = await request(app)
        .post('/api/v1/ai/ecnu/check-key')
        .set('Authorization', 'Bearer ' + token)
        .set('x-ai-api-key', 'sk-test-key-1234567890')
        .set('x-ai-provider', 'ecnu')
        .set('x-ai-model', 'ecnu-plus');

      expect(res.status).toBe(429);
      expect(res.body.error).toContain('429');
    } finally {
      upstream.restore();
    }
  });
});
