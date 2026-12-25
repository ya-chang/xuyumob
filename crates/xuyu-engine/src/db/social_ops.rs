//! M2 社交壳数据原语（P01/P02/P03/P04/P06/P09）：会话列表与状态、本地搜索、
//! 动态（moments）、关系统计、示例朋友预置。friend 隔离口径与 ops.rs / chat_ops.rs 一致。
//! 全部本地查询，零 Token 零联网。

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::error::Result;
use crate::time::now_ms;

fn uuid_v4() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// 会话预览净化：附件 data URL 绝不进预览（旧实现把整张图片 base64 写进
/// last_message_preview，会话列表每次回传 MB 级字符串）；正文截断 80 字。
pub fn sanitize_preview(preview: &str) -> String {
    let t = preview.trim();
    if t.starts_with("data:image/") {
        return "[图片]".to_string();
    }
    if t.starts_with("data:audio/") {
        return "[语音]".to_string();
    }
    if t.starts_with("data:") {
        return "[附件]".to_string();
    }
    t.chars().take(80).collect()
}

fn safe_parse_schedule(raw: &str) -> ScheduleJson {
    serde_json::from_str(raw).unwrap_or_default()
}

// ---------------------------------------------------------------------------
// 会话（P01 消息页）
// ---------------------------------------------------------------------------

/// P01 会话行视图：朋友资料 + 会话状态 + 最后一句摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationOverview {
    pub friend_id: String,
    pub name: String,
    pub remark: Option<String>,
    /// 头像 data URL（无头像为 None，前端用名字首字+低饱和底色）
    pub avatar: Option<String>,
    pub wake_start: String,
    pub wake_end: String,
    pub pinned: bool,
    pub muted: bool,
    pub unread: i64,
    pub draft: Option<String>,
    pub draft_quote: Option<String>,
    pub last_preview: Option<String>,
    pub last_role: Option<String>,
    pub last_status: Option<String>,
    pub last_message_at: Option<i64>,
    pub model_bound: bool,
}

#[derive(Default, serde::Deserialize)]
struct ScheduleJson {
    start: Option<String>,
    end: Option<String>,
}

/// 会话列表：只含有过消息的会话；排序置顶优先（组内按最近消息时间），其余按时间倒序。
pub fn conversation_overview_list(conn: &Connection) -> Result<Vec<ConversationOverview>> {
    let mut stmt = conn.prepare(
        "SELECT f.id, f.name, f.remark, f.avatar_path, f.schedule, f.model_binding,
                c.is_pinned, c.is_muted, c.unread_count, c.draft, c.draft_quote,
                c.last_message_preview, c.last_role, c.last_status, c.last_message_at
         FROM conversations c
         JOIN friends f ON f.id = c.friend_id
         WHERE c.deleted_at IS NULL AND f.deleted_at IS NULL
           AND c.last_message_at IS NOT NULL
         ORDER BY c.is_pinned DESC, c.last_message_at DESC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, Option<String>>(5)?,
            row.get::<_, i64>(6)?,
            row.get::<_, i64>(7)?,
            row.get::<_, i64>(8)?,
            row.get::<_, Option<String>>(9)?,
            row.get::<_, Option<String>>(10)?,
            row.get::<_, Option<String>>(11)?,
            row.get::<_, Option<String>>(12)?,
            row.get::<_, Option<String>>(13)?,
            row.get::<_, Option<i64>>(14)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (id, name, remark, avatar, schedule_json, binding, pinned, muted, unread, draft, draft_quote, last_preview, last_role, last_status, last_at) = row?;
        let schedule: ScheduleJson = safe_parse_schedule(&schedule_json);
        out.push(ConversationOverview {
            friend_id: id,
            name,
            remark,
            avatar,
            wake_start: schedule.start.unwrap_or_else(|| "08:00".to_string()),
            wake_end: schedule.end.unwrap_or_else(|| "22:00".to_string()),
            pinned: pinned != 0,
            muted: muted != 0,
            unread,
            draft,
            draft_quote,
            // 历史行可能已存 data URL 预览：读侧同样净化。
            last_preview: last_preview.as_deref().map(sanitize_preview),
            last_role,
            last_status,
            last_message_at: last_at,
            model_bound: binding
                .as_deref()
                .and_then(|b| serde_json::from_str::<serde_json::Value>(b).ok())
                .map(|v| {
                    ["providerId", "provider_id", "provider"].iter().any(|k| {
                        v.get(k).and_then(|x| x.as_str()).map(|x| !x.is_empty()).unwrap_or(false)
                    })
                })
                .unwrap_or(false),
        });
    }
    Ok(out)
}

/// 会话状态开关（置顶 / 免打扰）。
pub fn conversation_set_flags(
    conn: &Connection,
    friend_id: &str,
    pinned: Option<bool>,
    muted: Option<bool>,
) -> Result<()> {
    ensure_conversation_row(conn, friend_id)?;
    if let Some(pinned) = pinned {
        conn.execute(
            "UPDATE conversations SET is_pinned = ?2 WHERE friend_id = ?1 AND deleted_at IS NULL",
            params![friend_id, pinned as i64],
        )?;
    }
    if let Some(muted) = muted {
        conn.execute(
            "UPDATE conversations SET is_muted = ?2 WHERE friend_id = ?1 AND deleted_at IS NULL",
            params![friend_id, muted as i64],
        )?;
    }
    Ok(())
}

/// 标为已读。
pub fn conversation_mark_read(conn: &Connection, friend_id: &str) -> Result<()> {
    conn.execute(
        "UPDATE conversations SET unread_count = 0 WHERE friend_id = ?1 AND deleted_at IS NULL",
        params![friend_id],
    )?;
    Ok(())
}

/// 草稿存取（按会话；P01 摘要显示 [草稿] 前缀）。清空传 None。
pub fn conversation_set_draft(
    conn: &Connection,
    friend_id: &str,
    draft: Option<&str>,
    draft_quote: Option<&str>,
) -> Result<()> {
    ensure_conversation_row(conn, friend_id)?;
    conn.execute(
        "UPDATE conversations SET draft = ?2, draft_quote = ?3 WHERE friend_id = ?1 AND deleted_at IS NULL",
        params![friend_id, draft, draft_quote],
    )?;
    Ok(())
}

