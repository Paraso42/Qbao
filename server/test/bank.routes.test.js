'use strict';

const request = require('supertest');
const { installFakePool, issueTestToken } = require('./helpers');
const { createApp } = require('../app');

const app = createApp();

function baseMatchers(extra) {
  return [
    [/SELECT initialized_at FROM user_bank_meta WHERE user_id = \$1/, async () => ({ rows: [{ initialized_at: new Date() }] })],
    ...(extra || []),
  ];
}

describe('题库 API（/api/v1/bank）', () => {
  let token;
  beforeEach(() => {
    process.env.JWT_SECRET = 'test-secret-0123456789';
    token = issueTestToken(1, 'user');
  });

  it('未登录访问题库 → 401', async () => {
    installFakePool(baseMatchers());
    const res = await request(app).get('/api/v1/bank/overview');
    expect(res.status).toBe(401);
  });

  it('概览返回版本、容量和分章计数', async () => {
    installFakePool(baseMatchers([
      [/SELECT rev, initialized_at, updated_at FROM user_bank_meta/, async () => ({ rows: [{ rev: 7, initialized_at: new Date(), updated_at: new Date() }] })],
      [/AS question_count/, async () => ({ rows: [{ question_count: 3, question_bytes: 1000, answer_bytes: 20, round_count: 2, round_bytes: 30 }] })],
      [/GROUP BY chapter_id ORDER BY chapter_id/, async () => ({ rows: [{ chapter_id: 'c1', questions: 3, rounds: 2 }] })],
    ]));
    const res = await request(app).get('/api/v1/bank/overview').set('Authorization', 'Bearer ' + token);
    expect(res.status).toBe(200);
    expect(res.body.rev).toBe(7);
    expect(res.body.questionCount).toBe(3);
    expect(res.body.usedBytes).toBe(1050);
    expect(res.body.chapters).toEqual([{ chapterId: 'c1', questionCount: 3, roundCount: 2 }]);
    expect(res.body.limits.maxQuestions).toBeGreaterThan(2000);
  });

  it('分页读取题目，下一页游标存在且不返回多余项', async () => {
    let queryParams = null;
    installFakePool(baseMatchers([
      [/FROM user_bank_questions\s+WHERE user_id = \$1 AND chapter_id = \$2/, async (sql, params) => {
        queryParams = params;
        return { rows: [
          { id: 11, qid: 'q1', chapter_id: 'c1', sort_order: 0, payload: { question: '一' }, answer: 1, version: 2, deleted_at: null },
          { id: 12, qid: 'q2', chapter_id: 'c1', sort_order: 0, payload: { question: '二' }, answer: 0, version: 2, deleted_at: null },
        ] };
      }],
    ]));
    const res = await request(app)
      .get('/api/v1/bank/chapters/c1/questions?limit=1')
      .set('Authorization', 'Bearer ' + token);
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].qid).toBe('q1');
    expect(res.body.nextCursor).toBeTruthy();
    // 游标必须能编码出真实行 id（之前 SELECT 漏了 id 会让分页原地重复）。
    const decoded = JSON.parse(Buffer.from(res.body.nextCursor, 'base64url').toString('utf8'));
    expect(decoded).toEqual(['0', '11']);
    expect(queryParams[2]).toBe(2); // limit + 1
  });

  it('增量变更包含墓碑但清空大字段', async () => {
    installFakePool(baseMatchers([
      [/SELECT rev, initialized_at, updated_at FROM user_bank_meta/, async () => ({ rows: [{ rev: 4, updated_at: new Date() }] })],
      [/FROM user_bank_questions\s+WHERE user_id = \$1 AND version > \$2/, async () => ({ rows: [
        { id: 1, qid: 'q1', chapter_id: 'c1', sort_order: 0, payload: {}, answer: null, version: 4, deleted_at: new Date() },
      ] })],
      [/FROM user_bank_rounds\s+WHERE user_id = \$1 AND version > \$2/, async () => ({ rows: [
        { id: 2, rid: 'r1', chapter_id: 'c1', sort_order: 0, question_ids: [], user_answers: [], current_idx: 0, meta: {}, version: 4, deleted_at: new Date() },
      ] })],
    ]));
    const res = await request(app)
      .get('/api/v1/bank/changes?since=1')
      .set('Authorization', 'Bearer ' + token);
    expect(res.status).toBe(200);
    expect(res.body.reset).toBe(false);
    expect(res.body.questions[0].deleted).toBe(true);
    expect(res.body.questions[0].payload).toEqual({});
    expect(res.body.rounds[0].deleted).toBe(true);
    expect(res.body.rounds[0].questionIds).toEqual([]);
  });

  it('baseRev 冲突 → 409 携带当前版本', async () => {
    installFakePool(baseMatchers([
      [/SELECT rev FROM user_bank_meta WHERE user_id = \$1 FOR UPDATE/, async () => ({ rows: [{ rev: 5 }] })],
    ]));
    const res = await request(app)
      .post('/api/v1/bank/sync')
      .set('Authorization', 'Bearer ' + token)
      .send({ baseRev: 3, ops: [{ type: 'question.delete', qid: 'q1' }] });
    expect(res.status).toBe(409);
    expect(res.body.current.rev).toBe(5);
  });

  it('空操作批次不推进题库版本', async () => {
    installFakePool(baseMatchers([
      [/SELECT rev FROM user_bank_meta WHERE user_id = \$1 FOR UPDATE/, async () => ({ rows: [{ rev: 5 }] })],
    ]));
    const res = await request(app)
      .post('/api/v1/bank/sync')
      .set('Authorization', 'Bearer ' + token)
      .send({ baseRev: 5, ops: [] });
    expect(res.status).toBe(200);
    expect(res.body.rev).toBe(5);
    expect(res.body.applied).toBe(0);
  });

  it('非法操作/超大批次在进入数据库前被拒绝', async () => {
    installFakePool(baseMatchers());
    const bad = await request(app)
      .post('/api/v1/bank/sync')
      .set('Authorization', 'Bearer ' + token)
      .send({ baseRev: 1, ops: [{ type: 'question.upsert', qid: 'contains space', chapterId: 'c1', payload: {} }] });
    expect(bad.status).toBe(422);

    const many = await request(app)
      .post('/api/v1/bank/sync')
      .set('Authorization', 'Bearer ' + token)
      .send({ baseRev: 1, ops: Array.from({ length: 501 }, (_, i) => ({ type: 'question.delete', qid: 'q' + i })) });
    expect(many.status).toBe(422);
  });
});

