'use strict';

// 桌面端更新纯函数工具（v3.35 · 不依赖 electron，可 node:test 单测）
// 与服务器 manifest 纪律保持一致：feed URL 拼接、强制门槛判定、撤回判定、下载参数白名单校验。

const FILE_RE = /^Qbao-Setup-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.exe$/i;
const SHA256_RE = /^[0-9a-f]{64}$/i;

// apiBase（含 /api/v1 后缀）→ generic feed 根 URL；非法/为空返回 null
function buildFeedUrl(apiBase, channel) {
  if (!apiBase) return null;
  const base = String(apiBase).trim().replace(/\/+$/, '');
  if (!/^https?:\/\//.test(base)) return null;
  return base + '/desktop/update/' + (channel === 'beta' ? 'beta' : 'stable');
}

function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] - pb.nums[i];
  }
  if (pa.pre === null && pb.pre === null) return 0;
  if (pa.pre === null) return 1;
  if (pb.pre === null) return -1;
  const ta = pa.pre.split('.');
  const tb = pb.pre.split('.');
  for (let i = 0; i < Math.max(ta.length, tb.length); i++) {
    if (i >= ta.length) return -1;
    if (i >= tb.length) return 1;
    const x = ta[i];
    const y = tb[i];
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) {
      if (Number(x) !== Number(y)) return Number(x) - Number(y);
    } else if (xNum !== yNum) {
      return xNum ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

function parseVersion(v) {
  const m = String(v).match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!m) throw new Error('非法版本号: ' + v);
  return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] === undefined ? null : m[4] };
}

// 是否需要强制升级：required 存在且当前版本低于门槛
function shouldForceUpdate(currentVersion, required) {
  if (!required) return false;
  return compareVersions(currentVersion, required) < 0;
}

// 当前已安装版本是否已被撤回。
//
// 本轮复查 P0-7：原实现是「列表非空且不含当前版本 ⇒ 已撤回」，把两件完全不同的事
// 混为一谈 —— 发布工具只保留最近 N 个版本（installer-lib.js 默认 keep=3），因此
// 「老版本被剪枝掉」也被判成「被撤回」，落在 3 个版本之外的用户一开机就被弹
// 「当前版本已被撤回 / 该版本存在已知问题」的阻断式提示（线上 manifest 目前只含
// 3.37.0/3.36.0/3.35.0，且全部 retracted=null）。撤回是维护者的显式动作，
// 唯一权威标记是 release.retracted（由 scripts/publish-installer.js 写入）。
// 不在列表内 = 无法判断（可能是剪枝/私有构建/自编译），按未撤回处理。
function isInstalledVersionRetracted(currentVersion, releases) {
  if (!releases || !Array.isArray(releases) || releases.length === 0) return false;
  const hit = releases.find((r) => r && r.version === currentVersion);
  if (!hit) return false;
  // 清单约定 retracted: null | { reason, at } —— 非 null 即视为已撤回标记。
  return hit.retracted !== null && hit.retracted !== undefined;
}

// 下载指定版本参数校验（renderer 仅能传 manifest 给出的 fileName/version/sha256）
function validateDownloadArgs(args) {
  const a = args || {};
  if (typeof a.fileName !== 'string' || !FILE_RE.test(a.fileName)) return { ok: false, error: '文件名非法' };
  const m = FILE_RE.exec(a.fileName);
  if (!m || !m[1]) return { ok: false, error: '文件名非法' };
  if (typeof a.version !== 'string' || a.version !== m[1]) return { ok: false, error: '文件名与版本不一致' };
  if (typeof a.sha256 !== 'string' || !SHA256_RE.test(a.sha256)) return { ok: false, error: 'sha256 非法' };
  return { ok: true, version: m[1], fileName: a.fileName, sha256: a.sha256 };
}

