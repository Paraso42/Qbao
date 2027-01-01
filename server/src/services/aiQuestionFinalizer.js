'use strict';

// 生成结果统一收口（v3.27 → v3.28）
// 1. normalizeQuestions 归一化
// 2. validateQuestionSet 硬校验
// 3. 题型配额收口；若有题型缺口（shortfall>0）→ 补题（top-up）机制，
//    用纠正提示词再生成缺失题型，保证最终数量与用户设定一致（修复"要求3道只出2道"）。
// 4. 可选：用户开启 selfCheck 时，调用 AI 自动判定二次审核（在补题之后执行，覆盖全部题目）
// 5. 最终再次收口（自检可能改写题量；补题后确保不超配额）
// 任何一步失败都不影响主流程，按降级策略返回原始可用题目。

const { normalizeQuestions, applyTypeQuota, orderQuestionsByType } = require('./aiQuestionParser');
const { validateQuestionSet } = require('./aiQuestionValidator');
const { runAiSelfCheck } = require('./aiSelfCheck');
const { responseFormatFor } = require('../lib/aiResponseFormat');
const { buildAiMessages } = require('../lib/aiImages');
const { DEEPSEEK_JSON_HINT, buildDefaultSystemPrompt } = require('./aiQuestionContext');
const { QUESTION_TYPE_ORDER, TYPE_LABELS } = require('../lib/aiQuestionSettings');

const TOPUP_MAX_ATTEMPTS = 2;

function hasShortfall(s) {
  return QUESTION_TYPE_ORDER.some((t) => !!(s && s[t] > 0));
}

function shortfallLabels(s) {
  return QUESTION_TYPE_ORDER
    .filter((t) => (s && s[t] > 0))
    .map((t) => TYPE_LABELS[t] + ' ' + s[t] + ' 道');
}

// 缺什么补什么：只要求缺失题型数量，并附已生成题目清单避免重复。
// 补题提示词只描述仍缺的题型，题型不点名已经出够的题，避免模型继续生成旧题型。
async function topUpShortfall({ provider, apiKey, model, modelConfig, sourceText, questions, typeCounts, shortfall, signal, reasoning, images, questionSettings }) {
  const missing = shortfallLabels(shortfall);
  if (missing.length === 0) return { questions, shortfall, attempts: 0 };

  if (signal && signal.aborted) return { questions, shortfall, attempts: 0 };

  const totalMissing = QUESTION_TYPE_ORDER.reduce((sum, t) => sum + (shortfall[t] || 0), 0);
  const opts = {
    temperature: 0.7,
    max_tokens: Math.min(
      Number(modelConfig && modelConfig.maxOutput) || 4096,
      Math.max(1024, totalMissing * 300 + 2048)
    ),
    ...(reasoning || {}),
  };
  if (signal) opts.signal = signal;
  const format = responseFormatFor({ provider, providerName: provider.name, model, modelConfig });
  if (format) opts.response_format = format;

  let current = questions.slice();
  let remain = { ...shortfall };
  let attempts = 0;
  const usesJsonObject = !!(format && format.type === 'json_object');
  const systemPrompt = buildDefaultSystemPrompt(shortfall, questionSettings) + (usesJsonObject ? DEEPSEEK_JSON_HINT : '');
  const outputInstruction = usesJsonObject
    ? '只输出符合系统提示的 JSON 对象，不要包含代码块标记或解释。'
    : '只输出纯JSON数组，不要包含代码块标记或解释。';
  for (; attempts < TOPUP_MAX_ATTEMPTS && hasShortfall(remain); attempts++) {
    if (signal && signal.aborted) break;
    const need = shortfallLabels(remain).join('、');
    const existing = current.map((q) => q && q.question).filter(Boolean);
    const userText = [
      '请根据以下资料出题：',
      '',
      sourceText || (Array.isArray(images) && images.length > 0 ? '（资料见所附图片）' : '（无资料，请生成通用练习题）'),
      '',
      '本次只需要生成以下题型：' + need,
      '新题目不得与以下已生成题目重复：' + existing.slice(0, 40).join(' / ').slice(0, 1500),
      outputInstruction,
    ].join('\n');

    const messages = buildAiMessages(systemPrompt, userText, images);

    try {
      const completion = await provider.chatCompletions(apiKey, model, messages, opts);
      const output = completion && completion.choices && completion.choices[0]
        ? completion.choices[0].message.content : '';
      let cleaned = String(output || '').trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '');
      const jsonMatch = cleaned.match(/\[[\s\S]*\]/);
      if (jsonMatch) cleaned = jsonMatch[0];
      let parsed = [];
      try {
        parsed = validateQuestionSet(normalizeQuestions(JSON.parse(cleaned)), questionSettings).questions;
      } catch (e) {
        parsed = [];
      }
      const seen = new Set(current.map((q) => (q && q.question) || ''));
      parsed.forEach((q) => {
        if (q && q.question && !seen.has(q.question)) {
          current.push(q);
          seen.add(q.question);
        }
      });
      const quota = applyTypeQuota(current, typeCounts);
      current = quota.questions;
      remain = quota.shortfall;
      console.log(
        '[top-up] attempt=' + (attempts + 1) + ' parsed=' + parsed.length +
        ' total=' + current.length + ' remain=' + JSON.stringify(remain)
      );
    } catch (e) {
      if (signal && signal.aborted) break;
      console.warn('[top-up] attempt=' + (attempts + 1) + ' failed: ' + e.message);
    }
  }

  return { questions: current, shortfall: remain, attempts };
}

