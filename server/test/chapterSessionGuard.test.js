'use strict';

// globals: true（vitest.config）—— 直接使用全局 describe/it/expect。
const { installFakePool } = require('./helpers');
const { assertChapterCanGenerate } = require('../src/services/chapterSessionGuard');

describe('chapterSessionGuard（以真实题目轮次守卫出题）', () => {
  function poolWith(rows) {
    installFakePool([
      [/SELECT rid, question_ids, user_answers, meta\s+FROM user_bank_rounds/, () => ({ rows })],
      [/SELECT id, questions, user_answers, stats FROM answer_sessions/, () => {
        throw new Error('chapter guard must not depend on answer_sessions');
      }],
    ]);
  }

  it('没有轮次 → 放行', async () => {
    poolWith([]);
    await expect(assertChapterCanGenerate(1, 'ch1')).resolves.toBeUndefined();
  });

  it('有未答完的轮次 → 409，给出已答/总题数', async () => {
    poolWith([{ rid: 'r1', question_ids: ['q1', 'q2', 'q3'], user_answers: [0, null, null], meta: {} }]);
    await expect(assertChapterCanGenerate(1, 'ch1')).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('已答 1/3 题'),
    });
  });

  it('全部作答 → 放行', async () => {
    poolWith([{ rid: 'r1', question_ids: ['q1', 'q2', 'q3'], user_answers: [0, 1, 2], meta: {} }]);
    await expect(assertChapterCanGenerate(1, 'ch1')).resolves.toBeUndefined();
  });

  it('用户明确结束的轮次（_finalized）中跳过未答的题不阻塞', async () => {
    poolWith([{ rid: 'r1', question_ids: ['q1', 'q2', 'q3'], user_answers: [0, -1, -1], meta: { _finalized: true } }]);
    await expect(assertChapterCanGenerate(1, 'ch1')).resolves.toBeUndefined();
  });
});
