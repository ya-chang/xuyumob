//! 数据层查询原语：所有朋友相关查询强制带 `friend_id` 条件，防止人设 / 记忆串联。

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::error::Result;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Friend {
    pub id: String,
    pub name: String,
    pub remark: Option<String>,
    pub signature: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

pub fn insert_friend(conn: &Connection, f: &Friend) -> Result<()> {
    conn.execute(
        "INSERT INTO friends (id, name, remark, signature, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![f.id, f.name, f.remark, f.signature, f.created_at, f.updated_at],
    )?;
    Ok(())
}

pub fn soft_delete_friend(conn: &Connection, friend_id: &str, now: i64) -> Result<usize> {
    let n = conn.execute(
        "UPDATE friends SET deleted_at = ?1, updated_at = ?1 WHERE id = ?2 AND deleted_at IS NULL",
        params![now, friend_id],
    )?;
    Ok(n)
}

pub fn insert_conversation(
    conn: &Connection,
    id: &str,
    friend_id: &str,
    now: i64,
) -> Result<()> {
    conn.execute(
        "INSERT INTO conversations (id, friend_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)",
        params![id, friend_id, now],
    )?;
    Ok(())
}

#[derive(Debug, Clone)]
pub struct NewMessage<'a> {
    pub id: &'a str,
    pub friend_id: &'a str,
    pub conversation_id: &'a str,
    pub role: &'a str,
    pub content: &'a str,
    pub created_at: i64,
}

