'use strict';

// 桌面端统一分发 API（v2 · manifest-first，v3.35）
// 数据源：downloads/manifest.json（scripts/publish-installer.js 生成，服务器只读）。
// 端点（公开、无鉴权；GET 路由自动支持 HEAD）：
//   GET /api/v1/desktop/manifest?channel=stable|beta  版本清单（latest 在前，含 required/retracted/stopped）
//   GET /api/v1/desktop/latest                         旧版兼容：最新稳定版元信息（字段不变）
//   GET /api/v1/desktop/download?file=<fileName>       按文件下载（缺省=最新稳定版；Range/断点续传）
//   GET /api/v1/desktop/update/:channel/latest.yml     桌面端 generic feed（由 manifest 最新未撤回版生成）
//   GET /api/v1/desktop/update/:channel/:file          exe / *.exe.blockmap（差分更新）
//   GET /api/v1/desktop/stats                          下载统计（版本×日 聚合，无 PII）
//   GET /dl                                            公开下载落地页（中国大陆镜像站点）
//   GET /download                                      短链 → /api/v1/desktop/download
// 纪律：retracted 版本下载/更新文件 → 410；stable 禁止 prerelease、beta 禁止 required/retracted（服务层强校验）；
//       feed 不能只读目录里的静态 latest.yml，否则撤回最新版后旧客户端仍会被推荐该版本；
//       下载计数仅记 HTTP 200 完整请求（206 分片续传不重复计）。

const fs = require('fs');
const path = require('path');
const {
  CHANNELS,
  NAME_RE,
  downloadsDir,
  tryGetManifest,
  releasesOf,
  topOf,
  latestRequired,
  isStopped,
  findReleaseByFile,
  filePathOf,
} = require('../services/desktopManifest');
const statsService = require('../services/desktopStats');

function esc(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return '—';
  if (num >= 1073741824) return (num / 1073741824).toFixed(2) + ' GB';
  if (num >= 1048576) return (num / 1048576).toFixed(1) + ' MB';
  if (num >= 1024) return Math.round(num / 1024) + ' KB';
  return num + ' B';
}

function formatDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const p = (x) => String(x).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function serializeRelease(channel, r) {
  return {
    version: r.version,
    fileName: r.fileName,
    sizeBytes: r.sizeBytes,
    sha256: r.sha256,
    releaseDate: r.releaseDate,
    releaseNotes: r.releaseNotes || [],
    required: r.required || null,
    retracted: r.retracted ? { reason: r.retracted.reason, at: r.retracted.at || null } : null,
    stopped: isStopped(channel, r),
  };
}

// electron-updater generic feed 的 latest.yml。manifest 才是分发事实源：
// 每次按最新未撤回版本即时生成，撤回后自动回退到上一可用版本，不依赖目录里
// 可能已经过期的静态 latest.yml。字段与 electron-builder 产物保持兼容。
function latestYmlFor(release) {
  const releaseDate = String(release.releaseDate || '').replace(/'/g, "''");
  return [
    'version: ' + release.version,
    'files:',
    '  - url: ' + release.fileName,
    '    sha512: ' + release.sha512,
    '    size: ' + release.sizeBytes,
    'path: ' + release.fileName,
    'sha512: ' + release.sha512,
    "releaseDate: '" + releaseDate + "'",
    '',
  ].join('\n');
}

module.exports = function desktopRoutes(app) {
  // —— 版本清单 ——
  app.get('/api/v1/desktop/manifest', (req, res) => {
    const channel = String(req.query.channel || 'stable');
    if (!CHANNELS.includes(channel)) {
      return res.status(400).json({ ok: false, error: '未知渠道' });
    }
    const { manifest } = tryGetManifest();
    if (!manifest) {
      return res.status(404).json({ ok: false, error: '桌面端安装包暂未发布，请稍后再试' });
    }
    const list = releasesOf(channel) || [];
    res.json({
      ok: true,
      channel,
      required: latestRequired(channel),
      releases: list.map((r) => serializeRelease(channel, r)),
    });
  });

  // —— 旧版兼容：最新稳定版元信息 ——
  app.get('/api/v1/desktop/latest', (req, res) => {
    const { manifest } = tryGetManifest();
    if (!manifest) {
      return res.status(404).json({ ok: false, error: '桌面端安装包暂未发布，请稍后再试' });
    }
    const top = topOf('stable');
    if (!top) {
      return res.status(404).json({ ok: false, error: '桌面端安装包暂未发布，请稍后再试' });
    }
    res.json({
      ok: true,
      version: top.version,
      fileName: top.fileName,
      sizeBytes: top.sizeBytes,
      sha256: top.sha256,
      publishedAt: top.releaseDate,
      downloadUrl: '/api/v1/desktop/download',
    });
  });

  // —— 下载：缺省最新稳定版；file= 精确下载（Range/断点续传）——
  app.get('/api/v1/desktop/download', (req, res) => {
    const { manifest } = tryGetManifest();
    if (!manifest) {
      return res.status(404).json({ ok: false, error: '桌面端安装包暂未发布，请稍后再试' });
    }
    const fileParam = String(req.query.file || '').trim();
    let hit = null;
    if (fileParam) {
      if (!NAME_RE.test(fileParam)) {
        return res.status(404).json({ ok: false, error: '安装包不存在' });
      }
      hit = findReleaseByFile(fileParam);
      if (!hit) {
        return res.status(404).json({ ok: false, error: '安装包不存在' });
      }
    } else {
      const top = topOf('stable');
      if (!top) {
        return res.status(404).json({ ok: false, error: '桌面端安装包暂未发布，请稍后再试' });
      }
      hit = { channel: 'stable', release: top };
    }
    const { channel, release } = hit;
    if (release.retracted) {
      return res.status(410).json({ ok: false, error: '该版本安装包已被撤回，请下载其他版本' });
    }
    const abs = filePathOf(channel, release.fileName);
    if (!fs.existsSync(abs)) {
      return res.status(404).json({ ok: false, error: '安装包文件缺失' });
    }
    res.on('finish', () => {
      if (req.method === 'GET' && res.statusCode === 200 && !req.headers.range) {
        statsService.recordDownload(release.version, release.fileName);
      }
    });
    res.sendFile(abs, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="' + release.fileName + '"',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    }, (err) => {
      if (!err) return;
      if (!res.headersSent) {
        res.status(err.code === 'ENOENT' ? 404 : 500).json({ ok: false, error: '安装包读取失败' });
      } else {
        res.end();
      }
    });
  });

  // —— 桌面端 generic feed：latest.yml ——
  app.get('/api/v1/desktop/update/:channel/latest.yml', (req, res) => {
    if (!CHANNELS.includes(req.params.channel)) {
      return res.status(404).json({ ok: false, error: '未知渠道' });
    }
    const { manifest } = tryGetManifest();
    if (!manifest) {
      return res.status(404).json({ ok: false, error: '更新源尚未就绪' });
    }
    const top = topOf(req.params.channel);
    if (!top) {
      return res.status(404).json({ ok: false, error: '该渠道暂无可用版本' });
    }
    res.type('text/yaml');
    res.set('Cache-Control', 'no-cache');
    res.send(latestYmlFor(top));
  });

  // —— 桌面端 generic feed：exe / blockmap（差分更新）——
  app.get('/api/v1/desktop/update/:channel/:file', (req, res) => {
    const channel = req.params.channel;
    if (!CHANNELS.includes(channel)) {
      return res.status(404).json({ ok: false, error: '未知渠道' });
    }
    const name = String(req.params.file || '');
    if (!/^[A-Za-z0-9._-]+$/.test(name)) {
      return res.status(404).json({ ok: false, error: '文件不存在' });
    }
    const isExe = name.endsWith('.exe');
    const isBlockmap = name.endsWith('.exe.blockmap');
    if (!isExe && !isBlockmap) {
      return res.status(404).json({ ok: false, error: '文件不存在' });
    }
    const target = isExe ? name : name.slice(0, -'.blockmap'.length);
    const list = releasesOf(channel) || [];
    const release = list.find((r) => r.fileName === target);
    if (!release) {
      return res.status(404).json({ ok: false, error: '文件不存在' });
    }
    if (release.retracted) {
      return res.status(410).json({ ok: false, error: '该版本已被撤回，不能作为更新源' });
    }
    const abs = path.join(downloadsDir(), channel, name);
    if (!fs.existsSync(abs)) {
      return res.status(404).json({ ok: false, error: '文件缺失' });
    }
    res.set('Content-Type', 'application/octet-stream');
    res.set('Cache-Control', 'public, max-age=300');
    res.sendFile(abs, (err) => {
      if (err && !res.headersSent) res.status(404).end();
    });
  });

  // —— 下载统计（公开聚合，无 PII）——
  app.get('/api/v1/desktop/stats', async (req, res) => {
    try {
      const s = await statsService.getStats();
      res.json({ ok: true, perVersion: s.perVersion, last30d: s.last30d });
    } catch (e) {
      res.status(500).json({ ok: false, error: '统计服务暂不可用' });
    }
  });

  // —— 公开下载落地页（多端：Windows / Android / iOS；UA 自动推荐设备；无框架、无用户数据）——
  app.get('/dl', (req, res) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'");
    const wantPlat = String(req.query.platform || '').toLowerCase();
    const { manifest } = tryGetManifest();
    if (!['windows', 'android', 'ios'].includes(wantPlat)) {
      // 官网主页：不按 UA 把人直接拉去某个安装包页，先展示产品与入口。
      const want = String(req.query.channel || 'stable');
      const channel = CHANNELS.includes(want) ? want : 'stable';
      const hasBeta = !!(manifest && manifest.channels && manifest.channels.beta && manifest.channels.beta.releases.length > 0);
      const list = manifest ? releasesOf(channel) : null;
      return res.type('html').send(dlHomePage(channel, list || [], manifest ? latestRequired(channel) : null, hasBeta, manifest));
    }
    let platform = wantPlat;
    if (!['android', 'ios'].includes(platform)) platform = 'windows';
    if (platform === 'windows') {
      const want = String(req.query.channel || 'stable');
      const channel = CHANNELS.includes(want) ? want : 'stable';
      const hasBeta = !!(manifest && manifest.channels && manifest.channels.beta && manifest.channels.beta.releases.length > 0);
      const list = manifest ? releasesOf(channel) : null;
      return res.type('html').send(dlPageWindows(channel, list || [], manifest ? latestRequired(channel) : null, hasBeta));
    }
    const pdata = (manifest && manifest.platforms && manifest.platforms[platform]) ? manifest.platforms[platform].releases : [];
    return res.type('html').send(mobileDlPage(platform, pdata || []));
  });

  // —— 短链：/download → 最新桌面安装包 ——
  app.get('/download', (req, res) => {
    res.redirect(302, '/api/v1/desktop/download');
  });
};

