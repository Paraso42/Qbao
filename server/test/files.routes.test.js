'use strict';

const request = require('supertest');
const fs = require('fs');
const path = require('path');
const { installFakePool, issueTestToken: signToken } = require('./helpers');
const { createApp } = require('../app');
const { pool } = require('../src/db');

describe('files 路由参数校验', () => {
  const app = createApp();
  let token;

  beforeEach(() => {
    process.env.JWT_SECRET = 'test-secret-0123456789';
    token = signToken(1, 'user');
    installFakePool([]);
  });

  it('删除文件 id 非数字 → 422', async () => {
    const res = await request(app)
      .delete('/api/v1/files/abc')
      .set('Authorization', 'Bearer ' + token);

    expect(res.status).toBe(422);
  });

  it('分配文件缺少 chapterId → 422', async () => {
    const res = await request(app)
      .post('/api/v1/files/123/assign')
      .set('Authorization', 'Bearer ' + token)
      .send({});

    expect(res.status).toBe(422);
    expect(res.body.error).toContain('chapterId');
  });

  it('列表 pool 参数非法 → 422', async () => {
    const res = await request(app)
      .get('/api/v1/files?pool=yes')
      .set('Authorization', 'Bearer ' + token);

    expect(res.status).toBe(422);
  });

  it('文件列表返回每个文件的全部章节关联', async () => {
    installFakePool([
      [/SELECT is_banned FROM users/, async () => ({ rows: [] })],
      [/SELECT f\.\*,/, async () => ({
        rows: [{
          id: 5, original_name: 'a.pdf', stored_name: 'x.pdf', file_size: 10, mime_type: 'application/pdf',
          chapter_id: 'ch2', chapter_ids: ['ch1', 'ch2'], in_pool: false,
          pool_expires_at: '2026-12-28T00:00:00.000Z', points_extended: 0, created_at: '2026-12-21T00:00:00.000Z',
        }],
      })],
    ]);
    const res = await request(app)
      .get('/api/v1/files?pool=false')
      .set('Authorization', 'Bearer ' + token);
    expect(res.status).toBe(200);
    expect(res.body.files[0].chapterIds).toEqual(['ch1', 'ch2']);
  });

  it('只解除一个章节关联，其他关联保留', async () => {
    let updateSql = '';
    installFakePool([
      [/SELECT is_banned FROM users/, async () => ({ rows: [] })],
      [/SELECT id FROM user_files WHERE id = \$1 AND user_id = \$2 FOR UPDATE/, async () => ({ rows: [{ id: 5 }] })],
      [/DELETE FROM user_files_chapters/, async () => ({ rows: [{ id: 1 }] })],
      [/SELECT chapter_id FROM user_files_chapters/, async () => ({ rows: [{ chapter_id: 'ch2' }] })],
      [/UPDATE user_files/, async (sql) => {
        updateSql = sql;
        return {
          rows: [{
            id: 5, original_name: 'a.pdf', stored_name: 'x.pdf', file_size: 10, mime_type: 'application/pdf',
            chapter_id: 'ch2', in_pool: false, pool_expires_at: null, points_extended: 0, created_at: null,
          }],
        };
      }],
    ]);
    const res = await request(app)
      .delete('/api/v1/files/5/chapters/ch1')
      .set('Authorization', 'Bearer ' + token);
    expect(res.status).toBe(200);
    expect(res.body.file.chapterIds).toEqual(['ch2']);
    expect(res.body.file.chapterId).toBe('ch2');
    // 回归：列是 VARCHAR(64)，同一 $1 一处 varchar、一处 text 会让真实 PostgreSQL 报 42P08。
    expect(updateSql).not.toMatch(/\$1::text/)
    expect(updateSql.match(/\$1::varchar\(64\)/g)).toHaveLength(2)
  });

  it('解除最后一个章节关联时清空 chapter_id 并回到文件池（参数类型一致）', async () => {
    let updateParams;
    installFakePool([
      [/SELECT is_banned FROM users/, async () => ({ rows: [] })],
      [/SELECT id FROM user_files WHERE id = \$1 AND user_id = \$2 FOR UPDATE/, async () => ({ rows: [{ id: 5 }] })],
      [/DELETE FROM user_files_chapters/, async () => ({ rows: [{ id: 1 }] })],
      [/SELECT chapter_id FROM user_files_chapters/, async () => ({ rows: [] })],
      [/UPDATE user_files/, async (_sql, params) => {
        updateParams = params;
        return {
          rows: [{
            id: 5, original_name: 'a.pdf', stored_name: 'x.pdf', file_size: 10, mime_type: 'application/pdf',
            chapter_id: null, in_pool: true, pool_expires_at: null, points_extended: 0, created_at: null,
          }],
        };
      }],
    ]);
    const res = await request(app)
      .delete('/api/v1/files/5/chapters/ch1')
      .set('Authorization', 'Bearer ' + token);
    expect(res.status).toBe(200);
    expect(updateParams).toEqual([null, 5, 1]);
    expect(res.body.file.chapterIds).toEqual([]);
    expect(res.body.file.chapterId).toBeNull();
    expect(res.body.file.inPool).toBe(true);
  });

  it('章节与文件没有关联 → 404，不修改文件', async () => {
    installFakePool([
      [/SELECT is_banned FROM users/, async () => ({ rows: [] })],
      [/SELECT id FROM user_files WHERE id = \$1 AND user_id = \$2 FOR UPDATE/, async () => ({ rows: [{ id: 5 }] })],
      [/DELETE FROM user_files_chapters/, async () => ({ rows: [] })],
    ]);
    const res = await request(app)
      .delete('/api/v1/files/5/chapters/none')
      .set('Authorization', 'Bearer ' + token);
    expect(res.status).toBe(404);
  });

  it('文件池用量接口返回账号级已用/上限/剩余空间', async () => {
    installFakePool([
      [/SELECT is_banned FROM users/, async () => ({ rows: [] })],
      [/SELECT COALESCE\(SUM\(file_size\), 0\)/, async () => ({ rows: [{ used_bytes: 1048576, file_count: 3 }] })],
    ]);
    const res = await request(app)
      .get('/api/v1/files/usage')
      .set('Authorization', 'Bearer ' + token);
    expect(res.status).toBe(200);
    expect(res.body.usedBytes).toBe(1048576);
    expect(res.body.fileCount).toBe(3);
    expect(res.body.limitBytes).toBe(500 * 1024 * 1024);
    expect(res.body.remainingBytes).toBe(500 * 1024 * 1024 - 1048576);
  });

  it('上传后的真实大小超出账号配额 → 413，且不写数据库、清理临时文件', async () => {
    let insertCalls = 0;
    installFakePool([
      [/SELECT is_banned FROM users/, async () => ({ rows: [] })],
      [/SELECT COALESCE\(SUM\(file_size\), 0\)/, async () => ({ rows: [{ used_bytes: 499 * 1024 * 1024, file_count: 1 }] })],
      [/INSERT INTO user_files/, async () => { insertCalls++; return { rows: [] } }],
    ]);
    const dir = path.join(__dirname, '..', 'uploads', 'pool', '1');
    const before = fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
    const res = await request(app)
      .post('/api/v1/files/upload')
      .set('Authorization', 'Bearer ' + token)
      .attach('file', Buffer.alloc(2 * 1024 * 1024), 'oversize.pdf');
    expect(res.status).toBe(413);
    expect(insertCalls).toBe(0);
    const after = fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
    expect(after).toEqual(before);
  });

  it('取得数据库连接失败时也会删除已落盘的临时文件', async () => {
    installFakePool([[/SELECT is_banned FROM users/, async () => ({ rows: [] })]]);
    const dir = path.join(__dirname, '..', 'uploads', 'pool', '1');
    const before = fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
    const origConnect = pool.connect;
    pool.connect = async () => { throw new Error('connect failed') };
    try {
      const res = await request(app)
        .post('/api/v1/files/upload')
        .set('Authorization', 'Bearer ' + token)
        .attach('file', Buffer.alloc(1024), 'connect-fail.pdf');
      expect(res.status).toBe(500);
      const after = fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
      expect(after).toEqual(before);
    } finally {
      pool.connect = origConnect;
    }
  });
});