pub fn insert_message(conn: &Connection, m: &NewMessage<'_>) -> Result<()> {
    conn.execute(
        "INSERT INTO messages (id, friend_id, conversation_id, role, content, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
        params![m.id, m.friend_id, m.conversation_id, m.role, m.content, m.created_at],
    )?;
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MessageRow {
    pub id: String,
    pub friend_id: String,
    pub conversation_id: String,
    pub role: String,
    pub content: String,
    pub status: String,
    pub created_at: i64,
}

/// 列出某位朋友的消息（强制 friend_id 隔离，按时间倒序分页）。
pub fn list_messages(
    conn: &Connection,
    friend_id: &str,
    conversation_id: Option<&str>,
    limit: u32,
    before_ms: Option<i64>,
) -> Result<Vec<MessageRow>> {
    let limit = limit.clamp(1, 500) as i64;
    // 压测 B3 同类：可选条件动态拼 SQL，参数化 OR 会使索引无法范围扫。
    let mut conds = String::new();
    let mut args: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(friend_id.to_string())];
    if let Some(conv) = conversation_id {
        args.push(Box::new(conv.to_string()));
        conds.push_str(&format!(" AND conversation_id = ?{}", args.len()));
    }
    if let Some(ms) = before_ms {
        args.push(Box::new(ms));
        conds.push_str(&format!(" AND created_at < ?{}", args.len()));
    }
    args.push(Box::new(limit));
    let mut stmt = conn.prepare(&format!(
        "SELECT id, friend_id, conversation_id, role, content, status, created_at
         FROM messages
         WHERE friend_id = ?1
           AND deleted_at IS NULL{conds}
         ORDER BY created_at DESC
         LIMIT ?{}",
        args.len()
    ))?;
    let params_ref: Vec<&dyn rusqlite::ToSql> = args.iter().map(|b| b.as_ref()).collect();
    let rows = stmt
        .query_map(params_ref.as_slice(), |row| {
            Ok(MessageRow {
                id: row.get(0)?,
                friend_id: row.get(1)?,
                conversation_id: row.get(2)?,
                role: row.get(3)?,
                content: row.get(4)?,
                status: row.get(5)?,
                created_at: row.get(6)?,
            })
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MessageHit {
    pub id: String,
    pub friend_id: String,
    pub conversation_id: String,
    pub content: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FriendHit {
    pub id: String,
    pub name: String,
    pub remark: Option<String>,
}

/// 朋友级模型绑定（N5B：无全局默认模型，每位朋友单独绑定服务商+模型）。
/// `context_window` 为该朋友对该模型上下文窗口的覆盖值（P12 可配；None = 用服务商配置）。
/// 规范口径 camelCase（providerId/model/contextWindow）；alias 兼容 M5 修复轮前的 snake_case 旧数据。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModelBinding {
    #[serde(alias = "provider_id")]
    pub provider_id: String,
    #[serde(alias = "model")]
    pub model: Option<String>,
    #[serde(alias = "context_window")]
    pub context_window: Option<i64>,
}

impl ModelBinding {
    pub fn to_json(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|_| "{}".to_string())
    }
}

/// 解析 `friends.model_binding` 列。容错：M0 曾只存 provider id 裸字符串，
/// 无 `{` 前缀时按 provider_id 解析；解析失败返回 None（视为未绑定）。
pub fn parse_model_binding(raw: Option<&str>) -> Option<ModelBinding> {
    let s = raw?.trim();
    if s.is_empty() {
        return None;
    }
    // "null"/"[]"/"123" 等 JSON 字面量不是裸 provider id，不得误报已绑定。
    if s == "null" || s.starts_with('[') {
        return None;
    }
    if s.starts_with('{') {
        return serde_json::from_str::<ModelBinding>(s)
            .ok()
            .filter(|b| !b.provider_id.trim().is_empty());
    }
    Some(ModelBinding {
        provider_id: s.to_string(),
        model: None,
        context_window: None,
    })
}

fn fts_query(input: &str) -> Option<String> {
    // 查询封顶：超长输入截断 token 数与单 token 长度，防构造巨大 FTS MATCH。
    let tokens: Vec<String> = input
        .split_whitespace()
        .take(16)
        .filter(|t| t.chars().count() >= 3)
        .map(|t| {
            let t: String = t.chars().take(64).collect();
            format!("\"{}\"", t.replace('"', "\"\""))
        })
        .collect();
    if tokens.is_empty() {
        None
    } else {
        Some(tokens.join(" "))
    }
}

/// 1–2 字短查询（trigram 索引最短 3 字）走 LIKE 兜底，返回转义后的模式。
fn like_patterns(input: &str) -> Vec<String> {
    input
        .split_whitespace()
        .take(16)
        .filter(|t| !t.is_empty() && t.chars().count() < 3)
        .map(|t| format!("%{}%", t.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")))
        .collect()
}

/// 消息搜索结果：truncated=true 表示短查询有界扫描被预算截断，
/// 更旧消息可能还有命中未扫到，调用方不得把 hits 当完整结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageSearch {
    pub hits: Vec<MessageHit>,
    #[serde(default)]
    pub truncated: bool,
}

/// 短查询 LIKE 有界扫描预算（与 social_ops::search_all 同口径）：
/// 1–2 字 trigram 不可用，旧实现在单个朋友范围内无上限逐行扫 content，
/// 稀有短词要扫完该朋友全部历史。现分块扫（新→旧），预算耗尽明示截断。
const SHORT_SCAN_BUDGET_MS: u64 = 100;
const SHORT_SCAN_CHUNK: i64 = 500;
const SHORT_SCAN_MAX_ROWS: i64 = 50_000;
/// FTS 候选封顶（见 search_messages_ex FTS 分支）：保搜索 <200ms。
const FTS_CANDIDATE_CAP: i64 = 1_000;

/// 在指定朋友的范围内全文搜索消息（FTS5 trigram + 短查询 LIKE 兜底，
/// 软删除与别的朋友的消息不会命中）。
/// 含 ≥3 字词时走 FTS（短词 LIKE 只过滤 FTS 候选，不全扫）；纯 1–2 字
/// 走有界分块 LIKE，截断情况见 search_messages_ex。本函数为兼容旧调用方
/// 保留，只回 hits——新调用方应改用 search_messages_ex 并处理 truncated。
pub fn search_messages(
    conn: &Connection,
    friend_id: &str,
    query: &str,
    limit: u32,
) -> Result<Vec<MessageHit>> {
    Ok(search_messages_ex(conn, friend_id, query, limit)?.hits)
}

pub fn search_messages_ex(
    conn: &Connection,
    friend_id: &str,
    query: &str,
    limit: u32,
) -> Result<MessageSearch> {
    let fts = fts_query(query);
    let likes = like_patterns(query);
    if fts.is_none() && likes.is_empty() {
        return Ok(MessageSearch {
            hits: Vec::new(),
            truncated: false,
        });
    }
    let limit = limit.clamp(1, 200) as i64;
    if fts.is_none() {
        // 纯短查询：有界分块 LIKE。
        let deadline =
            std::time::Instant::now() + std::time::Duration::from_millis(SHORT_SCAN_BUDGET_MS);
        return scan_messages_like_bounded(
            conn,
            friend_id,
            &likes,
            limit,
            deadline,
            SHORT_SCAN_CHUNK,
            SHORT_SCAN_MAX_ROWS,
        );
    }

    // FTS 候选封顶（同 social_ops）：常用词全量 JOIN+排序可达数秒；
    // 按 rowid 倒序取最新 FTS_CANDIDATE_CAP+1 个候选再过滤/排序，超封顶明示截断。
    // 短词 LIKE 只过滤候选集。注：候选为全局最新，单朋友命中可能被他人的
    // 大量同词消息挤出候选集——此时 truncated=true，不假装完整。
    let like_conds: Vec<String> = (0..likes.len())
        .map(|i| format!("m.content LIKE ?{} ESCAPE char(92)", 4 + i))
        .collect();
    let like_sql = if like_conds.is_empty() {
        String::new()
    } else {
        format!(" AND {}", like_conds.join(" AND "))
    };
    let sql = format!(
        "WITH f AS MATERIALIZED (
           SELECT rowid AS rid FROM messages_fts
           WHERE messages_fts MATCH ?1 ORDER BY rowid DESC LIMIT ?2)
         SELECT (SELECT COUNT(*) FROM f), m.id, m.friend_id, m.conversation_id, m.content, m.created_at
         FROM (SELECT 1 AS one) meta
         LEFT JOIN f ON 1 = 1
         LEFT JOIN messages m ON m.rowid = f.rid
           AND m.friend_id = ?3 AND m.deleted_at IS NULL{like_sql}
         ORDER BY m.created_at DESC"
    );
    let mut args: Vec<Box<dyn rusqlite::ToSql>> = vec![
        Box::new(fts.clone().unwrap_or_default()),
        Box::new(FTS_CANDIDATE_CAP + 1),
        Box::new(friend_id.to_string()),
    ];
    for p in &likes {
        args.push(Box::new(p.clone()));
    }
    let params_ref: Vec<&dyn rusqlite::ToSql> = args.iter().map(|b| b.as_ref()).collect();
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params_ref.as_slice(), |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, Option<String>>(4)?,
            row.get::<_, Option<i64>>(5)?,
        ))
    })?;
    let mut hits: Vec<MessageHit> = Vec::new();
    let mut capped = false;
    for row in rows {
        let (cnt, id, fid, conv, content, created_at) = row?;
        capped = cnt > FTS_CANDIDATE_CAP;
        if let (Some(id), Some(fid), Some(conv), Some(content), Some(created_at)) =
            (id, fid, conv, content, created_at)
        {
            if (hits.len() as i64) < limit {
                hits.push(MessageHit {
                    id,
                    friend_id: fid,
                    conversation_id: conv,
                    content,
                    created_at,
                });
            }
        }
    }
    Ok(MessageSearch {
        hits,
        truncated: capped,
    })
}

