-- 絮语移动端 · SQLite schema v1（对应 S3 U 批数据模型）
-- 约定：
--   * 主键一律 UUID（TEXT）
--   * 时间一律毫秒时间戳（INTEGER）
--   * 软删除 deleted_at（NULL = 未删除）
--   * 每位朋友相关的业务表都带 friend_id，查询默认带 friend_id 条件
--   * providers 表只存 key_ref（Keystore 引用），永不存 Key 明文

-- ① 朋友（含人设） ----------------------------------------------------------
CREATE TABLE friends (
  id             TEXT PRIMARY KEY NOT NULL,
  name           TEXT NOT NULL,
  remark         TEXT,
  avatar_path    TEXT,
  cover_path     TEXT,
  signature      TEXT,
  gender         TEXT,
  age            INTEGER,
  birthday       TEXT,
  region         TEXT,
  tags           TEXT NOT NULL DEFAULT '[]',      -- JSON 数组
  group_name     TEXT,
  persona        TEXT NOT NULL DEFAULT '{}',      -- JSON：人设全字段（结构化 / 自由文本）
  schedule       TEXT NOT NULL DEFAULT '{}',      -- JSON：作息，驱动清醒/休息状态点
  model_binding  TEXT,                            -- JSON：{provider_id, model, context_window}（N5B 逐朋友绑定，可覆盖窗口）
  is_pinned      INTEGER NOT NULL DEFAULT 0,
  is_muted       INTEGER NOT NULL DEFAULT 0,
  sort_order     INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  deleted_at     INTEGER
);
CREATE INDEX idx_friends_deleted ON friends (deleted_at);

CREATE VIRTUAL TABLE friends_fts USING fts5(
  name, remark, signature,
  content='friends', content_rowid='rowid', tokenize='trigram'
);
CREATE TRIGGER friends_fts_ai AFTER INSERT ON friends BEGIN
  INSERT INTO friends_fts(rowid, name, remark, signature)
  VALUES (new.rowid, new.name, coalesce(new.remark, ''), coalesce(new.signature, ''));
END;
CREATE TRIGGER friends_fts_ad AFTER DELETE ON friends BEGIN
  INSERT INTO friends_fts(friends_fts, rowid, name, remark, signature)
  VALUES ('delete', old.rowid, old.name, coalesce(old.remark, ''), coalesce(old.signature, ''));
END;
CREATE TRIGGER friends_fts_au AFTER UPDATE ON friends BEGIN
  INSERT INTO friends_fts(friends_fts, rowid, name, remark, signature)
  VALUES ('delete', old.rowid, old.name, coalesce(old.remark, ''), coalesce(old.signature, ''));
  INSERT INTO friends_fts(rowid, name, remark, signature)
  VALUES (new.rowid, new.name, coalesce(new.remark, ''), coalesce(new.signature, ''));
END;

-- ② 会话 --------------------------------------------------------------------
CREATE TABLE conversations (
  id                   TEXT PRIMARY KEY NOT NULL,
  friend_id            TEXT NOT NULL,
  title                TEXT,
  last_message_at      INTEGER,
  last_message_preview TEXT,
  unread_count         INTEGER NOT NULL DEFAULT 0,
  is_pinned            INTEGER NOT NULL DEFAULT 0,
  is_muted             INTEGER NOT NULL DEFAULT 0,
  draft                TEXT,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL,
  deleted_at           INTEGER,
  FOREIGN KEY (friend_id) REFERENCES friends (id)
);
CREATE INDEX idx_conversations_friend
  ON conversations (friend_id, deleted_at, last_message_at DESC);

