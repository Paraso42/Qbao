'use strict';

// ============================================================
// runtime.js — 运行环境配置的唯一读取入口
// 业务常量仍在 config/files.js 与 config/points.js；本模块只集中
// 那些来自 process.env 的值。所有 getter 都按调用时读取，保留测试
// 与部署脚本在进程启动后调整环境变量的能力。
// ============================================================

const path = require('path');

function env(name) {
  const value = process.env[name];
  return value === undefined ? '' : String(value);
}

function port() {
  const raw = env('PORT');
  if (!raw) return 3000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 3000;
}

function jwtSecret() {
  return env('JWT_SECRET');
}

// 新代码只使用主密钥派生用途隔离的子密钥。JWT_SECRET 仅作为测试环境
// 和部署回滚窗口的兼容来源；生产启动检查要求显式配置 QBAO_MASTER_KEY。
function masterKey() {
  return env('QBAO_MASTER_KEY') || env('JWT_SECRET');
}

function allowLegacyNullOrigin() {
  return env('QBAO_ALLOW_LEGACY_NULL_ORIGIN') === '1';
}

function corsOrigins() {
  return env('CORS_ORIGIN')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function autoAdminEnabled() {
  return env('AUTO_ADMIN') === '1';
}

function shutdownGraceMs() {
  const n = Number(env('QBAO_SHUTDOWN_GRACE_MS'));
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function desktopDir() {
  return env('QBAO_DESKTOP_DIR') || path.join(__dirname, '..', '..', '..', 'downloads');
}

function desktopStatsEnabled() {
  return env('QBAO_DESKTOP_STATS') !== 'off';
}

function geminiApiKey() {
  return env('GEMINI_API_KEY');
}

module.exports = {
  env,
  port,
  jwtSecret,
  masterKey,
  allowLegacyNullOrigin,
  corsOrigins,
  autoAdminEnabled,
  shutdownGraceMs,
  desktopDir,
  desktopStatsEnabled,
  geminiApiKey,
};
