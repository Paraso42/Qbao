# Qbao 结构化题库与独立同步（v3.38）

> 解决的问题：旧版把 `chapters[*].questions / userAnswers / quizSets` 全放在 `user_data.state_json` 一行 JSONB 里。
> 题目在题面池和每个答题轮次里各存一份，一次答题/一个答案变更都会触发整包全量 PUT。
> 题库超过 2000 题后，单行 JSONB、同步流量和本地大对象序列化一起变成瓶颈。
>
> 本方案把题库从账号状态中拆出：题目只存一行，轮次只存 `qid` 引用，读写改为分页/增量，
> 删除走墓碑，容量有配额，客户端仍保留完整本地缓存用于离线答题。

## 1. 数据模型

建表迁移：[`server/sql/024_user_bank.sql`](../server/sql/024_user_bank.sql)。

| 表 | 作用 | 关键字段 |
|---|---|---|
| `user_account_state` | 非题库账号状态（科目/章节元数据、设置、历史、考卷等） | `user_id`、`state_json`、`rev` |
| `user_bank_questions` | 题目，一道题一行 | `qid`、`chapter_id`、`sort_order`、`payload`、`answer`、`version`、`deleted_at` |
| `user_bank_rounds` | 答题轮次 | `rid`、`question_ids`（qid 数组）、`user_answers`、`current_idx`、`meta`、`version`、`deleted_at` |
| `user_bank_meta` | 每账号题库版本与初始化标记 | `rev`、`initialized_at` |

- `qid`/`rid` 是客户端生成的稳定 ID（`q_...` / `r_...`），首次迁移由服务端生成后回传。
- 删除题目/轮次不物理删行，而是写入 `deleted_at` 和新的 `version`；增量接口返回墓碑。
- `user_data` 保留供旧客户端继续读写；服务端不删除旧表。

## 2. 接口

前缀 `/api/v1`，全部需要登录。

| 方法与路径 | 作用 |
|---|---|
| `GET /account`、`GET /account/rev`、`PUT /account` | 账号状态，带 `rev` 乐观锁；请求体中出现题面/答案/轮次/导入备份字段，或流式任务持有 quizSet 引用时返回 `422 BANK_FIELDS_IN_ACCOUNT`；读取时也会防御性剥离这些字段 |
| `GET /bank/overview` | 版本、分章题量/轮次、容量用量、配额 |
| `GET /bank/changes?since=<rev>&limit=<n>` | 指定版本之后的题目/轮次变更（含墓碑） |
| `GET /bank/chapters/:chapterId/questions?limit=<n>&cursor=<opaque>` | 按 `sort_order,id` 键集分页读取题目 |
| `GET /bank/chapters/:chapterId/rounds?limit=<n>&cursor=<opaque>` | 按 `sort_order,id` 键集分页读取轮次 |
| `POST /bank/sync` | 批量增量写入，`{ baseRev, ops }` |

### 2.1 写入操作

`POST /bank/sync` 的 `ops` 支持：

- `question.upsert`：`qid/chapterId/payload`，可选 `answer`；带 `answer` 时覆盖答案。
- `question.answer`：只改某题答案；题目不存在（或已墓碑）返回 422。
- `question.delete`：写墓碑，并从该题所在的所有轮次引用中移除；轮次清空时一并墓碑。
- `round.upsert`：`rid/chapterId/questionIds/userAnswers/currentIdx/meta`。
- `round.delete`：写墓碑并清空数组字段。

`baseRev` 必须等于服务端当前题库版本；不等返回 `409` 和 `current.rev`。客户端拉增量、按字段合并后重试，不会整库覆盖。

### 2.2 分页与全量恢复

- 题目/轮次分页使用不透明游标，内部为 `[sort_order, id]`，删除不会让后续页漂移。
- 单页除条数上限外还有 `maxPageBytes` 上限；响应放不下时不会截断单个条目。
- `changes` 在变更条数超过上限或序列化大小超过 `maxPageBytes` 时返回 `{ reset: true }`，客户端转为分页全量读取。

## 3. 配额与容量

