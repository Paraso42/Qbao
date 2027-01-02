'use strict';

const {
  runNewTopicDiscovery,
  normalizeTagKey,
  parseJsonContent,
  NewTopicDiscoveryError,
} = require('../src/services/newTopicDiscovery');

const MATERIAL = '光合作用的光反应在类囊体薄膜上进行。光反应为暗反应提供ATP和NADPH。';
const OLD = ['光反应与暗反应'];
const A = { label: '类囊体薄膜', claim: '光反应在类囊体薄膜上进行。', evidence: '光反应在类囊体薄膜上进行', kind: '场所' };
const B = { label: 'NADPH', claim: '光反应向暗反应提供ATP和NADPH。', evidence: '光反应为暗反应提供ATP和NADPH', kind: '物质' };

function reply(payload, usage) {
  return {
    choices: [{ message: { content: typeof payload === 'string' ? payload : JSON.stringify(payload) } }],
    usage: usage || { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
  };
}

function providerWith(script) {
  const calls = [];
  return {
    name: 'fake',
    calls,
    supportsJsonSchema: () => true,
    async chatCompletions(apiKey, model, messages, opts) {
      calls.push({ apiKey, model, messages, opts });
      if (calls.length > script.length) throw new Error('unexpected extra model call');
      const next = script[calls.length - 1];
      if (next instanceof Error) throw next;
      return reply(next);
    },
  };
}

function run(provider, extra) {
  return runNewTopicDiscovery({
    provider, apiKey: 'test-key-not-real', model: 'fake-main', providerName: 'fake',
    modelConfig: { maxOutput: 8192 }, sourceText: MATERIAL, oldTags: OLD, ...extra,
  });
}

const acceptBoth = { verdicts: [
  { id: 'C1', decision: 'accept', code: 'ACCEPT', matchedOld: '', reason: '具体场所' },
  { id: 'C2', decision: 'accept', code: 'ACCEPT', matchedOld: '', reason: '具体物质' },
] };

describe('newTopicDiscovery 可行的闭集边界', () => {
  it('三个阶段依次运行，最终 tag 只按获批 topicId 映射，模型伪造的 tag/strategy 被忽略', async () => {
    const generated = [
      { topicId: 'C1', type: 'term', question: '请解释类囊体薄膜。', explanation: '光反应的场所。', tag: '伪造的旧标签', strategy: 'review' },
      { topicId: 'C1', type: 'short', question: '光反应在哪个部位进行？', explanation: '类囊体薄膜。', tag: '另一个伪造标签', strategy: 'error' },
      { topicId: 'C2', type: 'single', question: '光反应向暗反应提供的物质包括哪一种？', options: ['NADPH', '葡萄糖', '氧气', '淀粉'], answer: 0, explanation: '资料写明提供ATP和NADPH。', strategy: 'review' },
    ];
    const provider = providerWith([{ candidates: [A, B] }, acceptBoth, generated]);
    const out = await run(provider, { targetCount: 3 });

    expect(provider.calls).toHaveLength(3);
    expect(out.questions).toHaveLength(3);
    expect(out.questions.map((q) => q.type)).toEqual(['single', 'term', 'short']);
    expect(out.questions.map((q) => q.tag)).toEqual(['NADPH', '类囊体薄膜', '类囊体薄膜']);
    expect(out.questions.every((q) => q.strategy === 'new')).toBe(true);
    expect(out.questions.some((q) => q.tag === '伪造的旧标签' || q.tag === '另一个伪造标签')).toBe(false);
    expect(out.shortfall).toBe(0);
    expect(out.accepted.map((c) => c.id)).toEqual(['C1', 'C2']);
    expect(out.usage).toEqual({ prompt_tokens: 60, completion_tokens: 30, total_tokens: 90 });
    expect(out.trace.map((t) => t.stage)).toEqual(['discover', 'adjudicate', 'generate']);

    // 发现阶段不把旧标签给模型；裁决阶段看得到；出题阶段只看到获批卡片。
    expect(provider.calls[0].messages[0].content).not.toContain(OLD[0]);
    expect(provider.calls[1].messages[1].content).toContain(OLD[0]);
    expect(provider.calls[2].messages[1].content).toContain('类囊体薄膜');
    expect(provider.calls[2].messages[1].content).not.toContain('ATP是');
    expect(provider.calls[2].messages[1].content).not.toContain(OLD[0]);
    expect(provider.calls[0].opts.response_format).toEqual(expect.objectContaining({ type: 'json_schema' }));
    expect(provider.calls[2].opts.response_format.json_schema.name).toBe('questions');
  });

  it('伪造引句、规范化旧标签重名、候选重名在调用裁决前硬拒绝，裁决无权放行', async () => {
    const provider = providerWith([
      { candidates: [
        { ...A, evidence: '原文根本没有这句话' },
        { ...A, label: '光反应与暗反应(REVIEW)', evidence: '光反应为暗反应提供ATP和NADPH' },
        { ...B, label: '新物质X', evidence: '光反应为暗反应提供ATP和NADPH' },
        { ...B, label: '新物质 X', evidence: '光反应为暗反应提供ATP和NADPH' },
      ] },
      { verdicts: [
        { id: 'C3', decision: 'reject', code: 'NOT_ASSESSABLE', matchedOld: '', reason: '仅用于验证硬门槛先筛掉其余项' },
      ] },
    ]);
    const out = await run(provider);

    expect(provider.calls).toHaveLength(2); // 只有 C3 进入语义裁决；没有出题调用
    expect(out.accepted).toEqual([]);
    expect(out.questions).toEqual([]);
    expect(out.shortfall).toBe(5);
    expect(out.candidates.map((c) => c.code)).toEqual([
      'EVIDENCE_NOT_FOUND', 'EXACT_OLD_TAG', 'NOT_ASSESSABLE', 'DUPLICATE_CANDIDATE_LABEL',
    ]);
    const judgeInput = provider.calls[1].messages[1].content;
    expect(judgeInput).not.toContain('原文根本没有这句话');
    expect(judgeInput).not.toContain('光反应与暗反应(REVIEW)');
    expect(judgeInput).not.toContain('新物质 X');
  });

  it('规范化只负责确定性的同写法规避，不把相关的新概念当旧标签', () => {
    expect(normalizeTagKey(' 光反应与暗反应 ')).toBe(normalizeTagKey('光反应与暗反应'));
    expect(normalizeTagKey('光反应与暗反应(REVIEW)')).toBe(normalizeTagKey('光反应与暗反应'));
    expect(normalizeTagKey('多版本并发控制（MVCC）')).toBe(normalizeTagKey('多版本并发控制'));
    expect(normalizeTagKey('细胞器（线粒体）')).not.toBe(normalizeTagKey('细胞器'));
    expect(normalizeTagKey('GLUT4转位')).not.toBe(normalizeTagKey('胰岛素与血糖调节'));
  });
});

describe('newTopicDiscovery 失败闭合与数量诚实', () => {
  it('裁决漏项、重复意见都不能当作接受；没有获批候选就不调用出题', async () => {
    const provider = providerWith([
      { candidates: [A] },
      { verdicts: [
        { id: 'C1', decision: 'accept', code: 'ACCEPT', matchedOld: '', reason: '一' },
        { id: 'C1', decision: 'reject', code: 'COMPOUND', matchedOld: '', reason: '二' },
      ] },
    ]);
    const out = await run(provider);
    expect(out.accepted).toEqual([]);
    expect(out.candidates[0].code).toBe('AMBIGUOUS_VERDICT');
    expect(out.questions).toEqual([]);
    expect(provider.calls).toHaveLength(2);
  });

  it('拒收未知 topicId、超出每主题上限、重复题干；少于目标如实报告缺口', async () => {
    const generated = [
      { topicId: 'C1', type: 'term', question: '解释一', explanation: '要' },
      { topicId: 'C1', type: 'term', question: '解释一', explanation: '重复题干' },
      { topicId: 'C1', type: 'short', question: '解释二', explanation: '要' },
      { topicId: 'C1', type: 'term', question: '解释三', explanation: '超上限' },
      { topicId: 'C2', type: 'term', question: '解释四', explanation: '要' },
      { topicId: 'C999', type: 'term', question: '伪造主题', explanation: '丢弃' },
    ];
    const provider = providerWith([{ candidates: [A, B] }, acceptBoth, generated]);
    const out = await run(provider, { targetCount: 5, maxPerTopic: 2 });
    expect(out.questions.map((q) => q.type)).toEqual(['term', 'term', 'short']);
    expect(out.questions.map((q) => q.tag)).toEqual(['类囊体薄膜', 'NADPH', '类囊体薄膜']);
    expect(out.questions.map((q) => q.question)).toEqual(['解释一', '解释四', '解释二']);
    expect(out.shortfall).toBe(2);
    expect(out.warnings.join('|')).toContain('未获准 topicId');
    expect(out.warnings.join('|')).toContain('超过每主题上限');
    expect(out.warnings.join('|')).toContain('题干重复');
    expect(out.questions.every((q) => !Object.prototype.hasOwnProperty.call(q, '_topicId'))).toBe(true);
  });

  it('接入一轮出题时可固定题型配额；不超额，不用别的题型或额外主题补齐', async () => {
    const generated = [
      { topicId: 'C1', type: 'term', question: '解释一', explanation: '要' },
      { topicId: 'C1', type: 'term', question: '解释二', explanation: '要' },
      { topicId: 'C2', type: 'judge', question: '判断三。', options: ['正确', '错误'], answer: 0, explanation: '要' },
    ];
    const provider = providerWith([{ candidates: [A, B] }, acceptBoth, generated]);
    const out = await run(provider, {
      targetCount: 2,
      allowedTypes: ['term', 'short'],
      typeCounts: { term: 1, short: 1 },
    });
    expect(out.questions.map((q) => q.type)).toEqual(['term']);
    expect(out.questions[0].tag).toBe('类囊体薄膜');
    expect(out.shortfall).toBe(1);
    expect(out.typeShortfall).toMatchObject({ term: 0, short: 1 });
    expect(out.warnings.join('|')).toContain('题型不在本次配额内或已额满');
  });

  it('中间 JSON 坏一次可纠正重试并累计两次真实 usage', async () => {
    const provider = providerWith(['这不是 JSON', { candidates: [] }]);
    const out = await run(provider, { maxAttemptsPerStage: 2 });
    expect(out.candidates).toEqual([]);
    expect(out.trace.map((t) => t.attempt)).toEqual([1, 2]);
    expect(out.usage.total_tokens).toBe(60);
    expect(provider.calls).toHaveLength(2);
  });

  it('无法解析时抛带阶段的错误，不返回半成品题', async () => {
    const provider = providerWith(['坏输出']);
    await expect(run(provider)).rejects.toMatchObject({ name: 'NewTopicDiscoveryError', code: 'INVALID_JSON', stage: 'discover' });
  });

  it('解析器接受 JSON 代码围栏和包裹对象，不做 JavaScript 求值', () => {
    expect(parseJsonContent('```json\n{"candidates":[]}\n```')).toEqual({ candidates: [] });
    expect(parseJsonContent('说明：{"verdicts":[]} 完')).toEqual({ verdicts: [] });
    expect(parseJsonContent('not json at all')).toBeNull();
  });
});

describe('严格准入后的有上限补量', () => {
  it('获批考点不够时，只对未提出的候选再发现一轮，并合并获批主题后一次出题', async () => {
    const C = { label: 'ATP', claim: '光反应为暗反应提供ATP。', evidence: '光反应为暗反应提供ATP和NADPH', kind: '物质' };
    const firstVerdicts = { verdicts: [
      { id: 'C1', decision: 'accept', code: 'ACCEPT', matchedOld: '', reason: '具体场所' },
      { id: 'C2', decision: 'reject', code: 'COMPOUND', matchedOld: '', reason: '仅用于构造首轮获批不足' },
    ] };
    const secondVerdicts = { verdicts: [
      { id: 'R2C2', decision: 'accept', code: 'ACCEPT', matchedOld: '', reason: '具体物质' },
    ] };
    const generated = [
      { topicId: 'C1', type: 'term', question: '请解释类囊体薄膜的作用。', explanation: '光反应的场所。' },
      { topicId: 'C1', type: 'short', question: '光反应发生在哪里？', explanation: '类囊体薄膜。' },
      { topicId: 'R2C2', type: 'term', question: '请解释ATP在光反应中的作用。', explanation: '为暗反应提供能量。' },
    ];
    const provider = providerWith([
      { candidates: [A, B] },
      firstVerdicts,
      // 本轮再次提出 A 必须被代码挡住；只有真正不同的 C 进入第二轮裁决。
      { candidates: [A, C] },
      secondVerdicts,
      generated,
    ]);
    const out = await run(provider, { targetCount: 3, maxDiscoveryRounds: 3 });

    expect(out.questions.map((q) => q.type)).toEqual(['term', 'term', 'short']);
    expect(out.questions.map((q) => q.tag)).toEqual(['类囊体薄膜', 'ATP', '类囊体薄膜']);
    expect(out.accepted.map((c) => c.id)).toEqual(['C1', 'R2C2']);
    expect(out.candidates.map((c) => [c.id, c.code])).toEqual([
      ['C1', 'ACCEPT'], ['C2', 'COMPOUND'], ['R2C1', 'DUPLICATE_CANDIDATE_LABEL'], ['R2C2', 'ACCEPT'],
    ]);
    expect(out.shortfall).toBe(0);
    expect(out.discoveryRounds).toBe(2);
    expect(out.generationRounds).toBe(1);
    expect(out.trace.map((t) => t.stage)).toEqual(['discover', 'adjudicate', 'discover', 'adjudicate', 'generate']);
    expect(out.usage.total_tokens).toBe(150);

    // 第一轮仍看不到旧标签；不足时才告诉发现模型上一轮提出过什么，避免原样重来。
    expect(provider.calls[0].messages[0].content).toContain('预计还需要约 2 个');
    expect(provider.calls[0].messages[0].content).not.toContain(OLD[0]);
    expect(provider.calls[2].messages[0].content).toContain('预计还需要约 1 个');
    expect(provider.calls[2].messages[1].content).toContain('类囊体薄膜');
    expect(provider.calls[2].messages[1].content).toContain('NADPH');
    expect(provider.calls[2].messages[1].content).not.toContain(OLD[0]);
    const secondJudgeInput = JSON.parse(provider.calls[3].messages[1].content);
    expect(secondJudgeInput.previouslyProposed).toEqual(['类囊体薄膜', 'NADPH']);
    expect(secondJudgeInput.candidates.map((c) => c.id)).toEqual(['R2C2']);
    // 只出一次题；获批卡片只含 id/label/claim/剩余名额，不把被拒卡、正文或旧标签带入。
    expect(provider.calls[4].messages[1].content).toContain('"id":"C1"');
    expect(provider.calls[4].messages[1].content).toContain('"id":"R2C2"');
    expect(provider.calls[4].messages[1].content).not.toContain('"id":"C2"');
    expect(provider.calls[4].messages[1].content).not.toContain(OLD[0]);
  });

  it('发现和用剩余名额补出都有硬上限；仍不足就如实报告，不新增未获批主题', async () => {
    const C = { label: 'ATP', claim: '光反应为暗反应提供ATP。', evidence: '光反应为暗反应提供ATP和NADPH', kind: '物质' };
    const provider = providerWith([
      { candidates: [A] },
      { verdicts: [{ id: 'C1', decision: 'accept', code: 'ACCEPT', matchedOld: '', reason: '具体场所' }] },
      { candidates: [C] },
      { verdicts: [{ id: 'R2C1', decision: 'reject', code: 'SAME_SCOPE_AS_OLD', matchedOld: OLD[0], reason: '用于耗尽补找轮次' }] },
      [{ topicId: 'C1', type: 'term', question: '请解释类囊体薄膜。', explanation: '光反应场所。' }],
      [{ topicId: 'C1', type: 'short', question: '光反应在哪里进行？', explanation: '类囊体薄膜。' }],
    ]);
    const out = await run(provider, {
      targetCount: 5, maxDiscoveryRounds: 2, maxGenerationRounds: 2,
    });

    expect(provider.calls).toHaveLength(6);
    expect(out.questions).toHaveLength(2);
    expect(out.questions.every((q) => q.tag === '类囊体薄膜' && q.strategy === 'new')).toBe(true);
    expect(out.accepted.map((c) => c.id)).toEqual(['C1']);
    expect(out.shortfall).toBe(3);
    expect(out.discoveryRounds).toBe(2);
    expect(out.generationRounds).toBe(2);
    expect(out.trace.map((t) => t.stage)).toEqual([
      'discover', 'adjudicate', 'discover', 'adjudicate', 'generate', 'generate',
    ]);
    // 第一次已经用了每主题 1 道，补出只能拿到剩余的 1 个名额。
    expect(JSON.parse(provider.calls[5].messages[1].content).accepted).toEqual([
      expect.objectContaining({ id: 'C1', remaining: 1 }),
    ]);
  });

  it('后续补找失败时保留首轮已获批主题并继续出题，不因追加调用丢掉已有结果', async () => {
    const provider = providerWith([
      { candidates: [A] },
      { verdicts: [{ id: 'C1', decision: 'accept', code: 'ACCEPT', matchedOld: '', reason: '具体场所' }] },
      new Error('补找调用暂时失败'),
      [
        { topicId: 'C1', type: 'term', question: '请解释类囊体薄膜。', explanation: '光反应场所。' },
        { topicId: 'C1', type: 'short', question: '光反应在哪里进行？', explanation: '类囊体薄膜。' },
      ],
    ]);
    const out = await run(provider, { targetCount: 3, maxDiscoveryRounds: 3 });

    expect(provider.calls).toHaveLength(4);
    expect(out.questions).toHaveLength(2);
    expect(out.questions.every((q) => q.tag === '类囊体薄膜')).toBe(true);
    expect(out.shortfall).toBe(1);
    expect(out.accepted.map((c) => c.id)).toEqual(['C1']);
    expect(out.discoveryRounds).toBe(1);
    expect(out.generationRounds).toBe(1);
    expect(out.warnings.join('|')).toContain('补充寻找新考点时模型调用失败');
  });

  it('补出调用失败时保留首轮已出的题，不再追加调用', async () => {
    const provider = providerWith([
      { candidates: [A] },
      { verdicts: [{ id: 'C1', decision: 'accept', code: 'ACCEPT', matchedOld: '', reason: '具体场所' }] },
      [{ topicId: 'C1', type: 'term', question: '请解释类囊体薄膜。', explanation: '光反应场所。' }],
      new Error('补出调用暂时失败'),
    ]);
    const out = await run(provider, { targetCount: 3, maxGenerationRounds: 2 });

    expect(provider.calls).toHaveLength(4);
    expect(out.questions).toHaveLength(1);
    expect(out.questions[0].type).toBe('term');
    expect(out.shortfall).toBe(2);
    expect(out.generationRounds).toBe(1);
    expect(out.warnings.join('|')).toContain('补充出题时模型调用失败');
  });
});
