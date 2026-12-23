# 部署指南

> 面向运维与自托管用户。**本文所有地址一律使用占位符**：{DOMAIN}/{BETA_HOST} 域名、{HK_IP} 服务器 IP、
> {HOST_ROOT} 部署父目录、{PROD_ROOT}/{BETA_ROOT} 两套部署根、{BACKUP_DIR} 备份目录
> （真实值只在本机 gitignored 的 `local/ENV.md`），请勿将真实服务器信息写入本仓库。
> （{ORIGIN_IP} 随大陆源站退役已废弃，不应再出现。）

## 1. 拓扑（2026-09-10 全量迁港后 · 单机直出）

```text
用户 ──HTTPS──> Cloudflare（{DOMAIN} 走代理）或 DNS 直连（{BETA_HOST} 仅解析）
        │
        ▼
单台服务器 {HK_IP} · Caddy（TLS 终结 / Let's Encrypt 自动证书 / gzip）
        ├─ 静态本地直出 + SPA 兜底
        │    {DOMAIN}    → root {PROD_ROOT}/app    静态 7 天
        │    {BETA_HOST} → root {BETA_ROOT}/app    不缓存
        ├─ /api /uploads /avatars /dl → 127.0.0.1:3000（生产）/ :3100（内测）
        ├─ /download → 302 → /api/v1/desktop/download
        └─ PostgreSQL 14（127.0.0.1:5432）：库 qbao / qbao_beta（同一集群两本账）
```

> 原「大陆源站 + 香港边缘网关」两层结构已废弃：大陆机房会拦截未单列备案的 Host，
> 迁港后香港主机直接就是源站，**不再需要 nginx、回源 Host 改写、`X-Qbao-Route` 路由头或出口 IP 白名单**。
> 机制原理见 docs/ARCHITECTURE.md §2（含 Caddy 实际路由配置），内测环境概念见 docs/ENVIRONMENTS.md。

## 2. 环境要求

- Node.js ≥ 20.9（头像处理依赖 sharp 0.35；线上实测 v26.x）、PostgreSQL ≥ 13（线上 14）、Caddy 2（自动 HTTPS；自托管可用任意反向代理）。
- 域名 + 可公网校验的 DNS（Caddy 走 ACME HTTP-01 自动签发证书）。
- **内核 TCP 拥塞控制必须是 BBR（v3.37.6，实测差 12~21 倍，缺了它图片就是「发不动也打不开」）**：

  ```bash
  # /etc/modules-load.d/qbao-net.conf
  tcp_bbr
  sch_fq
  # /etc/sysctl.d/99-qbao-net.conf
  net.core.default_qdisc=fq
  net.ipv4.tcp_congestion_control=bbr
  ```
  `sysctl --system` 后确认 `sysctl net.ipv4.tcp_congestion_control` = `bbr`、`tc qdisc show dev eth0` 首行是 `fq`。
  原理：本机在境外、用户在国内，跨境链路有丢包；默认的 cubic 把丢包一律当拥塞，单条 TCP 流实测只有
  **10.6 KB/s**，而 BBR 按带宽×RTT 建模，同样一条流跑到 **126.9 KB/s**。浏览器对一个源只开一条
  HTTP/2 连接，所有图片共享这一条流 —— 所以这个内核参数直接决定聊天图片的可用性。

## 3. 后端部署

> 本项目线上实例**不使用 PM2**：以 systemd 单元运行（qbao-api / qbao-api-beta，
> 模板 server/deploy/qbao-api.service，见 §4B 与 docs/ARCHITECTURE.md §3.1）。以下为自托管最小部署写法。

```bash
# 1) 获取代码（注意：历史已重写，需全新克隆）
git clone git@github.com:Paraso42/Qbao.git {PROD_ROOT}

# 2) 初始化数据库
sudo -u postgres psql -c "CREATE DATABASE qbao"
sudo -u postgres psql -d qbao -f {PROD_ROOT}/server/init.sql
# 历史/新增迁移（T17 版本化：schema_migrations 追踪，只执行未应用项）
cd {PROD_ROOT}/server && npm ci --omit=dev && node scripts/run_migration.js
# 升级后自检（建议每次部署都跑）：编号缺口提示 +「已应用但仓库无文件」的幽灵版本告警
node scripts/run_migration.js --verify
#   --list 只列状态（--verify 亦会打印该清单）；两者都只读，不改库

# 3) 配置环境变量
cd {PROD_ROOT}/server
cp .env.example .env   # 必填：PGPASSWORD、QBAO_MASTER_KEY；按需填各 AI Key
chmod 600 .env
openssl rand -hex 32   # 生成 QBAO_MASTER_KEY（≥32 字节；未配置会拒绝启动）

# 4) 安装并启动
npm ci --omit=dev
npm start              # 生产请改用 systemd 单元（见 §4B.2 第 5 步），不要挂在前台
```