-- ③ 消息（一表全含：文本/图片/语音/表情/红包转账/思考/失败状态/usage） --------
CREATE TABLE messages (
  id                TEXT PRIMARY KEY NOT NULL,
  friend_id         TEXT NOT NULL,
  conversation_id   TEXT NOT NULL,
  role              TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  content           TEXT NOT NULL DEFAULT '',
  content_type      TEXT NOT NULL DEFAULT 'text'
                    CHECK (content_type IN ('text', 'image', 'voice', 'emoji', 'redpacket', 'transfer', 'card')),
  status            TEXT NOT NULL DEFAULT 'done'
                    CHECK (status IN ('generating', 'done', 'stopped', 'failed')),
  reply_group_id    TEXT,                         -- 拆条回复同组，仅在最后一条下显示本轮 Token
  parent_message_id TEXT,
  quote_message_id  TEXT,
  input_tokens      INTEGER,
  output_tokens     INTEGER,
  total_tokens      INTEGER,
  usage_source      TEXT CHECK (usage_source IS NULL OR usage_source = 'api'), -- 只认模型 API 真实 usage（T5B），无 estimated
  model             TEXT,
  meta              TEXT NOT NULL DEFAULT '{}',  -- JSON：思考内容、错误码、附件引用等
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  deleted_at        INTEGER,
  FOREIGN KEY (friend_id) REFERENCES friends (id),
  FOREIGN KEY (conversation_id) REFERENCES conversations (id)
);
CREATE INDEX idx_messages_friend_conv_time
  ON messages (friend_id, conversation_id, created_at DESC);
CREATE INDEX idx_messages_friend_time ON messages (friend_id, created_at DESC);
CREATE INDEX idx_messages_reply_group ON messages (reply_group_id);

CREATE VIRTUAL TABLE messages_fts USING fts5(
  content,
  content='messages', content_rowid='rowid', tokenize='trigram'
);
CREATE TRIGGER messages_fts_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, content) VALUES (new.rowid, new.content);
END;
CREATE TRIGGER messages_fts_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
END;
CREATE TRIGGER messages_fts_au AFTER UPDATE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
  INSERT INTO messages_fts(rowid, content) VALUES (new.rowid, new.content);
END;

-- ④ 长期记忆（对齐桌面 NMAFC：tau 0/1/2、weight=LTP 计数、source_message_ids 回溯） --
CREATE TABLE memories (
  id                 TEXT PRIMARY KEY NOT NULL,
  friend_id          TEXT NOT NULL,
  layer              INTEGER NOT NULL DEFAULT 1 CHECK (layer IN (0, 1, 2)),
  weight             REAL NOT NULL DEFAULT 1.0,
  importance         REAL NOT NULL DEFAULT 0.5,
  last_turn          INTEGER NOT NULL DEFAULT 0,
  source_message_ids TEXT NOT NULL DEFAULT '[]',  -- JSON：编号回溯
  content            TEXT NOT NULL,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  deleted_at         INTEGER,
  FOREIGN KEY (friend_id) REFERENCES friends (id)
);
CREATE INDEX idx_memories_friend_layer ON memories (friend_id, layer, deleted_at);

-- ⑤ 滚动摘要（本地抽取 / LLM 两种方式并存） ---------------------------------
CREATE TABLE summaries (
  id               TEXT PRIMARY KEY NOT NULL,
  friend_id        TEXT NOT NULL,
  conversation_id  TEXT NOT NULL,
  content          TEXT NOT NULL,
  method           TEXT NOT NULL DEFAULT 'local' CHECK (method IN ('local', 'llm')),
  range_start_turn INTEGER NOT NULL DEFAULT 0,
  range_end_turn   INTEGER NOT NULL DEFAULT 0,
  token_count      INTEGER,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  deleted_at       INTEGER,
  FOREIGN KEY (friend_id) REFERENCES friends (id),
  FOREIGN KEY (conversation_id) REFERENCES conversations (id)
);
CREATE INDEX idx_summaries_friend ON summaries (friend_id, conversation_id, deleted_at);