/// 单朋友范围内分块 LIKE 扫（新→旧，LIMIT 先行界定每块取 content 行数）。
/// 附件 data URL 正文排除在扫描外（非可搜文本，旧实现拿 base64 做 LIKE）。
fn scan_messages_like_bounded(
    conn: &Connection,
    friend_id: &str,
    likes: &[String],
    limit: i64,
    deadline: std::time::Instant,
    chunk: i64,
    max_rows: i64,
) -> Result<MessageSearch> {
    // ?1 friend_id, ?2/?3 游标, ?4 块大小, ?5.. LIKE 模式（多短词 AND，与旧语义一致）
    let like_conds: Vec<String> = (0..likes.len())
        .map(|i| format!("w.content LIKE ?{} ESCAPE char(92)", 5 + i))
        .collect();
    let sql = format!(
        "WITH w AS MATERIALIZED (
           SELECT rowid AS rid, id, friend_id, conversation_id, content, created_at FROM messages
           WHERE friend_id = ?1 AND deleted_at IS NULL
             AND substr(content, 1, 5) <> 'data:'
             AND (created_at, rowid) < (?2, ?3)
           ORDER BY created_at DESC, rowid DESC LIMIT ?4)
         SELECT meta.cnt, meta.last_created, meta.last_rid,
                w.id, w.friend_id, w.conversation_id, w.content, w.created_at
         FROM (SELECT COUNT(*) AS cnt,
                 (SELECT created_at FROM w ORDER BY created_at ASC, rid ASC LIMIT 1) AS last_created,
                 (SELECT rid FROM w ORDER BY created_at ASC, rid ASC LIMIT 1) AS last_rid
               FROM w) meta
         LEFT JOIN w ON {}
         ORDER BY w.created_at DESC, w.rid DESC",
        like_conds.join(" AND ")
    );
    let mut hits: Vec<MessageHit> = Vec::new();
    let mut cursor = (i64::MAX, i64::MAX);
    let mut scanned: i64 = 0;
    loop {
        let mut args: Vec<Box<dyn rusqlite::ToSql>> = vec![
            Box::new(friend_id.to_string()),
            Box::new(cursor.0),
            Box::new(cursor.1),
            Box::new(chunk),
        ];
        for p in likes {
            args.push(Box::new(p.clone()));
        }
        let params_ref: Vec<&dyn rusqlite::ToSql> = args.iter().map(|b| b.as_ref()).collect();
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params_ref.as_slice(), |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, Option<i64>>(1)?,
                row.get::<_, Option<i64>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, Option<i64>>(7)?,
            ))
        })?;
        let mut cnt = 0i64;
        let mut last = (0i64, 0i64);
        for row in rows {
            let (c, lc, lr, id, fid, conv, content, created_at) = row?;
            cnt = c;
            last = (lc.unwrap_or(0), lr.unwrap_or(0));
            if let (Some(id), Some(fid), Some(conv), Some(content), Some(created_at)) =
                (id, fid, conv, content, created_at)
            {
                if (hits.len() as i64) < limit {
                    hits.push(MessageHit {
                        id,
                        friend_id: fid,
                        conversation_id: conv,
                        content,
                        created_at,
                    });
                }
            }
        }
        scanned += cnt;
        if (hits.len() as i64) >= limit || cnt < chunk {
            return Ok(MessageSearch {
                hits,
                truncated: false,
            });
        }
        if scanned >= max_rows || std::time::Instant::now() >= deadline {
            return Ok(MessageSearch {
                hits,
                truncated: true,
            });
        }
        cursor = last;
    }
}

#[cfg(test)]
mod short_search_tests {
    use super::*;
    use std::time::{Duration, Instant};

    fn setup(n: i64) -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE messages (id TEXT PRIMARY KEY, friend_id TEXT, conversation_id TEXT,
               role TEXT, content TEXT, created_at INTEGER, deleted_at INTEGER);
             CREATE INDEX idx_messages_friend_time ON messages (friend_id, created_at DESC);
             CREATE VIRTUAL TABLE messages_fts USING fts5(content, tokenize='trigram');",
        )
        .unwrap();
        for i in 0..n {
            let content = if i < 3 { "麒麟出现" } else { "今天天气不错去公园散步" };
            conn.execute(
                "INSERT INTO messages VALUES (?1,'f1','c1','user',?2,?3,NULL)",
                params![format!("m{i}"), content, 1_700_000_000_000i64 + i * 1000],
            )
            .unwrap();
        }
        // 另一位朋友的同词消息不得串入。
        conn.execute(
            "INSERT INTO messages VALUES ('other','f2','c2','user','麒麟',1999999999999,NULL)",
            [],
        )
        .unwrap();
        conn
    }

    #[test]
    fn pure_short_query_bounded_and_truncated_honestly() {
        let conn = setup(2_500);
        let likes = like_patterns("麒麟");
        let r = scan_messages_like_bounded(
            &conn,
            "f1",
            &likes,
            20,
            Instant::now() - Duration::from_millis(1),
            1_000,
            SHORT_SCAN_MAX_ROWS,
        )
        .unwrap();
        assert!(r.hits.is_empty() && r.truncated);
        let r = scan_messages_like_bounded(
            &conn,
            "f1",
            &likes,
            20,
            Instant::now() + Duration::from_secs(60),
            1_000,
            SHORT_SCAN_MAX_ROWS,
        )
        .unwrap();
        assert_eq!(r.hits.len(), 3);
        assert!(!r.truncated);
        // 公开入口：120ms 预算内扫完则 3 命中不截断；慢机扫不完必须明示截断，
        // 不得出现「命中不全却报完整」。隔离不串由 hits 全部属 f1 保证。
        let r = search_messages_ex(&conn, "f1", "麒麟", 20).unwrap();
        assert!(r.hits.iter().all(|h| h.friend_id == "f1"));
        assert!(r.hits.len() == 3 || r.truncated, "hits={} truncated={}", r.hits.len(), r.truncated);
        assert!(!r.truncated || r.hits.len() < 3);
    }

    #[test]
    fn mixed_fts_and_short_token_still_works() {
        let conn = setup(10);
        conn.execute(
            "INSERT INTO messages VALUES ('mm','f1','c1','user','公园散步天气好',1999999999998,NULL)",
            [],
        )
        .unwrap();
        let rid: i64 = conn
            .query_row("SELECT rowid FROM messages WHERE id='mm'", [], |r| r.get(0))
            .unwrap();
        conn.execute(
            "INSERT INTO messages_fts(rowid, content) VALUES (?1,'公园散步天气好')",
            params![rid],
        )
        .unwrap();
        // 「公园散步」走 FTS，「天气」短词 LIKE 过滤候选。
        let r = search_messages_ex(&conn, "f1", "公园散步 天气", 20).unwrap();
        assert_eq!(r.hits.len(), 1);
        assert_eq!(r.hits[0].id, "mm");
        assert!(!r.truncated);
    }
}

