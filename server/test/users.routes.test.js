'use strict';

const fs = require('fs');
const path = require('path');
const request = require('supertest');
const { installFakePool, issueTestToken: signToken, testSession } = require('./helpers');
const { createApp } = require('../app');
const { pool } = require('../src/db');

const AVATAR_DIR = path.join(__dirname, '../..', 'uploads', 'avatars');

describe('users 路由参数校验', () => {
  const app = createApp();
  let token;

  beforeEach(() => {
    process.env.JWT_SECRET = 'test-secret-0123456789';
    token = signToken(1, 'user');
    installFakePool([[/SELECT is_banned FROM users/, async () => ({ rows: [] })]]);
  });

  it('修改昵称过长 → 422', async () => {
    const res = await request(app)
      .put('/api/v1/users/me')
      .set('Authorization', 'Bearer ' + token)
      .send({ displayName: 'x'.repeat(200) });

    expect(res.status).toBe(422);
  });

  it('封禁请求缺少 banned → 422', async () => {
    const res = await request(app)
      .patch('/api/v1/users/1/ban')
      .set('Authorization', 'Bearer ' + token)
      .send({});

    expect(res.status).toBe(422);
  });

  it('管理员修改用户角色非法 → 422', async () => {
    const res = await request(app)
      .put('/api/v1/users/1')
      .set('Authorization', 'Bearer ' + token)
      .send({ role: 'superadmin' });

    expect(res.status).toBe(422);
  });

  it('头像上传缺少 avatar 字段 → 422', async () => {
    const res = await request(app)
      .put('/api/v1/users/me/avatar')
      .set('Authorization', 'Bearer ' + token)
      .send({});

    expect(res.status).toBe(422);
  });

  it('头像上传非法 data URL（不支持格式）→ 422', async () => {
    const res = await request(app)
      .put('/api/v1/users/me/avatar')
      .set('Authorization', 'Bearer ' + token)
      .send({ avatar: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' });

    expect(res.status).toBe(422);
  });

  it('头像上传合法 data URL → 200 并返回随机 webp 路径，写盘文件随后清理', async () => {
    // 1x1 红色像素 JPEG
    const base64 =
      '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a' +
      'HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAA' +
      'AAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==';
    const dataUrl = 'data:image/jpeg;base64,' + base64;
    const uid = 987654321; // 专用测试用户 id，避免覆盖真实用户头像
    let storedUrl;
    const testToken = signToken(uid, 'user');

    installFakePool([
      [/SELECT avatar_url FROM users/, async () => ({ rows: [{ avatar_url: null }] })],
      [/UPDATE users SET avatar_url/, async (_sql, params) => {
        storedUrl = params[0];
        return { rows: [{ id: uid, avatar_url: storedUrl }] };
      }],
    ]);

    const res = await request(app)
      .put('/api/v1/users/me/avatar')
      .set('Authorization', 'Bearer ' + testToken)
      .send({ avatar: dataUrl });

    expect(res.status).toBe(200);
    expect(storedUrl).toMatch(/^avatars\/[0-9a-f-]{36}\.webp$/);
    expect(res.body.user.avatarUrl).toBe(storedUrl);
    expect(storedUrl).not.toContain(String(uid));
    const avatarFile = path.join(AVATAR_DIR, path.basename(storedUrl));
    expect(fs.existsSync(avatarFile)).toBe(true);
    // 测试头像文件清理（uploads/ 为运行时数据，不入库）
    try { fs.unlinkSync(avatarFile); } catch (_) {}
  });
});

describe('管理员保护（防互害 / 防提权，2026-09）', () => {
  const app = createApp();
  let adminToken;

  beforeEach(() => {
    process.env.JWT_SECRET = 'test-secret-0123456789';
    adminToken = signToken(9, 'admin');
  });

  it('封禁管理员账号 → 403（管理员不受封禁管理）', async () => {
    installFakePool([
      [/SELECT role, is_banned FROM users/, async () => ({ rows: [{ role: 'admin', is_banned: false }] })],
      [/SELECT id, username, role, is_banned FROM users/, async () => ({ rows: [{ id: 3, username: 'boss', role: 'admin', is_banned: false }] })],
    ]);
    const res = await request(app)
      .patch('/api/v1/users/3/ban')
      .set('Authorization', 'Bearer ' + adminToken)
      .send({ banned: true });
    expect(res.status).toBe(403);
    expect(res.body.error).toContain('管理员');
  });

  it('重置管理员密码 → 403（防管理员互害）', async () => {
    installFakePool([
      [/SELECT role, is_banned FROM users/, async () => ({ rows: [{ role: 'admin', is_banned: false }] })],
      [/SELECT id, username, role FROM users/, async () => ({ rows: [{ id: 3, username: 'boss', role: 'admin' }] })],
    ]);
    const res = await request(app)
      .put('/api/v1/users/3')
      .set('Authorization', 'Bearer ' + adminToken)
      .send({ password: 'x1234567890' });
    expect(res.status).toBe(403);
    expect(res.body.error).toContain('管理员');
  });

  it('向普通用户授予 admin → 403（角色仅能后台脚本调整）', async () => {
    installFakePool([
      [/SELECT role, is_banned FROM users/, async () => ({ rows: [{ role: 'admin', is_banned: false }] })],
      [/SELECT id, username, role FROM users/, async () => ({ rows: [{ id: 5, username: 'carl', role: 'user' }] })],
    ]);
    const res = await request(app)
      .put('/api/v1/users/5')
      .set('Authorization', 'Bearer ' + adminToken)
      .send({ role: 'admin' });
    expect(res.status).toBe(403);
    expect(res.body.error).toContain('后台');
  });

  it('管理员封禁普通用户仍可用', async () => {
    installFakePool([
      [/SELECT role, is_banned FROM users/, async () => ({ rows: [{ role: 'admin', is_banned: false }] })],
      [/SELECT id, username, role, is_banned FROM users/, async () => ({ rows: [{ id: 5, username: 'carl', role: 'user', is_banned: false }] })],
      [/INSERT INTO admin_audit_log/, async () => ({ rows: [] })],
      [/UPDATE users SET is_banned/, async () => ({ rows: [], rowCount: 1 })],
    ]);
    const res = await request(app)
      .patch('/api/v1/users/5/ban')
      .set('Authorization', 'Bearer ' + adminToken)
      .send({ banned: true });
    expect(res.status).toBe(200);
    expect(res.body.user.isBanned).toBe(true);
  });

  it('管理列表只返回用户 DTO，数据库里的密码哈希/会话令牌等字段不会透出', async () => {
    installFakePool([
      [/SELECT COUNT\(\*\) FROM users/, async () => ({ rows: [{ count: '1' }] })],
      [/SELECT id, username, display_name, role, created_at, avatar_url/, async () => ({
        rows: [{
          id: 5, username: 'carl', display_name: 'Carl', role: 'user',
          created_at: null, avatar_url: null, last_login_at: null, last_active_at: null,
          is_banned: false, storage_points: 0, is_online: false,
          password_hash: 'scrypt$secret', token: 'qbs_secret', email: 'private@example.test',
        }]
      })],
    ]);
    const res = await request(app)
      .get('/api/v1/users')
      .set('Authorization', 'Bearer ' + adminToken);
    expect(res.status).toBe(200);
    expect(res.body.users).toHaveLength(1);
    const user = res.body.users[0];
    expect(Object.keys(user).sort()).toEqual([
      'avatarUrl', 'createdAt', 'displayName', 'id', 'isBanned', 'isOnline',
      'lastActiveAt', 'lastLoginAt', 'role', 'storagePoints', 'username',
    ]);
    expect(JSON.stringify(res.body)).not.toContain('scrypt$');
    expect(JSON.stringify(res.body)).not.toContain('qbs_secret');
    expect(JSON.stringify(res.body)).not.toContain('private@example.test');
  });

  it('被后台降级后，旧管理员 Token 立即只按普通用户处理 → 403', async () => {
    testSession(adminToken).role = 'user';
    installFakePool([]);
    const res = await request(app)
      .get('/api/v1/users')
      .set('Authorization', 'Bearer ' + adminToken);
    expect(res.status).toBe(403);
  });

  it('被降级且封禁的旧管理员 Token 命中封禁检查 → 403', async () => {
    const s = testSession(adminToken);
    s.role = 'user';
    s.is_banned = true;
    installFakePool([]);
    const res = await request(app)
      .get('/api/v1/users')
      .set('Authorization', 'Bearer ' + adminToken);
    expect(res.status).toBe(403);
    expect(res.body.error).toContain('封禁');
  });

  it('会话与用户状态查询失败时拒绝访问 → 503', async () => {
    installFakePool([]);
    pool.query = async () => { throw new Error('db down') };
    const res = await request(app)
      .get('/api/v1/users')
      .set('Authorization', 'Bearer ' + adminToken);
    expect(res.status).toBe(503);
  });

  it('最后一名管理员不能自降级 → 409', async () => {
    installFakePool([
      [/SELECT role, is_banned FROM users/, async () => ({ rows: [{ role: 'admin', is_banned: false }] })],
      [/SELECT id, username, role FROM users/, async () => ({ rows: [{ id: 9, username: 'root', role: 'admin' }] })],
      [/SELECT id FROM users WHERE role = 'admin'/, async () => ({ rows: [{ id: 9 }] })],
    ]);
    const res = await request(app)
      .put('/api/v1/users/9')
      .set('Authorization', 'Bearer ' + adminToken)
      .send({ role: 'user' });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('至少需要保留一名管理员');
  });

  it('还有另一名管理员时允许自降级，并写入操作记录', async () => {
    let auditParams;
    installFakePool([
      [/SELECT role, is_banned FROM users/, async () => ({ rows: [{ role: 'admin', is_banned: false }] })],
      [/SELECT id, username, role FROM users/, async () => ({ rows: [{ id: 9, username: 'root', role: 'admin' }] })],
      [/SELECT id FROM users WHERE role = 'admin'/, async () => ({ rows: [{ id: 9 }, { id: 10 }] })],
      [/UPDATE users SET role = \$1/, async () => ({ rows: [{ id: 9, username: 'root', display_name: '管理员', role: 'user', avatar_url: null }] })],
      [/INSERT INTO admin_audit_log/, async (sql, params) => { auditParams = params; return { rows: [] } }],
    ]);
    const res = await request(app)
      .put('/api/v1/users/9')
      .set('Authorization', 'Bearer ' + adminToken)
      .send({ role: 'user' });
    expect(res.status).toBe(200);
    expect(res.body.user.role).toBe('user');
    expect(auditParams[1]).toBe('user.role_demote');
    expect(JSON.parse(auditParams[4])).toEqual({ username: 'root', fromRole: 'admin', toRole: 'user', sessionsRevoked: true });
  });

  it('敏感操作没有近期重新验证 → 403 reauth_required，并记录被拒绝的尝试', async () => {
    let deniedAudit;
    installFakePool([
      [/INSERT INTO admin_audit_log/, async (sql, params) => { deniedAudit = params; return { rows: [] } }],
    ]);
    const freshButNotElevated = signToken(9, 'admin', { reauthenticated: false });
    const res = await request(app)
      .patch('/api/v1/users/5/ban')
      .set('Authorization', 'Bearer ' + freshButNotElevated)
      .send({ banned: true });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('reauth_required');
    expect(deniedAudit[1]).toBe('security.reauth_required');
    expect(deniedAudit[4]).toContain('user.ban');
  });

  it('重置普通用户密码会写操作记录，但日志不包含新密码或哈希', async () => {
    let auditParams;
    installFakePool([
      [/SELECT role, is_banned FROM users/, async () => ({ rows: [{ role: 'admin', is_banned: false }] })],
      [/SELECT id, username, role FROM users/, async () => ({ rows: [{ id: 5, username: 'carl', role: 'user' }] })],
      [/UPDATE users SET password_hash/, async () => ({ rows: [{ id: 5, username: 'carl', display_name: 'Carl', role: 'user', avatar_url: null }] })],
      [/INSERT INTO admin_audit_log/, async (sql, params) => { auditParams = params; return { rows: [] } }],
    ]);
    const res = await request(app)
      .put('/api/v1/users/5')
      .set('Authorization', 'Bearer ' + adminToken)
      .send({ password: 'new-password-123' });
    expect(res.status).toBe(200);
    expect(auditParams[1]).toBe('user.password_reset');
    expect(auditParams[4]).not.toContain('new-password-123');
    expect(auditParams[4]).not.toContain('$2');
  });
});
