//! 数据层查询原语：所有朋友相关查询强制带 `friend_id` 条件，防止人设 / 记忆串联。

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::error::Result;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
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
    let mut stmt = conn.prepare(
        "SELECT id, friend_id, conversation_id, role, content, status, created_at
         FROM messages
         WHERE friend_id = ?1
           AND deleted_at IS NULL
           AND (?2 IS NULL OR conversation_id = ?2)
           AND (?3 IS NULL OR created_at < ?3)
         ORDER BY created_at DESC
         LIMIT ?4",
    )?;
    let rows = stmt
        .query_map(params![friend_id, conversation_id, before_ms, limit], |row| {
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
pub struct MessageHit {
    pub id: String,
    pub friend_id: String,
    pub conversation_id: String,
    pub content: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FriendHit {
    pub id: String,
    pub name: String,
    pub remark: Option<String>,
}

/// 朋友级模型绑定（N5B：无全局默认模型，每位朋友单独绑定服务商+模型）。
/// `context_window` 为该朋友对该模型上下文窗口的覆盖值（P12 可配；None = 用服务商配置）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ModelBinding {
    pub provider_id: String,
    pub model: Option<String>,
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
    if s.starts_with('{') {
        return serde_json::from_str::<ModelBinding>(s).ok();
    }
    Some(ModelBinding {
        provider_id: s.to_string(),
        model: None,
        context_window: None,
    })
}

fn fts_query(input: &str) -> Option<String> {
    let tokens: Vec<String> = input
        .split_whitespace()
        .filter(|t| t.chars().count() >= 3)
        .map(|t| format!("\"{}\"", t.replace('"', "\"\"")))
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
        .filter(|t| !t.is_empty() && t.chars().count() < 3)
        .map(|t| format!("%{}%", t.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")))
        .collect()
}

/// 在指定朋友的范围内全文搜索消息（FTS5 trigram + 短查询 LIKE 兜底，
/// 软删除与别的朋友的消息不会命中）。
pub fn search_messages(
    conn: &Connection,
    friend_id: &str,
    query: &str,
    limit: u32,
) -> Result<Vec<MessageHit>> {
    let fts = fts_query(query);
    let likes = like_patterns(query);
    if fts.is_none() && likes.is_empty() {
        return Ok(Vec::new());
    }
    let limit = limit.clamp(1, 200) as i64;

    let mut sql = String::from(
        "SELECT m.id, m.friend_id, m.conversation_id, m.content, m.created_at
         FROM messages m",
    );
    let mut args: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(friend_id.to_string())];
    let mut conds = vec!["m.friend_id = ?1".to_string(), "m.deleted_at IS NULL".to_string()];
    let mut arg_i = 1usize;
    if let Some(q) = &fts {
        sql.push_str(" JOIN messages_fts ON messages_fts.rowid = m.rowid");
        arg_i += 1;
        conds.push(format!("messages_fts MATCH ?{arg_i}"));
        args.push(Box::new(q.clone()));
    }
    for p in &likes {
        arg_i += 1;
        conds.push(format!("m.content LIKE ?{arg_i} ESCAPE '\\'"));
        args.push(Box::new(p.clone()));
    }
    arg_i += 1;
    sql.push_str(" WHERE ");
    sql.push_str(&conds.join(" AND "));
    sql.push_str(&format!(" ORDER BY m.created_at DESC LIMIT ?{arg_i}"));
    args.push(Box::new(limit));
    let params_ref: Vec<&dyn rusqlite::ToSql> = args.iter().map(|b| b.as_ref()).collect();

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map(params_ref.as_slice(), |row| {
            Ok(MessageHit {
                id: row.get(0)?,
                friend_id: row.get(1)?,
                conversation_id: row.get(2)?,
                content: row.get(3)?,
                created_at: row.get(4)?,
            })
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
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