// Qbao 桌面端主进程
// 职责：窗口管理、单实例、运行时配置注入、系统级操作（打开外链/更新）、凭据安全存储。
const { app, BrowserWindow, ipcMain, shell, Menu, dialog, Notification, safeStorage, protocol, session, Tray, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const { setupUpdater, configureUpdaterRuntime } = require('./updater');
const updaterUtil = require('./updater-util');
const { serveAppRequest } = require('./appProtocol');
const contentUpdate = require('./content-update');
const { createTrayManager } = require('./tray-manager');
const { CLOSE_ACTIONS, normalizeCloseAction, firstCloseOptions } = require('./tray-util');

// 打包版通过 qbao-app://app 提供受控静态资源；必须在 app ready 之前注册。
protocol.registerSchemesAsPrivileged([{
  scheme: 'qbao-app',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
}]);

let mainWindow = null;
let recreatingWindow = false; // save-server 重建窗口期间阻止 window-all-closed 退出应用
let activeContentDir = ''; // 当前 qbao-app:// 加载的目录：下载的内容更新或安装包内嵌前端
let contentChecking = false;
let contentDownloading = false;
let contentAvailable = null;
let contentLastCheckAt = null;
let contentLastError = '';
let contentProgress = 0;
let contentNotifiedVersion = '';
let contentCheckPromise = null;
let contentCheckContext = '';
let contentDownloadPromise = null;
let contentReloadScheduled = false;
let trayManager = null;
let isQuitting = false;
let closePromptOpen = false;

function loadRuntimeConfig() {
  // 优先级：环境变量 > config.local.json（开发者） > 用户设置（应用内配置） > config.json（仓库默认）
  let cfg = { apiBase: '', serverLabel: '', updateChannel: 'stable' };
  try { cfg = Object.assign(cfg, JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'))); } catch (e) { console.warn('[desktop] config.json 读取失败，使用默认'); }
  try { const us = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'settings.json'), 'utf8')); cfg = Object.assign(cfg, us); } catch (e) { /* 用户尚未配置 */ }
  try { cfg = Object.assign(cfg, JSON.parse(fs.readFileSync(path.join(__dirname, 'config.local.json'), 'utf8'))); } catch (e) { /* 本地覆盖不存在，忽略 */ }
  if (process.env.QBAO_API_BASE) cfg.apiBase = process.env.QBAO_API_BASE;
  if (!cfg.apiBase) console.warn('[desktop] 未配置 apiBase，应用内首次运行可设置服务器地址');
  return cfg;
}

function readUserSettings() {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'settings.json'), 'utf8'));
    return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
  } catch (e) {
    return {};
  }
}

function writeUserSettings(patch) {
  const next = Object.assign({}, readUserSettings(), patch || {});
  fs.writeFileSync(path.join(app.getPath('userData'), 'settings.json'), JSON.stringify(next, null, 2));
  return next;
}

function readCloseAction() {
  return normalizeCloseAction(readUserSettings().closeAction);
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    // 窗口在切换服务器时会被销毁，此时由重建流程负责；普通托盘唤回则按当前内容重建。
    if (!recreatingWindow && BrowserWindow.getAllWindows().length === 0) {
      syncActiveContentDir();
      createWindow();
    }
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (trayManager) trayManager.refresh();
}

function hideMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.hide();
  if (trayManager) trayManager.refresh();
}

// 关闭主窗口：按已记住的偏好执行；未选择过则弹出系统对话框（含“记住我的选择”）。
function onWindowClose(event) {
  if (isQuitting || recreatingWindow) return;
  const action = readCloseAction();
  if (action === 'quit') {
    event.preventDefault();
    isQuitting = true;
    app.quit();
    return;
  }

  if (action === 'tray') {
    event.preventDefault();
    // 托盘创建失败时不能藏起窗口，退回正常退出，避免应用失去入口。
    if (trayManager && trayManager.isAvailable()) hideMainWindow();
    else { isQuitting = true; app.quit(); }
    return;
  }

  event.preventDefault();
  if (closePromptOpen) return;
  closePromptOpen = true;
  dialog.showMessageBox(mainWindow, firstCloseOptions()).then((result) => {
    if (isQuitting) return;
    const choice = result.response === 1 ? 'quit' : result.response === 0 ? 'tray' : 'cancel';
    if (choice === 'cancel') return;
    if (result.checkboxChecked) {
      try { writeUserSettings({ closeAction: choice }); }
      catch (e) { console.warn('[desktop] 保存关闭偏好失败:', e.message); }
    }
    if (choice === 'quit') {
      isQuitting = true;
      app.quit();
      return;
    }
    if (trayManager && trayManager.isAvailable()) {
      hideMainWindow();
    } else {
      isQuitting = true;
      app.quit();
    }
  }).catch((e) => {
    console.warn('[desktop] 关闭选择对话框失败:', e.message);
  }).finally(() => {
    closePromptOpen = false;
  });
}