/// 按名字 / 备注 / 签名全文搜索朋友（FTS5 trigram + 短查询 LIKE 兜底，排除软删除）。
pub fn search_friends(conn: &Connection, query: &str, limit: u32) -> Result<Vec<FriendHit>> {
    let fts = fts_query(query);
    let likes = like_patterns(query);
    if fts.is_none() && likes.is_empty() {
        return Ok(Vec::new());
    }
    let limit = limit.clamp(1, 200) as i64;

    let mut sql = String::from("SELECT f.id, f.name, f.remark FROM friends f");
    let mut args: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();
    let mut conds = vec!["f.deleted_at IS NULL".to_string()];
    let mut arg_i = 0usize;
    if let Some(q) = &fts {
        sql.push_str(" JOIN friends_fts ON friends_fts.rowid = f.rowid");
        arg_i += 1;
        conds.push(format!("friends_fts MATCH ?{arg_i}"));
        args.push(Box::new(q.clone()));
    }
    for p in &likes {
        arg_i += 1;
        conds.push(format!(
            "(f.name LIKE ?{arg_i} ESCAPE '\\' OR f.remark LIKE ?{arg_i} ESCAPE '\\' OR f.signature LIKE ?{arg_i} ESCAPE '\\')"
        ));
        args.push(Box::new(p.clone()));
    }
    arg_i += 1;
    sql.push_str(" WHERE ");
    sql.push_str(&conds.join(" AND "));
    sql.push_str(&format!(" ORDER BY f.updated_at DESC LIMIT ?{arg_i}"));
    args.push(Box::new(limit));
    let params_ref: Vec<&dyn rusqlite::ToSql> = args.iter().map(|b| b.as_ref()).collect();

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map(params_ref.as_slice(), |row| {
            Ok(FriendHit {
                id: row.get(0)?,
                name: row.get(1)?,
                remark: row.get(2)?,
            })
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// 软删除一条消息（强制带 friend_id 条件，返回受影响行数）。
pub fn soft_delete_message(
    conn: &Connection,
    friend_id: &str,
    message_id: &str,
    now: i64,
) -> Result<usize> {
    let n = conn.execute(
        "UPDATE messages SET deleted_at = ?1, updated_at = ?1
         WHERE id = ?2 AND friend_id = ?3 AND deleted_at IS NULL",
        params![now, message_id, friend_id],
    )?;
    Ok(n)
}

pub fn get_setting(conn: &Connection, key: &str) -> Result<Option<String>> {
    let value = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![key],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    Ok(value)
}

pub fn set_setting(conn: &Connection, key: &str, value: &str, now: i64) -> Result<()> {
    conn.execute(
        "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        params![key, value, now],
    )?;
    Ok(())
}

// ---- 模型服务商（P12） -------------------------------------------------------

/// providers 行（key_ref 只是 Keystore 引用，永远没有 Key 明文）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    pub id: String,
    pub name: String,
    pub preset_id: Option<String>,
    pub base_url: String,
    pub key_ref: Option<String>,
    pub model: Option<String>,
    pub context_window: Option<i64>,
    pub enabled: bool,
    pub sort_order: i64,
    /// JSON：{allowPrivateHttp, lastTest}
    pub meta: String,
    pub created_at: i64,
    pub updated_at: i64,
}

const PROVIDER_COLS: &str =
    "id, name, preset_id, base_url, key_ref, model, context_window, enabled, sort_order, meta, created_at, updated_at";

fn row_to_provider(row: &rusqlite::Row) -> rusqlite::Result<Provider> {
    Ok(Provider {
        id: row.get(0)?,
        name: row.get(1)?,
        preset_id: row.get(2)?,
        base_url: row.get(3)?,
        key_ref: row.get(4)?,
        model: row.get(5)?,
        context_window: row.get(6)?,
        enabled: row.get::<_, i64>(7)? != 0,
        sort_order: row.get(8)?,
        meta: row.get(9)?,
        created_at: row.get(10)?,
        updated_at: row.get(11)?,
    })
}

pub fn insert_provider(conn: &Connection, p: &Provider) -> Result<()> {
    conn.execute(
        &format!(
            "INSERT INTO providers ({PROVIDER_COLS})
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
             ON CONFLICT(id) DO UPDATE SET name=excluded.name, preset_id=excluded.preset_id,
               base_url=excluded.base_url, key_ref=excluded.key_ref, model=excluded.model,
               context_window=excluded.context_window, enabled=excluded.enabled,
               sort_order=excluded.sort_order, meta=excluded.meta,
               updated_at=excluded.updated_at, deleted_at=NULL"
        ),
        params![
            p.id,
            p.name,
            p.preset_id,
            p.base_url,
            p.key_ref,
            p.model,
            p.context_window,
            p.enabled as i64,
            p.sort_order,
            p.meta,
            p.created_at,
            p.updated_at
        ],
    )?;
    Ok(())
}

pub fn update_provider(conn: &Connection, p: &Provider) -> Result<usize> {
    let n = conn.execute(
        "UPDATE providers SET name=?2, preset_id=?3, base_url=?4, key_ref=?5, model=?6,
             context_window=?7, enabled=?8, sort_order=?9, meta=?10, updated_at=?11
           WHERE id=?1 AND deleted_at IS NULL",
        params![
            p.id,
            p.name,
            p.preset_id,
            p.base_url,
            p.key_ref,
            p.model,
            p.context_window,
            p.enabled as i64,
            p.sort_order,
            p.meta,
            p.updated_at
        ],
    )?;
    Ok(n)
}

pub fn get_provider(conn: &Connection, id: &str) -> Result<Option<Provider>> {
    let row = conn
        .query_row(
            &format!("SELECT {PROVIDER_COLS} FROM providers WHERE id = ?1 AND deleted_at IS NULL"),
            params![id],
            row_to_provider,
        )
        .optional()?;
    Ok(row)
}

pub fn list_providers(conn: &Connection) -> Result<Vec<Provider>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {PROVIDER_COLS} FROM providers WHERE deleted_at IS NULL
         ORDER BY sort_order ASC, created_at ASC"
    ))?;
    let rows = stmt
        .query_map([], row_to_provider)?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn soft_delete_provider(conn: &Connection, id: &str, now: i64) -> Result<usize> {
    let n = conn.execute(
        "UPDATE providers SET deleted_at = ?1, updated_at = ?1 WHERE id = ?2 AND deleted_at IS NULL",
        params![now, id],
    )?;
    Ok(n)
}