## 4. 前端部署（Caddy 静态直出）

前端为 Vue+Vite 构建产物：`cd app && npm ci && npm run build` 后发布 `app/dist/`
（singlefile：index.html + vendor/，CI 亦会构建并冒烟校验 CSP）。
> 线上实例把构建产物解包发布为独立静态目录 {PROD_ROOT}/app（Caddy `root` 直接指向该目录，见 §1/§4B）；
> 下列示例以仓库内 app/dist 为自托管最小写法。Caddyfile 示例：

```caddyfile
{DOMAIN} {
        encode gzip

        @static { not path /api /api/* /uploads/* /avatars/* /dl /dl/* /download }
        route @static {
                root * {PROD_ROOT}/app/dist   # 线上实例 = {PROD_ROOT}/app（解包目录）
                header {
                        Content-Security-Policy "frame-ancestors 'none'"
                        X-Content-Type-Options "nosniff"
                        Referrer-Policy "strict-origin-when-cross-origin"
                        Permissions-Policy "camera=(), microphone=(), geolocation=()"
                }
                try_files {path} {path}/ /index.html
                file_server
        }

        @dyn path /api/* /api /uploads/* /avatars/* /dl/* /dl
        route @dyn {
                reverse_proxy 127.0.0.1:3000 {
                        header_up Host {host}
                        header_up X-Real-IP {remote_host}
                }
        }

        @assets path *.js *.css *.png *.jpg *.jpeg *.gif *.ico *.svg *.woff *.woff2
        header @assets Cache-Control "public, max-age=604800"
}
```

> 要点：`@static` 的 `not path` 列表必须与 `@dyn` 的列表**严格互补**——漏掉某个动态前缀，
> 该路径就会被静态兜底吞掉（返回 index.html 而不是 API 响应）。
> 改配置后先 `caddy validate --config /etc/caddy/Caddyfile` 再 `systemctl reload caddy`。

### 4.1 账号安全与前端加载注意事项

- **运行环境**：后端与头像处理需要 Node.js ≥ 20.9（sharp 0.35）；先升级 Node，再执行下面的迁移。
- **升级必做**：执行 `node scripts/run_migration.js` 应用 `023_security_sessions.sql`；在 `.env` 填入
  `QBAO_MASTER_KEY`（`openssl rand -hex 32`，至少 32 字节）。缺少该键时后端会拒绝启动。
- **结构化题库迁移（v3.44）**：上线新服务端前必须执行 024（`node scripts/run_migration.js` 自动应用）创建
  `user_account_state` / `user_bank_questions` / `user_bank_rounds` / `user_bank_meta`。迁移只建表，
  旧 `user_data.state_json` 在账号首次访问新接口时懒迁移，旧表保留。
  新客户端走 `/api/v1/account` + `/api/v1/bank`，旧客户端仍走 `/api/v1/data`；两套接口**不互相桥接**，
  混用期间旧端的题库修改不会出现在新端，反之亦然。切换前请先备份数据库，在内测完成一次真实账号迁移与多端冒烟。
  配额可用 `BANK_MAX_*` 环境变量覆盖（默认 10 万题 / 64 MiB / 单题 512 KiB，详见 [BANK.md](BANK.md)）；
  不要用 `BANK_MAX_BYTES` 低于现有数据后期待新客户端还能写入——超限时只有纯删除批次会被放行。
- **旧登录态会失效**：新版本使用数据库中的可撤销会话，不再签发 JWT。升级后所有客户端都需要重新登录。
- **CORS**：网页同源访问不需要额外配置；桌面端新版本固定使用 `qbao-app://app`，已内置放行。
  `CORS_ORIGIN` 只填写额外允许的来源（逗号分隔）。旧桌面端以 `file://` 加载时来源是 `null`，
  迁移期间若尚未强制更新完，可临时设置 `QBAO_ALLOW_LEGACY_NULL_ORIGIN=1`；全部升级后删除该配置。
- **CSP**：前端构建会在 `index.html` 中写入基于最终内联脚本的哈希并禁止 `script-src 'unsafe-inline'`。
  反向代理不得重写或剥离该 meta；上面 Caddy 示例额外下发的 `frame-ancestors 'none'` 必须保留在响应头，
  因为该指令在 meta 中无效。不要手工把 `unsafe-inline` 加回 script-src。
- **桌面端资源**：打包版通过受控的 `qbao-app://app` 标准协议加载静态产物，不再使用 `file://`；
  入口页的 CSP 由主进程按用户配置的 API 服务器动态收紧 `connect-src`。
