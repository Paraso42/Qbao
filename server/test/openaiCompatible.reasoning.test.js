'use strict';

const { createOpenAICompatibleProvider } = require('../src/providers/openaiCompatible');

function jsonResponse(payload, options = {}) {
  const status = options.status || 200;
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const headers = options.headers || {};
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: options.statusText || 'OK',
    headers: { get: (name) => headers[String(name).toLowerCase()] || null },
    text: async () => text,
  };
}

const okPayload = {
  id: 'chatcmpl-test',
  object: 'chat.completion',
  choices: [{ index: 0, message: { role: 'assistant', content: '{"ok":true}' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
};

const messages = [
  { role: 'system', content: 'system' },
  { role: 'user', content: 'user' },
];

function makeProvider(overrides = {}) {
  return createOpenAICompatibleProvider({
    name: 'test-ecnu',
    baseUrl: 'https://example.test/v1',
    defaultModel: 'ecnu-plus',
    envKey: 'TEST_ECNU_KEY',
    ...overrides,
  });
}

describe('OpenAI-compatible 适配器：ChatECNU 思考模式', () => {
  const originalFetch = global.fetch;
  afterEach(() => { global.fetch = originalFetch; });

  it('思考开启时发送 thinking 与 reasoning_effort，关闭时不发送任何思考字段', async () => {
    const bodies = [];
    global.fetch = async (url, opts) => {
      bodies.push(JSON.parse(opts.body));
      return jsonResponse(okPayload);
    };
    const provider = makeProvider();

    await provider.chatCompletions('sk-test', 'ecnu-max', messages, {
      max_tokens: 100,
      thinking: true,
      reasoning_effort: 'max',
    });
    await provider.chatCompletions('sk-test', 'ecnu-max', messages, {
      max_tokens: 100,
      thinking: false,
    });
    await provider.chatCompletions('sk-test', 'ecnu-max', messages, {
      max_tokens: 100,
      thinking: false,
      thinking_disabled: true,
    });

    expect(bodies[0].thinking).toEqual({ type: 'enabled' });
    expect(bodies[0].reasoning_effort).toBe('max');
    expect(bodies[1]).not.toHaveProperty('thinking');
    expect(bodies[1]).not.toHaveProperty('reasoning_effort');
    expect(bodies[2].thinking).toEqual({ type: 'disabled' });
  });

  it('多模态 content 数组不会影响请求与文本长度日志', async () => {
    let captured = null;
    global.fetch = async (url, opts) => {
      captured = JSON.parse(opts.body);
      return jsonResponse(okPayload);
    };
    const provider = makeProvider();
    const multimodal = [
      { role: 'system', content: 'system' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '看图出题' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ],
      },
    ];
    await provider.chatCompletions('sk-test', 'ecnu-plus', multimodal, { max_tokens: 100 });
    expect(captured.messages[1].content).toEqual(multimodal[1].content);
  });

  it('上游 429 时释放并发槽位、退避并重试', async () => {
    let count = 0;
    global.fetch = async () => {
      count += 1;
      if (count === 1) {
        return jsonResponse('{"error":"busy"}', {
          status: 429,
          statusText: 'Too Many Requests',
          headers: { 'retry-after': '0' },
        });
      }
      return jsonResponse(okPayload);
    };
    const provider = makeProvider({
      concurrencyForModel: () => 1,
      retryOn429: true,
      rateLimitBaseDelayMs: 0,
      rateLimitMaxDelayMs: 0,
      queue: { maxQueue: 2, maxWaitMs: 1000 },
    });

    const result = await provider.chatCompletions('sk-test', 'ecnu-plus', messages, { max_tokens: 100 });
    expect(count).toBe(2);
    expect(result.id).toBe('chatcmpl-test');
  });

  it('同一 Provider + Key + 模型遵守并发上限，超额请求排队等待', async () => {
    let started = 0;
    const resolvers = [];
    global.fetch = async () => {
      started += 1;
      return new Promise((resolve) => { resolvers.push(resolve); });
    };
    const provider = makeProvider({
      concurrencyForModel: () => 1,
      retryOn429: false,
      queue: { maxQueue: 4, maxWaitMs: 1000 },
    });

    const first = provider.chatCompletions('sk-test', 'ecnu-plus', messages, { max_tokens: 100 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toBe(1);

    const second = provider.chatCompletions('sk-test', 'ecnu-plus', messages, { max_tokens: 100 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(started).toBe(1);

    resolvers[0](jsonResponse(okPayload));
    await first;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(started).toBe(2);

    resolvers[1](jsonResponse(okPayload));
    await second;
    expect(started).toBe(2);
  });
});
