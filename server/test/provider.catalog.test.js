'use strict';

const {
  getAllProviderCatalogEntries,
  getProviderCatalogEntry,
  getModelCatalogEntry,
} = require('../src/providers/catalog');

describe('AI Provider Catalog', () => {
  it('四个官方 Provider 都具备能力描述', () => {
    const providers = getAllProviderCatalogEntries();
    expect(providers.map((p) => p.id).sort()).toEqual(['deepseek', 'ecnu', 'gemini', 'openai']);

    for (const provider of providers) {
      expect(provider.capabilities).toBeTruthy();
      expect(provider.defaults).toBeTruthy();
      expect(provider.models.length).toBeGreaterThan(0);
    }
  });

  it('ecnu-turbo 已补入目录，前端旧配置不失效', () => {
    expect(getModelCatalogEntry('ecnu', 'ecnu-turbo')).toBeTruthy();
  });

  it('ChatECNU 当前官方能力：plus / max 均为 512K 输入、256K 输出，plus 不再支持 medium', () => {
    const plus = getModelCatalogEntry('ecnu', 'ecnu-plus');
    const max = getModelCatalogEntry('ecnu', 'ecnu-max');
    for (const model of [plus, max]) {
      expect(model.context).toBe(524288);
      expect(model.maxOutput).toBe(262144);
    }
    expect(plus.reasoningEfforts).toEqual(['low', 'high', 'xhigh']);
    expect(max.reasoningEfforts).toEqual(['low', 'high', 'max']);
  });

  it('ecnu-max 排在首位并标记为推荐，默认模型与实际列表一致', () => {
    const provider = getProviderCatalogEntry('ecnu');
    expect(provider.models[0].id).toBe('ecnu-max');
    expect(provider.models[0].recommended).toBe(true);
    expect(provider.models.find((m) => m.id === 'ecnu-plus').recommended).toBeUndefined();
  });

  it('ChatECNU 目录带官方获取入口，旧别名标记为 legacy', () => {
    const provider = getProviderCatalogEntry('ecnu');
    expect(provider.keyHelpUrl).toContain('aiconsole.ecnu.edu.cn');
    expect(provider.docsUrl).toContain('developer.ecnu.edu.cn');
    expect(getModelCatalogEntry('ecnu', 'ecnu-turbo').legacy).toBe(true);
    expect(getModelCatalogEntry('ecnu', 'ecnu-plus').legacy).toBeUndefined();
  });

  it('未知 Provider 与不匹配模型返回 null', () => {
    expect(getProviderCatalogEntry('unknown')).toBeNull();
    expect(getModelCatalogEntry('deepseek', 'gpt-4o')).toBeNull();
  });
});