// ================= 落地页渲染（纯拼接，不经模板引擎） =================

function dlTabsHtml(current) {
  const defs = [
    { id: 'windows', label: 'Windows 桌面版', href: '/dl' },
    { id: 'android', label: 'Android', href: '/dl?platform=android' },
    { id: 'ios', label: 'iOS', href: '/dl?platform=ios' },
  ];
  return '<div class="plat-tabs">' + defs.map(function (d) {
    const act = d.id === current ? ' active' : '';
    return '<a class="plat-tab' + act + '" href="' + d.href + '">' + d.label + '</a>';
  }).join('') + '</div>';
}

// —— Windows 桌面版页（原结构保留；顶部加多端页签；beta 由 query 切换） ——
function dlPageWindows(channel, releases, required, hasBeta) {
  const isBeta = channel === 'beta';
  const top = releases.find(function (r) { return !r.retracted; }) || releases[0] || null;
  const rows = releases.map(function (r, i) { return winReleaseRow(r, i === 0 && !r.retracted); }).join('\n');
  const betaBanner = isBeta
    ? '<div class="warn">测试版（beta）仅用于提前验证新功能，可能存在缺陷，不提供强制更新保障。正式使用请安装稳定版。</div>'
    : '';
  const reqNote = required
    ? '<div class="note">提示：低于 <b>' + esc(required) + '</b> 的旧版本已与当前服务器不兼容（标记「已停止服务」），请升级后使用。</div>'
    : '';
  const hero = top
    ? '<div class="hero"><div class="hero-ver">Qbao 桌面版 <b>' + esc(top.version) + '</b>'
        + (isBeta ? ' <span class="badge badge-beta">测试版</span>' : ' <span class="badge badge-stable">稳定版</span>')
        + '</div><div class="hero-meta">' + formatBytes(top.sizeBytes) + ' · 更新于 ' + formatDate(top.releaseDate) + ' · Windows 10/11 x64</div>'
        + '<a class="btn-download" href="/api/v1/desktop/download?file=' + encodeURIComponent(top.fileName) + '">立即下载</a>'
        + '<div class="hero-sha">SHA256：<code class="sha">' + esc(top.sha256) + '</code>'
        + ' <button class="btn-copy" data-copy="' + esc(top.sha256) + '" onclick="copySha(this)">复制</button></div></div>'
    : '<div class="hero"><div class="hero-ver">桌面版安装包暂未发布</div></div>';
  const chLine = hasBeta
    ? (isBeta
        ? '<p class="channel-line">当前展示测试版（beta）渠道。<a href="/dl">返回稳定版下载</a></p>'
        : '<p class="channel-line">如需体验最新测试功能，可查看 <a href="/dl?channel=beta">测试版渠道</a>（仅供测试，使用风险自负）</p>')
    : '';
  const body = betaBanner + reqNote
    + '<div class="card">' + hero + chLine + '</div>'
    + '<div class="card"><h2>历史版本（均支持覆盖安装，旧数据保留）</h2>'
    + '<table><tr><th>版本</th><th>状态</th><th>大小</th><th>更新日期</th><th>操作</th></tr>' + rows + '</table>'
    + '<p class="sub" style="margin-top:10px">覆盖安装（降级/重装）不会影响您的数据：账号数据云端同步，本地配置保留。</p>' + '</div>'
    + '<div class="card"><h2>校验安装包完整性</h2>'
    + '<ol>'
    + '<li>下载完成后，在安装包所在目录打开 PowerShell，执行：<br><code>Get-FileHash .\\Qbao-Setup-*.exe -Algorithm SHA256</code></li>'
    + '<li>将输出值与上方对应版本的 SHA256 逐一对比，一致即完整可信（本站 HTTPS 传输 + 双重校验）。</li>'
    + '</ol></div>'
    + '<div class="card"><h2>安装与更新说明</h2><ol>'
    + '<li>已安装桌面端的用户将通过「设置 → 桌面端 → 检查更新」自动升级，无需重复下载；</li>'
    + '<li>新版本发布后，自动更新通道只提示「新版本可用」，是否更新由你决定（强制更新仅发生在服务器不再兼容旧版等必要场景并会明确提示）；</li>'
    + '<li>如某个版本出现问题，可随时回到本页下载任意旧版覆盖安装；发现问题也欢迎通过 Qbao 内的反馈入口告知管理员。</li>'
    + '</ol></div>'
    + '<div class="card"><h2>其他平台</h2><ol>'
    + '<li><a href="/dl?platform=android">Android 版下载</a>（APK，本机直装，Android 5.1+）</li>'
    + '<li><a href="/dl?platform=ios">iOS 版下载</a>（.ipa 待 macOS 签名发布；iPhone/iPad 可先用 Safari「添加到主屏幕」）</li>'
    + '</ol></div>';
  return dlChrome('Qbao 桌面版下载', '由本站服务器直接分发（中国大陆镜像），不依赖 GitHub。与网页版账号数据云端同步。', 'windows', body);
}

