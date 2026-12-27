'use strict';

const request = require('supertest');
const { installFakePool, issueTestToken: signToken } = require('./helpers');
const { createApp } = require('../app');

describe('quiz 路由校验与错误', () => {
  const app = createApp();
  let token;

  beforeEach(() => {
    process.env.JWT_SECRET = 'test-secret-0123456789';
    token = signToken(1, 'user');
    installFakePool([]);
  });

  it('提交会话缺 chapterId → 422', async () => {
    const res = await request(app)
      .post('/api/v1/quiz/session')
      .set('Authorization', 'Bearer ' + token)
      .send({ questions: [] });
    expect(res.status).toBe(422);
    expect(res.body.error).toContain('chapterId');
  });

  it('非法 status → 422', async () => {
    const res = await request(app)
      .post('/api/v1/quiz/session')
      .set('Authorization', 'Bearer ' + token)
      .send({ chapterId: 'ch1', status: 'done' });
    expect(res.status).toBe(422);
    expect(res.body.error).toContain('status');
  });

  it('列表 status 参数非法 → 422', async () => {
    const res = await request(app)
      .get('/api/v1/quiz/sessions?status=done')
      .set('Authorization', 'Bearer ' + token);
    expect(res.status).toBe(422);
  });

  it('会话 id 非数字 → 422', async () => {
    const res = await request(app)
      .get('/api/v1/quiz/session/abc')
      .set('Authorization', 'Bearer ' + token);
    expect(res.status).toBe(422);
    expect(res.body.error).toContain('id');
  });

  it('会话不存在 → 404', async () => {
    const res = await request(app)
      .get('/api/v1/quiz/session/123')
      .set('Authorization', 'Bearer ' + token);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('会话不存在');
  });

  it('携带旧轮 roundId 的延迟同步 → 409，不得覆盖新轮会话', async () => {
    installFakePool([
      [/SELECT round_id FROM answer_sessions WHERE user_id = \$1 AND chapter_id = \$2/, () => ({ rows: [{ round_id: 'r_new' }] })],
    ]);
    const res = await request(app)
      .post('/api/v1/quiz/session')
      .set('Authorization', 'Bearer ' + token)
      .send({ chapterId: 'ch1', roundId: 'r_old', status: 'in_progress', questions: [{ id: 'q1' }], userAnswers: [0] });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('答题会话已切换到新的一轮');
  })

  it('携带当前轮 roundId 的同步正常写入', async () => {
    installFakePool([
      [/SELECT round_id FROM answer_sessions WHERE user_id = \$1 AND chapter_id = \$2/, () => ({ rows: [{ round_id: 'r_now' }] })],
      [/SELECT id, status FROM answer_sessions WHERE user_id = \$1 AND chapter_id = \$2 AND status = 'completed'/, () => ({ rows: [] })],
      [/INSERT INTO answer_sessions/, () => ({ rows: [{
        id: 8, chapter_id: 'ch1', subject_id: 's1', session_name: '章节 1',
        questions: [{ id: 'q1' }], user_answers: [0], stats: {}, status: 'in_progress',
        round_id: 'r_now', created_at: new Date(), updated_at: new Date(),
      }] })],
    ]);
    const res = await request(app)
      .post('/api/v1/quiz/session')
      .set('Authorization', 'Bearer ' + token)
      .send({ chapterId: 'ch1', roundId: 'r_now', status: 'in_progress', questions: [{ id: 'q1' }], userAnswers: [0] });
    expect(res.status).toBe(200);
    expect(res.body.session.roundId).toBe('r_now');
  })

  it('completed → in_progress 开始新一轮时清空上一轮积分快照', async () => {
    let updateCall = null;
    installFakePool([
      [/SELECT id, status FROM answer_sessions WHERE user_id = \$1 AND chapter_id = \$2 AND status = 'completed'/, () => ({ rows: [{ id: 9, status: 'completed' }] })],
      [/UPDATE answer_sessions SET status = 'in_progress'/, (sql, params) => { updateCall = { sql, params }; return { rows: [] }; }],
      [/SELECT \* FROM answer_sessions WHERE id = \$1/, () => ({ rows: [{
        id: 9, chapter_id: 'ch1', subject_id: 's1', session_name: '章节 1',
        questions: [{ id: 'q1' }], user_answers: [], stats: {}, status: 'in_progress',
        created_at: new Date(), updated_at: new Date(),
      }] })],
    ]);

    const res = await request(app)
      .post('/api/v1/quiz/session')
      .set('Authorization', 'Bearer ' + token)
      .send({ chapterId: 'ch1', status: 'in_progress', questions: [{ id: 'q1' }], userAnswers: [] });

    expect(res.status).toBe(200);
    expect(updateCall).not.toBeNull();
    expect(updateCall.sql).toContain('points_awarded_stats = NULL');
    expect(updateCall.params[0]).toBe('');
    expect(res.body.session.status).toBe('in_progress');
  });
});