function setupTray() {
  if (trayManager) return;
  trayManager = createTrayManager({
    Tray,
    Menu,
    nativeImage,
    iconPath: path.join(__dirname, 'assets', 'tray.png'),
    getWindow: () => mainWindow,
    showWindow: showMainWindow,
    quitApp: () => { isQuitting = true; app.quit(); },
  });
  trayManager.create();
  if (mainWindow) trayManager.refresh();
}

function embeddedAppDir() {
  return app.isPackaged ? path.join(__dirname, 'app') : path.join(__dirname, '..', 'app', 'dist');
}

// 选择 qbao-app:// 的内容目录：优先已下载且与当前服务器/桌面壳版本匹配的内容，
// 否则回退到安装包内嵌前端；同时清理过期的内容缓存。
function syncActiveContentDir() {
  // 开发模式始终用 Vite / 本地构建产物，不参与内容更新，避免污染开发环境。
  if (!app.isPackaged) {
    activeContentDir = embeddedAppDir();
    return;
  }
  const runtime = loadRuntimeConfig();
  const userData = app.getPath('userData');
  const active = contentUpdate.readActiveContent({
    userData,
    apiBase: runtime.apiBase,
    shellVersion: app.getVersion(),
  });
  activeContentDir = active ? active.dir : embeddedAppDir();
  contentUpdate.pruneContentCache({ userData, keepDir: active ? active.dir : '' });
}

function getCurrentContent(runtime = loadRuntimeConfig()) {
  const active = contentUpdate.readActiveContent({
    userData: app.getPath('userData'),
    apiBase: runtime.apiBase,
    shellVersion: app.getVersion(),
  });
  return active || contentUpdate.readEmbeddedContent({ dir: embeddedAppDir(), shellVersion: app.getVersion() });
}

function readSkippedContentVersion() {
  const v = readUserSettings().contentSkippedVersion;
  return typeof v === 'string' ? v : '';
}

function contentSnapshot() {
  const current = getCurrentContent();
  return {
    ok: true,
    currentVersion: (current && current.version) || '',
    currentContentVersion: (current && current.contentVersion) || '',
    available: contentAvailable,
    checking: contentChecking,
    downloading: contentDownloading,
    progress: contentProgress,
    error: contentLastError,
    lastCheckAt: contentLastCheckAt,
    skippedVersion: readSkippedContentVersion(),
  };
}

function broadcastContentState(extra) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('qbao:content-status', Object.assign(contentSnapshot(), extra || {}));
}

function notifyContentAvailable(info) {
  if (!info || !info.version) return;
  if (info.version === contentNotifiedVersion || info.version === readSkippedContentVersion()) return;
  contentNotifiedVersion = info.version;
  try {
    if (!Notification.isSupported()) return;
    const notice = new Notification({
      title: 'Qbao 界面内容更新',
      body: 'v' + info.version + ' 可下载。打开「设置 → 桌面端 → 软件更新」选择下载并应用，无需重启客户端。',
      silent: false,
    });
    notice.on('click', () => showMainWindow());
    notice.show();
  } catch (e) {
    console.warn('[content] 更新通知失败:', e.message);
  }
}