- **HTTPS**：媒体票据随 URL 传递，必须全程 HTTPS；日志系统不应记录查询串或 Authorization 头。

## 4B. 内测环境（beta）部署 —— 双环境纪律

> 内测环境与生产**同服务器、同代码、不同目录/进程/数据库/域名**：静态 {BETA_ROOT}/app、API :3100、
> 库 qbao_beta、域名 {BETA_HOST}。所有测试动作只允许发生在内测环境；生产库禁止测试写入。
> 流程纪律见 docs/DEVELOPMENT_FLOW.md（§3、§7），概念与内测入口见 docs/ENVIRONMENTS.md，
> 链路机制见 docs/ARCHITECTURE.md §2。

### 4B.1 目标布局（占位符，真实值见 local/ENV.md）

| 层 | 入口 | 静态根 | API | 数据库 | 缓存 |
|---|---|---|---|---|---|
| L2 生产 | https://{DOMAIN} | {PROD_ROOT}/app | :3000（qbao-api） | qbao | 静态 7 天 |
| L1 内测 | https://{BETA_HOST} | {BETA_ROOT}/app | :3100（qbao-api-beta） | qbao_beta | 不缓存 |

### 4B.2 一次性初始化

```bash
# 1) 目录与代码（部署侧非 git 检出；日常同步走 scripts/stage.ps1 -Env beta，首次可手工铺底）
mkdir -p {BETA_ROOT}/server {BETA_ROOT}/app {BETA_ROOT}/downloads {BETA_ROOT}/uploads

# 2) 建库（同一 PostgreSQL 集群，独立账本；<db_user> 为实际 PG 属主，见 local/ENV.md）
sudo -u postgres createdb -O <db_user> qbao_beta

# 3) 内测环境变量（.env）
cp -n {PROD_ROOT}/server/.env {BETA_ROOT}/server/.env   # 或从 .env.example 起
#   必改：PORT=3100、PGDATABASE=qbao_beta、QBAO_MASTER_KEY=新随机值（openssl rand -hex 32）、CORS_ORIGIN=https://{BETA_HOST}
#   AI Key 留空；chmod 600 .env
#   内测网全员管理员：追加 AUTO_ADMIN=1（注册即 admin，仅内测可开；生产严禁）

# 4) Schema 初始化 —— 以生产库 schema-only 克隆（勿用仓库 init.sql：线上生产库与基线已漂移，克隆保证一致）
pg_dump --schema-only -U <db_user> -d qbao | sudo -u postgres psql -d qbao_beta
pg_dump -U <db_user> -d qbao -t schema_migrations --data-only | sudo -u postgres psql -d qbao_beta
#   再执行剩余迁移：cd {BETA_ROOT}/server && node scripts/run_migration.js（读本目录 .env → qbao_beta）

# 5) systemd 单元（以 server/deploy/qbao-api.service 为模板另存 qbao-api-beta.service）
#    WorkingDirectory={BETA_ROOT}/server，ExecStart=node server.js
systemctl daemon-reload && systemctl enable --now qbao-api-beta
curl -s http://127.0.0.1:3100/api/v1/health

# 6) 静态首灌与后续同步：scripts/stage.ps1 -Env beta -Mode app（构建产物 → {BETA_ROOT}/app）
#    Caddy 只需新增/确认 {BETA_HOST} site 块（见 4B.3），不需要改动生产块
```

### 4B.3 Caddy 双环境路由（两个 site 块）

> 环境由**访问哪个域名**唯一决定：`{DOMAIN}` 块指向生产静态根与 :3000，`{BETA_HOST}` 块指向内测静态根与 :3100。
> 两块的 route 结构完全相同，仅 `root`、`reverse_proxy` 端口与 `Cache-Control` 三处不同。
> 完整示例（含 `/download` 短链）见 docs/ARCHITECTURE.md §2.4。

```caddyfile
{BETA_HOST} {
        encode gzip

        @static { not path /api /api/* /uploads/* /avatars/* /dl /dl/* /download }
        route @static {
                root * {BETA_ROOT}/app
                try_files {path} {path}/ /index.html
                file_server
        }

        @dyn path /api/* /api /uploads/* /avatars/* /dl/* /dl
        route @dyn { reverse_proxy 127.0.0.1:3100 { header_up Host {host} } }

        @assets path *.js *.css *.png *.jpg *.jpeg *.gif *.ico *.svg *.woff *.woff2
        header @assets Cache-Control "no-cache, no-store, must-revalidate"
}
```

