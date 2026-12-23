'use strict';

const request = require('supertest');
const { installFakePool, issueTestToken } = require('./helpers');
const { createApp } = require('../app');

describe('统一错误处理（集成）', () => {
  const app = createApp();

  it('未知路由在有会话时 → 404 JSON', async () => {
    installFakePool([]);
    const res = await request(app)
      .get('/api/v1/not-a-route')
      .set('Authorization', 'Bearer ' + issueTestToken(1, 'user'));
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('接口不存在');
  });

  it('未知 API 路由在匿名时 → 401（默认拒绝）', async () => {
    installFakePool([]);
    const res = await request(app).get('/api/v1/not-a-route');
    expect(res.status).toBe(401);
  });

  it('坏 JSON → 400', async () => {
    const res = await request(app)
      .post('/api/v1/auth/login')
      .set('Content-Type', 'application/json')
      .send('{"username": bad');
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('JSON');
  });
});