// 只检查并把可用的内容更新交给界面。是否下载由用户决定，不自动安装。
async function checkForContentUpdate({ manual = true } = {}) {
  if (!app.isPackaged) return { ok: false, hasUpdate: false, error: '仅安装版支持界面内容更新' };
  if (contentDownloading || contentReloadScheduled) return { ok: false, hasUpdate: false, error: '正在应用界面内容更新，请稍候' };
  const runtime = loadRuntimeConfig();
  if (!runtime.apiBase) {
    contentLastError = '未配置服务器地址，无法检查界面内容更新';
    broadcastContentState();
    return { ok: false, hasUpdate: false, error: contentLastError };
  }
  if (contentCheckPromise && contentCheckContext === runtime.apiBase) return contentCheckPromise;
  contentChecking = true;
  contentLastError = '';
  broadcastContentState();
  let checkPromise = null;
  checkPromise = (async () => {
    try {
      const current = getCurrentContent(runtime);
      const r = await contentUpdate.checkContentUpdate({
        userData: app.getPath('userData'),
        apiBase: runtime.apiBase,
        shellVersion: app.getVersion(),
        current,
      });
      // 检查途中用户换了服务器：旧服务器的结果不能显示到新服务器上。
      if (loadRuntimeConfig().apiBase !== runtime.apiBase) {
        return { ok: false, hasUpdate: false, error: '服务器已切换，请重新检查更新' };
      }
      if (!r.ok) {
        contentLastError = r.error || '检查界面内容更新失败';
        console.warn('[content] ' + contentLastError);
        return { ok: false, hasUpdate: false, error: contentLastError };
      }
      contentLastCheckAt = new Date().toISOString();
      if (r.hasUpdate) {
        contentAvailable = {
          version: r.version,
          contentVersion: r.contentVersion,
          title: r.title || '',
          releasedAt: r.releasedAt || '',
          changes: r.changes || [],
          fileCount: r.fileCount || 0,
          downloadBytes: r.downloadBytes || 0,
        };
        if (!manual) notifyContentAvailable(contentAvailable);
      } else {
        contentAvailable = null;
        contentNotifiedVersion = '';
      }
      return r;
    } catch (e) {
      if (loadRuntimeConfig().apiBase !== runtime.apiBase) {
        return { ok: false, hasUpdate: false, error: '服务器已切换，请重新检查更新' };
      }
      contentLastError = (e && e.message) || '检查界面内容更新失败';
      return { ok: false, hasUpdate: false, error: contentLastError };
    } finally {
      if (contentCheckPromise === checkPromise) {
        contentChecking = false;
        contentCheckPromise = null;
        contentCheckContext = '';
        broadcastContentState();
      }
    }
  })();
  contentCheckPromise = checkPromise;
  contentCheckContext = runtime.apiBase;
  return contentCheckPromise;
}

// 下载 → 逐文件校验 → 原子切换目录 → 刷新当前窗口。主进程不重启。
async function downloadContentUpdate(expectedContentVersion) {
  if (!app.isPackaged) return { ok: false, error: '仅安装版支持界面内容更新' };
  if (contentDownloadPromise) return contentDownloadPromise;
  const runtime = loadRuntimeConfig();
  if (!runtime.apiBase) return { ok: false, error: '未配置服务器地址，无法下载内容更新' };
  if (!contentAvailable) return { ok: false, error: '当前没有已确认的界面内容更新，请先检查更新' };
  // 固定用户刚在设置里看到的那个内容清单；服务器中途换包时要求重新确认。
  const expected = typeof expectedContentVersion === 'string' && expectedContentVersion
    ? expectedContentVersion
    : contentAvailable.contentVersion;
  if (expected !== contentAvailable.contentVersion) {
    return { ok: false, error: '界面内容更新状态已变化，请重新检查更新' };
  }
  contentDownloading = true;
  contentProgress = 0;
  contentLastError = '';
  broadcastContentState({ state: 'downloading' });
  let recheckAfterDownload = false;
  contentDownloadPromise = (async () => {
    try {
      const current = getCurrentContent(runtime);
      const r = await contentUpdate.downloadContentUpdate({
        userData: app.getPath('userData'),
        apiBase: runtime.apiBase,
        shellVersion: app.getVersion(),
        current,
        expectedContentVersion: expected,
        onProgress: (p) => {
          contentProgress = Math.max(0, Math.min(100, Number(p && p.percent) || 0));
          broadcastContentState({ state: 'progress' });
        },
      });
      if (!r.ok) {
        contentLastError = r.error || '下载界面内容更新失败';
        if (r.code === 'CONTENT_CHANGED') {
          // 展示的是旧说明，不能继续拿旧卡片去下载新包；清掉后由下面的自动复查
          // 重新给出新版本与说明，让用户重新选择。
          contentAvailable = null;
          recheckAfterDownload = true;
        }
        return r;
      }
      if (loadRuntimeConfig().apiBase !== runtime.apiBase) {
        return { ok: false, updated: false, error: '服务器已切换，内容更新未应用' };
      }
      contentLastCheckAt = new Date().toISOString();
      if (!r.updated) {
        contentAvailable = null;
        contentProgress = 0;
        return Object.assign({}, r, { message: r.message || '当前已是最新界面内容' });
      }
      contentAvailable = null;
      contentProgress = 100;
      contentLastError = '';
      activeContentDir = r.dir;
      contentReloadScheduled = true;
      broadcastContentState({ state: 'applied', appliedVersion: r.version });
      // 先让 IPC 回包交给渲染进程展示完成状态，再刷新当前窗口；新界面来自新目录，
      // Electron 主进程和窗口都不会重启。
      setTimeout(() => {
        contentReloadScheduled = false;
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.reloadIgnoringCache();
      }, 600);
      console.log('[content] 界面内容已激活 v' + r.version + '（' + r.fileCount + ' 个文件）');
      return r;
    } catch (e) {
      contentLastError = (e && e.message) || '下载界面内容更新失败';
      return { ok: false, error: contentLastError };
    } finally {
      contentDownloading = false;
      contentDownloadPromise = null;
      broadcastContentState();
      if (recheckAfterDownload) {
        checkForContentUpdate({ manual: true }).catch((e) => {
          console.warn('[content] 重新检查失败:', e && e.message);
        });
      }
    }
  })();
  return contentDownloadPromise;
}

