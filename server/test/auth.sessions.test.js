'use strict';

// CI 不提供本地 .env；会话路由的登录限速键哈希需要主密钥。
// 测试固定使用测试密钥，并在本文件结束后恢复，避免读取真实部署密钥。
const hadMasterKey = Object.prototype.hasOwnProperty.call(process.env, 'QBAO_MASTER_KEY');
const previousMasterKey = process.env.QBAO_MASTER_KEY;
process.env.QBAO_MASTER_KEY = 'test-master-key-0123456789-abcdef';

const request = require('supertest');
const bcrypt = require('bcryptjs');
const {
  installFakePool, issueTestSession, testSession,
} = require('./helpers');
const { createApp } = require('../app');
const { hashPassword } = require('../src/auth');
const { MAX_JSON_ARRAY_ITEMS } = require('../src/lib/bodyLimits');

const loginAttemptMatchers = [
  [/SELECT key_hash, failures, window_started_at, locked_until\s+FROM login_attempts WHERE key_hash IN/, async () => ({ rows: [] })],
  [/INSERT INTO login_attempts/, async () => ({ rows: [], rowCount: 1 })],
  [/SELECT key_hash, failures, window_started_at, locked_until FROM login_attempts WHERE key_hash = \$1 FOR UPDATE/, async (_sql, params) => ({
    rows: [{ key_hash: params[0], failures: 0, window_started_at: new Date(), locked_until: null }]
  })],
  [/UPDATE login_attempts/, async () => ({ rows: [] })],
];

