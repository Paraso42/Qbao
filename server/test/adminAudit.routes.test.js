'use strict';

const request = require('supertest');
const { installFakePool } = require('./helpers');
const { createApp } = require('../app');
const { signToken } = require('../src/auth');

const AUDIT_ROW = {
  id: 11,
  actor_id: 9,
  action: 'user.ban',
  target_type: 'user',
  target_id: '3',
  detail: { username: 'carl', banned: true },
  created_at: '2026-12-20T10:00:00.000Z',
  actor_username: 'root',
  actor_display_name: '管理员',
};

describe('admin 操作记录路由', () => {
  const app = createApp();
  let token;

  beforeEach(() => {
    process.env.JWT_SECRET = 'test-secret-0123456789';
    token = signToken(9, 'admin');
  });

  it('普通用户不能读取 → 403', async () => {
    installFakePool([[/SELECT is_banned FROM users/, async () => ({ rows: [] })]]);
    const res = await request(app)
      .get('/api/v1/admin/audit')
      .set('Authorization', 'Bearer ' + signToken(2, 'user'));
    expect(res.status).toBe(403);
  });

  it('管理员按动作、对象和关键词筛选，返回分页结构', async () => {
    let countParams;
    let listParams;
    installFakePool([
      [/SELECT role, is_banned FROM users/, async () => ({ rows: [{ role: 'admin', is_banned: false }] })],
      [/SELECT COUNT\(\*\)::int AS total/, async (sql, params) => {
        countParams = params;
        return { rows: [{ total: 1 }] };
      }],
      [/SELECT a\.id, a\.actor_id/, async (sql, params) => {
        listParams = params;
        return { rows: [AUDIT_ROW] };
      }],
    ]);

    const res = await request(app)
      .get('/api/v1/admin/audit?page=2&limit=10&action=user.ban&targetType=user&search=boss')
      .set('Authorization', 'Bearer ' + token);

    expect(res.status).toBe(200);
    expect(countParams).toEqual(['user.ban', 'user', '%boss%']);
    expect(listParams).toEqual(['user.ban', 'user', '%boss%', 10, 10]);
    expect(res.body.total).toBe(1);
    expect(res.body.page).toBe(2);
    expect(res.body.limit).toBe(10);
    expect(res.body.totalPages).toBe(1);
    expect(res.body.items[0]).toMatchObject({
      actorId: 9,
      actorUsername: 'root',
      actorDisplayName: '管理员',
      action: 'user.ban',
      targetType: 'user',
      targetId: '3',
      detail: { username: 'carl', banned: true },
    });
  });

  it('limit 超过 100 → 422', async () => {
    installFakePool([[/SELECT role, is_banned FROM users/, async () => ({ rows: [{ role: 'admin', is_banned: false }] })]]);
    const res = await request(app)
      .get('/api/v1/admin/audit?limit=101')
      .set('Authorization', 'Bearer ' + token);
    expect(res.status).toBe(422);
  });
});
