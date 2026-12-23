'use strict';

// 用户自定义 AI API 地址的安全边界。
// 1. 只允许 HTTPS，避免 API Key 明文传输；不接受 URL 中的账号密码、查询参数或片段。
// 2. 拒绝 localhost / 内网后缀与私网、回环、链路本地、保留地址，防 SSRF。
// 3. 域名在真正发请求前解析一次；任一解析结果落入私网即拒绝。
// 4. 自定义地址请求由适配器禁止跟随重定向，避免先解析到公网再跳转到内网。
// 官方内置地址不走这里，避免每次请求都产生 DNS 开销。

const dns = require('node:dns').promises;
const net = require('node:net');
const { ApiError } = require('./ApiError');

const BLOCKED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.intranet',
  '.home',
  '.lan',
  '.corp',
  '.test',
  '.invalid',
  '.example',
];

const BLOCKED_HOST_EXACT = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
]);

const BLOCKED_IPV4 = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

const IPV6_PREFIXES = [
  ['0000:0000:0000:0000:0000:0000:0000:0000', 96, 'IPv4-compatible / 未指定 / 回环地址'],
  ['0000:0000:0000:0000:0000:ffff:0000:0000', 96, 'IPv4 映射地址'],
  ['0000:0000:0000:0000:0000:0000:0000:0001', 128, 'IPv6 回环地址'],
  ['0064:ff9b:0000:0000:0000:0000:0000:0000', 96, 'NAT64 地址'],
  ['0100:0000:0000:0000:0000:0000:0000:0000', 64, 'IPv6 丢弃地址'],
  ['2001:0000:0000:0000:0000:0000:0000:0000', 32, 'Teredo 地址'],
  ['2001:0db8:0000:0000:0000:0000:0000:0000', 32, 'IPv6 文档地址'],
  ['2002:0000:0000:0000:0000:0000:0000:0000', 16, '6to4 地址'],
  ['fc00:0000:0000:0000:0000:0000:0000:0000', 7, 'IPv6 唯一本地地址'],
  ['fe80:0000:0000:0000:0000:0000:0000:0000', 10, 'IPv6 链路本地地址'],
  ['fec0:0000:0000:0000:0000:0000:0000:0000', 10, 'IPv6 站点本地地址'],
  ['ff00:0000:0000:0000:0000:0000:0000:0000', 8, 'IPv6 组播地址'],
];

function stripIpv6Brackets(host) {
  return String(host || '').replace(/^\[|\]$/g, '');
}

function ipv4ToInt(ip) {
  const parts = String(ip).split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return null;
  }
  return (((parts[0] * 16777216) + (parts[1] * 65536) + (parts[2] * 256) + parts[3]) >>> 0);
}

function inIpv4Range(value, base, bits) {
  const baseValue = ipv4ToInt(base);
  if (value === null || baseValue === null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (value & mask) === (baseValue & mask);
}

function ipv6ToBigInt(ip) {
  let text = stripIpv6Brackets(ip).toLowerCase();
  const zoneIndex = text.indexOf('%');
  if (zoneIndex >= 0) text = text.slice(0, zoneIndex);
  if (!text.includes(':')) return null;

  const halves = text.split('::');
  if (halves.length > 2) return null;
  let head = halves[0] ? halves[0].split(':') : [];
  let tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];

  let ipv4 = null;
  const lastPart = tail.length ? tail[tail.length - 1] : (head.length ? head[head.length - 1] : '');
  if (lastPart && lastPart.includes('.')) {
    if (net.isIP(lastPart) !== 4) return null;
    ipv4 = ipv4ToInt(lastPart);
    if (ipv4 === null) return null;
    if (tail.length && tail[tail.length - 1] === lastPart) tail = tail.slice(0, -1);
    else head = head.slice(0, -1);
  }

  const total = head.length + tail.length + (ipv4 === null ? 0 : 2);
  if (total > 8) return null;
  if (halves.length === 2) {
    if (total === 8) return null;
    const zeros = new Array(8 - total).fill('0');
    head = head.concat(zeros, tail);
  } else if (total !== 8) {
    return null;
  }

  if (head.some((part) => !/^[0-9a-f]{1,4}$/i.test(part))) return null;
  if (ipv4 !== null) {
    head.push(((ipv4 >>> 16) & 0xffff).toString(16));
    head.push((ipv4 & 0xffff).toString(16));
  }
  if (head.length !== 8) return null;

  let value = 0n;
  for (const part of head) {
    value = (value << 16n) + BigInt(parseInt(part, 16));
  }
  return value;
}

