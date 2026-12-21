'use strict';

// 管理员操作日志：写入元数据、失败向上抛（让业务事务回滚）。
const { recordAdminAction } = require('../src/services/adminAuditService');

describe('adminAuditService', () => {
  it('写入动作、对象和 JSON 详情；不要求详情字段', async () => {
    const calls = [];
    const db = { query: async (sql, params) => { calls.push({ sql, params }); return { rows: [] } } };
    await recordAdminAction(db, {
      actorId: 7,
      action: 'user.ban',
      targetType: 'user',
      targetId: 3,
      detail: { username: 'carl', banned: true },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('INSERT INTO admin_audit_log');
    expect(calls[0].params[0]).toBe(7);
    expect(calls[0].params[1]).toBe('user.ban');
    expect(calls[0].params[2]).toBe('user');
    expect(calls[0].params[3]).toBe('3');
    expect(JSON.parse(calls[0].params[4])).toEqual({ username: 'carl', banned: true });
  });

  it('数据库写入失败必须抛出，不能静默吞掉', async () => {
    const db = { query: async () => { throw new Error('audit insert failed') } };
    await expect(recordAdminAction(db, {
      actorId: 7, action: 'user.ban', targetType: 'user', targetId: '3',
    })).rejects.toThrow('audit insert failed');
  });

  it('缺少操作人/动作/对象类型时拒绝写入', async () => {
    const db = { query: async () => { throw new Error('should not query') } };
    await expect(recordAdminAction(db, {})).rejects.toThrow('actorId');
  });
});
