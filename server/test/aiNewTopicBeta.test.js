'use strict';

const { finalizeNewTopicBeta } = require('../src/services/aiNewTopicBeta');

const MATERIAL = '光合作用的光反应在类囊体薄膜上进行。光反应为暗反应提供ATP和NADPH。';
const A = { label: '类囊体薄膜', claim: '光反应在类囊体薄膜上进行。', evidence: '光反应在类囊体薄膜上进行', kind: '场所' };
const B = { label: 'NADPH', claim: '光反应向暗反应提供ATP和NADPH。', evidence: '光反应为暗反应提供ATP和NADPH', kind: '物质' };

function single(stem, tag, strategy) {
  return {
    type: 'single', question: stem, options: ['甲', '乙', '丙', '丁'], answer: 0,
    tag, strategy, explanation: '用于测试的原出题结果。',
  };
}

function fakeProvider(responses, usage = { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }) {
  const calls = [];
  return {
    name: 'fake', supportsJsonSchema: () => true, calls,
    async chatCompletions(apiKey, model, messages, opts) {
      calls.push({ apiKey, model, messages, opts });
      const content = responses[calls.length - 1];
      if (content === undefined) throw new Error('unexpected model call');
      return { choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }], usage };
    },
  };
}

function options(provider, extra = {}) {
  return {
    rawQuestions: [], typeCounts: { single: 2, judge: 0, multi: 0, term: 1, short: 0 },
    questionSettings: {}, newTarget: 1, oldTags: ['旧错题标签', '旧复习标签', '旧新标签'],
    sourceText: MATERIAL, provider, apiKey: 'not-a-real-key', model: 'fake-model', modelConfig: { maxOutput: 8192 },
    providerName: 'ecnu', reasoning: { enabled: false }, baseUsage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    ...extra,
  };
}

const verdictsBoth = { verdicts: [
  { id: 'C1', decision: 'accept', code: 'ACCEPT', matchedOld: '', reason: '具体场所' },
  { id: 'C2', decision: 'accept', code: 'ACCEPT', matchedOld: '', reason: '具体物质' },
] };

