'use strict';

function positiveIntFromEnv(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

const MiB = 1024 * 1024;

// 题库配额（按账号计）。可通过环境变量覆盖，默认给足现有 2000+ 题体量：
// - 题目正文 + 答案 + 轮次引用/答案/元数据合计 64 MiB；单题正文 512 KiB
// - 10 万题；5 万个轮次；单轮 5000 题
// 轮次只保存 qid 引用/答案，不重复保存题面，因此主要容量约束在题目行。
const BANK_LIMITS = Object.freeze({
  maxQuestions: positiveIntFromEnv('BANK_MAX_QUESTIONS', 100000),
  maxBytes: positiveIntFromEnv('BANK_MAX_BYTES', 64 * MiB),
  maxQuestionBytes: positiveIntFromEnv('BANK_MAX_QUESTION_BYTES', 512 * 1024),
  maxRoundQuestions: positiveIntFromEnv('BANK_MAX_ROUND_QUESTIONS', 5000),
  maxRounds: positiveIntFromEnv('BANK_MAX_ROUNDS', 50000),
  maxBatchOps: positiveIntFromEnv('BANK_MAX_BATCH_OPS', 500),
  // 单次分页响应上限；即使客户端请求 1000 题，单页也不会返回几百 MB。
  maxPageBytes: positiveIntFromEnv('BANK_MAX_PAGE_BYTES', 8 * MiB),
});

module.exports = { BANK_LIMITS };