> DNS：{BETA_HOST} 在 Cloudflare 建 A 记录指向 {HK_IP} 并设为**仅 DNS（灰云）**，Caddy 才能走标准 ACME 校验；
> {DOMAIN} 走 Cloudflare 代理（橙云）。改动后必须：先备份 `/etc/caddy/Caddyfile`
> （`Caddyfile.bak_<日期>`），再 `caddy validate` + `systemctl reload caddy`。

### 4B.4 部署 / 冒烟 / 清理

```bash
# 部署（同步代码/静态 → 内测目录 → 迁移 → 重启），流程见 docs/DEVELOPMENT_FLOW.md §⑥
scripts/stage.ps1 -Env beta -Mode all          # 或手工 tgz+scp（同 §8 流程，目标改 beta 目录）
systemctl restart qbao-api-beta

# 冒烟：只读巡检（scripts/qa/smoke-stage.ps1 -Env beta）+ 健康检查
curl -s https://{BETA_HOST}/api/v1/health

# 内测库清理重建（允许随时执行，不影响生产；重建后需重开 AUTO_ADMIN 测试账号）
sudo -u postgres dropdb qbao_beta
sudo -u postgres createdb -O <db_user> qbao_beta
#   再按 4B.2 第 4 步重新做 schema-only 克隆 + run_migration.js，然后 restart qbao-api-beta + 冒烟
```

### 4B.5 内存预案（单机小内存共用时）

1. 内测实例不开 AI 任务（服务端预留 `SKIP_AI_WORKER=1` 环境变量支持）；AI Key 留空自然不消费额度。
2. 观察 RSS：`systemctl status qbao-api-beta` / `ps -o rss,cmd -p <pid>`。
3. 最坏回退：内测仅保留静态目录（页面/UI 可测），API 暂共享生产 :3000 —— 放弃「先于生产测新代码」能力，恢复即移除。

### 4B.6 重启与优雅停机

进程对 `SIGTERM`/`SIGINT` 有处理（`server/src/lib/gracefulShutdown.js`，R10）：停止领取新任务 → 停止接收新连接
→ 等待在途 AI 任务与请求收尾 → 关闭连接池 → 退出。
因此 `systemctl restart`（默认发 SIGTERM）不会硬切正在进行的 AI 出题任务。

- 宽限期默认 **15s**，与单元模板的 `TimeoutStopSec=15` 对齐；任务普遍较长时可调大环境变量
  `QBAO_SHUTDOWN_GRACE_MS`（毫秒），并同时把 `TimeoutStopSec` 调到不小于该值（否则 systemd 会 SIGKILL）。
- 停机日志形如 `[shutdown] 收到 SIGTERM，开始优雅停机（宽限 15000ms）` → `[shutdown] 已停止`；
  若出现「宽限期已到，仍有未完成的工作」，说明有任务超过宽限期，考虑调大该值。
- 第二次信号（再按一次 Ctrl-C / `systemctl kill -s TERM`）会**立即退出**，用于卡住时的逃生。

### 4B.7 纪律要点（与 DEVELOPMENT_FLOW §7 红线一致）

- 迁移与发布顺序固定：**L1 先、L2 后**；两库 schema_migrations 各自记账，任意一边失败可单独重试（迁移幂等）。
- 测试账号只建在 qbao_beta；生产保持金丝雀账号只读巡检。

## 5. 上传目录

**所有上传统一在 `<仓库根>/uploads/`**（T16 已收敛，AI 临时文件与其余通道同根）：

| 目录 | 用途 |
|------|------|
| `uploads/pool/` | 共享文件池（AI 出题资料，生产数据，**必须备份**） |
| `uploads/chat/` | 聊天附件 |
| `uploads/issues/` | 反馈图片 |
| `uploads/avatars/` | 头像 |

非 root 运行（推荐，见 §3.5）时，用 `server/deploy/prepare_dirs.sh` 初始化属主：
```bash
sudo bash server/deploy/prepare_dirs.sh {PROD_ROOT}
```

### 5.1 聊天媒体治理（v3.37.7 起，运维要点）

`uploads/chat/` **不是长期存储**，四道闸门（详见 docs/ARCHITECTURE.md §2.6）会持续回收它：

| 现象 | 含义 | 运维动作 |
|---|---|---|
| 日志 `[chat-media] 回收完成：孤儿 N，过期 N，残留 N，释放 NMB` | 每小时一次的正常回收 | 无需干预（残留=迁移前遗留的无台账文件，按 180 天保留期清） |
| 日志 `[chat-media] 台账表不可用（可能尚未执行 020 迁移）` | 新代码先上线、迁移没跑 | 立即 `node scripts/run_migration.js`；期间上传仍可用（降级） |
| 用户报「聊天文件存储已满（上限 500MB）」 | 该账号留存总量到顶 | 让用户删大文件；180 天前的附件会自动释放 |
| 用户报「下载流量已超出限制」 | 该 IP 10 分钟内下载超 1GB | 正常浏览到不了，多半是脚本重放；必要时调 `MEDIA_DOWNLOAD_BYTES_PER_10MIN` |

