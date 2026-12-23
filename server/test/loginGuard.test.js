'use strict';

const guard = require('../src/services/loginGuard');
const { installFakePool } = require('./helpers');

describe('登录失败限速', () => {
  beforeEach(() => {
    process.env.QBAO_MASTER_KEY = 'test-master-key-0123456789-abcdef';
  });
  afterEach(() => { delete process.env.QBAO_MASTER_KEY; });

  it('账号+来源：5 次失败锁 30 秒，10 次锁 5 分钟', () => {
    expect(guard.lockFor('pair', 4)).toBe(0);
    expect(guard.lockFor('pair', 5)).toBe(30 * 1000);
    expect(guard.lockFor('pair', 9)).toBe(30 * 1000);
    expect(guard.lockFor('pair', 10)).toBe(5 * 60 * 1000);
  });

  it('账号级：50 次失败锁 30 分钟', () => {
    expect(guard.lockFor('account', 49)).toBe(0);
    expect(guard.lockFor('account', 50)).toBe(30 * 60 * 1000);
  });

  it('计数键是 HMAC，不含账号或 IP 明文，且用途域隔离', () => {
    const a = guard.keysFor('Alice', '203.0.113.9');
    const b = guard.keysFor('alice', '203.0.113.9');
    const c = guard.keysFor('alice', '203.0.113.10');
    expect(a.pair).toMatch(/^[0-9a-f]{64}$/);
    expect(a.account).toMatch(/^[0-9a-f]{64}$/);
    expect(a.pair).not.toBe(a.account);
    // 登录查询区分大小写；两个不同账号不能共用限速桶（否则可互相锁死）。
    expect(a.pair).not.toBe(b.pair);
    expect(a.pair).not.toBe(c.pair);
    expect(a.pair).not.toContain('alice');
    expect(a.pair).not.toContain('203.0.113.9');
  });

  it('密码验证成功后同时清除账号+来源与账号级失败计数', async () => {
    let deleted;
    installFakePool([
      [/DELETE FROM login_attempts WHERE key_hash IN/, async (_sql, params) => {
        deleted = params;
        return { rows: [] };
      }],
    ]);
    await guard.clearLoginFailures('Alice', '203.0.113.9');
    const keys = guard.keysFor('Alice', '203.0.113.9');
    expect(deleted).toEqual([keys.pair, keys.account]);
  });
});
