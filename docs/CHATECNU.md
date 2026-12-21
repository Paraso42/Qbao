# ChatECNU 接入与新手引导

> 最近核对：2026-12-21。官方文档与额度政策可能调整，最终以学校开放平台页面和 `/models` 实际返回为准。

Qbao 默认、且优先适配华东师范大学的 ChatECNU 模型服务。本文说明学校用户如何拿到 API Key、为什么不能像 EduWork 那样一键登录，以及 Qbao 在出题前后的检查与反馈。

## 1. 给第一次使用的同学：三步开始 AI 出题

1. 打开学校开放平台，登录并获取自己的 API Key：

   <https://aiconsole.ecnu.edu.cn/#/api-key>

   也可以在 ChatECNU 网页（<https://chat.ecnu.edu.cn/html/>）右上角头像进入「我的令牌」。有的页面把 API Key 称为「令牌」。

2. 回到 Qbao。新用户默认已经开启 AI 出题；如果还没有配置过 Key，首页就会出现「配置你的 ChatECNU API Key」卡片（还没有科目/章节时也会显示）。点击 **配置 ChatECNU**，粘贴 Key。模型默认已选 `ecnu-max`（一般推荐，能力更强）；如果更在意额度，可以改选 `ecnu-plus`。点击 **保存并测试**。

3. 保存成功后，上传复习资料，在出题策略里设置题型数量，点击 **开始出题**。

> Qbao 是个人项目，没有接入学校 OA 统一身份认证。你的学校账号和密码只在学校官方页面使用；Qbao 不会索取或保存它们。这与 EduWork 的 OA 一键配置不同，需要手动复制一次 API Key。

## 2. 为什么需要手动填 API Key

EduWork 接入了学校 OA 认证，可以由学校登录态换取模型配置。Qbao 是个人项目，没有能力也不应该代管同学们的学校 SSO 密码，因此采用更保守的方式：

- 用户主动到学校官方页面申请/复制自己的 API Key；
- 密钥只保存在当前设备：桌面端走系统安全存储，网页端使用本地混淆存储；
- 密钥不写入 Qbao 数据库、不随云端数据同步；
- 每次测试或生成时，密钥随请求头临时发送到 Qbao 后端，再转发给 ChatECNU。

如果未来学校提供公开、合规、适合个人项目接入的 OAuth/委托授权方式，可以再评估。目前不模拟登录、不抓取学校页面、不引入 OA 密码。

## 3. 模型选择与当前官方能力

以下为 2026-12-21 对照官方开发者文档与 `/models` 接口后的口径：

| Qbao 模型 ID | 官方底层模型 | 建议用途 | 上下文 / 输出 | 思考强度 | 并发上限 |
| --- | --- | --- | --- | --- | --- |
| `ecnu-max` | DeepSeek-V4.1-Flash-1214 | 一般推荐，能力更强；适合复杂资料与高质量出题 | 512K / 256K | low / high / max | 3 |
| `ecnu-plus` | Qwen4-35B-A3B（千问系列） | 更快、更省额度；适合日常出题或控制额度 | 512K / 256K | low / high / xhigh | 5 |
| `ecnu-turbo` | `ecnu-plus` 的旧别名 | 仅兼容旧配置，新用户不显示 | 同 `ecnu-plus` | 同 `ecnu-plus` | 5 |

说明：

- 两者都支持图像理解、思考模式与 JSON Schema/对象结构化输出。
- 思考模式默认关闭；Qbao 的华师大默认配置开启思考，强度为 `high`。
- 学校为个人令牌提供额度（官方配额页当前写明默认 25,000 credits / 滚动 7 天）。Qbao 一般推荐能力更强的 `ecnu-max`，并将其作为新用户默认模型；它的 credits 单价约为 `ecnu-plus` 的 3.75 倍，工作日 8:00–22:00 峰时模型 token 消耗再按 2 倍计。如果更在意额度，可改选 `ecnu-plus`。实际额度与价格以个人账户页面和官方配额页为准。
- 历史配置中 `ecnu-plus` 的思考强度 `medium` 已不再被当前官方目录接受，Qbao 会自动迁移为 `high`。
- 官方模型页、思考页、鉴权页的更新有时间差。Qbao 的目录集中在 `server/src/providers/catalog.js`；发现矛盾时，以学校平台当天的模型列表和实际接口行为为准，再回写目录与本文。

