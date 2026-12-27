'use strict';

// 章节出题前规则校验：
// 以服务端题库轮次为准。answer_sessions 每章只有一条当前会话，无法代表
// 多端同步后同章的全部轮次，因此不再参与“能否继续出题”的判断。
// 只要存在未答完且用户未明确结束（_finalized）的轮次，就禁止再次出题。

const { pool } = require('../db');
const { ApiError } = require('../lib/errorHandler');
const { findUnfinishedRound, unfinishedRoundMessage } = require('./aiRoundService');

async function assertChapterCanGenerate(userId, chapterId) {
  if (!chapterId) return;
  const unfinishedRound = await findUnfinishedRound(pool, userId, chapterId);
  if (unfinishedRound) throw new ApiError(409, unfinishedRoundMessage(unfinishedRound));
}

module.exports = { assertChapterCanGenerate };