async function finalizeAiQuestions({
  selfCheck,
  provider,
  apiKey,
  model,
  modelConfig,
  sourceText,
  rawQuestions,
  typeCounts,
  questionSettings,
  signal, // 可选：外部 AbortSignal（取消任务/断连中止时用于中止补题请求）
  reasoning, // 可选：ChatECNU 思考模式参数（thinking/reasoning_effort）
  images, // 可选：图像输入（data URL / http(s) 链接数组）
}) {
  const baseValidation = validateQuestionSet(normalizeQuestions(rawQuestions), questionSettings);
  const baseWarnings = baseValidation.warnings.slice();
  let questions = baseValidation.questions;
  const selfCheckResult = { performed: false };
  const topUpInfo = { performed: false, attempts: 0, remainingShortfall: { single: 0, judge: 0, multi: 0, term: 0, short: 0 } };

  // 1) 按配额收口；存在缺口且可用补题能力 → 补题合并
  let quota = applyTypeQuota(questions, typeCounts);
  if (hasShortfall(quota.shortfall) && provider && apiKey) {
    const topUp = await topUpShortfall({
      provider,
      apiKey,
      model,
      modelConfig,
      sourceText,
      questions: quota.questions,
      typeCounts,
      shortfall: quota.shortfall,
      signal,
      reasoning,
      images,
      questionSettings,
    });
    topUpInfo.performed = true;
    topUpInfo.attempts = topUp.attempts;
    topUpInfo.remainingShortfall = { ...topUp.shortfall };
    questions = topUp.questions;
  } else {
    questions = quota.questions;
  }

  // 2) 可选自检（补题之后执行，覆盖合并后的全部题目）
  if (selfCheck && questions.length > 0) {
    selfCheckResult.performed = true;
    try {
      const result = await runAiSelfCheck({
        provider,
        apiKey,
        model,
        modelConfig,
        sourceText,
        questions,
        reasoning,
        images,
        questionSettings,
      });

      if (result.questions.length > 0) {
        questions = result.questions;
        selfCheckResult.status = 'ok';
        selfCheckResult.before = baseValidation.validCount;
        selfCheckResult.after = result.questions.length;
        selfCheckResult.warnings = result.warnings;
        baseWarnings.push(...result.warnings);
      } else {
        selfCheckResult.status = 'empty';
        selfCheckResult.retried = result.retried === true;
        // 区分两种「空」：模型压根没参与审核（空转，实测 completion_tokens=2）vs 审核后把题全删了。
        // 两者对用户的含义完全不同，文案必须说清楚，否则用户会以为自己的题目有问题。
        if (result.unengaged) {
          selfCheckResult.unengaged = true;
          selfCheckResult.error = 'AI 自动判定未真正执行（模型连续返回空结果），已保留原始题目；本次自检未生效，可稍后重试';
          baseWarnings.push('AI 自动判定未生效：模型连续返回空结果，已保留未经二次审核的原始题目');
        } else {
          selfCheckResult.error = 'AI 自动判定后没有可用题目，保留原始结果';
        }
      }
    } catch (e) {
      selfCheckResult.status = 'failed';
      selfCheckResult.error = e && e.message ? e.message : '未知错误';
    }
  }

  // 3) 最终收口（自检可能改写题量；补题后确保不超配额），并报告最终缺口
  let finalQuota = applyTypeQuota(questions, typeCounts);
  questions = finalQuota.questions;

  // round6：自检/二次审核可能删除题目导致数量缺口（实测：要求 15 题（5单5判3名2简），
  // 自检复核删掉 1 道名词解释 → 只返回 14 题且此前补题发生在自检之前、无法覆盖）。
  // 收口后再补一轮缺失题型，保证最终数量与用户设定一致（补题为未计费的上游调用）。
  if (hasShortfall(finalQuota.shortfall) && provider && apiKey && !(signal && signal.aborted)) {
    const missing = shortfallLabels(finalQuota.shortfall).join('、');
    console.log('[finalizer] post-selfcheck shortfall, top-up again: ' + missing);
    const topUp2 = await topUpShortfall({
      provider,
      apiKey,
      model,
      modelConfig,
      sourceText,
      questions: finalQuota.questions,
      typeCounts,
      shortfall: finalQuota.shortfall,
      signal,
      reasoning,
      images,
      questionSettings,
    });
    topUpInfo.performed = true;
    topUpInfo.attempts += topUp2.attempts;
    topUpInfo.remainingShortfall = { ...topUp2.shortfall };
    const fq2 = applyTypeQuota(topUp2.questions, typeCounts);
    questions = fq2.questions;
    finalQuota = fq2;
  }

  // 补题/自检后的题目也必须硬校验：去掉不合格题，再按题型配额收口。
  // validation 必须描述最终题目，而不是最初的 baseValidation（否则 validCount
  // 会停在补题前的数字，与实际返回的题目数量不一致）。
  questions = validateQuestionSet(questions, questionSettings).questions;
  finalQuota = applyTypeQuota(questions, typeCounts);
  // 补题会接在原结果末尾，自检也可能重排。所有写入题库的题都经过这里，
  // 所以只在最后一步按固定题型顺序排；同题型内保留模型/自检给出的顺序。
  questions = orderQuestionsByType(finalQuota.questions);
  const finalValidation = validateQuestionSet(questions, questionSettings);

  if (hasShortfall(finalQuota.shortfall)) {
    baseWarnings.push('题型配额未完全满足，尚缺：' + shortfallLabels(finalQuota.shortfall).join('、'));
  }

  return {
    questions,
    warnings: baseWarnings,
    baseValidation,
    validation: finalValidation,
    selfCheck: selfCheckResult,
    topUp: topUpInfo,
    typeShortfall: finalQuota.shortfall,
  };
}

module.exports = { finalizeAiQuestions };