function createWindow() {
  const runtime = loadRuntimeConfig();
  const runtimeArg = '--qbao-runtime=' + encodeURIComponent(JSON.stringify({ apiBase: runtime.apiBase, serverLabel: runtime.serverLabel, updateChannel: runtime.updateChannel, isDesktop: true }));
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 620,
    title: 'Qbao',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      additionalArguments: [runtimeArg],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // 最小化到托盘后仍需持续轮询聊天未读（否则隐藏窗口的定时器会被节流）。
      backgroundThrottling: false
    }
  });
  // 开发模式: 加载 Vite dev server（app/ 为 Vue+Vite 工程，ES modules 需要 HTTP 服务）；
  // 打包后: __dirname=resources/app.asar → asar 内 app/（builder 将 ../app/dist 映射为 app/）。
  const indexHtml = path.join(__dirname, 'app', 'index.html');
  let devFallbackTried = false;
  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url) => {
    // 开发模式：vite dev server 未启动时回退到本地构建产物（app/dist/index.html）
    if (!app.isPackaged && !devFallbackTried && typeof url === 'string' && url.startsWith('http')) {
      devFallbackTried = true;
      mainWindow.loadURL('qbao-app://app/index.html').catch(() => {});
      return;
    }
    console.error('[desktop] 页面加载失败:', code, desc, url || indexHtml);
    if (process.env.QBAO_SMOKE) { app.exit(1); return; }
    dialog.showErrorBox('Qbao 加载失败', '页面加载失败 (' + code + '): ' + desc);
  });
  if (app.isPackaged) {
    mainWindow.loadURL('qbao-app://app/index.html').catch(() => { /* did-fail-load 统一处理 */ });
  } else {
    const devUrl = process.env.QBAO_DEV_URL || 'http://localhost:5173';
    mainWindow.loadURL(devUrl).catch(() => { /* did-fail-load 统一处理回退 */ });
  }
  if (process.env.QBAO_SMOKE) {
    mainWindow.webContents.on('did-finish-load', () => { console.log('[desktop] SMOKE_OK'); setTimeout(() => app.exit(0), 1500); });
  }
  // T21: 窗口安全 — 外部链接一律交系统浏览器（校验协议），禁止应用内新开窗口
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // T21: 导航防护 — 打包版只允许 qbao-app://app 的受控资源，开发模式只允许 dev URL
  const guardNavigation = (event, url) => {
    const allowed = /^qbao-app:\/\/app\//.test(url)
      || (!app.isPackaged && /^http:\/\/(localhost|127\.0\.0\.1):5173/.test(url));
    if (!allowed) event.preventDefault();
  };
  mainWindow.webContents.on('will-navigate', guardNavigation);
  mainWindow.webContents.on('will-redirect', guardNavigation);
  mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());
  recreatingWindow = false;
  mainWindow.on('close', onWindowClose);
  mainWindow.on('closed', () => {
    mainWindow = null;
    if (trayManager) trayManager.refresh();
  });
  for (const evt of ['show', 'hide', 'minimize', 'restore']) {
    mainWindow.on(evt, () => { if (trayManager) trayManager.refresh(); });
  }
  // Windows 关机/注销时不能因为“关闭到托盘”拦住会话结束。
  for (const evt of ['query-session-end', 'session-end']) {
    mainWindow.on(evt, () => { isQuitting = true; });
  }
  if (trayManager) trayManager.refresh();
}

