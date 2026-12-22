-- v6 性能索引：全局统计/月用量/会话列表/搜索此前全表扫。
-- messages 全局时间序（global_stats 月用量、search LIKE 兜底排序）
CREATE INDEX IF NOT EXISTS idx_messages_time_deleted
    ON messages (deleted_at, created_at DESC);
-- usage 汇总（friend + usage_source + 时间）
CREATE INDEX IF NOT EXISTS idx_messages_usage
    ON messages (friend_id, usage_source, created_at);
-- 会话列表（置顶 + 最近消息）
CREATE INDEX IF NOT EXISTS idx_conversations_list
    ON conversations (deleted_at, is_pinned DESC, last_message_at DESC);
-- 朋友名搜索/重名检查
CREATE INDEX IF NOT EXISTS idx_friends_name_alive
    ON friends (name) WHERE deleted_at IS NULL;
-- 提示词包注入排序
CREATE INDEX IF NOT EXISTS idx_prompt_packs_order
    ON prompt_packs (deleted_at, order_index, created_at);
-- 点赞按朋友清理（purge_friend）
CREATE INDEX IF NOT EXISTS idx_moment_likes_liker
    ON moment_likes (liker_friend_id);