/// 删除提示用：哪些（未删除）朋友正绑定该服务商（含 M0 遗留裸 provider id 写法）。
pub fn friends_using_provider(
    conn: &Connection,
    provider_id: &str,
) -> Result<Vec<FriendHit>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, remark FROM friends
         WHERE deleted_at IS NULL
           AND model_binding IS NOT NULL
           AND (model_binding = ?1
                OR COALESCE(
                     json_extract(CASE WHEN json_valid(model_binding) THEN model_binding ELSE '{}' END, '$.providerId'),
                     json_extract(CASE WHEN json_valid(model_binding) THEN model_binding ELSE '{}' END, '$.provider_id')
                   ) = ?1)
         ORDER BY name ASC",
    )?;
    let rows = stmt
        .query_map(params![provider_id], |row| {
            Ok(FriendHit {
                id: row.get(0)?,
                name: row.get(1)?,
                remark: row.get(2)?,
            })
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// 设置朋友的模型绑定（JSON {providerId, model, contextWindow}，兼容旧 snake_case；传 None 解绑）。
/// 返回受影响行数：0 表示朋友不存在或已删除，由调用方报错，不静默成功。
pub fn set_friend_model_binding(
    conn: &Connection,
    friend_id: &str,
    binding_json: Option<&str>,
    now: i64,
) -> Result<usize> {
    let n = conn.execute(
        "UPDATE friends SET model_binding = ?1, updated_at = ?2
         WHERE id = ?3 AND deleted_at IS NULL",
        params![binding_json, now, friend_id],
    )?;
    Ok(n)
}

/// 未绑定模型的朋友（P12 顶部提示区 / P01 提示条用）。
pub fn friends_missing_model(conn: &Connection) -> Result<Vec<FriendHit>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, remark FROM friends
         WHERE deleted_at IS NULL
           AND (model_binding IS NULL OR trim(model_binding) = '')
         ORDER BY updated_at DESC",
    )?;
    let rows = stmt
        .query_map([], |row| {
            Ok(FriendHit {
                id: row.get(0)?,
                name: row.get(1)?,
                remark: row.get(2)?,
            })
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

// ============ M1-C：朋友完整资料（P07/P08 新建与编辑） ============

/// 朋友完整行（persona / schedule / tags 为 JSON 原文透传，由上层负责结构）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendFull {
    pub id: String,
    pub name: String,
    pub remark: Option<String>,
    pub avatar_path: Option<String>,
    pub cover_path: Option<String>,
    pub signature: Option<String>,
    pub gender: Option<String>,
    pub age: Option<i64>,
    pub birthday: Option<String>,
    pub region: Option<String>,
    pub tags: String,
    pub group_name: Option<String>,
    pub persona: String,
    pub schedule: String,
    pub model_binding: Option<String>,
    pub is_pinned: bool,
    pub is_muted: bool,
    pub sort_order: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

const FRIEND_FULL_COLS: &str = "id, name, remark, avatar_path, cover_path, signature, gender, age,
    birthday, region, tags, group_name, persona, schedule, model_binding,
    is_pinned, is_muted, sort_order, created_at, updated_at";

fn row_to_friend_full(row: &rusqlite::Row<'_>) -> rusqlite::Result<FriendFull> {
    Ok(FriendFull {
        id: row.get(0)?,
        name: row.get(1)?,
        remark: row.get(2)?,
        avatar_path: row.get(3)?,
        cover_path: row.get(4)?,
        signature: row.get(5)?,
        gender: row.get(6)?,
        age: row.get(7)?,
        birthday: row.get(8)?,
        region: row.get(9)?,
        tags: row.get(10)?,
        group_name: row.get(11)?,
        persona: row.get(12)?,
        schedule: row.get(13)?,
        model_binding: row.get(14)?,
        is_pinned: row.get::<_, i64>(15)? != 0,
        is_muted: row.get::<_, i64>(16)? != 0,
        sort_order: row.get(17)?,
        created_at: row.get(18)?,
        updated_at: row.get(19)?,
    })
}

pub fn insert_friend_full(conn: &Connection, f: &FriendFull) -> Result<()> {
    conn.execute(
        &format!(
            "INSERT INTO friends ({FRIEND_FULL_COLS}) VALUES
             (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)"
        ),
        params![
            f.id,
            f.name,
            f.remark,
            f.avatar_path,
            f.cover_path,
            f.signature,
            f.gender,
            f.age,
            f.birthday,
            f.region,
            f.tags,
            f.group_name,
            f.persona,
            f.schedule,
            f.model_binding,
            f.is_pinned as i64,
            f.is_muted as i64,
            f.sort_order,
            f.created_at,
            f.updated_at
        ],
    )?;
    Ok(())
}

/// 移动分组（M3 审计⑩ P02）：只改 group_name，不动人设其他字段。
pub fn set_friend_group(conn: &Connection, id: &str, group_name: Option<&str>) -> Result<usize> {
    // 先验朋友存在：旧实现先建分组实体再更新，朋友不存在也留新分组且报 Ok(0) 假成功。
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM friends WHERE id = ?1 AND deleted_at IS NULL)",
        params![id],
        |r| r.get::<_, i64>(0).map(|v| v != 0),
    )?;
    if !exists {
        return Err(crate::error::EngineError::InvalidInput("朋友不存在".into()));
    }
    let group_name = group_name.map(str::trim).filter(|g| !g.is_empty());
    if let Some(g) = group_name {
        if g.chars().count() > 40 {
            return Err(crate::error::EngineError::InvalidInput(
                "分组名最多 40 字".into(),
            ));
        }
        // 分组实体同步建（只写 friends.group_name 会让分组管理页看不到该组）。
        let now = crate::time::now_ms();
        conn.execute(
            "INSERT INTO friend_groups (id, name, sort_order, created_at, updated_at)
             VALUES (?1, ?2, 0, ?3, ?3)
             ON CONFLICT(name) WHERE deleted_at IS NULL DO NOTHING",
            params![uuid::Uuid::new_v4().to_string(), g, now],
        )?;
    }
    Ok(conn.execute(
        "UPDATE friends SET group_name = ?2, updated_at = ?3 WHERE id = ?1 AND deleted_at IS NULL",
        params![id, group_name, crate::time::now_ms()],
    )?)
}

/// P14 清空全部数据：删除朋友/聊天/动态/记忆/统计/世界书/服务商/插件/设置，
/// 保留 schema 与迁移元信息（应用回到首次使用状态）。FTS 索引由触发器随行删除。
/// M5 修复轮 P0 新增：整体一个事务（半途失败不留下半清状态），删序按外键依赖反序
/// （引用 friends 的表先删），外键约束开启时不再违反约束。
/// M9 新四表（prompt_packs/friend_groups/moment_comments/moment_likes）一并清空，
/// 否则「清空全部数据」后提示词包/分组/动态互动仍残留。
pub fn wipe_all_data(conn: &Connection) -> Result<()> {
    // 失败必须回滚：旧 execute_batch 中途出错会留下未提交事务，
    // 后续所有写都在这个悬空事务里、连接关闭时被静默回滚。
    let result = wipe_all_data_inner(conn);
    if result.is_err() {
        let _ = conn.execute("ROLLBACK", []);
        return result;
    }
    // 清空后 VACUUM + WAL 截断：删除内容不留在 freelist/WAL 里可取证恢复。
    conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); VACUUM;")?;
    Ok(())
}

