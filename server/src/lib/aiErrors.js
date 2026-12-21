'use strict';

// 上游 AI 服务错误 → 面向用户的可读提示。
// Qbao 自身的登录失效是 401；AI Key 属于应用配置，不能把上游 401 直接透传成
// 前端登录态失效（apiFetch 会因此清掉登录），所以 401/403 在路由层统一落成 422。
function upstreamStatus(err) {
  if (!err) return 0;
  if (Number.isFinite(Number(err.status))) return Number(err.status);
  const m = String(err.message || '').match(/^(\d{3})(?:\s|:)/);
  return m ? Number(m[1]) : 0;
}

function providerLabel(providerName) {
  if (!providerName || providerName === 'ecnu') return 'ChatECNU';
  if (providerName === 'deepseek') return 'DeepSeek';
  if (providerName === 'openai') return 'OpenAI';
  if (providerName === 'gemini') return 'Gemini';
  return String(providerName);
}

function upstreamMessage(err, providerName) {
  const raw = String((err && err.message) || '未知错误');
  const status = upstreamStatus(err);
  const label = providerLabel(providerName);
  if (/元数据/.test(raw)) {
    return '上游网关暂时不可用（第三方模型元数据获取失败），请稍后重试或换用其他模型';
  }
  if (status === 401 || /(?:^|\D)401(?:\D|$)|invalid.*token|token.*invalid|无效的令牌|token 无效/i.test(raw)) {
    if (providerName === 'ecnu') {
      return 'ChatECNU API Key 无效或已过期（401）。请重新粘贴学校开放平台的 API Key（不是 ChatECNU 网页登录密码）；仍无法解决时到「设置 → AI 配置」检查。';
    }
    return label + ' API Key 无效或已过期，请到「设置 → AI 配置」重新填写。';
  }
  if (status === 403) {
    if (providerName === 'ecnu') {
      return 'ChatECNU 拒绝了当前服务器的访问（403）。请确认该 API Key 没有限制 IP 白名单，或稍后重试。';
    }
    return label + ' 拒绝了当前请求（403），请检查 API Key 权限或稍后重试。';
  }
  if (status === 429) {
    return label + ' 当前并发已满或额度受限（429），请稍后重试。';
  }
  if (status >= 500 && status <= 599) {
    return label + ' 服务暂时不可用（HTTP ' + status + '），请稍后重试。';
  }
  if (status === 0 && /(?:fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|socket hang up|超时|timeout)/i.test(raw)) {
    return '无法连接 ' + label + '，请检查网络后重试。';
  }
  return raw;
}

// 路由层可直接使用的状态映射；上游 Key/权限问题是用户可修复的配置错误，不是登录问题。
function upstreamClientStatus(err) {
  const status = upstreamStatus(err);
  if (status === 401 || status === 403) return 422;
  if (status === 429) return 429;
  if (status >= 500) return 502;
  return 502;
}

module.exports = {
  upstreamStatus,
  providerLabel,
  upstreamMessage,
  upstreamClientStatus,
};
