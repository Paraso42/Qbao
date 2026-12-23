'use strict';

// OpenAI-compatible Provider 基座（v3.27）
// ECNU / DeepSeek / OpenAI 共用同一套鉴权、请求体构造、超时与 SSE 解析逻辑；
// 差异仅通过 config 注入：baseUrl、defaultModel、环境变量 Key、response_format 映射。

const crypto = require('crypto');
const { forEachSseData } = require('./sse');
const { createConcurrencyGate } = require('../lib/aiConcurrencyGate');
const runtime = require('../config/runtime');

const DEFAULT_TIMEOUT_MS = 300000;
// 上游 429 除了「并发被本进程队列挡住」外，还可能来自同一令牌在别处并发使用。
// 在释放本地槽位后按 1s/2s/4s 退避重试（若上游返回 Retry-After 则优先使用）。
const RATE_LIMIT_MAX_RETRIES = 3;
const RATE_LIMIT_BASE_DELAY_MS = 1000;
const RATE_LIMIT_MAX_DELAY_MS = 30000;
// 队列 Map 的活跃闸门不会很多；达到阈值时顺手清理空闲项，防止长进程累积
// 大量使用过的 Key 哈希。
const GATE_PRUNE_THRESHOLD = 256;

function parseRetryAfterMs(res, nowMs) {
  const headers = res && res.headers;
  if (!headers || typeof headers.get !== 'function') return null;
  const raw = headers.get('retry-after');
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  const date = Date.parse(raw);
  if (!Number.isNaN(date)) return Math.max(0, date - (nowMs || Date.now()));
  return null;
}

function upstreamHttpError(res, text) {
  const err = new Error(
    res.status + ' ' + (res.statusText || '') + ': ' + String(text || '').substring(0, 200)
  );
  err.status = res.status;
  err.upstream = true;
  err.retryAfterMs = parseRetryAfterMs(res);
  return err;
}

function isUpstream429(err) {
  if (!err || err.retryable === false) return false;
  return err.status === 429 || /^429(?:\s|$)/.test(String(err.message || ''));
}

function abortError() {
  const err = new Error('AI 请求已取消');
  err.name = 'AbortError';
  return err;
}

