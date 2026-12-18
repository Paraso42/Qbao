-- 021 — 游戏空间彻底下线
-- 删除游戏成绩与弹猪乐钱包/对局表。
-- 注意：points_ledger 中历史 marble_in / marble_diamond_out 记录保留（用于审计与余额解释），
-- 仅不再产生新的游戏相关积分流水。
DROP TABLE IF EXISTS user_marble_rounds;
DROP TABLE IF EXISTS user_marble_profiles;
DROP TABLE IF EXISTS user_games_stats;
