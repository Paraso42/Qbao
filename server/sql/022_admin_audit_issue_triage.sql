-- 022 — 管理员操作留痕与用户反馈分拣
--
-- 1) issues 增加可选的分类、影响程度和自动上下文。旧工单全部回落到
--    other / normal / {}，旧客户端不传这些字段也能继续创建工单。
-- 2) admin_audit_log 是只追加的管理员操作日志。表不建外键，避免用户日后
--    被清理时连带丢失历史；日志里只存操作元数据，不存密码、密钥、
--    消息正文或文件内容。
-- 3) 管理员工单队列按状态、分类和服务端分页查询，补两个索引。

ALTER TABLE issues ADD COLUMN IF NOT EXISTS category VARCHAR(16) NOT NULL DEFAULT 'other';
ALTER TABLE issues ADD COLUMN IF NOT EXISTS severity VARCHAR(16) NOT NULL DEFAULT 'normal';
ALTER TABLE issues ADD COLUMN IF NOT EXISTS context JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_issues_admin_status_updated
  ON issues (status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_issues_admin_category
  ON issues (category, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS admin_audit_log (
  id BIGSERIAL PRIMARY KEY,
  actor_id INTEGER NOT NULL,
  action VARCHAR(64) NOT NULL,
  target_type VARCHAR(32) NOT NULL,
  target_id TEXT,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_created
  ON admin_audit_log (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_actor
  ON admin_audit_log (actor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_action
  ON admin_audit_log (action, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_target
  ON admin_audit_log (target_type, target_id);
