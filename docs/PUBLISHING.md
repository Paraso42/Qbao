# 桌面端发布手册（PUBLISHING）

> v1.0 · v3.35 起生效 · 配套：docs/DEVELOPMENT_FLOW.md（流程唯一事实源）、docs/DEPLOY.md（部署）。
> 本文档取代 log.md 中的「搬包」人工步骤：**一切安装包入库/强制门槛/撤回操作都通过 scripts/publish-installer.js 完成**。

## 1. 概述

```
GitHub Release（云端归档，CI 构建）
        │  固定流程：签名直链下载 → digest 核对 → 暂存目录
        ▼
scripts/publish-installer.js add --channel stable|beta
        │  三重校验（size/sha256/sha512）→ 原子写 manifest.json（.bak 滚动备份）→ 可选剪枝
        ▼
服务器 downloads/ ← 桌面端 updater（generic feed）与下载页 /dl、网页设置同步呈现
```

- 服务器**永不直连 GitHub**；每次 Release 后由发布者走「签名直链」通道人工搬运（见 §3）。
- downloads/ 位于 repo 根（QBAO_DESKTOP_DIR），部署清理脚本不会触碰。

> ⚠️ **最容易漏的一步（2026-09-17 v3.37.7 实际漏过一次）**：**Release 成功 ≠ 用户能看到更新**。
> 桌面端的自动更新、设置页「下载中心」、`/dl` 落地页**全部只认 `downloads/manifest.json`**，
> GitHub Release 只是云端归档。只做 ⑩（推 tag → CI 出包 → 核对三资产）而不做 ⑪（`add` 入库），
> 客户端就会一直显示「已是最新」。30 秒自检：`curl -s https://<host>/api/v1/desktop/latest`。
>
> 更新 feed（`/api/v1/desktop/update/<channel>/latest.yml`）由服务器按 manifest 中该渠道最新的**未撤回**版本实时生成，不依赖渠道目录里的静态 `latest.yml`；撤回后 feed 会立即回退，无需再手工重写静态 latest.yml。

## 2. 渠道与版本纪律（与 DEVELOPMENT_FLOW.md §3A 一致）

| 项 | 测试版（beta） | 稳定版（stable） |
|---|---|---|
| 版本号 | X.Y.Z-beta.N（构建时 extraMetadata 覆盖，**不改跟踪文件/不推 tag**） | X.Y.Z（三端对齐） |
| 出口 | 本地 electron-builder 构建 → add --channel beta | 验收通过 → tag vX.Y.Z → CI Release → add --channel stable |
| 强制更新 | 永不（工具+服务端双重拒绝 required） | 仅显式 promote --required |
| 用户面 | 测试者设置 updateChannel=beta 订阅 | 默认渠道 |

硬约束（工具强制）：
- `add --channel stable` 拒绝 prerelease 版本号；重复版本需 --force。
- `promote` 仅允许 stable 渠道、且只能作用于**当前最新可用版本**；--required 必须低于 --version。
- `retract` 仅允许 stable；自动清除该版本的 required（防升级死循环）；文件保留在磁盘待人工清理。

## 3. 发布固定流程（Release 后执行）

### 3.1 下载 Release 资产（签名直链通道）
```bash
# 1) api.github.com 取资产元信息与签名直链（api.github.com 国内可达；github.com 直连不稳定）
TAG=v3.35.0
ASSET_JSON=$(curl -s -H "Accept: application/vnd.github+json" \
  "https://api.github.com/repos/Paraso42/Qbao/releases/tags/$TAG")
EXE_URL=$(echo "$ASSET_JSON" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);const a=j.assets.find(x=>/^Qbao-Setup-.*\.exe$/.test(x.name));console.log(a.browser_download_url)})")
DIGEST=$(echo "$ASSET_JSON" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);const a=j.assets.find(x=>/^Qbao-Setup-.*\.exe$/.test(x.name));console.log(a.digest)})")

# 2) 本机下载（release-assets CDN 国内可达）
curl -sL -o Qbao-Setup-$TAG.exe "$EXE_URL"
BM_URL=$(echo "$ASSET_JSON" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);const a=j.assets.find(x=>/\.blockmap$/.test(x.name));console.log(a.browser_download_url)})")
curl -sL -o Qbao-Setup-$TAG.exe.blockmap "$BM_URL"
YML_URL=$(echo "$ASSET_JSON" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);const a=j.assets.find(x=>x.name==='latest.yml');console.log(a.browser_download_url)})")
curl -sL -o latest.yml "$YML_URL"

# 3) digest 核对（GitHub 官方 sha256 摘要，必须与本地一致）
node scripts/publish-installer.js verify --file Qbao-Setup-$TAG.exe --sha256 "${DIGEST#sha256:}"
```
> 说明：release-assets.githubusercontent.com 的签名直链有效期约 30–60 分钟，请在 Release 发布后尽快执行。