-- ⑥ 世界书条目 + 触发索引 ----------------------------------------------------
CREATE TABLE lorebook_entries (
  id          TEXT PRIMARY KEY NOT NULL,
  friend_id   TEXT NOT NULL,
  title       TEXT NOT NULL DEFAULT '',
  keywords    TEXT NOT NULL DEFAULT '[]',         -- JSON 数组：触发关键词
  content     TEXT NOT NULL DEFAULT '',
  is_constant INTEGER NOT NULL DEFAULT 0,         -- 1 = 常驻条目
  priority    INTEGER NOT NULL DEFAULT 100,
  order_index INTEGER NOT NULL DEFAULT 0,
  enabled     INTEGER NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  deleted_at  INTEGER,
  FOREIGN KEY (friend_id) REFERENCES friends (id)
);
CREATE INDEX idx_lorebook_friend ON lorebook_entries (friend_id, enabled, deleted_at);

CREATE TABLE lorebook_triggers (
  keyword   TEXT NOT NULL,
  entry_id  TEXT NOT NULL,
  friend_id TEXT NOT NULL,
  PRIMARY KEY (keyword, entry_id),
  FOREIGN KEY (entry_id) REFERENCES lorebook_entries (id) ON DELETE CASCADE,
  FOREIGN KEY (friend_id) REFERENCES friends (id)
);
CREATE INDEX idx_lorebook_triggers_lookup ON lorebook_triggers (friend_id, keyword);

-- ⑦ 动态（friend_id 可空：NULL = 我；作者身份与图片文件引用分开存） ------------
CREATE TABLE moments (
  id          TEXT PRIMARY KEY NOT NULL,
  friend_id   TEXT,
  author_type TEXT NOT NULL DEFAULT 'me' CHECK (author_type IN ('me', 'friend')),
  content     TEXT NOT NULL DEFAULT '',
  images      TEXT NOT NULL DEFAULT '[]',         -- JSON 数组：本地图片文件引用
  location    TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  deleted_at  INTEGER,
  FOREIGN KEY (friend_id) REFERENCES friends (id)
);
CREATE INDEX idx_moments_time ON moments (deleted_at, created_at DESC);
CREATE INDEX idx_moments_friend ON moments (friend_id, deleted_at, created_at DESC);

-- ⑧ 模型服务商（无 Key 明文，只存 Keystore 引用 key_ref） ----------------------
CREATE TABLE providers (
  id             TEXT PRIMARY KEY NOT NULL,
  name           TEXT NOT NULL,
  preset_id      TEXT,
  base_url       TEXT NOT NULL DEFAULT '',
  key_ref        TEXT,
  model          TEXT,
  context_window INTEGER,
  enabled        INTEGER NOT NULL DEFAULT 1,
  sort_order     INTEGER NOT NULL DEFAULT 0,
  meta           TEXT NOT NULL DEFAULT '{}',
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  deleted_at     INTEGER,
  CHECK (key_ref IS NULL OR length(key_ref) <= 128)
);

-- ⑨ 已装插件（仅 主题 / 提示词 / 表情 三类） --------------------------------
CREATE TABLE plugins (
  id           TEXT PRIMARY KEY NOT NULL,
  plugin_id    TEXT NOT NULL,
  name         TEXT NOT NULL DEFAULT '',
  version      TEXT NOT NULL DEFAULT '',
  kind         TEXT NOT NULL CHECK (kind IN ('theme', 'prompt', 'emoji')),
  enabled      INTEGER NOT NULL DEFAULT 1,
  install_path TEXT NOT NULL DEFAULT '',
  manifest     TEXT NOT NULL DEFAULT '{}',
  installed_at INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  deleted_at   INTEGER
);
CREATE INDEX idx_plugins_kind ON plugins (kind, deleted_at);
CREATE INDEX idx_plugins_plugin_id ON plugins (plugin_id);

-- ⑩ 设置（全局键值） --------------------------------------------------------
CREATE TABLE settings (
  key        TEXT PRIMARY KEY NOT NULL,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);