'use strict';

// ChatECNU / OpenAI-compatible 多模态输入的共享校验与消息组装。
// 图片由客户端压缩后以 data URL 传入；也允许公开的 http(s) 图片链接，
// 由上游模型服务抓取（本服务端不代抓，避免 SSRF）。
// data URL 会随「AI 请求体」和任务 request_json 传输/保存，必须有硬上限。

const MAX_AI_IMAGES = 6;
// 单张 data URL 字符上限（约 6MB 原始字节），低于 ChatECNU 官方 10MB 单图上限，
// 留出 JSON 请求体和文本资料的空间。
const MAX_AI_IMAGE_URL_CHARS = 8 * 1024 * 1024;
// 一次出题全部图片 data URL 的字符上限（约 6.4MB 原始字节）。
const MAX_AI_IMAGE_TOTAL_CHARS = 8.5 * 1024 * 1024;
const MAX_AI_IMAGE_REMOTE_URL_CHARS = 2048;

const DATA_IMAGE_URL_RE = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/i;

function isRemoteAiImageUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value.trim());
}

// 返回 { ok, kind, error }。用于 zod refine 与接口层共用，避免两处规则漂移。
function parseAiImageUrl(value) {
  if (typeof value !== 'string') return { ok: false, error: '图片地址必须是字符串' };
  const raw = value.trim();
  if (!raw) return { ok: false, error: '图片地址不能为空' };

  if (/^https?:\/\//i.test(raw)) {
    if (raw.length > MAX_AI_IMAGE_REMOTE_URL_CHARS) {
      return { ok: false, error: '图片链接过长（最多 ' + MAX_AI_IMAGE_REMOTE_URL_CHARS + ' 字符）' };
    }
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return { ok: true, kind: 'remote' };
      }
    } catch {
      // 落到下方统一错误
    }
    return { ok: false, error: '图片链接格式无效' };
  }

  if (/^data:image\//i.test(raw)) {
    if (!DATA_IMAGE_URL_RE.test(raw)) {
      return { ok: false, error: '仅支持 png/jpeg/webp 的 base64 图片' };
    }
    if (raw.length > MAX_AI_IMAGE_URL_CHARS) {
      return { ok: false, error: '单张图片过大（最多约 6MB）' };
    }
    return { ok: true, kind: 'data' };
  }

  return { ok: false, error: '图片必须是 http(s) 链接或 png/jpeg/webp 的 base64 data URL' };
}

function totalAiImageChars(images) {
  if (!Array.isArray(images)) return 0;
  return images.reduce((sum, item) => sum + (typeof item === 'string' ? item.trim().length : 0), 0);
}

function targetSupportsVision(target) {
  if (!target) return false;
  if (target.modelConfig && typeof target.modelConfig.vision === 'boolean') {
    return target.modelConfig.vision;
  }
  const caps = target.providerConfig && target.providerConfig.capabilities;
  return !!(caps && caps.vision === true);
}

// 在 /ai/generate 与任务创建前调用：不支持图像的模型尽早 422，而不是把
// 图片悄悄丢掉或让上游返回晦涩错误。
function assertImagesSupported(target, images) {
  if (!Array.isArray(images) || images.length === 0) return;
  const { ApiError } = require('./ApiError');
  if (!targetSupportsVision(target)) {
    throw new ApiError(
      422,
      '当前模型不支持图像理解：' +
        ((target && target.providerConfig && target.providerConfig.id) || '?') +
        '/' +
        ((target && target.model) || '?')
    );
  }
  // Gemini 协议 inlineData 只接受内联字节；远程图片需要服务端代抓，暂不开放。
  // 这里按当前协议判断，而不是 provider id：高级设置允许把 DeepSeek 等记录切到 Gemini。
  if (target.providerConfig.apiStyle === 'gemini' && images.some(isRemoteAiImageUrl)) {
    throw new ApiError(422, 'Gemini 暂不支持远程图片链接，请使用本地上传的图片');
  }
}

// 无图片时保持历史行为（纯字符串），避免影响所有既有提示词与测试。
// 有图片时按 ChatECNU/OpenAI 兼容格式组装 content 数组。
function buildAiUserContent(text, images) {
  const body = typeof text === 'string' ? text : '';
  const list = Array.isArray(images) ? images : [];
  if (list.length === 0) return body;
  const parts = [{ type: 'text', text: body.trim() || '请根据以下图片资料完成任务。' }];
  for (const url of list) {
    parts.push({ type: 'image_url', image_url: { url } });
  }
  return parts;
}

function buildAiMessages(systemPrompt, userText, images) {
  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: buildAiUserContent(userText, images) },
  ];
}

module.exports = {
  MAX_AI_IMAGES,
  MAX_AI_IMAGE_URL_CHARS,
  MAX_AI_IMAGE_TOTAL_CHARS,
  MAX_AI_IMAGE_REMOTE_URL_CHARS,
  parseAiImageUrl,
  totalAiImageChars,
  targetSupportsVision,
  assertImagesSupported,
  isRemoteAiImageUrl,
  buildAiUserContent,
  buildAiMessages,
};