/// 消息落库后更新会话摘要与未读计数（assistant/system 记账行计入未读需调用方判断）。
pub fn conversation_touch(
    conn: &Connection,
    friend_id: &str,
    role: &str,
    preview: &str,
    status: &str,
    at: i64,
    inc_unread: bool,
) -> Result<()> {
    ensure_conversation_row(conn, friend_id)?;
    let preview = sanitize_preview(preview);
    conn.execute(
        "UPDATE conversations
         SET last_message_at = ?2, last_message_preview = ?3, last_role = ?4, last_status = ?5,
             unread_count = CASE WHEN ?6 = 1 THEN unread_count + 1 ELSE unread_count END
         WHERE friend_id = ?1 AND deleted_at IS NULL",
        params![friend_id, at, preview.as_str(), role, status, inc_unread as i64],
    )?;
    Ok(())
}

/// 清空聊天记录（P06 ···菜单）：只删消息记录；
/// 会话的置顶/免打扰/草稿状态保留（审计⑫：清空不连带删会话状态）。
pub fn conversation_clear(conn: &Connection, friend_id: &str) -> Result<usize> {
    conn.execute("BEGIN IMMEDIATE", [])?;
    let result = conversation_clear_inner(conn, friend_id);
    match result {
        Ok(v) => { crate::db::commit_or_rollback(conn)?; Ok(v) }
        Err(e) => { let _ = conn.execute("ROLLBACK", []); Err(e) }
    }
}

fn conversation_clear_inner(conn: &Connection, friend_id: &str) -> Result<usize> {
    let now = now_ms();
    let n = conn.execute(
        "UPDATE messages SET deleted_at = ?2, updated_at = ?2
         WHERE friend_id = ?1 AND deleted_at IS NULL",
        params![friend_id, now],
    )?;
    conn.execute(
        "UPDATE conversations SET unread_count = 0, last_message_preview = NULL,
                last_message_at = NULL, updated_at = ?2
         WHERE friend_id = ?1 AND deleted_at IS NULL",
        params![friend_id, now],
    )?;
    Ok(n)
}

/// 删除会话（P01 长按删除）：删聊天记录与会话状态（含草稿/未读/置顶），
/// 朋友与记忆保留，可从通讯录重新发起。
pub fn conversation_delete(conn: &Connection, friend_id: &str) -> Result<usize> {
    conn.execute("BEGIN IMMEDIATE", [])?;
    let result = conversation_delete_inner(conn, friend_id);
    match result {
        Ok(v) => { crate::db::commit_or_rollback(conn)?; Ok(v) }
        Err(e) => { let _ = conn.execute("ROLLBACK", []); Err(e) }
    }
}

fn conversation_delete_inner(conn: &Connection, friend_id: &str) -> Result<usize> {
    let now = now_ms();
    let n = conn.execute(
        "UPDATE messages SET deleted_at = ?2, updated_at = ?2
         WHERE friend_id = ?1 AND deleted_at IS NULL",
        params![friend_id, now],
    )?;
    conn.execute(
        "UPDATE conversations SET deleted_at = ?2, unread_count = 0, draft = NULL, draft_quote = NULL,
                last_message_preview = NULL, last_message_at = NULL
         WHERE friend_id = ?1 AND deleted_at IS NULL",
        params![friend_id, now],
    )?;
    Ok(n)
}

/// 确保会话行存在（置顶/免打扰/草稿可能先于第一条消息被设置）。
fn ensure_conversation_row(conn: &Connection, friend_id: &str) -> Result<()> {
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
            "SELECT id FROM conversations WHERE friend_id = ?1 AND deleted_at IS NULL LIMIT 1",
            params![friend_id],
            |row| row.get(0),
        )
        .optional()?;
    if existing.is_some() {
        return Ok(());
    }
    let id = uuid_v4();
    let now = now_ms();
    conn.execute(
        "INSERT INTO conversations (id, friend_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)",
        params![id, friend_id, now],
    )?;
    Ok(())
}

// ---------------------------------------------------------------------------
// 本地搜索（P01 搜索状态：朋友 + 聊天记录，FTS 零 Token）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub friend_id: String,
    pub friend_name: String,
    pub avatar: Option<String>,
    /// 聊天记录命中才有：消息 id（进 P05 后定位）
    pub message_id: Option<String>,
    /// 命中句（截断）
    pub snippet: String,
    pub created_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SearchHits {
    pub friends: Vec<SearchHit>,
    pub messages: Vec<SearchHit>,
    /// M9⑨：全局搜索覆盖动态（内容命中；备注已在 friends 命中内）。
    pub moments: Vec<SearchHit>,
    /// 短查询（1–2 字）LIKE 有界扫描被预算截断：更旧的消息/动态可能还有
    /// 命中未扫到。前端应提示「短词仅搜索了最近记录，输入更长关键词可搜全部」，
    /// 不得把结果当作完整结果展示。≥3 字 FTS 候选超封顶时亦置位。
    #[serde(default)]
    pub truncated: bool,
}

