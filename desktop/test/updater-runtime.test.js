'use strict';

// updater.js 运行时回归：用假 Electron / electron-updater 验证业务流程，
// 不依赖真实 Electron、网络、签名或安装包。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function createHarness(options = {}) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'qbao-updater-runtime-'));
  const currentVersion = options.version || '1.0.0';
  const state = {
    dialogAnswers: Array.isArray(options.dialogAnswers) ? options.dialogAnswers.slice() : [],
    manifest: options.manifest || { required: null, releases: [] },
    checkResult: options.checkResult || { isUpdateAvailable: false, updateInfo: { version: currentVersion } },
    downloadError: options.downloadError || null,
    downloadCalls: 0,
    checkCalls: 0,
    quitCalls: 0,
    feedUrls: [],
    dialogs: [],
    sent: [],
    openedUrls: [],
  };
  const handlers = new Map();
  const autoUpdater = new EventEmitter();
  autoUpdater.setFeedURL = (options) => { state.feedUrls.push(options); };
  autoUpdater.checkForUpdates = async () => {
    state.checkCalls += 1;
    return state.checkResult;
  };
  autoUpdater.downloadUpdate = async () => {
    state.downloadCalls += 1;
    if (state.downloadError) throw state.downloadError;
    const version = state.checkResult && state.checkResult.updateInfo ? state.checkResult.updateInfo.version : '9.9.9';
    autoUpdater.emit('update-downloaded', { version });
  };
  autoUpdater.quitAndInstall = () => { state.quitCalls += 1; };

  const window = {
    isDestroyed: () => false,
    webContents: { send: (channel, payload) => state.sent.push({ channel, payload }) },
  };
  const fakeElectron = {
    app: {
      isPackaged: true,
      getPath: () => userData,
      getVersion: () => currentVersion,
    },
    dialog: {
      showMessageBox: async (...args) => {
        state.dialogs.push(args.length === 1 ? args[0] : args[1]);
        const response = state.dialogAnswers.length ? state.dialogAnswers.shift() : 1;
        return { response };
      },
    },
    ipcMain: { handle: (channel, handler) => { handlers.set(channel, handler); } },
    Notification: class { static isSupported() { return false; } },
    shell: {
      openExternal: async (url) => { state.openedUrls.push(url); },
      openPath: async () => {},
    },
    net: { request() { throw new Error('net.request should not be called by updater runtime tests'); } },
  };

  const updaterPath = require.resolve('../updater.js');
  const originalLoad = Module._load;
  const realSetTimeout = global.setTimeout;
  const realSetInterval = global.setInterval;
  const realFetch = global.fetch;
  const dummyTimer = () => ({ unref() { return this; } });

  // setupUpdater 会安排 8 秒启动检查和 6 小时定时器；测试不需要这些计时器真正运行。
  global.setTimeout = dummyTimer;
  global.setInterval = dummyTimer;
  global.fetch = async (url) => {
    if (String(url).includes('/desktop/manifest')) {
      return { ok: true, json: async () => state.manifest };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return fakeElectron;
    if (request === 'electron-updater') return { autoUpdater };
    return originalLoad.call(this, request, parent, isMain);
  };

  let updater;
  try {
    delete require.cache[updaterPath];
    updater = require('../updater.js');
    Module._load = originalLoad;
    updater.setupUpdater(() => window, {
      apiBase: options.apiBase !== undefined ? options.apiBase : 'https://qbao.example.com/api/v1',
      updateChannel: options.updateChannel || 'stable',
      serverLabel: '测试服务器',
    }, options.afterCheck ? { afterCheck: options.afterCheck } : undefined);
  } catch (e) {
    Module._load = originalLoad;
    global.setTimeout = realSetTimeout;
    global.setInterval = realSetInterval;
    global.fetch = realFetch;
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch (err) { /* ignore */ }
    throw e;
  } finally {
    Module._load = originalLoad;
    global.setTimeout = realSetTimeout;
    global.setInterval = realSetInterval;
  }

  const checkUpdates = handlers.get('qbao:check-updates');
  return {
    updater,
    state,
    handlers,
    checkUpdates,
    cleanup() {
      global.fetch = realFetch;
      delete require.cache[updaterPath];
      try { fs.rmSync(userData, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    },
  };
}

test('首次未配置服务器也会注册更新处理器，保存服务器后可切换更新源', async () => {
  const h = createHarness({ apiBase: '', updateChannel: 'stable' });
  try {
    assert.equal(h.handlers.has('qbao:check-updates'), true, '未配置服务器时也必须注册更新处理器');
    const before = await h.checkUpdates();
    assert.equal(before.hasUpdate, false);
    assert.match(before.error, /未配置更新源/);
    assert.equal(h.state.checkCalls, 0);

    h.updater.configureUpdaterRuntime({ apiBase: 'https://new.example.com/api/v1', updateChannel: 'beta' });
    const info = await h.handlers.get('qbao:get-update-info')();
    assert.equal(info.channel, 'beta');
    assert.equal(info.feedUrl, 'https://new.example.com/api/v1/desktop/update/beta');
    assert.equal(h.state.feedUrls[h.state.feedUrls.length - 1].url, info.feedUrl);

    const after = await h.checkUpdates();
    assert.equal(after.error, undefined);
    assert.equal(h.state.checkCalls, 1);
  } finally {
    h.cleanup();
  }
});

test('当前版本被撤回但服务器有修复版时，仍会继续提示更新', async () => {
  const h = createHarness({
    version: '1.0.0',
    manifest: {
      required: null,
      releases: [
        { version: '2.0.0', retracted: null },
        { version: '1.0.0', retracted: { reason: '已知问题', at: '2026-12-20T00:00:00Z' } },
      ],
    },
    checkResult: { isUpdateAvailable: true, updateInfo: { version: '2.0.0' } },
  });
  try {
    const r = await h.checkUpdates();
    assert.equal(r.hasUpdate, true);
    assert.equal(r.version, '2.0.0');
    assert.equal(r.retracted, true);
    assert.deepEqual(h.state.dialogs.map((d) => d.title), ['当前版本已被撤回', '发现新版本']);
    const available = h.state.sent.find((x) => x.payload && x.payload.state === 'available');
    assert.ok(available, '用户选择稍后后，设置面板应得到明确的“有新版本”状态');
    assert.equal(available.payload.version, '2.0.0');
    assert.equal(h.state.downloadCalls, 0);
  } finally {
    h.cleanup();
  }
});

test('撤回后回退到旧版源时不会误报降级，并保留“已撤回”状态', async () => {
  const h = createHarness({
    version: '2.0.0',
    manifest: {
      required: null,
      releases: [
        { version: '2.0.0', retracted: { reason: '已知问题', at: '2026-12-20T00:00:00Z' } },
        { version: '1.0.0', retracted: null },
      ],
    },
    checkResult: { isUpdateAvailable: false, updateInfo: { version: '1.0.0' } },
  });
  try {
    const r = await h.checkUpdates();
    assert.equal(r.hasUpdate, false);
    assert.equal(r.retracted, true);
    assert.deepEqual(h.state.dialogs.map((d) => d.title), ['当前版本已被撤回']);
    assert.equal(h.state.sent.some((x) => x.payload && x.payload.state === 'up-to-date'), false);
    assert.equal(h.state.sent.some((x) => x.payload && x.payload.state === 'retracted'), true);
    assert.equal(h.state.downloadCalls, 0);
  } finally {
    h.cleanup();
  }
});

test('触发强制门槛但源上暂时没有可安装更新时，不下载也不挂死', async () => {
  const h = createHarness({
    version: '1.0.0',
    manifest: { required: '2.0.0', releases: [{ version: '2.0.0', retracted: null }] },
    checkResult: { isUpdateAvailable: false, updateInfo: { version: '1.0.0' } },
    dialogAnswers: [0],
  });
  try {
    const r = await h.checkUpdates();
    assert.equal(r.hasUpdate, false);
    assert.equal(r.forced, true);
    assert.match(r.error, /暂未提供可安装的更新/);
    assert.deepEqual(h.state.dialogs.map((d) => d.title), ['需要更新才能继续使用']);
    assert.equal(h.state.downloadCalls, 0);
    assert.equal(h.state.sent.some((x) => x.payload && x.payload.state === 'error'), true);
  } finally {
    h.cleanup();
  }
});

test('强制更新下载完成只弹一次“更新已就绪”，随后调用安装', async () => {
  const h = createHarness({
    version: '1.0.0',
    manifest: { required: '2.0.0', releases: [{ version: '2.0.0', retracted: null }] },
    checkResult: { isUpdateAvailable: true, updateInfo: { version: '2.0.0' } },
    dialogAnswers: [0, 0],
  });
  try {
    const r = await h.checkUpdates();
    assert.equal(r.hasUpdate, true);
    assert.equal(r.forced, true);
    assert.equal(h.state.downloadCalls, 1);
    assert.equal(h.state.quitCalls, 1);
    assert.deepEqual(h.state.dialogs.map((d) => d.title), ['需要更新才能继续使用', '更新已就绪']);
    assert.equal(h.state.sent.filter((x) => x.payload && x.payload.state === 'downloaded').length, 1);
  } finally {
    h.cleanup();
  }
});

test('手动检查更新即使安装包更新源不可用，也继续检查界面内容并返回结果', async () => {
  const calls = [];
  const h = createHarness({
    apiBase: '',
    afterCheck: async (arg) => {
      calls.push(arg);
      return { ok: true, hasUpdate: true, version: '3.43.1' };
    },
  });
  try {
    const r = await h.checkUpdates();
    assert.match(r.error, /未配置更新源/);
    assert.equal(r.hasUpdate, false);
    assert.deepEqual(calls, [{ manual: true }]);
    assert.equal(r.content.version, '3.43.1');
    assert.equal(h.state.downloadCalls, 0, '界面内容只做检查，绝不在这里自动下载');
  } finally {
    h.cleanup();
  }
});
