'use strict';

// 内测：只替换一轮里的 strategy="new" 部分。
//
// 原出题调用仍负责错题回顾、滚动复习。它写出的 new 题只有在 tag 恰好是请求里
// 获批的已有新题标签（含低正确率自动划入的标签）时才可能保留，并受每标签和合计
// 名额硬裁；原模型自造标签的题全部丢弃。剩余 new 由 newTopicDiscovery 生成：
// 先发现候选和引句，再准入，最后闭集出题，且不会再产出这些已有新题标签的题。
// 文本资料不足、没有 new 配额或关闭开关时，调用方根本不会进来。
//
// 这是服务端任务路径的适配层；不读写数据库，不改变任务计费或落轮。

const { runNewTopicDiscovery } = require('./newTopicDiscovery');
const { normalizeQuestions, applyTypeQuota, orderQuestionsByType } = require('./aiQuestionParser');
const { validateQuestionSet } = require('./aiQuestionValidator');
const { QUESTION_TYPE_ORDER } = require('../lib/aiQuestionSettings');

const TYPE_ORDER = QUESTION_TYPE_ORDER;
const EXISTING_NEW_TOPIC_MAX_PER_TAG = 2;
// 缺口由代码按类型动态计算，调用方不押注一次模型回复就写全。只有前面仍缺
// 合格主题或题型名额时才继续追加；连续两轮没有新增即停止空转。安全上限只
// 防失控，不把常见的“补一次仍少”当成最终结果：补不齐会抛错，不保存少题。
const NEW_TOPIC_DISCOVERY_SAFETY_LIMIT = 30;
const NEW_TOPIC_GENERATION_SAFETY_LIMIT = 205;

// 与客户端提示词的分配规则一致：已有新题标签每标签至多 2 道，且新题目标为
// 2 道及以上时最多用一半名额，至少留一半继续探索其他新考点。
function existingNewTopicSlots(newTarget, existingCount) {
  if (!(Number.isFinite(newTarget) && newTarget > 0) || !(existingCount > 0)) return 0;
  const count = Math.floor(existingCount);
  const target = Math.floor(newTarget);
  const budget = target <= 1 ? target : Math.max(1, Math.floor(target / 2));
  return Math.min(count * EXISTING_NEW_TOPIC_MAX_PER_TAG, budget);
}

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
// slot. Whether a short result may be returned is decided by the finalizer;
// the beta finalizer requires every requested slot to be filled.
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
 * Keep original error/review questions; keep only a capped number of original
 * `new` questions whose tags are pre-approved existing new-topic tags. Every
 * self-invented original new is discarded. Discovered closed-set new-topic
 * questions fill the remaining type quota and may not reuse any old tag.
 *
 * `newTarget` is the client's allocation at click time. The pipeline fills that
 * many type slots, selected among slots valid old-strategy questions leave open.
 * It never fills a shortfall with a generic top-up prompt.
 */
