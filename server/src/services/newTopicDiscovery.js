'use strict';

// 新考点探索的隔离原型（未接入现有出题路由）。
//
// 一次 new 题生成承担了三件事：想考点、判新旧、按考点写题。模型同时看到旧标签
// 和出题数量时，会把旧考点换名再写进 new，或者为凑够数量造出模糊/复合标签。
// 这里把三件事拆开，并让最终 tag 只由代码从获批候选映射：
//   1. 不看旧标签，从资料提取单概念候选和原文引句；
//   2. 代码逐字核对引句、拦完全相同的旧标签，再让独立裁决提示词判语义；
//   3. 只把获批候选的 id/label/claim 交给出题调用，未知 id 一律丢弃；
//   4. 每主题最多 maxPerTopic 题；代码按剩余题型配额反复调用补出，直到
//      targetCount 填满。requireComplete 时补不齐就抛错，不把少题当成功；
//      最后仅按固定题型顺序排列，补出的题回到所属题型槽位，绝不补造标签。
//
// 本模块不写数据库、不发请求、不改现有 AI 出题路径。调用方决定是否展示这些
// 候选、是否把一个新标签纳入长期掌握统计。

const { normalizeQuestions, orderQuestionsByType } = require('./aiQuestionParser');
const { validateQuestionSet } = require('./aiQuestionValidator');
const { responseFormatFor } = require('../lib/aiResponseFormat');

const MAX_CANDIDATES = 15;
const DEFAULT_TARGET = 5;
const DEFAULT_MAX_PER_TOPIC = 2;
const DEFAULT_MAX_DISCOVERY_ROUNDS = 1;
const DEFAULT_MAX_GENERATION_ROUNDS = 1;

const DISCOVERY_PROMPT = `你是课程资料的「可考点候选抽取器」。你只做候选发现，不出题，不写解析。

任务：逐段阅读资料，提出所有值得在后续命题中单独考查的知识点候选。候选仅供后续筛选，不会直接成为新标签。

什么叫一个可考点：
- 它是资料明确写到、可被单独理解和考查的一个概念、性质、过程、机制、关系、方法或条件。
- 同一个概念的名称、定义、功能、机制可以合并为一个候选，用 claim 说清；不要把同一意思换几种说法重复列出。
- 粒度为能单独考查的一个核心。例如一个过程分为两个分别定义且分别考查的阶段，可各列一项；一个复合术语本身不可拆时保留为一个。
- label 必须是简洁的名词性术语或名词短语（以中文计通常不超过 16 个字，英文术语可保留原名），像能放进标签库的名称，不能是一整句断言。不要用「能／不能／是否／可以／会／需要」把一段结论写成标签；这类结论应放在 claim 中，标签只命名它讨论的概念。
- 资料并列讲了几个可以分别考查的概念时，分别列出，不要用「与／和／及／、／以及」把几个独立概念捆成一个标签。若原文谈的是两个概念之间的一个明确关系，label 只命名这项关系本身，不要把两个概念的完整知识块都塞进去。某个东西是另一候选的下位细节时，要么保留最具体的独立术语，要么保留可包含它的上位术语，不要把同一层级内容换个名字重复列出。

排除：
- 「掌握……」「了解……」「复习」「综合练习」等学习要求或任务名；
- 资料名、章节标题、笼统的学科名或「综合知识」；
- 仅从资料之外的常识补出的内容，或者原文没有的事实；
- 无意义拆碎的单个普通词、一个修饰语、无独立含义的符号。

证据要求：
- evidence 必须逐字摘录资料中一段连续原文，不改字、不拼接、不加省略号，长度够直接支持 claim。可以用较短的关键句。
- claim 是一句完整、可由资料直接核实的话，不能超出 evidence。
- 不要因为候选数量目标而稀释质量；资料有多少合格候选就列多少，至多列 ${MAX_CANDIDATES} 个，优先不同知识单元。

只输出合法 JSON，不要 Markdown，不要额外解释。格式：
{"candidates":[{"label":"……","claim":"……","evidence":"原文连续片段","kind":"概念/性质/过程/机制/关系/方法/条件"}]}`;

