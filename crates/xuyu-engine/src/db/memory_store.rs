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
        let db = self.db.lock().expect("db mutex poisoned");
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
            "SELECT content, category, use_count, layer, last_turn, importance, last_used, created_at, source_message_ids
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
            ))
        })?;
        for row in rows {
            let (content, category, use_count, layer, last_turn, importance, last_used, created_at, src_json) = row?;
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
                state: String::new(),
                method: String::new(),
                tokens: None,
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
            });
        }

        Ok(sess)
    }

    fn save_session_inner(&self, friend_id: &str, sess: &SessionMemory) -> Result<()> {
        let mut db = self.db.lock().expect("db mutex poisoned");
        let now = now_ms();
        db.with_transaction(|tx| {
            // M5 修复轮 P1-17：增量同步——旧实现每轮 DELETE 全表重插全部条目（写放大，
            // 长聊记忆越大越慢）。按内容匹配：仅插入新增、删除消失、元数据变化才 UPDATE。
            let mut existing_mem: std::collections::HashMap<
                String,
                (String, f64, f64, i64, i64, i64, i64),
            > = std::collections::HashMap::new();
            {
                let mut stmt = tx.prepare(
                    "SELECT id, content, weight, importance, last_turn, use_count, last_used, layer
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
                    ))
                })?;
                for row in rows {
                    let (id, content, w, imp, lr, k, lu, tau) = row?;
                    existing_mem.insert(content, (id, w, imp, lr, k, lu, tau));
                }
            }
            let keep_mem: std::collections::HashSet<String> =
                sess.mem.iter().map(|e| e.c.clone()).collect();
            for entry in &sess.mem {
                match existing_mem.get(&entry.c) {
                    Some((id, w, imp, lr, k, lu, tau)) => {
                        let changed = *w != entry.w
                            || *imp != entry.imp as f64
                            || *lr != entry.lr
                            || *k != entry.k as i64
                            || *lu != entry.lu
                            || *tau != entry.tau as i64;
                        if changed {
                            tx.execute(
                                "UPDATE memories SET weight = ?1, importance = ?2, last_turn = ?3,
                                        use_count = ?4, last_used = ?5, layer = ?6, updated_at = ?7
                                 WHERE id = ?8",
                                params![
                                    entry.w,
                                    entry.imp as f64,
                                    entry.lr,
                                    entry.k as i64,
                                    entry.lu,
                                    entry.tau as i64,
                                    now,
                                    id
                                ],
                            )?;
                        }
                    }
                    None => {
                        tx.execute(
                            "INSERT INTO memories (id, friend_id, content, layer, weight, importance, last_turn, source_message_ids, created_at, updated_at, category, use_count, last_used)
                             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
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
                            ],
                        )?;
                    }
                }
            }
            for (content, (id, ..)) in &existing_mem {
                if !keep_mem.contains(content) {
                    tx.execute("DELETE FROM memories WHERE id = ?1", params![id])?;
                }
            }

            // M5 修复轮 P1-17：摘要同样增量同步（旧每轮 DELETE 全表重插）。
            // M5 修复轮 P0 新增：summaries.conversation_id NOT NULL，旧 INSERT 缺列
            // 导致摘要保存必失败（save 静默吞错→摘要从不落库）。取朋友当前会话补上。
            let conversation_id =
                crate::db::chat_ops::ensure_conversation(tx, friend_id)?;
            let mut existing_sum: std::collections::HashMap<String, (String, f64, i64, i64, String)> =
                std::collections::HashMap::new();
            {
                let mut stmt = tx.prepare(
                    "SELECT id, content, weight, last_turn, last_used, state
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
                    ))
                })?;
                for row in rows {
                    let (id, content, w, lr, lu, state) = row?;
                    existing_sum.insert(content, (id, w, lr, lu, state));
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
                    Some((id, w, lr, lu, state)) => {
                        let changed = *w != entry.w
                            || *lr != entry.lr
                            || *lu != entry.lu
                            || *state != entry.state;
                        if changed {
                            tx.execute(
                                "UPDATE summaries SET weight = ?1, last_turn = ?2, last_used = ?3,
                                        state = ?4, updated_at = ?5 WHERE id = ?6",
                                params![entry.w, entry.lr, entry.lu, entry.state, now, id],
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
