'use strict';

// 内测：只替换一轮里的 strategy="new" 部分。
//
// 原出题调用仍负责错题回顾、滚动复习；它写出的 new 题不会进入结果。
// 新考点改由 newTopicDiscovery 生成：先发现候选和引句，再准入，最后闭集出题。
// 因此开启后原路径的效果仍是：老标签的错题/复习题继续由原模型生成，新标签只来自
// 通过检查的候选。文本资料不足、没有 new 配额或关闭开关时，调用方根本不会进来。
//
// 这是服务端任务路径的适配层；不读写数据库，不改变任务计费或落轮。

const { runNewTopicDiscovery } = require('./newTopicDiscovery');
const { normalizeQuestions, applyTypeQuota } = require('./aiQuestionParser');
const { validateQuestionSet } = require('./aiQuestionValidator');

const TYPE_ORDER = ['single', 'judge', 'multi', 'term', 'short'];

function cloneQuestions(questions) {
  try { return JSON.parse(JSON.stringify(Array.isArray(questions) ? questions : [])); } catch (_) { return []; }
}

function mergeUsage(base, extra) {
  const out = { ...(base && typeof base === 'object' ? base : {}) };
  if (extra && typeof extra === 'object') {
    for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
      if (out[key] !== undefined || extra[key] !== undefined) {
        out[key] = (Number(out[key]) || 0) + (Number(extra[key]) || 0);
      }
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function countTypes(questions) {
  const counts = {};
  for (const type of TYPE_ORDER) counts[type] = 0;
  for (const q of questions) if (counts[q.type] !== undefined) counts[q.type]++;
  return counts;
}

// Allocate the planned number of new questions across type slots left by the old
// questions. Largest-remainder keeps the result deterministic and never exceeds a
// slot. The pipeline may still return fewer than these targets.
function allocateTypeQuotas(capacities, target) {
  const quotas = countTypes([]);
  if (!Number.isInteger(target) || target <= 0) return quotas;
  const entries = TYPE_ORDER.filter((type) => capacities[type] > 0);
  const total = entries.reduce((sum, type) => sum + capacities[type], 0);
  if (target > total) throw new RangeError('new-topic target exceeds remaining type capacity');
  let given = 0;
  const remainders = [];
  for (const type of entries) {
    const share = capacities[type] * target / total;
    const whole = Math.floor(share);
    quotas[type] = whole;
    given += whole;
    remainders.push({ type, fraction: share - whole });
  }
  remainders.sort((a, b) => b.fraction - a.fraction || TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type));
  for (let i = 0; given < target && i < remainders.length; i++) {
    const type = remainders[i].type;
    if (quotas[type] < capacities[type]) { quotas[type]++; given++; }
  }
  // A fractional allocation always sums to target after at most entries additions.
  if (given !== target) throw new Error('could not allocate new-topic type quota');
  return quotas;
}

/**
 * Keep original error/review questions, discard every original `new`, then fill
 * the remaining type quota with closed-set new-topic questions.
 *
 * `newTarget` is the client's allocation at click time. The pipeline fills that
 * many type slots, selected among slots valid old-strategy questions leave open.
 * It never fills a shortfall with a generic top-up prompt.
 */
async function finalizeNewTopicBeta(options) {
  const {
    rawQuestions, typeCounts, questionSettings,
    newTarget, oldTags = [], sourceText,
    provider, apiKey, model, modelConfig, providerName, reasoning, signal,
    maxAttemptsPerStage = 2,
  } = options || {};

  const requested = {};
  let requestedTotal = 0;
  for (const type of TYPE_ORDER) {
    requested[type] = Math.max(0, Number.isInteger(typeCounts && typeCounts[type]) ? typeCounts[type] : 0);
    requestedTotal += requested[type];
  }
  if (!(Number.isInteger(newTarget) && newTarget > 0) || requestedTotal === 0) {
    throw new TypeError('finalizeNewTopicBeta requires a positive newTarget and valid typeCounts');
  }

  const normalizedOriginal = normalizeQuestions(cloneQuestions(rawQuestions));
  const originalValid = validateQuestionSet(normalizedOriginal, questionSettings).questions;
  const keptOld = [];
  const oldCounts = countTypes([]);
  for (const q of originalValid) {
    if (q.strategy !== 'error' && q.strategy !== 'review') continue;
    if (!(q.type in requested) || oldCounts[q.type] >= requested[q.type]) continue;
    keptOld.push(q);
    oldCounts[q.type]++;
  }

  const remaining = {};
  let remainingTotal = 0;
  for (const type of TYPE_ORDER) {
    remaining[type] = requested[type] - oldCounts[type];
    remainingTotal += remaining[type];
  }

  const newQuotas = allocateTypeQuotas(remaining, Math.min(newTarget, remainingTotal));
  const newCount = TYPE_ORDER.reduce((sum, type) => sum + newQuotas[type], 0);
  let discovery = null;
  let newQuestions = [];
  if (newCount > 0) {
    const allowedTypes = TYPE_ORDER.filter((type) => newQuotas[type] > 0);
    try {
      discovery = await runNewTopicDiscovery({
        provider, apiKey, model, modelConfig, providerName,
        sourceText, oldTags,
        targetCount: newCount,
        typeCounts: newQuotas,
        allowedTypes,
        questionSettings,
        reasoning,
        judgeReasoning: reasoning,
        generateReasoning: reasoning,
        signal,
        maxAttemptsPerStage,
      });
    } catch (error) {
      const wrapped = new Error('内测新考点流程失败：' + (error && error.message ? error.message
        : '未知错误') + '。可在设置中关闭「新考点独立出题（内测）」后按原方式重试。');
      wrapped.code = error && error.code;
      wrapped.stage = error && error.stage;
      wrapped.cause = error;
      throw wrapped;
    }
    newQuestions = discovery.questions;
  }

  const combined = keptOld.concat(newQuestions);
  // Both halves were validated above; this closing check also covers a provider
  // returning duplicate/malformed rows through the new pipeline.
  const finalValid = validateQuestionSet(normalizeQuestions(combined), questionSettings);
  const quota = applyTypeQuota(finalValid.questions, requested);
  const finalValidation = validateQuestionSet(quota.questions, questionSettings);
  const warnings = finalValid.warnings.slice();
  if (discovery) {
    for (const warning of discovery.warnings || []) warnings.push('内测新考点：' + warning);
  }
  const missingTypes = TYPE_ORDER.reduce((n, type) => n + (quota.shortfall[type] || 0), 0);
  if (missingTypes > 0) warnings.push('本轮实际题量少于设定：内测新考点不会为凑数编造标签，可在设置中关闭内测后重试');

  return {
    questions: quota.questions,
    warnings,
    baseValidation: finalValidation,
    validation: finalValidation,
    selfCheck: { performed: false, skippedReason: 'new-topic-beta' },
    topUp: { performed: false, attempts: 0, remainingShortfall: { ...quota.shortfall } },
    typeShortfall: { ...quota.shortfall },
    usage: mergeUsage(options.baseUsage || null, discovery && discovery.usage),
    newTopicBeta: {
      used: true,
      plannedNew: newTarget,
      keptOld: keptOld.length,
      generatedNew: newQuestions.length,
      accepted: discovery ? discovery.accepted.length : 0,
      candidates: discovery ? discovery.candidates.length : 0,
      evidenceExact: discovery ? discovery.candidates.filter((c) => c.evidenceExact).length : 0,
      shortfall: Math.max(0, requestedTotal - quota.questions.length),
      warnings: discovery ? (discovery.warnings || []).slice() : [],
      trace: discovery ? discovery.trace : [],
      usage: discovery ? discovery.usage : { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    },
  };
}

module.exports = {
  finalizeNewTopicBeta,
  mergeUsage,
  countTypes,
  allocateTypeQuotas,
};