function buildDiscoveryPrompt(requestedTopics) {
  const need = Math.max(1, Number(requestedTopics) || 1);
  return DISCOVERY_PROMPT + `\n\n本轮补题预计还需要约 ${need} 个能通过后续独立审查的不同新考点。请优先覆盖前几轮没有提出的知识单元，尽量给出足够多的合格候选供审查；这只是补足题量的寻找重点，不是降低证据、粒度或真实性标准的理由，资料确实不够时仍如实少列。`;
}

const ADJUDICATION_PROMPT = `你是独立的「新考点准入审查员」。你不负责出题，也不负责把候选改写得像新知识点。

本产品的口径：已有标签可能是较宽的掌握类别。允许把一个真正更具体的考点作为新的小考点，不要求它是旧标签的同义词；但绝不允许把旧标签原样照搬、换同义说法，或用空泛的重新命名冒充新考点。

输入包括：课程资料、候选（label/claim/evidence）、用户已有的错题和复习标签。逐候选独立判断：
1. evidence 是否确实为资料原文的连续片段，并且直接支持 claim？不是则 reject，code="UNSUPPORTED"。
2. label 是否只是任务名、章节标题、泛泛的领域总称、一句学习要求，或离开原资料语境就无法单独考查？是则 reject，code="NOT_ASSESSABLE"。
3. label 是否只命名一个可独立考查的概念。把两个可分别考查的独立概念用「与／和／及／、／以及」捆在一起，即使关系密切、合起来能说一句关系，也 reject code="COMPOUND"；括号里的简称、英文名或别称是同一概念不在此列。若多个候选只是同一考点的换名重复，保留表述最具体的一项，其余 code="INTERNAL_DUPLICATE"；若一个是上位类别、一个是其下真正新增的独立细节，不自动算重复。
4. 对照每一条已有错题、复习标签，只在以下情况下因旧标签而拒绝：
   - 标签相同或仅写法不同（空格、标点、大小写、全称简称等）→ reject code="SAME_AS_OLD"。
   - 同义改写、近义说法、翻译或只换字面，所指的仍是旧标签那一个完整考点，没有新增的具体考查内容 → reject code="ALIAS_OF_OLD"。
   - 范围压缩或扩写后实质仍是同一个整体内容的重新命名，而不是一个独立的具体细节 → reject code="SAME_SCOPE_AS_OLD"。
5. 关键的正例口径：旧标签是较宽的类别，而候选明确指向该类中一个具体的、可单独记忆或设问的机制、步骤、性质、条件、关系或术语时，应 accept，即使旧标签宽泛地说也算它的一部分。这是有意的产品取舍：宁可把更具体的点当作新的小考点，也不要因为它属于旧大类就抹掉。例如旧标签泛指某类方法时，该类别中的一个具体方法、具体适用条件或具体性质可以成为新小考点；但把整个类别改叫另一种说法不算新。
6. 不要把相关性、同材料、因果或先后关系当作重复。只有当字面或语义确实指向同一完整考点时才因旧标签拒绝。不能因为用户需要若干道新题就放松对真实性、原子性和同义复用的标准。
7. previouslyProposed 是前几轮已经提出过的候选（无论当时是否通过）。若新候选只是其中一项的原样重复、同义改写、翻译、仅换字面或同范围改名，分别按上面的规则 reject，code 用 "SAME_AS_PRIOR_CANDIDATE"、"ALIAS_OF_PRIOR_CANDIDATE" 或 "SAME_SCOPE_AS_PRIOR_CANDIDATE"。这不是新增的旧用户标签；如果候选是此前候选所属大类下一个真正新增的具体考点，仍按正例口径判断，不因名称相关就拒绝。

只输出合法 JSON：
{"verdicts":[{"id":"C1","decision":"accept"或"reject","code":"ACCEPT"或上面的代码","matchedOld":"最相关的旧标签原文或空字符串","reason":"一句具体理由"}]}
verdicts 必须覆盖所有候选，顺序相同。`;

