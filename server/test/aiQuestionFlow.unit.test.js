'use strict';

const { buildQuestionContext, DEFAULT_SYSTEM_PROMPT } = require('../src/services/aiQuestionContext');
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
    expect(normal.systemPrompt).toBe(DEFAULT_SYSTEM_PROMPT);
    expect(normal.systemPrompt).toContain('只输出纯JSON数组');
    expect(normal.systemPrompt).toContain('\\sum');

    const deepseek = await buildQuestionContext({
      userId: 1,
      chapterId: null,
      textContent: '资料',
      typeCounts: { single: 1, judge: 0, term: 0, short: 0 },
      providerName: 'deepseek',
    });
    expect(deepseek.systemPrompt).toContain('{"questions": [...]}');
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
