'use strict';

// 进程入口：加载环境变量、组装应用、监听端口。
// 服务器无 IPv6 出网时，Node fetch（AI Provider 请求）默认 IPv6 优先会黑洞超时 → 强制 IPv4 优先。
require('dns').setDefaultResultOrder('ipv4first');
require('dotenv').config({ path: __dirname + '/.env' });
const runtime = require('./src/config/runtime');

// 启动即校验主密钥。旧 JWT_SECRET 只在回滚窗口保留，不能代替这个新密钥。
const masterKey = String(process.env.QBAO_MASTER_KEY || '').trim();
if (masterKey.length < 32 || masterKey === 'change_me_to_a_long_random_string') {
  console.error('[startup] QBAO_MASTER_KEY 未配置、过短或仍为示例值，请运行: openssl rand -hex 32 并写入 server/.env');
  process.exit(1);
}
const { startAiTaskWorker, stopAiTaskWorker, drainAiTaskWorker, markStaleTasksFailed } = require('./src/services/aiTaskService');
const { startExpiryJob, stopExpiryJob } = require('./src/services/pointsService');
const { startChatMediaJob, stopChatMediaJob } = require('./src/services/chatMediaService');
const { startFilePoolJob, stopFilePoolJob } = require('./src/services/filePoolService');
const { cleanupExpiredSessions } = require('./src/services/sessionService');
const { cleanupLoginAttempts } = require('./src/services/loginGuard');
const { createApp } = require('./app');
const { pool } = require('./src/db');
const { createShutdownHandler, registerShutdownHandlers } = require('./src/lib/gracefulShutdown');

const PORT = runtime.port();
const server = createApp().listen(PORT, () => {
  console.log('Qbao API running on port ' + PORT);
  // 清理上次进程遗留的 queued/running 任务（API Key 在内存中已丢失）
  markStaleTasksFailed().finally(() => {
    startAiTaskWorker();
    console.log('AI task worker started');
  });
  // 积分：学期清零（每年 2/1、8/1）× 每日低峰对账定时任务
  startExpiryJob();
  // v3.37.7 聊天媒体治理：启动时回填历史文件台账，之后每小时回收
  // 孤儿（24h）/ 过期（180d）/ 无台账残留。
  startChatMediaJob();
  // 文件池到期回收：用户访问时仍会顺手清理，这里保证长期无人访问也能释放磁盘。
  startFilePoolJob();
  // 登录会话与失败计数的过期清理：不影响鉴权事实源，失败只记日志。
  const securityCleanupTimer = setInterval(() => {
    cleanupExpiredSessions().catch((e) => console.warn('[security] session cleanup failed:', e.message));
    cleanupLoginAttempts().catch((e) => console.warn('[security] login counter cleanup failed:', e.message));
  }, 60 * 60 * 1000);
  if (typeof securityCleanupTimer.unref === 'function') securityCleanupTimer.unref();
});

// P1-7：优雅停机。此前进程被 SIGTERM 直接杀掉 —— 在途 AI 任务/同步被硬切断，
// ai_tasks 留在 running 态，直到下次启动才被判失败。宽限期可用
// QBAO_SHUTDOWN_GRACE_MS 覆盖（默认 15s）。
const graceMs = runtime.shutdownGraceMs();
const shutdown = createShutdownHandler({
  server,
  pool,
  stopAiTaskWorker,
  stopExpiryJob,
  stopChatMediaJob,
  stopFilePoolJob,
  drainAiTaskWorker,
  logger: console,
  graceMs,
  exit: (code) => process.exit(code),
});
registerShutdownHandlers(shutdown);