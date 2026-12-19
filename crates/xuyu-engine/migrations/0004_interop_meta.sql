-- 0004：NMAFC 互通元数据（T3A 桌面互通字段无损落点：seq/from/to/tau/state 等）
-- 不新增语义字段，仅保留桌面 Entry 原始参数，保证互通往返与备份恢复不丢。

ALTER TABLE memories ADD COLUMN meta TEXT NOT NULL DEFAULT '{}';