// 单实例锁
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });
  app.whenReady().then(() => {
    Menu.setApplicationMenu(null); // 隐藏默认 File/Edit 菜单（应用内自带导航）
    app.setAppUserModelId('com.paraso42.qbao'); // Windows 通知/任务栏分组所需的 AppUserModelID
    const runtime = loadRuntimeConfig();
    // 内容更新：先用已下载且校验通过的界面内容（若有），否则用安装包内嵌前端。
    syncActiveContentDir();
    protocol.handle('qbao-app', (req) => serveAppRequest(req.url, activeContentDir, loadRuntimeConfig().apiBase));
    // 页面只需要写剪贴板；其余摄像头、麦克风、定位、通知权限一律拒绝。
    const allowedPermissions = new Set(['clipboard-write', 'clipboard-sanitized-write']);
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => callback(allowedPermissions.has(permission)));
    session.defaultSession.setPermissionCheckHandler((_wc, permission) => allowedPermissions.has(permission));
    createWindow();
    setupTray();
    // v3.35：更新源跟随用户配置的服务器（generic feed），运行时注入 runtime 供 updater 使用。
    // v3.43：安装包更新检查结束后接着检查界面内容更新；是否下载由用户在设置中选择。
    setupUpdater(() => mainWindow, runtime, {
      afterCheck: ({ manual }) => checkForContentUpdate({ manual }),
    });
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) { syncActiveContentDir(); createWindow(); }
      showMainWindow();
    });
  });
  app.on('before-quit', () => { isQuitting = true; });
  app.on('will-quit', () => {
    if (trayManager) { trayManager.destroy(); trayManager = null; }
  });
  app.on('window-all-closed', () => { if (recreatingWindow) return; if (process.platform !== 'darwin') app.quit(); });
}

