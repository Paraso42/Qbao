'use strict';

// 媒体票据绑定“会话 + 文件名 + 过期时间”。签名有效还不够：使用时必须找到
// 未撤销、未过期、未封禁的会话。
const request = require('supertest');
const fs = require('fs');
const path = require('path');
const { installFakePool, issueTestSession, issueTestToken, revokeTestSession } = require('./helpers');
const { createApp } = require('../app');
const {
  signToken: signMedia,
  verifySignature,
  signUrl,
  sanitizeMediaUrl,
  sanitizeMessageRows,
} = require('../src/lib/mediaToken');

const CHAT_UPLOAD_DIR = path.join(__dirname, '..', '..', 'uploads', 'chat');
const ISSUE_UPLOAD_DIR = path.join(__dirname, '..', '..', 'uploads', 'issues');

describe('媒体下载签名 ticket（绑定会话）', () => {
  const created = [];
  function track(p) { if (p) created.push(String(p).split('?')[0]); }

  beforeEach(() => {
    process.env.QBAO_MASTER_KEY = 'test-master-key-0123456789-abcdef';
    installFakePool([]);
  });
  afterEach(() => {
    for (const f of created.splice(0)) { try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (_) {} }
    delete process.env.QBAO_MASTER_KEY;
  });

  it('签发 → 验签通过，且不包含登录令牌', () => {
    const session = issueTestSession(1);
    const t = signMedia('chat_1_abc.png', session.sessionId);
    expect(t).toMatch(/^v2\.\d+\.[A-Za-z0-9-]+\.[A-Za-z0-9_-]+$/);
    expect(t).not.toContain(session.token);
    expect(verifySignature('chat_1_abc.png', t)).toMatchObject({ sessionId: session.sessionId });
  });

  it('文件名不匹配 → 验签失败（ticket 不能跨文件复用）', () => {
    const session = issueTestSession(1);
    const t = signMedia('chat_1_abc.png', session.sessionId);
    expect(verifySignature('chat_2_def.png', t)).toBeNull();
  });

  it('篡改签名 / 篡改过期时间 / 篡改会话 → 验签失败', () => {
    const session = issueTestSession(1);
    const t = signMedia('chat_1_abc.png', session.sessionId);
    const parts = t.split('.');
    expect(verifySignature('chat_1_abc.png', parts[0] + '.' + parts[1] + '.' + parts[2] + '.' + parts[3].slice(0, -1) + (parts[3].endsWith('A') ? 'B' : 'A'))).toBeNull();
    expect(verifySignature('chat_1_abc.png', parts[0] + '.' + (Number(parts[1]) + 60000) + '.' + parts[2] + '.' + parts[3])).toBeNull();
    expect(verifySignature('chat_1_abc.png', parts[0] + '.' + parts[1] + '.' + '00000000-0000-4000-8000-000000000000' + '.' + parts[3])).toBeNull();
  });

  it('已过期的 ticket → 验签失败', () => {
    const session = issueTestSession(1);
    const t = signMedia('chat_1_abc.png', session.sessionId, -1000);
    expect(verifySignature('chat_1_abc.png', t)).toBeNull();
  });

  it('空 ticket / 非法格式 → 验签失败（不抛异常）', () => {
    for (const bad of ['', null, undefined, '.', 'abc', 'v2.1.2', 'v2.1.2.3.4', 'v2.notanumber.x.y']) {
      expect(verifySignature('chat_1_abc.png', bad)).toBeNull();
    }
  });

  it('换密钥后旧 ticket 失效', () => {
    const session = issueTestSession(1);
    const t = signMedia('chat_1_abc.png', session.sessionId);
    process.env.QBAO_MASTER_KEY = 'test-master-key-9876543210-fedcba';
    expect(verifySignature('chat_1_abc.png', t)).toBeNull();
  });

  it('signUrl 只处理两个业务媒体前缀，其它 URL 原样返回', () => {
    const session = issueTestSession(1);
    expect(signUrl('/api/v1/chat/files/a.png', session.sessionId)).toMatch(/^\/api\/v1\/chat\/files\/a\.png\?t=/);
    expect(signUrl('/api/v1/issues/images/b.png', session.sessionId)).toMatch(/\?t=/);
    expect(signUrl('https://cdn.example/a.png', session.sessionId)).toBe('https://cdn.example/a.png');
    expect(signUrl('/avatars/1.jpg', session.sessionId)).toBe('/avatars/1.jpg');
    expect(signUrl('', session.sessionId)).toBe('');
    expect(signUrl(null, session.sessionId)).toBe(null);
  });

  it('没有会话时 signUrl 不产出可用票据', () => {
    expect(signUrl('/api/v1/chat/files/a.png')).toBe('/api/v1/chat/files/a.png');
  });

  it('sanitizeMediaUrl 幂等：旧数据里已带 ticket 的路径会被换成新 ticket', () => {
    const session = issueTestSession(1);
    const once = sanitizeMediaUrl('/api/v1/chat/files/a.png', session.sessionId);
    const twice = sanitizeMediaUrl(once, session.sessionId);
    expect(twice).toMatch(/^\/api\/v1\/chat\/files\/a\.png\?t=/);
    expect(twice.indexOf('?t=', twice.indexOf('?t=') + 1)).toBe(-1);
  });

  it('sanitizeMessageRows 同时处理 images 与 file_info.url，且不碰 quiz_data', () => {
    const session = issueTestSession(1);
    const rows = [{
      images: ['/api/v1/chat/files/a.png', 'https://cdn.example/x.png'],
      file_info: { name: 'f.pdf', size: 1, url: '/api/v1/chat/files/f.pdf' },
      quiz_data: { images: ['/api/v1/chat/files/keep.png'] },
    }];
    sanitizeMessageRows(rows, session.sessionId);
    expect(rows[0].images[0]).toMatch(/\?t=/);
    expect(rows[0].images[1]).toBe('https://cdn.example/x.png');
    expect(rows[0].file_info.url).toMatch(/\?t=/);
    expect(rows[0].quiz_data.images[0]).toBe('/api/v1/chat/files/keep.png');
  });

  it('GET /chat/files/:name 支持 Bearer 与有效 ticket；撤销会话后 ticket 和 Bearer 都失效', async () => {
    const app = createApp();
    const fname = 'chat_mediatoken_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) + '.txt';
    const abs = path.join(CHAT_UPLOAD_DIR, fname);
    fs.writeFileSync(abs, 'hello');
    track(abs);
    const session = issueTestSession(1);

    expect((await request(app).get('/api/v1/chat/files/' + fname)).status).toBe(401);
    expect((await request(app).get('/api/v1/chat/files/' + fname + '?t=forged.sig')).status).toBe(401);
    expect((await request(app).get('/api/v1/chat/files/' + fname + '?t=' + signMedia(fname, session.sessionId))).status).toBe(200);
    expect((await request(app).get('/api/v1/chat/files/' + fname).set('Authorization', 'Bearer ' + session.token)).status).toBe(200);
    expect((await request(app).get('/api/v1/chat/files/' + fname + '?t=' + signMedia('other.txt', session.sessionId))).status).toBe(401);

    revokeTestSession(session.token);
    expect((await request(app).get('/api/v1/chat/files/' + fname + '?t=' + signMedia(fname, session.sessionId))).status).toBe(401);
    expect((await request(app).get('/api/v1/chat/files/' + fname).set('Authorization', 'Bearer ' + session.token)).status).toBe(401);
  });

  it('封禁用户的媒体票据也不能使用', async () => {
    const app = createApp();
    const fname = 'chat_media_banned_' + Date.now() + '.txt';
    const abs = path.join(CHAT_UPLOAD_DIR, fname);
    fs.writeFileSync(abs, 'hello');
    track(abs);
    const session = issueTestSession(1, 'user', { banned: true });
    const res = await request(app).get('/api/v1/chat/files/' + fname + '?t=' + signMedia(fname, session.sessionId));
    expect(res.status).toBe(401);
  });

  it('GET /issues/images/:name 支持 Bearer 与有效 ticket', async () => {
    const app = createApp();
    const fname = 'issue_mediatoken_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) + '.png';
    const abs = path.join(ISSUE_UPLOAD_DIR, fname);
    fs.writeFileSync(abs, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    track(abs);
    const session = issueTestSession(1);

    expect((await request(app).get('/api/v1/issues/images/' + fname)).status).toBe(401);
    expect((await request(app).get('/api/v1/issues/images/' + fname + '?t=' + signMedia(fname, session.sessionId))).status).toBe(200);
    expect((await request(app).get('/api/v1/issues/images/' + fname).set('Authorization', 'Bearer ' + issueTestToken(1))).status).toBe(200);
  });

  it('ticket 通过后仍保留路径穿越防护', async () => {
    const app = createApp();
    const session = issueTestSession(1);
    const t = signMedia('..%2F..%2Fetc%2Fpasswd', session.sessionId);
    const res = await request(app).get('/api/v1/chat/files/..%2F..%2Fetc%2Fpasswd?t=' + t);
    expect([400, 401, 404]).toContain(res.status);
  });
});
