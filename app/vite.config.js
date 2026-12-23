import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { viteSingleFile } from 'vite-plugin-singlefile'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

// 生产 CSP 在构建结束后按最终内联脚本内容计算哈希，不放 script-src
// 'unsafe-inline'。开发模式为了 Vite HMR 放宽，仅用于本机开发服务器。
const CSP_PLACEHOLDER = '__QBAO_CSP__'

function qbaoCspPlugin() {
  let outDir = ''
  return {
    name: 'qbao-csp',
    configResolved(config) {
      outDir = config.build.outDir
    },
    transformIndexHtml(html, ctx) {
      if (!ctx || !ctx.server) return html
      return html.replace(CSP_PLACEHOLDER,
        "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; " +
        "img-src 'self' data: blob: http: https:; font-src 'self' data:; connect-src 'self' ws: http: https:; " +
        "media-src 'self' data: blob:; object-src 'none'; base-uri 'self'; form-action 'self'")
    },
    closeBundle() {
      if (!outDir) return
      const file = path.join(outDir, 'index.html')
      if (!fs.existsSync(file)) return
      let html = fs.readFileSync(file, 'utf8')
      if (!html.includes(CSP_PLACEHOLDER)) throw new Error('CSP 占位符缺失，拒绝产出未加固的前端')
      const hashes = []
      const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
      let m
      while ((m = re.exec(html)) !== null) {
        if (/\bsrc\s*=/i.test(m[1])) continue
        const digest = crypto.createHash('sha256').update(m[2], 'utf8').digest('base64')
        hashes.push("'sha256-" + digest + "'")
      }
      const scriptSrc = ["'self'"].concat(hashes).join(' ')
      const csp = [
        "default-src 'self'",
        'script-src ' + scriptSrc,
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob: http: https:",
        "font-src 'self' data:",
        "connect-src 'self'",
        "media-src 'self' data: blob:",
        "worker-src 'self' blob:",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'"
      ].join('; ')
      html = html.replace(CSP_PLACEHOLDER, csp)
      fs.writeFileSync(file, html)
    }
  }
}

// 桌面端“内容更新”清单：记录当前前端构建的全部文件、大小与 SHA-256。
// 清单随 app/dist 一起发布；桌面端只在 shellVersion（桌面壳版本）一致时应用，
// 从而允许同一桌面版本内只更新界面内容，而无需重新安装。
function qbaoContentManifestPlugin() {
  let root = ''
  let outDir = ''
  return {
    name: 'qbao-content-manifest',
    configResolved(config) {
      root = config.root
      outDir = path.resolve(config.root, config.build.outDir)
    },
    closeBundle() {
      if (!outDir) return
      const indexFile = path.join(outDir, 'index.html')
      if (!fs.existsSync(indexFile)) return
      const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
      const files = []
      const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name)
          if (entry.isDirectory()) { walk(full); continue }
          if (!entry.isFile()) continue
          const rel = path.relative(outDir, full).split(path.sep).join('/')
          if (rel === 'content-manifest.json') continue
          const buf = fs.readFileSync(full)
          files.push({
            path: rel,
            size: buf.length,
            sha256: crypto.createHash('sha256').update(buf).digest('hex')
          })
        }
      }
      walk(outDir)
      files.sort((a, b) => a.path.localeCompare(b.path))
      if (files.length === 0 || files.length > 400) throw new Error('内容更新清单文件数量异常：' + files.length)
      const seed = files.map((f) => f.path + '\0' + f.size + '\0' + f.sha256).join('\n')
      const manifest = {
        schemaVersion: 1,
        shellVersion: pkg.version,
        contentVersion: crypto.createHash('sha256').update(seed).digest('hex'),
        files
      }
      fs.writeFileSync(path.join(outDir, 'content-manifest.json'), JSON.stringify(manifest, null, 2))
      console.log('[qbao-content-manifest] ' + manifest.contentVersion.slice(0, 16) + ' · ' + files.length + ' 个文件 · shell ' + manifest.shellVersion)
    }
  }
}

// Qbao 前端构建配置
// - base './'：产物全相对路径
// - singlefile：JS/CSS 内联进 index.html；生产 CSP 使用构建期脚本哈希
// - KaTeX 位于 public/vendor/katex，保持外部经典脚本，不做内联（避免字体 data-URI 膨胀）
export default defineConfig({
  base: './',
  plugins: [vue(), viteSingleFile({ deleteInlinedFiles: true }), qbaoCspPlugin(), qbaoContentManifestPlugin()],
  build: {
    target: 'chrome105',
    cssCodeSplit: false,
    reportCompressedSize: false,
    outDir: 'dist'
  },
  server: {
    port: 5173,
    strictPort: false
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.js']
  }
})
