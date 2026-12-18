-- 0002: NMAFC 记忆存储层（M1-D）。
-- memories/summaries 补齐桌面 NMAFC Entry 字段（三层衰减/LTP 计数/编号回溯），
-- memory_raw 存 raw 环形缓冲（含 uses/lr 检索计数语义）的 JSON 快照。
-- 倒排索引为派生数据，加载时重建，不落库。

ALTER TABLE memories ADD COLUMN category TEXT NOT NULL DEFAULT '';
ALTER TABLE memories ADD COLUMN use_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE memories ADD COLUMN last_used INTEGER NOT NULL DEFAULT 0;

ALTER TABLE summaries ADD COLUMN seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE summaries ADD COLUMN src_ids TEXT NOT NULL DEFAULT '[]';
ALTER TABLE summaries ADD COLUMN weight REAL NOT NULL DEFAULT 1.0;
ALTER TABLE summaries ADD COLUMN use_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE summaries ADD COLUMN layer INTEGER NOT NULL DEFAULT 1;
ALTER TABLE summaries ADD COLUMN last_turn INTEGER NOT NULL DEFAULT 0;
ALTER TABLE summaries ADD COLUMN last_used INTEGER NOT NULL DEFAULT 0;
ALTER TABLE summaries ADD COLUMN importance REAL NOT NULL DEFAULT 0.5;
ALTER TABLE summaries ADD COLUMN state TEXT NOT NULL DEFAULT 'done';

CREATE TABLE IF NOT EXISTS memory_raw (
    friend_id TEXT PRIMARY KEY,
    raw_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
) STRICT;
