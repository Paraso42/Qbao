'use strict';

const { splitLegacyState, hasBankFields, stripBankFields, questionSignature, BANK_CHAPTER_FIELDS } = require('../src/lib/bankState');
const { bankSyncSchema, bankOperationSchema } = require('../src/schemas/bank.schema');

function q(text, answer) {
  return { question: text, type: 'single', options: ['A', 'B'], answer };
}

describe('bankState 拆表纯函数', () => {
  it('同一道题只落一行，轮次用 qid 引用，并保留轮次外的答案与元数据', () => {
    let n = 0;
    const ids = (prefix) => prefix + '_' + (++n);
    const shared = q('共同题', 'A');
    const extra = q('轮次里的题', 'B');
    const state = {
      subjects: { s1: { id: 's1', name: '科目' } },
      chapters: {
        c1: {
          id: 'c1', name: '第一章', strategy: { errPct: 20 },
          questions: [shared, q('第二题', 'A')],
          userAnswers: [1, 0],
          quizSets: [
            { questions: [shared, extra, q('第二题', 'A')], userAnswers: [1, undefined, 0], currentIdx: 1, createdAt: 11 },
            { questions: [extra], userAnswers: ['B'], createdAt: 12 },
          ],
          importBackups: [{ questions: [q('旧备份', 'A')], quizSets: [] }],
        },
      },
    };
    const split = splitLegacyState(state, ids);
    const c1q = split.questions.filter((x) => x.chapterId === 'c1');
    // 题面池 2 题 + 轮次独有 1 题；shared 被两个轮次引用但只有一行
    expect(c1q).toHaveLength(3);
    expect(new Set(c1q.map((x) => x.qid)).size).toBe(3);
    const sharedRow = c1q.find((x) => x.payload.question === '共同题');
    expect(sharedRow.answer).toBe(1);
    const r1 = split.rounds[0];
    expect(r1.questionIds).toHaveLength(3);
    expect(r1.questionIds[0]).toBe(sharedRow.qid);
    expect(r1.userAnswers).toEqual([1, undefined, 0]);
    expect(r1.currentIdx).toBe(1);
    expect(r1.meta.createdAt).toBe(11);
    expect(split.rounds[1].questionIds).toEqual([split.rounds[0].questionIds[1]]);
    // 账号状态已剥离题库大字段，保留章节元数据
    expect(hasBankFields(split.accountState)).toBe(false);
    expect(split.accountState.chapters.c1.name).toBe('第一章');
    expect(split.accountState.chapters.c1.strategy.errPct).toBe(20);
  });

  it('流式 AI 任务的轮次引用不进账号状态，原始任务对象不被修改', () => {
    const streamSet = { questions: [q('流式题', 'A')], userAnswers: [1] };
    const state = {
      aiTaskQueue: [{ id: 't1', status: 'running', streamSetRef: streamSet }],
      chapters: { c1: { name: 'a' } },
    };
    expect(hasBankFields(state)).toBe(true);
    const split = splitLegacyState(state, (p) => p + '_1');
    expect(split.accountState.aiTaskQueue[0].streamSetRef).toBeUndefined();
    expect(hasBankFields(split.accountState)).toBe(false);
    expect(state.aiTaskQueue[0].streamSetRef).toBe(streamSet);
    // 没有章节字段时也要剥离任务内的题库引用
    const noChapters = stripBankFields({
      aiTaskQueue: [{ id: 't2', streamSetRef: streamSet }],
    });
    expect(noChapters.aiTaskQueue[0].streamSetRef).toBeUndefined();
    expect(noChapters.aiTaskQueue[0].id).toBe('t2');
  });

  it('stripBankFields 保留非题库字段并去除备份', () => {
    const clean = stripBankFields({
      x: 1,
      chapters: { c1: { name: 'a', questions: [], userAnswers: [], quizSets: [], importBackups: [{ questions: [] }] } },
    });
    expect(clean.x).toBe(1);
    expect(clean.chapters.c1.name).toBe('a');
    expect(clean.chapters.c1.questions).toBeUndefined();
    expect(clean.chapters.c1.userAnswers).toBeUndefined();
    expect(clean.chapters.c1.quizSets).toBeUndefined();
    expect(clean.chapters.c1.importBackups).toBeUndefined();
    expect(hasBankFields(clean)).toBe(false);
  });

  it('questionSignature 对关键字段敏感、忽略标签等额外字段', () => {
    const base = q('t', 'A');
    expect(questionSignature(base)).toBe(questionSignature({ ...base, tag: 'x', strategy: 'new' }));
    expect(questionSignature(base)).not.toBe(questionSignature({ ...base, question: 't2' }));
  });
});

describe('bank API schema', () => {
  const qid = 'q_00000000000000000000000000000001';
  it('接受合法的题目/答案/轮次操作', () => {
    const out = bankSyncSchema.parse({
      baseRev: 3,
      ops: [
        { type: 'question.upsert', qid, chapterId: 'c1', payload: { question: 'x' }, answer: 1 },
        { type: 'question.answer', qid, answer: 0 },
        { type: 'round.upsert', rid: 'r_1', chapterId: 'c1', questionIds: [qid], userAnswers: [0], currentIdx: 0, meta: { createdAt: 1 } },
        { type: 'round.delete', rid: 'r_1' },
        { type: 'question.delete', qid },
      ],
    });
    expect(out.ops).toHaveLength(5);
  });

  it('拒绝未知操作、空 id、非法 baseRev 与超大单题 id', () => {
    expect(bankOperationSchema.safeParse({ type: 'question.upsert', qid: '', chapterId: 'c1', payload: {} }).success).toBe(false);
    expect(bankOperationSchema.safeParse({ type: 'question.upsert', qid: 'q 1', chapterId: 'c1', payload: {} }).success).toBe(false);
    expect(bankOperationSchema.safeParse({ type: 'nope' }).success).toBe(false);
    expect(bankSyncSchema.safeParse({ baseRev: 0, ops: [] }).success).toBe(false);
    expect(bankSyncSchema.safeParse({ baseRev: 1.5, ops: [] }).success).toBe(false);
    expect(bankOperationSchema.safeParse({ type: 'question.upsert', qid: 'q'.repeat(65), chapterId: 'c1', payload: {} }).success).toBe(false);
  });

  it('题库拆分字段清单包含导入备份', () => {
    expect(BANK_CHAPTER_FIELDS).toContain('importBackups');
  });
});
