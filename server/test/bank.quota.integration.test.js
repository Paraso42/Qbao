'use strict';

const fs = require('node:fs');
const path = require('node:path');

const previousQuestionLimit = process.env.BANK_MAX_QUESTIONS;
process.env.BANK_MAX_QUESTIONS = '2';

const { pool } = require('../src/db');
const bank = require('../src/services/bankService');

let db = null;

const legacyState = {
  chapters: {
    c1: {
      id: 'c1', name: '超限章节',
      questions: [1, 2, 3, 4].map((n) => ({ question: '旧题' + n, type: 'single', options: ['A', 'B'], answer: 'A' })),
      userAnswers: [1, 0, 1, 0],
      quizSets: [],
    },
  },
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
  await db.exec(fs.readFileSync(path.join(__dirname, '../sql/024_user_bank.sql'), 'utf8'));
  await db.query('INSERT INTO users (id) VALUES ($1)', [1]);
  await db.query('INSERT INTO user_data (user_id, state_json) VALUES ($1, $2)', [1, JSON.stringify(legacyState)]);
  pool.query = (...args) => db.query(...args);
  pool.connect = async () => ({ query: (...args) => db.query(...args), release: () => {} });
});

afterAll(async () => {
  if (previousQuestionLimit === undefined) delete process.env.BANK_MAX_QUESTIONS;
  else process.env.BANK_MAX_QUESTIONS = previousQuestionLimit;
  if (db) await db.close();
  await pool.end();
});

describe('题库配额（PGlite 真实 SQL）', () => {
  it('迁移可带入超限历史数据；超限时只允许纯删除，删回限额后才能写入', async () => {
    const ov = await bank.getOverview(1);
    expect(ov.questionCount).toBe(4);
    expect(ov.limits.maxQuestions).toBe(2);

    await expect(bank.applySync(1, ov.rev, [
      {
        type: 'question.upsert', qid: 'q_new', chapterId: 'c1',
        payload: { question: '新题', type: 'single', options: ['A', 'B'], answer: 'A' },
      },
    ])).rejects.toMatchObject({ status: 422 });

    // 当前已超限，删除仍然必须放行，否则用户永远无法回到配额内。
    const q = await db.query('SELECT qid FROM user_bank_questions WHERE user_id = 1 ORDER BY sort_order');
    const deleted = await bank.applySync(1, ov.rev, [
      { type: 'question.delete', qid: q.rows[0].qid },
    ]);
    expect(deleted.rev).toBe(2);
    expect(deleted.usage.questionCount).toBe(3);

    // 当前仍超限；一次混合批次里只要包含非删除操作，即使最终会删少一点，
    // 也不能绕过“只有纯删除批次可超限”的保护。
    await expect(bank.applySync(1, deleted.rev, [
      { type: 'question.delete', qid: q.rows[1].qid },
      {
        type: 'question.upsert', qid: 'q_new', chapterId: 'c1',
        payload: { question: '新题', type: 'single', options: ['A', 'B'], answer: 'A' },
      },
    ])).rejects.toMatchObject({ status: 422 });

    const deleted2 = await bank.applySync(1, deleted.rev, [
      { type: 'question.delete', qid: q.rows[1].qid },
    ]);
    expect(deleted2.usage.questionCount).toBe(2);
    const deleted3 = await bank.applySync(1, deleted2.rev, [
      { type: 'question.delete', qid: q.rows[2].qid },
    ]);
    expect(deleted3.usage.questionCount).toBe(1);
    const added = await bank.applySync(1, deleted3.rev, [
      {
        type: 'question.upsert', qid: 'q_new', chapterId: 'c1',
        payload: { question: '新题', type: 'single', options: ['A', 'B'], answer: 'A' },
      },
    ]);
    expect(added.usage.questionCount).toBe(2);
  });
});