describe('会话路由：注销、重新验证、登录升级与改密', () => {
  const app = createApp();

  it('POST /auth/logout 只撤销当前会话，之后令牌立即失效', async () => {
    installFakePool([]);
    const s = issueTestSession(1);
    const other = issueTestSession(1);
    const res = await request(app).post('/api/v1/auth/logout').set('Authorization', 'Bearer ' + s.token);
    expect(res.status).toBe(204);
    expect(testSession(s.token).revoked).toBe(true);
    expect(testSession(other.token).revoked).toBe(false);
    expect((await request(app).get('/api/v1/data').set('Authorization', 'Bearer ' + s.token)).status).toBe(401);
    expect((await request(app).get('/api/v1/data').set('Authorization', 'Bearer ' + other.token)).status).toBe(200);
  });

  it('POST /auth/logout-all 撤销该用户全部会话，不影响其他用户', async () => {
    installFakePool([]);
    const a = issueTestSession(2);
    const b = issueTestSession(2);
    const c = issueTestSession(3);
    const res = await request(app).post('/api/v1/auth/logout-all').set('Authorization', 'Bearer ' + a.token);
    expect(res.status).toBe(204);
    expect(testSession(a.token).revoked).toBe(true);
    expect(testSession(b.token).revoked).toBe(true);
    expect(testSession(c.token).revoked).toBe(false);
    expect((await request(app).patch('/api/v1/users/me/active').set('Authorization', 'Bearer ' + a.token)).status).toBe(401);
    expect((await request(app).patch('/api/v1/users/me/active').set('Authorization', 'Bearer ' + c.token)).status).toBe(200);
  });

  it('POST /auth/reauth 正确密码只提升当前会话的最近验证时间', async () => {
    const password = 'Current-Pass-12345';
    const hash = await hashPassword(password);
    const s = issueTestSession(1, 'admin', { reauthenticated: false });
    const other = issueTestSession(1, 'admin', { reauthenticated: false });
    installFakePool([
      ...loginAttemptMatchers,
      [/SELECT password_hash, is_banned FROM users/, async () => ({ rows: [{ password_hash: hash, is_banned: false }] })],
    ]);
    const res = await request(app)
      .post('/api/v1/auth/reauth')
      .set('Authorization', 'Bearer ' + s.token)
      .send({ password });
    expect(res.status).toBe(200);
    expect(res.body.reauthenticated).toBe(true);
    expect(testSession(s.token).reauthenticated_until.getTime()).toBeGreaterThan(Date.now());
    expect(testSession(other.token).reauthenticated_until.getTime()).toBeLessThan(Date.now());
  });

  it('重新验证密码错误 → 403 password_incorrect，但不清登录态', async () => {
    const hash = await hashPassword('Current-Pass-12345');
    const s = issueTestSession(1, 'admin', { reauthenticated: false });
    installFakePool([
      ...loginAttemptMatchers,
      [/SELECT password_hash, is_banned FROM users/, async () => ({ rows: [{ password_hash: hash, is_banned: false }] })],
    ]);
    const res = await request(app)
      .post('/api/v1/auth/reauth')
      .set('Authorization', 'Bearer ' + s.token)
      .send({ password: 'Wrong-Pass-12345' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('password_incorrect');
    expect(testSession(s.token).revoked).toBe(false);
    expect((await request(app).get('/api/v1/data').set('Authorization', 'Bearer ' + s.token)).status).toBe(200);
  });

  it('旧 bcrypt 用户成功登录后升级为 scrypt，并拿到可撤销会话令牌', async () => {
    const password = 'Legacy-Pass-12345';
    const legacy = await bcrypt.hash(password, 4);
    let newHash;
    installFakePool([
      ...loginAttemptMatchers,
      [/SELECT \* FROM users WHERE username = \$1/, async () => ({ rows: [{
        id: 21, username: 'legacy', password_hash: legacy, display_name: 'Legacy',
        role: 'user', avatar_url: null, is_banned: false, storage_points: 0,
      }] })],
      [/UPDATE users SET password_hash = \$1 WHERE id = \$2/, async (_sql, params) => { newHash = params[0]; return { rows: [] }; }],
    ]);
    const res = await request(app).post('/api/v1/auth/login').send({ username: 'legacy', password });
    expect(res.status).toBe(200);
    expect(res.body.token).toMatch(/^qbs_/);
    expect(newHash).toMatch(/^scrypt\$/);
    expect(testSession(res.body.token)).toBeTruthy();
  });

  it('当前密码错误修改新密码 → 403 password_incorrect，不撤销其它会话', async () => {
    const hash = await hashPassword('Current-Pass-12345');
    const s = issueTestSession(1);
    const other = issueTestSession(1);
    installFakePool([
      ...loginAttemptMatchers,
      [/SELECT username, password_hash FROM users WHERE id = \$1/, async () => ({ rows: [{ username: 'alice', password_hash: hash }] })],
    ]);
    const res = await request(app)
      .put('/api/v1/users/me')
      .set('Authorization', 'Bearer ' + s.token)
      .send({ password: 'Definitely-Wrong', newPassword: 'Brand-New-Pass-10' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('password_incorrect');
    expect(testSession(other.token).revoked).toBe(false);
  });

  it('成功修改密码：更新为 scrypt、撤销其它会话、保留当前会话且不再返回新令牌', async () => {
    const oldPassword = 'Current-Pass-12345';
    const newPassword = 'Brand-New-Pass-10';
    const hash = await hashPassword(oldPassword);
    const s = issueTestSession(1);
    const other = issueTestSession(1);
    let updateParams;
    installFakePool([
      ...loginAttemptMatchers,
      [/SELECT username, password_hash FROM users WHERE id = \$1/, async () => ({ rows: [{ username: 'alice', password_hash: hash }] })],
      [/UPDATE users SET password_hash = \$1 WHERE id = \$2 RETURNING/, async (_sql, params) => {
        updateParams = params;
        return { rows: [{ id: 1, username: 'alice', display_name: 'Alice', role: 'user', avatar_url: null }] };
      }],
    ]);
    const res = await request(app)
      .put('/api/v1/users/me')
      .set('Authorization', 'Bearer ' + s.token)
      .send({ password: oldPassword, newPassword });
    expect(res.status).toBe(200);
    expect(res.body.user.username).toBe('alice');
    expect(res.body.token).toBeUndefined();
    expect(updateParams[0]).toMatch(/^scrypt\$/);
    expect(testSession(s.token).revoked).toBe(false);
    expect(testSession(other.token).revoked).toBe(true);
    expect((await request(app).get('/api/v1/data').set('Authorization', 'Bearer ' + s.token)).status).toBe(200);
  });

  it('被封禁账号即使密码正确也不能登录', async () => {
    const password = 'Current-Pass-12345';
    const hash = await hashPassword(password);
    installFakePool([
      ...loginAttemptMatchers,
      [/SELECT \* FROM users WHERE username = \$1/, async () => ({ rows: [{
        id: 22, username: 'banned', password_hash: hash, display_name: 'B', role: 'user', is_banned: true,
      }] })],
    ]);
    const res = await request(app).post('/api/v1/auth/login').send({ username: 'banned', password });
    expect(res.status).toBe(403);
    expect(res.body.token).toBeUndefined();
  });

  it('注销后旧令牌不能读取媒体，即使媒体票据尚未过期', async () => {
    const s = issueTestSession(1);
    const cookie = await request(app).post('/api/v1/auth/logout').set('Authorization', 'Bearer ' + s.token);
    expect(cookie.status).toBe(204);
    const res = await request(app).get('/api/v1/chat/files/nonexistent.txt').set('Authorization', 'Bearer ' + s.token);
    expect(res.status).toBe(401);
  });

  it('数据库中的登录锁定在密码校验前就返回 429，不查询用户哈希', async () => {
    let userQueried = false;
    installFakePool([
      [/SELECT key_hash, failures, window_started_at, locked_until\s+FROM login_attempts WHERE key_hash IN/, async (_sql, params) => ({
        rows: params.map((key) => ({
          key_hash: key, failures: 10, window_started_at: new Date(),
          locked_until: new Date(Date.now() + 30000),
        }))
      })],
      [/SELECT \* FROM users WHERE username = \$1/, async () => { userQueried = true; return { rows: [] }; }],
    ]);
    const res = await request(app).post('/api/v1/auth/login').send({ username: 'locked', password: 'Any-Pass-12345' });
    expect(res.status).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(userQueried).toBe(false);
  });

  it('连续密码失败会写入限速计数，达到阈值后下一次登录被 429 拦截', async () => {
    const password = 'Right-Pass-12345';
    const hash = await bcrypt.hash(password, 4);
    const attempts = new Map();
    let userQueries = 0;
    installFakePool([
      [/SELECT key_hash, failures, window_started_at, locked_until\s+FROM login_attempts WHERE key_hash IN/, async (_sql, params) => ({
        rows: params.map((key) => attempts.get(key)).filter(Boolean),
      })],
      [/INSERT INTO login_attempts/, async (_sql, params) => {
        if (!attempts.has(params[0])) {
          attempts.set(params[0], { key_hash: params[0], failures: 0, window_started_at: new Date(), locked_until: null });
        }
        return { rows: [], rowCount: 1 };
      }],
      [/SELECT key_hash, failures, window_started_at, locked_until FROM login_attempts WHERE key_hash = \$1 FOR UPDATE/, async (_sql, params) => ({
        rows: [attempts.get(params[0])],
      })],
      [/UPDATE login_attempts/, async (_sql, params) => {
        const row = attempts.get(params[0]);
        row.failures = params[1];
        if (params[2]) row.window_started_at = new Date();
        row.locked_until = params[3];
        return { rows: [] };
      }],
      [/SELECT \* FROM users WHERE username = \$1/, async () => {
        userQueries++;
        return { rows: [{ id: 31, username: 'slow', password_hash: hash, role: 'user', is_banned: false }] };
      }],
    ]);
    for (let i = 0; i < 5; i++) {
      const res = await request(app).post('/api/v1/auth/login').send({ username: 'slow', password: 'Wrong-Pass-12345' });
      expect(res.status).toBe(401);
    }
    expect(userQueries).toBe(5);
    const blocked = await request(app).post('/api/v1/auth/login').send({ username: 'slow', password });
    expect(blocked.status).toBe(429);
    expect(userQueries).toBe(5);
  });

  it('超大 JSON 数组在进入 schema 校验前被 413 拒绝', async () => {
    installFakePool([]);
    const s = issueTestSession(12);
    const res = await request(app)
      .put('/api/v1/data')
      .set('Authorization', 'Bearer ' + s.token)
      .send({ state_json: { questions: new Array(MAX_JSON_ARRAY_ITEMS + 1).fill(null) } });
    expect(res.status).toBe(413);
    expect(res.body.error).toContain(String(MAX_JSON_ARRAY_ITEMS));
  });

  it('没有凭证访问用户资料 API → 401', async () => {
    installFakePool([]);
    const res = await request(app).get('/api/v1/users/me');
    expect(res.status).toBe(401);
  });
});

afterAll(() => {
  if (hadMasterKey) process.env.QBAO_MASTER_KEY = previousMasterKey;
  else delete process.env.QBAO_MASTER_KEY;
});
