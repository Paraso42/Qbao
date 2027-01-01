'use strict';

// AI 生成结果归一化与流式 JSON 提取（v3.27）
// 从 ai.routes.js 中迁出，便于独立测试与后续替换为更严格的解析器。

const { QUESTION_TYPE_ORDER } = require('../lib/aiQuestionSettings');

const VALID_TYPES = QUESTION_TYPE_ORDER.slice();

// 最终题面顺序只由题型决定，不依赖模型是否遵守提示词。同一题型内保留模型
// 原有顺序；未知题型（正常会被校验器剔除）排在后面，同样保持原有相对顺序。
function orderQuestionsByType(questions) {
  const rank = new Map(QUESTION_TYPE_ORDER.map((type, index) => [type, index]));
  return (Array.isArray(questions) ? questions : [])
    .map((question, index) => ({
      question,
      index,
      rank: question && rank.has(question.type) ? rank.get(question.type) : QUESTION_TYPE_ORDER.length,
    }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.question);
}

function normalizeTypeValue(rawType) {
  if (!rawType) return null;
  const t = String(rawType).toLowerCase().replace(/[-_\s]/g, '');
  if (t === 'single' || t === 'singlechoice' || t === 'choice' || t === '单选' || t === '单选题') return 'single';
  if (t === 'multi' || t === 'multiple' || t === 'multiplechoice' || t === 'multichoice' ||
    t === 'multipleselect' || t === 'multiselect' || t === 'multiplechoicequestion' ||
    t === '多选' || t === '多选题' || t === '不定项' || t === '不定项选择' || t === '不定项选择题' || t === '多项选择') return 'multi';
  if (t === 'judge' || t === 'truefalse' || t === 'bool' || t === 'boolean' || t === '判断' || t === '判断题') return 'judge';
  if (t === 'term' || t === 'definition' || t === 'explain' || t === '名词解释') return 'term';
  if (t === 'short' || t === 'shortanswer' || t === 'essay' || t === '简答' || t === '简答题') return 'short';
  return null;
}

// 把多选答案统一为「升序去重整数下标数组」。支持 [0,2]、["A","C"]、"AC"、"A、C"、
// "0,2" 等模型常见写法；无法解析时返回 null，由校验器拒绝，避免把坏答案悄悄删空。
function parseIndexTokens(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 ? [value] : null;
  }
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      const part = parseIndexTokens(item);
      if (!part) return null;
      out.push(...part);
    }
    return out.length > 0 ? out : null;
  }
  if (typeof value !== 'string') return null;
  let text = value.trim();
  if (!text) return null;
  if (/^\[[\s\S]*\]$/.test(text)) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parseIndexTokens(parsed);
    } catch (_) { return null; }
  }
  if (!/^[A-Ha-h0-9().,，、;；|/\\\-\s]+$/.test(text)) return null;
  const out = [];
  for (const ch of text) {
    if (ch >= 'A' && ch <= 'H') out.push(ch.charCodeAt(0) - 65);
    else if (ch >= 'a' && ch <= 'h') out.push(ch.charCodeAt(0) - 97);
    else if (ch >= '0' && ch <= '9') out.push(Number(ch));
  }
  return out.length > 0 ? out : null;
}

function normalizeMultiAnswer(answer) {
  const parsed = parseIndexTokens(answer);
  if (!parsed) return null;
  return Array.from(new Set(parsed)).sort((a, b) => a - b);
}

function normalizeSingleAnswer(answer) {
  if (Array.isArray(answer)) {
    if (answer.length !== 1) return answer;
    const parsed = parseIndexTokens(answer[0]);
    if (parsed && parsed.length === 1) return parsed[0];
    return answer;
  }
  if (typeof answer === 'string') {
    const parsed = parseIndexTokens(answer);
    if (parsed && parsed.length === 1) return parsed[0];
  }
  return answer;
}

function normalizeJudgeAnswer(answer) {
  if (typeof answer === 'boolean') return answer ? 0 : 1;
  if (typeof answer === 'string') {
    const s = answer.trim().toLowerCase();
    if (s === '对' || s === '√' || s === 'true' || s === '正确') return 0;
    if (s === '错' || s === '×' || s === 'false' || s === '错误') return 1;
    if (s === '0' || s === '1') return Number(s);
  }
  return answer;
}

function hasMultipleAnswerTokens(answer) {
  const parsed = normalizeMultiAnswer(answer);
  return !!(parsed && parsed.length > 1);
}

function inferType(q) {
  if (q.options && q.options.length >= 2) {
    if (hasMultipleAnswerTokens(q.answer)) return 'multi';
    return 'single';
  }
  const raw = q.answer;
  if (typeof raw === 'boolean') return 'judge';
  if (typeof raw === 'string' && ['对', '错', '√', '×', 'true', 'false', '正确', '错误'].indexOf(raw.trim().toLowerCase()) >= 0) return 'judge';
  return 'short';
}

