'use strict';

// AI 出题的「输入上下文」：题型归一、章节资料合并、历史提示、系统提示词与消息体。
// /ai/generate（直连）与 aiTaskService（后台任务）共用，避免两条链路在资料、
// 图片、历史或默认提示词上出现行为漂移。

const { normalizeTypeCounts } = require('../lib/aiRequest');
const { loadPoolTextForChapter } = require('../lib/poolText');
const { buildChapterHistoryPrompt } = require('../lib/chapterHistoryPrompt');
const { buildAiMessages } = require('../lib/aiImages');
const { ApiError } = require('../lib/ApiError');
const {
  QUESTION_TYPE_ORDER,
  normalizeQuestionSettings,
} = require('../lib/aiQuestionSettings');

const NO_USABLE_SOURCE = '没有可用的复习资料，请重新上传后再出题';

function buildMultiRule(settings) {
  const { optionCount, allowSingleCorrect, allowAllCorrect } = settings;
  const minCorrect = allowSingleCorrect ? 1 : 2;
  const maxCorrect = allowAllCorrect ? optionCount : optionCount - 1;
  const rightRange = minCorrect === maxCorrect ? String(minCorrect) : (minCorrect + '~' + maxCorrect);
  const constraints = [];
  if (!allowSingleCorrect) constraints.push('不能只有一个正确项');
  if (!allowAllCorrect) constraints.push('不能所有选项都正确');
  return '不定项选择题(multi)：options必须恰好' + optionCount + '个选项的数组，' +
    'answer必须是' + rightRange + '个正确项下标的数组（0开始、升序去重），' +
    '例如选项 A、C 正确时 answer 为 [0,2]' +
    (constraints.length > 0 ? '；' + constraints.join('，') : '');
}

function buildMultiExample(settings) {
  const { optionCount, allowSingleCorrect, allowAllCorrect } = settings;
  const minCorrect = allowSingleCorrect ? 1 : 2;
  const maxCorrect = allowAllCorrect ? optionCount : optionCount - 1;
  const count = Math.max(minCorrect, Math.min(maxCorrect, 2));
  const options = [];
  for (let i = 0; i < optionCount; i++) options.push('选项' + (i + 1));
  const answer = [];
  for (let i = 0; i < count; i++) answer.push(i);
  return {
    type: 'multi',
    question: '根据资料，下列说法正确的有哪些？',
    options,
    answer,
    tag: '示例知识点',
    strategy: 'new',
    explanation: '正确项为 ' + answer.map((i) => String.fromCharCode(65 + i)).join('、') + '。',
  };
}

// 只把本次真正设置了题量的题型写进提示词。某题型为 0 时整段规则与示例都摘除，
// 避免模型看到规则就顺手生成；所有题型都为 0 是非法输入，由请求层拦截。
function buildDefaultSystemPrompt(typeCounts, questionSettings) {
  const counts = typeCounts && typeof typeCounts === 'object' ? typeCounts : {};
  const active = QUESTION_TYPE_ORDER.filter((type) => (Number(counts[type]) || 0) > 0);
  const multiSettings = normalizeQuestionSettings(questionSettings).multi;
  const activeEnum = active.length > 0 ? active.join('/') : 'single/judge/multi/term/short';

  const rules = [
    '只输出纯JSON数组，不要包含任何其他文字、代码块标记或解释',
    '只生成以下题型，未列出的题型不要生成：' + (active.length > 0 ? activeEnum : '按用户要求'),
    '每道题必须包含字段：type(值为' + activeEnum + ')、question、tag、strategy(值为error/review/new)、explanation' +
      (active.some((t) => t === 'single' || t === 'judge' || t === 'multi') ? '；客观题另含 options(数组) 与 answer' : ''),
  ];

  if (active.indexOf('single') >= 0) {
    rules.push('单选题(single)：options为4个选项的数组，answer为0-3的索引');
  }
  if (active.indexOf('judge') >= 0) {
    rules.push('判断题(judge)：options为["正确","错误"]，answer为0或1');
  }
  if (active.indexOf('multi') >= 0) {
    rules.push(buildMultiRule(multiSettings));
    rules.push('不定项选择题示例：' + JSON.stringify(buildMultiExample(multiSettings)));
  }
  if (active.indexOf('term') >= 0) {
    rules.push('名词解释(term)：不需要options和answer');
  }
  if (active.indexOf('short') >= 0) {
    rules.push('简答题(short)：不需要options和answer');
  }
  if (active.length > 0) {
    rules.push('输出顺序：' + active.map((t) => ({ single: '单选题', judge: '判断题', multi: '不定项选择题', term: '名词解释', short: '简答题' })[t]).join('→'));
  }
  rules.push('LaTeX公式格式：题目中含有数学符号、上下标、分式、根号、积分、求和等内容时，必须使用$...$包裹行内公式（如$x_1$、$E=mc^2$），使用$$...$$包裹独立公式块（如$$\\sum_{i=1}^{n} x_i$$）');
  rules.push('不得与资料中的示例或此前已出题目雷同；同知识点请变换问法、场景或数值');

  return [
    '你是一个出题助手。请根据提供的资料生成考试题目。',
    '',
    '重要规则：',
    ...rules.map((rule, i) => (i + 1) + '. ' + rule),
  ].join('\n');
}

