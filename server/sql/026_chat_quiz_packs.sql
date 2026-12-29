-- ============================================================
-- 026: 聊天题包作答进度
-- 一个题包消息发给多人时，每个接收人独立保存进度与结果；
-- 不再复用 quiz_data._result（那会互相覆盖）。
-- ============================================================

CREATE TABLE IF NOT EXISTS chat_quiz_attempts (
  id SERIAL PRIMARY KEY,
  message_id INTEGER NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_answers JSONB NOT NULL DEFAULT '[]'::jsonb,
  current_idx INTEGER NOT NULL DEFAULT 0,
  status VARCHAR(16) NOT NULL DEFAULT 'in_progress',
  started_at TIMESTAMP NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_quiz_attempts_message_user
  ON chat_quiz_attempts (message_id, user_id);

CREATE INDEX IF NOT EXISTS idx_chat_quiz_attempts_user_updated
  ON chat_quiz_attempts (user_id, updated_at DESC);
