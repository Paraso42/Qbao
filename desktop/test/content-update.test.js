'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cu = require('../content-update');

const HTML = '<!doctype html><html><head>' +
  '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\' \'sha256-abc=\'">' +
  '</head><body><script type="module">console.log(1)</script></body></html>';

function bufferResponse(buf) {
  return {
    ok: true,
    status: 200,
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  };
}

function makeFixture({ shellVersion = '3.43.0', appVersion = '3.43.1', content = 'v1' } = {}) {
  const index = Buffer.from(HTML, 'utf8');
  const asset = Buffer.from('console.log("qbao content ' + content + '")', 'utf8');
  const files = [
    { path: 'index.html', size: index.length, sha256: cu.sha256(index) },
    { path: 'assets/app.js', size: asset.length, sha256: cu.sha256(asset) },
  ];
  const seed = files.map((f) => f.path + '\0' + f.size + '\0' + f.sha256.toLowerCase()).join('\n');
  const manifest = {
    schemaVersion: 1,
    shellVersion,
    version: appVersion,
    title: '界面内容更新',
    releasedAt: '2026-12-30',
    changes: ['检查更新时也会检查界面内容', '可手动选择下载并应用或暂不'],
    contentVersion: cu.sha256(Buffer.from(seed, 'utf8')),
    files,
  };
  const byPath = new Map([
    ['index.html', index],
    ['assets/app.js', asset],
  ]);
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    const u = new URL(url);
    if (u.pathname === '/content-manifest.json') return bufferResponse(Buffer.from(JSON.stringify(manifest)));
    const rel = u.pathname.replace(/^\/+/, '');
    if (!byPath.has(rel)) return { ok: false, status: 404 };
    return bufferResponse(byPath.get(rel));
  };
  return { manifest, fetchImpl, calls };
}

function tempUserData() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'qbao-content-test-'));
}

function checkArgs(userData, fetchImpl, extra = {}) {
  return Object.assign({
    userData,
    apiBase: 'https://qbao.example/api/v1',
    shellVersion: '3.43.0',
    fetchImpl,
  }, extra);
}

test('contentBaseFor：由 API 根推导站点内容根，只允许 HTTPS（本机开发除外）', () => {
  assert.equal(cu.contentBaseFor('https://qbao.example/api/v1'), 'https://qbao.example/');
  assert.equal(cu.contentBaseFor('https://qbao.example/qbao/api/v1/'), 'https://qbao.example/qbao/');
  assert.equal(cu.contentBaseFor('http://localhost:3000/api/v1'), 'http://localhost:3000/');
  assert.equal(cu.contentBaseFor('http://qbao.example/api/v1'), '');
  assert.equal(cu.contentBaseFor('not-a-url'), '');
  assert.equal(cu.contentBaseFor(''), '');
});

test('isSafeContentPath：拒绝绝对/反斜杠/点段/清单自身', () => {
  assert.equal(cu.isSafeContentPath('index.html'), true);
  assert.equal(cu.isSafeContentPath('assets/app.js'), true);
  assert.equal(cu.isSafeContentPath('../secret.txt'), false);
  assert.equal(cu.isSafeContentPath('assets/../../secret.txt'), false);
  assert.equal(cu.isSafeContentPath('/etc/passwd'), false);
  assert.equal(cu.isSafeContentPath('assets\\app.js'), false);
  assert.equal(cu.isSafeContentPath('assets//app.js'), false);
  assert.equal(cu.isSafeContentPath('assets/app.js?x=1'), false);
  assert.equal(cu.isSafeContentPath('assets/app.js#frag'), false);
  assert.equal(cu.isSafeContentPath('content-manifest.json'), false);
  assert.equal(cu.isSafeContentPath('C:/secret.txt'), false);
});

test('validateManifest：界面版本独立于桌面壳版本；缺入口页/重复/越界/坏校验值都拒绝', () => {
  const { manifest } = makeFixture();
  assert.equal(cu.validateManifest(manifest, '3.43.0').ok, true);
  assert.equal(cu.validateManifest(manifest, '3.43.0-beta.1').ok, true);
  assert.equal(cu.validateManifest(manifest, '3.42.0').ok, false);
  assert.equal(cu.validateManifest({ ...manifest, contentVersion: cu.sha256(Buffer.from('wrong')) }, '3.43.0').ok, false);
  assert.equal(cu.validateManifest({ ...manifest, files: manifest.files.filter((f) => f.path !== 'index.html') }, '3.43.0').ok, false);
  const dup = { ...manifest, files: manifest.files.concat([{ ...manifest.files[1] }]) };
  assert.equal(cu.validateManifest(dup, '3.43.0').ok, false);
  const badHash = { ...manifest, files: manifest.files.map((f, i) => i === 0 ? { ...f, sha256: 'not-a-hash' } : f) };
  assert.equal(cu.validateManifest(badHash, '3.43.0').ok, false);
  const traversal = { ...manifest, files: manifest.files.concat([{ path: '../evil.js', size: 1, sha256: cu.sha256(Buffer.from('x')) }]) };
  assert.equal(cu.validateManifest(traversal, '3.43.0').ok, false);
  assert.equal(cu.validateManifest({ ...manifest, version: '' }, '3.43.0').ok, false);
  assert.equal(cu.validateManifest({ ...manifest, version: 'v3.43.1' }, '3.43.0').ok, false);
  assert.equal(cu.validateManifest({ ...manifest, changes: 'no' }, '3.43.0').ok, false);
  assert.equal(cu.validateManifest({ ...manifest, changes: [1] }, '3.43.0').ok, false);
});

