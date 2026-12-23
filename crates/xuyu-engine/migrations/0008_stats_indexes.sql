-- 0008_stats_indexes.sql（1.0.21）：统计与记忆注入索引。
-- 只动索引、不改数据。刻意不重建 messages 既有大索引（reply_group/usage）：
-- 百万行库上每重建一个全表索引都是分钟级迁移+数十 MB，实测反连接探查走
-- 0001 的 idx_messages_reply_group 与覆盖版耗时无差（组内行数极少）。
-- 被新索引前缀覆盖的旧索引同步删除，避免白占体积与写放大。

-- ① memories 按朋友+层取高 weight（注入组装三层查询 ORDER BY weight DESC
--    LIMIT 20）：旧 (friend_id, layer, deleted_at) 是新索引前缀，替换之。
--    无此索引时每层须取该朋友全部记忆排序（冷缓存实测 438ms）；
--    有此索引每层只沿索引取前 20 行（暖 0.1ms 级）。
CREATE INDEX IF NOT EXISTS idx_memories_friend_layer_weight
    ON memories (friend_id, layer, deleted_at, weight DESC);
DROP INDEX IF EXISTS idx_memories_friend_layer;

-- ② 全局累计 / 本月真实 usage SUM（global_stats.total_tokens、
--    token_budget_status.month_used）：仅 usage_source='api' 行的部分覆盖索引，
--    条目只有时间+三个整数，体积远小于全表索引（百万行约 3.5MB）。
--    查询侧 INDEXED BY 写死：无 ANALYZE 统计时规划器误选时间索引逐行回表
--    （实测 1.1s vs 0.03s），ANALYZE 后仍不选。
CREATE INDEX IF NOT EXISTS idx_messages_api_usage_time
    ON messages (created_at, input_tokens, output_tokens, total_tokens)
    WHERE deleted_at IS NULL AND usage_source = 'api';

-- ③ 全局消息计数 = 未删总数 - 未删 system 数：未删总数走 0006 的
--    idx_messages_time_deleted 覆盖扫描，system 行极少，部分索引近乎零体积；
--    旧写法 COUNT(role != 'system') 每行回表判 role，百万行近 1s。
--    两处均 INDEXED BY 写死（理由同②）。
CREATE INDEX IF NOT EXISTS idx_messages_system_alive
    ON messages (role)
    WHERE deleted_at IS NULL AND role = 'system';
