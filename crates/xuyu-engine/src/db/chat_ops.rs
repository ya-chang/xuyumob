//! 聊天持久化原语（M1-D/M1-E）：会话定位、消息行（含 reply_group/status/usage/model/meta）、
//! 用量汇总与重试清理。friend 隔离与软删除口径与 ops.rs 一致。

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::error::Result;
use crate::time::now_ms;

fn uuid_v4() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// 定位（或创建）朋友的当前会话。
pub fn ensure_conversation(conn: &Connection, friend_id: &str) -> Result<String> {
    let friend: Option<String> = conn
        .query_row(
            "SELECT id FROM friends WHERE id = ?1 AND deleted_at IS NULL",
            params![friend_id],
            |row| row.get(0),
        )
        .optional()?;
    if friend.is_none() {
        return Err(crate::error::EngineError::InvalidInput("朋友不存在".into()));
    }
    let existing: Option<String> = conn
        .query_row(
            "SELECT id FROM conversations WHERE friend_id = ?1 AND deleted_at IS NULL
             ORDER BY created_at ASC LIMIT 1",
            params![friend_id],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(id) = existing {
        return Ok(id);
    }
    let id = uuid_v4();
    let now = now_ms();
    conn.execute(
        "INSERT INTO conversations (id, friend_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)",
        params![id, friend_id, now],
    )?;
    Ok(id)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessageRow {
    pub id: String,
    pub friend_id: String,
    pub conversation_id: String,
    pub role: String,
    pub content: String,
    /// text/image/voice/emoji/redpacket/transfer/card（M3 P11 表情包走 emoji）
    pub content_type: String,
    pub status: String,
    pub reply_group_id: Option<String>,
    pub usage_input: Option<i64>,
    pub usage_output: Option<i64>,
    pub usage_total: Option<i64>,
    pub usage_source: Option<String>,
    pub model: Option<String>,
    pub meta: Option<String>,
    pub created_at: i64,
    /// SQLite rowid（M5 修复轮 P1-34：分页复合游标，同毫秒消息不跳过）。
    pub row_id: i64,
}

#[derive(Debug, Clone)]
pub struct NewChatMessage<'a> {
    pub id: &'a str,
    pub friend_id: &'a str,
    pub conversation_id: &'a str,
    pub role: &'a str,
    pub content: &'a str,
    /// streaming → done / stopped / failed
    pub status: &'a str,
    pub reply_group_id: Option<&'a str>,
    pub usage_input: Option<i64>,
    pub usage_output: Option<i64>,
    pub usage_total: Option<i64>,
    /// 'api'（服务商真实返回）；None = 服务商未返回用量（不估算）
    pub usage_source: Option<&'a str>,
    pub model: Option<&'a str>,
    pub meta: Option<&'a str>,
    pub created_at: i64,
}

pub fn insert_chat_message(conn: &Connection, m: &NewChatMessage<'_>) -> Result<()> {
    conn.execute(
        "INSERT INTO messages (id, friend_id, conversation_id, role, content, status, reply_group_id,
                               input_tokens, output_tokens, total_tokens, usage_source, model, meta, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14)",
        params![
            m.id,
            m.friend_id,
            m.conversation_id,
            m.role,
            m.content,
            m.status,
            m.reply_group_id,
            m.usage_input,
            m.usage_output,
            m.usage_total,
            m.usage_source,
            m.model,
            m.meta.unwrap_or("{}"),
            m.created_at,
        ],
    )?;
    Ok(())
}

const CHAT_COLS: &str = "id, friend_id, conversation_id, role, content, content_type, status, reply_group_id, input_tokens, output_tokens, total_tokens, usage_source, model, meta, created_at, rowid";

/// M3 P11：直接写入指定 content_type 的消息（表情/图片等），不走 AI 流程。
pub fn insert_raw_message(
    conn: &Connection,
    id: &str,
    friend_id: &str,
    conversation_id: &str,
    role: &str,
    content_type: &str,
    content: &str,
    created_at: i64,
) -> Result<()> {
    conn.execute(
        "INSERT INTO messages (id, friend_id, conversation_id, role, content, content_type, status, meta, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'done', '{}', ?7, ?7)",
        params![id, friend_id, conversation_id, role, content, content_type, created_at],
    )?;
    Ok(())
}

fn row_to_chat(row: &rusqlite::Row<'_>) -> rusqlite::Result<ChatMessageRow> {
    Ok(ChatMessageRow {
        id: row.get(0)?,
        friend_id: row.get(1)?,
        conversation_id: row.get(2)?,
        role: row.get(3)?,
        content: row.get(4)?,
        content_type: row.get(5)?,
        status: row.get(6)?,
        reply_group_id: row.get(7)?,
        usage_input: row.get(8)?,
        usage_output: row.get(9)?,
        usage_total: row.get(10)?,
        usage_source: row.get(11)?,
        model: row.get(12)?,
        meta: row.get(13)?,
        created_at: row.get(14)?,
        row_id: row.get(15)?,
    })
}

