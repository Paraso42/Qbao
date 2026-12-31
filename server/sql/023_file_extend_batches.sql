-- 023 — 文件池批量续期的幂等回执
--
-- 一个请求标识只允许扣一次积分；事务提交后保留当时的续期结果，网络重试时
-- 直接返回原结果。这里只记录续期操作和公开的文件元数据，不保存文件内容。

CREATE TABLE IF NOT EXISTS file_extend_batches (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_id VARCHAR(80) NOT NULL,
  result JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, request_id)
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qbao') THEN
    GRANT ALL PRIVILEGES ON TABLE file_extend_batches TO qbao;
  END IF;
END $$;
