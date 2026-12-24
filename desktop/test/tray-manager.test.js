'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createTrayManager, BADGE_INTERVAL_MS } = require('../tray-manager');

const PNG = 'data:image/png;base64,AAAA';

function makeImage(name) {
  return { name, isEmpty: () => false };
}

function makeHarness(options = {}) {
  const state = {
    trays: [],
    menus: [],
    overlay: [],
    showCalls: 0,
    quitCalls: 0,
    intervals: [],
    visible: options.visible !== false,
    destroyed: false,
    images: {
      base: makeImage('base'),
      tray: makeImage('tray'),
      overlay: makeImage('overlay'),
    },
  };
  class FakeTray extends EventEmitter {
    constructor(image) {
      super();
      this.image = image;
      this.tooltip = '';
      this.menu = null;
      this.destroyed = false;
      state.trays.push(this);
    }
    setImage(image) { this.image = image; }
    setToolTip(text) { this.tooltip = text; }
    setContextMenu(menu) { this.menu = menu; }
    destroy() { this.destroyed = true; }
  }
  const Menu = { buildFromTemplate: (template) => { state.menus.push(template); return { template }; } };
  const nativeImage = {
    createFromPath: () => state.images.base,
    createFromDataURL: (url) => {
      if (url === PNG + 'tray') return state.images.tray;
      if (url === PNG + 'overlay') return state.images.overlay;
      return state.images.base;
    },
  };
  const win = {
    isDestroyed: () => state.destroyed,
    isVisible: () => state.visible,
    setOverlayIcon: (image, description) => { state.overlay.push({ image, description }); },
  };
  const manager = createTrayManager({
    Tray: FakeTray,
    Menu,
    nativeImage,
    iconPath: 'tray.png',
    getWindow: () => win,
    showWindow: () => { state.showCalls += 1; },
    quitApp: () => { state.quitCalls += 1; },
    timers: {
      setInterval: (fn) => { const interval = { fn, cleared: false }; state.intervals.push(interval); return interval; },
      clearInterval: (interval) => { if (interval) interval.cleared = true; },
    },
  });
  return { manager, state, win };
}

function payload(count, prefix) {
  return prefix
    ? { count, tray: PNG + 'tray', overlay: PNG + 'overlay' }
    : { count };
}

test('创建托盘后可显示未读数并在清零时移除任务栏角标', () => {
  const { manager, state } = makeHarness();
  assert.equal(manager.create(), true);
  assert.equal(state.trays.length, 1);
  const tray = state.trays[0];
  assert.equal(tray.image.name, 'base');
  assert.equal(tray.tooltip, 'Qbao');
  assert.deepEqual(tray.menu.template.map((x) => x.label || x.type), ['显示 Qbao', 'separator', '退出 Qbao']);

  const result = manager.setUnread(payload(3, true));
  assert.deepEqual(result, { count: 3, trayBadge: true, overlay: true });
  assert.equal(tray.image.name, 'tray');
  assert.equal(tray.tooltip, 'Qbao - 3 条未读消息');
  assert.equal(state.overlay.at(-1).image.name, 'overlay');
  assert.equal(state.overlay.at(-1).description, '3 条未读消息');
  assert.equal(state.intervals.length, 0);
  assert.deepEqual(manager.getState(), { unreadCount: 3, trayBadge: true, trayFlashing: false });

  manager.setUnread(payload(0));
  assert.equal(tray.image.name, 'base');
  assert.equal(tray.tooltip, 'Qbao');
  assert.equal(state.overlay.at(-1).image, null);
});

test('窗口可见时显示角标但不闪烁；隐藏且未读时才闪烁', () => {
  const { manager, state } = makeHarness();
  manager.create();
  const tray = state.trays[0];
  manager.setUnread(payload(5, true));
  assert.equal(state.intervals.length, 0);
  assert.equal(tray.image.name, 'tray');

  state.visible = false;
  manager.refresh();
  assert.equal(state.intervals.length, 1);
  assert.equal(manager.getState().trayFlashing, true);
  assert.equal(tray.image.name, 'tray');
  state.intervals[0].fn();
  assert.equal(tray.image.name, 'base');
  state.intervals[0].fn();
  assert.equal(tray.image.name, 'tray');

  state.visible = true;
  manager.refresh();
  assert.equal(state.intervals[0].cleared, true);
  assert.equal(manager.getState().trayFlashing, false);
  assert.equal(tray.image.name, 'tray');
});

test('角标图标无效时降级为基础托盘图标且不启动闪烁', () => {
  const { manager, state } = makeHarness();
  manager.create();
  const tray = state.trays[0];
  const result = manager.setUnread({ count: 2, tray: 'not-a-png', overlay: 'also-bad' });
  assert.deepEqual(result, { count: 2, trayBadge: false, overlay: false });
  assert.equal(tray.image.name, 'base');
  assert.equal(state.overlay.at(-1).image, null);
  state.visible = false;
  manager.refresh();
  assert.equal(state.intervals.length, 0);
});

test('托盘点击/菜单可显示窗口和退出，销毁时停止闪烁', () => {
  const { manager, state } = makeHarness();
  manager.create();
  const tray = state.trays[0];
  tray.emit('click');
  tray.menu.template[0].click();
  tray.menu.template[2].click();
  assert.equal(state.showCalls, 2);
  assert.equal(state.quitCalls, 1);

  state.visible = false;
  manager.setUnread(payload(1, true));
  assert.equal(state.intervals.length, 1);
  manager.destroy();
  assert.equal(state.intervals[0].cleared, true);
  assert.equal(tray.destroyed, true);
  assert.equal(manager.isAvailable(), false);
  assert.equal(BADGE_INTERVAL_MS, 500);
});