const DEFAULT_SYSTEM_PROMPT = buildDefaultSystemPrompt({ single: 1, judge: 1, multi: 1, term: 1, short: 1 });

const DEEPSEEK_JSON_HINT = '\n\n输出格式（覆盖上文的数组要求）：当前供应商只支持 json_object，必须输出一个合法的JSON对象 {"questions": [...]}，不要输出纯数组或其他格式。';

async function buildQuestionContext({
  userId,
  chapterId,
  textContent,
  inlineText,
  chapterHistory,
  prompt,
  imageUrls,
  typeCounts,
  questionSettings,
  providerName,
  responseFormat,
} = {}) {
  const spec = normalizeTypeCounts(typeCounts);
  const images = Array.isArray(imageUrls) ? imageUrls : [];
  const settings = normalizeQuestionSettings(questionSettings);
  let systemPrompt = prompt || buildDefaultSystemPrompt(spec.counts, settings);
  // json_object 模式要求顶层是对象，因此必须明确要求 {"questions": [...]} 包装；
  // Json Schema / Gemini / 纯提示词路径仍然输出数组。以实际下发的格式为准，
  // 不用供应商名判断，避免自定义模型或协议切换后提示词与 response_format 冲突。
  const usesJsonObject = responseFormat
    ? responseFormat.type === 'json_object'
    : providerName === 'deepseek';
  if (usesJsonObject) systemPrompt += DEEPSEEK_JSON_HINT;

  // 章节资料的唯一来源是服务端文件池。客户端提交的正文可能来自已经过期的
  // 本机缓存，也曾在文件仍有效时与文件池重复合并；有章节时一律不采用。
  // 没有章节的旧通用出题接口仍可显式提交纯文本。
  let userText = (!chapterId || inlineText === true) ? (textContent || '') : '';
  const pool = await loadPoolTextForChapter(userId, chapterId || null, userText);
  userText = pool.text;
  const hasText = String(userText || '').trim().length > 0;
  if (!hasText && images.length === 0) {
    // 资料过期/抽取为空时，旧逻辑会替换成“请生成一些通用练习题”并继续调用模型，
    // 用户看到的是出题成功，实际题目与资料无关。这里必须在调用模型前硬失败。
    const statuses = pool.poolFilesStatus || [];
    const allExpired = statuses.length > 0 && statuses.every((s) => s && s.expired);
    const allUnreadable = statuses.length > 0 && statuses.every((s) => s && (!s.found || !s.extracted || s.empty));
    throw new ApiError(
      422,
      allExpired
        ? '本章节的复习资料已过期或已删除，请重新上传后再出题'
        : allUnreadable
          ? '本章节的复习资料无法提取出可用文字，请重新上传或改用图片资料'
          : NO_USABLE_SOURCE
    );
  }
  if (!hasText) userText = '请根据以下图片资料出题。';
  // 内测新考点流程只认能逐字回查的正文；图片/无文字资料不能拿这段占位文字
  // 当证据，所以单独返回原始正文，不把随后拼接的历史提示词当课程资料。
  const materialText = hasText ? userText : '';
  userText += buildChapterHistoryPrompt(chapterHistory, spec.counts);

  return {
    counts: spec.counts,
    totalQuestions: spec.total,
    questionSettings: settings,
    systemPrompt,
    userText,
    materialText,
    messages: buildAiMessages(systemPrompt, userText, images),
    poolFilesStatus: pool.poolFilesStatus,
    imageUrls: images,
  };
}

module.exports = {
  DEFAULT_SYSTEM_PROMPT,
  DEEPSEEK_JSON_HINT,
  buildDefaultSystemPrompt,
  buildQuestionContext,
};