fn wipe_all_data_inner(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "BEGIN IMMEDIATE;
         DELETE FROM moment_comments;
         DELETE FROM moment_likes;
         DELETE FROM messages;
         DELETE FROM conversations;
         DELETE FROM memories;
         DELETE FROM summaries;
         DELETE FROM memory_raw;
         DELETE FROM moments;
         DELETE FROM lorebook_triggers;
         DELETE FROM lorebook_entries;
         DELETE FROM prompt_packs;
         DELETE FROM friend_groups;
         DELETE FROM providers;
         DELETE FROM plugins;
         DELETE FROM settings;
         DELETE FROM friends;
         COMMIT;",
    )?;
    Ok(())
}

pub fn update_friend_full(conn: &Connection, f: &FriendFull) -> Result<usize> {
    let n = conn.execute(
        "UPDATE friends SET
           name = ?1, remark = ?2, avatar_path = ?3, cover_path = ?4, signature = ?5,
           gender = ?6, age = ?7, birthday = ?8, region = ?9, tags = ?10, group_name = ?11,
           persona = ?12, schedule = ?13, model_binding = ?14,
           is_pinned = ?15, is_muted = ?16, sort_order = ?17, updated_at = ?18
         WHERE id = ?19 AND deleted_at IS NULL",
        params![
            f.name,
            f.remark,
            f.avatar_path,
            f.cover_path,
            f.signature,
            f.gender,
            f.age,
            f.birthday,
            f.region,
            f.tags,
            f.group_name,
            f.persona,
            f.schedule,
            f.model_binding,
            f.is_pinned as i64,
            f.is_muted as i64,
            f.sort_order,
            f.updated_at,
            f.id
        ],
    )?;
    Ok(n)
}

