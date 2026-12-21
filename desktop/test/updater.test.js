'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const util = require('../updater-util');

test('buildFeedUrl：apiBase + 渠道拼接；非法/空 → null', () => {
  assert.strictEqual(util.buildFeedUrl('https://qbao.example.com/api/v1', 'stable'), 'https://qbao.example.com/api/v1/desktop/update/stable');
  assert.strictEqual(util.buildFeedUrl('https://qbao.example.com/api/v1/', 'beta'), 'https://qbao.example.com/api/v1/desktop/update/beta');
  assert.strictEqual(util.buildFeedUrl('https://qbao.example.com/api/v1', 'foo'), 'https://qbao.example.com/api/v1/desktop/update/stable');
  assert.strictEqual(util.buildFeedUrl('', 'stable'), null);
  assert.strictEqual(util.buildFeedUrl('not-a-url', 'stable'), null);
  assert.strictEqual(util.buildFeedUrl(null, 'stable'), null);
});

test('shouldForceUpdate：仅当低于 required 时才强制', () => {
  assert.strictEqual(util.shouldForceUpdate('3.34.2', '3.35.0'), true);
  assert.strictEqual(util.shouldForceUpdate('3.35.0', '3.35.0'), false);
  assert.strictEqual(util.shouldForceUpdate('3.36.0', '3.35.0'), false);
  assert.strictEqual(util.shouldForceUpdate('3.35.0', null), false);
  assert.strictEqual(util.shouldForceUpdate('3.35.0', ''), false);
  assert.strictEqual(util.shouldForceUpdate('3.35.0-beta.1', '3.35.0'), true);
});

test('isInstalledVersionRetracted：只有显式 retracted 标记才算被撤回（P0-7）', () => {
  const releases = [
    { version: '3.37.0', retracted: null },
    { version: '3.36.0' },
    { version: '3.35.0', retracted: null },
  ];
  // 在列表内且未标记 → 未撤回
  assert.strictEqual(util.isInstalledVersionRetracted('3.35.0', releases), false);
  assert.strictEqual(util.isInstalledVersionRetracted('3.36.0', releases), false);
  assert.strictEqual(util.isInstalledVersionRetracted('3.37.0', releases), false);
  // 在列表内且显式撤回 → 撤回
  const r2 = [{ version: '3.36.0', retracted: { reason: 'x', at: 'y' } }];
  assert.strictEqual(util.isInstalledVersionRetracted('3.36.0', r2), true);
  // 非 null 的 retracted 一律视为撤回标记（与 desktopManifest.js 的 list.filter 语义一致）
  assert.strictEqual(util.isInstalledVersionRetracted('3.36.0', [{ version: '3.36.0', retracted: {} }]), true);
  assert.strictEqual(util.isInstalledVersionRetracted('3.36.0', [{ version: '3.36.0' }]), false);
  // 不在列表内（被剪枝的老版本 / 私有构建）→ 未撤回，绝不阻断
  // 这是本用例的核心回归：旧实现在此返回 true，导致 ≥3 版之前的老用户一开机被弹「已被撤回」
  assert.strictEqual(util.isInstalledVersionRetracted('3.34.2', releases), false);
  assert.strictEqual(util.isInstalledVersionRetracted('1.0.0', releases), false);
  assert.strictEqual(util.isInstalledVersionRetracted('3.35.0', []), false);
  assert.strictEqual(util.isInstalledVersionRetracted('3.35.0', null), false);
});

test('validateDownloadArgs：白名单 + 版本一致 + sha256 格式', () => {
  const ok = util.validateDownloadArgs({ fileName: 'Qbao-Setup-3.35.0.exe', version: '3.35.0', sha256: 'a'.repeat(64) });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.version, '3.35.0');

  assert.strictEqual(util.validateDownloadArgs({ fileName: '../../evil.exe', version: '3.35.0', sha256: 'a'.repeat(64) }).ok, false);
  assert.strictEqual(util.validateDownloadArgs({ fileName: 'readme.md', version: '3.35.0', sha256: 'a'.repeat(64) }).ok, false);
  assert.strictEqual(util.validateDownloadArgs({ fileName: 'Qbao-Setup-3.35.0.exe', version: '3.35.1', sha256: 'a'.repeat(64) }).ok, false);
  assert.strictEqual(util.validateDownloadArgs({ fileName: 'Qbao-Setup-3.35.0.exe', version: '3.35.0', sha256: 'not-hex' }).ok, false);
  assert.strictEqual(util.validateDownloadArgs(null).ok, false);
  assert.strictEqual(util.validateDownloadArgs({}).ok, false);
  // prerelease 文件名也允许（beta 渠道历史版本）
  const beta = util.validateDownloadArgs({ fileName: 'Qbao-Setup-3.35.0-beta.1.exe', version: '3.35.0-beta.1', sha256: 'b'.repeat(64) });
  assert.strictEqual(beta.ok, true);
  assert.strictEqual(beta.version, '3.35.0-beta.1');
});