> **两个下载计数器在进程内存里**（`lib/mediaLimits.js`）：单实例部署下正确；**若将来加第二个 API 实例，
> 必须改成 Redis/PG 共享计数**，否则限额会按实例数翻倍。
> 所有阈值集中在 `server/src/config/files.js`（`CHAT_*` / `MEDIA_*`），改完重启生效。

## 6. HTTPS

线上链路：TLS 由服务器上的 **Caddy 就地终结**并自动续期（Let's Encrypt / ACME HTTP-01，`{DOMAIN}` 与 `{BETA_HOST}` 各一张）；
`{DOMAIN}` 另经 Cloudflare 代理（用户侧先经 CF 边缘证书，CF ↔ 服务器回源使用 Caddy 的正式证书）。
80 端口仅用于 ACME 校验与跳转。改 Caddyfile 后 `caddy validate` + `systemctl reload caddy`。

自托管用户若要换用 nginx/certbot，按常规签发即可：
```bash
sudo certbot --nginx -d your.domain.com
```

### 6.1 单点自愈与「整站 521 / 库不可用」排查（2026-10-26 事故后必读）

这台单机内存只有 890MB，**OOM killer 是常客**（2026-10-25/26 两天内杀掉过 PostgreSQL、Caddy、狼人杀、marbles、eduwork-relay；其中游戏相关服务已于 2026-12-18 下线，此处保留历史记录）。
要命的是 `caddy.service`（Caddy 官方 apt 包）与 `postgresql@14-main.service`（发行版包）**单元里都没有 `Restart=`**
（systemd 默认 `no`），`OOMPolicy` 也是默认 `stop` —— 被杀一次就永久停摆，没有任何自愈：

| 时间（CST） | 被杀对象 | 用户看到的现象 | 实际停摆 |
|---|---|---|---|
| 2026-10-25 19:55 | PostgreSQL 14 | `/api/v1/health` → **503** `{"db":"disconnected"}`，登录/聊天/出题全废 | **22 小时** |
| 2026-10-26 13:19 | Caddy | 整站（含桌面端更新源）Cloudflare **521**；桌面端「检查更新」直接抛 521 | **4 小时 45 分** |
| 2026-10-26 10:01 / 10:09 | 狼人杀、node | 单功能短暂中断 | < 3 秒（业务单元本来就是 `Restart=always`） |

**两道防线（安装源就在仓库里）**：

```bash
# 1) 单元自愈：Restart=always + OOMPolicy=continue（被杀后 2 秒内自己起来）
sudo mkdir -p /etc/systemd/system/caddy.service.d /etc/systemd/system/postgresql@14-main.service.d
sudo cp server/deploy/caddy-resilience.conf      /etc/systemd/system/caddy.service.d/10-resilience.conf
sudo cp server/deploy/postgresql-resilience.conf /etc/systemd/system/postgresql@14-main.service.d/10-resilience.conf
sudo systemctl daemon-reload

# 2) 端口探活兜底：每分钟查 443 与 pg_isready，不在就拉起
#    （兜住「单元 active 却没监听」以及 PG 的 `-` 前缀把启动失败吞掉这两种形态）
sudo cp server/deploy/qbao-watchdog.sh   /usr/local/bin/ && sudo chmod 755 /usr/local/bin/qbao-watchdog.sh
sudo cp server/deploy/qbao-watchdog.cron /etc/cron.d/qbao-watchdog
```

维护窗口要暂停看门狗：`touch /etc/qbao-watchdog.disabled`（恢复时删除该文件）。日志 `/var/log/qbao-watchdog.log`。

**症状 → 病灶对照**（三者响应头都带 `server: cloudflare`，但完全不是一回事）：

| 现象 | 含义 | 一条命令确认 |
|---|---|---|
| **521**（响应头 `cfOrigin; dur=0`） | CF 连不上源站 —— **Caddy 没在 443 上监听** | `systemctl status caddy; ss -lnt \| grep 443` |
| **502** | Caddy 活着，但它反代的 :3000 Node 不应答 | `systemctl status qbao-api; curl -s localhost:3000/api/v1/health` |
| **503** + `{"db":"disconnected"}` | API 活着，**PostgreSQL 挂了** | `pg_isready -h 127.0.0.1; pg_lsclusters` |
| `latest.yml` 上的 **404 / 410** | 服务器正常，是发布没入库（与 521 无关） | 见 docs/PUBLISHING.md 故障表 |

