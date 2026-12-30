'use strict';

// Qbao 桌面端“内容更新”（不依赖 Electron，可在 node:test 中单测）
//
// 目标：前端界面类小改动不需要重新安装桌面端。桌面应用从用户配置的服务器获取
// content-manifest.json，校验文件清单与每个文件的 SHA-256 后下载到 userData。
// 是否下载由用户决定；下载校验完成后由主进程立即切换并刷新界面，无需重启客户端。
// 服务器不可达或校验失败时继续使用当前内容。
//
// 安全边界：
//   - 只接受 HTTPS 来源（本机开发地址除外）；清单与文件都来自同一服务器。
//   - 路径白名单校验，禁止绝对路径、反斜杠、`..`、空段与清单文件自身。
//   - 限制文件个数/单文件大小/总大小；每个文件校验大小与 SHA-256 后才落盘。
//   - 整个内容先写入临时目录，全部校验通过、入口 CSP 存在后才原子切换。
//   - 内容版本必须与桌面壳基础版本一致（测试包 X.Y.Z-beta.N 与前端 X.Y.Z 视为同一壳），
//     避免新界面调用旧壳尚未提供的桌面能力。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { extractCsp } = require('./appProtocol');
const { compareVersions } = require('./updater-util');

const MANIFEST_NAME = 'content-manifest.json';
const STATE_NAME = 'state.json';
const COMPLETE_NAME = '.complete';
const MAX_FILES = 400;
const MAX_FILE_BYTES = 12 * 1024 * 1024;
const MAX_TOTAL_BYTES = 48 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 512 * 1024;
const FETCH_TIMEOUT_MS = 15000;
const CONTENT_VERSION_RE = /^[0-9a-f]{16,64}$/;
const RELEASE_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const DIR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_CHANGES = 40;

function normalizeApiBase(apiBase) {
  return String(apiBase || '').trim().replace(/\/+$/, '');
}

