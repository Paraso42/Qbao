'use strict';

const { validateQuestionSet } = require('../src/services/aiQuestionValidator');

describe('AI 题目结构校验器', () => {
  it('合法客观题全部保留', () => {
    const result = validateQuestionSet([
      { type: 'single', question: '1+1=?', options: ['1', '2', '3', '4'], answer: 1, tag: '数学', strategy: 'new' },
      { type: 'judge', question: '地球是圆的吗？', options: ['正确', '错误'], answer: 0, tag: '地理', strategy: 'new' },
    ]);

    expect(result.validCount).toBe(2);
    expect(result.invalidCount).toBe(0);
  });

  it('单选题 answer 越界会被拦截', () => {
    const result = validateQuestionSet([
      { type: 'single', question: '1+1=?', options: ['1', '2'], answer: 9, tag: '数学', strategy: 'new' },
    ]);

    expect(result.validCount).toBe(0);
    expect(result.invalidCount).toBe(1);
    expect(result.warnings[0].errors.join(',')).toContain('answer 越界');
  });

  it('缺 tag 或题干过短会被拦截', () => {
    const result = validateQuestionSet([
      { type: 'term', question: 'ab', tag: 'x', strategy: 'new' },
      { type: 'short', question: '这是合法题干', strategy: 'new' },
    ]);

    expect(result.validCount).toBe(0);
    expect(result.invalidCount).toBe(2);
  });

  it('不定项按设置校验选项数、数组答案与正确项形态', () => {
    const settings = { multi: { optionCount: 4, allowSingleCorrect: true, allowAllCorrect: true } };
    const base = {
      type: 'multi', question: '下列说法正确的有哪些？', tag: 't', strategy: 'new',
      options: ['A', 'B', 'C', 'D'],
    };
    const ok = validateQuestionSet([{ ...base, answer: [0, 2] }], settings);
    expect(ok.validCount).toBe(1);

    const bad = validateQuestionSet([
      { ...base, answer: [0, 2], options: ['A', 'B', 'C'] },
      { ...base, answer: [] },
      { ...base, answer: [2, 0] },
      { ...base, answer: [0, 4] },
      { ...base, answer: [0, 0] },
      { ...base, answer: 'AC' },
    ], settings);
    expect(bad.validCount).toBe(0);
    expect(bad.invalidCount).toBe(6);
  });

  it('不定项禁止 1 个正确项/禁止全选时按设置拦截', () => {
    const base = {
      type: 'multi', question: '下列说法正确的有哪些？', tag: 't', strategy: 'new',
      options: ['A', 'B', 'C', 'D'],
    };
    const noSingle = { multi: { optionCount: 4, allowSingleCorrect: false, allowAllCorrect: true } };
    expect(validateQuestionSet([{ ...base, answer: [0] }], noSingle).validCount).toBe(0);
    expect(validateQuestionSet([{ ...base, answer: [0, 2] }], noSingle).validCount).toBe(1);

    const noAll = { multi: { optionCount: 4, allowSingleCorrect: true, allowAllCorrect: false } };
    expect(validateQuestionSet([{ ...base, answer: [0, 1, 2, 3] }], noAll).validCount).toBe(0);
    expect(validateQuestionSet([{ ...base, answer: [0, 1] }], noAll).validCount).toBe(1);

    const eight = { multi: { optionCount: 8, allowSingleCorrect: false, allowAllCorrect: false } };
    const opts8 = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
    expect(validateQuestionSet([{ ...base, options: opts8, answer: [0, 7] }], eight).validCount).toBe(1);
  });
});
