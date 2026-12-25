//! NMAFC 记忆的 SQLite 存储层（M1-D 移植改造点，见报告）。
//!
//! 映射：mem 条目 → memories 表；sum 条目 → summaries 表（method/token_count 语义保留）；
//! raw 环形缓冲（含 uses/lr 检索计数）→ memory_raw 表 JSON 快照；
//! 倒排索引为派生数据，加载时 rebuild_index 重建。save 为整会话快照写
//! （mem/sum 按 friend 全量替换 + raw upsert），单事务提交。

use std::sync::{Arc, Mutex};

use rusqlite::{params, OptionalExtension};

use crate::db::Database;
use crate::engine::memory::{layer_name, Entry, MemoryStore, RawMessage, SessionMemory};
use crate::error::Result;
use crate::time::now_ms;

pub struct SqliteMemoryStore {
    db: Arc<Mutex<Database>>,
}

impl SqliteMemoryStore {
    pub fn new(db: Arc<Mutex<Database>>) -> Self {
        Self { db }
    }

    /// 1.0.31 B 融入：标题卡/superseded 标记落 memories.meta JSON
    /// （{"title":..,"state":..}，保留 meta 里其他键，不加迁移）。
    fn meta_for(entry: &Entry, existing_meta: &str) -> String {
        let mut map: serde_json::Map<String, serde_json::Value> =
            serde_json::from_str(existing_meta).unwrap_or_default();
        if entry.title.trim().is_empty() {
            map.remove("title");
        } else {
            map.insert(
                "title".to_string(),
                serde_json::Value::String(entry.title.clone()),
            );
        }
        if entry.is_superseded() {
            map.insert(
                "state".to_string(),
                serde_json::Value::String("superseded".to_string()),
            );
        } else {
            map.remove("state");
        }
        serde_json::Value::Object(map).to_string()
    }

    fn parse_meta(meta: &str) -> (String, String) {
        let value: serde_json::Value = serde_json::from_str(meta).unwrap_or_default();
        let title = value
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let state = if value.get("state").and_then(|v| v.as_str()) == Some("superseded") {
            "superseded".to_string()
        } else {
            String::new()
        };
        (title, state)
    }

    /// 粗略 token 估算（M2 审计⑤修正口径）：中文约 1 字 1 token，非 CJK 约 4 字符 1 token。
    /// 原 chars/2 对中文低估一半。仅用于无真实 usage 的摘要行参考值。
    fn est_tokens(text: &str) -> i64 {
        let mut cjk = 0i64;
        let mut other = 0i64;
        for ch in text.chars() {
            if ch.is_whitespace() {
                continue;
            }
            if (ch as u32) >= 0x2e80 {
                cjk += 1;
            } else {
                other += 1;
            }
        }
        let n = cjk + (other + 3) / 4;
        if n == 0 {
            1
        } else {
            n
        }
    }

    fn load_session_inner(&self, friend_id: &str) -> Result<SessionMemory> {
        let db = self.db.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let conn = db.conn();
        let mut sess = SessionMemory::default();

        let raw_json: Option<String> = conn
            .query_row(
                "SELECT raw_json FROM memory_raw WHERE friend_id = ?1",
                params![friend_id],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(raw_json) = raw_json {
            if let Ok(raw) = serde_json::from_str::<Vec<RawMessage>>(&raw_json) {
                sess.raw = raw;
            }
        }

        let mut stmt = conn.prepare(
            "SELECT content, category, use_count, layer, last_turn, importance, last_used, created_at, source_message_ids, meta
             FROM memories WHERE friend_id = ?1 AND deleted_at IS NULL ORDER BY created_at, id",
        )?;
        let rows = stmt.query_map(params![friend_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, f64>(5)?,
                row.get::<_, i64>(6)?,
                row.get::<_, i64>(7)?,
                row.get::<_, String>(8)?,
                row.get::<_, String>(9)?,
            ))
        })?;
        for row in rows {
            let (content, category, use_count, layer, last_turn, importance, last_used, created_at, src_json, meta) = row?;
            let (title, state) = Self::parse_meta(&meta);
            let tau = layer as u8;
            sess.mem.push(Entry {
                c: content,
                cat: category,
                from: 0,
                to: 0,
                src_ids: serde_json::from_str(&src_json).unwrap_or_default(),
                seq: 0,
                ts: created_at,
                w: 1.0,
                k: use_count as u32,
                tau,
                layer: layer_name(tau).to_string(),
                lr: last_turn,
                imp: importance as i32,
                lu: last_used,
                state,
                method: String::new(),
                tokens: None,
                title,
            });
        }

