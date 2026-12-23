'use strict';

const { spawnSync } = require('child_process');
const path = require('path');

describe('生产启动密钥检查', () => {
  function startWithKey(key) {
    return spawnSync(process.execPath, ['server.js'], {
      cwd: path.join(__dirname, '..'),
      env: Object.assign({}, process.env, { QBAO_MASTER_KEY: key, PORT: '0' }),
      encoding: 'utf8',
      timeout: 10000,
    });
  }

  it('未配置 QBAO_MASTER_KEY 时拒绝启动，即使旧 JWT_SECRET 存在', () => {
    const r = startWithKey('');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('QBAO_MASTER_KEY');
    expect(r.stdout).not.toContain('Qbao API running');
  });

  it('示例值或过短主密钥同样拒绝启动', () => {
    for (const key of ['change_me_to_a_long_random_string', 'x'.repeat(31), ' '.repeat(40)]) {
      const r = startWithKey(key);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('QBAO_MASTER_KEY');
    }
  });
});
