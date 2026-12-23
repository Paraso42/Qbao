'use strict';

// 非流式出题的请求层：消息体 → 上游调用 → 解析 → 纠正性重试。
// 直连 /ai/generate 与后台任务队列共用这一层，保证结构化输出、图片、思考参数
// 与 JSON 纠错在两条路径上完全一致。

const { buildAiMessages } = require('../lib/aiImages');
const { responseFormatFor } = require('../lib/aiResponseFormat');
const { normalizeQuestions, repairJson } = require('./aiQuestionParser');

const JSON_RETRY_MAX = 2;

// 上游可能返回代码块、前后解释文字、对象包装或尾随逗号。统一清洗后再交给
// 题目解析器；无法解析时返回空数组（由调用方决定是否纠错/报错）。
function parseQuestionArray(content) {
  let cleaned = String(content || '').trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '');
  const jsonMatch = cleaned.match(/\[[\s\S]*\]/);
  if (jsonMatch) cleaned = jsonMatch[0];
  // 模型常在数组/对象末尾多写逗号，JSON.parse 会直接失败。
  cleaned = cleaned.replace(/,\s*([}\]])/g, '$1');
  try {
    return normalizeQuestions(JSON.parse(repairJson(cleaned)));
  } catch {
    return [];
  }
}

function buildCallOptions({ provider, providerName, model, modelConfig, maxTokens, reasoning, signal }) {
  const opts = {
    temperature: 0.7,
    max_tokens: maxTokens,
    ...(reasoning || {}),
  };
  if (signal) opts.signal = signal;
  const format = responseFormatFor({ provider, providerName, model, modelConfig });
  if (format) opts.response_format = format;
  return opts;
}

function completionText(completion) {
  if (!completion || !Array.isArray(completion.choices) || !completion.choices[0]) return '';
  const message = completion.choices[0].message;
  return message && typeof message.content === 'string' ? message.content : '';
}

async function retryJsonQuestions({
  provider,
  apiKey,
  model,
  modelConfig,
  providerName,
  systemPrompt,
  userText,
  maxTokens,
  reasoning,
  imageUrls,
  signal,
  lastRaw,
}) {
  for (let attempt = 1; attempt <= JSON_RETRY_MAX; attempt++) {
    if (signal && signal.aborted) return null;
    const format = responseFormatFor({ provider, providerName, model, modelConfig });
    const outputRequirement = format && format.type === 'json_object'
      ? '一个合法的 JSON 对象 {"questions": [...]}'
      : '纯JSON数组';
    const correction =
      '\n\n重要：你上次返回了无效JSON，错误是：' + String(lastRaw || '').slice(0, 500) +
      '。请修正后重新输出' + outputRequirement + '，不要包含任何其他文字、代码块标记或解释。';
    const messages = buildAiMessages(systemPrompt, userText + correction, imageUrls);
    const opts = buildCallOptions({ provider, providerName, model, modelConfig, maxTokens, reasoning, signal });
    try {
      const completion = await provider.chatCompletions(apiKey, model, messages, opts);
      const out = completionText(completion);
      const parsed = parseQuestionArray(out);
      if (parsed.length > 0) {
        console.log('[ai] json retry ok (attempt=' + attempt + '), questions=' + parsed.length);
        return parsed;
      }
      lastRaw = out;
    } catch (e) {
      if (signal && signal.aborted) return null;
      console.warn('[ai] json retry failed (attempt=' + attempt + '): ' + e.message);
      lastRaw = e.message;
    }
  }
  return null;
}

async function requestNonStreamQuestions({
  provider,
  apiKey,
  model,
  modelConfig,
  providerName,
  systemPrompt,
  userText,
  maxTokens,
  reasoning,
  imageUrls,
  signal,
}) {
  const messages = buildAiMessages(systemPrompt, userText, imageUrls);
  const opts = buildCallOptions({ provider, providerName, model, modelConfig, maxTokens, reasoning, signal });
  const completion = await provider.chatCompletions(apiKey, model, messages, opts);
  const raw = completionText(completion);
  let questions = parseQuestionArray(raw);
  if (questions.length === 0) {
    const retried = await retryJsonQuestions({
      provider,
      apiKey,
      model,
      modelConfig,
      providerName,
      systemPrompt,
      userText,
      maxTokens,
      reasoning,
      imageUrls,
      signal,
      lastRaw: raw,
    });
    if (retried && retried.length > 0) questions = retried;
  }
  return {
    questions,
    completion,
    usage: completion && completion.usage ? completion.usage : null,
    raw,
  };
}

module.exports = {
  JSON_RETRY_MAX,
  parseQuestionArray,
  retryJsonQuestions,
  requestNonStreamQuestions,
  buildCallOptions,
};