// electron-updater 的原始错误串长这样（HTTP 层失败时整段 JSON 头和响应体都塞进 message）：
//   521 "method: GET url: https://…/desktop/update/stable/latest.yml?noCache=… Data: error code: 521 Headers: {…}"
// 用户在「设置 → 软件更新」里看到的就是这一坨，既读不懂也判断不出「是我网络的问题还是服务器挂了」。
// 这里把「用户该知道的」与「日志该留的」分开：返回一句人话（保留 HTTP 状态码便于报障），
// 原始错误仍由调用方写 console / 主进程日志。
//   2026-10-26 生产实证：Caddy 被 OOM killer 杀掉后，Cloudflare 对整站回 521，
//   桌面端更新界面就抛了上面那串原文 —— 真正的原因在任何一台上网设备上都能 20 秒内查明。
const CF_ORIGIN_CODES = {
  520: 'CDN 回源失败',
  521: 'CDN 连不上源站',
  522: 'CDN 回源超时',
  523: 'CDN 找不到源站',
  524: 'CDN 回源响应超时',
  525: 'CDN 与源站 TLS 握手失败',
  526: 'CDN 源站证书无效',
};

// 应用内保存的服务器地址规整。为空/协议非法时返回错误，不抛异常；
// 末尾统一去掉斜杠，并保证以 /api/v1 结束（与 main.js 的保存入口共用）。
function normalizeServerApiBase(raw) {
  const input = String(raw || '').trim();
  if (!input) return { ok: false, error: '地址为空' };
  if (!/^https?:\/\//.test(input)) return { ok: false, error: '地址需以 http:// 或 https:// 开头' };
  let base = input.replace(/\/+$/, '');
  if (!/^https?:\/\//.test(base)) return { ok: false, error: '地址需以 http:// 或 https:// 开头' };
  if (!/\/api\/v1$/.test(base)) base += '/api/v1';
  return { ok: true, apiBase: base };
}

// 保存服务器地址时保留 settings.json 里的其他用户设置（autoCheck / updateChannel 等）。
// 旧实现只写 apiBase/serverLabel，会顺手抹掉自动检查开关和 beta 订阅。
function mergeServerSettings(existing, url, label) {
  const normalized = normalizeServerApiBase(url);
  if (!normalized.ok) return normalized;
  const base = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
  return {
    ok: true,
    settings: Object.assign({}, base, {
      apiBase: normalized.apiBase,
      serverLabel: String(label || '服务器'),
    }),
  };
}

function httpStatusOf(message) {
  const s = String(message || '');
  const m = s.match(/error code:\s*(\d{3})/i) || s.match(/status code:?\s*(\d{3})/i) || s.match(/HttpError:\s*(\d{3})/i) || s.match(/^\s*(\d{3})\b/);
  return m ? Number(m[1]) : 0;
}

// 原始错误 → 用户可读的一句话（不抛异常，纯函数）
function friendlyFeedError(message) {
  const raw = String(message || '').trim();
  if (!raw) return '检查更新失败，请稍后重试';
  const code = httpStatusOf(raw);
  if (code && CF_ORIGIN_CODES[code]) {
    return '更新服务器暂时不可达（HTTP ' + code + '，' + CF_ORIGIN_CODES[code] + '），请稍后重试';
  }
  if (code === 502 || code === 503 || code === 504) return '更新服务器暂时不可用（HTTP ' + code + '），请稍后重试';
  if (code === 404) return '更新源没有版本清单（HTTP 404），该渠道可能尚未发布版本';
  if (code === 410) return '该版本已下架（HTTP 410），可到下载页选择其他版本';
  if (code === 429) return '请求过于频繁（HTTP 429），请稍后再试';
  if (code) return '检查更新失败（HTTP ' + code + '），请稍后重试';
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(raw)) return '无法解析更新服务器地址，请检查网络或服务器地址设置';
  if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|timeout|aborted/i.test(raw)) return '连接更新服务器超时，请检查网络后重试';
  if (/sha512|checksum|integrity/i.test(raw)) return '更新包校验失败（下载内容与清单不一致），已放弃本次更新';
  return raw.length > 160 ? raw.slice(0, 160) + '…' : raw;
}

module.exports = {
  FILE_RE,
  buildFeedUrl,
  compareVersions,
  shouldForceUpdate,
  isInstalledVersionRetracted,
  validateDownloadArgs,
  normalizeServerApiBase,
  mergeServerSettings,
  httpStatusOf,
  friendlyFeedError,
};