describe('账号状态 API（/api/v1/account）', () => {
  let token;
  beforeEach(() => {
    process.env.JWT_SECRET = 'test-secret-0123456789';
    token = issueTestToken(2, 'user');
  });

  it('账号 PUT 携带题库字段 → 422 并指向 /bank', async () => {
    installFakePool(baseMatchers());
    const res = await request(app)
      .put('/api/v1/account')
      .set('Authorization', 'Bearer ' + token)
      .send({ state_json: { chapters: { c1: { name: '章', questions: [] } } }, rev: 1 });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('BANK_FIELDS_IN_ACCOUNT');
  });

  it('账号 PUT 携带导入备份也视为题库字段', async () => {
    installFakePool(baseMatchers());
    const res = await request(app)
      .put('/api/v1/account')
      .set('Authorization', 'Bearer ' + token)
      .send({ state_json: { chapters: { c1: { name: '章', importBackups: [{ questions: [] }] } } }, rev: 1 });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('BANK_FIELDS_IN_ACCOUNT');
  });

  it('GET /account 对已存题库字段和流式任务引用做防御性剥离', async () => {
    installFakePool(baseMatchers([
      [/INSERT INTO user_account_state[\s\S]*ON CONFLICT \(user_id\) DO NOTHING/, async () => ({ rows: [] })],
      [/SELECT state_json, synced_at, rev FROM user_account_state/, async () => ({ rows: [{
        state_json: {
          chapters: { c1: { name: '章', questions: [{ q: 1 }], quizSets: [], importBackups: [] } },
          aiTaskQueue: [{ id: 't1', streamSetRef: { questions: [{ q: 1 }] } }],
        },
        synced_at: new Date(), rev: 3,
      }] })],
    ]));
    const res = await request(app).get('/api/v1/account').set('Authorization', 'Bearer ' + token);
    expect(res.status).toBe(200);
    expect(res.body.state_json.chapters.c1.name).toBe('章');
    expect(res.body.state_json.chapters.c1.questions).toBeUndefined();
    expect(res.body.state_json.chapters.c1.quizSets).toBeUndefined();
    expect(res.body.state_json.chapters.c1.importBackups).toBeUndefined();
    expect(res.body.state_json.aiTaskQueue[0].streamSetRef).toBeUndefined();
    expect(res.body.state_json.aiTaskQueue[0].id).toBe('t1');
  });

  it('GET /account 返回非题库状态与独立版本号', async () => {
    installFakePool(baseMatchers([
      [/INSERT INTO user_account_state[\s\S]*ON CONFLICT \(user_id\) DO NOTHING/, async () => ({ rows: [] })],
      [/SELECT state_json, synced_at, rev FROM user_account_state/, async () => ({ rows: [{ state_json: { subjects: {} }, synced_at: new Date(), rev: 9 }] })],
    ]));
    const res = await request(app).get('/api/v1/account').set('Authorization', 'Bearer ' + token);
    expect(res.status).toBe(200);
    expect(res.body.rev).toBe(9);
    expect(res.body.state_json).toEqual({ subjects: {} });
  });
});