fn snippet_of(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

/// 短查询 LIKE 有界扫描预算：1–2 字 trigram 索引不可用，`%词%` 只能逐行扫
/// content。旧实现无上限：稀有短词（或 ≥3 字 FTS 无命中回退 LIKE）要扫完整张
/// messages 表并逐行取 content，大库/长消息下实测 37s。现改为沿
/// (created_at,rowid) 索引序从新到旧分块扫，命中凑满 limit、扫完或预算耗尽
/// 即停；预算耗尽且未扫完时以 SearchHits.truncated 明示，不假装完整。
const SHORT_SCAN_BUDGET_MS: u64 = 100;
const SHORT_SCAN_CHUNK: i64 = 500;
const SHORT_SCAN_MAX_ROWS: i64 = 50_000;
/// FTS 候选封顶（见 search_all ≥3 字分支）：保搜索 <200ms。
const FTS_CANDIDATE_CAP: i64 = 1_000;

type MsgHit = (String, String, i64, String, String, Option<String>);
type MomentHit = (
    String,
    String,
    Option<String>,
    String,
    i64,
    Option<String>,
    Option<String>,
);

/// 分块 LIKE 扫 messages（新→旧）。返回 (命中, 是否被预算截断)。
/// 附件 data URL 正文不是可搜文本，排除在扫描外（旧实现会拿 base64 做 LIKE，
/// 既慢又产生垃圾命中；snippet 本就显示为 [图片]/[附件]）。
fn scan_messages_like(
    conn: &Connection,
    pattern: &str,
    limit: i64,
    deadline: std::time::Instant,
    chunk: i64,
    max_rows: i64,
) -> Result<(Vec<MsgHit>, bool)> {
    let mut hits: Vec<MsgHit> = Vec::new();
    let mut cursor = (i64::MAX, i64::MAX);
    let mut scanned: i64 = 0;
    loop {
        // w = 本块实际扫过的行（LIMIT 先行，界定取 content 的行数）；
        // meta 随每行带回本块行数与末尾游标，无命中时 LEFT JOIN 仍有一行 meta。
        let mut stmt = conn.prepare(
            "WITH w AS MATERIALIZED (
               SELECT rowid AS rid, id, content, created_at, friend_id FROM messages
               WHERE deleted_at IS NULL AND role != 'system'
                 AND substr(content, 1, 5) <> 'data:'
                 AND (created_at, rowid) < (?1, ?2)
               ORDER BY created_at DESC, rowid DESC LIMIT ?3)
             SELECT meta.cnt, meta.last_created, meta.last_rid,
                    w.id, w.content, w.created_at, w.friend_id, fr.name, fr.avatar_path
             FROM (SELECT COUNT(*) AS cnt,
                     (SELECT created_at FROM w ORDER BY created_at ASC, rid ASC LIMIT 1) AS last_created,
                     (SELECT rid FROM w ORDER BY created_at ASC, rid ASC LIMIT 1) AS last_rid
                   FROM w) meta
             LEFT JOIN w ON w.content LIKE ?4 ESCAPE char(92)
             LEFT JOIN friends fr ON fr.id = w.friend_id AND fr.deleted_at IS NULL
             ORDER BY w.created_at DESC, w.rid DESC",
        )?;
        let rows = stmt.query_map(params![cursor.0, cursor.1, chunk, pattern], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, Option<i64>>(1)?,
                row.get::<_, Option<i64>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, Option<i64>>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, Option<String>>(7)?,
                row.get::<_, Option<String>>(8)?,
            ))
        })?;
        let mut cnt = 0i64;
        let mut last = (0i64, 0i64);
        for row in rows {
            let (c, lc, lr, id, content, created_at, fid, name, avatar) = row?;
            cnt = c;
            last = (lc.unwrap_or(0), lr.unwrap_or(0));
            // 已删朋友的消息不命中（与旧 JOIN 语义一致），在 Rust 侧过滤以保 meta 行。
            if let (Some(id), Some(content), Some(created_at), Some(fid), Some(name)) =
                (id, content, created_at, fid, name)
            {
                if (hits.len() as i64) < limit {
                    hits.push((id, content, created_at, fid, name, avatar));
                }
            }
        }
        scanned += cnt;
        if (hits.len() as i64) >= limit || cnt < chunk {
            return Ok((hits, false));
        }
        if scanned >= max_rows || std::time::Instant::now() >= deadline {
            return Ok((hits, true));
        }
        cursor = last;
    }
}

/// 分块 LIKE 扫 moments（动态无 FTS 表，任意长度都走有界扫描）。
fn scan_moments_like(
    conn: &Connection,
    pattern: &str,
    limit: i64,
    deadline: std::time::Instant,
    chunk: i64,
    max_rows: i64,
) -> Result<(Vec<MomentHit>, bool)> {
    let mut hits: Vec<MomentHit> = Vec::new();
    let mut cursor = (i64::MAX, i64::MAX);
    let mut scanned: i64 = 0;
    loop {
        let mut stmt = conn.prepare(
            "WITH w AS MATERIALIZED (
               SELECT rowid AS rid, id, author_type, friend_id, content, created_at FROM moments
               WHERE deleted_at IS NULL AND (created_at, rowid) < (?1, ?2)
               ORDER BY created_at DESC, rowid DESC LIMIT ?3)
             SELECT meta.cnt, meta.last_created, meta.last_rid,
                    w.id, w.author_type, w.friend_id, w.content, w.created_at, f.name, f.avatar_path
             FROM (SELECT COUNT(*) AS cnt,
                     (SELECT created_at FROM w ORDER BY created_at ASC, rid ASC LIMIT 1) AS last_created,
                     (SELECT rid FROM w ORDER BY created_at ASC, rid ASC LIMIT 1) AS last_rid
                   FROM w) meta
             LEFT JOIN w ON w.content LIKE ?4 ESCAPE char(92)
             LEFT JOIN friends f ON f.id = w.friend_id AND f.deleted_at IS NULL
             ORDER BY w.created_at DESC, w.rid DESC",
        )?;
        let rows = stmt.query_map(params![cursor.0, cursor.1, chunk, pattern], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, Option<i64>>(1)?,
                row.get::<_, Option<i64>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, Option<i64>>(7)?,
                row.get::<_, Option<String>>(8)?,
                row.get::<_, Option<String>>(9)?,
            ))
        })?;
        let mut cnt = 0i64;
        let mut last = (0i64, 0i64);
        for row in rows {
            let (c, lc, lr, id, author_type, fid, content, created_at, fname, avatar) = row?;
            cnt = c;
            last = (lc.unwrap_or(0), lr.unwrap_or(0));
            if let (Some(id), Some(author_type), Some(content), Some(created_at)) =
                (id, author_type, content, created_at)
            {
                if (hits.len() as i64) < limit {
                    hits.push((id, author_type, fid, content, created_at, fname, avatar));
                }
            }
        }
        scanned += cnt;
        if (hits.len() as i64) >= limit || cnt < chunk {
            return Ok((hits, false));
        }
        if scanned >= max_rows || std::time::Instant::now() >= deadline {
            return Ok((hits, true));
        }
        cursor = last;
    }
}