function buildGenerationPrompt(targetCount, maxPerTopic, allowedTypes, typeCounts) {
  const types = allowedTypes.join('/');
  const quotaTypes = typeCounts && typeof typeCounts === 'object'
    ? allowedTypes.filter((type) => Number(typeCounts[type]) > 0)
    : [];
  const quotaText = quotaTypes.length > 0
    ? `\n- 本轮题型配额：${quotaTypes.map((type) => type + ' ' + typeCounts[type] + ' 道').join('、')}。请按该分布出满 ${targetCount} 道，不能把某个题型的配额换成另一个题型。若某题型受主题上限或资料约束做不满，仍优先守住每主题上限和真实性，只报告能出的题，不重复题干，也不用其他题型或未获批主题替代。`
    : '';
  return `你根据已经通过准入的新考点候选写题。候选之外的主题不能拿来充当新考点。

严格规则：
- 只能选择输入给出的新考点，不得改名、概括、扩写或新增标签；不得把旧错题/复习标签当作 new。
- 每道 new 题必须指定 topicId，且恰好指向一个获准候选。题目真正考查候选的 claim 或其中的核心内容。
- 不输出 tag 或 strategy 字段，之后由程序按 topicId 映射成规范标签。不要自己造 tag。
- 本轮目标最多 ${targetCount} 道题；输入 accepted 中每项的 remaining 是该 topicId 本轮还可出的题数，必须遵守，同一个 topicId 在整个任务中合计最多 ${maxPerTopic} 道。若不足以兼顾数量与上限，就少返回，不为凑数改变主题或编造概念。若合格候选为 0，输出空数组。${quotaText}
- 只依据资料中的 claim，不得编造；题目、答案和解析要围绕指定候选，不要偏离到别的候选或旧标签。
- 只能用这些题型：${types}。single：4 个选项和整数 answer 下标；judge：options 为 ["正确","错误"]、answer 为 0 或 1；multi：至少 4 个选项和升序去重的整数数组 answer；term/short：名词解释/简答，不需要 options 和 answer。
- 输出纯 JSON 数组，字段只能是 topicId, type, question, options（客观题）, answer（客观题）, explanation。不要输出 strategy、tag 或 Markdown。`;
}

class NewTopicDiscoveryError extends Error {
  constructor(code, stage, message) {
    super(message || code);
    this.name = 'NewTopicDiscoveryError';
    this.code = code;
    this.stage = stage;
  }
}

// NFKC、去空白/标点，并去掉纯英文/数字的短括注，用于抓住“只多了个英文简称、
// 全半角或空格”的同一个旧标签。中文括注可能是细分主题而非别名，不在这里硬猜。
// 近义和粗细粒度仍由独立裁决处理，避免把一条词面规则当成语义真理。
function normalizeTagKey(value) {
  return String(value || '').normalize('NFKC').toLowerCase()
    .replace(/[（(【[][a-z][a-z0-9 .+\-_/]{1,24}[）)】\]]/g, '')
    .replace(/[\s\p{P}\p{S}]/gu, '');
}

function squashEvidence(value) {
  return String(value || '').replace(/\s+/g, '');
}

function candidateId(index, round) {
  return (round > 1 ? 'R' + round : '') + 'C' + (index + 1);
}

function parseJsonContent(content) {
  let text = String(content || '').trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!text) return null;
  try { return JSON.parse(text); } catch (_) { /* try extracting one JSON value */ }
  const starts = [text.indexOf('{'), text.indexOf('[')].filter((n) => n >= 0);
  if (starts.length === 0) return null;
  const start = Math.min(...starts);
  const close = text[start] === '{' ? '}' : ']';
  const end = text.lastIndexOf(close);
  if (end <= start) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch (_) { return null; }
}

function addUsage(total, usage) {
  if (!usage || typeof usage !== 'object') return total;
  for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
    if (Number.isFinite(Number(usage[key]))) total[key] += Number(usage[key]);
  }
  return total;
}

function responseFormatWithSchema(baseFormat, name, schema) {
  if (!baseFormat) return undefined;
  if (baseFormat.type === 'json_schema') {
    return { type: 'json_schema', json_schema: { name, schema } };
  }
  // json_object 只保证是对象。提示词要求对象；允许解析器兼容数组或对象包装。
  if (baseFormat.type === 'json_object') return baseFormat;
  return undefined;
}

function compactError(stage, code, message) {
  return new NewTopicDiscoveryError(code || 'STAGE_FAILED', stage, message || ('新考点探索在 ' + stage + ' 阶段失败'));
}

