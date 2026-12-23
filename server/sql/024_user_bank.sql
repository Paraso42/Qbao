-- ============================================================
-- 024: 服务端题库（v3.38）
-- 账号状态与题库分离：
--   user_account_state  非题库状态（科目/章节元数据/设置/历史等）
--   user_bank_questions 题目（每道题一行，qid 稳定）
--   user_bank_rounds    答题轮次（只存题目 qid 引用，不重复存题面）
--   user_bank_meta      每个用户的题库版本与初始化状态
--
-- user_data 保留给旧版客户端读取/写入，新客户端改用 /account + /bank。
-- 旧数据在首次访问新接口时由应用层迁移，不在本 SQL 中做耗时的 JSONB 拆表。
-- ============================================================

CREATE TABLE IF NOT EXISTS user_account_state (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  state_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  rev INTEGER NOT NULL DEFAULT 1,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS user_bank_meta (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  rev BIGINT NOT NULL DEFAULT 1,
  initialized_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS user_bank_questions (
  id BIGSERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  qid VARCHAR(64) NOT NULL,
  chapter_id VARCHAR(128) NOT NULL,
  sort_order BIGINT NOT NULL DEFAULT 0,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  answer JSONB,
  version BIGINT NOT NULL DEFAULT 0,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT user_bank_questions_user_qid UNIQUE (user_id, qid)
);

CREATE INDEX IF NOT EXISTS idx_user_bank_questions_chapter
  ON user_bank_questions (user_id, chapter_id, deleted_at, sort_order, id);
CREATE INDEX IF NOT EXISTS idx_user_bank_questions_changes
  ON user_bank_questions (user_id, version, id);

CREATE TABLE IF NOT EXISTS user_bank_rounds (
  id BIGSERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rid VARCHAR(64) NOT NULL,
  chapter_id VARCHAR(128) NOT NULL,
  sort_order BIGINT NOT NULL DEFAULT 0,
  question_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  user_answers JSONB NOT NULL DEFAULT '[]'::jsonb,
  current_idx INTEGER NOT NULL DEFAULT 0,
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  version BIGINT NOT NULL DEFAULT 0,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT user_bank_rounds_user_rid UNIQUE (user_id, rid)
);

CREATE INDEX IF NOT EXISTS idx_user_bank_rounds_chapter
  ON user_bank_rounds (user_id, chapter_id, deleted_at, sort_order, id);
CREATE INDEX IF NOT EXISTS idx_user_bank_rounds_changes
  ON user_bank_rounds (user_id, version, id);