### 3.2 入库（服务器或本机指定 --root）
```bash
mkdir -p /tmp/stage && cp Qbao-Setup-$TAG.exe Qbao-Setup-$TAG.exe.blockmap latest.yml /tmp/stage/
node scripts/publish-installer.js add --dir /tmp/stage --channel stable \
  --notes "版本说明（可选）" --prune --keep 3
node scripts/publish-installer.js ls
```

### 3.3 公网验证（必须）
```bash
# manifest 返回新版本；/update/stable/latest.yml 200；/dl 展示新版本
curl -s https://<host>/api/v1/desktop/manifest | grep -F "v$TAG" ; curl -s "https://<host>/api/v1/desktop/manifest" | grep -F "$TAG"
curl -sI https://<host>/api/v1/desktop/update/stable/latest.yml | grep -i "200 OK"
curl -s "https://<host>/api/v1/desktop/download?file=Qbao-Setup-$TAG.exe" -o /tmp/verify.exe
node scripts/publish-installer.js verify --file /tmp/verify.exe --sha256 "${DIGEST#sha256:}"   # MATCH 才算完成
```
> 全部通过后，网页端设置「桌面端」与 /dl 自动呈现新版本（manifest 驱动，无需发版）。

## 4. 强制更新（promote）与撤回（retract）

### 4.1 promote（触发器白名单：API 破坏性变更 / 安全漏洞 / 数据迁移）
```bash
node scripts/publish-installer.js promote --channel stable --version 3.35.0 --required 3.34.0
```
- 效果：低于 3.34.0 的客户端自动更新被阻断为强制（仅 stable 渠道）；下载列表对 < 3.34.0 标注「已停止服务」。
- 决策原则：**不是每个新版本都 promote**；默认 required=null，普通更新永远用户确认。

### 4.2 retract（稳定版出现恶性 bug 的熔断）
```bash
node scripts/publish-installer.js retract --channel stable --version 3.35.0 --reason "启动闪退，请安装 3.34.2 或等待修复版"
```
- 自动行为：manifest 标 retracted + 下载端点 410 + /dl 显示撤回横幅 + 更新 feed 从 manifest 实时回退到上一可用版本 + latest 回退上一可用版本 + 清除该版本 required + 已装用户桌面端弹「当前版本已被撤回」引导打开下载页。
- **判定语义（R 系列修正，务必理解）**：桌面端的撤回弹窗**只认明确写在 manifest 里的 `retracted` 字段**。
  早前实现是「在清单里找不到当前版本 → 视为被撤回」，而发布工具按留存策略只保留最近若干版本
  （`--prune`/`add` 默认 `keep=3`），于是**落后 3 个版本以上的老用户会被误报「已被撤回」并看到强制阻断弹窗**。
  现已改为：只有该版本确实存在且带 `retracted` 标记才算撤回；版本不在清单里（被剪枝 / 非公开内测包）一律**不弹窗、不阻断**。
- 用户自救不依赖 retract：任何用户在桌面端「历史版本」/网页版本历史/ /dl 均可自行下载旧版覆盖安装（不丢数据）。
- 修复流程：修复版先走 beta 验证 → 用户验收 → 新稳定版 Release → add --channel stable。

## 5. 回滚

| 场景 | 操作 |
|---|---|
| manifest 损坏 | 恢复 downloads/manifest.json.bak（滚动备份，每次发布前自动生成） |
| 误 promote | retract 该版本（自动清除 required）或重新 promote 调整门槛 |
| 误 retract | 手动编辑 manifest.json 移除 retracted 标记后保存（工具不提供 unretract，避免误操作） |
| 磁盘文件错误 | verify/ls 排查；多余文件由 add --prune 按留存策略剪枝 |

## 6. 常见故障判定表

