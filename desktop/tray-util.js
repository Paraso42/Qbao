'use strict';

// 桌面端托盘/关闭偏好纯函数（不依赖 Electron，便于 node:test 覆盖）。
const CLOSE_ACTIONS = Object.freeze(['ask', 'tray', 'quit']);
const BADGE_LIMIT = 99;
const MAX_UNREAD = 9999;

function normalizeCloseAction(value) {
  return CLOSE_ACTIONS.includes(value) ? value : 'ask';
}

function clampUnreadCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), MAX_UNREAD);
}

function badgeLabel(value) {
  const n = clampUnreadCount(value);
  if (n === 0) return '';
  return n > BADGE_LIMIT ? '99+' : String(n);
}

// 托盘图标只在“窗口已隐藏到后台且确实有未读”时闪烁；窗口可见时只保留静默角标。
function shouldFlashTray({ unreadCount, windowHidden, hasTrayBadge }) {
  return clampUnreadCount(unreadCount) > 0 && !!windowHidden && !!hasTrayBadge;
}

function trayTooltip(value) {
  const n = clampUnreadCount(value);
  return n > 0 ? 'Qbao - ' + n + ' 条未读消息' : 'Qbao';
}

function firstCloseOptions() {
  return {
    type: 'question',
    title: '关闭 Qbao',
    message: '关闭 Qbao 时，希望如何操作？',
    detail: '最小化到托盘后，Qbao 会继续在后台运行，并在收到好友消息时提醒你。\n可在「设置 → 桌面端」中随时更改。',
    buttons: ['最小化到托盘', '完全退出', '取消关闭'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
    checkboxLabel: '记住我的选择',
    checkboxChecked: false,
  };
}

module.exports = {
  CLOSE_ACTIONS,
  MAX_UNREAD,
  normalizeCloseAction,
  clampUnreadCount,
  badgeLabel,
  shouldFlashTray,
  trayTooltip,
  firstCloseOptions,
};