function inIpv6Prefix(value, baseHex, bits) {
  if (value === null) return false;
  const base = ipv6ToBigInt(baseHex);
  if (base === null) return false;
  const shift = BigInt(128 - bits);
  return (value >> shift) === (base >> shift);
}

function isBlockedIpv4(ip) {
  const value = ipv4ToInt(ip);
  if (value === null) return false;
  return BLOCKED_IPV4.some(([base, bits]) => inIpv4Range(value, base, bits));
}

function isBlockedIpv6(ip) {
  const value = ipv6ToBigInt(ip);
  if (value === null) return false;
  return IPV6_PREFIXES.some(([base, bits]) => inIpv6Prefix(value, base, bits));
}

function isPrivateIp(ip) {
  const raw = stripIpv6Brackets(String(ip || '').trim());
  const version = net.isIP(raw);
  if (version === 4) return isBlockedIpv4(raw);
  if (version === 6) return isBlockedIpv6(raw);
  return false;
}

function isPrivateHostname(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
  if (!host) return true;
  if (BLOCKED_HOST_EXACT.has(host)) return true;
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  // 单标签主机名只可能来自内网 DNS / hosts，不能作为公网 API 地址。
  if (!host.includes('.') && net.isIP(host) === 0) return true;
  return false;
}

function normalizeBaseUrl(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

// 同步校验（供 zod 校验与适配器共用）。返回值中的 host 已去掉 IPv6 方括号。
function validateAiBaseUrl(raw) {
  const input = String(raw || '').trim();
  if (!input) return { ok: false, error: 'API 地址不能为空' };
  if (input.length > 2048) return { ok: false, error: 'API 地址过长' };

  let url;
  try {
    url = new URL(input);
  } catch {
    return { ok: false, error: 'API 地址不是有效的 URL' };
  }
  if (url.protocol !== 'https:') {
    return { ok: false, error: 'API 地址必须使用 HTTPS（为保护 API Key，仅允许公网 HTTPS 地址）' };
  }
  if (url.username || url.password) {
    return { ok: false, error: 'API 地址不能包含账号或密码' };
  }
  if (url.search || url.hash) {
    return { ok: false, error: 'API 地址不能包含查询参数或片段（#）' };
  }

  const host = stripIpv6Brackets(url.hostname).toLowerCase();
  if (!host) return { ok: false, error: 'API 地址缺少域名' };
  if (net.isIP(host) === 0 && isPrivateHostname(host)) {
    return { ok: false, error: 'API 地址不能指向本机、内网或保留域名，请填写公网 HTTPS 地址' };
  }
  if (net.isIP(host) !== 0 && isPrivateIp(host)) {
    return { ok: false, error: 'API 地址不能指向本机、内网或保留 IP 地址' };
  }

  return { ok: true, value: normalizeBaseUrl(url.toString()), host };
}

// 真正发起上游请求前的异步校验：解析域名，阻断解析到私网的域名。
async function assertSafeAiBaseUrl(raw) {
  const result = validateAiBaseUrl(raw);
  if (!result.ok) throw new ApiError(422, result.error);

  if (net.isIP(result.host) !== 0) return result.value;

  let records;
  try {
    records = await dns.lookup(result.host, { all: true, verbatim: true });
  } catch {
    throw new ApiError(422, '无法解析 API 地址的域名，请检查地址是否正确');
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new ApiError(422, '无法解析 API 地址的域名，请检查地址是否正确');
  }
  if (records.some((record) => isPrivateIp(record.address))) {
    throw new ApiError(422, 'API 地址解析到了本机、内网或保留 IP 地址，已拒绝请求');
  }
  return result.value;
}

module.exports = {
  validateAiBaseUrl,
  assertSafeAiBaseUrl,
  normalizeBaseUrl,
  isPrivateIp,
  isPrivateHostname,
};
