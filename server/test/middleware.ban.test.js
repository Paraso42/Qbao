'use strict';

const request = require('supertest');
const { installFakePool, issueTestToken: signToken, revokeTestSession } = require('./helpers');
const { createApp } = require('../app');

describe('封禁用户鉴权', () => {
  const app = createApp();
  let token;

  beforeEach(() => {
    process.env.JWT_SECRET = 'test-secret-0123456789';
    token = signToken(1, 'user');
  });

  it('封禁用户访问受保护接口立即 403，不进入业务路由', async () => {
    token = signToken(1, 'user', { banned: true });
    let dataRead = false;
    installFakePool([[/SELECT state_json, synced_at, rev FROM user_data/, async () => {
      dataRead = true;
      return { rows: [] };
    }]]);

    const res = await request(app)
      .get('/api/v1/data')
      .set('Authorization', 'Bearer ' + token);

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('账号已被封禁');
    expect(dataRead).toBe(false);
  });

  it('未封禁用户正常放行', async () => {
    token = signToken(2, 'user');
    installFakePool([
      [/SELECT state_json, synced_at, rev FROM user_data/, async () => ({ rows: [] })],
    ]);

    const res = await request(app)
      .get('/api/v1/data')
      .set('Authorization', 'Bearer ' + token);

    expect(res.status).toBe(200);
  });

  it('撤销后的会话不能继续访问', async () => {
    installFakePool([]);
    revokeTestSession(token);
    const res = await request(app)
      .get('/api/v1/data')
      .set('Authorization', 'Bearer ' + token);
    expect(res.status).toBe(401);
  });

  it('没有凭证访问受保护 API 返回 401', async () => {
    installFakePool([]);
    const res = await request(app).get('/api/v1/data');
    expect(res.status).toBe(401);
  });
});