// API 根（.../api/v1）→ 前端静态内容根（通常为站点根目录）。
// 例：https://qbao.example/api/v1 → https://qbao.example/
//     https://qbao.example/qbao/api/v1 → https://qbao.example/qbao/
function contentBaseFor(apiBase) {
  const raw = normalizeApiBase(apiBase);
  if (!raw) return '';
  let u;
  try { u = new URL(raw); } catch (_) { return ''; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
  if (u.protocol === 'http:' && !isLocalHost(u.hostname)) return '';
  u.hash = '';
  u.search = '';
  let p = u.pathname.replace(/\/api\/v1\/?$/i, '');
  if (!p.endsWith('/')) p += '/';
  u.pathname = p;
  return u.toString();
}

function isLocalHost(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
}

// 清单内路径必须是相对 POSIX 路径，且不能逃出内容根目录。
function isSafeContentPath(rel) {
  if (typeof rel !== 'string') return false;
  if (!rel || rel.length > 240) return false;
  if (rel.includes('\\') || rel.includes('\0')) return false;
  if (/[?#]/.test(rel)) return false;
  if (rel.startsWith('/') || rel.endsWith('/')) return false;
  if (/^[a-zA-Z]:/.test(rel)) return false;
  const segments = rel.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..')) return false;
  if (rel === MANIFEST_NAME) return false;
  return true;
}

function resolveUnder(root, rel) {
  const base = path.resolve(root);
  const target = path.resolve(base, ...rel.split('/'));
  const relative = path.relative(base, target);
  if (!relative || relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) return null;
  return target;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function baseVersion(v) {
  return String(v || '').split('-')[0];
}

// 界面版本号是内容新旧的权威依据：只接受比当前更高的界面版本，避免服务器或 CDN
// 暂时回滚到旧清单时把用户已经用上的新界面降级。旧状态没有 version 时退回内容哈希比较。
function compareContentVersion(manifest, currentContent) {
  if (!currentContent) return 1;
  if (!currentContent.version) {
    return currentContent.contentVersion === manifest.contentVersion ? 0 : 1;
  }
  try {
    return compareVersions(manifest.version, currentContent.version);
  } catch (_) {
    return currentContent.contentVersion === manifest.contentVersion ? 0 : 1;
  }
}

function validateManifest(manifest, shellVersion) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return { ok: false, error: '清单格式非法' };
  if (manifest.schemaVersion !== 1) return { ok: false, error: '清单版本不受支持' };
  // 测试包版本号是 X.Y.Z-beta.N，前端构建仍是 X.Y.Z；两者桌面能力一致，按基础版本匹配。
  if (typeof manifest.shellVersion !== 'string' || baseVersion(manifest.shellVersion) !== baseVersion(shellVersion)) {
    return { ok: false, error: '内容版本与当前桌面端不匹配' };
  }
  if (typeof manifest.contentVersion !== 'string' || !CONTENT_VERSION_RE.test(manifest.contentVersion)) {
    return { ok: false, error: '内容版本号非法' };
  }
  // 用户可见的界面版本（如 3.43.1）与桌面壳兼容版本（manifest.shellVersion）分开。
  // 纯前端内容更新只递增 version；桌面壳不变，因此不会因前端版本升级而被旧壳拒绝。
  if (typeof manifest.version !== 'string' || !RELEASE_VERSION_RE.test(manifest.version)) {
    return { ok: false, error: '界面版本号非法' };
  }
  if (manifest.title !== undefined && (typeof manifest.title !== 'string' || manifest.title.length > 200)) {
    return { ok: false, error: '更新标题非法' };
  }
  if (manifest.releasedAt !== undefined && (typeof manifest.releasedAt !== 'string' || manifest.releasedAt.length > 40)) {
    return { ok: false, error: '发布日期非法' };
  }
  if (manifest.changes !== undefined) {
    if (!Array.isArray(manifest.changes) || manifest.changes.length > MAX_CHANGES) return { ok: false, error: '更新说明格式非法' };
    for (const line of manifest.changes) {
      if (typeof line !== 'string' || !line.trim() || line.length > 500) return { ok: false, error: '更新说明格式非法' };
    }
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0 || manifest.files.length > MAX_FILES) {
    return { ok: false, error: '文件清单数量非法' };
  }
  const seen = new Set();
  let total = 0;
  for (const file of manifest.files) {
    if (!file || typeof file !== 'object') return { ok: false, error: '文件条目非法' };
    if (!isSafeContentPath(file.path)) return { ok: false, error: '包含非法文件路径' };
    if (seen.has(file.path)) return { ok: false, error: '包含重复文件路径' };
    if (typeof file.sha256 !== 'string' || !SHA256_RE.test(file.sha256)) return { ok: false, error: '文件校验值非法' };
    if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_FILE_BYTES) return { ok: false, error: '文件大小非法' };
    total += file.size;
    if (total > MAX_TOTAL_BYTES) return { ok: false, error: '内容总量超出限制' };
    seen.add(file.path);
  }
  if (!seen.has('index.html')) return { ok: false, error: '清单缺少入口页' };
  const seed = manifest.files.map((file) => file.path + '\0' + file.size + '\0' + file.sha256.toLowerCase()).join('\n');
  if (sha256(Buffer.from(seed, 'utf8')) !== manifest.contentVersion) {
    return { ok: false, error: '内容版本校验值不一致' };
  }
  return { ok: true };
}

function parseJsonFile(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const obj = JSON.parse(text);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch (_) {
    return null;
  }
}

function contentRoot(userData) {
  return path.join(userData, 'content');
}

function stateFile(userData) {
  return path.join(contentRoot(userData), STATE_NAME);
}

function validDirName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 100 && DIR_RE.test(name) && name !== STATE_NAME;
}

function readState(userData) {
  const s = parseJsonFile(stateFile(userData));
  if (!s || s.schemaVersion !== 1) return null;
  if (!validDirName(s.dir)) return null;
  if (typeof s.contentBase !== 'string' || typeof s.shellVersion !== 'string' || !CONTENT_VERSION_RE.test(String(s.contentVersion || ''))) return null;
  return s;
}

function readActiveContent({ userData, apiBase, shellVersion }) {
  const state = readState(userData);
  if (!state) return null;
  if (state.shellVersion !== String(shellVersion || '')) return null;
  if (state.contentBase !== contentBaseFor(apiBase)) return null;
  const dir = path.join(contentRoot(userData), state.dir);
  if (!fs.existsSync(path.join(dir, 'index.html')) || !fs.existsSync(path.join(dir, COMPLETE_NAME))) return null;
  return {
    dir,
    contentVersion: state.contentVersion,
    contentBase: state.contentBase,
    shellVersion: state.shellVersion,
    version: typeof state.version === 'string' ? state.version : '',
  };
}

// 安装包内嵌的前端同样带有自动生成的 content-manifest.json。比对更新时要把内嵌
// 内容也算作当前内容，否则全新安装后会把同一份内容再下载一次。
function readEmbeddedContent({ dir, shellVersion }) {
  const manifest = parseJsonFile(path.join(dir, MANIFEST_NAME));
  if (!manifest || !validateManifest(manifest, shellVersion).ok) return null;
  return {
    dir,
    contentVersion: manifest.contentVersion,
    shellVersion: manifest.shellVersion,
    version: manifest.version,
  };
}

function writeState(userData, state) {
  const root = contentRoot(userData);
  fs.mkdirSync(root, { recursive: true });
  const target = stateFile(userData);
  const tmp = target + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, target);
}