function winReleaseRow(r, isTop) {
  const downloadParam = 'file=' + encodeURIComponent(r.fileName);
  const statusBadge = r.retracted
    ? '<span class="badge badge-gone">已撤回</span>'
    : isTop
      ? (r.version.indexOf('-') !== -1 ? '<span class="badge badge-beta">最新测试版</span>' : '<span class="badge badge-stable">当前最新</span>')
      : r.stopped
        ? '<span class="badge badge-stop">已停止服务</span>'
        : '<span class="badge badge-old">旧版</span>';
  const action = r.retracted
    ? '<span style="color:#8c959f;font-size:12px">已下架</span>'
    : '<a class="dl-btn' + (r.stopped ? ' disabled' : '') + '" href="/api/v1/desktop/download?' + downloadParam + '">下载</a>';
  const retractNote = r.retracted ? '<div class="row-sha">撤回原因：' + esc(r.retracted.reason || '') + '</div>' : '';
  const notes = (r.releaseNotes && r.releaseNotes.length) ? '<div class="row-sha">' + r.releaseNotes.map(esc).join('；') + '</div>' : '';
  return '<tr>'
    + '<td data-label="版本"><b>' + esc(r.version) + '</b>' + statusBadge + retractNote + '</td>'
    + '<td data-label="状态">' + (r.stopped ? '与当前服务器不兼容' : '可用') + '</td>'
    + '<td data-label="大小">' + formatBytes(r.sizeBytes) + '</td>'
    + '<td data-label="更新日期">' + formatDate(r.releaseDate) + '</td>'
    + '<td data-label="操作">' + action
    + '<div class="row-sha">SHA256<br><code class="sha">' + esc(r.sha256) + '</code>'
    + ' <button class="btn-copy" data-copy="' + esc(r.sha256) + '" onclick="copySha(this)">复制</button></div>'
    + notes + '</td>'
    + '</tr>';
}
function latestPlatformRelease(manifest, platform) {
  const list = (manifest && manifest.platforms && manifest.platforms[platform] && manifest.platforms[platform].releases) || [];
  return list.find(function (r) { return r.channel !== 'beta' && !r.retracted; })
    || list.find(function (r) { return r.channel !== 'beta'; })
    || null;
}