function normalizeQuestions(raw) {
  if (!raw) return [];

  // 普通对象（非数组）包一层统一处理。
  let items = Array.isArray(raw) ? raw : [raw];

  // 展开 {multipleChoice:[...], trueFalse:[...], questions:[...]} 等包装结构。
  const flat = [];
  items.forEach((item) => {
    if (item && typeof item === 'object' && !item.question) {
      let found = false;
      const wrapperKeys = [
        'multipleChoice', 'multiple_choice', 'multiplechoice',
        'singleChoice', 'single_choice', 'trueFalse', 'true_false', 'truefalse',
        'questions', 'topics', 'items', 'results',
      ];
      wrapperKeys.forEach((key) => {
        if (Array.isArray(item[key]) && item[key].length > 0 && item[key][0].question) {
          flat.push(...item[key]);
          found = true;
        }
      });
      if (!found) flat.push(item);
    } else {
      flat.push(item);
    }
  });
  items = flat;

  const normalized = items.map((q) => {
    if (!q || typeof q !== 'object') return null;
    if (!q.question || typeof q.question !== 'string' || q.question.trim().length < 3) return null;

    // options 对象 {A:'...', B:'...'} → 数组。
    if (q.options && typeof q.options === 'object' && !Array.isArray(q.options)) {
      const keys = Object.keys(q.options).sort();
      q.options = keys.map((key) => q.options[key]);
    }
    if (!q.options || !Array.isArray(q.options)) q.options = [];
    q.options = q.options.map((opt) => (
      typeof opt === 'string' ? opt.replace(/^[A-Ha-h][.:：、]\s*/, '') : opt
    ));

    // 先归一题型，再按题型解析答案（多选数组必须保持数组）。
    let type = normalizeTypeValue(q.type);
    if (!type) {
      // 未声明或声明非法时，优先从“多个答案”推断多选；再按选项/布尔答案推断。
      if (q.type) {
        const guess = inferType(q);
        type = guess === 'single' && hasMultipleAnswerTokens(q.answer) ? 'multi' : guess;
      } else {
        type = inferType(q);
      }
    }
    // 模型偶尔把多选答成 single/多选数组；若答案明显是多项，提升为 multi 以挽救
    if (type === 'single' && hasMultipleAnswerTokens(q.answer) && q.options.length >= 3) {
      type = 'multi';
    }
    q.type = type;

    if (q.type === 'multi') {
      const multi = normalizeMultiAnswer(q.answer);
      if (multi) q.answer = multi;
    } else if (q.type === 'single') {
      q.answer = normalizeSingleAnswer(q.answer);
    } else if (q.type === 'judge') {
      q.answer = normalizeJudgeAnswer(q.answer);
    }

    if (!q.tag) q.tag = 'default';
    if (!q.strategy) q.strategy = 'new';
    if (!q.explanation) q.explanation = '';

    return q;
  }).filter(Boolean);

  if (items.length > 0 && normalized.length === 0) {
    console.log('[normalize] All ' + items.length + ' items filtered out — no valid question objects found');
  }

  return normalized;
}

function repairJson(text) {
  return String(text || '')
    .replace(/"(\w+)"\s+"/g, '"$1": "')
    .replace(/"(\w+)"\s+(-?\d+(?:\.\d+)?|true|false|null)/g, '"$1": $2');
}

// 从流式累积文本中提取已闭合的题目 JSON 对象。
function tryExtractCompletedObjects(text, knownCount) {
  const cleaned = String(text || '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const result = [];
  let braceDepth = 0;
  let arrDepth = 0;
  let arrBaseBrace = 0;
  let inObj = false;
  let objStart = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];

    if (inString) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inString = false;
      continue;
    }

    if (ch === '"') { inString = true; continue; }
    if (ch === '{') {
      if (!inObj && arrDepth > 0 && braceDepth === arrBaseBrace) {
        inObj = true;
        objStart = i;
      }
      braceDepth++;
    } else if (ch === '}') {
      braceDepth--;
      if (inObj && braceDepth === arrBaseBrace) {
        const candidate = repairJson(cleaned.substring(objStart, i + 1));
        try {
          const obj = JSON.parse(candidate);
          if (obj && obj.question && typeof obj.question === 'string') {
            const isDup = result.some((r) => r.question === obj.question);
            if (!isDup) result.push(obj);
          }
        } catch (_) { /* skip malformed object */ }
        inObj = false;
        objStart = -1;
      }
    } else if (ch === '[') {
      if (arrDepth === 0) arrBaseBrace = braceDepth;
      arrDepth++;
    } else if (ch === ']') {
      arrDepth--;
      if (arrDepth === 0) {
        inObj = false;
        objStart = -1;
      }
    }
  }

  return result.length > knownCount ? result.slice(knownCount) : null;
}

// 按题型配额收口：每道题型最多保留 requested count 道，超出的多余题删除。
// 若某题型实际产出不足配额，则给出缺少的数量，不强行补足。
// typeCounts 未提供（undefined/null）时保持原样放行，不做任何裁剪。
function emptyShortfall() {
  const out = {};
  VALID_TYPES.forEach((t) => { out[t] = 0; });
  return out;
}

function applyTypeQuota(questions, typeCounts) {
  const src = Array.isArray(questions) ? questions : [];
  // 未指定配额：不裁剪，原样返回。
  if (!typeCounts || typeof typeCounts !== 'object') {
    return { questions: src.slice(), shortfall: emptyShortfall() };
  }
  const need = {};
  const taken = {};
  VALID_TYPES.forEach((t) => {
    need[t] = Math.max(0, Math.floor(typeCounts[t]) || 0);
    taken[t] = 0;
  });
  const kept = [];
  src.forEach((q) => {
    if (!q || typeof q !== 'object') return;
    const t = VALID_TYPES.indexOf(q.type) >= 0 ? q.type : 'single';
    if (need[t] > 0 && taken[t] < need[t]) {
      kept.push(q);
      taken[t]++;
    }
  });
  const shortfall = {};
  VALID_TYPES.forEach((t) => { shortfall[t] = need[t] - taken[t]; });
  return { questions: kept, shortfall };
}

module.exports = {
  normalizeQuestions,
  orderQuestionsByType,
  repairJson,
  tryExtractCompletedObjects,
  applyTypeQuota,
};
