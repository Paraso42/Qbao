'use strict';

// AI 出题的「输入上下文」：题型归一、章节资料合并、历史提示、系统提示词与消息体。
// /ai/generate（直连）与 aiTaskService（后台任务）共用，避免两条链路在资料、
// 图片、历史或默认提示词上出现行为漂移。

const { normalizeTypeCounts } = require('../lib/aiRequest');
const { loadPoolTextForChapter } = require('../lib/poolText');
const { buildChapterHistoryPrompt } = require('../lib/chapterHistoryPrompt');
const { buildAiMessages } = require('../lib/aiImages');
const { ApiError } = require('../lib/ApiError');

const NO_USABLE_SOURCE = '没有可用的复习资料，请重新上传后再出题';

const DEFAULT_SYSTEM_PROMPT = [
  '你是一个出题助手。请根据提供的资料生成考试题目。',
  '',
  '重要规则：',
  '1. 只输出纯JSON数组，不要包含任何其他文字、代码块标记或解释',
  '2. 每道题必须包含字段：type(值为single/judge/term/short)、question、options(数组)、answer(数字索引)、tag、strategy(值为error/review/new)、explanation',
  '3. 单选题(single)：options为4个选项的数组，answer为0-3的索引',
  '4. 判断题(judge)：options为["正确","错误"]，answer为0或1',
  '5. 名词解释(term)和简答题(short)：不需要options和answer',
  '6. 输出顺序：单选题→判断题→名词解释→简答题',
  '7. LaTeX公式格式：题目中含有数学符号、上下标、分式、根号、积分、求和等内容时，必须使用$...$包裹行内公式（如$x_1$、$E=mc^2$），使用$$...$$包裹独立公式块（如$$\\sum_{i=1}^{n} x_i$$）',
  '8. 不得与资料中的示例或此前已出题目雷同；同知识点请变换问法、场景或数值',
].join('\n');

const DEEPSEEK_JSON_HINT = '\n\n输出格式（覆盖上文的数组要求）：当前供应商只支持 json_object，必须输出一个合法的JSON对象 {"questions": [...]}，不要输出纯数组或其他格式。';

async function buildQuestionContext({
  userId,
  chapterId,
  textContent,
  chapterHistory,
  prompt,
  imageUrls,
  typeCounts,
  providerName,
  responseFormat,
} = {}) {
  const spec = normalizeTypeCounts(typeCounts);
  const images = Array.isArray(imageUrls) ? imageUrls : [];
  let systemPrompt = prompt || DEFAULT_SYSTEM_PROMPT;
  // json_object 模式要求顶层是对象，因此必须明确要求 {"questions": [...]} 包装；
  // Json Schema / Gemini / 纯提示词路径仍然输出数组。以实际下发的格式为准，
  // 不用供应商名判断，避免自定义模型或协议切换后提示词与 response_format 冲突。
  const usesJsonObject = responseFormat
    ? responseFormat.type === 'json_object'
    : providerName === 'deepseek';
  if (usesJsonObject) systemPrompt += DEEPSEEK_JSON_HINT;

  let userText = textContent || '';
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
  userText += buildChapterHistoryPrompt(chapterHistory);

  return {
    counts: spec.counts,
    totalQuestions: spec.total,
    systemPrompt,
    userText,
    messages: buildAiMessages(systemPrompt, userText, images),
    poolFilesStatus: pool.poolFilesStatus,
    imageUrls: images,
  };
}

module.exports = {
  DEFAULT_SYSTEM_PROMPT,
  DEEPSEEK_JSON_HINT,
  buildQuestionContext,
};
