'use strict';

const request = require('supertest');
const { installFakePool, issueTestToken: signToken } = require('./helpers');
const { createApp } = require('../app');

describe('data 同步（rev 乐观锁）', () => {
  const app = createApp();
  let token;
  let cloud; // 模拟云端行 { state_json, synced_at, rev }
  let patchInsertConflict;

  beforeEach(() => {
    process.env.JWT_SECRET = 'test-secret-0123456789';
    token = signToken(1, 'user');
    cloud = { state_json: { banks: [{ id: 'b1', name: '旧' }] }, synced_at: new Date().toISOString(), rev: 5 };
    patchInsertConflict = false;
    installFakePool([
      [/SELECT state_json, synced_at, rev FROM user_data/, async () => ({ rows: cloud ? [cloud] : [] })],
      [/SELECT rev, synced_at FROM user_data/, async () => ({ rows: cloud ? [{ rev: cloud.rev, synced_at: cloud.synced_at }] : [] })],
      [/SELECT is_banned FROM users/, async () => ({ rows: [] })],
      [/UPDATE user_data SET state_json = \$2, rev = rev \+ 1.*RETURNING rev/, async (sql, params) => {
        if (cloud && params[2] === cloud.rev) {
          cloud.rev += 1;
          return { rows: [{ rev: cloud.rev }] };
        }
        return { rows: [] };
      }],
      // PUT rev=1 的 upsert：无行插入；已有 rev=1 则更新；其他版本不命中。
      [/INSERT INTO user_data \(user_id, state_json, rev\)[\s\S]*ON CONFLICT \(user_id\) DO UPDATE/, async (sql, params) => {
        if (!cloud) {
          cloud = { state_json: params[1], synced_at: new Date().toISOString(), rev: 1 };
          return { rows: [{ rev: 1 }] };
        }
        if (cloud.rev === 1) {
          cloud.state_json = params[1];
          cloud.rev = 2;
          return { rows: [{ rev: 2 }] };
        }
        return { rows: [] };
      }],
      [/INSERT INTO user_data \(user_id, state_json\) VALUES/, async (sql, params) => {
        // T13: 服务器已有行 → ON CONFLICT DO NOTHING 返回空；无行 → 首写成功 rev=1
        if (cloud) return { rows: [] };
        cloud = { state_json: params[1], synced_at: new Date().toISOString(), rev: 1 };
        return { rows: [{ rev: 1 }] };
      }],
      [/INSERT INTO user_data \(user_id, state_json, rev\)/, async (sql, params) => {
        // PATCH 首写：模拟并发插入失败后，另一请求的行已出现
        if (patchInsertConflict) {
          patchInsertConflict = false;
          cloud = { state_json: { other: true }, synced_at: new Date().toISOString(), rev: 1 };
          return { rows: [] };
        }
        if (cloud) return { rows: [] };
        cloud = { state_json: params[1], synced_at: new Date().toISOString(), rev: 1 };
        return { rows: [{ rev: 1 }] };
      }],
    ]);
  });

  it('未登录 → 401', async () => {
    const res = await request(app).get('/api/v1/data');
    expect(res.status).toBe(401);
  });

  it('无云端数据 → 默认空状态 rev=1', async () => {
    cloud = null;
    const res = await request(app).get('/api/v1/data').set('Authorization', 'Bearer ' + token);
    expect(res.status).toBe(200);
    expect(res.body.state_json).toEqual({});
    expect(res.body.rev).toBe(1);
  });

  it('GET /data/rev 返回轻量版本号', async () => {
    const res = await request(app).get('/api/v1/data/rev').set('Authorization', 'Bearer ' + token);
    expect(res.status).toBe(200);
    expect(res.body.rev).toBe(5);
    expect(res.body.synced_at).toBeTruthy();
    expect(res.body.state_json).toBeUndefined();
  });

  it('GET /data/rev 无数据 → rev=1', async () => {
    cloud = null;
    const res = await request(app).get('/api/v1/data/rev').set('Authorization', 'Bearer ' + token);
    expect(res.status).toBe(200);
    expect(res.body.rev).toBe(1);
  });

  it('rev 匹配 → 更新成功并自增', async () => {
    const res = await request(app)
      .put('/api/v1/data')
      .set('Authorization', 'Bearer ' + token)
      .send({ state_json: { banks: [] }, rev: 5 });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.rev).toBe(6);
  });

  it('rev 冲突 → 409 携带 current 快照', async () => {
    const res = await request(app)
      .put('/api/v1/data')
      .set('Authorization', 'Bearer ' + token)
      .send({ state_json: { banks: [] }, rev: 3 });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('数据版本冲突');
    expect(res.body.current.rev).toBe(5);
  });

  it('不带 rev 且服务器已有数据 → 409（T13 无 rev 保护）', async () => {
    const res = await request(app)
      .put('/api/v1/data')
      .set('Authorization', 'Bearer ' + token)
      .send({ state_json: { banks: [] } });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('rev');
    expect(res.body.current.rev).toBe(5);
  });

  it('不带 rev 且服务器无数据（首写）→ 允许插入 rev=1', async () => {
    cloud = null;
    const res = await request(app)
      .put('/api/v1/data')
      .set('Authorization', 'Bearer ' + token)
      .send({ state_json: { banks: [] } });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.rev).toBe(1);
  });

  it('缺少 state_json → 422（先有会话再校验参数）', async () => {
    const res = await request(app)
      .put('/api/v1/data')
      .set('Authorization', 'Bearer ' + token)
      .send({ rev: 1 });
    expect(res.status).toBe(422);
    expect(res.body.error).toContain('state_json');
  });

  it('PATCH 缺 section → 422', async () => {
    const res = await request(app)
      .patch('/api/v1/data/section')
      .set('Authorization', 'Bearer ' + token)
      .send({ data: { a: 1 } });
    expect(res.status).toBe(422);
    expect(res.body.error).toContain('section');
  });

  it('PATCH rev 匹配 → 部分更新成功', async () => {
    const res = await request(app)
      .patch('/api/v1/data/section')
      .set('Authorization', 'Bearer ' + token)
      .send({ section: 'settings', data: { theme: 'dark' }, rev: 5 });
    expect(res.status).toBe(200);
    expect(res.body.rev).toBe(6);
  });

  it('PATCH rev 冲突 → 409', async () => {
    const res = await request(app)
      .patch('/api/v1/data/section')
      .set('Authorization', 'Bearer ' + token)
      .send({ section: 'settings', data: { theme: 'dark' }, rev: 2 });
    expect(res.status).toBe(409);
    expect(res.body.current.rev).toBe(5);
  });

  it('PUT rev=1 且无云端行 → 首写成功 rev=1', async () => {
    cloud = null;
    const res = await request(app)
      .put('/api/v1/data')
      .set('Authorization', 'Bearer ' + token)
      .send({ state_json: { fresh: true }, rev: 1 });
    expect(res.status).toBe(200);
    expect(res.body.rev).toBe(1);
    expect(cloud.rev).toBe(1);
  });

  it('PUT rev=1 且云端已是 rev=1 → 条件更新为 rev=2', async () => {
    cloud = { state_json: { old: true }, synced_at: new Date().toISOString(), rev: 1 };
    const res = await request(app)
      .put('/api/v1/data')
      .set('Authorization', 'Bearer ' + token)
      .send({ state_json: { newer: true }, rev: 1 });
    expect(res.status).toBe(200);
    expect(res.body.rev).toBe(2);
    expect(cloud.state_json).toEqual({ newer: true });
  });

  it('PUT rev=1 但云端已是 rev=5 → 409，不得覆盖或假报成功', async () => {
    const res = await request(app)
      .put('/api/v1/data')
      .set('Authorization', 'Bearer ' + token)
      .send({ state_json: { newer: true }, rev: 1 });
    expect(res.status).toBe(409);
    expect(res.body.current.rev).toBe(5);
  });

  it('PUT rev>1 且无云端行 → 409（虚拟版本只有 rev=1）', async () => {
    cloud = null;
    const res = await request(app)
      .put('/api/v1/data')
      .set('Authorization', 'Bearer ' + token)
      .send({ state_json: { newer: true }, rev: 2 });
    expect(res.status).toBe(409);
    expect(res.body.current.rev).toBe(1);
  });

  it('PATCH 无云端行且不带 rev → 首写 rev=1', async () => {
    cloud = null;
    const res = await request(app)
      .patch('/api/v1/data/section')
      .set('Authorization', 'Bearer ' + token)
      .send({ section: 'settings', data: { theme: 'dark' } });
    expect(res.status).toBe(200);
    expect(res.body.rev).toBe(1);
    expect(cloud.state_json.settings).toEqual({ theme: 'dark' });
  });

  it('PATCH 无云端行且 rev=1 → 首写 rev=1', async () => {
    cloud = null;
    const res = await request(app)
      .patch('/api/v1/data/section')
      .set('Authorization', 'Bearer ' + token)
      .send({ section: 'settings', data: { theme: 'dark' }, rev: 1 });
    expect(res.status).toBe(200);
    expect(res.body.rev).toBe(1);
  });

  it('PATCH 无云端行但带 rev=2 → 409（虚拟版本不匹配）', async () => {
    cloud = null;
    const res = await request(app)
      .patch('/api/v1/data/section')
      .set('Authorization', 'Bearer ' + token)
      .send({ section: 'settings', data: { theme: 'dark' }, rev: 2 });
    expect(res.status).toBe(409);
    expect(res.body.current.rev).toBe(1);
    expect(cloud).toBeNull();
  });

  it('PATCH 并发首写失败 → 409 携带当前快照，不得假报 rev=1 成功', async () => {
    cloud = null;
    patchInsertConflict = true;
    const res = await request(app)
      .patch('/api/v1/data/section')
      .set('Authorization', 'Bearer ' + token)
      .send({ section: 'settings', data: { theme: 'dark' } });
    expect(res.status).toBe(409);
    expect(res.body.current.rev).toBe(1);
    expect(res.body.current.state_json).toEqual({ other: true });
  });
});