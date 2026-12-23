# Qbao 许可与第三方声明（Licensing）

> **文档定位**：本文说明 Qbao 当前版本的许可范围与第三方组件边界。
> 许可证正文见仓库根 [LICENSE](../LICENSE)。
> 相关：[README 许可证章节](../README.md#许可证) · [CONTRIBUTING.md](../CONTRIBUTING.md) · [SECURITY.md](../SECURITY.md)

## 1. 一句话概括

**Qbao 自研代码采用 MIT License；仓库内第三方组件与 npm 依赖保留其各自许可证。
使用、修改、再分发与商用均无需向作者另行申请。**

## 2. Qbao 自研代码（MIT）

以下范围由 **MIT License** 覆盖（SPDX：`MIT`）：

| 路径 | 内容 |
|---|---|
| `app/` | 前端 SPA 源码 |
| `server/` | Node.js 后端：路由、鉴权、AI Provider 适配、服务层、SQL 迁移 |
| `desktop/` | Electron 桌面壳（main / preload / updater） |
| `mobile/` | Capacitor 手机壳工程 |
| `scripts/`、`tools/` | 部署与维护工具链 |
| `docs/`、根目录文档 | 项目文档（架构 / 部署 / 流程 / 本文件） |

在遵守 MIT License 的前提下，你可以：

- 用于个人、教育、研究或商业用途；
- 复制、修改、合并、发布、分发、再许可；
- 将 Qbao 集成进自己的产品或服务（包括闭源与 SaaS 形态）。

唯一需要在分发时保留的是：**版权声明与许可声明**（`LICENSE` 及源码中的版权声明），
并附带 MIT 的免责声明。许可证不提供任何担保，作者不对使用后果负责。

## 3. 第三方组件（保留各自许可）

以下内容不受 Qbao 的 MIT 声明重新许可，其使用条件以各自上游许可为准：

| 路径 | 组件 | 上游 | 许可 |
|---|---|---|---|
| `app/public/vendor/katex/` | KaTeX 0.16.9（数学公式渲染） | KaTeX/KaTeX | MIT |
| `package.json` 声明的依赖 | Vue、Pinia、Vite、Express、PostgreSQL 客户端等 | 各自项目 | 以各包声明为准（MIT / Apache-2.0 / ISC 等） |
| `server` devDependency | @electric-sql/pglite（嵌入式 PostgreSQL，仅测试使用） | electric-sql/pglite | Apache-2.0 |
| `mobile/` 中 CAP 生成的工程文件 | Capacitor | ionic-team/capacitor | MIT |

- 分发时请遵守各依赖的许可证要求（保留 NOTICE 与许可证文本等）。
- 如引入新的第三方代码或素材，请在 PR 中说明来源与许可证，并确保与 MIT 兼容。
- 原「游戏空间」相关代码、静态资源与 `party/werewolf` 联机服务已于 2026-12-18 整体移除；
  当前仓库不包含这些组件。旧版本副本中的第三方组件仍按当时随附的许可处理。

## 4. 贡献者须知

提交 Issue / PR / 补丁 / 代码片段 / 文档即表示你同意以 MIT License 提供该贡献，并确认：

- 你拥有提交该贡献的权利，且其中不包含无权许可的第三方代码、素材或专利内容；
- 你的贡献将按本项目的 MIT License 发布；
- 若贡献包含第三方代码，请一并说明其来源与许可证，并确保与本项目兼容。

详见 [CONTRIBUTING.md](../CONTRIBUTING.md)。

## 5. 许可证变更历史与既有副本

| 生效范围 | 许可证 |
|---|---|
| 至 commit `09c35bc`（2026-09-10）及此前版本 | MIT License |
| 2026-09-11 至 2026-12-17 的版本 | PolyForm Noncommercial License 1.0.0 |
| 2026-12-18 起（含之后版本） | MIT License |

说明：

- 旧版本已按当时的许可证分发，已取得的副本继续按该版本随附的许可证使用；
- MIT 期间取得的副本，其授权不因中间的非商业声明而失效；
- 本次改版只适用于之后的版本。

## 6. 修订记录

- 2026-09-11 初版：项目由 MIT 改为 PolyForm Noncommercial 1.0.0（非商业），并列出第三方组件边界。
- 2026-12-18：彻底移除游戏功能与相关第三方组件后，项目改回 MIT License；
  本文件更新为「自研代码 MIT + 第三方组件各自许可」。