// 启动时清理旧内容目录：只保留本次要加载的目录，避免 userData 无限增长。
function pruneContentCache({ userData, keepDir }) {
  const root = contentRoot(userData);
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { return; }
  const keep = keepDir ? path.resolve(keepDir) : '';
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const full = path.resolve(root, entry.name);
    if (keep && full === keep) continue;
    try { fs.rmSync(full, { recursive: true, force: true }); } catch (_) { /* 忽略占用/权限问题 */ }
  }
}

async function fetchBuffer(url, { fetchImpl, timeoutMs = FETCH_TIMEOUT_MS, maxBytes } = {}) {
  const f = fetchImpl || globalThis.fetch;
  if (typeof f !== 'function') throw new Error('当前运行环境不支持 fetch');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await f(url, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: { Accept: '*/*', 'Cache-Control': 'no-cache' },
    });
    if (!res || !res.ok) {
      const err = new Error('HTTP ' + (res && res.status ? res.status : '?'));
      err.status = res && res.status;
      throw err;
    }
    if (res.url) {
      try {
        const requestedProto = new URL(url).protocol;
        const finalProto = new URL(res.url).protocol;
        if (requestedProto === 'https:' && finalProto !== 'https:') throw new Error('内容更新不允许降级为 HTTP');
      } catch (e) {
        if (e && e.message === '内容更新不允许降级为 HTTP') throw e;
      }
    }
    // 优先流式读取并边读边限制体积，避免超大响应先完整进内存。
    if (maxBytes && res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch (_) { /* 忽略取消异常 */ }
          throw new Error('文件超出大小限制');
        }
        chunks.push(Buffer.from(value));
      }
      return Buffer.concat(chunks, total);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (maxBytes && buf.length > maxBytes) throw new Error('文件超出大小限制');
    return buf;
  } finally {
    clearTimeout(timer);
  }
}

async function mapLimit(items, limit, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const idx = next++;
      if (idx >= items.length) return;
      await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
}

function withVersion(url, version) {
  const u = new URL(url);
  u.searchParams.set('v', version);
  return u.toString();
}

function manifestSummary(manifest) {
  return {
    version: manifest.version,
    contentVersion: manifest.contentVersion,
    title: typeof manifest.title === 'string' ? manifest.title : '',
    releasedAt: typeof manifest.releasedAt === 'string' ? manifest.releasedAt : '',
    changes: Array.isArray(manifest.changes) ? manifest.changes.slice() : [],
    fileCount: manifest.files.length,
    downloadBytes: manifest.files.reduce((sum, file) => sum + file.size, 0),
  };
}

async function fetchValidatedManifest({ apiBase, shellVersion, fetchImpl, timeoutMs }) {
  const base = contentBaseFor(apiBase);
  if (!base) return { ok: false, error: '服务器地址不支持内容更新' };
  const manifestUrl = withVersion(new URL(MANIFEST_NAME, base).toString(), String(Date.now()));
  let manifestBuf;
  try {
    manifestBuf = await fetchBuffer(manifestUrl, { fetchImpl, timeoutMs, maxBytes: MAX_MANIFEST_BYTES });
  } catch (e) {
    return { ok: false, error: '获取内容清单失败：' + (e && e.message ? e.message : '网络错误') };
  }
  let manifest;
  try { manifest = JSON.parse(manifestBuf.toString('utf8')); } catch (_) {
    return { ok: false, error: '内容清单不是有效 JSON' };
  }
  const validated = validateManifest(manifest, shellVersion);
  if (!validated.ok) return { ok: false, error: validated.error };
  return { ok: true, base, manifest };
}

// 只检查，不下载。调用方（主进程）负责让用户选择下载或暂不。
async function checkContentUpdate({
  userData, apiBase, shellVersion, current, fetchImpl, timeoutMs = FETCH_TIMEOUT_MS,
}) {
  const checked = await fetchValidatedManifest({ apiBase, shellVersion, fetchImpl, timeoutMs });
  if (!checked.ok) return { ok: false, hasUpdate: false, error: checked.error };
  const manifest = checked.manifest;
  const currentContent = current === undefined
    ? readActiveContent({ userData: userData || '', apiBase, shellVersion })
    : current;
  const hasUpdate = compareContentVersion(manifest, currentContent) > 0;
  return Object.assign(
    { ok: true, hasUpdate, currentVersion: (currentContent && currentContent.version) || '' },
    manifestSummary(manifest)
  );
}