> 客户端把 `521` 原样抛给用户是「边缘层故障」的语言；排障时**先看状态码再看响应体**，
> 别把 521（边缘→源站不通）、502（源站内部代理不通）、503（应用自报不健康）混成一句「服务器崩了」。

### 6.2 OOM / 硬杀之后的库校验（脏崩溃必跑一次）

判据：只要 PG **不是**走受控重启（`systemctl restart` / `pg_ctlcluster ... restart`，会做 shutdown checkpoint），
而是被 OOM killer、`kill -9`、断电、宿主机重置打断的，恢复后就属于**崩溃恢复（crash recovery）**启动。
WAL redo 只保证逻辑上能回到一致点，**不校验堆页/索引内部一致性，也不清点停摆期间的写入**。
2026-10-25 19:55 那次 OOM 正是这一类：停摆 22 小时，10-26 傍晚 `pg_ctlcluster 14 main start` 冷启动，redo done。

**先对齐三条口径**（复盘、汇报、交接时最容易写错的地方）：

| 常见写法 | 事实 |
|---|---|
| 「qbao-api 也被 OOM 杀了」 | **没有**。PG 挂掉的那 22 小时里 API 一直活着，全程回 **503** `{"db":"disconnected"}`（API 若也死了会是 502 或连接拒绝，见上表）。同窗口的 OOM 受害者是 PostgreSQL / Caddy / 狼人杀 / marbles / eduwork-relay |
| 「虽然有 systemd 拉起」 | 对 PG **不成立**，而且这正是根因：`postgresql@14-main` 的 `Restart=` 是默认 `no`、`OOMPolicy=stop`，被杀一次就永久停摆。`Restart=on-failure` + 看门狗是**事后**才装的（见 §6.1 两道防线）。具备秒级自愈的只有业务单元（`qbao-api` 等 `Restart=always`） |
| 「现在 active，所以没事」 | `active` 只说明进程在跑，不说明库是好的；反过来也一样 —— 权威是 `pg_lsclusters` 的 status + `pg_isready`，不是 `systemctl is-active` |

**校验清单**（只读 + 临时表回滚，不改数据；{BACKUP_DIR} 见 §7）：

```bash
# 1) 现状 + 自愈是否真的落地（Restart 应显示 on-failure，而非 no）
systemctl is-active postgresql@14-main; systemctl show postgresql@14-main -p Restart,NRestarts; pg_lsclusters

# 2) 崩溃恢复痕迹 + 校验和是否可用
sudo -u postgres psql -Atc "select pg_is_in_recovery(), current_setting('data_checksums')"
sudo journalctl -u postgresql@14-main --since "2026-10-25 19:00" | grep -iE "redo|recovery|panic|corrupt"

# 3) 物理层：堆与索引一致性（需 postgresql-contrib 的 amcheck）
sudo -u postgres pg_amcheck --all --heapallindexed --parent-check --progress

# 4) 逻辑层：以真实写路径跑一遍再回滚
sudo -u postgres psql -d qbao -c "begin; create temp table _t(x int primary key); insert into _t values (1); update _t set x=2; select * from _t; rollback;"

# 5) 业务层：关键表量级 + 时间断面（对齐事故前最后一次写入的期望）
sudo -u postgres psql -d qbao -c "select 'users',count(*),max(created_at) from users union all select 'chat_messages',count(*),max(created_at) from chat_messages"

# 6) 备份链：停摆窗口那段 dump（0 字节也过 gzip -t，所以看字节数而非只看能不能解压）
ls -l {BACKUP_DIR}/qbao_2026-10-2*.sql.gz
```

**通过标准**：

| 步骤 | 通过的样子 | 不通过怎么办 |
|---|---|---|
| 1 | `active` + `online`，`Restart=on-failure` | `Restart=no` ⇒ 防线没装，回到 §6.1 装 |
| 2 | 有 `redo done`，无 `PANIC` / `invalid page` / `corrupt` | 出现 corrupt ⇒ 先停写、按 §7 取最近可用 dump 评估重放 |
| 3 | 无输出、退出码 0 | 报索引条目缺失 ⇒ `REINDEX` 该索引后复查 |
| 4 | 打印 `2` | 写路径失败 ⇒ 查磁盘满 / 权限（`chat_messages` 属主仍是 `postgres`，见 §3 排查口径） |
| 5 | `max(created_at)` 不早于事故前最后写入，22 小时空洞有业务解释 | 断面倒退或断层无解释 ⇒ 对 10-25 的 dump 做差异比对 |
| 6 | 每日 dump 字节数正常、无空洞 | 有空洞 ⇒ 记录在案，恢复时以更早的 dump 为基线 |

**三个坑**：