        let mut stmt = conn.prepare(
            "SELECT content, method, range_start_turn, range_end_turn, token_count, seq, src_ids,
                    weight, use_count, layer, last_turn, importance, last_used, state, created_at
             FROM summaries WHERE friend_id = ?1 AND deleted_at IS NULL ORDER BY seq, created_at",
        )?;
        let rows = stmt.query_map(params![friend_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, Option<i64>>(4)?,
                row.get::<_, i64>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, f64>(7)?,
                row.get::<_, i64>(8)?,
                row.get::<_, i64>(9)?,
                row.get::<_, i64>(10)?,
                row.get::<_, f64>(11)?,
                row.get::<_, i64>(12)?,
                row.get::<_, String>(13)?,
                row.get::<_, i64>(14)?,
            ))
        })?;
        for row in rows {
            let (content, method, from, to, token_count, seq, src_json, weight, use_count, layer, last_turn, importance, last_used, state, created_at) = row?;
            let tau = layer as u8;
            sess.sum.push(Entry {
                c: content,
                cat: String::new(),
                from,
                to,
                src_ids: serde_json::from_str(&src_json).unwrap_or_default(),
                seq: seq as usize,
                ts: created_at,
                w: weight,
                k: use_count as u32,
                tau,
                layer: layer_name(tau).to_string(),
                lr: last_turn,
                imp: importance as i32,
                lu: last_used,
                state,
                method,
                tokens: token_count,
                title: String::new(),
            });
        }

        Ok(sess)
    }

    fn save_session_inner(&self, friend_id: &str, sess: &SessionMemory) -> Result<()> {
        let mut db = self.db.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let now = now_ms();
        db.with_transaction(|tx| {
            // M5 修复轮 P1-17：增量同步——旧实现每轮 DELETE 全表重插全部条目（写放大，
            // 长聊记忆越大越慢）。按内容匹配：仅插入新增、删除消失、元数据变化才 UPDATE。
            // 元组末两项：category / 是否已软删——锚点合并保护用（见下方删除循环）。
            let mut existing_mem: std::collections::HashMap<
                String,
                (String, f64, f64, i64, i64, i64, i64, String, bool, String, String),
            > = std::collections::HashMap::new();
            {
                let mut stmt = tx.prepare(
                    "SELECT id, content, weight, importance, last_turn, use_count, last_used, layer,
                            category, deleted_at, source_message_ids, meta
                     FROM memories WHERE friend_id = ?1",
                )?;
                let rows = stmt.query_map(params![friend_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, f64>(2)?,
                        row.get::<_, f64>(3)?,
                        row.get::<_, i64>(4)?,
                        row.get::<_, i64>(5)?,
                        row.get::<_, i64>(6)?,
                        row.get::<_, i64>(7)?,
                        row.get::<_, String>(8)?,
                        row.get::<_, Option<i64>>(9)?.is_some(),
                        row.get::<_, String>(10)?,
                        row.get::<_, String>(11)?,
                    ))
                })?;
                for row in rows {
                    let (id, content, w, imp, lr, k, lu, tau, cat, deleted, src, meta) = row?;
                    existing_mem.insert(
                        content,
                        (id, w, imp, lr, k, lu, tau, cat, deleted, src, meta),
                    );
                }
            }
            let keep_mem: std::collections::HashSet<String> =
                sess.mem.iter().map(|e| e.c.clone()).collect();
            for entry in &sess.mem {
                match existing_mem.get(&entry.c) {
                    // 锚点行元数据归 m9_ops 管理：引擎会话里的同内容条目不得
                    // 把锚点降层/改权重（category='anchor' 且未软删时跳过 UPDATE）。
                    Some((id, _, _, _, _, _, _, cat, deleted, src, _))
                        if cat == "anchor" && !deleted =>
                    {
                        // 锚点元数据仍归 m9_ops；仅溯源回填例外（压测 B10）：
                        // 库内 src 为空而引擎条目有来源时补写，不动层/权重。
                        if (src.is_empty() || src == "[]") && !entry.src_ids.is_empty() {
                            tx.execute(
                                "UPDATE memories SET source_message_ids = ?1 WHERE id = ?2",
                                params![
                                    serde_json::to_string(&entry.src_ids)
                                        .unwrap_or_else(|_| "[]".to_string()),
                                    id
                                ],
                            )?;
                        }
                    }
                    Some((id, w, imp, lr, k, lu, tau, _, _, src, meta)) => {
                        // 压测 B10：src_ids 变化也须落库——旧实现 UPDATE 不含
                        // source_message_ids，已有行溯源永远停在 '[]'。
                        let src_json = serde_json::to_string(&entry.src_ids)
                            .unwrap_or_else(|_| "[]".to_string());
                        // B 融入：title/state 变化（新标 superseded、复活、
                        // 标题回填）也须落 meta，否则重载旧值复活注入。
                        let new_meta = Self::meta_for(entry, meta);
                        let changed = *w != entry.w
                            || *imp != entry.imp as f64
                            || *lr != entry.lr
                            || *k != entry.k as i64
                            || *lu != entry.lu
                            || *tau != entry.tau as i64
                            || *src != src_json
                            || *meta != new_meta;
                        if changed {
                            tx.execute(
                                "UPDATE memories SET weight = ?1, importance = ?2, last_turn = ?3,
                                        use_count = ?4, last_used = ?5, layer = ?6, updated_at = ?7,
                                        source_message_ids = ?8, meta = ?9
                                 WHERE id = ?10",
                                params![
                                    entry.w,
                                    entry.imp as f64,
                                    entry.lr,
                                    entry.k as i64,
                                    entry.lu,
                                    entry.tau as i64,
                                    now,
                                    src_json,
                                    new_meta,
                                    id
                                ],
                            )?;
                        }
                    }
                    None => {
                        tx.execute(
                            "INSERT INTO memories (id, friend_id, content, layer, weight, importance, last_turn, source_message_ids, created_at, updated_at, category, use_count, last_used, meta)
                             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
                            params![
                                uuid_v4(),
                                friend_id,
                                entry.c,
                                entry.tau as i64,
                                entry.w,
                                entry.imp as f64,
                                entry.lr,
                                serde_json::to_string(&entry.src_ids).unwrap_or_else(|_| "[]".to_string()),
                                entry.ts,
                                now,
                                entry.cat,
                                entry.k as i64,
                                entry.lu,
                                Self::meta_for(entry, "{}"),
                            ],
                        )?;
                    }
                }
            }
            for (content, (id, _, _, _, _, _, _, cat, deleted, _, _)) in &existing_mem {
                if keep_mem.contains(content) {
                    continue;
                }
                // 锚点缓存吞没修复：锚点由 m9_ops 直写库，引擎缓存会话可能
                // 尚未包含它——「会话里没有」不等于「应删除」，未软删的锚点
                // 行不得被整会话快照保存物理删除（桥层另做缓存失效双保险）。
                // 已软删的锚点不在会话中时照常物理清理。
                if cat == "anchor" && !deleted {
                    continue;
                }
                tx.execute("DELETE FROM memories WHERE id = ?1", params![id])?;
            }

            // M5 修复轮 P1-17：摘要同样增量同步（旧每轮 DELETE 全表重插）。
            // M5 修复轮 P0 新增：summaries.conversation_id NOT NULL，旧 INSERT 缺列
            // 导致摘要保存必失败（save 静默吞错→摘要从不落库）。取朋友当前会话补上。
            let conversation_id =
                crate::db::chat_ops::ensure_conversation(tx, friend_id)?;
            let mut existing_sum: std::collections::HashMap<
                String,
                (String, f64, i64, i64, String, String),
            > = std::collections::HashMap::new();
            {
                let mut stmt = tx.prepare(
                    "SELECT id, content, weight, last_turn, last_used, state, src_ids
                     FROM summaries WHERE friend_id = ?1",
                )?;
                let rows = stmt.query_map(params![friend_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, f64>(2)?,
                        row.get::<_, i64>(3)?,
                        row.get::<_, i64>(4)?,
                        row.get::<_, String>(5)?,
                        row.get::<_, String>(6)?,
                    ))
                })?;
                for row in rows {
                    let (id, content, w, lr, lu, state, src) = row?;
                    existing_sum.insert(content, (id, w, lr, lu, state, src));
                }
            }
            let keep_sum: std::collections::HashSet<String> =
                sess.sum.iter().map(|e| e.c.clone()).collect();
            for entry in &sess.sum {
                let method = if entry.method.is_empty() { "local" } else { entry.method.as_str() };
                let token_count = if entry.method == "llm" {
                    entry.tokens
                } else {
                    entry.tokens.or(Some(Self::est_tokens(&entry.c)))
                };
                match existing_sum.get(&entry.c) {
                    Some((id, w, lr, lu, state, src)) => {
                        let src_json = serde_json::to_string(&entry.src_ids)
                            .unwrap_or_else(|_| "[]".to_string());
                        let changed = *w != entry.w
                            || *lr != entry.lr
                            || *lu != entry.lu
                            || *state != entry.state
                            || *src != src_json;
                        if changed {
                            tx.execute(
                                "UPDATE summaries SET weight = ?1, last_turn = ?2, last_used = ?3,
                                        state = ?4, updated_at = ?5, src_ids = ?6 WHERE id = ?7",
                                params![
                                    entry.w, entry.lr, entry.lu, entry.state, now, src_json, id
                                ],
                            )?;
                        }
                    }
                    None => {
                        tx.execute(
                            "INSERT INTO summaries (id, friend_id, conversation_id, content, method, range_start_turn, range_end_turn, token_count, created_at, updated_at,
                                                    seq, src_ids, weight, use_count, layer, last_turn, last_used, importance, state)
                             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)",
                            params![
                                uuid_v4(),
                                friend_id,
                                conversation_id,
                                entry.c,
                                method,
                                entry.from,
                                entry.to,
                                token_count,
                                entry.ts,
                                now,
                                entry.seq as i64,
                                serde_json::to_string(&entry.src_ids).unwrap_or_else(|_| "[]".to_string()),
                                entry.w,
                                entry.k as i64,
                                entry.tau as i64,
                                entry.lr,
                                entry.lu,
                                entry.imp as f64,
                                entry.state,
                            ],
                        )?;
                    }
                }
            }
            for (content, (id, ..)) in &existing_sum {
                if !keep_sum.contains(content) {
                    tx.execute("DELETE FROM summaries WHERE id = ?1", params![id])?;
                }
            }

            let raw_json = serde_json::to_string(&sess.raw).unwrap_or_else(|_| "[]".to_string());
            tx.execute(
                "INSERT INTO memory_raw (friend_id, raw_json, updated_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(friend_id) DO UPDATE SET raw_json = excluded.raw_json, updated_at = excluded.updated_at",
                params![friend_id, raw_json, now],
            )?;
            Ok(())
        })
    }
}