// 下载、逐文件校验并激活一个内容版本。调用方在收到成功结果后立即把当前窗口刷新到
// activeContentDir，因此不再需要重启客户端。下载失败不会改变正在使用的内容。
async function downloadContentUpdate({
  userData, apiBase, shellVersion, current, fetchImpl, timeoutMs = FETCH_TIMEOUT_MS,
  onProgress, log = () => {}, expectedContentVersion,
}) {
  const checked = await fetchValidatedManifest({ apiBase, shellVersion, fetchImpl, timeoutMs });
  if (!checked.ok) return { ok: false, updated: false, error: checked.error };
  const { base, manifest } = checked;
  // 用户确认的是某一个具体内容清单。检查后服务器若又发布了新版本，不能用用户尚未
  // 看过说明的包偷偷替换，必须重新检查并让用户再次确认。
  if (expectedContentVersion && expectedContentVersion !== manifest.contentVersion) {
    return { ok: false, updated: false, code: 'CONTENT_CHANGED', error: '界面内容更新已变化，请重新检查并确认新的版本' };
  }
  const currentContent = current === undefined
    ? readActiveContent({ userData, apiBase, shellVersion })
    : current;
  const versionOrder = compareContentVersion(manifest, currentContent);
  if (versionOrder <= 0) {
    return Object.assign(
      {
        ok: true,
        updated: false,
        dir: currentContent ? currentContent.dir : '',
        message: versionOrder < 0 ? '服务器上的界面内容版本较旧，已保留当前版本' : '当前已是最新界面内容',
      },
      manifestSummary(manifest)
    );
  }

  const root = contentRoot(userData);
  fs.mkdirSync(root, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(root, '.tmp-'));
  try {
    let doneFiles = 0;
    let doneBytes = 0;
    const totalBytes = manifest.files.reduce((sum, file) => sum + file.size, 0);
    if (typeof onProgress === 'function') onProgress({ percent: 0, doneFiles: 0, totalFiles: manifest.files.length, doneBytes: 0, totalBytes });
    await mapLimit(manifest.files, 4, async (file) => {
      const url = withVersion(new URL(file.path, base).toString(), manifest.contentVersion);
      const buf = await fetchBuffer(url, {
        fetchImpl, timeoutMs, maxBytes: Math.min(MAX_FILE_BYTES, Math.max(0, file.size) + 1),
      });
      if (buf.length !== file.size) throw new Error('文件大小不一致：' + file.path);
      if (sha256(buf) !== file.sha256.toLowerCase()) throw new Error('文件校验失败：' + file.path);
      const target = resolveUnder(tmp, file.path);
      if (!target) throw new Error('文件路径越界：' + file.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, buf);
      doneFiles += 1;
      doneBytes += buf.length;
      if (typeof onProgress === 'function') {
        onProgress({
          percent: totalBytes > 0 ? Math.min(100, Math.round(doneBytes * 100 / totalBytes)) : 0,
          doneFiles,
          totalFiles: manifest.files.length,
          doneBytes,
          totalBytes,
        });
      }
    });
    let entry;
    try { entry = fs.readFileSync(path.join(tmp, 'index.html'), 'utf8'); } catch (_) { entry = ''; }
    if (!extractCsp(entry)) throw new Error('入口页缺少安全策略');
    fs.writeFileSync(path.join(tmp, COMPLETE_NAME), manifest.contentVersion);
    const dirName = manifest.contentVersion.slice(0, 16) + '-' + crypto.randomBytes(4).toString('hex');
    const dir = path.join(root, dirName);
    fs.renameSync(tmp, dir);
    const state = {
      schemaVersion: 1,
      contentBase: base,
      shellVersion: String(shellVersion || ''),
      contentVersion: manifest.contentVersion,
      version: manifest.version,
      releaseTitle: typeof manifest.title === 'string' ? manifest.title : '',
      releasedAt: typeof manifest.releasedAt === 'string' ? manifest.releasedAt : '',
      dir: dirName,
      files: manifest.files.length,
      activatedAt: new Date().toISOString(),
    };
    writeState(userData, state);
    log('内容更新已下载并激活：v' + manifest.version + '（' + manifest.files.length + ' 个文件）');
    return Object.assign({ ok: true, updated: true, dir }, manifestSummary(manifest));
  } catch (e) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* 忽略清理失败 */ }
    return { ok: false, updated: false, error: '下载内容更新失败：' + (e && e.message ? e.message : '未知错误') };
  }
}

module.exports = {
  MANIFEST_NAME,
  STATE_NAME,
  COMPLETE_NAME,
  contentBaseFor,
  normalizeApiBase,
  isSafeContentPath,
  resolveUnder,
  validateManifest,
  readState,
  readActiveContent,
  readEmbeddedContent,
  pruneContentCache,
  checkContentUpdate,
  downloadContentUpdate,
  manifestSummary,
  sha256,
};