| 现象 | 判定 | 处理 |
|---|---|---|
| add 报「latest.yml 与安装包不一致」 | 错包/篡改/双包 | 重新从 Release 下载资产，勿用 --force 跳过 |
| add 报「stable 渠道禁止 prerelease」 | 版本号带 -beta 误入 stable | 改发 beta 渠道，或验收后去掉后缀重发 |
| promote 报「只允许作用于最新可用版本」 | 已有更新版本发布 | 先评估新版本是否需要门槛 |
| 下载返回 410 | 版本被 retract | 下载页已引导回退版本 |
| 桌面端弹「当前版本已被撤回」 | 用户装了被撤回版本 | 打开下载页/历史版本重装其他版本 |
| /update/stable/latest.yml 404 | 该渠道 manifest 中没有可用的未撤回版本（或服务器尚未部署按 manifest 生成 feed 的版本） | 检查 manifest 与服务器版本；静态 latest.yml 不再作为更新源 |
| 老用户桌面端弹「已被撤回」（该版本并未 retract） | 版本已被留存策略剪枝，旧逻辑把「不在清单」当成「被撤回」（R 系列已修） | 升级到修复后的客户端；服务端无需改动，剪枝是正常行为 |
| 桌面端「检查更新」说已是最新、设置页/ `/dl` 仍是旧版本 | **漏做 ⑪ 搬包入库**：Release 有了但 `downloads/manifest.json` 没更新（manifest 才是分发事实源） | 按 §3 执行 `add` + §3.3 公网验证；`curl -s https://<host>/api/v1/desktop/latest` 应返回新版本 |

## 7. 测试版（beta）构建

```bash
# 不改任何跟踪文件；版本号由构建时覆盖（产物：Qbao-Setup-X.Y.Z-beta.N.exe + blockmap，
# electron-builder 可能把更新元数据命名为 latest-beta.yml 或 beta.yml，以实际输出为准）
npx electron-builder --win nsis --publish never --config.extraMetadata.version=3.35.0-beta.1
# 暂存目录内把该 yml 复制/改名为 latest.yml 后入库（beta 渠道目录固定使用 latest.yml）
node scripts/publish-installer.js add --dir <stage> --channel beta [--prune]
```
- 测试者订阅方式：desktop/config.local.json 或用户设置写入 `updateChannel: beta`。
- 测试版不推 tag、不发 CHANGELOG、不进发布记录（仅记录测试结论）。

> 术语澄清：本节「beta」指**安装包试验渠道**；「L1 内测环境」（服务器数据隔离：独立库/端口/静态目录）见 docs/ENVIRONMENTS.md。两者正交可组合：桌面测试包 + 应用内「服务器地址」指向内测域名，即在隔离环境里测试真实安装形态。


## 8. 手机端发布（Android / iOS · v3.38 起）

> **网页更新不需要出新安装包**：Android/iOS 壳直接加载主站，只改 `app/` 的界面、文案与交互会随主站发布实时生效；只有壳/原生能力变化才重新出包并入库。Android 发布前请确认生成配置指向正式站，勿把内测配置带入正式包。
>
> 与桌面端共用同一份 `downloads/manifest.json`（schemaVersion 2 起含 `platforms{android,ios}`）。
> 入库工具：**scripts/publish-mobile.js**（零依赖；add/retract/ls/verify；写入前滚动备份 manifest.json.bak）。
> 渠道纪律：默认 **stable**（拒绝 prerelease/required，重复需 --force）；**--channel beta** 用于内测版（允许 X.Y.Z-beta.N 版本号，记录 channel=beta，下载页/下载中心单列「内测版（可选）」，正式版默认入口不受影响）。

### 8.1 Android：构建
```bash
# 壳工程在 mobile/（Capacitor 6）：加载现网主站，包名 com.qbao.app，应用名 Qbao
cd mobile
npx cap sync android                                        # 正式版必做：生成配置恢复为 https://questionbox.cn
cd android && gradlew.bat assembleRelease                  # Windows
# 或 ./gradlew assembleRelease                              # macOS/Linux
# 产物：mobile/android/app/build/outputs/apk/release/app-release.apk（release 签名，keystore 见 mobile/README.md）
# 内测版壳（已落地）：./scripts/build-beta-apk.ps1 -BetaNum 1  →  .tmp/beta-apk/Qbao-Android-<基础版本>-beta.N.apk
#   入库：node scripts/publish-mobile.js add --platform android --dir .tmp/beta-apk --channel beta --root <downloads>
#   用户入口：下载页 /dl 与下载中心 Android 区「内测版（可选）」（自选安装，见 docs/ENVIRONMENTS.md §7.1）
# 版本号：android/app/build.gradle → versionCode / versionName（与清单版本一致，如 1.0.0）
```

### 8.2 入库
```bash
mkdir -p /tmp/mstage && cp app-release.apk /tmp/mstage/Qbao-Android-1.0.0.apk
node scripts/publish-mobile.js add --platform android --dir /tmp/mstage --notes "手机端首发" [--root ./downloads]
node scripts/publish-mobile.js ls
```

### 8.3 iOS
- 需 **macOS + Xcode + Apple Developer 账号**签名出包（TestFlight 内测 / 企业签名分发）。
- 产物命名 `Qbao-iOS-X.Y.Z.ipa` 后执行 `publish-mobile.js add --platform ios`；未发布前，
  下载中心 iOS 卡片与 /dl?platform=ios 自动显示「尚未发布」引导（Safari 添加到主屏幕）。

