'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  apiOrigin,
  extractCsp,
  transformIndexHtml,
  resolveDistPath,
  serveAppRequest,
} = require('../appProtocol');

const HTML = '<!doctype html><html><head>' +
  '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\' \'sha256-abc=\'; style-src \'self\' \'unsafe-inline\'; connect-src \'self\'; img-src \'self\' data:">' +
  '</head><body><script type="module">console.log(1)</script></body></html>';

test('CSP 提取与桌面端变换：去掉 meta、connect-src 收紧到 API 来源', () => {
  const csp = extractCsp(HTML);
  assert.match(csp, /connect-src 'self'/);
  const out = transformIndexHtml(HTML, 'https://api.example.edu:8443/api/v1');
  assert.ok(!out.html.includes('Content-Security-Policy'));
  assert.match(out.csp, /connect-src 'self' https:\/\/api\.example\.edu:8443/);
  assert.match(out.csp, /script-src 'self' 'sha256-abc='/);
  assert.match(out.csp, /frame-ancestors 'none'/);
  assert.equal(apiOrigin('not a url'), '');
});

test('缺少 CSP 时拒绝加载入口页', () => {
  assert.throws(() => transformIndexHtml('<html></html>', 'https://api.example.edu'), /CSP/);
});

test('qbao-app 协议路径限制在分发目录内', () => {
  const root = path.resolve('dist-fixture');
  assert.equal(resolveDistPath(root, 'qbao-app://app/'), path.join(root, 'index.html'));
  assert.equal(resolveDistPath(root, 'qbao-app://app/assets/a.js'), path.join(root, 'assets', 'a.js'));
  assert.equal(resolveDistPath(root, 'qbao-app://other/index.html'), null);
  assert.equal(resolveDistPath(root, 'qbao-app://app/..%2F..%2Fsecret.txt'), null);
  // URL 解析器会把未编码的点段规整到协议根内，不会逃出分发目录。
  assert.equal(resolveDistPath(root, 'qbao-app://app/%2e%2e/%2e%2e/secret.txt'), path.join(root, 'secret.txt'));
  assert.equal(resolveDistPath(root, 'qbao-app://app/%00index.html'), null);
  assert.equal(resolveDistPath(root, 'https://app/index.html'), null);
});

test('协议响应：入口页带动态 CSP，静态资源有 MIME 与 nosniff，越界 404', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qbao-protocol-'));
  try {
    fs.writeFileSync(path.join(dir, 'index.html'), HTML);
    fs.writeFileSync(path.join(dir, 'a.js'), 'console.log(2)');
    const page = await serveAppRequest('qbao-app://app/index.html', dir, 'https://qbao.example/api/v1');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /connect-src 'self' https:\/\/qbao\.example/);
    const text = await page.text();
    assert.ok(!text.includes('Content-Security-Policy'));
    assert.match(text, /console\.log\(1\)/);

    const js = await serveAppRequest('qbao-app://app/a.js', dir, '');
    assert.equal(js.status, 200);
    assert.equal(js.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(js.headers.get('x-content-type-options'), 'nosniff');

    const missing = await serveAppRequest('qbao-app://app/missing.js', dir, '');
    assert.equal(missing.status, 404);
    const escaped = await serveAppRequest('qbao-app://app/..%2Fsecret.txt', dir, '');
    assert.equal(escaped.status, 404);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
