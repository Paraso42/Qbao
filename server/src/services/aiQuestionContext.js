'use strict';

// AI 出题的「输入上下文」：题型归一、章节资料合并、历史提示、系统提示词与消息体。
// /ai/generate（直连）与 aiTaskService（后台任务）共用，避免两条链路在资料、
// 图片、历史或默认提示词上出现行为漂移。

const { normalizeTypeCounts } = require('../lib/aiRequest');
const { loadPoolTextForChapter } = require('../lib/poolText');
const { buildChapterHistoryPrompt } = require('../lib/chapterHistoryPrompt');
const { buildAiMessages } = require('../lib/aiImages');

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
} = {}) {
  const spec = normalizeTypeCounts(typeCounts);
  const images = Array.isArray(imageUrls) ? imageUrls : [];
  let systemPrompt = prompt || DEFAULT_SYSTEM_PROMPT;
  // DeepSeek 只支持 json_object 模式，提示词中必须明确要求对象包装。
  if (providerName === 'deepseek') systemPrompt += DEEPSEEK_JSON_HINT;

  let userText = textContent || '';
  const pool = await loadPoolTextForChapter(userId, chapterId || null, userText);
  userText = pool.text;
  if (!userText) {
    userText = images.length > 0 ? '请根据以下图片资料出题。' : '请生成一些通用练习题';
  }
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