const DL_HOME_CSS = `
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;background:#f7f9fc;color:#111827;font-family:"Microsoft YaHei","PingFang SC",system-ui,-apple-system,sans-serif;line-height:1.6}
a{color:inherit;text-decoration:none}
button{font:inherit}
.site-header{position:sticky;top:0;z-index:20;background:rgba(247,249,252,.9);backdrop-filter:blur(16px);border-bottom:1px solid rgba(15,23,42,.06)}
.header-inner{max-width:1120px;margin:0 auto;padding:0 24px;height:68px;display:flex;align-items:center;gap:28px}
.brand{display:flex;align-items:center;gap:10px;font-size:18px;font-weight:700;letter-spacing:-.02em}
.brand-mark{width:32px;height:32px;display:inline-flex;align-items:center;justify-content:center;border-radius:10px;background:#111827;color:#fff;font-size:18px;font-weight:700;box-shadow:4px 4px 0 #dbeafe}
.site-nav{display:flex;align-items:center;gap:24px;margin-left:10px;font-size:14px;color:#4b5563}
.site-nav a{transition:color .2s}
.site-nav a:hover{color:#111827}
.header-cta{margin-left:auto;display:inline-flex;align-items:center;gap:8px;padding:9px 16px;border-radius:10px;background:#111827;color:#fff;font-size:13px;font-weight:600;transition:transform .2s,background .2s}
.header-cta:hover{background:#1f2937;transform:translateY(-1px)}
.hero{position:relative;overflow:hidden;background:radial-gradient(640px 360px at 82% 30%,rgba(147,197,253,.35),transparent 62%),radial-gradient(520px 300px at 8% 8%,rgba(196,181,253,.22),transparent 65%),linear-gradient(135deg,#fff 0%,#f4f8ff 56%,#eef4ff 100%);border-bottom:1px solid rgba(15,23,42,.06)}
.hero::before{content:"";position:absolute;inset:0;background-image:linear-gradient(rgba(15,23,42,.035) 1px,transparent 1px),linear-gradient(90deg,rgba(15,23,42,.035) 1px,transparent 1px);background-size:44px 44px;mask-image:linear-gradient(90deg,transparent,#000 28%,#000 72%,transparent);pointer-events:none}
.hero-inner{position:relative;z-index:1;max-width:1120px;margin:0 auto;padding:84px 24px 76px;display:grid;grid-template-columns:minmax(0,1.05fr) minmax(360px,.82fr);align-items:center;gap:56px}
.eyebrow{display:inline-flex;align-items:center;gap:8px;margin-bottom:20px;padding:5px 10px;border:1px solid rgba(37,99,235,.18);border-radius:999px;background:rgba(255,255,255,.7);color:#1d4ed8;font-size:12px;font-weight:600;letter-spacing:.04em}
.eyebrow i{width:6px;height:6px;border-radius:50%;background:#2563eb;box-shadow:0 0 0 3px rgba(37,99,235,.14)}
.hero h1{margin:0;font-size:clamp(32px,4.5vw,56px);line-height:1.1;letter-spacing:-.05em;color:#0f172a}
.hero h1 em{font-style:normal;color:#2563eb}
.hero-lead{max-width:620px;margin:22px 0 0;color:#526074;font-size:17px;line-height:1.85}
.hero-actions{display:flex;flex-wrap:wrap;align-items:center;gap:12px;margin-top:30px}
.btn-hero{display:inline-flex;align-items:center;justify-content:center;min-height:48px;padding:0 22px;border-radius:12px;font-size:14px;font-weight:600;transition:transform .2s,box-shadow .2s,background .2s}
.btn-hero:hover{transform:translateY(-2px)}
.btn-hero.primary{background:#2563eb;color:#fff;box-shadow:0 10px 24px rgba(37,99,235,.22)}
.btn-hero.primary:hover{background:#1d4ed8}
.btn-hero.secondary{border:1px solid #cbd5e1;background:rgba(255,255,255,.78);color:#111827}
.btn-hero.secondary:hover{background:#fff;box-shadow:0 8px 20px rgba(15,23,42,.07)}
.btn-hero.disabled{background:#e5e7eb;color:#9ca3af;cursor:not-allowed;box-shadow:none}
.hero-meta{display:flex;flex-wrap:wrap;gap:8px 16px;margin-top:18px;color:#6b7280;font-size:12px}
.hero-meta b{color:#111827}
.tag{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;vertical-align:middle}
.tag-stable{background:#dcfce7;color:#15803d}
.tag-beta{background:#fef3c7;color:#b45309}
.tag-preview{background:#e0f2fe;color:#0369a1}
.tag-muted{background:#eef0f4;color:#6b7280}
.hero-art{position:relative;min-height:360px;display:flex;align-items:center;justify-content:center}
.art-grid{position:absolute;inset:12% 6%;border-radius:32px;background:linear-gradient(135deg,rgba(37,99,235,.09),rgba(147,197,253,.18));transform:rotate(-4deg)}
.orb{position:absolute;border-radius:50%;filter:blur(1px)}
.orb-a{width:120px;height:120px;right:4%;top:0;background:linear-gradient(135deg,#bfdbfe,#93c5fd);opacity:.75}
.orb-b{width:56px;height:56px;left:4%;bottom:6%;background:#c4b5fd;opacity:.65}
.art-card{position:relative;z-index:2;width:min(100%,330px);padding:20px;border-radius:22px;background:#fff;border:1px solid rgba(15,23,42,.08);box-shadow:0 24px 60px rgba(30,64,175,.18);transform:rotate(2deg)}
.art-card-top{display:flex;align-items:center;gap:8px;padding-bottom:14px;border-bottom:1px solid #eef0f4;font-size:11px;color:#6b7280}
.art-card-top b{color:#111827;font-weight:600}
.art-top-tag{margin-left:auto;padding:2px 7px;border-radius:999px;background:#eff6ff;color:#2563eb;font-size:10px;font-weight:600}
.art-q-title{margin:16px 0 12px;font-size:15px;line-height:1.55;color:#111827}
.art-options{display:flex;flex-direction:column;gap:8px}
.art-option{display:flex;align-items:center;gap:9px;padding:8px 10px;border:1px solid #eef0f4;border-radius:10px;font-size:11px;color:#6b7280}
.art-option i{width:8px;height:8px;border:1.5px solid #cbd5e1;border-radius:50%;flex-shrink:0}
.art-option.active{border-color:#93c5fd;background:#eff6ff;color:#1d4ed8}
.art-option.active i{border-color:#2563eb;background:#2563eb}
.art-foot{display:flex;justify-content:space-between;margin-top:16px;padding-top:12px;border-top:1px solid #eef0f4;font-size:10px;color:#9ca3af}
.art-float{position:absolute;z-index:3;display:flex;align-items:center;justify-content:center;background:#111827;color:#fff;border-radius:16px;font-weight:700;box-shadow:0 12px 30px rgba(17,24,39,.2)}
.art-float-a{width:64px;height:64px;left:2%;top:14%;font-size:22px;transform:rotate(-8deg)}
.art-float-b{width:46px;height:46px;right:5%;bottom:8%;font-size:16px;background:#2563eb;transform:rotate(7deg)}
.section{max-width:1120px;margin:0 auto;padding:72px 24px}
.section-head{max-width:660px;margin-bottom:30px}
.section-kicker{display:block;margin-bottom:8px;color:#2563eb;font-size:12px;font-weight:700;letter-spacing:.12em}
.section-head h2{margin:0;font-size:clamp(26px,3.2vw,40px);line-height:1.2;letter-spacing:-.04em;color:#0f172a}
.section-head p{margin:12px 0 0;color:#64748b;font-size:14px}
.features{background:#fff;border-top:1px solid rgba(15,23,42,.05);border-bottom:1px solid rgba(15,23,42,.05)}
.feature-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:18px}
.feature-card{position:relative;min-height:210px;padding:24px;border:1px solid #e8eef7;border-radius:20px;background:linear-gradient(145deg,#fff,#f8fbff);overflow:hidden}
.feature-card::after{content:"";position:absolute;width:120px;height:120px;right:-40px;top:-40px;border-radius:36px;background:#dbeafe;transform:rotate(18deg);opacity:.65}
.feature-num{position:relative;z-index:1;display:inline-flex;align-items:center;justify-content:center;width:42px;height:42px;margin-bottom:34px;border-radius:12px;background:#111827;color:#fff;font-size:13px;font-weight:700}
.feature-card h3{position:relative;z-index:1;margin:0 0 8px;font-size:18px}
.feature-card p{position:relative;z-index:1;margin:0;color:#64748b;font-size:13px;line-height:1.75}
.download-grid{display:grid;grid-template-columns:1fr 1.15fr 1fr;gap:18px;align-items:stretch}
.download-card{display:flex;flex-direction:column;min-height:300px;padding:24px;border:1px solid #e7edf6;border-radius:22px;background:#fff}
.download-card.featured{border-color:#bfdbfe;background:linear-gradient(160deg,#fff,#eff6ff);box-shadow:0 18px 46px rgba(37,99,235,.1)}
.download-card h3{margin:14px 0 8px;font-size:20px}
.download-card p{margin:0 0 18px;color:#64748b;font-size:13px;line-height:1.75}
.download-card .btn-card{margin-top:auto}
.btn-card{display:inline-flex;align-items:center;justify-content:center;min-height:42px;padding:0 16px;border-radius:10px;font-size:13px;font-weight:600;background:#111827;color:#fff;transition:background .2s,transform .2s}
.btn-card:hover{background:#1f2937;transform:translateY(-1px)}
.btn-card.primary{background:#2563eb}
.btn-card.primary:hover{background:#1d4ed8}
.btn-card.ghost{border:1px solid #dbe3ef;background:#fff;color:#1d4ed8}
.btn-card.ghost:hover{background:#f8fbff}
.card-meta{margin-top:10px;font-size:11px;color:#94a3b8}
.download-note{margin:20px 0 0;padding:12px 14px;border:1px solid #e2e8f0;border-radius:12px;background:rgba(255,255,255,.7);color:#64748b;font-size:12px;line-height:1.7}
.mobile-rows{display:flex;flex-direction:column;gap:10px;margin-top:auto}
.mobile-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;border:1px solid #eef0f4;border-radius:12px;background:#fbfcfe;font-size:12px}
.mobile-row b{display:block;font-size:13px;color:#111827}
.mobile-row span{color:#94a3b8;font-size:11px}
.mobile-row a{color:#2563eb;font-size:12px;font-weight:600;white-space:nowrap}
.channel-line{margin:6px 0 0;color:#64748b;font-size:12px}
.home-history{margin-top:22px;border:1px solid #e4eaf3;border-radius:18px;background:#fff;overflow:hidden}
.home-history > summary{padding:18px 22px;display:flex;align-items:center;gap:10px;cursor:pointer;list-style:none;font-size:14px;font-weight:700;color:#111827}
.home-history > summary::-webkit-details-marker{display:none}
.home-history > summary::before{content:"+";display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:7px;background:#eef4ff;color:#2563eb;font-size:16px;font-weight:500}
.home-history[open] > summary::before{content:"−"}
.summary-note{margin-left:auto;color:#94a3b8;font-size:11px;font-weight:400}
.history-body{padding:0 22px 20px;border-top:1px solid #eef0f4}
.history-table-wrap{overflow-x:auto}
.home-history table{width:100%;border-collapse:collapse;font-size:12px;margin-top:16px}
.home-history th{text-align:left;color:#64748b;font-weight:600;border-bottom:2px solid #e7edf6;padding:8px 6px;white-space:nowrap}
.home-history td{border-bottom:1px solid #f0f3f8;padding:10px 6px;vertical-align:top}
.home-history tr:last-child td{border-bottom:none}
.row-sha{margin-top:4px;color:#64748b;font-size:11px;word-break:break-all}
.sha{background:#f1f5f9;padding:2px 6px;border-radius:4px;font-size:11px}
.btn-copy{margin-left:4px;border:1px solid #cbd5e1;background:#fff;border-radius:5px;font-size:11px;padding:2px 8px;cursor:pointer}
.badge{display:inline-block;font-size:10px;padding:1px 7px;border-radius:20px;margin-left:6px;white-space:nowrap}
.badge-stable{background:#dcfce7;color:#15803d}
.badge-beta{background:#fef3c7;color:#b45309}
.badge-gone{background:#f1f5f9;color:#64748b}
.badge-old{background:#e0f2fe;color:#0369a1}
.badge-stop{background:#fee2e2;color:#b91c1c}
.dl-btn{display:inline-block;background:#2563eb;color:#fff;font-size:11px;padding:4px 12px;border-radius:6px;text-decoration:none}
.dl-btn.disabled{background:#cbd5e1;cursor:not-allowed;pointer-events:none}
.verify{max-width:1120px;margin:0 auto 60px;padding:0 24px}
.verify details{border:1px solid #e4eaf3;border-radius:16px;background:#fff;overflow:hidden}
.verify summary{padding:16px 20px;cursor:pointer;font-size:13px;font-weight:600;color:#374151;list-style:none;display:flex;align-items:center;gap:8px}
.verify summary::-webkit-details-marker{display:none}
.verify summary::before{content:"+";width:20px;height:20px;display:inline-flex;align-items:center;justify-content:center;background:#eef4ff;color:#2563eb;border-radius:6px}
.verify details[open] summary::before{content:"−"}
.verify-body{padding:0 20px 18px;border-top:1px solid #eef0f4;color:#64748b;font-size:12px;line-height:1.9}
.site-footer{border-top:1px solid rgba(15,23,42,.06);background:#fff}
.footer-inner{max-width:1120px;margin:0 auto;padding:28px 24px;display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;color:#94a3b8;font-size:12px}
.footer-links{display:flex;gap:18px}
.footer-links a:hover{color:#111827}
.warn-note{margin-top:20px;padding:10px 14px;border:1px solid #fde68a;border-radius:10px;background:#fffbeb;color:#92400e;font-size:12px}
.note-box{margin-bottom:18px;padding:10px 14px;border:1px solid #bfdbfe;border-radius:10px;background:#eff6ff;color:#1e40af;font-size:12px}
@media (max-width:900px){
.hero-inner{grid-template-columns:1fr;padding:60px 24px 54px;gap:42px}
.hero-art{min-height:310px;order:2}
.hero-copy{order:1}
.feature-grid,.download-grid{grid-template-columns:1fr}
.feature-card{min-height:0}
.download-card{min-height:0}
.site-nav{display:none}
}
@media (max-width:640px){
.header-inner{height:60px;padding:0 16px;gap:10px}
.header-cta{padding:8px 12px;font-size:12px}
.hero-inner{padding:44px 16px 40px;gap:32px}
.hero h1{font-size:34px}
.hero-lead{font-size:14px}
.hero-actions{align-items:stretch;flex-direction:column}
.btn-hero{width:100%}
.hero-art{min-height:280px}
.art-card{width:min(100%,310px)}
.section{padding:50px 16px}
.feature-card,.download-card{padding:20px}
.home-history > summary{padding:16px}
.summary-note{display:none}
.history-body{padding:0 14px 16px}
.verify{padding:0 16px;margin-bottom:42px}
.footer-inner{padding:22px 16px}
.home-history table,.home-history thead,.home-history tbody,.home-history tr,.home-history th,.home-history td{display:block}
.home-history thead{position:absolute;left:-9999px;top:auto}
.home-history tr{border:1px solid #e7edf6;border-radius:12px;margin:10px 0;padding:8px 10px}
.home-history td{border:none;padding:5px 0}
.home-history td::before{content:attr(data-label);display:inline-block;min-width:64px;color:#64748b;font-weight:600;font-size:11px}
}
.btn-hero,.btn-card,.btn-copy,.dl-btn{touch-action:manipulation;-webkit-tap-highlight-color:transparent}
`;

