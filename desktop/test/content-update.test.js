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

function makeFixture({ version = '3.40.0', content = 'v1' } = {}) {
  const index = Buffer.from(HTML, 'utf8');
  const asset = Buffer.from('console.log("qbao content ' + content + '")', 'utf8');
  const files = [
    { path: 'index.html', size: index.length, sha256: cu.sha256(index) },
    { path: 'assets/app.js', size: asset.length, sha256: cu.sha256(asset) },
  ];
  const seed = files.map((f) => f.path + '\0' + f.size + '\0' + f.sha256.toLowerCase()).join('\n');
  const manifest = {
    schemaVersion: 1,
    shellVersion: version,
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

test('validateManifest：壳版本必须一致；缺入口页/重复/越界/坏校验值都拒绝', () => {
  const { manifest } = makeFixture();
  assert.equal(cu.validateManifest(manifest, '3.40.0').ok, true);
  assert.equal(cu.validateManifest(manifest, '3.40.0-beta.1').ok, true);
  assert.equal(cu.validateManifest(manifest, '3.39.0').ok, false);
  assert.equal(cu.validateManifest({ ...manifest, contentVersion: cu.sha256(Buffer.from('wrong')) }, '3.40.0').ok, false);
  assert.equal(cu.validateManifest({ ...manifest, files: manifest.files.filter((f) => f.path !== 'index.html') }, '3.40.0').ok, false);
  const dup = { ...manifest, files: manifest.files.concat([{ ...manifest.files[1] }]) };
  assert.equal(cu.validateManifest(dup, '3.40.0').ok, false);
  const badHash = { ...manifest, files: manifest.files.map((f, i) => i === 0 ? { ...f, sha256: 'not-a-hash' } : f) };
  assert.equal(cu.validateManifest(badHash, '3.40.0').ok, false);
  const traversal = { ...manifest, files: manifest.files.concat([{ path: '../evil.js', size: 1, sha256: cu.sha256(Buffer.from('x')) }]) };
  assert.equal(cu.validateManifest(traversal, '3.40.0').ok, false);
});

test('下载内容更新：校验后写入 userData，解析到新目录且二次检查不再下载', async () => {
  const userData = tempUserData();
  const { fetchImpl, manifest } = makeFixture();
  try {
    const r = await cu.checkContentUpdate({
      userData, apiBase: 'https://qbao.example/api/v1', shellVersion: '3.40.0', fetchImpl,
    });
    assert.equal(r.ok, true);
    assert.equal(r.updated, true);
    const active = cu.readActiveContent({ userData, apiBase: 'https://qbao.example/api/v1', shellVersion: '3.40.0' });
    assert.ok(active);
    assert.equal(active.contentVersion, manifest.contentVersion);
    assert.equal(fs.readFileSync(path.join(active.dir, 'index.html'), 'utf8'), HTML);
    assert.equal(fs.readFileSync(path.join(active.dir, 'assets/app.js'), 'utf8').includes('qbao content v1'), true);
    assert.equal(fs.existsSync(path.join(active.dir, '.complete')), true);

    const again = await cu.checkContentUpdate({
      userData, apiBase: 'https://qbao.example/api/v1', shellVersion: '3.40.0', fetchImpl,
    });
    assert.equal(again.ok, true);
    assert.equal(again.updated, false);
    assert.equal(again.contentVersion, manifest.contentVersion);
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
    const r = await cu.checkContentUpdate({
      userData, apiBase: 'https://qbao.example/api/v1', shellVersion: '3.40.0', fetchImpl,
    });
    assert.equal(r.ok, false);
    assert.match(r.error, /不允许降级/);
    assert.equal(cu.readActiveContent({ userData, apiBase: 'https://qbao.example/api/v1', shellVersion: '3.40.0' }), null);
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
    const r = await cu.checkContentUpdate({
      userData, apiBase: 'https://qbao.example/api/v1', shellVersion: '3.40.0', fetchImpl: badFetch,
    });
    assert.equal(r.ok, false);
    assert.equal(r.updated, false);
    assert.equal(cu.readActiveContent({ userData, apiBase: 'https://qbao.example/api/v1', shellVersion: '3.40.0' }), null);
    const root = path.join(userData, 'content');
    const dirs = fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()) : [];
    assert.equal(dirs.length, 0);
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test('不同桌面壳版本不会加载已下载内容；服务器变更也不复用旧内容', async () => {
  const userData = tempUserData();
  const { fetchImpl } = makeFixture({ version: '3.40.0' });
  try {
    const r = await cu.checkContentUpdate({
      userData, apiBase: 'https://qbao.example/api/v1', shellVersion: '3.40.0', fetchImpl,
    });
    assert.equal(r.ok, true);
    assert.equal(cu.readActiveContent({ userData, apiBase: 'https://qbao.example/api/v1', shellVersion: '3.41.0' }), null);
    assert.equal(cu.readActiveContent({ userData, apiBase: 'https://other.example/api/v1', shellVersion: '3.40.0' }), null);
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
