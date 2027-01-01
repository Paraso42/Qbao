'use strict';

// 题型顺序与默认设置。新增题型时只改这里与各消费方的分支，避免再散落硬编码。
// 顺序也是最终题面对答题者展示的顺序：单选 → 不定项 → 判断 → 名解 → 简答。
// 未配置的题型在提示词和最终结果中直接跳过。
const QUESTION_TYPE_ORDER = ['single', 'multi', 'judge', 'term', 'short'];

const TYPE_LABELS = {
  single: '单选题',
  judge: '判断题',
  multi: '不定项选择题',
  term: '名词解释',
  short: '简答题',
};

const DEFAULT_MULTI_SETTINGS = {
  optionCount: 4,
  partialCredit: false,
  allowSingleCorrect: true,
  allowAllCorrect: true,
};

function normalizeMultiSettings(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const optionCount = Number.isInteger(input.optionCount)
    ? Math.max(3, Math.min(8, input.optionCount))
    : DEFAULT_MULTI_SETTINGS.optionCount;
  return {
    optionCount,
    partialCredit: typeof input.partialCredit === 'boolean' ? input.partialCredit : DEFAULT_MULTI_SETTINGS.partialCredit,
    allowSingleCorrect: typeof input.allowSingleCorrect === 'boolean' ? input.allowSingleCorrect : DEFAULT_MULTI_SETTINGS.allowSingleCorrect,
    allowAllCorrect: typeof input.allowAllCorrect === 'boolean' ? input.allowAllCorrect : DEFAULT_MULTI_SETTINGS.allowAllCorrect,
  };
}

function normalizeQuestionSettings(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  return {
    multi: normalizeMultiSettings(input.multi),
  };
}

function getMultiSettings(raw) {
  return normalizeQuestionSettings(raw).multi;
}

module.exports = {
  QUESTION_TYPE_ORDER,
  TYPE_LABELS,
  DEFAULT_MULTI_SETTINGS,
  normalizeMultiSettings,
  normalizeQuestionSettings,
  getMultiSettings,
};