function dlHomePage(channel, releases, required, hasBeta, manifest) {
  const isBeta = channel === 'beta';
  const top = releases.find(function (r) { return !r.retracted; }) || releases[0] || null;
  const topIndex = top ? releases.indexOf(top) : -1;
  const history = releases.filter(function (_, i) { return i !== topIndex; });
  const historyRows = history.map(function (r) { return winReleaseRow(r, false); }).join('\n');
  const channels = hasBeta
    ? (isBeta
        ? '<p class="channel-line">当前展示测试版（beta）渠道。<a href="/dl">返回稳定版下载</a></p>'
        : '<p class="channel-line">想提前体验新功能？可以查看 <a href="/dl?channel=beta">测试版渠道</a>（仅供测试）。</p>')
    : '';
  const topAction = top
    ? '<a class="btn-hero secondary" href="/api/v1/desktop/download?file=' + encodeURIComponent(top.fileName) + '">下载 Windows 桌面版</a>'
    : '<span class="btn-hero disabled">Windows 版暂未发布</span>';
  const heroTag = top
    ? (isBeta ? '<span class="tag tag-beta">测试版（beta）</span>' : '<span class="tag tag-stable">最新稳定版</span>')
    : '<span class="tag tag-muted">暂未发布</span>';
  const heroMeta = top
    ? 'Windows 10/11 x64 · <b>v' + esc(top.version) + '</b> · ' + formatBytes(top.sizeBytes) + ' · 更新于 ' + formatDate(top.releaseDate)
    : '桌面版安装包暂未发布，可先使用网页版。';
  const betaWarn = isBeta
    ? '<div class="warn-note">测试版（beta）仅用于提前验证新功能，可能存在缺陷，不提供强制更新保障。正式使用请安装稳定版。</div>'
    : '';
  const requiredNote = required
    ? '<div class="note-box">提示：低于 <b>' + esc(required) + '</b> 的旧版本已与当前服务器不兼容（标记「已停止服务」），请升级后使用。</div>'
    : '';
  const android = latestPlatformRelease(manifest, 'android');
  const ios = latestPlatformRelease(manifest, 'ios');
  const androidText = android ? 'v' + esc(android.version) : '暂未发布';
  const iosText = ios ? 'v' + esc(ios.version) : '暂未发布';
  const latestSha = top
    ? '<details class="home-history home-sha"><summary>最新版 SHA256 校验值<span class="summary-note">点击展开</span></summary>'
      + '<div class="history-body"><p class="row-sha"><code class="sha">' + esc(top.sha256) + '</code> <button class="btn-copy" data-copy="' + esc(top.sha256) + '" onclick="copySha(this)">复制</button></p></div></details>'
    : '';
  const historyTitle = history.length > 0
    ? '历史版本<span class="summary-note">仅在需要回退时使用</span>'
    : '历史版本<span class="summary-note">暂无历史版本</span>';
  const historyBody = history.length > 0
    ? '<div class="history-table-wrap"><table><thead><tr><th>版本</th><th>状态</th><th>大小</th><th>更新日期</th><th>操作</th></tr></thead><tbody>' + historyRows + '</tbody></table></div>'
    : '<p class="channel-line" style="margin-top:14px">暂无历史版本。</p>';
  const html = `
    <header class="site-header">
      <div class="header-inner">
        <a class="brand" href="#top"><span class="brand-mark">Q</span><span>Qbao</span></a>
        <nav class="site-nav" aria-label="主导航">
          <a href="#features">功能</a>
          <a href="#download">下载</a>
          <a href="#history">历史版本</a>
        </nav>
        <a class="header-cta" href="/">打开网页版 <span aria-hidden="true">↗</span></a>
      </div>
    </header>
    <main id="top">
      <section class="hero">
        <div class="hero-inner">
          <div class="hero-copy">
            <span class="eyebrow"><i></i> Qbao 学习工作台</span>
            <h1>把复习资料，<br><em>变成你的专属题库。</em></h1>
            <p class="hero-lead">上传课件、讲义和笔记，按章节生成题目，在电脑、手机和浏览器之间同步进度。Qbao 把复习从“翻资料”变成“直接练”。</p>
            <div class="hero-actions">
              <a class="btn-hero primary" href="/">打开网页版</a>
              ${topAction}
            </div>
            <div class="hero-meta">${heroTag}<span>${heroMeta}</span></div>
            ${betaWarn}
            ${channels}
          </div>
          <div class="hero-art" aria-hidden="true">
            <div class="art-grid"></div>
            <div class="orb orb-a"></div>
            <div class="orb orb-b"></div>
            <div class="art-float art-float-a">15</div>
            <div class="art-float art-float-b">AI</div>
            <div class="art-card">
              <div class="art-card-top"><b>第三章 · 专项练习</b><span class="art-top-tag">AI 出题</span></div>
              <div class="art-q-title">下列关于本章核心概念的说法，正确的是？</div>
              <div class="art-options">
                <div class="art-option"><i></i><span>选项 A · 概念辨析</span></div>
                <div class="art-option active"><i></i><span>选项 B · 正确答案</span></div>
                <div class="art-option"><i></i><span>选项 C · 干扰项</span></div>
                <div class="art-option"><i></i><span>选项 D · 延伸理解</span></div>
              </div>
              <div class="art-foot"><span>共 15 题 · 已答 15 题</span><span>完成度 100%</span></div>
            </div>
          </div>
        </div>
      </section>

      <section class="features" id="features">
        <div class="section">
          <div class="section-head">
            <span class="section-kicker">CORE</span>
            <h2>资料进去，题目出来。</h2>
            <p>不是把资料丢给聊天框，而是把资料变成可以刷、可以检查、可以回看的章节题库。</p>
          </div>
          <div class="feature-grid">
            <article class="feature-card">
              <span class="feature-num">01</span>
              <h3>AI 按章节出题</h3>
              <p>支持 PDF、DOCX、PPTX、TXT、MD 多种资料，按题型数量和难度比例生成练习。</p>
            </article>
            <article class="feature-card">
              <span class="feature-num">02</span>
              <h3>刷题与错题回看</h3>
              <p>答题记录、错题统计和 AI 自动判定放在同一个工作台里，复习进度一眼可见。</p>
            </article>
            <article class="feature-card">
              <span class="feature-num">03</span>
              <h3>网页 / 桌面 / 手机同步</h3>
              <p>账号数据云端同步。网页版打开即用，桌面端独立窗口并支持自动更新。</p>
            </article>
          </div>
        </div>
      </section>

      <section class="section" id="download">
        <div class="section-head">
          <span class="section-kicker">DOWNLOAD</span>
          <h2>选择你的使用方式。</h2>
          <p>先用网页版也可以，之后随时换桌面版。账号和数据都会跟着你。</p>
        </div>
        <div class="download-grid">
          <article class="download-card">
            <span class="tag tag-preview">无需安装</span>
            <h3>网页版</h3>
            <p>浏览器直接使用，打开就能继续上次的章节和练习。</p>
            <a class="btn-card ghost" href="/">打开网页版</a>
          </article>
          <article class="download-card featured">
            <span class="tag tag-stable">${top ? (isBeta ? '测试版（beta）' : '最新稳定版') : '暂未发布'}</span>
            <h3>Windows 桌面版</h3>
            <p>独立窗口、开机自启、自动更新。${top ? '当前版本 v' + esc(top.version) + '，' + formatBytes(top.sizeBytes) + '。' : '安装包暂未发布，可先使用网页版。'}</p>
            ${top
              ? '<a class="btn-card primary" href="/api/v1/desktop/download?file=' + encodeURIComponent(top.fileName) + '">下载 Windows 桌面版</a>'
              : '<span class="btn-card ghost" style="cursor:not-allowed;opacity:.65">暂未发布</span>'}
            <div class="card-meta">Windows 10/11 x64${top ? ' · 更新于 ' + formatDate(top.releaseDate) : ''}</div>
          </article>
          <article class="download-card">
            <span class="tag tag-muted">移动端</span>
            <h3>Android / iOS</h3>
            <p>和网页版使用同一个账号，手机、平板也能接着练习。</p>
            <div class="mobile-rows">
              <div class="mobile-row"><div><b>Android</b><span>${androidText}</span></div><a href="/dl?platform=android">查看下载</a></div>
              <div class="mobile-row"><div><b>iOS</b><span>${iosText}</span></div><a href="/dl?platform=ios">查看详情</a></div>
            </div>
          </article>
        </div>
        ${latestSha}
      </section>

      <div class="verify">
        ${requiredNote}
        <details class="home-history" id="history">
          <summary>${historyTitle}</summary>
          <div class="history-body">${historyBody}</div>
        </details>
        <details class="home-history" id="verify">
          <summary>安装包校验与安装说明<span class="summary-note">SHA256 / 覆盖安装</span></summary>
          <div class="verify-body">
            <p>覆盖安装（降级或重装）不会影响账号数据：账号数据云端同步，本地配置保留。</p>
            <p>下载完成后，在安装包所在目录打开 PowerShell，执行：<br><code>Get-FileHash .\\Qbao-Setup-*.exe -Algorithm SHA256</code><br>将输出值与上方对应版本的 SHA256 对比，一致即完整可信。</p>
            <p>已安装桌面端后，「设置 → 桌面端 → 检查更新」会自动获取最新稳定版；如新版本异常，可从本页历史版本回退。</p>
          </div>
        </details>
      </div>
    </main>
    <footer class="site-footer">
      <div class="footer-inner">
        <div>Qbao · 把复习资料变成专属题库</div>
        <div class="footer-links"><a href="/">网页版</a><a href="/dl">下载</a><a href="/dl?channel=beta">测试版</a></div>
      </div>
    </footer>
    <script>
      function copySha(btn){
        var v=btn.getAttribute('data-copy')||'';
        var done=function(){btn.textContent='已复制';setTimeout(function(){btn.textContent='复制'},1200);};
        if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(v).then(done,function(){fallbackCopy(v,done);});}
        else{fallbackCopy(v,done);}
      }
      function fallbackCopy(v,done){
        var ta=document.createElement('textarea');ta.value=v;document.body.appendChild(ta);ta.select();
        try{document.execCommand('copy');done();}catch(e){}
        document.body.removeChild(ta);
      }
    </script>`;
  return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<title>Qbao 桌面版下载 · Qbao 学习工作台</title>'
    + '<meta name="description" content="Qbao 学习工作台：上传资料，按章节生成题目。支持网页版、Windows 桌面版、Android 与 iOS。">'
    + '<style>' + DL_HOME_CSS + '</style></head><body>' + html + '</body></html>';
}