官方参考：

- 模型与能力：<https://developer.ecnu.edu.cn/vitepress/llm/model.html>
- 思考模式：<https://developer.ecnu.edu.cn/vitepress/llm/thinking.html>
- 鉴权与 API Key：<https://developer.ecnu.edu.cn/vitepress/llm/authorization.html>
- 配额说明：<https://developer.ecnu.edu.cn/vitepress/llm/limit.html>
- 错误码：<https://developer.ecnu.edu.cn/vitepress/llm/error.html>

## 4. Qbao 的界面引导

- **新用户默认开启 AI 出题**：不再先让用户猜 AI 功能在哪里打开。没有 Key 时由引导卡片接住。
- **侧栏开启 AI**：若当前 Provider 还没有 Key，会直接弹出 ChatECNU 配置向导。
- **首页引导卡片**：说明「个人项目不能接 OA」，给出三个步骤、官方 API Key 入口和配置按钮；全新用户没有章节时也能看到。
- **配置向导**：提供官方入口、令牌页说明、模型建议（默认推荐 `ecnu-max`，`ecnu-plus` 作为更省额度的备选）、Key 粘贴（支持显示/隐藏）、测试后保存。
- **设置页**：保留完整配置能力，并明确密钥保存与传输边界，修正「密钥不上传服务器」的旧表述。
- **旧别名隐藏**：`ecnu-turbo` 仍可用，但不再出现在新用户的模型选择中。

## 5. 出题前的 API Key 预检

点击 **开始出题** 时，前端先调用：

```http
POST /api/v1/ai/ecnu/check-key
```

后端读取 `x-ai-api-key`、`x-ai-provider`、`x-ai-model` 请求头，向官方 `GET https://chat.ecnu.edu.cn/open/api/v1/models` 校验 Key。该请求不生成题目，也不写 Qbao 的生成审计/扣费记录。

- 空 Key、过短 Key：前端直接提示，不发起校验。
- 无效/过期 Key：官方 401 → Qbao 转 422 → 弹出配置向导并展示修复提示。
- IP 白名单/权限拒绝：403 → Qbao 转 422，提示检查 Key 权限。
- 429：保留「稍后重试」语义，不当作 Key 无效。
- 校验成功后才会把任务交给服务端队列。

### 为什么不直接用 401

Qbao 的 Qbao 登录失效使用 HTTP 401，前端的 `apiFetch` 会在 401 时清除登录态。AI Key 缺失/无效是**应用配置问题**，不是用户登录过期。因此：

- 缺少 AI Key 的响应由 401 改为 422；
- 上游 ChatECNU 的 401/403 在直连路径映射为 422，并给出可操作文案；
- 后台任务失败时，worker 也把上游 401/403 转成能指导修复的提示。

这样用户不会因为填错 API Key 被踢回登录页，也不会只看到「服务器内部错误」。

## 6. 常见问题

**Q：API Key 和 ChatECNU 登录密码是一回事吗？**

不是。只需粘贴开放平台的 API Key；Qbao 不会要求输入学校账号密码。

**Q：为什么告诉我「Key 有效但所选模型不可用」？**

`/models` 校验成功但未返回所选模型。请改选 `ecnu-plus` 或 `ecnu-max`；如果学校刚刚调整模型，需更新 Qbao 的模型目录后发版。

**Q：关闭思考试试？**

设置 → AI 配置 → 高级设置 → 思考强度 → 关闭。强度越高通常越慢、额度消耗也更多。

**Q：团队/公共电脑能保存 Key 吗？**

网页端的本地 Key 存储只有混淆，不是系统级加密。不要在公共设备保存个人 Key；离开前在设置里清除，或使用桌面端的系统安全存储。

**Q：我不用学校模型，可以用其他服务商吗？**

可以。配置向导中的「使用其他 AI 服务商」会打开设置页。其它 Provider 目前只做本地完整性检查，实际有效性由服务端测试或生成时判定。