function waitWithSignal(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function contentLength(messages) {
  if (!Array.isArray(messages) || !messages[1]) return 0;
  const content = messages[1].content;
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return 0;
  return content.reduce((total, part) => {
    if (!part || typeof part !== 'object') return total;
    if (typeof part.text === 'string') return total + part.text.length;
    if (part.type === 'image_url') return total + 8;
    return total;
  }, 0);
}

function createOpenAICompatibleProvider(config) {
  const name = config.name;
  const baseUrl = config.baseUrl;
  const defaultModel = config.defaultModel;
  const envKey = config.envKey || (name + '_API_KEY').toUpperCase();
  const mapResponseFormat = config.mapResponseFormat || ((format) => format);
  const supportsJsonSchema = config.supportsJsonSchema || (() => false);
  const supportsStreamWithJsonSchema = config.supportsStreamWithJsonSchema || supportsJsonSchema;
  const concurrencyForModel = config.concurrencyForModel || (() => 0);
  const retryOn429 = config.retryOn429 === true;
  const rateLimitMaxRetries = Number.isFinite(Number(config.rateLimitMaxRetries))
    ? Math.max(0, Math.floor(Number(config.rateLimitMaxRetries)))
    : RATE_LIMIT_MAX_RETRIES;
  const rateLimitBaseDelayMs = Number.isFinite(Number(config.rateLimitBaseDelayMs))
    ? Math.max(0, Number(config.rateLimitBaseDelayMs))
    : RATE_LIMIT_BASE_DELAY_MS;
  const rateLimitMaxDelayMs = Number.isFinite(Number(config.rateLimitMaxDelayMs))
    ? Math.max(0, Number(config.rateLimitMaxDelayMs))
    : RATE_LIMIT_MAX_DELAY_MS;
  const gateOptions = config.queue || {};
  const gates = new Map();

  function resolveApiKey(apiKey) {
    return apiKey || runtime.env(envKey) || '';
  }

  function getGate(key, model) {
    const maxConcurrent = Number(concurrencyForModel(model)) || 0;
    if (maxConcurrent < 1) return null;
    if (gates.size >= GATE_PRUNE_THRESHOLD) {
      for (const [gateKey, gate] of gates) {
        if (gate.isIdle()) gates.delete(gateKey);
      }
    }
    const keyHash = crypto.createHash('sha256').update(String(key || '')).digest('hex').slice(0, 32);
    const gateKey = name + ':' + model + ':' + keyHash;
    let gate = gates.get(gateKey);
    if (!gate) {
      gate = createConcurrencyGate({
        maxConcurrent,
        maxQueue: gateOptions.maxQueue,
        maxWaitMs: gateOptions.maxWaitMs,
      });
      gates.set(gateKey, gate);
    }
    return gate;
  }

  function retryDelayMs(err, attempt) {
    if (err && Number.isFinite(err.retryAfterMs)) {
      return Math.min(rateLimitMaxDelayMs, Math.max(0, err.retryAfterMs));
    }
    return Math.min(rateLimitMaxDelayMs, rateLimitBaseDelayMs * Math.pow(2, attempt));
  }

  // 排队获取本地模型并发槽位；上游仍返回 429 时释放槽位、退避后重试。
  async function runWithRateLimit(key, model, signal, execute) {
    const gate = getGate(key, model);
    let attempt = 0;

    while (true) {
      // 队列拒绝（满/超时/取消）在 try 外抛出，不参与上游 429 重试。
      const release = gate ? await gate.acquire(signal) : null;
      try {
        return await execute();
      } catch (err) {
        if (!gate || !retryOn429 || !isUpstream429(err) || attempt >= rateLimitMaxRetries) {
          throw err;
        }
        const delay = retryDelayMs(err, attempt);
        attempt += 1;
        // 重试等待期间不占并发槽位，让队列中的其他请求先获得机会。
        if (release) release();
        await waitWithSignal(delay, signal);
      } finally {
        if (release) release();
      }
    }
  }

  function resolveBaseUrl(options) {
    return String((options && options.baseUrl) || baseUrl).replace(/\/+$/, '');
  }

  function buildBody(model, messages, options, stream) {
    const body = {
      model: model || defaultModel,
      messages,
      stream: !!stream,
      temperature: options && typeof options.temperature === 'number'
        ? options.temperature
        : 0.7,
      max_tokens: (options && options.max_tokens) || 4096,
    };

    if (options && options.response_format) {
      body.response_format = mapResponseFormat(options.response_format);
    }

    // 思考模式：thinking.enabled 才开启，强度档位由调用方按
    // providers/catalog.js 校验后传入；默认开启思考的上游（DeepSeek）在关闭时
    // 必须显式发送 disabled，不能只靠省略字段。
    if (options && options.thinking === true) {
      body.thinking = { type: 'enabled' };
      if (options.reasoning_effort) body.reasoning_effort = options.reasoning_effort;
    } else if (options && options.thinking_disabled === true) {
      body.thinking = { type: 'disabled' };
    }

    return body;
  }

  function logRequest(streaming, model, body, contentLength, options) {
    console.log(
      `[${name}] ${streaming ? 'streaming' : 'posting'} to ${resolveBaseUrl(options)}/chat/completions, model=${body.model}, contentLen=${contentLength}, max_tokens=${body.max_tokens}`
    );
  }

  async function chatCompletions(apiKey, model, messages, options) {
    const key = resolveApiKey(apiKey);
    return runWithRateLimit(key, model, options && options.signal, () =>
      chatCompletionsOnce(key, model, messages, options)
    );
  }

  async function chatCompletionsOnce(key, model, messages, options) {
    const endpoint = resolveBaseUrl(options) + '/chat/completions';
    const body = buildBody(model, messages, options, false);

    logRequest(false, model, body, contentLength(messages), options);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
    const abortFromCaller = () => controller.abort();
    if (options && options.signal) {
      if (options.signal.aborted) controller.abort();
      else options.signal.addEventListener('abort', abortFromCaller, { once: true });
    }
    const start = Date.now();

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + key,
          // 禁用 keep-alive：ECNU WAF 复用连接偶发 UND_ERR_CONNECT_TIMEOUT（生产实测）
          'Connection': 'close',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
        redirect: options && options.rejectRedirects ? 'error' : 'follow',
      });
      clearTimeout(timeout);

      const ms = Date.now() - start;
      const text = await res.text();
      console.log(`[${name}] response status=${res.status} time=${ms}ms`);

      if (!res.ok) {
        console.log(`[${name}] error body=${text.substring(0, 500)}`);
        throw upstreamHttpError(res, text);
      }

      try {
        return JSON.parse(text);
      } catch {
        // HTTP 200 但响应体不是 JSON 时**不要抛出**，否则调用方的"纠正性重试"永远拿不到机会：
        // 两条生成链路（/ai/generate 与 /ai/tasks worker）都只在 chatCompletions 正常返回后
        // 才判断"JSON 解析失败/0 题 → 附带原始输出重试 ≤2 次"，而在适配器里抛出会直接越过该分支
        // 变成致命错误。真实场景常见：模型回一句"抱歉，我无法完成…"、被 WAF/网关返回的 HTML
        // 拦截页、SSE 残留。改为返回空内容 + 原始文本，让 JSON.parse 在下游失败并触发纠正性重试。
        console.log(`[${name}] response is not JSON (${text.length} bytes): ${text.substring(0, 200)}`);
        return {
          id: 'non-json-response',
          object: 'chat.completion',
          model,
          choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
          usage: null,
        };
      }
    } catch (e) {
      clearTimeout(timeout);
      if (options && options.signal) options.signal.removeEventListener('abort', abortFromCaller);
      const ms = Date.now() - start;
      if (e.name === 'AbortError') {
        if (options && options.signal && options.signal.aborted) {
          console.log(`[${name}] aborted by caller after ${ms}ms`);
          throw new Error('已取消');
        }
        console.log(`[${name}] TIMEOUT after ${ms}ms`);
        throw new Error('AI响应超时（超过5分钟），可能是内容过长或网络慢。请减少资料后重试。');
      }
      console.log(`[${name}] fetch error after ${ms}ms - ${e.message}`);
      throw e;
    }
  }

  async function streamChatCompletions(apiKey, model, messages, options, onEvent, signal) {
    const key = resolveApiKey(apiKey);
    return runWithRateLimit(key, model, signal, () =>
      streamChatCompletionsOnce(key, model, messages, options, onEvent, signal)
    );
  }

  async function streamChatCompletionsOnce(key, model, messages, options, onEvent, signal) {
    const endpoint = resolveBaseUrl(options) + '/chat/completions';
    const body = buildBody(model, messages, options, true);

    logRequest(true, model, body, contentLength(messages), options);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
    const abortFromCaller = () => controller.abort();

    if (signal) {
      if (signal.aborted) {
        controller.abort();
      } else {
        signal.addEventListener('abort', abortFromCaller, { once: true });
      }
    }

    const start = Date.now();

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + key,
          // 禁用 keep-alive：ECNU WAF 复用连接偶发 UND_ERR_CONNECT_TIMEOUT（生产实测）
          'Connection': 'close',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
        redirect: options && options.rejectRedirects ? 'error' : 'follow',
      });

      console.log(`[${name}] stream response status=${res.status}`);

      if (!res.ok) {
        const errText = await res.text();
        throw upstreamHttpError(res, errText);
      }

      let fullContent = '';
      let fullReasoning = '';
      let deltaCount = 0;

      await forEachSseData(res, (data) => {
        let parsed;
        try {
          parsed = JSON.parse(data);
        } catch (_) {
          return; // 跳过无法解析的行，等待后续补全。
        }

        const deltaObj = parsed.choices && parsed.choices[0] && parsed.choices[0].delta
          ? parsed.choices[0].delta
          : null;
        const delta = deltaObj ? deltaObj.content : undefined;

        if (deltaObj && (deltaObj.reasoning_content || deltaObj.reasoning)) {
          fullReasoning += deltaObj.reasoning_content || deltaObj.reasoning;
        }

        if (delta) {
          fullContent += delta;
          deltaCount++;
          if (onEvent) {
            onEvent({ type: 'delta', content: delta, full: fullContent, deltaCount });
          }
        }
      });

      const elapsed = Date.now() - start;
      console.log(
        `[${name}] stream done, totalMs=${elapsed}, contentLen=${fullContent.length}, reasoningLen=${fullReasoning.length}`
      );
      return { content: fullContent, reasoningContent: fullReasoning, elapsed };
    } catch (e) {
      const ms = Date.now() - start;
      if (e.name === 'AbortError') {
        console.log(`[${name}] stream aborted after ${ms}ms`);
        throw e;
      }
      console.log(`[${name}] stream error after ${ms}ms - ${e.message}`);
      throw e;
    } finally {
      clearTimeout(timeout);
      if (signal) signal.removeEventListener('abort', abortFromCaller);
    }
  }

  return {
    name,
    baseURL: baseUrl,
    chatCompletions,
    streamChatCompletions,
    supportsJsonSchema,
    supportsStreamWithJsonSchema,
    handlesRateLimit: retryOn429,
  };
}

module.exports = { createOpenAICompatibleProvider };