impl MemoryStore for SqliteMemoryStore {
    fn load_session(&self, friend_id: &str) -> SessionMemory {
        self.load_session_checked(friend_id).0
    }

    /// M5 修复轮 P0-5：返回加载成败。失败时 caller 不得缓存/回写（防清库）。
    fn load_session_checked(&self, friend_id: &str) -> (SessionMemory, bool) {
        match self.load_session_inner(friend_id) {
            Ok(mut sess) => {
                crate::engine::memory::rebuild_index(&mut sess, friend_id);
                (sess, true)
            }
            Err(_) => (SessionMemory::default(), false),
        }
    }

    fn save_session(&self, friend_id: &str, sess: &SessionMemory) {
        if let Err(e) = self.save_session_inner(friend_id, sess) {
            eprintln!("[diag] save_session error: {e:?}");
        }
    }
}

/// UUID v4（复用 uuid 依赖）。
fn uuid_v4() -> String {
    uuid::Uuid::new_v4().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::m9_ops;

    fn setup() -> (tempfile::TempDir, Arc<Mutex<Database>>, SqliteMemoryStore) {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open_in_memory().unwrap();
        db.migrate(dir.path()).unwrap();
        let now = now_ms();
        db.conn()
            .execute(
                "INSERT INTO friends (id, name, persona, schedule, tags, created_at, updated_at)
                 VALUES ('f1', '小明', '{}', '{}', '[]', ?1, ?1)",
                params![now],
            )
            .unwrap();
        let db = Arc::new(Mutex::new(db));
        let store = SqliteMemoryStore::new(db.clone());
        (dir, db, store)
    }

    fn anchor_rows(db: &Arc<Mutex<Database>>) -> Vec<(String, i64)> {
        let db = db.lock().unwrap();
        let mut stmt = db
            .conn()
            .prepare(
                "SELECT content, layer FROM memories
                 WHERE friend_id = 'f1' AND category = 'anchor' AND deleted_at IS NULL",
            )
            .unwrap();
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<std::result::Result<Vec<_>, _>>()
            .unwrap()
    }

    /// 锚点缓存吞没回归：会话已缓存（不含锚点）时锚点直写库，
    /// 下轮整会话保存不得把锚点物理删除；重载后锚点进会话且保持 layer 0。
    #[test]
    fn anchor_added_directly_to_db_survives_stale_session_save() {
        let (_dir, db, store) = setup();
        // 模拟已缓存的引擎会话：只有一条普通记忆，没有锚点。
        let mut sess = SessionMemory::default();
        sess.mem.push(Entry::new_memory("关系", "普通记忆条目", 5, 1));
        store.save_session("f1", &sess);

        // 会话存续期间锚点直写库（m9_ops 路径）。
        {
            let db = db.lock().unwrap();
            m9_ops::add_anchor(db.conn(), "f1", "生日是 3 月 5 日").unwrap();
        }

        // 下轮保存仍是旧缓存会话（不含锚点）——旧实现在此物理删除锚点。
        store.save_session("f1", &sess);
        assert_eq!(
            anchor_rows(&db),
            vec![("生日是 3 月 5 日".to_string(), 0)],
            "直写锚点不得被旧缓存会话保存吞没"
        );

        // 重载（桥层失效缓存后）锚点进入会话，再保存仍保持 layer 0 不降层。
        let loaded = store.load_session("f1");
        assert!(
            loaded.mem.iter().any(|e| e.c == "生日是 3 月 5 日" && e.tau == 0),
            "重载后锚点应以核心层进入会话"
        );
        store.save_session("f1", &loaded);
        assert_eq!(anchor_rows(&db), vec![("生日是 3 月 5 日".to_string(), 0)]);

        // 锚点软删后，旧会话保存不得复活它（deleted_at 保留）。
        {
            let db = db.lock().unwrap();
            let id = m9_ops::list_memory_entries(db.conn(), "f1", Some(0)).unwrap()[0]
                .id
                .clone();
            assert!(m9_ops::delete_anchor(db.conn(), "f1", &id).unwrap());
        }
        store.save_session("f1", &loaded);
        assert!(anchor_rows(&db).is_empty(), "已删锚点不得被旧会话复活");
    }

    /// 1.0.31 B 融入：title/superseded 经 memories.meta 落库往返，
    /// 重载后旧值仍标 superseded（不复活注入）；复活后标记清除。
    #[test]
    fn title_and_superseded_meta_roundtrip() {
        let (_dir, _db, store) = setup();
        let mut sess = SessionMemory::default();
        let mut old = Entry::new_memory("生日", "生日：3月7日", 9, 1);
        old.tau = 0;
        old.state = "superseded".to_string();
        let mut new = Entry::new_memory("生日", "生日：4月1日", 9, 2);
        new.tau = 0;
        sess.mem.push(old);
        sess.mem.push(new);
        store.save_session("f1", &sess);
        let loaded = store.load_session("f1");
        let old = loaded.mem.iter().find(|e| e.c.contains("3月7日")).unwrap();
        assert!(old.is_superseded(), "重载旧值仍 superseded");
        assert_eq!(old.title, "生日：3月7日");
        let new = loaded.mem.iter().find(|e| e.c.contains("4月1日")).unwrap();
        assert!(!new.is_superseded());
        // 复活：清标记再存，重载不再 superseded。
        let mut sess = loaded;
        for e in sess.mem.iter_mut() {
            e.state = String::new();
        }
        store.save_session("f1", &sess);
        let loaded = store.load_session("f1");
        assert!(loaded.mem.iter().all(|e| !e.is_superseded()));
    }
}
