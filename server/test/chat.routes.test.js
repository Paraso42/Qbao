'use strict';

const request = require('supertest');
const { installFakePool, issueTestToken: signToken } = require('./helpers');
const { createApp } = require('../app');

describe('chat 路由治理', () => {
  const app = createApp();
  let token;

  beforeEach(() => {
    process.env.JWT_SECRET = 'test-secret-0123456789';
    token = signToken(1, 'user');
    installFakePool([[/SELECT is_banned FROM users/, async () => ({ rows: [] })]]);
  });

  it('创建会话类型非法 → 422', async () => {
    const res = await request(app)
      .post('/api/v1/chat/rooms')
      .set('Authorization', 'Bearer ' + token)
      .send({ type: 'secret' });

    expect(res.status).toBe(422);
  });

  it('发送消息 msg_type 非法 → 422', async () => {
    const res = await request(app)
      .post('/api/v1/chat/rooms/1/messages')
      .set('Authorization', 'Bearer ' + token)
      .send({ msg_type: 'bad' });

    expect(res.status).toBe(422);
  });

  it('非房间成员不能修改 quiz_data → 403', async () => {
    installFakePool([
      [/SELECT is_banned FROM users/, async () => ({ rows: [] })],
      [/SELECT room_id, msg_type, quiz_data FROM chat_messages WHERE id = \$1/, async () => ({ rows: [{ room_id: 1, msg_type: 'quiz_share' }] })],
      [/SELECT 1 FROM chat_room_members WHERE room_id = \$1 AND user_id = \$2/, async () => ({ rows: [] })],
    ]);

    const res = await request(app)
      .post('/api/v1/chat/messages/1/update-quiz')
      .set('Authorization', 'Bearer ' + token)
      .send({ quiz_data: { questions: [] } });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('无权修改此消息');
  });

  it('用户搜索里的 LIKE 通配符按字面处理', async () => {
    let captured = null;
    installFakePool([
      [/SELECT is_banned FROM users/, async () => ({ rows: [] })],
      [/FROM users[\s\S]+username ILIKE/, async (sql, params) => {
        captured = { sql, params };
        return { rows: [] };
      }],
    ]);

    const res = await request(app)
      .get('/api/v1/chat/users/search')
      .query({ q: '%_!' })
      .set('Authorization', 'Bearer ' + token);

    expect(res.status).toBe(200);
    expect(captured).toBeTruthy();
    expect(captured.params[1]).toBe('%!%!_!!%');
    expect(captured.sql).toContain("ESCAPE '!'");
  });

  it('群成员不能邀请非好友或不存在用户 → 422', async () => {
    const inserted = [];
    installFakePool([
      [/SELECT is_banned FROM users/, async () => ({ rows: [] })],
      [/SELECT \* FROM chat_rooms WHERE id = \$1 AND type = 'group'/, async () => ({ rows: [{ id: 1, type: 'group' }] })],
      [/SELECT 1 FROM chat_room_members WHERE room_id = \$1 AND user_id = \$2/, async () => ({ rows: [{ '?column?': 1 }] })],
      [/SELECT display_name FROM users WHERE id = \$1/, async () => ({ rows: [{ display_name: '甲' }] })],
      [/SELECT user_id FROM chat_room_members WHERE room_id = \$1 AND user_id = ANY/, async () => ({ rows: [] })],
      [/FROM users u\s+JOIN friendships f/, async () => ({ rows: [] })],
      [/INSERT INTO chat_room_members/, async (sql, params) => { inserted.push({ sql, params }); return { rows: [], rowCount: 1 }; }],
    ]);

    const res = await request(app)
      .post('/api/v1/chat/rooms/1/add-members')
      .set('Authorization', 'Bearer ' + token)
      .send({ userIds: [2, 999999999] });

    expect(res.status).toBe(422);
    expect(res.body.error).toBe('只能邀请好友加入群聊');
    expect(inserted).toHaveLength(0);
  });

  it('删除好友会清理双方直聊，不留单人会话', async () => {
    const deletedRooms = [];
    let removedOneSidedMember = false;
    installFakePool([
      [/SELECT is_banned FROM users/, async () => ({ rows: [] })],
      [/SELECT \* FROM friendships WHERE/, async () => ({ rows: [{ id: 9 }] })],
      [/SELECT cr.id AS room_id/, async () => ({ rows: [{ room_id: 7 }, { room_id: 8 }] })],
      [/DELETE FROM friendships WHERE/, async () => ({ rows: [], rowCount: 1 })],
      [/DELETE FROM chat_room_members/, async () => { removedOneSidedMember = true; return { rows: [], rowCount: 1 }; }],
      [/DELETE FROM chat_rooms WHERE id = ANY/, async (sql, params) => {
        deletedRooms.push(params[0]);
        return { rows: [], rowCount: params[0].length };
      }],
    ]);

    const res = await request(app)
      .delete('/api/v1/chat/friends/2')
      .set('Authorization', 'Bearer ' + token);

    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(true);
    expect(deletedRooms).toEqual([[7, 8]]);
    expect(removedOneSidedMember).toBe(false);
  });

  const packQuizData = {
    title: '期末冲刺',
    questions: [
      { question: '1+1=?', type: 'single', options: ['1', '2'], answer: 1 },
      { question: '地球是圆的', type: 'judge', options: ['正确', '错误'], answer: 0 },
    ],
  };

  it('题包消息不允许整体覆盖 quiz_data → 422', async () => {
    installFakePool([
      [/SELECT room_id, msg_type, quiz_data FROM chat_messages WHERE id = \$1/, async () => ({ rows: [{ room_id: 1, msg_type: 'quiz_pack', quiz_data: packQuizData }] })],
      [/SELECT 1 FROM chat_room_members WHERE room_id = \$1 AND user_id = \$2/, async () => ({ rows: [{ '?column?': 1 }] })],
    ]);
    const res = await request(app)
      .post('/api/v1/chat/messages/1/update-quiz')
      .set('Authorization', 'Bearer ' + token)
      .send({ quiz_data: { questions: [] } });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('题包消息不支持整体修改');
  });

  it('题包作答：非房间成员 → 403', async () => {
    installFakePool([
      [/SELECT room_id, msg_type, quiz_data, is_revoked FROM chat_messages WHERE id = \$1/, async () => ({ rows: [{ room_id: 1, msg_type: 'quiz_pack', quiz_data: packQuizData, is_revoked: false }] })],
      [/SELECT 1 FROM chat_room_members WHERE room_id = \$1 AND user_id = \$2/, async () => ({ rows: [] })],
    ]);
    const res = await request(app)
      .post('/api/v1/chat/messages/1/quiz-attempt')
      .set('Authorization', 'Bearer ' + token)
      .send({ user_answers: [1, 0], current_idx: 0, status: 'in_progress' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('无权作答此消息');
  });

  it('题包作答：进度长度需与题目一致 → 422', async () => {
    installFakePool([
      [/SELECT room_id, msg_type, quiz_data, is_revoked FROM chat_messages WHERE id = \$1/, async () => ({ rows: [{ room_id: 1, msg_type: 'quiz_pack', quiz_data: packQuizData, is_revoked: false }] })],
      [/SELECT 1 FROM chat_room_members WHERE room_id = \$1 AND user_id = \$2/, async () => ({ rows: [{ '?column?': 1 }] })],
    ]);
    const res = await request(app)
      .post('/api/v1/chat/messages/1/quiz-attempt')
      .set('Authorization', 'Bearer ' + token)
      .send({ user_answers: [1], current_idx: 0, status: 'in_progress' });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('作答进度与题包题目数量不一致');
  });

  it('题包作答：保存本人进度并返回 attempt', async () => {
    let savedParams = null;
    let savedSql = '';
    installFakePool([
      [/SELECT room_id, msg_type, quiz_data, is_revoked FROM chat_messages WHERE id = \$1/, async () => ({ rows: [{ room_id: 1, msg_type: 'quiz_pack', quiz_data: packQuizData, is_revoked: false }] })],
      [/SELECT 1 FROM chat_room_members WHERE room_id = \$1 AND user_id = \$2/, async () => ({ rows: [{ '?column?': 1 }] })],
      [/INSERT INTO chat_quiz_attempts/, async (sql, params) => {
        savedSql = sql;
        savedParams = params;
        return { rows: [{ message_id: 1, user_id: 1, user_answers: [1, 0], current_idx: 1, status: 'completed', completed_at: '2026-12-30T00:00:00.000Z', updated_at: '2026-12-30T00:00:00.000Z' }] };
      }],
      [/UPDATE chat_messages SET updated_at = NOW\(\) WHERE id = \$1/, async () => ({ rows: [], rowCount: 1 })],
    ]);
    const res = await request(app)
      .post('/api/v1/chat/messages/1/quiz-attempt')
      .set('Authorization', 'Bearer ' + token)
      .send({ user_answers: [1, 0], current_idx: 1, status: 'completed' });
    expect(res.status).toBe(200);
    expect(res.body.attempt.status).toBe('completed');
    expect(res.body.attempt.user_answers).toEqual([1, 0]);
    expect(savedSql).toContain('$5::text');
    expect(savedParams[0]).toBe(1);
    expect(savedParams[1]).toBe(1);
    expect(savedParams[4]).toBe('completed');
  });

  it('消息列表只带当前用户自己的题包作答题', async () => {
    installFakePool([
      [/SELECT 1 FROM chat_room_members WHERE room_id = \$1 AND user_id = \$2/, async () => ({ rows: [{ '?column?': 1 }] })],
      [/FROM chat_messages cm[\s\S]+ORDER BY cm\.created_at DESC LIMIT \$2/, async () => ({ rows: [{ id: 5, msg_type: 'quiz_pack', quiz_data: packQuizData, is_revoked: false }] })],
      [/FROM chat_quiz_attempts/, async (sql, params) => {
        expect(params[0]).toBe(1);
        expect(params[1]).toEqual([5]);
        return { rows: [{ message_id: 5, user_id: 1, user_answers: [1, null], current_idx: 0, status: 'in_progress', completed_at: null, updated_at: '2026-12-30T00:00:00.000Z' }] };
      }],
    ]);
    const res = await request(app)
      .get('/api/v1/chat/rooms/1/messages')
      .set('Authorization', 'Bearer ' + token);
    expect(res.status).toBe(200);
    expect(res.body.messages[0].quiz_attempt.user_answers).toEqual([1, null]);
  });
});
