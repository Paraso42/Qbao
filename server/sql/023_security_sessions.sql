-- 023 — 服务端登录会话与登录失败计数
--
-- 登录凭证不再是不透明到期的 JWT：每次签发都会在这里留下一条可撤销记录。
-- token_hash 只保存 SHA-256(令牌)，不保存明文；id 也不是凭证。
-- 会话按绝对期限和闲置期限双重过期；退出、改密、重置、封禁只写撤销状态，
-- 鉴权查询每次以数据库当前值为准，不使用进程内缓存。

CREATE TABLE IF NOT EXISTS user_sessions (
  id UUID PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash VARCHAR(64) NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  idle_expires_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reauthenticated_until TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  revoked_reason VARCHAR(64)
);

CREATE INDEX IF NOT EXISTS idx_user_sessions_user_active
  ON user_sessions (user_id, revoked_at, expires_at);
CREATE INDEX IF NOT EXISTS idx_user_sessions_expires
  ON user_sessions (expires_at);

-- 登录失败以用途隔离的 HMAC 键计数，不保存用户名、账号或 IP 明文。
-- window_started_at 之后的失败才计入；locked_until 到期后计数仍保留到窗口结束。
CREATE TABLE IF NOT EXISTS login_attempts (
  key_hash VARCHAR(64) PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0,
  window_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_login_attempts_locked
  ON login_attempts (locked_until);
