'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pool } = require('../src/db');
const bank = require('../src/services/bankService');

let db = null;

const legacyState = {
  chapters: {
    c1: {
      id: 'c1',
      name: '章一',
      questions: [
        { question: '旧题一', type: 'single', options: ['A', 'B'], answer: 'A' },
        { question: '旧题二', type: 'single', options: ['A', 'B'], answer: 'B' },
      ],
      userAnswers: [1, 0],
      quizSets: [{
        questions: [
          { question: '旧题一', type: 'single', options: ['A', 'B'], answer: 'A' },
          { question: '旧题二', type: 'single', options: ['A', 'B'], answer: 'B' },
        ],
        userAnswers: [1, 0],
        currentIdx: 1,
        createdAt: 123,
      }],
      importBackups: [{ questions: [{ question: '不应进入账号状态' }] }],
    },
  },
  settings: { darkMode: true },
};

beforeAll(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  db = new PGlite();
  await db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY);
    CREATE TABLE user_data (
      user_id INTEGER PRIMARY KEY,
      state_json JSONB NOT NULL DEFAULT '{}'::jsonb
    );
  `);
  const migration = fs.readFileSync(path.join(__dirname, '../sql/024_user_bank.sql'), 'utf8');
  await db.exec(migration);
  await db.query('INSERT INTO users (id) VALUES ($1)', [1]);
  await db.query('INSERT INTO user_data (user_id, state_json) VALUES ($1, $2)', [1, JSON.stringify(legacyState)]);
  // bankService 解构的是真实 pg pool；替换其方法，让同一套 SQL 直接运行在
  // PGlite 的真实 PostgreSQL 语义上，而不是 mock 查询结果。
  pool.query = (...args) => db.query(...args);
  pool.connect = async () => ({
    query: (...args) => db.query(...args),
    release: () => {},
  });
});

afterAll(async () => {
  if (db) await db.close();
  await pool.end();
});

describe('题库 SQL 与服务集成（PGlite 真实 PostgreSQL 语义）', () => {
  it('024 迁移可执行，首次访问完成账号/题库拆表，轮次只引用 qid', async () => {
    const ov = await bank.getOverview(1);
    expect(ov.rev).toBe(1);
    expect(ov.questionCount).toBe(2);
    expect(ov.roundCount).toBe(1);
    expect(ov.usedBytes).toBeGreaterThan(0);

    const acc = await db.query('SELECT state_json FROM user_account_state WHERE user_id = 1');
    expect(acc.rows[0].state_json.chapters.c1.questions).toBeUndefined();
    expect(acc.rows[0].state_json.chapters.c1.userAnswers).toBeUndefined();
    expect(acc.rows[0].state_json.chapters.c1.quizSets).toBeUndefined();
    expect(acc.rows[0].state_json.chapters.c1.importBackups).toBeUndefined();
    expect(acc.rows[0].state_json.chapters.c1.name).toBe('章一');
    expect(acc.rows[0].state_json.settings.darkMode).toBe(true);

    const q = await db.query('SELECT qid, payload, answer FROM user_bank_questions WHERE user_id = 1 ORDER BY sort_order');
    expect(q.rows).toHaveLength(2);
    expect(q.rows[0].payload.question).toBe('旧题一');
    const rounds = await db.query('SELECT rid, question_ids, user_answers, current_idx, meta FROM user_bank_rounds WHERE user_id = 1');
    expect(rounds.rows).toHaveLength(1);
    expect(rounds.rows[0].question_ids).toEqual([q.rows[0].qid, q.rows[1].qid]);
    expect(rounds.rows[0].user_answers).toEqual([1, 0]);
    expect(rounds.rows[0].current_idx).toBe(1);
    // 重复调用幂等，不重复迁移
    const again = await bank.getOverview(1);
    expect(again.questionCount).toBe(2);
    expect(again.rev).toBe(1);
  });

  it('键集分页不会重复/漏题，增量包含条目的版本与墓碑', async () => {
    const page1 = await bank.listQuestions(1, 'c1', { limit: 1 });
    expect(page1.items).toHaveLength(1);
    expect(page1.nextCursor).toBeTruthy();
    const page2 = await bank.listQuestions(1, 'c1', { limit: 1, cursor: page1.nextCursor });
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0].qid).not.toBe(page1.items[0].qid);
    expect(page2.nextCursor).toBeNull();

    const rounds = await bank.listRounds(1, 'c1', { limit: 10 });
    expect(rounds.items).toHaveLength(1);
    expect(rounds.items[0].questionIds).toEqual([page1.items[0].qid, page2.items[0].qid]);

    const changes = await bank.listChanges(1, 0, { limit: 1000 });
    expect(changes.reset).toBe(false);
    expect(changes.questions).toHaveLength(2);
    expect(changes.rounds).toHaveLength(1);
  });

  it('批量 sync 写入、基版本冲突 409、删题联动轮次、墓碑和删除轮次', async () => {
    const ov = await bank.getOverview(1);
    const q = await db.query('SELECT qid FROM user_bank_questions WHERE user_id = 1 ORDER BY sort_order');
    const q1 = q.rows[0].qid;

    const synced = await bank.applySync(1, ov.rev, [
      {
        type: 'question.upsert', qid: 'q_new', chapterId: 'c1',
        payload: { question: '新题', type: 'single', options: ['A', 'B'], answer: 'A' }, answer: 0,
      },
      { type: 'question.answer', qid: q1, answer: 2 },
      {
        type: 'round.upsert', rid: 'r_new', chapterId: 'c1',
        questionIds: ['q_new', q1], userAnswers: [0, 2], currentIdx: 1, meta: { createdAt: 7 },
      },
    ]);
    expect(synced.rev).toBe(2);
    expect(synced.applied).toBe(3);
    expect(synced.usage.questionCount).toBe(3);
    expect(synced.usage.roundCount).toBe(2);

    await expect(bank.applySync(1, ov.rev, [
      { type: 'question.delete', qid: 'q_new' },
    ])).rejects.toMatchObject({ status: 409 });

    const deleted = await bank.applySync(1, synced.rev, [
      { type: 'question.delete', qid: 'q_new' },
    ]);
    expect(deleted.rev).toBe(3);
    expect(deleted.usage.questionCount).toBe(2);
    const rNew = await db.query('SELECT question_ids, version, deleted_at FROM user_bank_rounds WHERE user_id = 1 AND rid = $1', ['r_new']);
    expect(rNew.rows[0].deleted_at).toBeNull();
    expect(rNew.rows[0].question_ids).toEqual([q1]);
    expect(Number(rNew.rows[0].version)).toBe(3);

    const changes = await bank.listChanges(1, synced.rev, { limit: 1000 });
    expect(changes.reset).toBe(false);
    expect(changes.questions).toHaveLength(1);
    expect(changes.questions[0].qid).toBe('q_new');
    expect(changes.questions[0].deleted).toBe(true);
    expect(changes.questions[0].payload).toEqual({});
    expect(changes.rounds[0].rid).toBe('r_new');
    expect(changes.rounds[0].questionIds).toEqual([q1]);

    const delRound = await bank.applySync(1, deleted.rev, [
      { type: 'round.delete', rid: 'r_new' },
    ]);
    expect(delRound.rev).toBe(4);
    const changes2 = await bank.listChanges(1, deleted.rev, { limit: 1000 });
    expect(changes2.rounds[0].rid).toBe('r_new');
    expect(changes2.rounds[0].deleted).toBe(true);
  });
});