test('compareVersions 基础排序（updater 内部使用）', () => {
  assert.ok(util.compareVersions('3.35.0', '3.34.2') > 0);
  assert.ok(util.compareVersions('3.35.0', '3.35.0') === 0);
  assert.ok(util.compareVersions('3.35.0-beta.1', '3.35.0') < 0);
});

// —— friendlyFeedError：把 electron-updater 的原始错误串翻成人话 ——
// 用例 1 是 2026-10-26 生产实录（Caddy 被 OOM killer 杀掉 → Cloudflare 整站 521 → 桌面端更新界面
// 直接把这段带 HTTP 头/响应体的原文抛给用户）。它的存在意义：以后再看到「521」不再是黑话。
const REAL_521 = '521 "method: GET url: https://questionbox.cn/api/v1/desktop/update/stable/latest.yml?noCache=1k5rqgk1p\n\n Data:\n error code: 521\n\n " Headers: { "alt-svc": "h3=\\":443\\"; ma=86400", "server": "cloudflare" }';

test('friendlyFeedError：521 实录 → 保留状态码 + 说明 CDN 回源失败', () => {
  assert.strictEqual(util.httpStatusOf(REAL_521), 521);
  const msg = util.friendlyFeedError(REAL_521);
  assert.match(msg, /HTTP 521/);
  assert.match(msg, /CDN 连不上源站/);
  assert.match(msg, /请稍后重试/);
  // 原始 HTTP 头不该出现在用户可见文案里
  assert.strictEqual(/alt-svc|Headers|method: GET/.test(msg), false);
});

test('friendlyFeedError：各状态码 / 网络错误 / 空值的分流', () => {
  assert.strictEqual(util.httpStatusOf('HttpError: 503'), 503);
  assert.strictEqual(util.httpStatusOf(''), 0);
  assert.match(util.friendlyFeedError('404 Not Found'), /HTTP 404/);
  assert.match(util.friendlyFeedError('HttpError: 503'), /暂时不可用（HTTP 503）/);
  assert.match(util.friendlyFeedError('410 Gone'), /已下架/);
  assert.match(util.friendlyFeedError('429 Too Many Requests'), /请求过于频繁/);
  assert.match(util.friendlyFeedError('getaddrinfo ENOTFOUND update.qbao.example.com'), /无法解析更新服务器地址/);
  assert.match(util.friendlyFeedError('connect ETIMEDOUT update.qbao.example.com:443'), /连接更新服务器超时/);
  assert.match(util.friendlyFeedError('sha512 checksum mismatch'), /校验失败/);
  assert.strictEqual(util.friendlyFeedError(''), '检查更新失败，请稍后重试');
  assert.strictEqual(util.friendlyFeedError(null), '检查更新失败，请稍后重试');
  // 认不出来的错误也不能整段糊在脸上
  const long = 'x'.repeat(400);
  assert.strictEqual(util.friendlyFeedError(long).length, 161);
  assert.ok(util.friendlyFeedError(long).endsWith('…'));
});

test('normalizeServerApiBase：补齐 /api/v1、去尾斜杠、拒绝空值和非法协议', () => {
  assert.deepStrictEqual(util.normalizeServerApiBase('https://qbao.example.com'), { ok: true, apiBase: 'https://qbao.example.com/api/v1' });
  assert.deepStrictEqual(util.normalizeServerApiBase('https://qbao.example.com/'), { ok: true, apiBase: 'https://qbao.example.com/api/v1' });
  assert.deepStrictEqual(util.normalizeServerApiBase('https://qbao.example.com/api/v1/'), { ok: true, apiBase: 'https://qbao.example.com/api/v1' });
  assert.deepStrictEqual(util.normalizeServerApiBase('https://qbao.example.com/qbao'), { ok: true, apiBase: 'https://qbao.example.com/qbao/api/v1' });
  assert.strictEqual(util.normalizeServerApiBase('').ok, false);
  assert.strictEqual(util.normalizeServerApiBase('qbao.example.com').ok, false);
  assert.strictEqual(util.normalizeServerApiBase('ftp://qbao.example.com').ok, false);
});

test('mergeServerSettings：换服务器时保留自动检查、更新渠道与其他设置', () => {
  const existing = { apiBase: 'https://old.example.com/api/v1', serverLabel: '旧服务器', autoCheck: false, updateChannel: 'beta', somePreference: 42 };
  const r = util.mergeServerSettings(existing, 'https://new.example.com/', '新服务器');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.settings.apiBase, 'https://new.example.com/api/v1');
  assert.strictEqual(r.settings.serverLabel, '新服务器');
  assert.strictEqual(r.settings.autoCheck, false);
  assert.strictEqual(r.settings.updateChannel, 'beta');
  assert.strictEqual(r.settings.somePreference, 42);
  assert.strictEqual(existing.apiBase, 'https://old.example.com/api/v1');
  assert.strictEqual(util.mergeServerSettings(existing, '', 'x').ok, false);
  assert.strictEqual(util.mergeServerSettings(null, 'https://new.example.com', '').settings.serverLabel, '服务器');
});