async function callStructured({
  stage, provider, apiKey, model, modelConfig, providerName, reasoning, signal,
  messages, schemaName, schema, maxTokens, maxAttempts, temperature, trace, usage,
}) {
  const baseFormat = responseFormatFor({ provider, providerName, model, modelConfig });
  const responseFormat = responseFormatWithSchema(baseFormat, schemaName, schema);
  const limit = Math.max(512, Number(maxTokens) || Math.min(16000, Number(modelConfig && modelConfig.maxOutput) || 16000));
  const opts = { temperature: typeof temperature === 'number' ? temperature : 0.7, max_tokens: limit, ...(reasoning || {}) };
  if (signal) opts.signal = signal;
  if (responseFormat) opts.response_format = responseFormat;
  const attempts = Math.max(1, Math.min(2, Number(maxAttempts) || 1));
  let currentMessages = messages.slice();
  let lastCode = 'INVALID_OUTPUT';

  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (signal && signal.aborted) throw compactError(stage, 'ABORTED', '已取消新考点探索');
    const startedAt = Date.now();
    let completion;
    try {
      completion = await provider.chatCompletions(apiKey, model, currentMessages, opts);
    } catch (e) {
      if (signal && signal.aborted) throw compactError(stage, 'ABORTED', '已取消新考点探索');
      throw compactError(stage, 'UPSTREAM_FAILED', '模型调用失败：' + (e && e.message ? e.message : '未知错误'));
    }
    const content = completion && completion.choices && completion.choices[0]
      && completion.choices[0].message ? completion.choices[0].message.content : '';
    addUsage(usage, completion && completion.usage);
    trace.push({ stage, model, attempt, ms: Date.now() - startedAt });
    const parsed = parseJsonContent(content);
    if (parsed !== null) return { parsed, content };
    lastCode = 'INVALID_JSON';
    currentMessages = messages.concat([{
      role: 'user',
      content: '上一次输出不合法或缺少要求的 JSON 结构。请重新输出严格合法的 JSON，不要加代码块、解释或未加反斜杠的双引号。',
    }]);
  }
  throw compactError(stage, lastCode, stage + ' 阶段没有返回可解析的 ' + schemaName);
}

const NULLABLE_STRING = { type: 'string' };
const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          decision: { type: 'string', enum: ['accept', 'reject'] },
          code: { type: 'string' },
          matchedOld: NULLABLE_STRING,
          reason: { type: 'string' },
        },
        required: ['id', 'decision', 'code', 'matchedOld', 'reason'],
      },
    },
  },
  required: ['verdicts'],
};

function buildCandidateSchema() {
  return {
    type: 'object',
    properties: {
      candidates: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            label: { type: 'string' },
            claim: { type: 'string' },
            evidence: { type: 'string' },
            kind: { type: 'string' },
          },
          required: ['label', 'claim', 'evidence', 'kind'],
        },
      },
    },
    required: ['candidates'],
  };
}

function buildQuestionSchema(allowedTypes) {
  return {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        topicId: { type: 'string' },
        type: { type: 'string', enum: allowedTypes },
        question: { type: 'string' },
        options: { type: 'array', items: { type: 'string' } },
        answer: {
          anyOf: [
            { type: 'integer' },
            { type: 'array', items: { type: 'integer' } },
          ],
        },
        explanation: { type: 'string' },
      },
      required: ['topicId', 'type', 'question', 'explanation'],
    },
  };
}

function normalizeCandidates(parsed, round = 1) {
  const raw = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.candidates) ? parsed.candidates : null);
  if (!raw) return null;
  const out = [];
  for (let i = 0; i < Math.min(raw.length, MAX_CANDIDATES); i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') return null;
    const label = String(item.label || '').trim();
    const claim = String(item.claim || '').trim();
    const evidence = String(item.evidence || '').trim();
    const kind = String(item.kind || '').trim();
    if (!label || !claim || !evidence) return null;
    out.push({ id: candidateId(i, round), label, claim, evidence, kind });
  }
  return out;
}

function normalizeVerdicts(parsed) {
  const raw = parsed && Array.isArray(parsed.verdicts) ? parsed.verdicts : null;
  if (!raw) return null;
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const decision = String(item.decision || '').toLowerCase();
    if (decision !== 'accept' && decision !== 'reject') return null;
    out.push({
      id: String(item.id || '').trim(),
      decision,
      code: String(item.code || (decision === 'accept' ? 'ACCEPT' : 'REJECT')).trim(),
      matchedOld: String(item.matchedOld || '').trim(),
      reason: String(item.reason || '').trim(),
    });
  }
  return out;
}

/**
 * Run discovery -> adjudication -> closed-set generation.
 *
 * The result is a preview, not a database write. Its lifecycle stays independent
 * of existing error/review tags until a product decision promotes it.
 */
