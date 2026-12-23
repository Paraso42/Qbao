'use strict';

// 桌面端静态资源只通过受控的 qbao-app://app 标准协议提供，不再使用 file://。
// 入口 HTML 的 CSP 在运行时把 connect-src 收紧到用户配置的服务器来源；网页版
// 构建仍保留 connect-src 'self' 的静态 CSP。
const fs = require('fs');
const path = require('path');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
};

function apiOrigin(apiBase) {
  if (typeof apiBase !== 'string' || !apiBase) return '';
  try {
    const u = new URL(apiBase);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    return u.origin;
  } catch (_) {
    return '';
  }
}

function extractCsp(html) {
  const meta = String(html).match(/<meta\s+[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/i);
  if (!meta) return '';
  const content = meta[0].match(/\bcontent=(["'])([\s\S]*?)\1/i);
  return content ? content[2] : '';
}

function transformIndexHtml(html, apiBase) {
  const baseCsp = extractCsp(html);
  if (!baseCsp) throw new Error('index.html 缺少生产 CSP');
  const origin = apiOrigin(apiBase);
  const connect = origin ? "'self' " + origin : "'self'";
  let csp = baseCsp.replace(/connect-src\s+[^;]+/i, 'connect-src ' + connect);
  if (!/frame-ancestors/i.test(csp)) csp += "; frame-ancestors 'none'";
  // HTML meta 中的 connect-src 无法随用户配置的 API 服务器变化，改用响应头下发。
  const stripped = String(html).replace(/<meta\s+[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>\s*/i, '');
  return { html: stripped, csp };
}

function resolveDistPath(distDir, requestUrl) {
  let u;
  try { u = new URL(requestUrl); } catch (_) { return null; }
  if (u.protocol !== 'qbao-app:' || u.hostname !== 'app') return null;
  let decoded;
  try { decoded = decodeURIComponent(u.pathname); } catch (_) { return null; }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  if (decoded === '/' || decoded === '') decoded = '/index.html';
  if (!decoded.startsWith('/')) return null;
  const root = path.resolve(distDir);
  const target = path.resolve(root, '.' + decoded);
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel)) return null;
  return target;
}

async function serveAppRequest(requestUrl, distDir, apiBase) {
  const target = resolveDistPath(distDir, requestUrl);
  if (!target) return new Response('Not found', { status: 404 });
  let stat;
  try { stat = fs.statSync(target); } catch (_) { return new Response('Not found', { status: 404 }); }
  if (!stat.isFile()) return new Response('Not found', { status: 404 });

  const ext = path.extname(target).toLowerCase();
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
  if (ext === '.html') {
    try {
      const raw = fs.readFileSync(target, 'utf8');
      const transformed = transformIndexHtml(raw, apiBase);
      headers['Content-Security-Policy'] = transformed.csp;
      headers['Cache-Control'] = 'no-store';
      return new Response(transformed.html, { status: 200, headers });
    } catch (e) {
      return new Response('页面安全配置错误', { status: 500, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
  }
  headers['Cache-Control'] = 'no-cache';
  return new Response(fs.readFileSync(target), { status: 200, headers });
}

module.exports = {
  apiOrigin,
  extractCsp,
  transformIndexHtml,
  resolveDistPath,
  serveAppRequest,
  MIME,
};