/// 列出聊天消息（强制 friend 隔离；按时间正序，倒序分页由调用方翻转）。
/// meta.kind=summary 是 LLM 摘要调用的用量记账行（M2 审计⑥），不进聊天列表。
pub fn list_chat_messages(
    conn: &Connection,
    friend_id: &str,
    limit: u32,
    before_ms: Option<i64>,
    before_rowid: Option<i64>,
) -> Result<Vec<ChatMessageRow>> {
    let limit = limit.clamp(1, 500) as i64;
    // 压测 B3：游标条件动态拼 SQL。旧写法 `(?2 IS NULL OR created_at < ?2 OR …)`
    // 参数化 OR 使 idx_messages_friend_time 无法范围扫，深翻历史全扫该朋友
    // 全部行+临时排序（75 万深冷 14.7s；动态分支对照 0.3ms）。三种形态：
    // 无游标 / 仅时间游标 / 复合游标（行值比较走索引范围扫）。
    let (cursor_sql, args): (&str, Vec<Box<dyn rusqlite::ToSql>>) =
        match (before_ms, before_rowid) {
            (None, _) => ("", vec![Box::new(friend_id.to_string()), Box::new(limit)]),
            (Some(ms), None) => (
                "AND created_at < ?2",
                vec![
                    Box::new(friend_id.to_string()),
                    Box::new(ms),
                    Box::new(limit),
                ],
            ),
            (Some(ms), Some(rid)) => (
                "AND (created_at, rowid) < (?2, ?3)",
                vec![
                    Box::new(friend_id.to_string()),
                    Box::new(ms),
                    Box::new(rid),
                    Box::new(limit),
                ],
            ),
        };
    let limit_idx = args.len();
    let mut stmt = conn.prepare(&format!(
        "SELECT {CHAT_COLS} FROM messages
         WHERE friend_id = ?1 AND deleted_at IS NULL
           AND (meta IS NULL OR meta NOT LIKE '%\"kind\":\"summary\"%')
           {cursor_sql}
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?{limit_idx}"
    ))?;
    let params_ref: Vec<&dyn rusqlite::ToSql> = args.iter().map(|b| b.as_ref()).collect();
    let rows = stmt
        .query_map(params_ref.as_slice(), row_to_chat)?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// 重试清理：删除失败回复组的消息行（硬删；用户消息不在组内）。
pub fn delete_reply_group(conn: &Connection, friend_id: &str, reply_group_id: &str) -> Result<usize> {
    let n = conn.execute(
        "DELETE FROM messages WHERE friend_id = ?1 AND reply_group_id = ?2",
        params![friend_id, reply_group_id],
    )?;
    Ok(n)
}

/// 单条消息软删除（长按删除）。
pub fn soft_delete_chat_message(conn: &Connection, friend_id: &str, id: &str) -> Result<bool> {
    let n = conn.execute(
        "UPDATE messages SET deleted_at = ?3, updated_at = ?3
         WHERE id = ?1 AND friend_id = ?2 AND deleted_at IS NULL",
        params![id, friend_id, now_ms()],
    )?;
    Ok(n > 0)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummary {
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub total_tokens: i64,
    pub turns: i64,
}

/// usage 汇总（本对话累计 / 近 N 天）：只统计真实落库的 usage（usage_source='api'），
/// 含 role='summary' 的 LLM 摘要调用行（M2 审计⑥：摘要用量计入月汇总）；
/// turns 只数真实回复（role='assistant'）。
pub fn usage_summary(
    conn: &Connection,
    friend_id: &str,
    since_ms: Option<i64>,
) -> Result<UsageSummary> {
    // 压测 B3 同类：since 可选条件动态拼，避免参数化 OR 挡索引。
    let (since_sql, args): (&str, Vec<Box<dyn rusqlite::ToSql>>) = match since_ms {
        Some(ms) => (
            "AND created_at >= ?2",
            vec![Box::new(friend_id.to_string()), Box::new(ms)],
        ),
        None => ("", vec![Box::new(friend_id.to_string())]),
    };
    let params_ref: Vec<&dyn rusqlite::ToSql> = args.iter().map(|b| b.as_ref()).collect();
    let row = conn.query_row(
        &format!(
            "SELECT COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0),
                COALESCE(SUM(total_tokens), 0),
                COALESCE(SUM(CASE WHEN role = 'assistant' THEN 1 ELSE 0 END), 0)
         FROM messages
         WHERE friend_id = ?1 AND total_tokens IS NOT NULL
           AND usage_source = 'api'
           {since_sql}"
        ),
        params_ref.as_slice(),
        |row| {
            Ok(UsageSummary {
                input_tokens: row.get(0)?,
                output_tokens: row.get(1)?,
                total_tokens: row.get(2)?,
                turns: row.get(3)?,
            })
        },
    )?;
    Ok(row)
}

/// 按 id 取单条消息（强制 friend 隔离）。
pub fn get_chat_message(
    conn: &Connection,
    friend_id: &str,
    id: &str,
) -> Result<Option<ChatMessageRow>> {
    let row = conn
        .query_row(
            &format!(
                "SELECT {CHAT_COLS} FROM messages WHERE id = ?1 AND friend_id = ?2 AND deleted_at IS NULL"
            ),
            params![id, friend_id],
            row_to_chat,
        )
        .optional()?;
    Ok(row)
}

/// 列出回复组内消息（重试清理前取上下文用）。
pub fn list_reply_group(
    conn: &Connection,
    friend_id: &str,
    reply_group_id: &str,
) -> Result<Vec<ChatMessageRow>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {CHAT_COLS} FROM messages
         WHERE friend_id = ?1 AND reply_group_id = ?2 AND deleted_at IS NULL
         ORDER BY created_at ASC, rowid ASC"
    ))?;
    let rows = stmt
        .query_map(params![friend_id, reply_group_id], row_to_chat)?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// 最近一条用户消息（重试用）。
pub fn last_user_message(conn: &Connection, friend_id: &str) -> Result<Option<ChatMessageRow>> {
    let row = conn
        .query_row(
            &format!(
                "SELECT {CHAT_COLS} FROM messages
                 WHERE friend_id = ?1 AND role = 'user' AND deleted_at IS NULL
                 ORDER BY created_at DESC, rowid DESC LIMIT 1"
            ),
            params![friend_id],
            row_to_chat,
        )
        .optional()?;
    Ok(row)
}