async function runNewTopicDiscovery(options) {
  const opts = options || {};
  const {
    provider, apiKey, model, modelConfig = {}, providerName,
    sourceText, oldTags = [],
    targetCount = DEFAULT_TARGET,
    typeCounts,
    maxPerTopic = DEFAULT_MAX_PER_TOPIC,
    allowedTypes = ['single', 'judge', 'term', 'short'],
    questionSettings,
    reasoning, judgeReasoning = reasoning, generateReasoning = reasoning,
    judgeModel = model,
    signal, maxAttemptsPerStage = 1,
    maxDiscoveryRounds = DEFAULT_MAX_DISCOVERY_ROUNDS,
    maxGenerationRounds = DEFAULT_MAX_GENERATION_ROUNDS,
    requireComplete = false,
    temperature = 0.7, judgeTemperature = temperature, generateTemperature = temperature,
    maxTokens, judgeMaxTokens = maxTokens, generateMaxTokens = maxTokens,
  } = opts;

  if (!provider || typeof provider.chatCompletions !== 'function') throw new TypeError('runNewTopicDiscovery requires provider.chatCompletions');
  if (!apiKey || !model) throw new TypeError('runNewTopicDiscovery requires apiKey and model');
  if (typeof sourceText !== 'string' || !sourceText.trim()) throw new TypeError('runNewTopicDiscovery requires non-empty sourceText');
  if (!Number.isInteger(targetCount) || targetCount < 1 || targetCount > 200) throw new TypeError('targetCount must be an integer from 1 to 200');
  if (!Number.isInteger(maxPerTopic) || maxPerTopic < 1) throw new TypeError('maxPerTopic must be a positive integer');
  if (!Number.isInteger(maxDiscoveryRounds) || maxDiscoveryRounds < 1 || maxDiscoveryRounds > 1000) {
    throw new TypeError('maxDiscoveryRounds must be an integer from 1 to 1000');
  }
  if (!Number.isInteger(maxGenerationRounds) || maxGenerationRounds < 1 || maxGenerationRounds > 1000) {
    throw new TypeError('maxGenerationRounds must be an integer from 1 to 1000');
  }
  if (!Array.isArray(allowedTypes) || allowedTypes.length === 0 || allowedTypes.some((t) => !['single', 'judge', 'multi', 'term', 'short'].includes(t))) {
    throw new TypeError('allowedTypes contains an unsupported type');
  }
  let fixedQuotas = null;
  if (typeCounts !== undefined) {
    if (!typeCounts || typeof typeCounts !== 'object' || Array.isArray(typeCounts)) throw new TypeError('typeCounts must be an object');
    fixedQuotas = {};
    let total = 0;
    for (const type of allowedTypes) {
      const value = typeCounts[type] === undefined ? 0 : typeCounts[type];
      if (!Number.isInteger(value) || value < 0) throw new TypeError('typeCounts.' + type + ' must be a non-negative integer');
      fixedQuotas[type] = value;
      total += value;
    }
    for (const key of Object.keys(typeCounts)) {
      if (!allowedTypes.includes(key) && Number(typeCounts[key]) !== 0) throw new TypeError('typeCounts contains a type outside allowedTypes');
    }
    if (total !== targetCount) throw new TypeError('typeCounts total must equal targetCount');
  }

  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const trace = [];
  const cleanOldTags = Array.from(new Set((Array.isArray(oldTags) ? oldTags : []).map((t) => String(t || '').trim()).filter(Boolean)));
  const oldKeys = new Set(cleanOldTags.map(normalizeTagKey).filter(Boolean));
  const material = sourceText.trim();
  const allowed = Array.from(new Set(allowedTypes));
  const baseCall = {
    provider, apiKey, modelConfig, providerName, signal, maxAttempts: maxAttemptsPerStage,
    trace, usage,
  };

  const firstKeyUse = new Map();
  const previousLabels = [];
  const reviewedCandidates = [];
  const accepted = [];
  const discoveryStats = [];
  const warnings = [];
  let stalledDiscoveryRounds = 0;

  // A shortfall caused by strict adjudication is not evidence that the material
  // has no more usable points. Spend a bounded number of additional discovery
  // rounds on topics not proposed before. The judge and all deterministic gates
  // still apply to every round; repeating a round never guarantees acceptance.
  for (let round = 1; round <= maxDiscoveryRounds; round++) {
    if (accepted.length * maxPerTopic >= targetCount) break;
    const capacityGap = Math.max(0, targetCount - accepted.length * maxPerTopic);
    const requestedTopics = Math.max(1, Math.ceil(capacityGap / maxPerTopic));
    const discoveryUser = ['资料：\n' + material];
    if (previousLabels.length > 0) {
      discoveryUser.push('\n此前已经提出的候选（本轮不要再次提出，也不要用同义改写重复）：\n' + JSON.stringify(previousLabels));
    }
    try {
      const discovery = await callStructured({
        ...baseCall, stage: 'discover', model, reasoning, temperature,
        messages: [{ role: 'system', content: buildDiscoveryPrompt(requestedTopics) }, { role: 'user', content: discoveryUser.join('\n') }],
        schemaName: 'candidates', schema: buildCandidateSchema(), maxTokens,
      });
      const candidates = normalizeCandidates(discovery.parsed, round);
      if (!candidates) throw compactError('discover', 'INVALID_SHAPE', '候选发现结果不符合约定结构');

      // Deterministic gates happen before spending a judge call. A judge can never
      // override a fabricated quote, an exact old-label duplicate, or a label that
      // was already proposed in this task (including one rejected in an earlier round).
      const toJudge = [];
      const decisions = new Map();
      const materialKey = squashEvidence(material);
      for (const c of candidates) {
        const exact = squashEvidence(c.evidence).length >= 4 && materialKey.includes(squashEvidence(c.evidence));
        const key = normalizeTagKey(c.label);
        const previouslyUsedId = key ? firstKeyUse.get(key) : null;
        if (key && !previouslyUsedId) firstKeyUse.set(key, c.id);
        if (!exact) {
          decisions.set(c.id, { id: c.id, decision: 'reject', code: 'EVIDENCE_NOT_FOUND', matchedOld: '', reason: '引句不能逐字在资料中定位，未进入语义审核', evidenceExact: false });
          continue;
        }
        if (key && oldKeys.has(key)) {
          decisions.set(c.id, { id: c.id, decision: 'reject', code: 'EXACT_OLD_TAG', matchedOld: c.label, reason: '规范化后与已有错题或复习标签相同', evidenceExact: true });
          continue;
        }
        if (previouslyUsedId) {
          decisions.set(c.id, { id: c.id, decision: 'reject', code: 'DUPLICATE_CANDIDATE_LABEL', matchedOld: '', reason: '与候选 ' + previouslyUsedId + ' 规范化后重名（本轮或此前轮次已经提出）', evidenceExact: true });
          continue;
        }
        toJudge.push(c);
      }

      if (toJudge.length > 0) {
        const judgeInput = JSON.stringify({
          material,
          oldTags: cleanOldTags,
          ...(previousLabels.length > 0 ? { previouslyProposed: previousLabels } : {}),
          candidates: toJudge.map(({ id, label, claim, evidence, kind }) => ({ id, label, claim, evidence, kind })),
        }, null, 2);
        const judged = await callStructured({
          ...baseCall, stage: 'adjudicate', model: judgeModel, reasoning: judgeReasoning, temperature: judgeTemperature,
          messages: [{ role: 'system', content: ADJUDICATION_PROMPT }, { role: 'user', content: judgeInput }],
          schemaName: 'verdicts', schema: VERDICT_SCHEMA, maxTokens: judgeMaxTokens,
        });
        const verdicts = normalizeVerdicts(judged.parsed);
        if (!verdicts) throw compactError('adjudicate', 'INVALID_SHAPE', '裁决结果不符合约定结构');
        const counts = new Map();
        for (const v of verdicts) counts.set(v.id, (counts.get(v.id) || 0) + 1);
        const verdictById = new Map(verdicts.map((v) => [v.id, v]));
        for (const c of toJudge) {
          const v = verdictById.get(c.id);
          if (!v || counts.get(c.id) !== 1) {
            decisions.set(c.id, { id: c.id, decision: 'reject', code: !v ? 'MISSING_VERDICT' : 'AMBIGUOUS_VERDICT', matchedOld: '', reason: '裁决没有对这一候选给出一条明确意见', evidenceExact: true });
          } else {
            decisions.set(c.id, { ...v, evidenceExact: true });
          }
        }
      }

      const reviewed = candidates.map((c) => ({ ...c, evidenceExact: !!decisions.get(c.id).evidenceExact, ...decisions.get(c.id) }));
      const roundAccepted = reviewed.filter((c) => c.decision === 'accept').map(({ id, label, claim }) => ({ id, label, claim }));
      reviewedCandidates.push(...reviewed);
      accepted.push(...roundAccepted);
      discoveryStats.push({ round, candidates: candidates.length, accepted: roundAccepted.length });
      stalledDiscoveryRounds = roundAccepted.length === 0 ? stalledDiscoveryRounds + 1 : 0;
      for (const c of candidates) {
        if (!previousLabels.includes(c.label)) previousLabels.push(c.label);
      }
      // Retrying an identical empty reply cannot add information or exclusions.
      // Two consecutive rounds with no newly approved topic mean continuing is
      // no longer making progress; do not burn the entire safety budget.
      if (candidates.length === 0 || stalledDiscoveryRounds >= 2) break;
    } catch (error) {
      // The first pass keeps the existing fail-closed contract. Optional
      // replenishment must not throw away accepted topics already secured.
      if (!(error instanceof NewTopicDiscoveryError)) throw error;
      if (round === 1 || (error && error.code === 'ABORTED') || (signal && signal.aborted)) throw error;
      warnings.push('补充寻找新考点时模型调用失败，已停止补找');
      break;
    }
  }

  if (requireComplete && accepted.length * maxPerTopic < targetCount) {
    const detail = warnings.length > 0 ? '（' + warnings.join('；') + '）' : '';
    throw compactError(
      'discover',
      'INSUFFICIENT_APPROVED_TOPICS',
      '严格审核后可用于出题的新考点仍不足：' + accepted.length + ' 个主题最多可出 ' +
        (accepted.length * maxPerTopic) + ' 道，本轮需要 ' + targetCount + ' 道' + detail + '。本次不会保存少题结果'
    );
  }

  if (accepted.length === 0) {
    return {
      questions: [], accepted, candidates: reviewedCandidates,
      shortfall: targetCount, warnings: warnings.slice(),
      ...(fixedQuotas ? { typeShortfall: { ...fixedQuotas } } : {}), usage, trace,
      discoveryRounds: discoveryStats.length, generationRounds: 0,
    };
  }

  // Generation sees neither the source nor old labels; only frozen accepted cards.
  // The code recomputes each type's remaining quota after every reply. Until the
  // target is full (or two successive replies make no progress), it calls again
  // with only the missing types and each approved card's remaining capacity.
  // No new topic, tag, old top-up or self-check is introduced by these calls.
  const byId = new Map(accepted.map((c) => [c.id, c]));
  const rejected = { shape: 0, id: 0, cap: 0, type: 0, duplicate: 0 };
  const typeShortfall = fixedQuotas ? { ...fixedQuotas } : null;
  const perTopic = new Map();
  const seenStems = new Set();
  const kept = [];
  let generationRounds = 0;
  let stalledGenerationRounds = 0;

  while (generationRounds < maxGenerationRounds && kept.length < targetCount) {
    const remainingCount = typeShortfall
      ? allowed.reduce((sum, type) => sum + Math.max(0, typeShortfall[type] || 0), 0)
      : targetCount - kept.length;
    const eligible = accepted.filter((c) => (perTopic.get(c.id) || 0) < maxPerTopic);
    const activeAllowed = allowed.filter((type) => !typeShortfall || typeShortfall[type] > 0);
    if (remainingCount <= 0 || eligible.length === 0 || activeAllowed.length === 0) break;

    const keptBefore = kept.length;
    generationRounds++;
    let generation;
    try {
      generation = await callStructured({
        ...baseCall, stage: 'generate', model, reasoning: generateReasoning, temperature: generateTemperature,
        messages: [
          { role: 'system', content: buildGenerationPrompt(remainingCount, maxPerTopic, activeAllowed, typeShortfall) },
          { role: 'user', content: JSON.stringify({
            accepted: eligible.map((c) => ({ ...c, remaining: maxPerTopic - (perTopic.get(c.id) || 0) })),
          }) },
        ],
        schemaName: 'questions', schema: buildQuestionSchema(activeAllowed), maxTokens: generateMaxTokens,
      });
    } catch (error) {
      if (!(error instanceof NewTopicDiscoveryError)) throw error;
      if (generationRounds === 1 || (error && error.code === 'ABORTED') || (signal && signal.aborted)) throw error;
      generationRounds--;
      warnings.push('补充出题时模型调用失败，已停止补出');
      break;
    }
    const rawQuestions = Array.isArray(generation.parsed)
      ? generation.parsed
      : (generation.parsed && Array.isArray(generation.parsed.questions) ? generation.parsed.questions : null);
    if (!rawQuestions) {
      if (generationRounds === 1) throw compactError('generate', 'INVALID_SHAPE', '出题结果不符合约定结构');
      generationRounds--;
      warnings.push('补充出题时模型没有返回约定的结构，已停止补出');
      break;
    }

    const shaped = [];
    for (const raw of rawQuestions) {
      if (!raw || typeof raw !== 'object') { rejected.shape++; continue; }
      const topic = byId.get(String(raw.topicId || ''));
      if (!topic) { rejected.id++; continue; }
      // Deliberately whitelist fields. Any tag/strategy produced by the model is ignored.
      const q = {
        type: raw.type,
        question: raw.question,
        explanation: raw.explanation,
        tag: topic.label,
        strategy: 'new',
        _topicId: topic.id,
      };
      if (raw.options !== undefined) q.options = raw.options;
      if (raw.answer !== undefined) q.answer = raw.answer;
      shaped.push(q);
    }
    const normalized = normalizeQuestions(shaped);
    const valid = validateQuestionSet(normalized, questionSettings).questions;
    for (const q of valid) {
      if (kept.length >= targetCount) break;
      if (!activeAllowed.includes(q.type)) { rejected.type++; continue; }
      if (typeShortfall && typeShortfall[q.type] <= 0) { rejected.type++; continue; }
      const topicId = q._topicId;
      const used = perTopic.get(topicId) || 0;
      if (used >= maxPerTopic) { rejected.cap++; continue; }
      const stem = String(q.question || '').replace(/\s+/g, '');
      if (seenStems.has(stem)) { rejected.duplicate++; continue; }
      seenStems.add(stem);
      perTopic.set(topicId, used + 1);
      if (typeShortfall) typeShortfall[q.type] -= 1;
      delete q._topicId;
      kept.push(q);
    }
    stalledGenerationRounds = kept.length === keptBefore ? stalledGenerationRounds + 1 : 0;
    if (stalledGenerationRounds >= 2) break;
  }

  if (rejected.shape) warnings.push(rejected.shape + ' 道输出不是对象，已丢弃');
  if (rejected.id) warnings.push(rejected.id + ' 道题引用了未获准 topicId，已丢弃');
  if (rejected.cap) warnings.push(rejected.cap + ' 道超过每主题上限，已丢弃');
  if (rejected.type) warnings.push(rejected.type + ' 道题型不在本次配额内或已额满，已丢弃');
  if (rejected.duplicate) warnings.push(rejected.duplicate + ' 道题干重复，已丢弃');
  const finalShortfall = Math.max(0, targetCount - kept.length);
  if (requireComplete && finalShortfall > 0) {
    const detail = warnings.length > 0 ? '（' + warnings.join('；') + '）' : '';
    throw compactError(
      'generate',
      'INCOMPLETE_GENERATION',
      '自动补出后仍缺 ' + finalShortfall + ' 道题，未达到本轮的 ' + targetCount + ' 道新题目标' + detail + '。本次不会保存少题结果'
    );
  }
  return {
    questions: orderQuestionsByType(kept),
    accepted,
    candidates: reviewedCandidates,
    shortfall: finalShortfall,
    ...(typeShortfall ? { typeShortfall } : {}),
    warnings,
    usage,
    trace,
    discoveryRounds: discoveryStats.length,
    generationRounds,
  };
}

module.exports = {
  DISCOVERY_PROMPT,
  ADJUDICATION_PROMPT,
  MAX_CANDIDATES,
  DEFAULT_TARGET,
  DEFAULT_MAX_PER_TOPIC,
  DEFAULT_MAX_DISCOVERY_ROUNDS,
  DEFAULT_MAX_GENERATION_ROUNDS,
  NewTopicDiscoveryError,
  normalizeTagKey,
  parseJsonContent,
  buildDiscoveryPrompt,
  buildGenerationPrompt,
  runNewTopicDiscovery,
};