async function finalizeNewTopicBeta(options) {
  const {
    rawQuestions, typeCounts, questionSettings,
    newTarget, oldTags = [], newTopicTags = [], sourceText,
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
  const approvedNewTags = Array.from(new Set(
    (Array.isArray(newTopicTags) ? newTopicTags : []).map((t) => String(t || '').trim()).filter(Boolean)
  ));
  const approvedNewSet = new Set(approvedNewTags);
  const seedBudget = existingNewTopicSlots(newCount, approvedNewTags.length);
  const seededNew = [];
  const seededCounts = countTypes([]);
  const seededPerTag = new Map();
  let droppedExistingNew = 0;
  for (const q of originalValid) {
    if (q.strategy !== 'new' || !approvedNewSet.has(String(q.tag || '').trim())) continue;
    if (!TYPE_ORDER.includes(q.type)) continue;
    const usedForTag = seededPerTag.get(q.tag) || 0;
    if (seededNew.length >= seedBudget || usedForTag >= EXISTING_NEW_TOPIC_MAX_PER_TAG || seededCounts[q.type] >= newQuotas[q.type]) {
      droppedExistingNew++;
      continue;
    }
    seededNew.push(q);
    seededCounts[q.type]++;
    seededPerTag.set(q.tag, usedForTag + 1);
  }
  const discoveredQuotas = countTypes([]);
  let discoveryTarget = 0;
  for (const type of TYPE_ORDER) {
    discoveredQuotas[type] = newQuotas[type] - seededCounts[type];
    discoveryTarget += discoveredQuotas[type];
  }
  let discovery = null;
  let newQuestions = [];
  if (discoveryTarget > 0) {
    const allowedTypes = TYPE_ORDER.filter((type) => discoveredQuotas[type] > 0);
    try {
      discovery = await runNewTopicDiscovery({
        provider, apiKey, model, modelConfig, providerName,
        // 已有新题标签已经由上面的原生成名额处理；探索阶段把它们也当旧标签挡掉，
        // 避免换个途径又给同一标签多出题、突破单标签/合计上限。
        sourceText, oldTags: Array.from(new Set([...(Array.isArray(oldTags) ? oldTags : []), ...approvedNewTags])),
        targetCount: discoveryTarget,
        typeCounts: discoveredQuotas,
        allowedTypes,
        questionSettings,
        reasoning,
        judgeReasoning: reasoning,
        generateReasoning: reasoning,
        signal,
        maxAttemptsPerStage,
        maxDiscoveryRounds: NEW_TOPIC_DISCOVERY_SAFETY_LIMIT,
        maxGenerationRounds: NEW_TOPIC_GENERATION_SAFETY_LIMIT,
        requireComplete: true,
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

  const combined = keptOld.concat(seededNew, newQuestions);
  // All parts were validated above; this closing check also covers a provider
  // returning duplicate/malformed rows through the new pipeline.
  const finalValid = validateQuestionSet(normalizeQuestions(combined), questionSettings);
  const quota = applyTypeQuota(finalValid.questions, requested);
  // 内测把原题、已有标签种子和闭集新题分段拼接；最终仍按统一题型顺序展示。
  const orderedQuestions = orderQuestionsByType(quota.questions);
  const finalValidation = validateQuestionSet(orderedQuestions, questionSettings);
  const warnings = finalValid.warnings.slice();
  if (droppedExistingNew > 0) {
    warnings.push('已有新题标签的候选题超出本轮单标签/合计或题型名额，已丢弃 ' + droppedExistingNew + ' 道');
  }
  if (discovery) {
    for (const warning of discovery.warnings || []) warnings.push('内测新考点：' + warning);
  }
  const missingTypes = TYPE_ORDER.reduce((n, type) => n + (quota.shortfall[type] || 0), 0);
  if (missingTypes > 0) {
    const missing = TYPE_ORDER.filter((type) => quota.shortfall[type] > 0)
      .map((type) => type + ' ' + quota.shortfall[type] + ' 道').join('、');
    const error = new Error('本轮题量仍未补齐（缺少 ' + missing + '）：自动补找、补出后仍不足。本次不会保存少题结果；可稍后重试，或在设置中关闭「新考点独立出题（内测）」后按原方式出题。');
    error.code = 'INCOMPLETE_QUESTION_SET';
    throw error;
  }

  return {
    questions: orderedQuestions,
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
      seededNew: seededNew.length,
      seededNewTags: seededNew.reduce((out, q) => {
        out[q.tag] = (out[q.tag] || 0) + 1;
        return out;
      }, {}),
      discoveredNew: newQuestions.length,
      generatedNew: seededNew.length + newQuestions.length,
      droppedExistingNew,
      accepted: discovery ? discovery.accepted.length : 0,
      candidates: discovery ? discovery.candidates.length : 0,
      evidenceExact: discovery ? discovery.candidates.filter((c) => c.evidenceExact).length : 0,
      discoveryRounds: discovery ? discovery.discoveryRounds : 0,
      generationRounds: discovery ? discovery.generationRounds : 0,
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
  existingNewTopicSlots,
};
