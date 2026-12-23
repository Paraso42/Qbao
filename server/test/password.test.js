'use strict';

const bcrypt = require('bcryptjs');
const {
  hashPassword, comparePassword, needsRehash, verifyDummy,
  normalizePassword, passwordPolicyError, PASSWORD_MIN, PASSWORD_MAX,
} = require('../src/lib/password');

describe('账户密码（scrypt + bcrypt 兼容迁移）', () => {
  it('新哈希是 scrypt，带独立盐，可正确验证且不保存明文', async () => {
    const p = 'Correct-Horse-Battery-42';
    const a = await hashPassword(p);
    const b = await hashPassword(p);
    expect(a).toMatch(/^scrypt\$32768\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
    expect(a).not.toBe(b);
    expect(a).not.toContain(p);
    expect(await comparePassword(p, a)).toBe(true);
    expect(await comparePassword(p + '!', a)).toBe(false);
    expect(needsRehash(a)).toBe(false);
  });

  it('新密码比较使用 NFKC 规范化', async () => {
    const composed = 'p\u00e4ssword-long-enough';
    const decomposed = 'pa\u0308ssword-long-enough';
    const hash = await hashPassword(composed);
    expect(await comparePassword(decomposed, hash)).toBe(true);
    expect(normalizePassword(decomposed)).toBe(composed);
  });

  it('旧 bcrypt 哈希仍能验证，并在成功验证后标记需要升级', async () => {
    const p = 'old-password-123';
    const legacy = await bcrypt.hash(p, 4);
    expect(needsRehash(legacy)).toBe(true);
    expect(await comparePassword(p, legacy)).toBe(true);
    expect(await comparePassword('wrong', legacy)).toBe(false);
  });

  it('未知账号/损坏哈希不抛错', async () => {
    expect(await comparePassword('x', null)).toBe(false);
    expect(await comparePassword('x', 'not-a-hash')).toBe(false);
    expect(await verifyDummy('any-password')).toBe(false);
  });

  it('密码策略：10–128 字符，不能等于用户名', () => {
    expect(PASSWORD_MIN).toBe(10);
    expect(PASSWORD_MAX).toBe(128);
    expect(passwordPolicyError('short')).toContain('10');
    expect(passwordPolicyError('x'.repeat(129))).toContain('128');
    expect(passwordPolicyError('1234567890', 'user')).toBe('');
    expect(passwordPolicyError('same-name-12345', 'same-name-12345')).toContain('用户名');
  });
});