服务端配置：[`server/src/config/bank.js`](../server/src/config/bank.js)。

| 环境变量 | 默认值 | 含义 |
|---|---|---|
| `BANK_MAX_QUESTIONS` | 100000 | 账号题目数上限 |
| `BANK_MAX_BYTES` | 64 MiB | 题面 + 答案 + 轮次引用/答案/元数据的合计上限 |
| `BANK_MAX_QUESTION_BYTES` | 512 KiB | 单题正文（序列化后）上限 |
| `BANK_MAX_ROUND_QUESTIONS` | 5000 | 单轮题目数上限 |
| `BANK_MAX_ROUNDS` | 50000 | 账号轮次数上限 |
| `BANK_MAX_BATCH_OPS` | 500 | 单次 sync 操作数上限 |
| `BANK_MAX_PAGE_BYTES` | 8 MiB | 单页/单次 change 的响应体上限 |

超过容量返回 `422 BANK_QUOTA_EXCEEDED`（附 `usage` 与 `limits`）。**纯删除批次（所有 op 都是 delete）即使历史数据已超配额也允许提交**，避免“超限后任何同步都失败、永远无法删回限额”的死锁。迁移出来的旧数据不因超配额而被拒绝迁入。

## 4. 客户端同步

实现：[`app/src/services/bankModel.js`](../app/src/services/bankModel.js)、[`app/src/services/bankSync.js`](../app/src/services/bankSync.js)、[`app/src/services/sync.js`](../app/src/services/sync.js)。

### 4.1 两套独立同步

- `/account`：只同步非题库状态；推送前 `stripBankForAccount()` 剔除章节的 `questions/userAnswers/quizSets/importBackups`，以及进行中的流式 AI 任务里指向 quizSet 的 `streamSetRef`；合并后把本地的 `streamSetRef` 重新挂回，避免流式答题中断。
- `/bank`：题库与轮次增量同步。
- 账号 409 也只合并账号字段，并重新挂回本地题库，不再用云端空题库覆盖本地题目。
- 账号状态的合并是实体并集，但章节/科目删除额外写入 `deletedChapterIds` / `deletedSubjectIds` 墓碑：删除端记录，合并时取两侧墓碑并集，移除实体及科目中的 `chapterIds` 引用，必要时回退 `currentSubjectId` / `currentChapterId`。题库内容本身仍由 `bankSync` 合并。
- 本地章节/科目删除后，如果题库因此变空，会走“明确清空”通道；题库删除由 `bankSync` 上传墓碑。

### 4.2 基线、差异与冲突

- 每账号在 IndexedDB 保存题库基线 `bank_base_v1`（每道题的内容/答案哈希、每个轮次的哈希、`rev`）。
- 本地相对基线做差异：题目内容/答案分开判断，轮次整体判断。
- 上传批次最多 200 个 op **且**不超过 8 MiB，`flush` 最多连续 100 批。
- 拉取先于上传；409 后拉增量并做字段级三方合并，再以新 `baseRev` 重试。
- 本地答案改动优先；本地未改的字段采用服务端值。章节迁移不会覆盖本地刚答的答案。
- 服务端删除某题时若本地只改过该题答案，会删除基线并用 `question.upsert` 复活该题，而不是发送必然失败的 `question.answer`。

### 4.3 首迁与离线缓存

- 新设备第一次连入：服务端分页读取全部题目/轮次，按题目签名（题干/类型/答案/选项）与本机旧题库对齐，服务端 `qid` 为稳定身份。
- 本地独有题目/轮次保留并随后上传；本地答案为空的才采用服务端答案。
- 服务端有题但本地没有的章节：若账号章节元数据存在则补题；缺失时记录告警。
- 完整题库仍保存在本机（HTML 骨架 localStorage + 大字段 IndexedDB），断网时继续答题。账号接口不携带题库。
- 导入替换时产生的 `ch.importBackups` 也进入 IndexedDB 大字段，不再留在 localStorage 骨架，也不再上传账号接口；新设备不会拿到本地隐藏备份。

### 4.4 防止本地数据读取失败导致误删