test('检查只返回可用更新，不下载；下载后才写入 userData 并带界面版本', async () => {
  const userData = tempUserData();
  const { fetchImpl, manifest } = makeFixture();
  try {
    const checked = await cu.checkContentUpdate(checkArgs(userData, fetchImpl));
    assert.equal(checked.ok, true);
    assert.equal(checked.hasUpdate, true);
    assert.equal(checked.version, '3.43.1');
    assert.equal(checked.contentVersion, manifest.contentVersion);
    assert.deepEqual(checked.changes, manifest.changes);
    assert.equal(cu.readActiveContent({ userData, apiBase: 'https://qbao.example/api/v1', shellVersion: '3.43.0' }), null);
    assert.equal(fs.existsSync(path.join(userData, 'content', 'state.json')), false);

    const progress = [];
    const downloaded = await cu.downloadContentUpdate(checkArgs(userData, fetchImpl, { onProgress: (p) => progress.push(p.percent) }));
    assert.equal(downloaded.ok, true);
    assert.equal(downloaded.updated, true);
    assert.equal(downloaded.version, '3.43.1');
    assert.equal(progress[0], 0);
    assert.equal(progress[progress.length - 1], 100);

    const active = cu.readActiveContent({ userData, apiBase: 'https://qbao.example/api/v1', shellVersion: '3.43.0' });
    assert.ok(active);
    assert.equal(active.version, '3.43.1');
    assert.equal(active.contentVersion, manifest.contentVersion);
    assert.equal(fs.readFileSync(path.join(active.dir, 'index.html'), 'utf8'), HTML);
    assert.equal(fs.readFileSync(path.join(active.dir, 'assets/app.js'), 'utf8').includes('qbao content v1'), true);
    assert.equal(fs.existsSync(path.join(active.dir, '.complete')), true);

    const state = cu.readState(userData);
    assert.equal(state.version, '3.43.1');
    assert.equal(state.releaseTitle, '界面内容更新');

    const again = await cu.checkContentUpdate(checkArgs(userData, fetchImpl));
    assert.equal(again.ok, true);
    assert.equal(again.hasUpdate, false);
    assert.equal(again.currentVersion, '3.43.1');
    const noop = await cu.downloadContentUpdate(checkArgs(userData, fetchImpl));
    assert.equal(noop.ok, true);
    assert.equal(noop.updated, false);
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test('HTTPS 清单被重定向到 HTTP 时拒绝（不允许降级传输）', async () => {
  const userData = tempUserData();
  const { manifest } = makeFixture();
  try {
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      url: 'http://qbao.example/content-manifest.json',
      arrayBuffer: async () => Buffer.from(JSON.stringify(manifest)),
    });
    const r = await cu.downloadContentUpdate(checkArgs(userData, fetchImpl));
    assert.equal(r.ok, false);
    assert.match(r.error, /不允许降级/);
    assert.equal(cu.readActiveContent({ userData, apiBase: 'https://qbao.example/api/v1', shellVersion: '3.43.0' }), null);
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test('下载失败不切换：校验值不匹配时清理临时目录且不写状态', async () => {
  const userData = tempUserData();
  const { manifest, fetchImpl } = makeFixture();
  try {
    const badFetch = async (url) => {
      const u = new URL(url);
      if (u.pathname === '/content-manifest.json') return bufferResponse(Buffer.from(JSON.stringify(manifest)));
      if (u.pathname === '/index.html') return bufferResponse(Buffer.from(HTML + 'tampered'));
      return fetchImpl(url);
    };
    const r = await cu.downloadContentUpdate(checkArgs(userData, badFetch));
    assert.equal(r.ok, false);
    assert.equal(r.updated, false);
    assert.equal(cu.readActiveContent({ userData, apiBase: 'https://qbao.example/api/v1', shellVersion: '3.43.0' }), null);
    const root = path.join(userData, 'content');
    const dirs = fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()) : [];
    assert.equal(dirs.length, 0);
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test('不同桌面壳版本不会加载已下载内容；服务器变更也不复用旧内容', async () => {
  const userData = tempUserData();
  const { fetchImpl } = makeFixture({ shellVersion: '3.43.0', appVersion: '3.43.1' });
  try {
    const r = await cu.downloadContentUpdate(checkArgs(userData, fetchImpl));
    assert.equal(r.ok, true);
    assert.equal(cu.readActiveContent({ userData, apiBase: 'https://qbao.example/api/v1', shellVersion: '3.44.0' }), null);
    assert.equal(cu.readActiveContent({ userData, apiBase: 'https://other.example/api/v1', shellVersion: '3.43.0' }), null);
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test('安装包内嵌清单也参与“已是最新”比较', async () => {
  const userData = tempUserData();
  const { manifest, fetchImpl } = makeFixture();
  const dir = path.join(userData, 'embedded');
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'content-manifest.json'), JSON.stringify(manifest));
  try {
    const embedded = cu.readEmbeddedContent({ dir, shellVersion: '3.43.0' });
    assert.ok(embedded);
    assert.equal(embedded.version, '3.43.1');
    const r = await cu.checkContentUpdate(checkArgs(userData, fetchImpl, { current: embedded }));
    assert.equal(r.ok, true);
    assert.equal(r.hasUpdate, false);
    assert.equal(r.currentVersion, '3.43.1');
    assert.equal(fs.existsSync(path.join(userData, 'content')), false);
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test('只向更高的界面版本更新：服务器回滚或同版本换包都不会降级', async () => {
  const userData = tempUserData();
  const newer = makeFixture({ appVersion: '3.43.1', content: 'newer' });
  const older = makeFixture({ appVersion: '3.43.0', content: 'older' });
  const sameVersionNewHash = makeFixture({ appVersion: '3.43.1', content: 'same-version-new-hash' });
  try {
    const downloaded = await cu.downloadContentUpdate(checkArgs(userData, newer.fetchImpl));
    assert.equal(downloaded.ok, true);
    assert.equal(downloaded.updated, true);
    assert.equal(downloaded.version, '3.43.1');

    const rollback = await cu.checkContentUpdate(checkArgs(userData, older.fetchImpl));
    assert.equal(rollback.ok, true);
    assert.equal(rollback.hasUpdate, false);
    assert.equal(rollback.currentVersion, '3.43.1');
    const rollbackDownload = await cu.downloadContentUpdate(checkArgs(userData, older.fetchImpl));
    assert.equal(rollbackDownload.ok, true);
    assert.equal(rollbackDownload.updated, false);
    assert.match(rollbackDownload.message, /版本较旧/);

    const sameVersion = await cu.checkContentUpdate(checkArgs(userData, sameVersionNewHash.fetchImpl));
    assert.equal(sameVersion.ok, true);
    assert.equal(sameVersion.hasUpdate, false, '同版本发布换了内容哈希也不能绕过版本号规则');
    const active = cu.readActiveContent({ userData, apiBase: 'https://qbao.example/api/v1', shellVersion: '3.43.0' });
    assert.equal(active.contentVersion, newer.manifest.contentVersion);
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test('下载固定用户确认的 contentVersion：中途换包必须拒绝并重新确认', async () => {
  const userData = tempUserData();
  const first = makeFixture({ appVersion: '3.43.1', content: 'first' });
  const second = makeFixture({ appVersion: '3.43.2', content: 'second' });
  try {
    const changed = await cu.downloadContentUpdate(checkArgs(userData, second.fetchImpl, {
      expectedContentVersion: first.manifest.contentVersion,
    }));
    assert.equal(changed.ok, false);
    assert.equal(changed.updated, false);
    assert.equal(changed.code, 'CONTENT_CHANGED');
    assert.equal(cu.readActiveContent({ userData, apiBase: 'https://qbao.example/api/v1', shellVersion: '3.43.0' }), null);

    const confirmed = await cu.downloadContentUpdate(checkArgs(userData, first.fetchImpl, {
      expectedContentVersion: first.manifest.contentVersion,
    }));
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.updated, true);
    assert.equal(confirmed.version, '3.43.1');
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test('启动清理只保留当前内容目录', () => {
  const userData = tempUserData();
  try {
    const root = path.join(userData, 'content');
    fs.mkdirSync(path.join(root, 'old-a'), { recursive: true });
    fs.mkdirSync(path.join(root, 'keep-b'), { recursive: true });
    fs.writeFileSync(path.join(root, 'state.json'), '{}');
    cu.pruneContentCache({ userData, keepDir: path.join(root, 'keep-b') });
    assert.deepEqual(fs.readdirSync(root).filter((n) => fs.statSync(path.join(root, n)).isDirectory()).sort(), ['keep-b']);
    assert.equal(fs.existsSync(path.join(root, 'state.json')), true);
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});