const DL_CSS = [
  'body{margin:0;font-family:"Microsoft YaHei",system-ui,sans-serif;background:#f5f7fb;color:#24292f}',
  '.wrap{max-width:860px;margin:0 auto;padding:28px 20px 48px}',
  'h1{font-size:22px;margin:0 0 4px}',
  '.sub{color:#57606a;margin:0 0 22px;font-size:13px}',
  '.card{background:#fff;border:1px solid #e3e7ee;border-radius:10px;padding:20px;margin-bottom:18px}',
  '.hero{text-align:center;padding:26px 12px}',
  '.hero-ver{font-size:18px;margin-bottom:8px}',
  '.hero-meta{color:#57606a;font-size:13px;margin-bottom:16px}',
  '.btn-download{display:inline-block;background:#1f6feb;color:#fff;font-size:16px;padding:11px 34px;border-radius:8px;text-decoration:none;font-weight:600}',
  '.btn-download:hover{background:#1960d3}',
  '.hero-sha{margin-top:14px;font-size:12px;color:#57606a;word-break:break-all}',
  '.sha{background:#f0f2f5;padding:2px 6px;border-radius:4px;font-size:11px}',
  '.btn-copy{margin-left:6px;border:1px solid #c9cfd8;background:#fff;border-radius:5px;font-size:12px;padding:3px 10px;cursor:pointer}',
  'table{width:100%;border-collapse:collapse;font-size:13px}',
  'th{text-align:left;color:#57606a;font-weight:600;border-bottom:2px solid #e3e7ee;padding:8px 6px}',
  'td{border-bottom:1px solid #edf0f4;padding:9px 6px;vertical-align:top}',
  '.badge{display:inline-block;font-size:11px;padding:1px 8px;border-radius:20px;margin-left:6px}',
  '.badge-stable{background:#dafbe1;color:#1a7f37}',
  '.badge-beta{background:#fff8c5;color:#9a6700}',
  '.badge-gone{background:#f6f8fa;color:#57606a}',
  '.badge-old{background:#ddf4ff;color:#0969da}',
  '.badge-stop{background:#ffebe9;color:#cf222e}',
  '.dl-btn{display:inline-block;background:#1f6feb;color:#fff;font-size:12px;padding:4px 14px;border-radius:5px;text-decoration:none}',
  '.dl-btn.disabled{background:#c9cfd8;cursor:not-allowed;pointer-events:none}',
  '.row-sha{font-size:11px;color:#57606a;word-break:break-all;margin-top:4px}',
  '.warn{background:#fff8c5;border:1px solid #eac54f;color:#7d4e00;border-radius:8px;padding:10px 14px;font-size:13px;margin-bottom:18px}',
  '.note{background:#ddf4ff;border:1px solid #54aeff66;color:#0a4c7e;border-radius:8px;padding:10px 14px;font-size:13px;margin-bottom:18px}',
  '.empty-note{background:#ddf4ff;border:1px solid #54aeff66;color:#0a4c7e;border-radius:8px;padding:12px 14px;font-size:13px;line-height:1.9;margin-bottom:18px}',
  '.channel-line{font-size:13px;color:#57606a;margin:0 0 14px}',
  'h2{font-size:16px;margin:0 0 12px}',
  'ol{font-size:13px;color:#24292f;line-height:1.9;margin:0;padding-left:22px}',
  'code{background:#f0f2f5;padding:1px 5px;border-radius:4px;font-size:12px}',
  '.foot{color:#8c959f;font-size:12px;text-align:center;margin-top:26px}',
  'a{color:#1f6feb}',
  '.plat-tabs{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 18px}',
  '.plat-tab{display:inline-block;padding:8px 18px;border-radius:20px;border:1px solid #c9cfd8;background:#fff;color:#24292f;font-size:14px;text-decoration:none}',
  '.plat-tab.active{background:#1f6feb;border-color:#1f6feb;color:#fff;font-weight:600}',
  '@media (max-width:640px){',
  '.wrap{padding:20px 14px 40px}',
  '.card{padding:16px}',
  '.hero{padding:20px 8px}',
  '.btn-download{display:block;width:100%;box-sizing:border-box;padding:14px 0;text-align:center;font-size:16px}',
  'table,thead,tbody,tr,th,td{display:block}',
  'thead{position:absolute;left:-9999px;top:auto}',
  'tr{background:#fff;border:1px solid #e3e7ee;border-radius:10px;margin-bottom:12px;padding:10px 12px;box-sizing:border-box}',
  'td{border:none;padding:6px 0}',
  'td::before{content:attr(data-label);display:inline-block;min-width:64px;color:#57606a;font-weight:600;font-size:12px;vertical-align:top}',
  '.dl-btn{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:8px 16px;box-sizing:border-box}',
  '.btn-copy{padding:8px 14px;min-height:38px}',
  '}',
  '.btn-download,.dl-btn,.btn-copy,.plat-tab{touch-action:manipulation;-webkit-tap-highlight-color:transparent}'
].join('\n');

