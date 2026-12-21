-- 0005_m9_backend.sql（M9 后端补齐轮）：提示词包、分组实体、动态 visibility/评论/点赞。
-- 只增不改；旧数据自动兼容（新列带默认值、新表空起步）。

-- ⑥ 提示词包（用户自建；混合语义：enabled=自动注入按 scope，临时注入走一次性参数不落库）
CREATE TABLE prompt_packs (
  id          TEXT PRIMARY KEY NOT NULL,
  name        TEXT NOT NULL,
  content     TEXT NOT NULL DEFAULT '',
  scope       TEXT NOT NULL DEFAULT 'global' CHECK (scope IN ('global', 'friend')),
  friend_id   TEXT,
  enabled     INTEGER NOT NULL DEFAULT 1,
  order_index INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  deleted_at  INTEGER
);
CREATE INDEX idx_prompt_packs_scope ON prompt_packs (scope, friend_id, enabled, deleted_at);

-- ⑧ 分组实体表（空组持久化、删组/改名、进备份导入）
CREATE TABLE friend_groups (
  id         TEXT PRIMARY KEY NOT NULL,
  name       TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE UNIQUE INDEX idx_friend_groups_name ON friend_groups (name) WHERE deleted_at IS NULL;

-- ⑦ 动态 visibility（all=全部朋友 / private=仅自己）+ 评论 + 点赞
ALTER TABLE moments ADD COLUMN visibility TEXT NOT NULL DEFAULT 'all';

CREATE TABLE moment_comments (
  id               TEXT PRIMARY KEY NOT NULL,
  moment_id        TEXT NOT NULL,
  author_kind      TEXT NOT NULL DEFAULT 'me' CHECK (author_kind IN ('me', 'friend')),
  author_friend_id TEXT,
  content          TEXT NOT NULL,
  created_at       INTEGER NOT NULL,
  deleted_at       INTEGER
);
CREATE INDEX idx_moment_comments ON moment_comments (moment_id, deleted_at, created_at);

CREATE TABLE moment_likes (
  moment_id        TEXT NOT NULL,
  liker_kind       TEXT NOT NULL DEFAULT 'me' CHECK (liker_kind IN ('me', 'friend')),
  liker_friend_id  TEXT,
  created_at       INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_moment_likes ON moment_likes (moment_id, liker_kind, COALESCE(liker_friend_id, ''));