### 8.4 公网验证（必须）
```bash
curl -s "https://<host>/api/v1/apps/manifest?platform=android"          # 含新版本
curl -sI "https://<host>/api/v1/apps/download?platform=android&file=Qbao-Android-1.0.0.apk"   # 200
curl -s "https://<host>/dl?platform=android"                             # 落地页 Android 视图
```

### 8.5 撤回/回滚
```bash
node scripts/publish-mobile.js retract --platform android --version 1.0.0 --reason "原因"   # 下载端点 410
# 误操作：手动编辑 manifest.json 移除 retracted 标记（工具不提供 unretract）
```

> 分发入口：网页端设置页「桌面端」已升级为「**下载中心**」（Windows/Android/iOS 三端卡片，
> 按访问设备 UA 自动高亮「本机」）；落地页 /dl 同构（?platform=android|ios，UA 自动跳转）。

## 9. 桌面内容更新（免安装，v3.39 起；v3.43 起带独立版本号并手动应用）

适用于只改 `app/` 前端、且不依赖新桌面壳能力的小更新（文案、样式、交互、纯前端逻辑）。
**不改 server / desktop 代码、不构建安装包、不推 tag、不走 Release。**

v3.43 起，纯界面更新也递增用户可见的版本号，但只 bump `app/package.json` 的 `version`：
`version` 是界面内容版本（如 3.43.1、3.43.2…），`desktopShellVersion` 是桌面壳兼容基准
（如 3.43.0，只有重新出安装包时才调整）。`app/package-lock.json` 根版本同步更新；
不需要改 server/desktop 的版本。

```powershell
# 1) 更新 app/package.json 的 version（例如从 3.43.0 → 3.43.1；desktopShellVersion 保持 3.43.0），
#    同步 app/package-lock.json 根版本，并在 app/src/data/updateHistory.js 顶部新增同版本记录
# 2) 本地验证
cd app; npm test; npm run lint; npm run build
# dist/content-manifest.json 自动生成 version / shellVersion / title / releasedAt / changes
cd ..; node --test desktop/test/content-update.test.js

# 3) 验收后发布到目标环境（beta / prod）
./scripts/stage.ps1 -Env beta -Mode app
./scripts/stage.ps1 -Env prod -Mode app
```

- 静态产物中的 `content-manifest.json` 必须与 `index.html` 一起发布；桌面端从 API 根推导静态根
  （`https://host/api/v1` → `https://host/`），在启动后及每 6 小时检查清单。
- 下载内容先写 userData 临时目录，逐文件校验大小/SHA-256、入口 CSP、壳版本后原子写入；
  **下载并校验成功后立即刷新当前窗口生效，不重启 Electron**；失败、离线或服务器切换时保留/
  回退当前可用内容（最终回退安装包内嵌前端）。安装包内嵌清单参与“已是最新”比较。
- 后台自动检查只提示可用，不自动下载。用户可在「设置 → 桌面端 → 软件更新」点「检查更新」
  （同时检查安装包与界面内容）或「检查内容」；发现内容更新后显示说明，可选择「下载并应用」
  或「暂不」。「暂不」只停止该版本的后台提醒，设置里的可更新入口和下载按钮仍然保留。
- 判断是否更新以界面 `version` 为准，只有严格高于当前内容版本才会提示；同版本或旧版本
  （例如 CDN/服务器回滚到旧清单）不会触发更新或降级。每次纯界面发布都必须递增 patch。
- 「下载并应用」固定用户刚确认的 `contentVersion`。如果服务器在检查后、下载前又换了包，
  下载会被拒绝并自动重新检查，展示新版本说明让用户重新确认。
- 每个可见版本都要在 `app/src/data/updateHistory.js` 顶部记录标题、日期、类型（`installer` /
  `content`）和分组说明；设置里的「更新记录」读取同一份数据，安装包清单的 `title` 与
  `changes` 也由同版本记录生成。
- 发布后用 `curl` 确认清单为 `application/json` 且 `shellVersion` 匹配当前安装包，并在 Windows
  桌面端验证“检查 → 下载并应用 → 界面刷新且版本号变化，无需重装、无需重启客户端”。
  服务器只提供清单而没有内容文件时不会激活。
- 必须走安装包的情况：改 `server/`（API/数据库/计费）、改 `desktop/` 壳或 preload/IPC、前端
  需要新的桌面能力。v3.43.0 首次引入“带版本号、手动下载并应用”的桌面能力，因此该版本需要
  完整安装包；此后的同一桌面壳版本内，纯前端更新都可直接使用本流程。
