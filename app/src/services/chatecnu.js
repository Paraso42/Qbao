// ChatECNU 官方入口与用户文案的唯一出处（前端）。
// 说明：Qbao 是个人项目，未接入学校 OA/统一身份认证，因此不提供 EduWork 式的一键登录，
// 而是引导用户从学校开放平台复制自己的 API Key。密钥由用户自行管理，不写入 Qbao 数据库。
export const CHAT_ECNU = {
  id: 'ecnu',
  name: 'ChatECNU（华师大）',
  keyUrl: 'https://aiconsole.ecnu.edu.cn/#/api-key',
  chatUrl: 'https://chat.ecnu.edu.cn/html/',
  docsUrl: 'https://developer.ecnu.edu.cn/vitepress/llm/model.html',
  authDocsUrl: 'https://developer.ecnu.edu.cn/vitepress/llm/authorization.html',
  errorDocsUrl: 'https://developer.ecnu.edu.cn/vitepress/llm/error.html',
  defaultModel: 'ecnu-max',
}

export const CHAT_ECNU_MODELS = [
  {
    id: 'ecnu-max',
    name: 'ecnu-max（旗舰 · 推荐）',
    shortName: '一般推荐',
    description: 'DeepSeek Flash 系列旗舰，能力更强，适合复杂资料与高质量出题，额度消耗相对更高。',
    concurrency: '并发上限 3',
    recommended: true,
  },
  {
    id: 'ecnu-plus',
    name: 'ecnu-plus（通用 · 更省额度）',
    shortName: '更省额度',
    description: '千问（Qwen）系列模型，响应更快、额度消耗更省，适合日常上传资料出题。',
    concurrency: '并发上限 5',
  },
]