function dlChrome(title, sub, current, body) {
  return '<!DOCTYPE html>'
    + '<html lang="zh-CN"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<title>' + esc(title) + '</title>'
    + '<style>' + DL_CSS + '</style></head><body><div class="wrap">'
    + dlTabsHtml(current)
    + '<h1>' + esc(title) + '</h1>'
    + '<p class="sub">' + sub + '</p>'
    + body
    + '<p class="foot">Qbao · 华东师范大学 · 本页由服务器动态渲染，与网页端「设置 → 下载中心」信息同源</p>'
    + '<script>'
    + 'function copySha(btn){'
    + '  var v=btn.getAttribute("data-copy")||"";'
    + '  var done=function(){btn.textContent="已复制";setTimeout(function(){btn.textContent="复制"},1200);};'
    + '  if(navigator.clipboard&&navigator.clipboard.writeText){'
    + '    navigator.clipboard.writeText(v).then(done,function(){fallbackCopy(v,done);});'
    + '  }else{fallbackCopy(v,done);}'
    + '}'
    + 'function fallbackCopy(v,done){'
    + '  var ta=document.createElement("textarea");ta.value=v;document.body.appendChild(ta);ta.select();'
    + '  try{document.execCommand("copy");done();}catch(e){}'
    + '  document.body.removeChild(ta);'
    + '}'
    + '</script>'
    + '</div></body></html>';
}

