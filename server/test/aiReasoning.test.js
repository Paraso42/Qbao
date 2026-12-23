'use strict';

const {
  resolveAiTarget,
  resolveReasoningOptions,
  calculateMaxTokens,
  MAX_QUESTION_OUTPUT_TOKENS,
} = require('../src/lib/aiRequest');
const { getProviderConfig, getModelConfig } = require('../src/providers');

describe('ChatECNU 思考模式与模型能力', () => {
  it('ecnu-plus / ecnu-max 的上下文、输出、图像与思考能力与官方文档一致', () => {
    const plus = getModelConfig('ecnu', 'ecnu-plus');
    expect(plus.context).toBe(524288);
    expect(plus.maxOutput).toBe(262144);
    expect(plus.vision).toBe(true);
    expect(plus.thinking).toBe(true);
    expect(plus.reasoningEfforts).toEqual(['low', 'high', 'xhigh']);
    expect(plus.defaultReasoningEffort).toBe('high');
    expect(plus.concurrency).toBe(5);

    const max = getModelConfig('ecnu', 'ecnu-max');
    expect(max.context).toBe(524288);
    expect(max.maxOutput).toBe(262144);
    expect(max.vision).toBe(true);
    expect(max.thinking).toBe(true);
    expect(max.reasoningEfforts).toEqual(['low', 'high', 'max']);
    expect(max.defaultReasoningEffort).toBe('high');
    expect(max.concurrency).toBe(3);

    const provider = getProviderConfig('ecnu');
    expect(provider.capabilities.vision).toBe(true);
    expect(provider.capabilities.thinking).toBe(true);
    expect(provider.capabilities.maxContext).toBe(524288);
    expect(provider.capabilities.maxOutput).toBe(262144);
    expect(provider.capabilities.streaming).toBe(true);
    // 旧配置里的 turbo 仍可用，能力等同 plus。
    expect(getModelConfig('ecnu', 'ecnu-turbo').aliasOf).toBe('ecnu-plus');
    expect(getModelConfig('ecnu', 'ecnu-turbo').thinking).toBe(true);
  });

  it('ecnu-turbo 历史别名在服务端收敛为 ecnu-plus 再调用上游', () => {
    const target = resolveAiTarget('ecnu', 'ecnu-turbo');
    expect(target.model).toBe('ecnu-plus');
    expect(target.modelConfig.aliasOf).toBe('ecnu-plus');
  });

  it('开启思考时默认取模型自己的默认档位，显式档位必须受支持', () => {
    const plus = resolveAiTarget('ecnu', 'ecnu-plus');
    expect(resolveReasoningOptions({ enabled: true }, plus)).toEqual({
      thinking: true,
      reasoning_effort: 'high',
    });
    expect(resolveReasoningOptions({ enabled: true, effort: 'xhigh' }, plus)).toEqual({
      thinking: true,
      reasoning_effort: 'xhigh',
    });

    const max = resolveAiTarget('ecnu', 'ecnu-max');
    expect(resolveReasoningOptions({ enabled: true, effort: 'max' }, max)).toEqual({
      thinking: true,
      reasoning_effort: 'max',
    });
    expect(() => resolveReasoningOptions({ enabled: true, effort: 'medium' }, max))
      .toThrow(/不支持思考强度/);
    expect(() => resolveReasoningOptions({ enabled: true, effort: 'medium' }, plus))
      .toThrow(/不支持思考强度/);
  });

  it('关闭思考时不发送档位，且不允许「只传强度」', () => {
    const target = resolveAiTarget('ecnu', 'ecnu-max');
    expect(resolveReasoningOptions(undefined, target)).toEqual({ thinking: false });
    expect(resolveReasoningOptions({ enabled: false }, target)).toEqual({ thinking: false });
    expect(() => resolveReasoningOptions({ enabled: false, effort: 'high' }, target))
      .toThrow(/仅在开启思考模式/);
  });

  it('DeepSeek 新模型支持思考；关闭时显式禁用，旧模型仍按模型能力拒绝', () => {
    const deepseek = resolveAiTarget('deepseek', 'deepseek-flash');
    expect(resolveReasoningOptions({ enabled: true }, deepseek)).toEqual({
      thinking: true,
      reasoning_effort: 'high',
    });
    expect(resolveReasoningOptions({ enabled: true, effort: 'max' }, deepseek)).toEqual({
      thinking: true,
      reasoning_effort: 'max',
    });
    expect(resolveReasoningOptions({ enabled: false }, deepseek)).toEqual({
      thinking: false,
      thinking_disabled: true,
    });

    const noThinking = resolveAiTarget('openai', 'gpt-4o');
    expect(() => resolveReasoningOptions({ enabled: true }, noThinking))
      .toThrow(/当前模型不支持思考模式/);
  });

  it('应用级最大输出限制生效，并受各模型 maxOutput 约束', () => {
    const plus = resolveAiTarget('ecnu', 'ecnu-plus');
    expect(calculateMaxTokens(100, 1, plus.providerConfig, plus.modelConfig)).toBe(4396);
    expect(calculateMaxTokens(400000, 200, plus.providerConfig, plus.modelConfig))
      .toBe(MAX_QUESTION_OUTPUT_TOKENS);
    expect(calculateMaxTokens(1, 0, plus.providerConfig, plus.modelConfig)).toBe(4096);

    const max = resolveAiTarget('ecnu', 'ecnu-max');
    expect(calculateMaxTokens(1, 0, max.providerConfig, max.modelConfig)).toBe(4096);
    const deepseek = resolveAiTarget('deepseek', 'deepseek-v4-flash');
    expect(calculateMaxTokens(1, 0, deepseek.providerConfig, deepseek.modelConfig)).toBe(4096);
  });
});