// 系统级 IPC
ipcMain.handle('qbao:get-version', () => app.getVersion());
// v3.43：界面内容更新的检查 / 下载应用 / 暂不；与安装包更新分开，下载后刷新窗口即可生效。
ipcMain.handle('qbao:get-content-info', () => contentSnapshot());
ipcMain.handle('qbao:check-content-update', () => checkForContentUpdate({ manual: true }));
ipcMain.handle('qbao:download-content-update', async (_e, expectedContentVersion) => downloadContentUpdate(expectedContentVersion));
ipcMain.handle('qbao:skip-content-update', (_e, version) => {
  if (typeof version !== 'string' || !version || version.length > 80) return { ok: false, error: '版本号无效' };
  try {
    writeUserSettings({ contentSkippedVersion: version });
    broadcastContentState();
    return { ok: true, skippedVersion: version };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});
ipcMain.handle('qbao:save-server', async (_e, url, label) => {
  if (contentDownloading || contentReloadScheduled) {
    return { ok: false, error: '正在下载或应用界面内容更新，请稍候再切换服务器' };
  }
  // 只替换服务器字段，保留同一 settings.json 里的 autoCheck / updateChannel 等设置
  const merged = updaterUtil.mergeServerSettings(readUserSettings(), url, label);
  if (!merged.ok) return { ok: false, error: merged.error };
  try {
    fs.writeFileSync(path.join(app.getPath('userData'), 'settings.json'), JSON.stringify(merged.settings, null, 2));
  } catch (e) { return { ok: false, error: e.message }; }
  // 更新器只在启动时初始化一次；本会话内切换服务器后必须立即重绑更新源与渠道
  configureUpdaterRuntime(loadRuntimeConfig());
  // 服务器换了，上一个服务器发现的内容更新不再适用。
  contentAvailable = null;
  contentLastError = '';
  contentLastCheckAt = null;
  contentNotifiedVersion = '';
  recreatingWindow = true;
  const win = BrowserWindow.getAllWindows()[0];
  if (win) win.destroy();
  setTimeout(() => {
    if (!BrowserWindow.getAllWindows().length) {
      // 切服务器后重新解析该服务器对应的内容缓存，不能用旧服务器的界面内容。
      syncActiveContentDir();
      createWindow();
      checkForContentUpdate({ manual: false });
    }
  }, 300);
  return { ok: true };
});
ipcMain.handle('qbao:open-external', (_e, url) => {
  if (typeof url === 'string' && /^https?:\/\//.test(url)) shell.openExternal(url);
  return true;
});

// 应用信息（版本/服务器/自启状态），供「设置 → 桌面端」页展示
ipcMain.handle('qbao:get-app-info', () => {
  const runtime = loadRuntimeConfig();
  let autoStart = false;
  try { autoStart = app.getLoginItemSettings().openAtLogin; } catch (e) { /* 忽略 */ }
  const trayState = trayManager ? trayManager.getState() : { unreadCount: 0, trayBadge: false, trayFlashing: false };
  return {
    version: app.getVersion(),
    apiBase: runtime.apiBase,
    serverLabel: runtime.serverLabel,
    autoStart,
    updateChannel: runtime.updateChannel,
    closeAction: readCloseAction(),
    trayAvailable: !!(trayManager && trayManager.isAvailable()),
    unreadCount: trayState.unreadCount,
    trayBadge: trayState.trayBadge,
    trayFlashing: trayState.trayFlashing,
  };
});

// 关闭行为（后续可在设置中更改）：ask=每次询问 / tray=最小化到托盘 / quit=完全退出。
ipcMain.handle('qbao:set-close-action', (_e, action) => {
  if (!CLOSE_ACTIONS.includes(action)) return { ok: false, error: '无效的关闭行为' };
  try {
    writeUserSettings({ closeAction: action });
    return { ok: true, closeAction: action };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// 渲染进程推送未读数量与角标图标（PNG data URL）。
ipcMain.handle('qbao:set-unread-count', (_e, payload) => {
  if (!payload || typeof payload !== 'object') return { ok: false, error: '参数错误' };
  if (!trayManager) return { ok: false, error: '系统托盘未初始化' };
  return Object.assign({ ok: true }, trayManager.setUnread(payload));
});
// 开机自启开关（Windows 写入注册表 Run 键；仅打包版有意义，开发模式同样可切换）
ipcMain.handle('qbao:set-auto-start', (_e, enabled) => {
  try {
    app.setLoginItemSettings({ openAtLogin: !!enabled, path: process.execPath });
    return { ok: true, autoStart: app.getLoginItemSettings().openAtLogin };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// —— P1.3 凭据安全存储（safeStorage / Windows DPAPI）——
// renderer 不落明文：token / AI Key 经此通道加密后写 userData/secrets.json。
function secretsFilePath() {
  return path.join(app.getPath('userData'), 'secrets.json');
}
function readSecretsFile() {
  try { return JSON.parse(fs.readFileSync(secretsFilePath(), 'utf8')) || {} } catch (e) { return {} }
}
function writeSecretsFile(map) {
  try { fs.writeFileSync(secretsFilePath(), JSON.stringify(map)); return true } catch (e) { return false }
}
function secretName(name) {
  return 'qbao_secret_' + String(name || '').replace(/[^a-zA-Z0-9_:.-]/g, '_');
}
ipcMain.handle('qbao:secret-available', () => {
  try { return safeStorage.isEncryptionAvailable(); } catch (e) { return false; }
});
ipcMain.handle('qbao:secret-save', (_e, name, value) => {
  try {
    if (typeof name !== 'string' || typeof value !== 'string') return { ok: false, error: '参数错误' };
    if (!safeStorage.isEncryptionAvailable()) return { ok: false, error: 'safeStorage 不可用' };
    const map = readSecretsFile();
    map[secretName(name)] = safeStorage.encryptString(value).toString('base64');
    if (!writeSecretsFile(map)) return { ok: false, error: '写入 secrets.json 失败' };
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('qbao:secret-load', (_e, name) => {
  try {
    if (!safeStorage.isEncryptionAvailable()) return { ok: false, error: 'safeStorage 不可用' };
    const map = readSecretsFile();
    const b64 = map[secretName(name)];
    if (!b64) return { ok: false, code: 'not_found' };
    return { ok: true, value: safeStorage.decryptString(Buffer.from(b64, 'base64')) };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('qbao:secret-remove', (_e, name) => {
  try {
    const map = readSecretsFile();
    if (map[secretName(name)]) {
      delete map[secretName(name)];
      writeSecretsFile(map);
    }
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});