// —— 手机端页（android / ios，与桌面端同源 manifest 的 platforms 段） ——
function mobileDlPage(platform, releases) {
  const isIos = platform === 'ios';
  const label = isIos ? 'iOS' : 'Android';
  const stable = releases.filter(function (r) { return r.channel !== 'beta'; });
  const betas = releases.filter(function (r) { return r.channel === 'beta'; });
  const top = stable.find(function (r) { return !r.retracted; }) || stable[0] || null;
  const dlPath = '/api/v1/apps/download?platform=' + platform + '&file=';
  const rows = stable.map(function (r, i) { return mobileReleaseRow(dlPath, r, i === 0 && !r.retracted); }).join('\n');
  const betaCard = betas.length
    ? '<div class="card"><h2>Qbao 内测版（' + label + '）<span class="badge badge-beta">Beta</span></h2>'
      + '<p class="sub">内测版连接独立的内测环境（与正式版数据互不相通），用于提前体验新功能与反馈问题；应用标识与正式版不同，可与正式版共存安装。日常使用请选择正式版。</p>'
      + '<table><tr><th>版本</th><th>状态</th><th>大小</th><th>更新日期</th><th>操作</th></tr>'
      + betas.map(function (r, i) { return mobileBetaRow(dlPath, r, i === 0); }).join('\n')
      + '</table></div>'
    : '';
  const emptyNote = top ? '' : isIos
    ? '<div class="empty-note"><b>iOS 安装包尚未发布。</b>iOS 包需在 macOS 上使用 Xcode + Apple Developer 账号签名后分发（TestFlight / 企业签名）。发布就绪后本页会直接提供下载与 SHA256。当前 iPhone / iPad 用户可先用 Safari 打开本站，通过「分享 → 添加到主屏幕」获得全屏 App 入口；账号数据与网页版 / 桌面版 / Android 版云端同步。</div>'
    : '<div class="empty-note">Android 安装包尚未发布，请稍后再来。发布后本页将直接提供 APK 下载与 SHA256 校验值。</div>';
  const hero = top
    ? '<div class="hero"><div class="hero-ver">Qbao ' + label + ' 版 <b>' + esc(top.version) + '</b> <span class="badge badge-stable">稳定版</span></div>'
        + '<div class="hero-meta">' + formatBytes(top.sizeBytes) + ' · 更新于 ' + formatDate(top.releaseDate) + (isIos ? '' : ' · Android 5.1+') + '</div>'
        + '<a class="btn-download" href="' + dlPath + encodeURIComponent(top.fileName) + '">立即下载</a>'
        + '<div class="hero-sha">SHA256：<code class="sha">' + esc(top.sha256) + '</code>'
        + ' <button class="btn-copy" data-copy="' + esc(top.sha256) + '" onclick="copySha(this)">复制</button></div></div>'
    : '<div class="hero"><div class="hero-ver">' + label + ' 版安装包暂未发布</div></div>';
  const history = stable.length
    ? '<div class="card"><h2>历史版本（覆盖安装保留数据）</h2>'
        + '<table><tr><th>版本</th><th>状态</th><th>大小</th><th>更新日期</th><th>操作</th></tr>' + rows + '</table></div>'
    : '';
  const guide = isIos
    ? '<div class="card"><h2>iOS 安装说明（发布后）</h2><ol>'
        + '<li>点击「立即下载」获取 .ipa（需已在 Apple 侧完成签名）；</li>'
        + '<li>未上架 App Store 前，需通过 TestFlight 或企业证书信任安装；</li>'
        + '<li>账号数据与网页版 / 桌面版 / Android 版云端同步。</li></ol></div>'
    : '<div class="card"><h2>Android 安装说明</h2><ol>'
        + '<li>手机浏览器打开本页点击「立即下载」，下载 .apk（Android 5.1 及以上）；</li>'
        + '<li>安装时如提示「未知来源」，请允许本次安装；</li>'
        + '<li>覆盖安装不影响数据；账号数据与网页版 / 桌面版 / iOS 版云端同步。</li></ol></div>';
  const body = emptyNote + hero + betaCard + history + guide
    + '<div class="card"><h2>其他平台</h2><ol>'
    + '<li><a href="/dl">Windows 桌面版下载</a>（独立窗口 + 自动更新）</li>'
    + (isIos ? '<li><a href="/dl?platform=android">Android 版下载</a>（APK，本机直装）</li>' : '<li><a href="/dl?platform=ios">iOS 版下载</a>（.ipa 待 macOS 签名发布；iPhone/iPad 可先用 Safari「添加到主屏幕」）</li>')
    + '</ol></div>';
  return dlChrome('Qbao ' + label + ' 版下载', '由本站服务器直接分发（中国大陆镜像）。与网页版账号数据云端同步，多端一致。', platform, body);
}

function mobileBetaRow(dlPath, r, isNewest) {
  const badge = isNewest ? '<span class="badge badge-beta">内测最新</span>' : '<span class="badge badge-beta">内测版</span>';
  const notes = (r.releaseNotes && r.releaseNotes.length) ? '<div class="row-sha">' + r.releaseNotes.map(esc).join('；') + '</div>' : '';
  return '<tr>'
    + '<td data-label="版本"><b>' + esc(r.version) + '</b>' + badge + '</td>'
    + '<td data-label="状态">可用（内测）</td>'
    + '<td data-label="大小">' + formatBytes(r.sizeBytes) + '</td>'
    + '<td data-label="更新日期">' + formatDate(r.releaseDate) + '</td>'
    + '<td data-label="操作"><a class="dl-btn" href="' + dlPath + encodeURIComponent(r.fileName) + '">下载</a>'
    + '<div class="row-sha">SHA256<br><code class="sha">' + esc(r.sha256) + '</code>'
    + ' <button class="btn-copy" data-copy="' + esc(r.sha256) + '" onclick="copySha(this)">复制</button></div>'
    + notes + '</td></tr>';
}

function mobileReleaseRow(dlPath, r, isTop) {
  const statusBadge = r.retracted
    ? '<span class="badge badge-gone">已撤回</span>'
    : isTop ? '<span class="badge badge-stable">当前最新</span>'
    : r.channel === 'beta' ? '<span class="badge badge-beta">内测版</span>'
    : '<span class="badge badge-old">旧版</span>';
  const action = r.retracted
    ? '<span style="color:#8c959f;font-size:12px">已下架</span>'
    : '<a class="dl-btn" href="' + dlPath + encodeURIComponent(r.fileName) + '">下载</a>';
  const retractNote = r.retracted ? '<div class="row-sha">撤回原因：' + esc(r.retracted.reason || '') + '</div>' : '';
  const notes = (r.releaseNotes && r.releaseNotes.length) ? '<div class="row-sha">' + r.releaseNotes.map(esc).join('；') + '</div>' : '';
  return '<tr>'
    + '<td data-label="版本"><b>' + esc(r.version) + '</b>' + statusBadge + retractNote + '</td>'
    + '<td data-label="状态">' + (r.retracted ? '已下架' : '可用') + '</td>'
    + '<td data-label="大小">' + formatBytes(r.sizeBytes) + '</td>'
    + '<td data-label="更新日期">' + formatDate(r.releaseDate) + '</td>'
    + '<td data-label="操作">' + action
    + '<div class="row-sha">SHA256<br><code class="sha">' + esc(r.sha256) + '</code>'
    + ' <button class="btn-copy" data-copy="' + esc(r.sha256) + '" onclick="copySha(this)">复制</button></div>'
    + notes + '</td>'
    + '</tr>';
}
