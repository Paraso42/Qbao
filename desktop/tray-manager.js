'use strict';

// 托盘图标管理：未读数字角标、最小化托盘后的图标闪烁、任务栏叠加角标。
// Electron 依赖由调用方注入，便于在不启动 Electron 的情况下做运行时测试。
const { clampUnreadCount, shouldFlashTray, trayTooltip } = require('./tray-util');

const BADGE_INTERVAL_MS = 500;
const MAX_ICON_DATA_URL = 512 * 1024;

function createTrayManager(options) {
  const {
    Tray,
    Menu,
    nativeImage,
    iconPath,
    getWindow,
    showWindow,
    quitApp,
    log = console,
    timers = { setInterval, clearInterval },
  } = options;

  let tray = null;
  let baseImage = null;
  let badgeImage = null;
  let overlayImage = null;
  let unreadCount = 0;
  let flashTimer = null;
  let flashBadgeVisible = false;

  function window() {
    const win = typeof getWindow === 'function' ? getWindow() : null;
    if (!win) return null;
    if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return null;
    return win;
  }

  function windowHidden() {
    const win = window();
    if (!win) return true;
    return typeof win.isVisible === 'function' ? !win.isVisible() : false;
  }

  function isValidImage(image) {
    return !!(image && typeof image.isEmpty === 'function' && !image.isEmpty());
  }

  function decodeDataUrl(url) {
    if (typeof url !== 'string' || url.length > MAX_ICON_DATA_URL) return null;
    if (!/^data:image\/png;base64,/.test(url)) return null;
    try {
      const image = nativeImage.createFromDataURL(url);
      return isValidImage(image) ? image : null;
    } catch (e) {
      return null;
    }
  }

  function paint(image) {
    if (!tray || !isValidImage(image)) return;
    try { tray.setImage(image); } catch (e) { log.warn('[tray] 设置托盘图标失败:', e.message); }
  }

  function applyOverlay() {
    const win = window();
    if (!win || typeof win.setOverlayIcon !== 'function') return;
    try {
      if (unreadCount > 0 && isValidImage(overlayImage)) {
        win.setOverlayIcon(overlayImage, unreadCount + ' 条未读消息');
      } else {
        // 传 null 清除任务栏叠加角标。
        win.setOverlayIcon(null, '');
      }
    } catch (e) {
      log.warn('[tray] 设置任务栏角标失败:', e.message);
    }
  }

  function stopFlash() {
    if (flashTimer) {
      timers.clearInterval(flashTimer);
      flashTimer = null;
    }
    flashBadgeVisible = false;
  }

  function startFlash() {
    if (flashTimer) return;
    flashBadgeVisible = true;
    paint(badgeImage);
    flashTimer = timers.setInterval(() => {
      flashBadgeVisible = !flashBadgeVisible;
      paint(flashBadgeVisible ? badgeImage : baseImage);
    }, BADGE_INTERVAL_MS);
  }

  function refresh() {
    if (!tray) return;
    const hasBadge = unreadCount > 0 && isValidImage(badgeImage);
    const flash = shouldFlashTray({ unreadCount, windowHidden: windowHidden(), hasTrayBadge: hasBadge });
    if (flash) startFlash();
    else {
      stopFlash();
      paint(hasBadge ? badgeImage : baseImage);
    }
    try { tray.setToolTip(trayTooltip(unreadCount)); } catch (e) { /* 忽略 */ }
    applyOverlay();
  }

  function create() {
    if (tray) return true;
    if (!nativeImage || !Tray || !Menu) return false;
    try {
      baseImage = nativeImage.createFromPath(iconPath);
      if (!isValidImage(baseImage)) {
        log.warn('[tray] 托盘图标文件无效:', iconPath);
        return false;
      }
      tray = new Tray(baseImage);
      tray.setToolTip('Qbao');
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: '显示 Qbao', click: () => { if (typeof showWindow === 'function') showWindow(); } },
        { type: 'separator' },
        { label: '退出 Qbao', click: () => { if (typeof quitApp === 'function') quitApp(); } },
      ]));
      if (typeof tray.on === 'function') {
        tray.on('click', () => { if (typeof showWindow === 'function') showWindow(); });
        tray.on('double-click', () => { if (typeof showWindow === 'function') showWindow(); });
      }
      refresh();
      return true;
    } catch (e) {
      log.warn('[tray] 创建系统托盘失败:', e.message);
      try { if (tray && typeof tray.destroy === 'function') tray.destroy(); } catch (err) { /* 忽略 */ }
      tray = null;
      return false;
    }
  }

  // 渲染进程按未读数量生成图标（PNG data URL），避免主进程依赖 canvas/字体渲染。
  function setUnread(payload) {
    const count = clampUnreadCount(payload && payload.count);
    unreadCount = count;
    badgeImage = count > 0 ? decodeDataUrl(payload && payload.tray) : null;
    overlayImage = count > 0 ? decodeDataUrl(payload && payload.overlay) : null;
    refresh();
    return {
      count,
      trayBadge: count > 0 && !!badgeImage,
      overlay: count > 0 && !!overlayImage,
    };
  }

  function destroy() {
    stopFlash();
    if (tray && typeof tray.destroy === 'function') {
      try { tray.destroy(); } catch (e) { /* 忽略 */ }
    }
    tray = null;
    baseImage = null;
    badgeImage = null;
    overlayImage = null;
  }

  return {
    create,
    setUnread,
    refresh,
    destroy,
    isAvailable: () => !!tray,
    getUnreadCount: () => unreadCount,
    getState: () => ({
      unreadCount,
      trayBadge: unreadCount > 0 && isValidImage(badgeImage),
      trayFlashing: !!flashTimer,
    }),
  };
}

module.exports = { createTrayManager, BADGE_INTERVAL_MS };
