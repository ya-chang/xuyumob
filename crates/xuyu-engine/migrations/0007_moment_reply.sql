-- 0007_moment_reply.sql（1.0.14）：评论回复对象。只增不改，旧行三列 NULL=非回复。
-- reply_to_name 为发表时昵称快照（朋友删除/改名后仍可显示；读侧优先实时备注/网名）。
ALTER TABLE moment_comments ADD COLUMN reply_to_kind TEXT CHECK (reply_to_kind IN ('me', 'friend'));
ALTER TABLE moment_comments ADD COLUMN reply_to_friend_id TEXT;
ALTER TABLE moment_comments ADD COLUMN reply_to_name TEXT;