- `data_checksums` 为 `off` 时 `pg_checksums --check` 用不了（只能在停机时全库跑，且要求 initdb 时开了 `-k`）；此时物理层只能靠 `pg_amcheck` + 业务对账。
- `pg_dump ... | gzip >` 在 pg_dump 失败时留下的是**合法但空的 gzip**（`gzip -t` 照样通过、cron 不报错）：这就是停摆 22 小时留下的备份静默空洞。要么看字节数，要么改用 `set -o pipefail` / `pg_dump -f` 后再压缩。
- `pg_amcheck --all` 会扫全库堆与索引（迁港时双库约 128MB，分钟级），但吃 I/O —— 别和每日 04:00 备份、构建/发布窗口叠加。

## 7. 备份

服务器以 cron 每日 04:00 自动备份双库（保留 30 天）：
```bash
# /etc/cron.d/qbao-backup —— 生产 + 内测两本账一并 dump
pg_dump -U qbao qbao      | gzip > {BACKUP_DIR}/qbao_$(date +\%F).sql.gz
pg_dump -U qbao qbao_beta | gzip > {BACKUP_DIR}/qbao_beta_$(date +\%F).sql.gz
# 上传文件（可另行每日）
rsync -a {PROD_ROOT}/uploads/ {BACKUP_DIR}/uploads/
```

> **恢复没有"回滚到源站"这条路**：大陆源站已于 2026-09-10 退役清理（Qbao 零残留），
> 恢复只能走 HK 的每日 dump，或本机 gitignored 的 `local/backups/`（迁港时点快照 + 源站退役归档）。

## 8. 升级流程

1. `git pull`（首次从旧历史切换必须先重新克隆）。
2. 执行迁移：`cd server && node scripts/run_migration.js`（schema_migrations 自动跳过已应用项；旧库手工迁移过可先 `--mark-applied`）。
3. `cd server && npm ci --omit=dev`（依赖有变化时）。
4. `sudo bash server/deploy/prepare_dirs.sh {PROD_ROOT}`（目录属主修正）后重启服务。
5. 前端为 Vue+Vite 构建产物：`cd app && npm ci && npm run build` 后，用 `app/dist/` 覆盖式发布到 Caddy 静态根（{PROD_ROOT}/app），必要时刷新浏览器缓存。

## 8.5 服务器重建（灾难恢复）

香港主机若需重建（服务与数据库同机，这是唯一线上主机）：

1. 重装基础环境：Node.js ≥ 20.9、PostgreSQL ≥ 13、**Caddy 2**、swap（小内存主机建议 1G）。
   **并重放 §2 的 BBR 内核参数**（`/etc/sysctl.d/99-qbao-net.conf` 与 `/etc/modules-load.d/qbao-net.conf`）——
   漏掉这一步不会报任何错，但跨境单流吞吐会掉到 1/12，表现为「图片发得极慢、打开聊天极慢」。
2. 按 §3–4 完成建库与部署（init.sql + `run_migration.js`）。
3. **恢复数据库**：取最近一份 `{BACKUP_DIR}/qbao_*.sql.gz`（或本机 `local/backups/pre-hk-migration/`）导入；内测库同理。
4. 还原上传文件与 `downloads/` 分发储藏室（manifest.json 是发布事实源，务必一并恢复）。
5. 重建 Caddyfile（两个 site 块，见 §4/§4B.3）并 `systemctl enable --now caddy`。
6. 拉起 systemd：`systemctl enable --now qbao-api qbao-api-beta`；ufw 规则重放（放行 22/80/443，deny 3000/3100）。
   **同时必装 §6.1 的两道自愈**（Caddy / PostgreSQL 的 `Restart=` 补丁 + 看门狗）——漏装的话，一次 OOM 就是一次长时间停机。
7. 验证：`https://{DOMAIN}/api/v1/health` 与 `https://{BETA_HOST}/api/v1/health` 均返回 ok，且 DB 连接正常。

### 桌面版分发（v3.35 · 自托管更新源 + 统一下载站）

桌面端更新、下载完全由本站服务器提供（**不依赖 GitHub**；GitHub 仅作 CI 与发布归档，服务器永不直连 GitHub）。

1. **储藏室目录结构**（QBAO_DESKTOP_DIR，默认 `<repo>/downloads`，位于 server/ 之外，发布清理脚本不触碰）：

```
downloads/
  manifest.json            # 唯一事实源（scripts/publish-installer.js 生成，服务器只读）
  manifest.json.bak        # 每次发布前的滚动备份（回滚依据）
  stable/latest.yml  Qbao-Setup-<v>.exe  Qbao-Setup-<v>.exe.blockmap
  beta/latest.yml   ...
```

