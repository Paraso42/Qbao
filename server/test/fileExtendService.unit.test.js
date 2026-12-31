'use strict';

const { pool } = require('../src/db');
const pointsService = require('../src/services/pointsService');
const { extendFiles } = require('../src/services/fileExtendService');

function fakeClient({ rows, prior = null } = {}) {
  const calls = []
  return {
    calls,
    release: vi.fn(),
    query: vi.fn(async (sql, params) => {
      calls.push({ sql: String(sql), params })
      if (/FROM file_extend_batches/.test(sql)) return { rows: prior ? [{ result: prior }] : [] }
      if (/SELECT id, in_pool/.test(sql)) return { rows }
      if (/SELECT f\.\*/.test(sql)) {
        return { rows: rows.map((r) => ({
          id: r.id, original_name: 'f' + r.id + '.pdf', stored_name: 's.pdf', file_size: 10,
          mime_type: 'application/pdf', chapter_id: 7, chapter_ids: [7], in_pool: true,
          pool_expires_at: '2027-01-08T00:00:00.000Z', points_extended: true, created_at: '2027-01-01T00:00:00.000Z',
        })) }
      }
      return { rows: [] }
    }),
  }
}

describe('fileExtendService 事务契约', () => {
  const originalConnect = pool.connect
  afterEach(() => { pool.connect = originalConnect; vi.restoreAllMocks() })

  it('全部有效才一次扣分并更新全部文件，返回可原地合并的文件', async () => {
    const client = fakeClient({ rows: [{ id: 3, in_pool: true, not_expired: true }, { id: 5, in_pool: true, not_expired: true }] })
    pool.connect = async () => client
    const spend = vi.spyOn(pointsService, 'spendPoints').mockResolvedValue({ balance: 80, spent: 20 })
    const result = await extendFiles(1, [3, 5], 'request-123')
    expect(spend).toHaveBeenCalledTimes(1)
    expect(spend.mock.calls[0][2]).toBe(20)
    expect(result.pointsSpent).toBe(20)
    expect(result.balance).toBe(80)
    expect(result.files.map((f) => f.id)).toEqual([3, 5])
    expect(client.calls.some((c) => /UPDATE user_files/.test(c.sql))).toBe(true)
    expect(client.calls.some((c) => /INSERT INTO file_extend_batches/.test(c.sql))).toBe(true)
    expect(client.calls.at(-1).sql).toBe('COMMIT')
  })

  it('只要有一个过期或不属于本人，全部回滚且不扣分', async () => {
    const client = fakeClient({ rows: [{ id: 3, in_pool: true, not_expired: false }] })
    pool.connect = async () => client
    const spend = vi.spyOn(pointsService, 'spendPoints')
    await expect(extendFiles(1, [3, 5], 'request-123')).rejects.toMatchObject({ status: 409 })
    expect(spend).not.toHaveBeenCalled()
    expect(client.calls.some((c) => /UPDATE user_files/.test(c.sql))).toBe(false)
    expect(client.calls.at(-1).sql).toBe('ROLLBACK')
    expect(client.release).toHaveBeenCalled()
  })

  it('同一 requestId 重试直接返回原回执，不再扣分或延长', async () => {
    const prior = { files: [{ id: 3 }], balance: 90, pointsSpent: 10 }
    const client = fakeClient({ prior, rows: [] })
    pool.connect = async () => client
    const spend = vi.spyOn(pointsService, 'spendPoints')
    const result = await extendFiles(1, [3], 'request-123')
    expect(result).toMatchObject({ ...prior, replay: true })
    expect(spend).not.toHaveBeenCalled()
    expect(client.calls.some((c) => /UPDATE user_files/.test(c.sql))).toBe(false)
  })
})
