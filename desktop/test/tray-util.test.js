'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const util = require('../tray-util');

test('关闭行为设置只接受 ask / tray / quit，其余回退 ask', () => {
  assert.equal(util.normalizeCloseAction('tray'), 'tray');
  assert.equal(util.normalizeCloseAction('quit'), 'quit');
  assert.equal(util.normalizeCloseAction('ask'), 'ask');
  assert.equal(util.normalizeCloseAction('invalid'), 'ask');
  assert.equal(util.normalizeCloseAction(undefined), 'ask');
});

test('未读数量夹取与角标文案（超过 99 显示 99+）', () => {
  assert.equal(util.clampUnreadCount(-3), 0);
  assert.equal(util.clampUnreadCount('12'), 12);
  assert.equal(util.clampUnreadCount(99999), util.MAX_UNREAD);
  assert.equal(util.badgeLabel(0), '');
  assert.equal(util.badgeLabel(1), '1');
  assert.equal(util.badgeLabel(99), '99');
  assert.equal(util.badgeLabel(100), '99+');
  assert.equal(util.badgeLabel(100000), '99+');
});

test('只有窗口隐藏、有未读且托盘角标可用时才闪烁', () => {
  assert.equal(util.shouldFlashTray({ unreadCount: 1, windowHidden: true, hasTrayBadge: true }), true);
  assert.equal(util.shouldFlashTray({ unreadCount: 1, windowHidden: false, hasTrayBadge: true }), false);
  assert.equal(util.shouldFlashTray({ unreadCount: 0, windowHidden: true, hasTrayBadge: true }), false);
  assert.equal(util.shouldFlashTray({ unreadCount: 1, windowHidden: true, hasTrayBadge: false }), false);
});

test('托盘提示与首次关闭提示包含两个选择及“记住我的选择”', () => {
  assert.equal(util.trayTooltip(0), 'Qbao');
  assert.equal(util.trayTooltip(7), 'Qbao - 7 条未读消息');
  const opts = util.firstCloseOptions();
  assert.deepEqual(opts.buttons, ['最小化到托盘', '完全退出', '取消关闭']);
  assert.equal(opts.checkboxLabel, '记住我的选择');
  assert.equal(opts.checkboxChecked, false);
  assert.equal(opts.cancelId, 2);
  assert.match(opts.detail, /最小化到托盘/);
});