2. **公开端点**（全部无鉴权、支持断点续传 / GET 自动支持 HEAD）：
   - `/api/v1/desktop/manifest?channel=stable|beta` — 版本清单（latest 在前，含 required/retracted/stopped）
   - `/api/v1/desktop/latest` — 最新稳定版元信息（旧版兼容，字段不变）
   - `/api/v1/desktop/download?file=<fileName>` — 任意留存版本精确下载（缺省=最新稳定版；retracted → 410）
   - `/api/v1/desktop/update/<channel>/latest.yml` 与 `<file>` — 桌面端 electron-updater generic feed（exe/blockmap）
   - `/api/v1/desktop/stats` — 下载统计（版本×日聚合，无 PII）
   - `/dl` — 公开下载落地页（中国大陆镜像站点，服务端动态渲染）
   - `/download` — 短链 302 → /api/v1/desktop/download

3. **Caddy 侧**（`/api` 反代已覆盖全部 API 端点，只需短链）：

```caddyfile
route /download { redir * /api/v1/desktop/download 302 }
```

   > 大文件下载（85MB+ 安装包）在 Caddy 的 `reverse_proxy` 下按流式转发，无 nginx 那样的
   > `proxy_read_timeout` 默认 60s 限制；若前面另加了 CDN/代理，注意放宽其读超时。

4. **数据库迁移**：`013_desktop_download_stats.sql`（下载统计表；`run_migration.js` 自动应用）。
5. **发布安装包**：见 `docs/PUBLISHING.md`（scripts/publish-installer.js：add/promote/retract/verify/ls）。

### 防火墙端口矩阵（线上实例现状）

| 端口 | 协议 | 用途 | 开放范围 |
|------|------|------|----------|
| 22 | TCP | SSH 管理 | 公网（密钥登录，密码登录已禁用） |
| 80 | TCP | Caddy：ACME 校验 + HTTPS 跳转 | 公网 |
| 443 | TCP | Caddy：HTTPS 主入口 | 公网 |
| 443 | UDP | Caddy：HTTP/3（QUIC） | 公网 |
| 3000 | TCP | Node 后端（生产） | **永不对外**（ufw 显式 deny，仅 127.0.0.1） |
| 3100 | TCP | Node 后端（内测） | **永不对外**（ufw 显式 deny，仅 127.0.0.1） |
| 5432 | TCP | PostgreSQL | **永不对外**（仅 localhost） |

> 自托管若走「内网 VPN 模式」，可只对 VPN 网段开放 80/443，后端与数据库端口规则不变。

## 9. 安全清单

- 修改数据库默认口令；`.env` 权限 600，`QBAO_MASTER_KEY` 使用强随机值（`openssl rand -hex 32`）。
- 已应用 `023_security_sessions.sql`；升级前的旧 JWT 立即失效，所有客户端需重新登录。下线该版本前保留
  `JWT_SECRET` 仅用于回滚，不能配置在缺少 `QBAO_MASTER_KEY` 的新进程上。
- CORS：网页同源和 `qbao-app://app` 无需配置；`CORS_ORIGIN` 仅列额外可信来源。过渡结束立即移除
  `QBAO_ALLOW_LEGACY_NULL_ORIGIN=1`。
- 前端生产构建不得含 `script-src 'unsafe-inline'`；Caddy/反向代理保留构建生成的 CSP meta，并以响应头补
  `frame-ancestors 'none'` 与 `X-Content-Type-Options: nosniff`。
- 防火墙仅开放 22/80/443（含 443/udp），并显式 deny 3000/3100；数据库仅 localhost。
- SSH：禁用密码登录，仅密钥；如需更严可把 `PermitRootLogin` 从 `yes` 改为 `prohibit-password`。
- AI API Key 由用户在前端自行配置，服务端不留存（`x-ai-api-key` 请求头透传）。
- 管理员引导：首个注册用户且用户名在 `ADMIN_USERNAMES` 环境变量中时自动成为 admin（server/.env.example 有说明）。
- 双环境权限模型：内测可开 `AUTO_ADMIN=1`（注册即管理员，仅内测）；生产严禁开启。管理员不可被其他管理员封禁/改密/改角色（服务端强制 403，客户端界面同步收敛），角色变更仅后台脚本（见 docs/ARCHITECTURE.md §4.2）。
- 备份互导只含业务数据，不携带账号属性（封禁/角色），见 docs/ARCHITECTURE.md §4.2 与 docs/ENVIRONMENTS.md §5.
- 已知技术债：API 进程以 root 运行，改进方向见 docs/ARCHITECTURE.md §9（降权为专用低权用户）。
- 定期 `npm audit` 检查依赖漏洞；CI 已含 gitleaks 密钥扫描与产物冒烟。