pub fn get_friend_full(conn: &Connection, id: &str) -> Result<Option<FriendFull>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {FRIEND_FULL_COLS} FROM friends WHERE id = ?1 AND deleted_at IS NULL"
    ))?;
    let row = stmt
        .query_row(params![id], row_to_friend_full)
        .optional()?;
    Ok(row)
}

/// 通讯录简表：只取列表渲染需要的列（旧 friend_list 拉全行含 persona/cover
/// 大字段，朋友多时每次进通讯录都全量搬运）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendBrief {
    pub id: String,
    pub name: String,
    pub remark: Option<String>,
    pub avatar_path: Option<String>,
    pub signature: Option<String>,
    pub group_name: Option<String>,
    pub is_pinned: bool,
    pub sort_order: i64,
    pub tags: String,
    pub schedule: String,
    pub model_binding: Option<String>,
}

pub fn list_friends_brief(conn: &Connection) -> Result<Vec<FriendBrief>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, remark, avatar_path, signature, group_name, is_pinned, sort_order, tags, schedule, model_binding
         FROM friends WHERE deleted_at IS NULL
         ORDER BY is_pinned DESC, sort_order ASC, created_at ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(FriendBrief {
            id: row.get(0)?,
            name: row.get(1)?,
            remark: row.get(2)?,
            avatar_path: row.get(3)?,
            signature: row.get(4)?,
            group_name: row.get(5)?,
            is_pinned: row.get::<_, i64>(6)? != 0,
            sort_order: row.get(7)?,
            tags: row.get::<_, Option<String>>(8)?.unwrap_or_default(),
            schedule: row.get::<_, Option<String>>(9)?.unwrap_or_default(),
            model_binding: row.get(10)?,
        })
    })?;
    Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
}

pub fn list_friends_full(conn: &Connection) -> Result<Vec<FriendFull>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {FRIEND_FULL_COLS} FROM friends
         WHERE deleted_at IS NULL
         ORDER BY is_pinned DESC, sort_order ASC, created_at ASC"
    ))?;
    let rows = stmt
        .query_map([], row_to_friend_full)?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// 重名检查（不含软删除；exclude_id 用于编辑时排除自己）。
pub fn find_friend_by_name(
    conn: &Connection,
    name: &str,
    exclude_id: Option<&str>,
) -> Result<Option<FriendFull>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {FRIEND_FULL_COLS} FROM friends
         WHERE deleted_at IS NULL AND name = ?1 AND (?2 IS NULL OR id != ?2)
         LIMIT 1"
    ))?;
    let row = stmt
        .query_row(params![name, exclude_id], row_to_friend_full)
        .optional()?;
    Ok(row)
}

/// 删朋友 = 人设/记忆/摘要/世界书/记录/动态全删（软删除逐表落 deleted_at，隔离原语不变）。
/// M5 修复轮 P0-7：补齐 moments（软删）与 memory_raw/lorebook_triggers（无 deleted_at，硬删）。
/// M9：补齐专属 prompt_packs、moment_comments（软删）与 moment_likes（硬删）残留。
pub fn purge_friend(conn: &Connection, friend_id: &str, now: i64) -> Result<usize> {
    conn.execute("BEGIN IMMEDIATE", [])?;
    let result = purge_friend_inner(conn, friend_id, now);
    match result {
        Ok(v) => { crate::db::commit_or_rollback(conn)?; Ok(v) }
        Err(e) => { let _ = conn.execute("ROLLBACK", []); Err(e) }
    }
}

fn purge_friend_inner(conn: &Connection, friend_id: &str, now: i64) -> Result<usize> {
    let tables = [
        "friends",
        "conversations",
        "messages",
        "memories",
        "summaries",
        "lorebook_entries",
        "moments",
    ];
    let mut total = 0;
    for t in tables {
        let key = if t == "friends" { "id" } else { "friend_id" };
        total += conn.execute(
            &format!(
                "UPDATE {t} SET deleted_at = ?1, updated_at = ?1
                 WHERE {key} = ?2 AND deleted_at IS NULL"
            ),
            params![now, friend_id],
        )?;
    }
    // P0-7：memory_raw（raw 环形缓冲快照）与 lorebook_triggers（关键词关联）无 deleted_at，硬删。
    total += conn.execute(
        "DELETE FROM memory_raw WHERE friend_id = ?1",
        params![friend_id],
    )?;
    total += conn.execute(
        "DELETE FROM lorebook_triggers WHERE friend_id = ?1",
        params![friend_id],
    )?;
    // M9 新表残留：该朋友专属提示词包（scope='friend'）软删，全局包不动；
    // 他发表的评论、他动态下的评论软删（moment_comments 无 updated_at）；
    // 他的点赞、他动态下的点赞硬删（moment_likes 无 deleted_at）。
    // friend_groups 是全局分组实体（空组按设计持久化），删朋友不删组。
    total += conn.execute(
        "UPDATE prompt_packs SET deleted_at = ?1, updated_at = ?1
         WHERE friend_id = ?2 AND deleted_at IS NULL",
        params![now, friend_id],
    )?;
    total += conn.execute(
        "UPDATE moment_comments SET deleted_at = ?1
         WHERE deleted_at IS NULL
           AND (author_friend_id = ?2
                OR moment_id IN (SELECT id FROM moments WHERE friend_id = ?2))",
        params![now, friend_id],
    )?;
    total += conn.execute(
        "DELETE FROM moment_likes
         WHERE liker_friend_id = ?1
            OR moment_id IN (SELECT id FROM moments WHERE friend_id = ?1)",
        params![friend_id],
    )?;
    // per-friend settings 残留：记忆注入开关/计数、插件范围指向已删朋友。
    total += conn.execute(
        "DELETE FROM settings WHERE key IN (?1, ?2, ?3)",
        params![
            format!("memory.inject.{friend_id}"),
            format!("memory.last_inject_tokens.{friend_id}"),
            format!("context.last_estimate.{friend_id}")
        ],
    )?;
    total += conn.execute(
        "DELETE FROM settings WHERE key LIKE 'plugin.scope.%' AND value = ?1",
        params![format!("friend:{friend_id}")],
    )?;
    Ok(total)
}