/// 朋友名/备注/签名 + 聊天记录全文搜索（全部本地，零 Token）。
/// 消息：≥3 字只走 FTS trigram（不再回退 LIKE 全表扫——标点短语 FTS 无命中
/// 时返回空，不以 37s 全扫换命中）；1–2 字走有界分块 LIKE，截断见 truncated。
pub fn search_all(conn: &Connection, query: &str, limit: u32) -> Result<SearchHits> {
    // 查询词截断 ~200 字：超长词会触发 SQLite "LIKE pattern too complex"
    // 报错整页无结果；截断后按前 200 字正常搜索（与 search_messages 封顶同口径）。
    let q_owned: String = query.trim().chars().take(200).collect();
    let q = q_owned.as_str();
    let mut hits = SearchHits::default();
    if q.is_empty() {
        return Ok(hits);
    }
    let limit = limit.clamp(1, 50) as i64;
    let escaped = q.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
    let pattern = format!("%{escaped}%");
    let deadline =
        std::time::Instant::now() + std::time::Duration::from_millis(SHORT_SCAN_BUDGET_MS);

    // 朋友：名字/备注/签名 LIKE 兜底（FTS trigram 对 1-2 字查询退化）。
    {
        let mut stmt = conn.prepare(
            "SELECT id, name, avatar_path FROM friends
             WHERE deleted_at IS NULL
               AND (name LIKE ?1 ESCAPE char(92) OR IFNULL(remark, '') LIKE ?1 ESCAPE char(92) OR IFNULL(signature, '') LIKE ?1 ESCAPE char(92))
             ORDER BY name LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![pattern, limit], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })?;
        for row in rows {
            let (id, name, avatar) = row?;
            hits.friends.push(SearchHit {
                friend_id: id,
                friend_name: name,
                avatar,
                message_id: None,
                snippet: String::new(),
                created_at: None,
            });
        }
    }
    // 聊天记录：≥3 字 FTS；1–2 字有界分块 LIKE。
    let mut message_ids: Vec<MsgHit> = Vec::new();
    if q.chars().count() >= 3 {
        // FTS 候选封顶：常用词可命中数十万条，旧写法全量 JOIN+排序再 LIMIT，
        // 20 万条全命中实测 2–5s。FTS 按 rowid 倒序取最新 FTS_CANDIDATE_CAP+1
        // 个候选（倒序扫 doclist，毫秒级）再 JOIN 排序；超封顶以 truncated 明示
        // （更旧命中未纳入，rowid 与 created_at 严重背离时排序亦以候选集为准）。
        let fts_query = format!("\"{}\"", q.replace('"', ""));
        let (found, capped): (Vec<MsgHit>, bool) = {
            let mut stmt = conn.prepare(
                "WITH f AS MATERIALIZED (
                   SELECT rowid AS rid FROM messages_fts
                   WHERE messages_fts MATCH ?1 ORDER BY rowid DESC LIMIT ?2)
                 SELECT (SELECT COUNT(*) FROM f), m.id, m.content, m.created_at,
                        m.friend_id, fr.name, fr.avatar_path
                 FROM (SELECT 1 AS one) meta
                 LEFT JOIN f ON 1 = 1
                 LEFT JOIN messages m ON m.rowid = f.rid
                   AND m.deleted_at IS NULL AND m.role != 'system'
                 LEFT JOIN friends fr ON fr.id = m.friend_id AND fr.deleted_at IS NULL
                 ORDER BY m.created_at DESC",
            )?;
            let mapped = stmt.query_map(params![fts_query, FTS_CANDIDATE_CAP + 1], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<i64>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, Option<String>>(6)?,
                ))
            });
            let mut v = Vec::new();
            let mut capped = false;
            if let Ok(rows) = mapped {
                for row in rows.flatten() {
                    let (cnt, id, content, created_at, fid, name, avatar) = row;
                    capped = cnt > FTS_CANDIDATE_CAP;
                    if let (Some(id), Some(content), Some(created_at), Some(fid), Some(name)) =
                        (id, content, created_at, fid, name)
                    {
                        if (v.len() as i64) < limit {
                            v.push((id, content, created_at, fid, name, avatar));
                        }
                    }
                }
            }
            (v, capped)
        };
        hits.truncated |= capped;
        message_ids.extend(found);
    } else {
        let (found, truncated) = scan_messages_like(
            conn,
            &pattern,
            limit,
            deadline,
            SHORT_SCAN_CHUNK,
            SHORT_SCAN_MAX_ROWS,
        )?;
        hits.truncated |= truncated;
        message_ids.extend(found);
    }

    for (id, content, created_at, fid, name, avatar) in message_ids {
        hits.messages.push(SearchHit {
            friend_id: fid,
            friend_name: name,
            avatar,
            message_id: Some(id),
            snippet: snippet_of(&sanitize_preview(&content), 60),
            created_at: Some(created_at),
        });
    }

    // M9⑨：动态内容搜索（有界分块 LIKE；动态无 friend_id 归属时 friend_name=「我的动态」）。
    // 消息扫描已耗尽预算时不再扫动态（保 <200ms），有动态即明示截断。
    if std::time::Instant::now() >= deadline {
        let any_moment: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM moments WHERE deleted_at IS NULL)",
                [],
                |row| row.get(0),
            )
            .unwrap_or(false);
        hits.truncated |= any_moment;
    } else {
        let (moment_rows, truncated) = scan_moments_like(
            conn,
            &pattern,
            limit,
            deadline,
            SHORT_SCAN_CHUNK,
            SHORT_SCAN_MAX_ROWS,
        )?;
        hits.truncated |= truncated;
        for (id, author_type, friend_id_col, content, created_at, fname, avatar) in moment_rows {
            let (friend_id, friend_name, avatar) = if author_type == "friend" {
                (
                    friend_id_col.unwrap_or_default(),
                    fname.unwrap_or_else(|| "朋友".to_string()),
                    avatar,
                )
            } else {
                (String::new(), "我的动态".to_string(), None)
            };
            hits.moments.push(SearchHit {
                friend_id,
                friend_name,
                avatar,
                message_id: Some(id),
                snippet: snippet_of(&content, 60),
                created_at: Some(created_at),
            });
        }
    }
    Ok(hits)
}

#[cfg(test)]
mod short_search_tests {
    use super::*;
    use std::time::{Duration, Instant};

