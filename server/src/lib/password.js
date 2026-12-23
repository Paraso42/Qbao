'use strict';

// 账户密码：新密码使用 scrypt；旧 bcrypt 哈希只在验证时兼容，并在成功登录后
// 升级。bcrypt 会截断 72 字节以上输入，不再用于新密码。
const crypto = require('crypto');
const { promisify } = require('util');
const bcrypt = require('bcryptjs');

const scryptAsync = promisify(crypto.scrypt);
const N = 32768;
const R = 8;
const P = 1;
const KEYLEN = 64;
const MAXMEM = 128 * 1024 * 1024;
const PREFIX = 'scrypt';

function normalizePassword(password) {
  return typeof password === 'string' ? password.normalize('NFKC') : '';
}

function encode(scryptParams, salt, hash) {
  return [PREFIX, scryptParams.N, scryptParams.R, scryptParams.P,
    salt.toString('base64'), hash.toString('base64')].join('$');
}

function parseScrypt(stored) {
  if (typeof stored !== 'string') return null;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== PREFIX) return null;
  const params = {
    N: Number(parts[1]),
    R: Number(parts[2]),
    P: Number(parts[3]),
  };
  if (params.N !== N || params.R !== R || params.P !== P) return null;
  try {
    const salt = Buffer.from(parts[4], 'base64');
    const hash = Buffer.from(parts[5], 'base64');
    if (salt.length < 16 || hash.length !== KEYLEN) return null;
    return { params, salt, hash };
  } catch (_) {
    return null;
  }
}

async function derive(password, salt, params) {
  return scryptAsync(normalizePassword(password), salt, KEYLEN, {
    N: params.N,
    r: params.R,
    p: params.P,
    maxmem: MAXMEM,
  });
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await derive(password, salt, { N, R, P });
  return encode({ N, R, P }, salt, hash);
}

async function comparePassword(password, stored) {
  if (typeof password !== 'string' || typeof stored !== 'string') return false;
  const parsed = parseScrypt(stored);
  if (!parsed) {
    // 旧哈希：保持原始输入语义，避免历史密码中的未规范化组合字符失效。
    try { return await bcrypt.compare(password, stored); } catch (_) { return false; }
  }
  try {
    const actual = await derive(password, parsed.salt, parsed.params);
    return actual.length === parsed.hash.length && crypto.timingSafeEqual(actual, parsed.hash);
  } catch (_) {
    return false;
  }
}

function needsRehash(stored) {
  return !parseScrypt(stored);
}

// 未知账号也执行同参数的同成本校验，避免用响应耗时枚举账号。
// 使用固定 dummy 哈希，避免进程启动后的第一次未知账号登录多付一次 scrypt 成本。
const DUMMY_HASH = 'scrypt$32768$8$1$4Vbmd809vi6qdvaWspDQMw==$bxKmYpb9SRGw80sDhI5ei4VadlDdEQQ+18rS1ddpgcwTZbTSNTqiRLV731TP1a8j1OKF5v1m35DliM9UAX/9mg==';
async function verifyDummy(password) {
  await comparePassword(password, DUMMY_HASH);
  return false;
}

const PASSWORD_MIN = 10;
const PASSWORD_MAX = 128;

function passwordPolicyError(password, username) {
  const normalized = normalizePassword(password);
  const length = Array.from(normalized).length;
  if (length < PASSWORD_MIN) return '密码至少 ' + PASSWORD_MIN + ' 个字符';
  if (length > PASSWORD_MAX) return '密码最多 ' + PASSWORD_MAX + ' 个字符';
  if (username && normalized.toLocaleLowerCase() === String(username).trim().normalize('NFKC').toLocaleLowerCase()) {
    return '密码不能与用户名相同';
  }
  return '';
}

module.exports = {
  hashPassword,
  comparePassword,
  needsRehash,
  verifyDummy,
  normalizePassword,
  passwordPolicyError,
  PASSWORD_MIN,
  PASSWORD_MAX,
};
