'use strict';

const { orderQuestionsByType } = require('../src/services/aiQuestionParser');
const { finalizeAiQuestions } = require('../src/services/aiQuestionFinalizer');
const { finalizeNewTopicBeta } = require('../src/services/aiNewTopicBeta');

function question(type, label) {
  const base = {
    id: label, type, question: '题目 ' + label, tag: '标签', strategy: 'new', explanation: '解析',
  };
  if (type === 'single') return { ...base, options: ['甲', '乙', '丙', '丁'], answer: 0 };
  if (type === 'judge') return { ...base, options: ['正确', '错误'], answer: 0 };
  if (type === 'multi') return { ...base, options: ['甲', '乙', '丙', '丁'], answer: [0, 2] };
  return base;
}

function labels(questions) {
  return questions.map((q) => q.id);
}

describe('AI 生成题目固定题型顺序', () => {
  it('按 选择→不定项→判断→名解→简答 重排，同题型内保持原顺序且不改入参', () => {
    const input = [
      question('short', 'short-1'), question('judge', 'judge-1'), question('single', 'single-1'),
      question('term', 'term-1'), question('multi', 'multi-1'), question('judge', 'judge-2'),
      question('single', 'single-2'), question('multi', 'multi-2'), question('term', 'term-2'),
      question('short', 'short-2'),
    ];
    const before = labels(input);
    const out = orderQuestionsByType(input);

    expect(labels(out)).toEqual([
      'single-1', 'single-2', 'multi-1', 'multi-2', 'judge-1', 'judge-2',
      'term-1', 'term-2', 'short-1', 'short-2',
    ]);
    expect(labels(input)).toEqual(before);
    expect(orderQuestionsByType(input).map((q) => q.type).join(',')).toBe('single,single,multi,multi,judge,judge,term,term,short,short');
  });

  it('缺少的题型直接跳过', () => {
    const out = orderQuestionsByType([
      question('short', 'short-1'), question('judge', 'judge-1'), question('single', 'single-1'),
    ]);
    expect(labels(out)).toEqual(['single-1', 'judge-1', 'short-1']);
  });

  it('普通收口返回已排序结果，不沿用模型乱序（含补题追加）', async () => {
    const raw = [
      question('short', 'short-1'), question('term', 'term-1'), question('judge', 'judge-1'), question('single', 'single-1'),
    ];
    const topUp = question('multi', 'multi-1');
    const out = await finalizeAiQuestions({
      rawQuestions: raw,
      typeCounts: { single: 1, multi: 1, judge: 1, term: 1, short: 1 },
      provider: {
        name: 'fake',
        async chatCompletions() {
          return { choices: [{ message: { content: JSON.stringify([topUp]) } }] };
        },
      },
      apiKey: 'test-only',
      model: 'fake',
      modelConfig: { maxOutput: 4096 },
    });

    expect(labels(out.questions)).toEqual(['single-1', 'multi-1', 'judge-1', 'term-1', 'short-1']);
    expect(out.typeShortfall).toEqual({ single: 0, multi: 0, judge: 0, term: 0, short: 0 });
  });

  it('自检返回乱序时最终仍按固定顺序展示', async () => {
    const raw = ['single', 'multi', 'judge', 'term', 'short'].map((type) => question(type, type + '-1'));
    const shuffled = raw.slice().reverse();
    let calls = 0;
    const out = await finalizeAiQuestions({
      rawQuestions: raw,
      typeCounts: { single: 1, multi: 1, judge: 1, term: 1, short: 1 },
      selfCheck: true,
      provider: {
        name: 'fake',
        async chatCompletions() {
          calls++;
          return { choices: [{ message: { content: JSON.stringify(shuffled) } }] };
        },
      },
      apiKey: 'test-only',
      model: 'fake',
      modelConfig: { maxOutput: 4096 },
    });

    expect(calls).toBe(1);
    expect(out.selfCheck.status).toBe('ok');
    expect(labels(out.questions)).toEqual(['single-1', 'multi-1', 'judge-1', 'term-1', 'short-1']);
  });

  it('新考点内测分段合并后的题目也按固定顺序返回', async () => {
    const raw = [
      question('short', 'short-1'), question('term', 'term-1'), question('judge', 'judge-1'),
      question('multi', 'multi-1'), question('single', 'single-1'),
    ].map((q) => ({ ...q, strategy: 'review' }));
    const out = await finalizeNewTopicBeta({
      rawQuestions: raw,
      typeCounts: { single: 1, multi: 1, judge: 1, term: 1, short: 1 },
      questionSettings: {},
      newTarget: 1,
      oldTags: [],
      newTopicTags: [],
      sourceText: '测试资料',
      provider: { name: 'should-not-be-called' },
      apiKey: 'test-only',
      model: 'fake',
      modelConfig: { maxOutput: 4096 },
    });

    expect(labels(out.questions)).toEqual(['single-1', 'multi-1', 'judge-1', 'term-1', 'short-1']);
    expect(out.typeShortfall).toEqual({ single: 0, multi: 0, judge: 0, term: 0, short: 0 });
  });
});
