'use strict';

const {
  MAX_AI_IMAGES,
  MAX_AI_IMAGE_TOTAL_CHARS,
  parseAiImageUrl,
  buildAiUserContent,
  buildAiMessages,
  assertImagesSupported,
} = require('../src/lib/aiImages');
const { resolveAiTarget } = require('../src/lib/aiRequest');
const { aiGenerateBodySchema } = require('../src/schemas/ai.schema');
const { buildSelfCheckMessages } = require('../src/services/aiSelfCheck');

const PNG = 'data:image/png;base64,AAAA';
const JPEG = 'data:image/jpeg;base64,AAAA';
const WEBP = 'data:image/webp;base64,AAAA';

describe('AI 图像输入校验与消息组装', () => {
  it('接受 png/jpeg/webp data URL 与 http(s) 链接，拒绝 gif 与非法协议', () => {
    for (const url of [PNG, JPEG, WEBP, 'https://example.com/a.png']) {
      expect(parseAiImageUrl(url).ok).toBe(true);
    }
    expect(parseAiImageUrl('data:image/gif;base64,AAAA').ok).toBe(false);
    expect(parseAiImageUrl('data:image/png,notbase64').ok).toBe(false);
    expect(parseAiImageUrl('ftp://example.com/a.png').ok).toBe(false);
  });

  it('zod 限制图片数量与单图/总量体积', () => {
    const base = { textContent: '资料' };
    expect(aiGenerateBodySchema.safeParse({ ...base, imageUrls: [PNG] }).success).toBe(true);
    expect(aiGenerateBodySchema.safeParse({
      ...base,
      imageUrls: Array(MAX_AI_IMAGES + 1).fill(PNG),
    }).success).toBe(false);
    expect(aiGenerateBodySchema.safeParse({
      ...base,
      imageUrls: ['data:image/gif;base64,AAAA'],
    }).success).toBe(false);

    const huge = 'data:image/png;base64,' + 'A'.repeat(Math.floor(MAX_AI_IMAGE_TOTAL_CHARS / 2) + 1024);
    const res = aiGenerateBodySchema.safeParse({ ...base, imageUrls: [huge, huge] });
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.issues.some((issue) => issue.message.includes('总体积过大'))).toBe(true);
    }
  });

  it('无图片时保持字符串 content（兼容既有提示词）；有图片时组装 text + image_url', () => {
    expect(buildAiUserContent('文字资料', [])).toBe('文字资料');
    expect(buildAiUserContent('', [PNG])).toEqual([
      { type: 'text', text: '请根据以下图片资料完成任务。' },
      { type: 'image_url', image_url: { url: PNG } },
    ]);
  });

  it('按模型能力拦截图像输入（DeepSeek Flash 支持，DeepSeek Pro 不支持，ECNU 支持）', () => {
    expect(() => assertImagesSupported(resolveAiTarget('deepseek', 'deepseek-flash'), [PNG]))
      .not.toThrow();
    expect(() => assertImagesSupported(resolveAiTarget('deepseek', 'deepseek-v4-pro'), [PNG]))
      .toThrow(/不支持图像理解/);
    expect(() => assertImagesSupported(resolveAiTarget('ecnu', 'ecnu-max'), [PNG]))
      .not.toThrow();
    // 远程图片链接对 Gemini 走单独拦截（当前实现只支持 data URL）
    expect(() => assertImagesSupported(resolveAiTarget('gemini', 'gemini-2.5-flash'), ['https://example.com/a.png']))
      .toThrow(/远程图片链接/);
    expect(() => assertImagesSupported(resolveAiTarget('gemini', 'gemini-2.5-flash'), [PNG]))
      .not.toThrow();
  });

  it('自检消息在带图时使用多模态 content，不带图时仍为字符串', () => {
    const plain = buildSelfCheckMessages('资料原文', [{ question: 'q' }], {});
    expect(typeof plain[1].content).toBe('string');

    const withImage = buildSelfCheckMessages('资料原文', [{ question: 'q' }], { images: [PNG] });
    expect(Array.isArray(withImage[1].content)).toBe(true);
    expect(withImage[1].content[1]).toEqual({ type: 'image_url', image_url: { url: PNG } });
  });

  it('buildAiMessages 保留 system 角色并携带多模态 user content', () => {
    const messages = buildAiMessages('system', '看图出题', [PNG]);
    expect(messages[0]).toEqual({ role: 'system', content: 'system' });
    expect(Array.isArray(messages[1].content)).toBe(true);
    expect(messages[1].content[0]).toEqual({ type: 'text', text: '看图出题' });
  });
});
