'use strict';

const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const path = require('path');
const { pool } = require('./src/db');
const { notFoundHandler, errorHandler } = require('./src/lib/errorHandler');
const { isMediaRequest } = require('./src/lib/mediaLimits');
const { MEDIA_DOWNLOAD_MAX_PER_MIN } = require('./src/config/files');
const { requireApiSession } = require('./src/middleware');
const { enforceJsonArrayLimit } = require('./src/lib/bodyLimits');
const runtime = require('./src/config/runtime');

// 组装 Express 应用（不监听端口）：server.js 启动进程与 supertest 测试共用。
function createApp() {
  const app = express();

  app.set('trust proxy', 1);
  // CORS 白名单：同源请求与已发布桌面端的新协议来源放行。旧桌面端以
  // file:// 加载，浏览器会发送 Origin: null；它只由部署方在过渡窗口显式
  // 开启，完成强制更新后必须关闭。
  const corsWhitelist = runtime.corsOrigins();
  const firstPartyOrigins = ['qbao-app://app'];
  app.use(cors({
    origin: function (origin, cb) {
      if (!origin) return cb(null, true);
      if (origin === 'null') return cb(null, runtime.allowLegacyNullOrigin());
      if (firstPartyOrigins.includes(origin) || corsWhitelist.includes(origin)) return cb(null, true);
      cb(null, false);
    }
  }));
  // AI 出题请求可携带压缩后的图片 data URL（单次合计上限见 lib/aiImages.js）。
  // 16mb 覆盖「2M 字符资料 + 图片」的 JSON 体积；具体图片规则在 zod 中严格限制。
  app.use(express.json({ limit: '16mb' }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));

  // 头像静态服务（公开访问，加 nosniff）。
  // T2 整改：不再静态暴露整个 ../uploads（聊天文件/文件池/工单图片均走
  // 各自业务端点：/api/v1/chat/files、/api/v1/issues/images，避免绕过鉴权与类型校验）。
  app.use('/avatars', express.static(path.join(__dirname, '../uploads/avatars'), {
    setHeaders: (res) => { res.setHeader('X-Content-Type-Options', 'nosniff'); },
  }));

  const authLimiter = rateLimit({ windowMs: 60000, max: 20, message: { error: '请求过于频繁' }, keyGenerator: (req) => req.ip });
  // v3.37.7：媒体路径（聊天附件 / 工单图片）从通用限流里豁免，改由 mediaLimiter 单独计数。
  // 原因：① 加载一屏聊天图片会瞬间打出几十个并发请求；② 校园网 NAT 出口可能几百人
  // 共享同一个公网 IP —— 沿用 120/min 会把正常浏览一起拦掉。
  // 真正的兜底不是次数而是「字节预算」：见 lib/mediaLimits.js。
  const generalLimiter = rateLimit({ windowMs: 60000, max: 120, keyGenerator: (req) => req.ip, skip: isMediaRequest });
  const mediaLimiter = rateLimit({
    windowMs: 60000,
    max: MEDIA_DOWNLOAD_MAX_PER_MIN,
    keyGenerator: (req) => req.ip,
    message: { error: '下载过于频繁，请稍后再试' },
  });
  app.use('/api/v1/auth/', authLimiter);
  app.use('/api/v1/', generalLimiter);
  app.use('/api/v1/chat/files', mediaLimiter);
  app.use('/api/v1/issues/images', mediaLimiter);

  app.use('/api/v1', (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    // 认证、用户资料、管理员数据不进入浏览器或中间代理缓存；媒体与下载有
    // 各自的缓存策略，不在这里覆盖。
    if (!/^\/api\/v1\/(chat\/files|issues\/images|desktop|apps)\//.test(req.originalUrl || req.url)) {
      res.setHeader('Cache-Control', 'no-store');
    }
    next();
  });
  app.use(requireApiSession);
  app.use(enforceJsonArrayLimit);

  // 两个健康检查入口共用同一实现：Caddy 反代（/api → :3000）与直连探活
  // 的返回契约必须一致，避免以后只改一处造成巡检结果漂移。
  async function healthHandler(req, res) {
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'ok', version: '2.0', db: 'connected' });
    } catch (e) {
      res.status(503).json({ status: 'error', db: 'disconnected' });
    }
  }
  app.get('/health', healthHandler);
  app.get('/api/v1/health', healthHandler);

  require('./src/routes/auth.routes')(app);
  require('./src/routes/data.routes')(app);
  require('./src/routes/account.routes')(app);
  require('./src/routes/bank.routes')(app);
  require('./src/routes/backup.routes.v2')(app);
  require('./src/routes/ai.routes')(app);
  require('./src/routes/aiTasks.routes')(app);
  require('./src/routes/share.routes.v2')(app);
  require('./src/routes/notices.routes.v2')(app);
  require('./src/routes/users.routes.v2')(app);
  require('./src/routes/points.routes')(app);
  require('./src/routes/quiz.routes')(app);
  require('./src/routes/files.routes.v2')(app);
  require('./src/routes/issues.routes.v2')(app);
  require('./src/routes/chat.routes.v2')(app);
  require('./src/routes/desktop.routes')(app);
  require('./src/routes/apps.routes')(app);
  // P1-3：客户端错误上报（Vue 渲染错误 / 未捕获 Promise 拒绝）落服务端日志
  require('./src/routes/clientErrors.routes.v2')(app);
  require('./src/routes/adminAudit.routes')(app);

  // 统一兜底：404 + 全局错误处理（必须最后注册）
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

module.exports = { createApp };