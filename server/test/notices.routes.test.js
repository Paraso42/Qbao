'use strict';

const request = require('supertest');
const { installFakePool, issueTestToken: signToken } = require('./helpers');
const { createApp } = require('../app');

describe('notices 路由参数校验', () => {
  const app = createApp();

  beforeEach(() => {
    process.env.JWT_SECRET = 'test-secret-0123456789';
    installFakePool([]);
  });

  it('公开公告列表正常返回 200', async () => {
    installFakePool([[/FROM notices/, async () => ({ rows: [] })]]);
    const res = await request(app).get('/api/v1/notices');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  it('新增公告内容为空 → 422', async () => {
    const res = await request(app)
      .post('/api/v1/notices')
      .set('Authorization', 'Bearer ' + signToken(9, 'admin'))
      .send({ content: '' });

    expect(res.status).toBe(422);
  });

  it('新增公告会写入操作记录，但不记录公告正文', async () => {
    let auditParams;
    installFakePool([
      [/SELECT role, is_banned FROM users/, async () => ({ rows: [{ role: 'admin', is_banned: false }] })],
      [/INSERT INTO notices/, async () => ({
        rows: [{ id: 12, content: '更新说明', type: 'notice', link: null, enabled: true, sort_order: 0, expire_at: null, created_at: '2026-12-20T00:00:00.000Z', duration: 4000 }],
      })],
      [/INSERT INTO admin_audit_log/, async (sql, params) => { auditParams = params; return { rows: [] } }],
    ]);
    const res = await request(app)
      .post('/api/v1/notices')
      .set('Authorization', 'Bearer ' + signToken(9, 'admin'))
      .send({ content: '更新说明' });
    expect(res.status).toBe(201);
    expect(auditParams[1]).toBe('notice.create');
    expect(auditParams[3]).toBe('12');
    expect(auditParams[4]).not.toContain('更新说明');
  });

  it('公告排序路由不会被 /:id 捕获，并写入数量审计', async () => {
    let auditParams;
    const sorts = [];
    installFakePool([
      [/SELECT role, is_banned FROM users/, async () => ({ rows: [{ role: 'admin', is_banned: false }] })],
      [/UPDATE notices SET sort_order/, async (sql, params) => { sorts.push(params); return { rows: [], rowCount: 1 } }],
      [/INSERT INTO admin_audit_log/, async (sql, params) => { auditParams = params; return { rows: [] } }],
    ]);
    const res = await request(app)
      .put('/api/v1/notices/sort')
      .set('Authorization', 'Bearer ' + signToken(9, 'admin'))
      .send({ items: [{ id: 3, sort_order: 2 }] });
    expect(res.status).toBe(200);
    expect(sorts).toEqual([[2, 3]]);
    expect(auditParams[1]).toBe('notice.sort');
    expect(auditParams[4]).toContain('"count":1');
  });
});