// ============ 世界书（lorebook_entries，朋友级隔离） ============

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LorebookEntry {
    pub id: String,
    pub friend_id: String,
    pub title: String,
    pub keywords: Vec<String>,
    pub content: String,
    pub is_constant: bool,
    pub priority: i64,
    pub order_index: i64,
    pub enabled: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

pub fn list_lorebook(conn: &Connection, friend_id: &str) -> Result<Vec<LorebookEntry>> {
    let mut stmt = conn.prepare(
        "SELECT id, friend_id, title, keywords, content, is_constant, priority, order_index,
                enabled, created_at, updated_at
         FROM lorebook_entries
         WHERE friend_id = ?1 AND deleted_at IS NULL
         ORDER BY priority DESC, order_index ASC",
    )?;
    let rows = stmt
        .query_map(params![friend_id], |row| {
            let keywords_raw: String = row.get(3)?;
            Ok(LorebookEntry {
                id: row.get(0)?,
                friend_id: row.get(1)?,
                title: row.get(2)?,
                keywords: serde_json::from_str(&keywords_raw).unwrap_or_default(),
                content: row.get(4)?,
                is_constant: row.get::<_, i64>(5)? != 0,
                priority: row.get(6)?,
                order_index: row.get(7)?,
                enabled: row.get::<_, i64>(8)? != 0,
                created_at: row.get(9)?,
                updated_at: row.get(10)?,
            })
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// 全量替换某朋友的世界书条目（编辑页保存用；旧条目软删除，触发索引同步重建）。
pub fn replace_lorebook(
    conn: &Connection,
    friend_id: &str,
    entries: &[LorebookEntry],
    now: i64,
) -> Result<()> {
    if entries.len() > 500 {
        return Err(crate::error::EngineError::InvalidInput(
            "世界书条目最多 500 条".into(),
        ));
    }
    let mut seen_ids = std::collections::HashSet::new();
    for e in entries {
        if e.id.trim().is_empty() || !seen_ids.insert(e.id.as_str()) {
            return Err(crate::error::EngineError::InvalidInput(
                "世界书条目 id 为空或重复".into(),
            ));
        }
        if e.content.len() > 50_000 || e.title.chars().count() > 120 {
            return Err(crate::error::EngineError::InvalidInput(
                "世界书条目标题/内容过长".into(),
            ));
        }
        if e.keywords.len() > 50 || e.keywords.iter().any(|k| k.chars().count() > 60) {
            return Err(crate::error::EngineError::InvalidInput(
                "世界书关键词过多或过长".into(),
            ));
        }
    }
    // 条目归属强制为参数 friend_id（旧实现用条目自带 friend_id，可写到其他朋友）；
    // 朋友不存在直接报错，不留孤儿条目。
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM friends WHERE id = ?1 AND deleted_at IS NULL)",
        params![friend_id],
        |r| r.get::<_, i64>(0).map(|v| v != 0),
    )?;
    if !exists {
        return Err(crate::error::EngineError::InvalidInput("朋友不存在".into()));
    }
    // M5 修复轮 P1-35：事务原子保存——旧全量替换无事务，中途失败=旧条目已软删、
    // 新条目只插一半（半损）；现整体提交或整体回滚。
    conn.execute("BEGIN IMMEDIATE", [])?;
    let result = (|| -> Result<()> {
    conn.execute(
        "UPDATE lorebook_entries SET deleted_at = ?1, updated_at = ?1
         WHERE friend_id = ?2 AND deleted_at IS NULL",
        params![now, friend_id],
    )?;
    conn.execute(
        "DELETE FROM lorebook_triggers WHERE friend_id = ?1",
        params![friend_id],
    )?;
    for e in entries {
        conn.execute(
            "INSERT INTO lorebook_entries
               (id, friend_id, title, keywords, content, is_constant, priority, order_index,
                enabled, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                e.id,
                friend_id,
                e.title,
                serde_json::to_string(&e.keywords)?,
                e.content,
                e.is_constant as i64,
                e.priority,
                e.order_index,
                e.enabled as i64,
                e.created_at,
                e.updated_at
            ],
        )?;
        for kw in &e.keywords {
            let kw = kw.trim();
            if kw.is_empty() {
                continue;
            }
            conn.execute(
                "INSERT OR IGNORE INTO lorebook_triggers (keyword, entry_id, friend_id)
                 VALUES (?1, ?2, ?3)",
                params![kw, e.id, friend_id],
            )?;
        }
    }
    Ok(())
    })();
    match result {
        Ok(()) => {
            crate::db::commit_or_rollback(conn)?;
        }
        Err(e) => {
            let _ = conn.execute("ROLLBACK", []);
            return Err(e);
        }
    }
    Ok(())
}