    fn setup(n: i64) -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE friends (id TEXT PRIMARY KEY, name TEXT, remark TEXT, signature TEXT,
               avatar_path TEXT, deleted_at INTEGER);
             CREATE TABLE messages (id TEXT PRIMARY KEY, friend_id TEXT, role TEXT, content TEXT,
               created_at INTEGER, deleted_at INTEGER);
             CREATE INDEX idx_messages_time_deleted ON messages (deleted_at, created_at DESC);
             CREATE TABLE moments (id TEXT PRIMARY KEY, author_type TEXT, friend_id TEXT,
               content TEXT, created_at INTEGER, deleted_at INTEGER);
             CREATE INDEX idx_moments_time ON moments (deleted_at, created_at DESC);
             CREATE VIRTUAL TABLE messages_fts USING fts5(content, tokenize='trigram');
             INSERT INTO friends VALUES ('f1','林小满',NULL,NULL,NULL,NULL);",
        )
        .unwrap();
        // 最旧 3 条含稀有短词「麒麟」，其余为日常内容；created_at 递增。
        for i in 0..n {
            let content = if i < 3 { "麒麟出现" } else { "今天天气不错去公园散步" };
            conn.execute(
                "INSERT INTO messages VALUES (?1,'f1','user',?2,?3,NULL)",
                params![format!("m{i}"), content, 1_700_000_000_000i64 + i * 1000],
            )
            .unwrap();
        }
        conn
    }

    #[test]
    fn short_scan_budget_expired_truncates_honestly() {
        let conn = setup(2_500);
        // 预算已耗尽：只扫第一块（最新 1000 条），稀有词在最旧处 → 无命中但明示截断。
        let (hits, truncated) = scan_messages_like(
            &conn,
            "%麒麟%",
            20,
            Instant::now() - Duration::from_millis(1),
            1_000,
            SHORT_SCAN_MAX_ROWS,
        )
        .unwrap();
        assert!(hits.is_empty());
        assert!(truncated, "未扫完必须标注 truncated，不得假装无结果");
    }

    #[test]
    fn short_scan_exhaustive_finds_oldest_and_not_truncated() {
        let conn = setup(2_500);
        let (hits, truncated) = scan_messages_like(
            &conn,
            "%麒麟%",
            20,
            Instant::now() + Duration::from_secs(60),
            1_000,
            SHORT_SCAN_MAX_ROWS,
        )
        .unwrap();
        assert_eq!(hits.len(), 3);
        assert_eq!(hits[0].0, "m2", "新→旧排序");
        assert!(!truncated);
    }

    #[test]
    fn short_scan_common_term_fills_limit_first_chunk() {
        let conn = setup(2_500);
        let (hits, truncated) = scan_messages_like(
            &conn,
            "%天气%",
            20,
            Instant::now() - Duration::from_millis(1),
            1_000,
            SHORT_SCAN_MAX_ROWS,
        )
        .unwrap();
        assert_eq!(hits.len(), 20);
        assert!(!truncated, "凑满 limit 不是扫描截断");
    }

    #[test]
    fn short_scan_excludes_data_url_and_deleted_friend() {
        let conn = setup(10);
        conn.execute(
            "INSERT INTO messages VALUES ('mx','f1','user','data:image/png;base64,麒麟',9999999999999,NULL)",
            [],
        )
        .unwrap();
        conn.execute("INSERT INTO friends VALUES ('f2','陈默',NULL,NULL,NULL,1)", [])
            .unwrap();
        conn.execute(
            "INSERT INTO messages VALUES ('my','f2','user','麒麟',9999999999998,NULL)",
            [],
        )
        .unwrap();
        let (hits, truncated) = scan_messages_like(
            &conn,
            "%麒麟%",
            20,
            Instant::now() + Duration::from_secs(60),
            1_000,
            SHORT_SCAN_MAX_ROWS,
        )
        .unwrap();
        assert_eq!(hits.len(), 3, "data URL 与已删朋友消息不命中");
        assert!(!truncated);
    }

    #[test]
    fn search_all_short_query_and_long_query_fts_only() {
        let conn = setup(10);
        let hits = search_all(&conn, "麒麟", 20).unwrap();
        assert_eq!(hits.messages.len(), 3);
        assert!(!hits.truncated);
        // ≥3 字只走 FTS：FTS 无此内容时返回空，不回退 LIKE 全扫。
        let hits = search_all(&conn, "麒麟出现", 20).unwrap();
        assert!(hits.messages.is_empty());
        assert!(!hits.truncated);
    }

    #[test]
    fn fts_common_term_candidate_capped_and_flagged() {
        // 1500 条全命中常用词：候选封顶 1000，取最新 20 并明示 truncated。
        let conn = setup(0);
        for i in 0..1_500i64 {
            conn.execute(
                "INSERT INTO messages VALUES (?1,'f1','user','公园散步天气好',?2,NULL)",
                params![format!("m{i}"), 1_700_000_000_000i64 + i * 1000],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO messages_fts(rowid, content) VALUES (?1,'公园散步天气好')",
                params![i + 1],
            )
            .unwrap();
        }
        let hits = search_all(&conn, "公园散步", 20).unwrap();
        assert_eq!(hits.messages.len(), 20);
        assert_eq!(hits.messages[0].message_id.as_deref(), Some("m1499"));
        assert!(hits.truncated, "候选超封顶必须明示");
    }

    #[test]
    fn moments_scan_truncates_honestly() {
        let conn = setup(0);
        for i in 0..2_500i64 {
            let content = if i < 2 { "麒麟动态" } else { "日常动态" };
            conn.execute(
                "INSERT INTO moments VALUES (?1,'me',NULL,?2,?3,NULL)",
                params![format!("mo{i}"), content, 1_700_000_000_000i64 + i * 1000],
            )
            .unwrap();
        }
        let (hits, truncated) = scan_moments_like(
            &conn,
            "%麒麟%",
            20,
            Instant::now() - Duration::from_millis(1),
            1_000,
            SHORT_SCAN_MAX_ROWS,
        )
        .unwrap();
        assert!(hits.is_empty() && truncated);
        let (hits, truncated) = scan_moments_like(
            &conn,
            "%麒麟%",
            20,
            Instant::now() + Duration::from_secs(60),
            1_000,
            SHORT_SCAN_MAX_ROWS,
        )
        .unwrap();
        assert_eq!(hits.len(), 2);
        assert!(!truncated);
    }
}

/// 搜索命中消息属于哪位朋友（进 P05 定位用）。
pub fn message_friend(conn: &Connection, message_id: &str) -> Result<Option<String>> {
    let id = conn
        .query_row(
            "SELECT friend_id FROM messages WHERE id = ?1 AND deleted_at IS NULL",
            params![message_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(id)
}

// ---------------------------------------------------------------------------
// 动态（P03/P09）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MomentRow {
    pub id: String,
    pub author_kind: String,
    pub author_friend_id: Option<String>,
    pub author_name: String,
    pub author_avatar: Option<String>,
    pub content: String,
    pub images: Vec<String>,
    /// 缩略图（M3 审计⑪）：由桥层从派生缩略图文件填充，列表渲染用，不落库。
    #[serde(default)]
    pub thumbs: Vec<String>,
    pub location: Option<String>,
    pub created_at: i64,
    /// M9⑦：可见性 "all"（全部朋友）| "private"（仅自己）。
    #[serde(default)]
    pub visibility: String,
}

#[derive(Debug, Clone)]
pub struct NewMoment<'a> {
    pub id: &'a str,
    pub author_kind: &'a str,
    pub author_friend_id: Option<&'a str>,
    pub content: &'a str,
    /// 已写入私有目录的图片文件名列表（原图不进库）
    pub images: &'a [String],
    pub location: Option<&'a str>,
    /// M9⑦："all" | "private"；None/非法值按 "all"。
    pub visibility: Option<&'a str>,
}

