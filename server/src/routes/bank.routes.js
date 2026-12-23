'use strict';

const { requireAuth } = require('../middleware');
const { asyncHandler } = require('../lib/errorHandler');
const { validate } = require('../lib/validate');
const {
  bankSyncSchema,
  bankListQuerySchema,
  bankChangesQuerySchema,
  bankChapterParamsSchema,
} = require('../schemas/bank.schema');
const bank = require('../services/bankService');

module.exports = function (app) {
  // 题库概览：版本、题量、容量、配额；客户端启动时用它确认服务端题库已初始化。
  app.get('/api/v1/bank/overview', requireAuth, asyncHandler(async (req, res) => {
    res.json(await bank.getOverview(req.userId));
  }));

  // 增量变更：返回 since 之后被修改/删除的题目和轮次。
  app.get('/api/v1/bank/changes', requireAuth,
    validate({ query: bankChangesQuerySchema }),
    asyncHandler(async (req, res) => {
      res.json(await bank.listChanges(req.userId, req.query.since || 0, {
        limit: req.query.limit,
      }));
    }));

  app.get('/api/v1/bank/chapters/:chapterId/questions', requireAuth,
    validate({ params: bankChapterParamsSchema, query: bankListQuerySchema }),
    asyncHandler(async (req, res) => {
      res.json(await bank.listQuestions(req.userId, req.params.chapterId, {
        limit: req.query.limit,
        cursor: req.query.cursor,
      }));
    }));

  app.get('/api/v1/bank/chapters/:chapterId/rounds', requireAuth,
    validate({ params: bankChapterParamsSchema, query: bankListQuerySchema }),
    asyncHandler(async (req, res) => {
      res.json(await bank.listRounds(req.userId, req.params.chapterId, {
        limit: req.query.limit,
        cursor: req.query.cursor,
      }));
    }));

  // 结构化增量写入：题目/答案/轮次的 upsert 与墓碑删除，baseRev 乐观锁。
  app.post('/api/v1/bank/sync', requireAuth,
    validate({ body: bankSyncSchema }),
    asyncHandler(async (req, res) => {
      res.json(await bank.applySync(req.userId, req.body.baseRev, req.body.ops));
    }));
};