describe('新考点内测：只替换 new，保留原错题/复习题', () => {
  it('原生成里的新标签题被丢弃；保留的旧题继续原样，缺口由闭集新题填上', async () => {
    const raw = [
      single('以下哪项属于旧错题？', '旧错题标签', 'error'),
      single('以下哪项属于旧复习？', '旧复习标签', 'review'),
      { type: 'term', question: '原模型自造的新考点是什么？', tag: '原模型伪造的新标签', strategy: 'new', explanation: '应被丢弃。' },
    ];
    const provider = fakeProvider([{ candidates: [A, B] }, verdictsBoth, [
      { topicId: 'C1', type: 'term', question: '请解释类囊体薄膜。', explanation: '光反应场所。' },
    ]]);
    const out = await finalizeNewTopicBeta(options(provider, { rawQuestions: raw }));

    expect(provider.calls).toHaveLength(3);
    expect(out.questions).toHaveLength(3);
    expect(out.questions.map((q) => q.tag)).toEqual(['旧错题标签', '旧复习标签', '类囊体薄膜']);
    expect(out.questions.map((q) => q.strategy)).toEqual(['error', 'review', 'new']);
    expect(out.questions.some((q) => q.tag === '原模型伪造的新标签')).toBe(false);
    expect(out.typeShortfall).toMatchObject({ single: 0, judge: 0, multi: 0, term: 0, short: 0 });
    expect(out.selfCheck).toMatchObject({ performed: false, skippedReason: 'new-topic-beta' });
    expect(out.topUp.performed).toBe(false);
    expect(out.newTopicBeta).toMatchObject({ used: true, plannedNew: 1, keptOld: 2, generatedNew: 1, shortfall: 0 });
    expect(out.usage).toEqual({ prompt_tokens: 160, completion_tokens: 80, total_tokens: 240 });
    // 发现调用只拿正文，不拿旧标签；裁决才拿旧标签；出题只拿获批卡片。
    expect(provider.calls[0].messages[1].content).not.toContain('旧错题标签');
    expect(provider.calls[1].messages[1].content).toContain('旧错题标签');
    expect(provider.calls[2].messages[1].content).toContain('类囊体薄膜');
    expect(provider.calls[2].messages[1].content).not.toContain('原模型伪造的新标签');
    // 配额不仅由代码硬裁，还必须告诉出题模型本轮的分布，避免它全写同一题型后被裁掉。
    expect(provider.calls[2].messages[0].content).toContain('本轮题型配额：term 1 道');
    expect(provider.calls[2].messages[0].content).toContain('按该分布出满 1 道');
  });

  it('候选不足时如实少给；不用原模型自造的新标签补数，也不调用旧补题', async () => {
    const raw = [
      single('原模型生成的新题一。', '伪造新标签甲', 'new'),
      { type: 'term', question: '原模型生成的新题二。', tag: '伪造新标签乙', strategy: 'new', explanation: '丢弃。' },
    ];
    const provider = fakeProvider([{ candidates: [A] }, { verdicts: [
      { id: 'C1', decision: 'accept', code: 'ACCEPT', matchedOld: '', reason: '具体场所' },
    ] }, [
      { topicId: 'C1', type: 'term', question: '请解释类囊体薄膜。', explanation: '光反应场所。' },
    ]]);
    const out = await finalizeNewTopicBeta(options(provider, { rawQuestions: raw, newTarget: 2 }));

    expect(provider.calls).toHaveLength(3); // 发现、裁决、一次闭集出题；没有旧 top-up 或 selfCheck
    expect(out.questions).toHaveLength(1);
    expect(out.questions[0]).toMatchObject({ tag: '类囊体薄膜', strategy: 'new', type: 'term' });
    expect(out.typeShortfall).toMatchObject({ single: 2, judge: 0, multi: 0, term: 0, short: 0 });
    expect(out.warnings.join('|')).toContain('本轮实际题量少于设定');
    expect(out.newTopicBeta).toMatchObject({ plannedNew: 2, keptOld: 0, generatedNew: 1, shortfall: 2 });
  });

  it('错题/复习题已填满全部题型配额时不调用新流程，也不退而保留原生成的新标签题', async () => {
    const raw = [
      single('旧错题一。', '旧错题标签', 'error'),
      single('旧复习一。', '旧复习标签', 'review'),
      { type: 'term', question: '不应留下的新题。', tag: '伪造新标签', strategy: 'new', explanation: '丢弃。' },
    ];
    const provider = fakeProvider([]);
    const out = await finalizeNewTopicBeta(options(provider, {
      rawQuestions: raw, typeCounts: { single: 2, judge: 0, multi: 0, term: 0, short: 0 },
    }));
    expect(provider.calls).toHaveLength(0);
    expect(out.questions.map((q) => q.tag)).toEqual(['旧错题标签', '旧复习标签']);
    expect(out.newTopicBeta).toMatchObject({ generatedNew: 0, keptOld: 2, shortfall: 0 });
  });

  it('没有获批候选时停止在裁决后，返回空题与完整缺口，不调用出题模型凑题', async () => {
    const rejected = { verdicts: [
      { id: 'C1', decision: 'reject', code: 'SAME_SCOPE', matchedOld: '旧考点', reason: '同范围换名' },
      { id: 'C2', decision: 'reject', code: 'SAME_SCOPE', matchedOld: '旧考点', reason: '同范围换名' },
    ] };
    const provider = fakeProvider([{ candidates: [A, B] }, rejected]);
    const out = await finalizeNewTopicBeta(options(provider));
    expect(provider.calls).toHaveLength(2);
    expect(out.questions).toEqual([]);
    expect(out.typeShortfall).toMatchObject({ single: 2, term: 1 });
    expect(out.newTopicBeta).toMatchObject({ accepted: 0, generatedNew: 0, shortfall: 3 });
    expect(out.newTopicBeta.warnings).toEqual([]);
  });

  it('newTarget 非正数不进入内测流程', async () => {
    await expect(finalizeNewTopicBeta(options(fakeProvider([]), { newTarget: 0 }))).rejects.toThrow('positive newTarget');
  });

  it('新流程调用失败时明确提示内测失败，并告知可关闭开关重试', async () => {
    await expect(finalizeNewTopicBeta(options(fakeProvider([])))).rejects.toThrow(/内测新考点流程失败.*关闭「新考点独立出题（内测）」/);
  });
});
