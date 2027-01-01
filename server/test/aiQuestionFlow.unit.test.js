'use strict';

const { buildQuestionContext, buildDefaultSystemPrompt } = require('../src/services/aiQuestionContext');
const { parseQuestionArray, buildCallOptions } = require('../src/services/aiQuestionRequest');
const { responseFormatFor } = require('../src/lib/aiResponseFormat');

describe('AI 出题共享上下文与请求层', () => {
  it('默认提示词包含 JSON 与 LaTeX 约束；DeepSeek 额外要求对象包装', async () => {
    const normal = await buildQuestionContext({
      userId: 1,
      chapterId: null,
      textContent: '资料',
      typeCounts: { single: 1, judge: 0, term: 0, short: 0 },
    });
    expect(normal.systemPrompt).toBe(buildDefaultSystemPrompt({ single: 1, judge: 0, multi: 0, term: 0, short: 0 }));
    expect(normal.systemPrompt).toContain('只输出纯JSON数组');
    expect(normal.systemPrompt).toContain('\\sum');
    expect(normal.systemPrompt).not.toContain('判断题(judge)');
    expect(normal.systemPrompt).not.toContain('不定项选择题(multi)');
    expect(normal.systemPrompt).not.toContain('名词解释(term)');
    expect(normal.systemPrompt).not.toContain('简答题(short)');

    const deepseek = await buildQuestionContext({
      userId: 1,
      chapterId: null,
      textContent: '资料',
      typeCounts: { single: 1, judge: 0, term: 0, short: 0 },
      providerName: 'deepseek',
    });
    expect(deepseek.systemPrompt).toContain('{"questions": [...]}');
  });

  it('不定项提示词遵循选项数/正确项设置；题量为 0 时整段不出现', () => {
    const prompt = buildDefaultSystemPrompt(
      { single: 0, judge: 0, multi: 2, term: 0, short: 0 },
      { multi: { optionCount: 6, allowSingleCorrect: false, allowAllCorrect: false } }
    );
    expect(prompt).toContain('options必须恰好6个选项');
    expect(prompt).toContain('2~5个正确项下标');
    expect(prompt).toContain('不能只有一个正确项');
    expect(prompt).toContain('不能所有选项都正确');
    expect(prompt).toContain('只生成以下题型，未列出的题型不要生成：multi');
    expect(prompt).not.toContain('单选题(single)');
    expect(prompt).not.toContain('判断题(judge)');

    const noMulti = buildDefaultSystemPrompt({ single: 1, judge: 0, multi: 0, term: 0, short: 0 });
    expect(noMulti).not.toContain('不定项');
    expect(noMulti).not.toContain('multi');
  })

  it('提示词使用 选择→不定项→判断→名解→简答 的顺序，未出题的题型跳过', () => {
    const all = buildDefaultSystemPrompt({ single: 1, judge: 1, multi: 1, term: 1, short: 1 });
    expect(all).toContain('只生成以下题型，未列出的题型不要生成：single/multi/judge/term/short');
    expect(all).toContain('输出顺序：单选题→不定项选择题→判断题→名词解释→简答题');

    const subset = buildDefaultSystemPrompt({ single: 2, judge: 0, multi: 1, term: 0, short: 3 });
    expect(subset).toContain('只生成以下题型，未列出的题型不要生成：single/multi/short');
    expect(subset).toContain('输出顺序：单选题→不定项选择题→简答题');
    expect(subset).not.toContain('判断题');
    expect(subset).not.toContain('名词解释');
  });

  it('只有图片没有文本时使用图片提示，并组装多模态 user content', async () => {
    const image = 'data:image/png;base64,AAAA';
    const ctx = await buildQuestionContext({
      userId: 1,
      chapterId: null,
      textContent: '',
      imageUrls: [image],
      typeCounts: { single: 1, judge: 0, term: 0, short: 0 },
    });
    expect(ctx.userText).toContain('请根据以下图片资料出题');
    expect(ctx.messages[1].content).toEqual([
      { type: 'text', text: ctx.userText },
      { type: 'image_url', image_url: { url: image } },
    ]);
  });

  it('没有任何可用文本或图片资料时拒绝构建上下文，不生成通用练习题', async () => {
    await expect(buildQuestionContext({
      userId: 1,
      chapterId: null,
      textContent: '   ',
      typeCounts: { single: 1, judge: 0, term: 0, short: 0 },
    })).rejects.toThrow('没有可用的复习资料');
  });

  it('解析器兼容代码块、对象包装与尾随逗号', () => {
    const json = JSON.stringify([{
      id: 'q1', type: 'single', question: '1+1=?', options: ['1', '2', '3', '4'],
      answer: 1, tag: '算术', strategy: 'new', explanation: '等于 2。',
    }]);
    expect(parseQuestionArray('```json\n' + json + '\n```')).toHaveLength(1);
    expect(parseQuestionArray('{"questions": ' + json + '}')).toHaveLength(1);
    expect(parseQuestionArray('[' + json.slice(1, -1) + ',]')).toHaveLength(1);
    expect(parseQuestionArray('这不是 JSON')).toEqual([]);
  });

  it('响应格式按 Provider 能力选择，思考参数原样透传', () => {
    const schemaProvider = { supportsJsonSchema: () => true };
    expect(responseFormatFor({ provider: schemaProvider, providerName: 'ecnu', model: 'ecnu-plus' }))
      .toMatchObject({ type: 'json_schema', json_schema: { name: 'questions' } });
    expect(responseFormatFor({ provider: { supportsJsonSchema: () => false }, providerName: 'deepseek', model: 'deepseek-v4-flash' }))
      .toEqual({ type: 'json_object' });
    expect(responseFormatFor({ provider: { supportsJsonSchema: () => false }, providerName: 'gemini', model: 'gemini-2.5-flash' }))
      .toBeNull();

    const opts = buildCallOptions({
      provider: { supportsJsonSchema: () => true },
      providerName: 'ecnu',
      model: 'ecnu-max',
      maxTokens: 8192,
      reasoning: { thinking: true, reasoning_effort: 'max' },
    });
    expect(opts).toMatchObject({
      temperature: 0.7,
      max_tokens: 8192,
      thinking: true,
      reasoning_effort: 'max',
      response_format: { type: 'json_schema' },
    });
  });
});
