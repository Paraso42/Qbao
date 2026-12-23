'use strict';

const request = require('supertest');
const { installFakePool } = require('./helpers');
const { createApp } = require('../app');

describe('API 边界：默认鉴权与 CORS 白名单', () => {
  const app = createApp();
  beforeEach(() => installFakePool([]));
  afterEach(() => { delete process.env.QBAO_ALLOW_LEGACY_NULL_ORIGIN; });

  it('公开媒体入口允许匿名进入能力校验，其它未知 API 匿名返回 401', async () => {
    expect((await request(app).get('/api/v1/chat/files/missing.png')).status).toBe(401);
    expect((await request(app).get('/api/v1/notices')).status).toBe(200);
    expect((await request(app).get('/api/v1/share/my')).status).toBe(401);
    expect((await request(app).get('/api/v1/users/me')).status).toBe(401);
    expect((await request(app).get('/api/v1/unknown')).status).toBe(401);
  });

  it('新桌面端来源 qbao-app://app 被白名单接受', async () => {
    const res = await request(app)
      .options('/api/v1/auth/login')
      .set('Origin', 'qbao-app://app')
      .set('Access-Control-Request-Method', 'POST');
    expect(res.headers['access-control-allow-origin']).toBe('qbao-app://app');
  });

  it('旧 file:// 的 Origin: null 默认拒绝，过渡开关显式开启才放行', async () => {
    const denied = await request(app)
      .options('/api/v1/auth/login')
      .set('Origin', 'null')
      .set('Access-Control-Request-Method', 'POST');
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();

    process.env.QBAO_ALLOW_LEGACY_NULL_ORIGIN = '1';
    const allowed = await request(app)
      .options('/api/v1/auth/login')
      .set('Origin', 'null')
      .set('Access-Control-Request-Method', 'POST');
    expect(allowed.headers['access-control-allow-origin']).toBe('null');
  });

  it('任意第三方来源不放行', async () => {
    const res = await request(app)
      .options('/api/v1/auth/login')
      .set('Origin', 'https://evil.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('API 响应带 no-store 与基础安全头', async () => {
    const res = await request(app).get('/api/v1/notices');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
  });
});
