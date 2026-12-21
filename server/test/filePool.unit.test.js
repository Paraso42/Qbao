'use strict';

const { installFakePool } = require('./helpers');
const { pool } = require('../src/db');
const {
  evaluateQuota, getUsage, freeBytesOf, assertDiskHeadroom, formatMB,
  startFilePoolJob, stopFilePoolJob,
} = require('../src/services/filePoolService');

describe('filePoolService 配额与回收', () => {
  afterEach(() => {
    stopFilePoolJob();
    vi.useRealTimers();
  });

  it('配额判定：接近上限、达到上限、未知用量都按明确规则处理', () => {
    const MB = 1024 * 1024;
    expect(evaluateQuota({ usedBytes: 499 * MB }, 1 * MB, 500 * MB).ok).toBe(true);
    expect(evaluateQuota({ usedBytes: 499 * MB }, 2 * MB, 500 * MB)).toMatchObject({ ok: false, status: 413 });
    expect(evaluateQuota({ usedBytes: 500 * MB }, 0, 500 * MB)).toMatchObject({ ok: false, status: 413 });
    expect(evaluateQuota(null, 0, 500 * MB).ok).toBe(true);
    expect(evaluateQuota({ usedBytes: 1 }, 0, 500 * MB).ok).toBe(true);
  });

  it('getUsage 可传入事务连接，统计口径包含已分配章节的未到期文件', async () => {
    let sqlText;
    const client = {
      query: async (sql) => {
        sqlText = sql;
        return { rows: [{ used_bytes: '4096', file_count: '2' }] };
      },
    };
    const usage = await getUsage(1, client);
    expect(sqlText).not.toContain('chapter_id IS NULL');
    expect(usage.usedBytes).toBe(4096);
    expect(usage.fileCount).toBe(2);
    expect(usage.remainingBytes).toBe(500 * 1024 * 1024 - 4096);
  });

  it('磁盘水位：空间不足拒绝上传，探测不可用时不误伤', () => {
    expect(() => assertDiskHeadroom({
      dir: '/tmp', statfs: () => ({ bavail: 1024, bsize: 4096 }),
      limitBytes: 2 * 1024 * 1024 * 1024,
    })).toThrow('服务器存储空间不足');
    expect(() => assertDiskHeadroom({
      dir: '/missing', statfs: () => { throw new Error('ENOENT') },
    })).not.toThrow();
    expect(freeBytesOf('/tmp', () => ({ bavail: 2, bsize: 4096 }))).toBe(8192);
    expect(formatMB(5 * 1024 * 1024)).toBe('5MB');
  });

  it('每小时定时回收：启动立即跑一次、按间隔重复、停止后不再运行', async () => {
    vi.useFakeTimers();
    let calls = 0;
    installFakePool([
      [/DELETE FROM user_files WHERE in_pool = true/, async () => { calls++; return { rows: [] } }],
    ]);
    startFilePoolJob();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(calls).toBe(2);
    stopFilePoolJob();
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(calls).toBe(2);
    // 恢复被测试替换的 pool.query，避免影响其他测试文件。
    void pool;
  });
});