pub fn insert_moment(conn: &Connection, m: &NewMoment<'_>) -> Result<()> {
    let now = now_ms();
    let visibility = match m.visibility {
        Some("private") => "private",
        _ => "all",
    };
    conn.execute(
        "INSERT INTO moments (id, author_type, friend_id, content, images, location, visibility, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)",
        params![
            m.id,
            m.author_kind,
            m.author_friend_id,
            m.content,
            serde_json::to_string(m.images)?,
            m.location,
            visibility,
            now,
        ],
    )?;
    Ok(())
}

fn me_author(conn: &Connection) -> (String, Option<String>) {
    if let Ok(Some(raw)) = crate::db::ops::get_setting(conn, "me.profile") {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
            let name = v.get("name").and_then(|n| n.as_str())
                .filter(|n| !n.trim().is_empty()).unwrap_or("我").to_string();
            let avatar = v.get("avatar").and_then(|a| a.as_str())
                .filter(|a| !a.is_empty()).map(|a| a.to_string());
            return (name, avatar);
        }
    }
    ("我".to_string(), None)
}

const MOMENT_JOIN_COLS: &str =
    "m.id, m.author_type, m.friend_id, m.content, m.images, m.location, m.created_at, m.visibility, f.name, f.remark, f.avatar_path";

type MomentJoinRow = (
    String, String, Option<String>, String, String, Option<String>, i64, String,
    Option<String>, Option<String>, Option<String>,
);

fn moment_row_from_join(row: MomentJoinRow, me: &(String, Option<String>)) -> MomentRow {
    let (id, author_type, friend_id, content, images_json, location, created_at, visibility,
         fname, remark, favatar) = row;
    let (author_name, author_avatar) = if author_type == "friend" {
        match fname {
            Some(name) => (
                remark.filter(|r| !r.trim().is_empty()).unwrap_or(name),
                favatar.filter(|a| !a.is_empty()),
            ),
            // 朋友已删/缺失：显示「朋友」，旧实现假装作者是「我」。
            None => ("朋友".to_string(), None),
        }
    } else {
        me.clone()
    };
    MomentRow {
        id,
        author_kind: author_type,
        author_friend_id: friend_id,
        author_name,
        author_avatar,
        content,
        images: serde_json::from_str(&images_json).unwrap_or_default(),
        thumbs: Vec::new(),
        location,
        created_at,
        visibility,
    }
}

fn read_moment_join_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<MomentJoinRow> {
    Ok((
        row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?,
        row.get(6)?, row.get(7)?, row.get(8)?, row.get(9)?, row.get(10)?,
    ))
}

/// 动态列表（倒序分页）；author 过滤：None=全部（动态流）、Some("me")=我的、Some(friend_id)=她的。
pub fn list_moments(
    conn: &Connection,
    author: Option<&str>,
    limit: u32,
    before_ms: Option<i64>,
) -> Result<Vec<MomentRow>> {
    let limit = limit.clamp(1, 100) as i64;
    let author_kind = author.map(|a| if a == "me" { "me" } else { "friend" });
    let friend_id = author.filter(|a| *a != "me");
    // 作者 JOIN 一次取齐 + me.profile 只读一次（旧实现逐行查，N+1）。
    let me = me_author(conn);
    // 压测 B3 同类：可选过滤/游标动态拼 SQL，参数化 OR 挡索引范围扫。
    let mut conds = String::new();
    let mut args: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();
    if let Some(kind) = author_kind {
        args.push(Box::new(kind.to_string()));
        conds.push_str(&format!(" AND m.author_type = ?{}", args.len()));
    }
    if let Some(fid) = friend_id {
        args.push(Box::new(fid.to_string()));
        conds.push_str(&format!(" AND m.friend_id = ?{}", args.len()));
    }
    if let Some(ms) = before_ms {
        args.push(Box::new(ms));
        conds.push_str(&format!(" AND m.created_at < ?{}", args.len()));
    }
    args.push(Box::new(limit));
    let mut stmt = conn.prepare(&format!(
        "SELECT {MOMENT_JOIN_COLS} FROM moments m
         LEFT JOIN friends f ON f.id = m.friend_id AND f.deleted_at IS NULL
         WHERE m.deleted_at IS NULL{conds}
         ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?{}",
        args.len()
    ))?;
    let params_ref: Vec<&dyn rusqlite::ToSql> = args.iter().map(|b| b.as_ref()).collect();
    let rows = stmt.query_map(params_ref.as_slice(), read_moment_join_row)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(moment_row_from_join(row?, &me));
    }
    Ok(out)
}

pub fn get_moment(conn: &Connection, id: &str) -> Result<Option<MomentRow>> {
    let me = me_author(conn);
    let row = conn
        .query_row(
            &format!(
                "SELECT {MOMENT_JOIN_COLS} FROM moments m
                 LEFT JOIN friends f ON f.id = m.friend_id AND f.deleted_at IS NULL
                 WHERE m.id = ?1 AND m.deleted_at IS NULL"
            ),
            params![id],
            read_moment_join_row,
        )
        .optional()?;
    Ok(row.map(|r| moment_row_from_join(r, &me)))
}

pub fn delete_moment(conn: &Connection, id: &str) -> Result<bool> {
    let n = conn.execute(
        "UPDATE moments SET deleted_at = ?2, updated_at = ?2 WHERE id = ?1 AND deleted_at IS NULL",
        params![id, now_ms()],
    )?;
    Ok(n > 0)
}

pub fn count_moments(conn: &Connection, author: Option<&str>) -> Result<i64> {
    let author_kind = author.map(|a| if a == "me" { "me" } else { "friend" });
    let friend_id = author.filter(|a| *a != "me");
    let mut conds = String::new();
    let mut args: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();
    if let Some(kind) = author_kind {
        args.push(Box::new(kind.to_string()));
        conds.push_str(&format!(" AND author_type = ?{}", args.len()));
    }
    if let Some(fid) = friend_id {
        args.push(Box::new(fid.to_string()));
        conds.push_str(&format!(" AND friend_id = ?{}", args.len()));
    }
    let params_ref: Vec<&dyn rusqlite::ToSql> = args.iter().map(|b| b.as_ref()).collect();
    let n: i64 = conn.query_row(
        &format!("SELECT COUNT(*) FROM moments WHERE deleted_at IS NULL{conds}"),
        params_ref.as_slice(),
        |row| row.get(0),
    )?;
    Ok(n)
}

