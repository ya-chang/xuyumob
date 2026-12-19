-- 0003_m2_social.sql（M2 社交壳）：会话状态补充（草稿引用/末条角色/状态）。
-- 只增不改；conversations 的 pinned/muted/unread/draft/last_message_preview 与
-- moments 表均已由 0001 建好（moments.friend_id NULL=我，author_type 区分身份）。
-- 新列全部可空，旧数据自动兼容。

ALTER TABLE conversations ADD COLUMN draft_quote TEXT;
ALTER TABLE conversations ADD COLUMN last_role TEXT;
ALTER TABLE conversations ADD COLUMN last_status TEXT;