题库同步以“本地没有的就是删除”计算差异，因此必须区分“用户真的删空”和“本地大字段没读出来”。

- 启动时若基线非空、本地题库为空且没有明确清空意图：丢弃基线，从服务端全量恢复，绝不发送全部删除。
- 只有本次会话中库从有题变成无题，才写入本地清空意图标记（按账号分键）；同步成功后清除该标记。
- 没有章节骨架时也默认不删除；带明确清空意图时才允许清理（包括章节一起被删的情况）。
- 首次初始化无基线时不会把本地空题库当成删除，直接全量建立基线。

## 5. 旧数据迁移

- 迁移为**懒执行**：首次访问 `/account`、`/bank/*` 时在事务内执行，使用事务级咨询锁避免并发重复迁移。
- 读取 `user_data.state_json`，拆成账号状态和题库行；同一章节内相同签名的题面与轮次引用共用 qid；轮次中独有的题补进题库，避免悬空引用。
- 旧 `user_data` 原样保留；账号状态副本同样剥离章节题库字段与流式任务的 quizSet 引用。
- 旧客户端仍走 `/api/v1/data`；新客户端走 `/api/v1/account` + `/api/v1/bank`。**两套接口不互相桥接**：升级前后混用期间，旧客户端的题目修改不会出现在新接口，新客户端的修改也不会回到旧客户端。正式切换前应完成客户端升级并保留旧表回退能力。

## 6. 部署与验证

1. 先执行 `server/sql/024_user_bank.sql`（`node scripts/run_migration.js`），再启动新服务端。不要在新服务端上跳过迁移。
2. 迁移只建表，不搬数据；旧的 `user_data` 在首次新接口访问时按账号迁移。
3. 先在内测环境用真实账号验证：首次迁移题量/答案对齐、分页翻页、409 合并、多设备并发答题、删除墓碑、配额超限后删除恢复、本地缓存损坏时服务端恢复。
4. 本机自动化覆盖：
   - 服务端：`test/bankState.unit.test.js`（拆表/基线/签名/卡片校验）、`test/bank.routes.test.js`（鉴权、概览、游标、墓碑、409、配额请求校验）。
   - 服务端真实 SQL：`test/bank.integration.test.js`（在 PGlite 的真实 PostgreSQL 语义上执行 024、迁移、键集分页、sync、409、删题联动、墓碑）与 `test/bank.quota.integration.test.js`（超限历史数据、纯删除放行、混合批次拒绝）。
   - 客户端：`src/services/bankModel.test.js`（身份、快照、三方合并、章节迁移、墓碑复活、全量重置）、`src/services/bankSync.test.js`（初始化、上传、409、配额、离线、缓存丢失保护、清空意图、基线持久化）、`src/stores/subjects.test.js`（章节/科目删除写墓碑）。
5. SQL 已在嵌入式 PostgreSQL（PGlite）上真实执行，但尚未连接独立的 PostgreSQL 服务/线上库执行 024 迁移。部署前仍须在内测库跑一遍迁移与多设备冒烟，尤其是咨询锁、并发写入和真实数据体量。

## 7. 已知边界

- 题库与章节/科目的删除墓碑现在都会传播；章节/科目墓碑每端最多保留 2000 个，超出后裁掉最旧记录，极长期离线的设备仍可能带回已裁剪的删除对象。账号状态里的历史、设置、考卷仍按实体并集合并，不是完整 CRDT。
- 本地离线缓存仍会把轮次中的题面对象序列化到 IndexedDB；服务端和账号同步已去重，但本地磁盘/内存中的轮次引用优化是后续工作。
- `generatedExams`（大考卷）和 `history` 仍保留在账号状态中，考卷内题目是独立副本，不参与本次题库拆表；如果单用户累积大量历史考卷，账号接口仍可能变大。
- 题库排序采用服务端 `sort_order`；本地新增题目在服务端追加到章节末尾，跨设备的“插入到中间”顺序不在本轮同步范围内。
- 首次迁移保留旧题面顺序；不按题干做全局去重，同一题干不同答案/选项仍视为不同题。
