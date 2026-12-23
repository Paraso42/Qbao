'use strict';

const dns = require('node:dns').promises;
const { resolveAiTarget, resolveReasoningOptions, calculateMaxTokens } = require('../src/lib/aiRequest');
const { responseFormatFor } = require('../src/lib/aiResponseFormat');
const {
  validateAiBaseUrl,
  assertSafeAiBaseUrl,
  isPrivateIp,
  isPrivateHostname,
} = require('../src/lib/aiEndpoint');

const customModel = {
  id: 'my-model',
  name: '我的模型',
  streaming: true,
  jsonSchema: true,
  jsonObject: true,
  vision: true,
  thinking: true,
  reasoningEfforts: ['low', 'max'],
  defaultReasoningEffort: 'max',
  context: 200000,
  maxOutput: 8192,
  explicitThinkingDisable: true,
};

describe('AI 高级设置：覆盖解析与安全边界', () => {
  it('自定义模型可覆盖能力，未声明字段仍继承同名内置模型', () => {
    const target = resolveAiTarget('deepseek', 'my-model', {
      baseUrl: 'https://8.8.8.8/v1',
      protocol: 'openai-compatible',
      modelConfig: customModel,
    });

    expect(target.provider.name).toBe('deepseek');
    expect(target.model).toBe('my-model');
    expect(target.isCustomBaseUrl).toBe(true);
    expect(target.providerConfig.baseUrl).toBe('https://8.8.8.8/v1');
    expect(target.modelConfig.vision).toBe(true);
    expect(target.modelConfig.context).toBe(200000);
    expect(target.modelConfig.maxOutput).toBe(8192);
    expect(calculateMaxTokens(1, 0, target.providerConfig, target.modelConfig)).toBe(4096);
  });

  it('协议切换会选到 Gemini 原生适配器，请求结构仍保留模型覆盖', () => {
    const target = resolveAiTarget('deepseek', 'deepseek-flash', { protocol: 'gemini' });
    expect(target.provider.name).toBe('gemini');
    expect(target.providerConfig.apiStyle).toBe('gemini');
    expect(target.modelConfig.vision).toBe(true);
    expect(responseFormatFor({
      provider: target.provider,
      providerName: 'deepseek',
      model: target.model,
      modelConfig: target.modelConfig,
    })).toBeNull();
  });

  it('覆盖的 JSON 能力直接决定 response_format', () => {
    const target = resolveAiTarget('deepseek', 'my-model', { modelConfig: customModel });
    expect(responseFormatFor({
      provider: target.provider,
      providerName: 'deepseek',
      model: target.model,
      modelConfig: target.modelConfig,
    }).type).toBe('json_schema');

    const noFormat = resolveAiTarget('deepseek', 'my-model', {
      modelConfig: { id: 'my-model', jsonSchema: false, jsonObject: false },
    });
    expect(responseFormatFor({
      provider: noFormat.provider,
      providerName: 'deepseek',
      model: noFormat.model,
      modelConfig: noFormat.modelConfig,
    })).toBeNull();
  });

  it('模型覆盖 id 与请求模型不一致时拒绝', () => {
    expect(() => resolveAiTarget('deepseek', 'my-model', {
      modelConfig: { id: 'other-model' },
    })).toThrow(/模型覆盖配置与请求模型不一致/);
  });

  it('DeepSeek 覆盖可按模型声明思考档位，关闭时显式禁用', () => {
    const target = resolveAiTarget('deepseek', 'my-model', { modelConfig: customModel });
    expect(resolveReasoningOptions({ enabled: true }, target)).toEqual({
      thinking: true,
      reasoning_effort: 'max',
    });
    expect(resolveReasoningOptions({ enabled: true, effort: 'low' }, target)).toEqual({
      thinking: true,
      reasoning_effort: 'low',
    });
    expect(resolveReasoningOptions({ enabled: false }, target)).toEqual({
      thinking: false,
      thinking_disabled: true,
    });
    expect(() => resolveReasoningOptions({ enabled: true, effort: 'medium' }, target))
      .toThrow(/不支持思考强度/);
  });

  it('自定义地址只接受公网 HTTPS，且不包含凭据/查询参数/片段', () => {
    expect(validateAiBaseUrl('https://api.cloudflare.com/v1/').value).toBe('https://api.cloudflare.com/v1');
    expect(validateAiBaseUrl('http://api.cloudflare.com/v1').ok).toBe(false);
    expect(validateAiBaseUrl('https://user:pass@api.cloudflare.com/v1').ok).toBe(false);
    expect(validateAiBaseUrl('https://api.cloudflare.com/v1?key=x').ok).toBe(false);
    expect(validateAiBaseUrl('https://127.0.0.1/v1').ok).toBe(false);
    expect(validateAiBaseUrl('https://169.254.169.254/v1').ok).toBe(false);
    expect(validateAiBaseUrl('https://[::1]/v1').ok).toBe(false);
  });

  it('保留网段与私有域名识别覆盖常见 SSRF 形式', () => {
    expect(isPrivateIp('10.0.0.1')).toBe(true);
    expect(isPrivateIp('172.16.0.1')).toBe(true);
    expect(isPrivateIp('192.168.1.1')).toBe(true);
    expect(isPrivateIp('8.8.8.8')).toBe(false);
    expect(isPrivateIp('::1')).toBe(true);
    expect(isPrivateIp('2606:4700:4700::1111')).toBe(false);
    expect(isPrivateHostname('localhost')).toBe(true);
    expect(isPrivateHostname('service.internal')).toBe(true);
    expect(isPrivateHostname('api.cloudflare.com')).toBe(false);
  });

  it('异步校验会拒绝解析到内网的域名', async () => {
    const lookup = vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '10.1.2.3', family: 4 },
    ]);
    try {
      await expect(assertSafeAiBaseUrl('https://api.cloudflare.com/v1'))
        .rejects.toThrow(/解析到了本机、内网或保留 IP/);
    } finally {
      lookup.mockRestore();
    }
  });
});
