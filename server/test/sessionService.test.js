'use strict';

const {
  installFakePool, issueTestSession, testSession,
} = require('./helpers');
const sessionService = require('../src/services/sessionService');

describe('服务端登录会话', () => {
  beforeEach(() => installFakePool([]));

  it('创建会话：随机 qbs_ 令牌、数据库只保存哈希、30 天绝对期限', async () => {
    const s = await sessionService.createSession(42);
    expect(s.token).toMatch(/^qbs_[A-Za-z0-9_-]{43}$/);
    expect(s.token).not.toContain(String(s.id));
    expect(s.token).not.toBe(sessionService.hashToken(s.token));
    const row = testSession(s.token);
    expect(row).toBeTruthy();
    expect(row.user_id).toBe(42);
    expect(sessionService.ABSOLUTE_TTL_MS).toBe(30 * 24 * 3600 * 1000);
    expect(sessionService.IDLE_TTL_MS).toBe(14 * 24 * 3600 * 1000);
  });

  it('令牌格式不符时不查库；查库按会话状态返回', async () => {
    const s = await sessionService.createSession(7);
    expect(await sessionService.authenticateToken('not-a-session-token')).toBeNull();
    const found = await sessionService.authenticateToken(s.token);
    expect(found.user_id).toBe(7);
    expect(found.session_id).toBe(s.id);
  });

  it('会话绝对过期/闲置过期后鉴权失败', async () => {
    const a = issueTestSession(3);
    const b = issueTestSession(3);
    testSession(a.token).expires_at = new Date(Date.now() - 1000);
    testSession(b.token).idle_expires_at = new Date(Date.now() - 1000);
    expect(await sessionService.authenticateToken(a.token)).toBeNull();
    expect(await sessionService.authenticateToken(b.token)).toBeNull();
  });

  it('撤销当前会话后按令牌和按 session id 都查不到', async () => {
    const s = await sessionService.createSession(5);
    await sessionService.revokeSession(s.id, 'logout');
    expect(await sessionService.authenticateToken(s.token)).toBeNull();
    expect(await sessionService.findActiveSessionById(s.id)).toBeNull();
  });

  it('改密撤销同用户其它会话，保留当前会话；logout-all 撤销全部', async () => {
    const current = issueTestSession(11);
    const other = issueTestSession(11);
    const someoneElse = issueTestSession(12);
    await sessionService.revokeOtherSessions(11, current.sessionId, 'password_changed');
    expect(testSession(current.token).revoked).toBe(false);
    expect(testSession(other.token).revoked).toBe(true);
    expect(testSession(someoneElse.token).revoked).toBe(false);

    await sessionService.revokeAllUserSessions(11, 'logout_all');
    expect(testSession(current.token).revoked).toBe(true);
    expect(testSession(someoneElse.token).revoked).toBe(false);
  });

  it('重新验证窗口：初始可用，过期后不可用，标记后恢复', async () => {
    const s = issueTestSession(8, 'admin', { reauthenticated: false });
    expect(sessionService.hasRecentReauthentication(testSession(s.token))).toBe(false);
    await sessionService.markReauthenticated(s.sessionId);
    expect(sessionService.hasRecentReauthentication(testSession(s.token))).toBe(true);
    testSession(s.token).reauthenticated_until = new Date(Date.now() - 1);
    expect(sessionService.hasRecentReauthentication(testSession(s.token))).toBe(false);
  });
});