// ---------------------------------------------------------------------------
// 统计（P06 关系数据 / P04 数据概览与本月 Token）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RelationStats {
    /// 相识天数（按首条消息日期，不足 1 天按 1 天）
    pub days_since_met: i64,
    pub message_count: i64,
    pub memory_count: i64,
    /// 累计 Token（只计真实 usage）
    pub total_tokens: i64,
}

pub fn relation_stats(conn: &Connection, friend_id: &str) -> Result<RelationStats> {
    // 审计⑫（M3）：相识天数按朋友 created_at 起算（不是首条消息时间）。
    let first_at: Option<i64> = conn
        .query_row(
            "SELECT created_at FROM friends WHERE id = ?1",
            params![friend_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    let message_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM messages
         WHERE friend_id = ?1 AND deleted_at IS NULL AND role != 'system'",
        params![friend_id],
        |row| row.get(0),
    )?;
    let memory_count: i64 = conn.query_row(
        "SELECT (SELECT COUNT(*) FROM memories WHERE friend_id = ?1 AND deleted_at IS NULL AND meta NOT LIKE '%superseded%')
              + (SELECT COUNT(*) FROM summaries WHERE friend_id = ?1 AND deleted_at IS NULL)",
        params![friend_id],
        |row| row.get(0),
    )?;
    let total_tokens: i64 = conn.query_row(
        "SELECT COALESCE(SUM(total_tokens), 0) FROM messages
         WHERE friend_id = ?1 AND deleted_at IS NULL AND usage_source = 'api'",
        params![friend_id],
        |row| row.get(0),
    )?;
    let days = first_at
        .map(|at| ((now_ms() - at).max(0) / 86_400_000) + 1)
        .unwrap_or(0);
    Ok(RelationStats {
        days_since_met: days,
        message_count,
        memory_count,
        total_tokens,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GlobalStats {
    pub friend_count: i64,
    pub message_count: i64,
    pub moment_count: i64,
    pub total_tokens: i64,
    /// 本月（自然月）真实用量；服务商未返回用量的轮数单独标注，不估算。
    pub month_input_tokens: i64,
    pub month_output_tokens: i64,
    pub month_total_tokens: i64,
    pub month_turns: i64,
    pub unreturned_usage_turns: i64,
}

// ---------------------------------------------------------------------------
// 全局统计缓存（1.0.21）：global_stats 的全表 SUM/COUNT 在百万行库上首算仍要
// 扫索引，进程内缓存一份；失效靠写指纹而非逐个写入口打点——
//   * total_changes：本连接任何 INSERT/UPDATE/DELETE（含触发器、回滚不回退）
//     都递增，宁可多失效不可漏；
//   * data_version：其他连接提交的写会令本连接该值递增（文件库）；
//   * schema_version：DDL（迁移等）递增。
// 任一变化即重算。键含库文件路径+连接地址+month_start：不同库/跨月不串。
// 新连接打开时由 Database::configure 调 invalidate_global_stats_cache 清空，
// 防恢复备份/重开后地址与指纹与旧条目巧合相同。TTL 仅作未知写路径的兜底。
// ---------------------------------------------------------------------------

#[derive(PartialEq, Eq, Hash)]
struct GlobalStatsCacheKey {
    db_path: String,
    conn_addr: usize,
    month_start_ms: i64,
}

struct CachedGlobalStats {
    fingerprint: (u64, i64, i64),
    stored_at: std::time::Instant,
    stats: GlobalStats,
}

fn global_stats_cache(
) -> &'static std::sync::Mutex<std::collections::HashMap<GlobalStatsCacheKey, CachedGlobalStats>> {
    static CACHE: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<GlobalStatsCacheKey, CachedGlobalStats>>,
    > = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// 清空全局统计缓存（打开新数据库连接时调用，见上）。
pub fn invalidate_global_stats_cache() {
    let mut cache = global_stats_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    cache.clear();
}

fn global_stats_fingerprint(conn: &Connection) -> Result<(String, (u64, i64, i64))> {
    let db_path: Option<String> = conn.query_row(
        "SELECT file FROM pragma_database_list WHERE name = 'main'",
        [],
        |row| row.get(0),
    )?;
    let data_version: i64 = conn.query_row("PRAGMA data_version", [], |row| row.get(0))?;
    let schema_version: i64 = conn.query_row("PRAGMA schema_version", [], |row| row.get(0))?;
    Ok((
        db_path.unwrap_or_default(),
        (conn.total_changes(), data_version, schema_version),
    ))
}

pub fn global_stats(conn: &Connection, month_start_ms: i64) -> Result<GlobalStats> {
    // 指纹取数失败不挡统计：退回直算（不缓存）。
    let Ok((db_path, fingerprint)) = global_stats_fingerprint(conn) else {
        return compute_global_stats(conn, month_start_ms);
    };
    let key = GlobalStatsCacheKey {
        db_path,
        conn_addr: conn as *const Connection as usize,
        month_start_ms,
    };
    {
        let cache = global_stats_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(hit) = cache.get(&key) {
            if hit.fingerprint == fingerprint
                && hit.stored_at.elapsed() < std::time::Duration::from_secs(300)
            {
                return Ok(hit.stats.clone());
            }
        }
    }
    // 指纹在计算前取：计算期间若有其他连接写入，存入的是旧指纹，
    // 下次调用必然未命中重算，不会把过期结果当新鲜的。
    let stats = compute_global_stats(conn, month_start_ms)?;
    {
        let mut cache = global_stats_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if cache.len() >= 8 {
            cache.clear();
        }
        cache.insert(
            key,
            CachedGlobalStats {
                fingerprint,
                stored_at: std::time::Instant::now(),
                stats: stats.clone(),
            },
        );
    }
    Ok(stats)
}

fn compute_global_stats(conn: &Connection, month_start_ms: i64) -> Result<GlobalStats> {
    let friend_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM friends WHERE deleted_at IS NULL",
        [],
        |row| row.get(0),
    )?;
    // 未删非 system = 未删总数 - 未删 system 数（0008 ③）：两段都走覆盖索引，
    // 免旧写法逐行回表判 role。INDEXED BY 写死因规划器无统计时不选覆盖索引。
    let message_count: i64 = conn.query_row(
        "SELECT (SELECT COUNT(*) FROM messages INDEXED BY idx_messages_time_deleted
                  WHERE deleted_at IS NULL)
              - (SELECT COUNT(*) FROM messages INDEXED BY idx_messages_system_alive
                  WHERE deleted_at IS NULL AND role = 'system')",
        [],
        |row| row.get(0),
    )?;
    let moment_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM moments WHERE deleted_at IS NULL",
        [],
        |row| row.get(0),
    )?;
    // INDEXED BY 0008 ②部分覆盖索引：规划器无统计时误选时间索引逐行回表
    // （百万行实测 1.1s vs 0.03s）。迁移到 v8 后该索引必存在。
    let total_tokens: i64 = conn.query_row(
        "SELECT COALESCE(SUM(total_tokens), 0)
         FROM messages INDEXED BY idx_messages_api_usage_time
         WHERE deleted_at IS NULL AND usage_source = 'api'",
        [],
        |row| row.get(0),
    )?;
    // 审计④（M3）：轮数与未返回用量按 reply_group 组末行去重——分条回复一行一条，
    // 逐行计数会把一轮误报成 N 次；usage 挂在组末行，故只看组末。
    // 轮数统计全部组末 assistant 行（含服务商未返回用量的轮），Token 求和只计真实 usage 行。
    //
    // 1.0.21 去相关：旧写法三条查询各带
    //   rowid = (SELECT MAX(rowid) ... COALESCE(reply_group_id,id)=COALESCE(m...))
    // 表达式相等走不了索引，每行全表扫，百万行 >100s。改为一条合并查询 +
    // 反连接判组末：m 是组末 <=> 不存在同组未删且 rowid 更大的行。组键相等
    // COALESCE(m2.reply_group_id, m2.id) = COALESCE(m.reply_group_id, m.id)
    // 等价拆成两条可走索引的反连接（0001 的 idx_messages_reply_group
    // 与主键 id）：
    //   ① m2.reply_group_id = COALESCE(m.reply_group_id, m.id)
    //   ② m2.reply_group_id IS NULL AND m2.id = m.reply_group_id
    // （m.reply_group_id 为 NULL 时②的 m2.id = NULL 永假，只剩①；
    //   非 NULL 时①覆盖同组行、②覆盖以该组 id 为自身 id 的无组行，与旧口径逐行等价。）
    // 外层只扫本月行（idx_messages_time_deleted）；既非 assistant 又非 api 的行
    // 对五项聚合贡献恒为 0，先滤掉省反连接探查（user 行占一半）。
    // 余下每行两次索引探查。
    let (month_input, month_output, month_total, month_turns, unreturned) = conn.query_row(
        "SELECT COALESCE(SUM(CASE WHEN m.usage_source = 'api' THEN m.input_tokens END), 0),
                COALESCE(SUM(CASE WHEN m.usage_source = 'api' THEN m.output_tokens END), 0),
                COALESCE(SUM(CASE WHEN m.usage_source = 'api' THEN m.total_tokens END), 0),
                COALESCE(SUM(CASE WHEN m.role = 'assistant' THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN m.role = 'assistant' AND m.status = 'done'
                                   AND m.usage_source IS NULL THEN 1 ELSE 0 END), 0)
         FROM messages m
         WHERE m.deleted_at IS NULL AND m.created_at >= ?1
           AND (m.role = 'assistant' OR m.usage_source = 'api')
           AND NOT EXISTS (SELECT 1 FROM messages m2
                           WHERE m2.reply_group_id = COALESCE(m.reply_group_id, m.id)
                             AND m2.deleted_at IS NULL AND m2.rowid > m.rowid)
           AND NOT EXISTS (SELECT 1 FROM messages m2
                           WHERE m2.id = m.reply_group_id
                             AND m2.reply_group_id IS NULL
                             AND m2.deleted_at IS NULL AND m2.rowid > m.rowid)",
        params![month_start_ms],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
    )?;
    Ok(GlobalStats {
        friend_count,
        message_count,
        moment_count,
        total_tokens,
        month_input_tokens: month_input,
        month_output_tokens: month_output,
        month_total_tokens: month_total,
        month_turns,
        unreturned_usage_turns: unreturned,
    })
}

// ---------------------------------------------------------------------------
// 示例朋友预置（P02 D7A：首次 1 位可删示例朋友；删除后不复活、升级不重复预置）
// ---------------------------------------------------------------------------

const SEEDED_KEY: &str = "preset.example_friend_seeded";

/// 首次启动预置示例朋友；已预置过（含已删除）则跳过。返回插入的朋友 id。
pub fn seed_example_friend_if_needed(conn: &Connection) -> Result<Option<String>> {
    let seeded: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![SEEDED_KEY],
            |row| row.get(0),
        )
        .optional()?;
    if seeded.is_some() {
        return Ok(None);
    }
    let id = uuid_v4();
    let now = now_ms();
    let persona = serde_json::json!({
        "mode": "structured",
        "fields": {
            "personality": "温柔可靠，偶尔有点小调皮，说话轻快自然",
            "background": "和你是多年的老朋友，彼此很熟悉",
            "speaking": "短句为主，会用语气词，像真人发消息",
            "relation": "无话不谈的好朋友",
            "bottomLine": "不聊危险话题，不冒充真人身份"
        },
        "text": "",
        "greeting": "嗨，我是小语～这是示例朋友，你可以随时编辑或删除我。",
        "examples": "",
        "systemPromptOverride": "",
        "sampling": null
    })
    .to_string();
    conn.execute(
        "INSERT INTO friends (id, name, remark, avatar_path, cover_path, signature, gender, age,
                              birthday, region, tags, group_name, persona, schedule, model_binding,
                              is_pinned, is_muted, sort_order, created_at, updated_at)
         VALUES (?1, ?2, NULL, NULL, NULL, ?3, NULL, NULL, NULL, NULL, ?4, ?5, ?6, ?7, NULL, 0, 0, 0, ?8, ?8)",
        params![
            id,
            "小语（示例）",
            "这是示例朋友，可随时删除",
            "[]",
            "示例",
            persona,
            serde_json::json!({"start": "08:00", "end": "22:00"}).to_string(),
            now,
        ],
    )?;
    conn.execute(
        "INSERT INTO settings (key, value, updated_at) VALUES (?1, '1', ?2)",
        params![SEEDED_KEY, now],
    )?;
    Ok(Some(id))
}
