-- ============================================================
-- 025: 出题任务唯一轮次
-- 客户端不再导入出题结果；服务端任务完成时原子生成一轮题库。
-- 幂等键避免请求超时重试产生第二个任务，来源字段避免同一任务生成两轮。
-- ============================================================

ALTER TABLE ai_tasks ADD COLUMN IF NOT EXISTS client_request_id VARCHAR(80);
ALTER TABLE ai_tasks ADD COLUMN IF NOT EXISTS result_round_id VARCHAR(80);

CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_tasks_user_request
  ON ai_tasks (user_id, client_request_id)
  WHERE client_request_id IS NOT NULL;

ALTER TABLE user_bank_rounds ADD COLUMN IF NOT EXISTS origin_ai_task_id INTEGER;

-- AI 任务 ID 全局唯一；同一来源任务最多只能有一轮未被删除的题库轮次。
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_bank_rounds_origin_task
  ON user_bank_rounds (origin_ai_task_id)
  WHERE origin_ai_task_id IS NOT NULL AND deleted_at IS NULL;

ALTER TABLE answer_sessions ADD COLUMN IF NOT EXISTS round_id VARCHAR(80);

CREATE INDEX IF NOT EXISTS idx_answer_sessions_round
  ON answer_sessions (user_id, round_id)
  WHERE round_id IS NOT NULL;
