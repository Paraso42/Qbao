'use strict';

// 账户模块的兼容入口：密码算法在 lib/password.js，登录会话在
// services/sessionService.js。这里不再签发或验证 JWT。
const password = require('./lib/password');
const sessionService = require('./services/sessionService');

function getAdminUsernames() {
  return (process.env.ADMIN_USERNAMES || '').split(',').map((s) => s.trim()).filter(Boolean);
}

function isAdminUsername(username) {
  return getAdminUsernames().includes(username);
}

module.exports = {
  ...password,
  sessionService,
  isAdminUsername,
};
