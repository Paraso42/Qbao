'use strict';

const request = require('supertest');
const { installFakePool } = require('./helpers');
const { createApp } = require('../app');
const { signToken } = require('../src/auth');

describe('issues 路由参数校验', () => {
  const app = createApp();
  let token;

  beforeEach(() => {
    process.env.JWT_SECRET = 'test-secret-0123456789';
    token = signToken(1, 'user');
    installFakePool([[/SELECT is_banned FROM users/, async () => ({ rows: [] })]]);
  });

  it('创建 Issue 缺少标题 → 422', async () => {
    const res = await request(app)
      .post('/api/v1/issues')
      .set('Authorization', 'Bearer ' + token)
      .send({ content: '内容' });

    expect(res.status).toBe(422);
  });

  it('修改 Issue 标题为空 → 422', async () => {
    const res = await request(app)
      .put('/api/v1/issues/1')
      .set('Authorization', 'Bearer ' + token)
      .send({ title: '' });

    expect(res.status).toBe(422);
  });

  it('状态非法 → 422', async () => {
    const res = await request(app)
      .patch('/api/v1/issues/1/status')
      .set('Authorization', 'Bearer ' + token)
      .send({ status: 'done' });

    expect(res.status).toBe(422);
  });

  it('创建工单会保存分类、影响程度和自动上下文', async () => {
    let insertParams;
    installFakePool([
      [/SELECT is_banned FROM users/, async () => ({ rows: [] })],
      [/INSERT INTO issues/, async (sql, params) => {
        insertParams = params;
        return { rows: [{ id: 21, user_id: 1, title: params[1], status: 'unread', category: params[5], severity: params[6], context: JSON.parse(params[7]) }] };
      }],
      [/INSERT INTO issue_messages/, async () => ({ rows: [] })],
    ]);
    const res = await request(app)
      .post('/api/v1/issues')
      .set('Authorization', 'Bearer ' + token)
      .send({
        title: '无法登录',
        content: '点击登录后一直转圈',
        category: 'account',
        severity: 'blocking',
        context: { version: '3.37.8', platform: 'android', page: '开始页' },
      });
    expect(res.status).toBe(201);
    expect(insertParams.slice(5, 8)).toEqual(['account', 'blocking', JSON.stringify({ version: '3.37.8', platform: 'android', page: '开始页' })]);
    expect(res.body.context).toEqual({ version: '3.37.8', platform: 'android', page: '开始页' });
  });

  it('旧客户端不传分类/上下文仍可创建，使用默认值', async () => {
    let insertParams;
    installFakePool([
      [/SELECT is_banned FROM users/, async () => ({ rows: [] })],
      [/INSERT INTO issues/, async (sql, params) => { insertParams = params; return { rows: [{ id: 22, user_id: 1, title: params[1], status: 'unread' }] } }],
      [/INSERT INTO issue_messages/, async () => ({ rows: [] })],
    ]);
    const res = await request(app)
      .post('/api/v1/issues')
      .set('Authorization', 'Bearer ' + token)
      .send({ title: '旧客户端反馈', content: '内容' });
    expect(res.status).toBe(201);
    expect(insertParams.slice(5, 8)).toEqual(['other', 'normal', '{}']);
  });

  it('反馈上下文平台不在白名单或过长 → 422', async () => {
    installFakePool([[/SELECT is_banned FROM users/, async () => ({ rows: [] })]]);
    const res = await request(app)
      .post('/api/v1/issues')
      .set('Authorization', 'Bearer ' + token)
      .send({ title: '标题', content: '内容', context: { platform: 'windows' } });
    expect(res.status).toBe(422);
  });

  it('管理员分页队列支持搜索、状态和类别筛选', async () => {
    let listParams;
    installFakePool([
      [/SELECT role, is_banned FROM users/, async () => ({ rows: [{ role: 'admin', is_banned: false }] })],
      [/SELECT COUNT\(\*\)::int AS total FROM issues/, async () => ({ rows: [{ total: 17 }] })],
      [/SELECT i\.\*,/, async (sql, params) => { listParams = params; return { rows: [{ id: 31, title: '登录问题', status: 'unread', category: 'account' }] } }],
    ]);
    const res = await request(app)
      .get('/api/v1/issues/admin?page=2&limit=10&search=boss&status=unread&category=account')
      .set('Authorization', 'Bearer ' + signToken(9, 'admin'));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total: 17, page: 2, limit: 10, totalPages: 2 });
    expect(res.body.items).toHaveLength(1);
    expect(listParams).toEqual(['%boss%', 'unread', 'account', 10, 10]);
  });

  it('旧客户端调用管理员列表（不带分页）仍返回数组', async () => {
    installFakePool([
      [/SELECT role, is_banned FROM users/, async () => ({ rows: [{ role: 'admin', is_banned: false }] })],
      [/SELECT i\.\*,/, async () => ({ rows: [{ id: 1, title: '旧工单' }] })],
    ]);
    const res = await request(app)
      .get('/api/v1/issues/admin')
      .set('Authorization', 'Bearer ' + signToken(9, 'admin'));
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body[0].title).toBe('旧工单');
  });

  it('管理员把已读工单标为处理完毕会写状态操作记录', async () => {
    let auditParams;
    const issue = { id: 8, user_id: 2, status: 'read', title: '问题' };
    const updated = { ...issue, status: 'resolved' };
    installFakePool([
      [/SELECT role, is_banned FROM users/, async () => ({ rows: [{ role: 'admin', is_banned: false }] })],
      [/SELECT \* FROM issues WHERE id = \$1 FOR UPDATE/, async () => ({ rows: [issue] })],
      [/UPDATE issues SET status = \$1/, async () => ({ rows: [] })],
      [/INSERT INTO issue_messages/, async () => ({ rows: [] })],
      [/UPDATE issues SET has_new_for_user/, async () => ({ rows: [] })],
      [/INSERT INTO admin_audit_log/, async (sql, params) => { auditParams = params; return { rows: [] } }],
      [/SELECT \* FROM issues WHERE id = \$1$/, async () => ({ rows: [updated] })],
    ]);
    const res = await request(app)
      .patch('/api/v1/issues/8/status')
      .set('Authorization', 'Bearer ' + signToken(9, 'admin'))
      .send({ status: 'resolved' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('resolved');
    expect(auditParams[1]).toBe('issue.status');
    expect(JSON.parse(auditParams[4])).toEqual({ from: 'read', to: 'resolved' });
  });

  it('管理员不能直接关闭工单 → 422', async () => {
    installFakePool([
      [/SELECT role, is_banned FROM users/, async () => ({ rows: [{ role: 'admin', is_banned: false }] })],
      [/SELECT \* FROM issues WHERE id = \$1 FOR UPDATE/, async () => ({ rows: [{ id: 8, user_id: 2, status: 'resolved' }] })],
    ]);
    const res = await request(app)
      .patch('/api/v1/issues/8/status')
      .set('Authorization', 'Bearer ' + signToken(9, 'admin'))
      .send({ status: 'closed' });
    expect(res.status).toBe(422);
  });

  it('普通用户不能把自己的工单直接改成已读或处理完毕 → 422', async () => {
    installFakePool([
      [/SELECT is_banned FROM users/, async () => ({ rows: [] })],
      [/SELECT \* FROM issues WHERE id = \$1 FOR UPDATE/, async () => ({ rows: [{ id: 5, user_id: 1, status: 'unread' }] })],
    ]);
    const res = await request(app)
      .patch('/api/v1/issues/5/status')
      .set('Authorization', 'Bearer ' + token)
      .send({ status: 'resolved' });
    expect(res.status).toBe(422);
  });

  it('管理员可以处理自己的未读反馈，并留下管理员操作记录', async () => {
    let auditParams;
    const issue = { id: 9, user_id: 9, status: 'unread' };
    installFakePool([
      [/SELECT role, is_banned FROM users/, async () => ({ rows: [{ role: 'admin', is_banned: false }] })],
      [/SELECT \* FROM issues WHERE id = \$1 FOR UPDATE/, async () => ({ rows: [issue] })],
      [/UPDATE issues SET status = \$1/, async () => ({ rows: [] })],
      [/INSERT INTO issue_messages/, async () => ({ rows: [] })],
      [/UPDATE issues SET has_new_for_user/, async () => ({ rows: [] })],
      [/INSERT INTO admin_audit_log/, async (sql, params) => { auditParams = params; return { rows: [] } }],
      [/SELECT \* FROM issues WHERE id = \$1$/, async () => ({ rows: [{ ...issue, status: 'read' }] })],
    ]);
    const res = await request(app)
      .patch('/api/v1/issues/9/status')
      .set('Authorization', 'Bearer ' + signToken(9, 'admin'))
      .send({ status: 'read' });
    expect(res.status).toBe(200);
    expect(auditParams[1]).toBe('issue.status');
    expect(JSON.parse(auditParams[4])).toEqual({ from: 'unread', to: 'read' });
  });

  it('管理员自己的反馈按用户侧流程确认关闭，不写管理员操作记录', async () => {
    let auditCalls = 0;
    const issue = { id: 9, user_id: 9, status: 'resolved' };
    installFakePool([
      [/SELECT role, is_banned FROM users/, async () => ({ rows: [{ role: 'admin', is_banned: false }] })],
      [/SELECT \* FROM issues WHERE id = \$1 FOR UPDATE/, async () => ({ rows: [issue] })],
      [/UPDATE issues SET status = \$1/, async () => ({ rows: [] })],
      [/INSERT INTO issue_messages/, async () => ({ rows: [] })],
      [/UPDATE issues SET has_new_for_admin/, async () => ({ rows: [] })],
      [/INSERT INTO admin_audit_log/, async () => { auditCalls++; return { rows: [] } }],
      [/SELECT \* FROM issues WHERE id = \$1$/, async () => ({ rows: [{ ...issue, status: 'closed' }] })],
    ]);
    const res = await request(app)
      .patch('/api/v1/issues/9/status')
      .set('Authorization', 'Bearer ' + signToken(9, 'admin'))
      .send({ status: 'closed' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('closed');
    expect(auditCalls).toBe(0);
  });
});
