//! M9 后端补齐轮数据原语：提示词包 CRUD、分组实体、动态互动（visibility/评论/点赞）、
//! 记忆三层视图与锚点管理、全局搜索补动态、Token 预算与本地占用。
//! 全部本地查询，零 Token 零联网；friend 隔离口径与 ops.rs 一致。

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::error::Result;
use crate::time::now_ms;

fn uuid_v4() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// 我的显示名：读 settings me.profile（与动态条目/封面头同一数据源），
/// 没设资料时回退「我」。此前评论作者写死「我」，改了昵称评论区不跟。
fn me_display_name(conn: &Connection) -> String {
    me_profile(conn).0
}

/// 我的昵称+头像（me.profile 同一数据源）：点赞名单/评论作者共用。
fn me_profile(conn: &Connection) -> (String, Option<String>) {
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

/// 粗略 token 估算（与 memory_store::est_tokens / 前端 roughTokens 同口径）。
pub fn est_tokens(text: &str) -> i64 {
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

// ---------------------------------------------------------------------------
// ⑥ 提示词包（用户自建；混合语义：enabled=自动注入按 scope，临时注入走 chat_send 一次性参数）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptPack {
    pub id: String,
    pub name: String,
    pub content: String,
    /// "global" = 所有朋友 / "friend" = 仅 friend_id 指定朋友
    pub scope: String,
    pub friend_id: Option<String>,
    pub enabled: bool,
    pub order_index: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

const PACK_COLS: &str =
    "id, name, content, scope, friend_id, enabled, order_index, created_at, updated_at";

fn row_to_pack(row: &rusqlite::Row<'_>) -> rusqlite::Result<PromptPack> {
    Ok(PromptPack {
        id: row.get(0)?,
        name: row.get(1)?,
        content: row.get(2)?,
        scope: row.get(3)?,
        friend_id: row.get(4)?,
        enabled: row.get::<_, i64>(5)? != 0,
        order_index: row.get(6)?,
        created_at: row.get(7)?,
        updated_at: row.get(8)?,
    })
}

/// 列出未删除的提示词包（按 order_index、created_at 升序）。friend_id 过滤仅对 scope='friend' 生效。
pub fn list_prompt_packs(conn: &Connection) -> Result<Vec<PromptPack>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {PACK_COLS} FROM prompt_packs WHERE deleted_at IS NULL
         ORDER BY order_index ASC, created_at ASC"
    ))?;
    let rows = stmt
        .query_map([], row_to_pack)?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// 新建/更新提示词包（id 为空则新建）。scope 仅接受 global/friend；friend scope 必须带 friend_id。
pub fn save_prompt_pack(
    conn: &Connection,
    id: Option<&str>,
    name: &str,
    content: &str,
    scope: &str,
    friend_id: Option<&str>,
    enabled: bool,
) -> Result<String> {
    if scope != "global" && scope != "friend" {
        return Err(crate::error::EngineError::InvalidInput(
            "提示词包作用域仅支持 global/friend".into(),
        ));
    }
    let friend_id = match scope {
        // global 不留 friend_id 残值（切回全局后旧归属不得幽灵生效/进备份误导）。
        "global" => None,
        _ => match friend_id.map(str::trim).filter(|f| !f.is_empty()) {
            Some(f) => Some(f),
            None => {
                return Err(crate::error::EngineError::InvalidInput(
                    "friend 作用域的提示词包必须指定朋友".into(),
                ))
            }
        },
    };
    if content.len() > 200_000 {
        return Err(crate::error::EngineError::InvalidInput(
            "提示词包内容过长（上限 200KB）".into(),
        ));
    }
    if let Some(fid) = friend_id {
        let exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM friends WHERE id = ?1 AND deleted_at IS NULL)",
            params![fid],
            |r| r.get::<_, i64>(0).map(|v| v != 0),
        )?;
        if !exists {
            return Err(crate::error::EngineError::InvalidInput(
                "提示词包指定的朋友不存在".into(),
            ));
        }
    }
    let name = name.trim();
    if name.chars().count() > 80 {
        return Err(crate::error::EngineError::InvalidInput(
            "提示词包名称最多 80 字".into(),
        ));
    }
    if name.is_empty() {
        return Err(crate::error::EngineError::InvalidInput(
            "提示词包名称不能为空".into(),
        ));
    }
    let now = now_ms();
    match id {
        Some(id) => {
            let n = conn.execute(
                "UPDATE prompt_packs SET name=?2, content=?3, scope=?4, friend_id=?5, enabled=?6, updated_at=?7
                 WHERE id=?1 AND deleted_at IS NULL",
                params![id, name, content, scope, friend_id, enabled as i64, now],
            )?;
            if n == 0 {
                return Err(crate::error::EngineError::InvalidInput(
                    "提示词包不存在".into(),
                ));
            }
            Ok(id.to_string())
        }
        None => {
            let id = uuid_v4();
            let next: i64 = conn.query_row(
                "SELECT COALESCE(MAX(order_index), -1) + 1 FROM prompt_packs WHERE deleted_at IS NULL",
                [],
                |r| r.get(0),
            )?;
            conn.execute(
                "INSERT INTO prompt_packs (id, name, content, scope, friend_id, enabled, order_index, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)",
                params![id, name, content, scope, friend_id, enabled as i64, next, now],
            )?;
            Ok(id)
        }
    }
}

/// 软删除提示词包。
pub fn delete_prompt_pack(conn: &Connection, id: &str) -> Result<bool> {
    let n = conn.execute(
        "UPDATE prompt_packs SET deleted_at=?2, updated_at=?2 WHERE id=?1 AND deleted_at IS NULL",
        params![id, now_ms()],
    )?;
    Ok(n > 0)
}

/// 排序：按传入 id 顺序重写 order_index（未列出的保持原相对顺序排到后面）。
pub fn reorder_prompt_packs(conn: &Connection, ids: &[String]) -> Result<()> {
    // 去重保序；id 一律参数绑定（旧实现把 id 拼进 SQL 字符串，含引号即注入/报错）。
    let mut seen = std::collections::HashSet::new();
    let ids: Vec<&String> = ids.iter().filter(|id| seen.insert(id.as_str())).collect();
    if ids.len() > 1000 {
        return Err(crate::error::EngineError::InvalidInput(
            "提示词包排序条目过多".into(),
        ));
    }
    let now = now_ms();
    conn.execute("BEGIN IMMEDIATE", [])?;
    let result = (|| -> Result<()> {
        for (i, id) in ids.iter().enumerate() {
            conn.execute(
                "UPDATE prompt_packs SET order_index=?2, updated_at=?3 WHERE id=?1 AND deleted_at IS NULL",
                params![id, i as i64, now],
            )?;
        }
        // 未列出的按原相对顺序接在后面并归一化为连续序号：旧实现每次把
        // order_index 加上已列数量，反复排序数值无限膨胀、相对顺序漂移。
        let listed: std::collections::HashSet<&str> = ids.iter().map(|i| i.as_str()).collect();
        let rest: Vec<String> = {
            let mut stmt = conn.prepare(
                "SELECT id FROM prompt_packs WHERE deleted_at IS NULL
                 ORDER BY order_index ASC, created_at ASC",
            )?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
            rows.filter_map(|x| x.ok())
                .filter(|id| !listed.contains(id.as_str()))
                .collect()
        };
        for (i, id) in rest.iter().enumerate() {
            conn.execute(
                "UPDATE prompt_packs SET order_index=?2, updated_at=?3 WHERE id=?1 AND deleted_at IS NULL",
                params![id, (ids.len() + i) as i64, now],
            )?;
        }
        Ok(())
    })();
    match result {
        Ok(()) => {
            crate::db::commit_or_rollback(conn)?;
            Ok(())
        }
        Err(e) => {
            let _ = conn.execute("ROLLBACK", []);
            Err(e)
        }
    }
}

/// 启停。
pub fn set_prompt_pack_enabled(conn: &Connection, id: &str, enabled: bool) -> Result<bool> {
    let n = conn.execute(
        "UPDATE prompt_packs SET enabled=?2, updated_at=?3 WHERE id=?1 AND deleted_at IS NULL",
        params![id, enabled as i64, now_ms()],
    )?;
    Ok(n > 0)
}

/// 自动注入块（M9 与插件提示词包同语义）：enabled 且 scope 匹配的用户包按序拼接。
pub fn prompt_pack_block_for(
    conn: &Connection,
    friend_id: &str,
    order: &[String],
) -> Option<(String, i64)> {
    let packs = list_prompt_packs(conn).unwrap_or_default();
    let scope_ok = |p: &PromptPack| -> bool {
        p.enabled
            && (p.scope == "global"
                || (p.scope == "friend" && p.friend_id.as_deref() == Some(friend_id)))
    };
    let mut picked: Vec<(&str, &str)> = Vec::new();
    let mut picked_ids = std::collections::HashSet::new();
    for id in order {
        if let Some(p) = packs.iter().find(|p| &p.id == id && scope_ok(p)) {
            if picked_ids.insert(p.id.as_str()) {
                picked.push((p.name.as_str(), p.content.as_str()));
            }
        }
    }
    for p in packs.iter().filter(|p| scope_ok(p) && !picked_ids.contains(p.id.as_str())) {
        picked.push((p.name.as_str(), p.content.as_str()));
    }
    if picked.is_empty() {
        return None;
    }
    // 自动注入总量封顶（200KB）：多包叠加不得无上限爆上下文与 Token。
    let mut block = String::from("\n=== 提示词包（自动注入） ===\n");
    for (name, text) in &picked {
        if block.len() + text.len() > 200_000 {
            break;
        }
        block.push_str(&format!("【{}】\n{}\n", name, text));
    }
    let tokens = est_tokens(&block);
    Some((block, tokens))
}

// ---------------------------------------------------------------------------
// ⑧ 分组实体（空组持久化、删组/改名）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendGroup {
    pub id: String,
    pub name: String,
    pub sort_order: i64,
    pub created_at: i64,
}

/// 分组列表（含空组；未删除；按 sort_order、created_at 升序）。
pub fn list_groups(conn: &Connection) -> Result<Vec<FriendGroup>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, sort_order, created_at FROM friend_groups
         WHERE deleted_at IS NULL ORDER BY sort_order ASC, created_at ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(FriendGroup {
            id: row.get(0)?,
            name: row.get(1)?,
            sort_order: row.get(2)?,
            created_at: row.get(3)?,
        })
    })?;
    Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
}

/// 新建（或按名返回已有）分组；空名报错。空组也持久化。
pub fn ensure_group(conn: &Connection, name: &str) -> Result<FriendGroup> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 40 {
        return Err(crate::error::EngineError::InvalidInput(
            "分组名须为 1-40 字".into(),
        ));
    }
    let existing: Option<(String, String, i64, i64)> = conn
        .query_row(
            "SELECT id, name, sort_order, created_at FROM friend_groups
             WHERE name = ?1 AND deleted_at IS NULL",
            params![name],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    if let Some((id, name, sort_order, created_at)) = existing {
        return Ok(FriendGroup {
            id,
            name,
            sort_order,
            created_at,
        });
    }
    let now = now_ms();
    let id = uuid_v4();
    let next: i64 = conn.query_row(
        "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM friend_groups WHERE deleted_at IS NULL",
        [],
        |r| r.get(0),
    )?;
    conn.execute(
        "INSERT INTO friend_groups (id, name, sort_order, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)",
        params![id, name, next, now],
    )?;
    Ok(FriendGroup {
        id,
        name: name.to_string(),
        sort_order: next,
        created_at: now,
    })
}

/// 改名：同时迁移 friends.group_name 引用；重名报错。
pub fn rename_group(conn: &Connection, id: &str, new_name: &str) -> Result<()> {
    let new_name = new_name.trim();
    if new_name.is_empty() || new_name.chars().count() > 40 {
        return Err(crate::error::EngineError::InvalidInput(
            "分组名须为 1-40 字".into(),
        ));
    }
    let old: Option<String> = conn
        .query_row(
            "SELECT name FROM friend_groups WHERE id = ?1 AND deleted_at IS NULL",
            params![id],
            |r| r.get(0),
        )
        .optional()?;
    let old = old.ok_or_else(|| {
        crate::error::EngineError::InvalidInput("分组不存在".into())
    })?;
    let dup: Option<String> = conn
        .query_row(
            "SELECT id FROM friend_groups WHERE name = ?1 AND deleted_at IS NULL AND id != ?2",
            params![new_name, id],
            |r| r.get(0),
        )
        .optional()?;
    if dup.is_some() {
        return Err(crate::error::EngineError::InvalidInput(
            "已存在同名分组".into(),
        ));
    }
    let now = now_ms();
    conn.execute("BEGIN IMMEDIATE", [])?;
    let result = (|| -> Result<()> {
        let n = conn.execute(
            "UPDATE friend_groups SET name = ?2, updated_at = ?3 WHERE id = ?1 AND deleted_at IS NULL",
            params![id, new_name, now],
        )?;
        if n == 0 {
            return Err(crate::error::EngineError::InvalidInput("分组不存在".into()));
        }
        conn.execute(
            "UPDATE friends SET group_name = ?2, updated_at = ?3 WHERE group_name = ?1 AND deleted_at IS NULL",
            params![old, new_name, now],
        )?;
        Ok(())
    })();
    match result {
        Ok(()) => {
            crate::db::commit_or_rollback(conn)?;
            Ok(())
        }
        Err(e) => {
            let _ = conn.execute("ROLLBACK", []);
            Err(e)
        }
    }
}

/// 删组：软删组实体，朋友的 group_name 置空（朋友不删）。
pub fn delete_group(conn: &Connection, id: &str) -> Result<bool> {
    let now = now_ms();
    let old: Option<String> = conn
        .query_row(
            "SELECT name FROM friend_groups WHERE id = ?1 AND deleted_at IS NULL",
            params![id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(old) = old else {
        return Ok(false);
    };
    conn.execute("BEGIN IMMEDIATE", [])?;
    let result = (|| -> Result<()> {
        let n = conn.execute(
            "UPDATE friend_groups SET deleted_at = ?2, updated_at = ?2 WHERE id = ?1 AND deleted_at IS NULL",
            params![id, now],
        )?;
        if n == 0 {
            return Err(crate::error::EngineError::InvalidInput("分组不存在".into()));
        }
        conn.execute(
            "UPDATE friends SET group_name = NULL, updated_at = ?2 WHERE group_name = ?1 AND deleted_at IS NULL",
            params![old, now],
        )?;
        Ok(())
    })();
    match result {
        Ok(()) => {
            crate::db::commit_or_rollback(conn)?;
            Ok(true)
        }
        Err(e) => {
            let _ = conn.execute("ROLLBACK", []);
            Err(e)
        }
    }
}

// ---------------------------------------------------------------------------
// ⑦ 动态互动：visibility / 评论（200 字上限）/ 点赞
// ---------------------------------------------------------------------------

pub const COMMENT_MAX_CHARS: usize = 200;

/// 动态可见性写入（'all' | 'private'；其他值拒绝）。
pub fn set_moment_visibility(conn: &Connection, id: &str, visibility: &str) -> Result<bool> {
    if visibility != "all" && visibility != "private" {
        return Err(crate::error::EngineError::InvalidInput(
            "visibility 仅支持 all/private".into(),
        ));
    }
    let n = conn.execute(
        "UPDATE moments SET visibility = ?2, updated_at = ?3 WHERE id = ?1 AND deleted_at IS NULL",
        params![id, visibility, now_ms()],
    )?;
    Ok(n > 0)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MomentComment {
    pub id: String,
    pub moment_id: String,
    pub author_kind: String,
    pub author_friend_id: Option<String>,
    pub author_name: String,
    pub content: String,
    pub created_at: i64,
    /// 1.0.14 回复对象（迁移 0007）：None=普通评论；name 读侧实时解析
    /// （备注优先），朋友已删回退发表时快照。
    #[serde(default)]
    pub reply_to_kind: Option<String>,
    #[serde(default)]
    pub reply_to_friend_id: Option<String>,
    #[serde(default)]
    pub reply_to_name: Option<String>,
}

/// 发表回复时传入的回复对象（前端点哪条评论回复哪条，标识+昵称快照）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommentReplyTo {
    pub kind: String,
    pub friend_id: Option<String>,
    pub name: String,
}

/// 评论列表（升序，最多 1000 条）。作者名 JOIN 一次取齐：
/// 旧实现逐条查朋友 + 逐条读 settings（N+1）。
pub fn list_comments(conn: &Connection, moment_id: &str) -> Result<Vec<MomentComment>> {
    let me_name = me_display_name(conn);
    let mut stmt = conn.prepare(
        "SELECT c.id, c.moment_id, c.author_kind, c.author_friend_id, c.content, c.created_at,
                f.name, f.remark,
                c.reply_to_kind, c.reply_to_friend_id, c.reply_to_name, rf.name, rf.remark
         FROM moment_comments c
         LEFT JOIN friends f ON f.id = c.author_friend_id AND f.deleted_at IS NULL
         LEFT JOIN friends rf ON rf.id = c.reply_to_friend_id AND rf.deleted_at IS NULL
         WHERE c.moment_id = ?1 AND c.deleted_at IS NULL
         ORDER BY c.created_at ASC LIMIT 1000",
    )?;
    let rows = stmt.query_map(params![moment_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, i64>(5)?,
            row.get::<_, Option<String>>(6)?,
            row.get::<_, Option<String>>(7)?,
            row.get::<_, Option<String>>(8)?,
            row.get::<_, Option<String>>(9)?,
            row.get::<_, Option<String>>(10)?,
            row.get::<_, Option<String>>(11)?,
            row.get::<_, Option<String>>(12)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (id, moment_id, author_kind, author_friend_id, content, created_at, fname, remark,
             reply_to_kind, reply_to_friend_id, reply_snapshot, rfname, rfremark) = row?;
        let author_name = if author_kind == "friend" {
            match fname {
                // 备注优先，与动态条目/消息/通讯录一致；空备注回退网名。
                Some(name) => remark.filter(|r| !r.trim().is_empty()).unwrap_or(name),
                None => "朋友".to_string(),
            }
        } else {
            me_name.clone()
        };
        let reply_to_name = match reply_to_kind.as_deref() {
            Some("me") => Some(me_name.clone()),
            Some("friend") => Some(match rfname {
                Some(name) => rfremark.filter(|r| !r.trim().is_empty()).unwrap_or(name),
                // 朋友已删：回退发表时快照，不显示假名。
                None => reply_snapshot.filter(|n| !n.trim().is_empty())
                    .unwrap_or_else(|| "朋友".to_string()),
            }),
            _ => None,
        };
        out.push(MomentComment {
            id,
            moment_id,
            author_kind,
            author_friend_id,
            author_name,
            content,
            created_at,
            reply_to_kind,
            reply_to_friend_id,
            reply_to_name,
        });
    }
    Ok(out)
}

/// 发表评论（限「我」；200 字上限，超出报错不截断——禁止假成功）。
pub fn add_comment(
    conn: &Connection,
    moment_id: &str,
    content: &str,
    reply_to: Option<&CommentReplyTo>,
) -> Result<MomentComment> {
    let content = content.trim();
    if content.is_empty() {
        return Err(crate::error::EngineError::InvalidInput(
            "评论内容不能为空".into(),
        ));
    }
    if content.chars().count() > COMMENT_MAX_CHARS {
        return Err(crate::error::EngineError::InvalidInput(format!(
            "评论上限 {COMMENT_MAX_CHARS} 字"
        )));
    }
    let exists: Option<String> = conn
        .query_row(
            "SELECT id FROM moments WHERE id = ?1 AND deleted_at IS NULL",
            params![moment_id],
            |r| r.get(0),
        )
        .optional()?;
    if exists.is_none() {
        return Err(crate::error::EngineError::InvalidInput(
            "动态不存在".into(),
        ));
    }
    // 回复对象校验：kind 只认 me/friend，friend 必须带 id；非法直接拒绝不假装落库。
    let (reply_kind, reply_friend_id, reply_name) = match reply_to {
        Some(r) if r.kind == "me" => (Some("me"), None, Some(me_display_name(conn))),
        Some(r) if r.kind == "friend" => {
            let fid = r.friend_id.as_deref().filter(|s| !s.is_empty()).ok_or_else(|| {
                crate::error::EngineError::InvalidInput("回复对象缺少朋友标识".into())
            })?;
            let name: String = r.name.trim().chars().take(50).collect();
            (Some("friend"), Some(fid.to_string()),
             Some(if name.is_empty() { "朋友".to_string() } else { name }))
        }
        Some(_) => {
            return Err(crate::error::EngineError::InvalidInput(
                "回复对象类型非法".into(),
            ))
        }
        None => (None, None, None),
    };
    let now = now_ms();
    let id = uuid_v4();
    conn.execute(
        "INSERT INTO moment_comments (id, moment_id, author_kind, content, created_at,
                                      reply_to_kind, reply_to_friend_id, reply_to_name)
         VALUES (?1, ?2, 'me', ?3, ?4, ?5, ?6, ?7)",
        params![id, moment_id, content, now, reply_kind, reply_friend_id, reply_name],
    )?;
    Ok(MomentComment {
        id,
        moment_id: moment_id.to_string(),
        author_kind: "me".to_string(),
        author_friend_id: None,
        author_name: me_display_name(conn),
        content: content.to_string(),
        created_at: now,
        reply_to_kind: reply_kind.map(|s| s.to_string()),
        reply_to_friend_id: reply_friend_id,
        reply_to_name: reply_name,
    })
}

/// 删评论（软删）。
pub fn delete_comment(conn: &Connection, id: &str) -> Result<bool> {
    let n = conn.execute(
        "UPDATE moment_comments SET deleted_at = ?2 WHERE id = ?1 AND deleted_at IS NULL",
        params![id, now_ms()],
    )?;
    Ok(n > 0)
}

/// 点赞切换（限「我」）：返回切换后的点赞状态。
pub fn toggle_like(conn: &Connection, moment_id: &str) -> Result<bool> {
    let exists: Option<String> = conn
        .query_row(
            "SELECT id FROM moments WHERE id = ?1 AND deleted_at IS NULL",
            params![moment_id],
            |r| r.get(0),
        )
        .optional()?;
    if exists.is_none() {
        return Err(crate::error::EngineError::InvalidInput("动态不存在".into()));
    }
    let now = now_ms();
    let existing: Option<String> = conn
        .query_row(
            "SELECT moment_id FROM moment_likes WHERE moment_id = ?1 AND liker_kind = 'me'",
            params![moment_id],
            |r| r.get(0),
        )
        .optional()?;
    if existing.is_some() {
        conn.execute(
            "DELETE FROM moment_likes WHERE moment_id = ?1 AND liker_kind = 'me'",
            params![moment_id],
        )?;
        Ok(false)
    } else {
        conn.execute(
            "INSERT INTO moment_likes (moment_id, liker_kind, created_at) VALUES (?1, 'me', ?2)",
            params![moment_id, now],
        )?;
        Ok(true)
    }
}

/// 点赞人（1.0.14 微信式互动区人名行）：名字备注优先，头像为引用
/// （朋友 avatar_path / 我的 me.profile avatar，前端 Avatar 组件同口径渲染）。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MomentLiker {
    pub kind: String,
    pub friend_id: Option<String>,
    pub name: String,
    pub avatar: Option<String>,
}

/// 动态互动汇总（评论数/点赞数/点赞人名单/我是否点赞）。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MomentSocial {
    pub comment_count: i64,
    pub like_count: i64,
    pub liked_by_me: bool,
    pub visibility: String,
    /// 点赞人名单（按点赞时间升序）；like_count 恒等于其长度。
    #[serde(default)]
    pub likers: Vec<MomentLiker>,
}

pub fn moment_social(conn: &Connection, moment_id: &str) -> Result<MomentSocial> {
    // 单查询取齐；动态不存在明确报错（旧实现 visibility 静默回退 "all" 假数据）。
    let row = conn
        .query_row(
            "SELECT m.visibility,
                    (SELECT COUNT(*) FROM moment_comments c
                      WHERE c.moment_id = m.id AND c.deleted_at IS NULL)
             FROM moments m WHERE m.id = ?1 AND m.deleted_at IS NULL",
            params![moment_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
        )
        .optional()?;
    let (visibility, comment_count) = row.ok_or_else(|| {
        crate::error::EngineError::InvalidInput("动态不存在".into())
    })?;
    let (me_name, me_avatar) = me_profile(conn);
    let mut stmt = conn.prepare(
        "SELECT l.liker_kind, l.liker_friend_id, f.name, f.remark, f.avatar_path
         FROM moment_likes l
         LEFT JOIN friends f ON f.id = l.liker_friend_id AND f.deleted_at IS NULL
         WHERE l.moment_id = ?1
         ORDER BY l.created_at ASC, l.rowid ASC",
    )?;
    let rows = stmt.query_map(params![moment_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, Option<String>>(4)?,
        ))
    })?;
    let mut likers = Vec::new();
    for row in rows {
        let (kind, friend_id, fname, remark, favatar) = row?;
        let (name, avatar) = if kind == "friend" {
            match fname {
                Some(name) => (
                    remark.filter(|r| !r.trim().is_empty()).unwrap_or(name),
                    favatar.filter(|a| !a.is_empty()),
                ),
                None => ("朋友".to_string(), None),
            }
        } else {
            (me_name.clone(), me_avatar.clone())
        };
        likers.push(MomentLiker { kind, friend_id, name, avatar });
    }
    Ok(MomentSocial {
        comment_count,
        like_count: likers.len() as i64,
        liked_by_me: likers.iter().any(|l| l.kind == "me"),
        visibility,
        likers,
    })
}

// ---------------------------------------------------------------------------
// ④ 记忆三层视图与锚点管理（核心锚点 layer0 / 活跃上下文 layer1 / 临时状态 layer2）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MemoryLayerStats {
    /// 核心锚点（layer 0，tau_core）
    pub anchor_count: i64,
    /// 活跃上下文（layer 1，tau_active）
    pub active_count: i64,
    /// 临时状态（layer 2，tau_ephemeral）
    pub ephemeral_count: i64,
    /// 摘要条数（summaries）
    pub summary_count: i64,
    /// 本轮注入量（估算 token；由发送管线写入 settings，
    /// 上限口径 = 三层预算 memory.token_budget（默认 600）
    /// + 摘要独立上限 memory.summary_token_budget（默认 200））
    pub last_inject_tokens: i64,
}

/// 本轮注入量展示/落库钳制上限：三层预算（settings `memory.token_budget`，
/// 默认 600、钳制 200–2000）+ 摘要独立上限（settings
/// `memory.summary_token_budget`，默认 200、钳制 0–1000），
/// 与引擎实际注入量口径一致（占用详情分母同步读同一组设置值）。
fn inject_tokens_cap(conn: &Connection) -> Result<i64> {
    let raw = crate::db::ops::get_setting(conn, "memory.token_budget")?;
    let summary_raw = crate::db::ops::get_setting(conn, "memory.summary_token_budget")?;
    Ok((crate::engine::memory::parse_token_budget(raw.as_deref())
        + crate::engine::memory::parse_summary_token_budget(summary_raw.as_deref())) as i64)
}

pub fn memory_stats(conn: &Connection, friend_id: &str) -> Result<MemoryLayerStats> {
    let (anchor_count, active_count, ephemeral_count, summary_count) = conn.query_row(
        "SELECT
           (SELECT COUNT(*) FROM memories WHERE friend_id=?1 AND layer=0 AND deleted_at IS NULL AND meta NOT LIKE '%superseded%'),
           (SELECT COUNT(*) FROM memories WHERE friend_id=?1 AND layer=1 AND deleted_at IS NULL AND meta NOT LIKE '%superseded%'),
           (SELECT COUNT(*) FROM memories WHERE friend_id=?1 AND layer=2 AND deleted_at IS NULL AND meta NOT LIKE '%superseded%'),
           (SELECT COUNT(*) FROM summaries WHERE friend_id=?1 AND deleted_at IS NULL)",
        params![friend_id],
        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?)),
    )?;
    // 注入记忆关时本轮注入量恒 0（不显示关闭前的旧落库值）。
    let last_inject_tokens: i64 = if memory_inject_enabled(conn, friend_id)? {
        crate::db::ops::get_setting(
            conn,
            &format!("memory.last_inject_tokens.{friend_id}"),
        )?
        .and_then(|v| v.parse().ok())
        .unwrap_or(0)
    } else {
        0
    };
    Ok(MemoryLayerStats {
        anchor_count,
        active_count,
        ephemeral_count,
        summary_count,
        last_inject_tokens: last_inject_tokens.clamp(0, inject_tokens_cap(conn)?),
    })
}

/// 锚点增（layer 0 核心锚点，不衰减）。
pub fn add_anchor(conn: &Connection, friend_id: &str, content: &str) -> Result<String> {
    let content = content.trim();
    if content.is_empty() || content.chars().count() > 2000 {
        return Err(crate::error::EngineError::InvalidInput(
            "锚点内容须为 1-2000 字".into(),
        ));
    }
    let friend_exists: Option<String> = conn
        .query_row(
            "SELECT id FROM friends WHERE id = ?1 AND deleted_at IS NULL",
            params![friend_id],
            |r| r.get(0),
        )
        .optional()?;
    if friend_exists.is_none() {
        return Err(crate::error::EngineError::InvalidInput("朋友不存在".into()));
    }
    let now = now_ms();
    let id = uuid_v4();
    conn.execute(
        "INSERT INTO memories (id, friend_id, layer, weight, importance, last_turn, source_message_ids, content, created_at, updated_at, category)
         VALUES (?1, ?2, 0, 1.0, 1.0, 0, '[]', ?3, ?4, ?4, 'anchor')",
        params![id, friend_id, content, now],
    )?;
    Ok(id)
}

/// 锚点删（单条软删）。
pub fn delete_anchor(conn: &Connection, friend_id: &str, id: &str) -> Result<bool> {
    let n = conn.execute(
        "UPDATE memories SET deleted_at = ?3, updated_at = ?3
         WHERE id = ?1 AND friend_id = ?2 AND layer = 0 AND deleted_at IS NULL",
        params![id, friend_id, now_ms()],
    )?;
    Ok(n > 0)
}

/// 锚点清空（仅 layer 0；layer 1/2 的引擎记忆不动）。
pub fn clear_anchors(conn: &Connection, friend_id: &str) -> Result<usize> {
    let n = conn.execute(
        "UPDATE memories SET deleted_at = ?2, updated_at = ?2
         WHERE friend_id = ?1 AND layer = 0 AND deleted_at IS NULL",
        params![friend_id, now_ms()],
    )?;
    Ok(n)
}

/// 记忆条目来源摘要：src_ids 指向 memory_raw 环形缓冲里的原文消息，
/// 摘要只回角色 + 截断片段 + 时间（原文已滚出缓冲时 sources 为空、
/// src_ids 仍保留条数供前端说明）。手动锚点 src_ids 为空。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySourceView {
    /// raw 消息编号（与 src_ids 对应）
    pub id: i64,
    /// user / assistant
    pub role: String,
    /// 原文片段（清洗表情/图片 data URL、折叠空白、截断 60 字）
    pub snippet: String,
    pub ts: i64,
}

/// 三层条目列表（供记忆抽屉真实数据；layer 0/1/2）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEntryView {
    pub id: String,
    pub layer: i64,
    pub content: String,
    pub category: String,
    pub importance: f64,
    pub created_at: i64,
    /// 来源 raw 消息编号（source_message_ids 原样返回）
    pub src_ids: Vec<i64>,
    /// 来源摘要（src_ids 在 memory_raw 中仍可解析到的部分，按 src_ids 顺序）
    pub sources: Vec<MemorySourceView>,
    /// 1.0.31 B 融入 S1/S4：本地规则标题卡（旧数据为空，前端回退 content）。
    pub title: String,
    /// 1.0.31 B 融入 S3：已被同槽位新值替代（保留可查、不注入）。
    pub superseded: bool,
}

fn source_snippet(raw: &str) -> String {
    let cleaned = crate::engine::chat_engine::sanitize_prompt_text(raw);
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut snippet: String = collapsed.chars().take(60).collect();
    if collapsed.chars().count() > 60 {
        snippet.push('…');
    }
    snippet
}

pub fn list_memory_entries(
    conn: &Connection,
    friend_id: &str,
    layer: Option<i64>,
) -> Result<Vec<MemoryEntryView>> {
    if let Some(l) = layer {
        if !(0..=2).contains(&l) {
            return Err(crate::error::EngineError::InvalidInput(
                "记忆层级仅支持 0/1/2".into(),
            ));
        }
    }
    // 来源原文在 memory_raw 快照里（raw id → 角色/片段/时间），整表只读一次。
    let raw_by_id: std::collections::HashMap<i64, MemorySourceView> = conn
        .query_row(
            "SELECT raw_json FROM memory_raw WHERE friend_id = ?1",
            params![friend_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .and_then(|json| {
            serde_json::from_str::<Vec<crate::engine::memory::RawMessage>>(&json).ok()
        })
        .map(|raws| {
            raws.into_iter()
                .map(|m| {
                    (
                        m.id,
                        MemorySourceView {
                            id: m.id,
                            role: m.r,
                            snippet: source_snippet(&m.c),
                            ts: m.ts,
                        },
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    let mut stmt = conn.prepare(
        "SELECT id, layer, content, category, importance, created_at, source_message_ids, meta
         FROM memories
         WHERE friend_id = ?1 AND deleted_at IS NULL AND (?2 IS NULL OR layer = ?2)
         ORDER BY layer ASC, created_at DESC LIMIT 1000",
    )?;
    let rows = stmt.query_map(params![friend_id, layer], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, f64>(4)?,
            row.get::<_, i64>(5)?,
            row.get::<_, String>(6)?,
            row.get::<_, String>(7)?,
        ))
    })?;
    let mut entries = Vec::new();
    for row in rows {
        let (id, layer, content, category, importance, created_at, src_json, meta) = row?;
        let meta_value: serde_json::Value = serde_json::from_str(&meta).unwrap_or_default();
        let title = meta_value
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let superseded =
            meta_value.get("state").and_then(|v| v.as_str()) == Some("superseded");
        let src_ids: Vec<i64> = serde_json::from_str(&src_json).unwrap_or_default();
        let sources = src_ids
            .iter()
            .filter_map(|src_id| raw_by_id.get(src_id).cloned())
            .collect();
        entries.push(MemoryEntryView {
            id,
            layer,
            content,
            category,
            importance,
            created_at,
            src_ids,
            sources,
            title,
            superseded,
        });
    }
    Ok(entries)
}

/// 记忆条目改（任意层 0/1/2 原地更新内容，层/权重/来源不变）。
/// 内容口径与 add_anchor 一致：trim 后 1-2000 字；与同朋友另一条
/// 未删条目内容完全相同则拒绝（引擎按内容去重/同步，重复行会互相吞没）。
/// 条目不存在/已删/不属于该朋友返回 false。直写库后桥层须失效引擎缓存。
pub fn update_memory_entry(
    conn: &Connection,
    friend_id: &str,
    id: &str,
    content: &str,
) -> Result<bool> {
    let content = content.trim();
    if content.is_empty() || content.chars().count() > 2000 {
        return Err(crate::error::EngineError::InvalidInput(
            "记忆内容须为 1-2000 字".into(),
        ));
    }
    let duplicate: Option<String> = conn
        .query_row(
            "SELECT id FROM memories
             WHERE friend_id = ?1 AND id != ?2 AND content = ?3 AND deleted_at IS NULL
             LIMIT 1",
            params![friend_id, id, content],
            |r| r.get(0),
        )
        .optional()?;
    if duplicate.is_some() {
        return Err(crate::error::EngineError::InvalidInput(
            "已有相同内容的记忆".into(),
        ));
    }
    // 1.0.31 B 融入：手动编辑 = 复活——清 meta 的 superseded/title
    // （标题下轮懒生成），否则改完仍不注入、标题还是旧值。
    let meta: Option<String> = conn
        .query_row(
            "SELECT meta FROM memories WHERE id = ?1 AND friend_id = ?2 AND deleted_at IS NULL",
            params![id, friend_id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(meta) = meta else {
        return Ok(false);
    };
    let mut map: serde_json::Map<String, serde_json::Value> =
        serde_json::from_str(&meta).unwrap_or_default();
    map.remove("state");
    map.remove("title");
    let n = conn.execute(
        "UPDATE memories SET content = ?3, updated_at = ?4, meta = ?5
         WHERE id = ?1 AND friend_id = ?2 AND deleted_at IS NULL",
        params![
            id,
            friend_id,
            content,
            now_ms(),
            serde_json::Value::Object(map).to_string()
        ],
    )?;
    Ok(n > 0)
}

/// 记忆条目删（任意层 0/1/2 单条软删；delete_anchor 的全层版）。
/// 直写库后桥层须失效引擎缓存，防缓存会话继续注入/保存复活。
pub fn delete_memory_entry(conn: &Connection, friend_id: &str, id: &str) -> Result<bool> {
    let n = conn.execute(
        "UPDATE memories SET deleted_at = ?3, updated_at = ?3
         WHERE id = ?1 AND friend_id = ?2 AND deleted_at IS NULL",
        params![id, friend_id, now_ms()],
    )?;
    Ok(n > 0)
}

/// 发送管线写入「本轮注入量」（memory.last_inject_tokens.<friend>；
/// 钳制口径 = 三层预算 memory.token_budget + 摘要上限 memory.summary_token_budget，
/// 由引擎裁剪保证不超）。
pub fn record_inject_tokens(conn: &Connection, friend_id: &str, tokens: i64) -> Result<()> {
    crate::db::ops::set_setting(
        conn,
        &format!("memory.last_inject_tokens.{friend_id}"),
        &tokens.clamp(0, inject_tokens_cap(conn)?).to_string(),
        now_ms(),
    )
}

/// 注入记忆开关（per-friend，settings key `memory.inject.<friendId>`，默认开）。
/// 只有显式存 "0"/"false" 才关；未设置/其他值一律开（旧数据无此键行为不变）。
pub fn memory_inject_enabled(conn: &Connection, friend_id: &str) -> Result<bool> {
    let v = crate::db::ops::get_setting(conn, &format!("memory.inject.{friend_id}"))?;
    Ok(!matches!(v.as_deref().map(str::trim), Some("0") | Some("false")))
}

/// 重新生成摘要结果（本地抽取，零 Token）。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RegenerateSummaryResult {
    /// 本次新生成的摘要条数（0 = 无可摘要对话，旧摘要保留不动）
    pub summary_count: usize,
    /// 参与抽取的消息条数
    pub message_count: usize,
}

/// 本地抽取重生成该朋友摘要：取最近 400 条未删消息（user/assistant），
/// 按 50 条一段用引擎 local_summary 抽取，整批替换旧摘要（软删旧行）。
/// 零 Token、不联网；无可抽取内容时不清空旧摘要。
pub fn regenerate_summary(conn: &Connection, friend_id: &str) -> Result<RegenerateSummaryResult> {
    let conversation_id: Option<String> = conn
        .query_row(
            "SELECT id FROM conversations WHERE friend_id = ?1 AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1",
            params![friend_id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(conversation_id) = conversation_id else {
        return Ok(RegenerateSummaryResult::default());
    };
    let mut stmt = conn.prepare(
        "SELECT role, content FROM messages
         WHERE friend_id = ?1 AND deleted_at IS NULL AND role IN ('user','assistant')
           AND (role = 'user' OR status = 'done')
         ORDER BY created_at DESC, rowid DESC LIMIT 400",
    )?;
    let mut rows: Vec<(String, String)> = stmt
        .query_map(params![friend_id], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    rows.reverse();
    // 表情/图片 data URL 不进抽取（base64 整串无语义且污染摘要）。
    let texts: Vec<String> = rows
        .into_iter()
        .map(|(_, c)| crate::engine::chat_engine::sanitize_prompt_text(&c))
        .filter(|c| !c.trim().is_empty() && c.trim() != "[表情/图片]")
        .collect();
    let message_count = texts.len();
    let mut summaries: Vec<String> = Vec::new();
    for chunk in texts.chunks(50) {
        let s = crate::engine::memory::local_summary(chunk);
        if !s.trim().is_empty() {
            summaries.push(s);
        }
    }
    if summaries.is_empty() {
        return Ok(RegenerateSummaryResult { summary_count: 0, message_count });
    }
    let now = now_ms();
    // 整批替换同事务：中途失败旧摘要不丢（旧实现先软删后逐条插，失败即摘要全失）。
    conn.execute("BEGIN IMMEDIATE", [])?;
    let replace = (|| -> Result<()> {
    conn.execute(
        "UPDATE summaries SET deleted_at = ?2, updated_at = ?2
         WHERE friend_id = ?1 AND deleted_at IS NULL",
        params![friend_id, now],
    )?;
    for (i, content) in summaries.iter().enumerate() {
        conn.execute(
            "INSERT INTO summaries (id, friend_id, conversation_id, content, method,
                                    range_start_turn, range_end_turn, token_count,
                                    created_at, updated_at, seq, src_ids, weight,
                                    use_count, layer, last_turn, last_used, importance, state)
             VALUES (?1, ?2, ?3, ?4, 'local', ?5, ?6, NULL, ?7, ?7, ?8, '[]', 1.0,
                     0, 1, 0, ?7, 0.5, 'done')",
            params![
                uuid_v4(),
                friend_id,
                conversation_id,
                content,
                (i * 50) as i64,
                ((i + 1) * 50).min(message_count) as i64,
                now,
                i as i64,
            ],
        )?;
    }
    Ok(())
    })();
    match replace {
        Ok(()) => crate::db::commit_or_rollback(conn)?,
        Err(e) => {
            let _ = conn.execute("ROLLBACK", []);
            return Err(e);
        }
    };
    Ok(RegenerateSummaryResult { summary_count: summaries.len(), message_count })
}

/// 清空记忆结果（各表实际清掉的条数）。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ClearMemoryLayersResult {
    /// 三层条目（memories layer 0/1/2 合计，软删）
    pub memory_count: usize,
    /// 滚动摘要（summaries，软删；不清则清空后仍会注入摘要）
    pub summary_count: usize,
    /// raw 环形缓冲行（memory_raw，物理删）
    pub raw_count: usize,
}

/// 清空该朋友记忆三层 + 摘要 + raw，保留人设（friends 行不动）。
/// 本轮注入量同步归零，避免用量条继续显示旧值。
pub fn clear_memory_layers(conn: &Connection, friend_id: &str) -> Result<ClearMemoryLayersResult> {
    conn.execute("BEGIN IMMEDIATE", [])?;
    let result = clear_memory_layers_inner(conn, friend_id);
    match result {
        Ok(v) => {
            crate::db::commit_or_rollback(conn)?;
            Ok(v)
        }
        Err(e) => {
            let _ = conn.execute("ROLLBACK", []);
            Err(e)
        }
    }
}

fn clear_memory_layers_inner(conn: &Connection, friend_id: &str) -> Result<ClearMemoryLayersResult> {
    let now = now_ms();
    let memory_count = conn.execute(
        "UPDATE memories SET deleted_at = ?2, updated_at = ?2
         WHERE friend_id = ?1 AND deleted_at IS NULL",
        params![friend_id, now],
    )?;
    let summary_count = conn.execute(
        "UPDATE summaries SET deleted_at = ?2, updated_at = ?2
         WHERE friend_id = ?1 AND deleted_at IS NULL",
        params![friend_id, now],
    )?;
    let raw_count = conn.execute(
        "DELETE FROM memory_raw WHERE friend_id = ?1",
        params![friend_id],
    )?;
    record_inject_tokens(conn, friend_id, 0)?;
    Ok(ClearMemoryLayersResult { memory_count, summary_count, raw_count })
}

// ---------------------------------------------------------------------------
// ⑨ 全局搜索补动态；Token 月预算 / 本地占用
// ---------------------------------------------------------------------------

/// 动态内容搜索（补全局搜索覆盖）。
pub fn search_moments(conn: &Connection, query: &str, limit: u32) -> Result<Vec<(String, String, i64)>> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(Vec::new());
    }
    let limit = limit.clamp(1, 50) as i64;
    // LIKE 元字符转义：搜 "%" 旧实现剥成 "%%" 匹配全部动态。
    let escaped = q.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
    let pattern = format!("%{escaped}%");
    let mut stmt = conn.prepare(
        "SELECT id, content, created_at FROM moments
         WHERE deleted_at IS NULL AND content LIKE ?1 ESCAPE char(92)
         ORDER BY created_at DESC LIMIT ?2",
    )?;
    let rows = stmt.query_map(params![pattern, limit], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, i64>(2)?,
        ))
    })?;
    Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TokenBudgetStatus {
    /// 月预算（token.budget.monthly_budget；0 = 未设上限）
    pub monthly_budget: i64,
    /// 本月已消耗（真实 usage）
    pub month_used: i64,
    /// 本月剩余（budget=0 时为 -1 表示不限）
    pub month_remaining: i64,
    /// 是否已达 80% 提醒线（budget=0 时恒 false）
    pub warn_80: bool,
}

pub fn token_budget_status(conn: &Connection, month_start_ms: i64) -> Result<TokenBudgetStatus> {
    let monthly_budget: i64 = crate::db::ops::get_setting(conn, "token.budget.monthly_budget")?
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    // INDEXED BY 0008 ②部分覆盖索引（同 global_stats.total_tokens）：
    // 无统计时规划器误选时间索引逐行回表，月 SUM 百万行实测 1.1s 级。
    let month_used: i64 = conn.query_row(
        "SELECT COALESCE(SUM(total_tokens), 0)
         FROM messages INDEXED BY idx_messages_api_usage_time
         WHERE deleted_at IS NULL AND usage_source = 'api' AND created_at >= ?1",
        params![month_start_ms],
        |r| r.get(0),
    )?;
    let (month_remaining, warn_80) = if monthly_budget > 0 {
        (
            (monthly_budget - month_used).max(0),
            month_used.saturating_mul(10) >= monthly_budget.saturating_mul(8),
        )
    } else {
        (-1, false)
    };
    Ok(TokenBudgetStatus {
        monthly_budget,
        month_used,
        month_remaining,
        warn_80,
    })
}

/// 本地占用（递归目录求和）：数据库文件 + 数据目录全部文件字节。
pub fn local_usage_bytes(data_dir: &std::path::Path, db_path: &std::path::Path) -> (u64, u64) {
    fn dir_size(dir: &std::path::Path, depth: u32) -> u64 {
        if depth == 0 {
            return 0;
        }
        let mut total = 0u64;
        if let Ok(rd) = std::fs::read_dir(dir) {
            for entry in rd.flatten() {
                // 不跟随符号链接（防链接环递归爆栈/把外部目录算进占用）。
                let Ok(ft) = entry.file_type() else { continue };
                if ft.is_symlink() {
                    continue;
                }
                if ft.is_dir() {
                    total += dir_size(&entry.path(), depth - 1);
                } else if let Ok(meta) = entry.metadata() {
                    total += meta.len();
                }
            }
        }
        total
    }
    let db_bytes = std::fs::metadata(db_path).map(|m| m.len()).unwrap_or(0);
    let total = dir_size(data_dir, 8);
    (db_bytes, total)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::migrate::migrate_with;
    use std::path::Path;

    fn test_db() -> (tempfile::TempDir, rusqlite::Connection) {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = rusqlite::Connection::open(dir.path().join("t.db")).unwrap();
        migrate_with(&mut conn, None, Path::new(&dir.path().join("snap")), crate::db::migrate::MIGRATIONS).unwrap();
        (dir, conn)
    }

    fn seed_friend(conn: &rusqlite::Connection, id: &str, name: &str, group: Option<&str>) {
        let now = now_ms();
        conn.execute(
            "INSERT INTO friends (id, name, group_name, persona, schedule, tags, created_at, updated_at)
             VALUES (?1, ?2, ?3, '{}', '{}', '[]', ?4, ?4)",
            params![id, name, group, now],
        )
        .unwrap();
    }

    #[test]
    fn prompt_pack_crud_order_and_scope_injection() {
        let (_d, conn) = test_db();
        seed_friend(&conn, "f1", "朋友一", None);
        seed_friend(&conn, "f2", "朋友二", None);
        let a = save_prompt_pack(&conn, None, "包A", "内容A", "global", None, true).unwrap();
        let b = save_prompt_pack(&conn, None, "包B", "内容B", "friend", Some("f1"), true).unwrap();
        // friend scope 必须带 friend
        assert!(save_prompt_pack(&conn, None, "坏包", "x", "friend", None, true).is_err());
        let block = prompt_pack_block_for(&conn, "f1", &[]).expect("应有注入");
        assert!(block.0.contains("包A") && block.0.contains("包B"), "{}", block.0);
        // 其他朋友只见 global 包
        let block2 = prompt_pack_block_for(&conn, "f2", &[]).expect("应有注入");
        assert!(block2.0.contains("包A") && !block2.0.contains("包B"));
        // 排序生效：把 B 排前
        reorder_prompt_packs(&conn, &[b.clone(), a.clone()]).unwrap();
        let packs = list_prompt_packs(&conn).unwrap();
        assert_eq!(packs[0].id, b, "排序后 B 在前");
        // 停用后不注入
        set_prompt_pack_enabled(&conn, &a, false).unwrap();
        assert!(prompt_pack_block_for(&conn, "f2", &[]).is_none(), "停用后不再自动注入");
        // 删除
        assert!(delete_prompt_pack(&conn, &b).unwrap());
        assert_eq!(list_prompt_packs(&conn).unwrap().len(), 1);
    }

    #[test]
    fn group_entity_persists_empty_and_rename_delete_cascades() {
        let (_d, conn) = test_db();
        let g = ensure_group(&conn, "家人").unwrap();
        // 空组持久化：列表可见
        assert_eq!(list_groups(&conn).unwrap().len(), 1);
        seed_friend(&conn, "f1", "小明", Some("家人"));
        rename_group(&conn, &g.id, "亲友").unwrap();
        let f: String = conn
            .query_row("SELECT group_name FROM friends WHERE id='f1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(f, "亲友", "改名应迁移朋友引用");
        // 重名拒绝
        ensure_group(&conn, "工作").unwrap();
        assert!(rename_group(&conn, &g.id, "工作").is_err());
        assert!(delete_group(&conn, &g.id).unwrap());
        let f: Option<String> = conn
            .query_row("SELECT group_name FROM friends WHERE id='f1'", [], |r| r.get(0))
            .unwrap();
        assert!(f.is_none(), "删组应清空朋友分组引用");
        let remaining = list_groups(&conn).unwrap();
        assert_eq!(remaining.len(), 1, "仅剩未删的「工作」组");
        assert_eq!(remaining[0].name, "工作");
    }

    #[test]
    fn moment_visibility_comments_likes_limits() {
        let (_d, conn) = test_db();
        let now = now_ms();
        conn.execute(
            "INSERT INTO moments (id, author_type, content, images, created_at, updated_at) VALUES ('m1','me','你好世界','[]',?1,?1)",
            params![now],
        )
        .unwrap();
        assert!(set_moment_visibility(&conn, "m1", "private").unwrap());
        assert!(set_moment_visibility(&conn, "m1", "secret").is_err());
        let social = moment_social(&conn, "m1").unwrap();
        assert_eq!(social.visibility, "private");
        // 评论：200 字上限
        let c = add_comment(&conn, "m1", "好看", None).unwrap();
        assert_eq!(c.author_name, "我");
        assert!(add_comment(&conn, "m1", &"字".repeat(201), None).is_err(), "超 200 字必须拒绝");
        assert_eq!(list_comments(&conn, "m1").unwrap().len(), 1);
        assert!(delete_comment(&conn, &c.id).unwrap());
        // 1.0.14 回复对象落库+读回（reply_to 三列）
        let reply = CommentReplyTo { kind: "me".into(), friend_id: None, name: "我".into() };
        let rc = add_comment(&conn, "m1", "同感", Some(&reply)).unwrap();
        assert_eq!(rc.reply_to_kind.as_deref(), Some("me"));
        let listed = list_comments(&conn, "m1").unwrap();
        assert_eq!(listed[0].reply_to_name.as_deref(), Some("我"));
        let bad = CommentReplyTo { kind: "friend".into(), friend_id: None, name: "x".into() };
        assert!(add_comment(&conn, "m1", "x", Some(&bad)).is_err(), "回复朋友缺 id 必须拒绝");
        // 点赞切换 + 1.0.14 likers 名单
        assert!(toggle_like(&conn, "m1").unwrap());
        let liked = moment_social(&conn, "m1").unwrap();
        assert!(liked.liked_by_me);
        assert_eq!(liked.like_count, 1);
        assert_eq!(liked.likers.len(), 1);
        assert_eq!(liked.likers[0].kind, "me");
        assert_eq!(liked.likers[0].name, "我");
        assert!(!toggle_like(&conn, "m1").unwrap());
        assert!(!moment_social(&conn, "m1").unwrap().liked_by_me);
    }

    #[test]
    fn memory_three_layers_and_anchor_ops() {
        let (_d, conn) = test_db();
        seed_friend(&conn, "f1", "小明", None);
        add_anchor(&conn, "f1", "生日是 3 月 5 日").unwrap();
        let now = now_ms();
        conn.execute(
            "INSERT INTO memories (id, friend_id, layer, content, importance, created_at, updated_at) VALUES ('m1','f1',1,'活跃记忆',0.5,?1,?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO memories (id, friend_id, layer, content, importance, created_at, updated_at) VALUES ('m2','f1',2,'临时状态',0.5,?1,?1)",
            params![now],
        )
        .unwrap();
        let stats = memory_stats(&conn, "f1").unwrap();
        assert_eq!((stats.anchor_count, stats.active_count, stats.ephemeral_count), (1, 1, 1));
        record_inject_tokens(&conn, "f1", 420).unwrap();
        assert_eq!(memory_stats(&conn, "f1").unwrap().last_inject_tokens, 420);
        let entries = list_memory_entries(&conn, "f1", Some(0)).unwrap();
        assert_eq!(entries.len(), 1);
        assert!(entries[0].category == "anchor");
        let id = entries[0].id.clone();
        assert!(delete_anchor(&conn, "f1", &id).unwrap());
        assert_eq!(clear_anchors(&conn, "f1").unwrap(), 0);
        assert_eq!(memory_stats(&conn, "f1").unwrap().anchor_count, 0);
        // layer1/2 不受锚点清空影响
        assert_eq!(memory_stats(&conn, "f1").unwrap().active_count, 1);
    }

    #[test]
    fn memory_entry_update_delete_any_layer_and_sources() {
        let (_d, conn) = test_db();
        seed_friend(&conn, "f1", "小明", None);
        seed_friend(&conn, "f2", "小红", None);
        let now = now_ms();
        // raw 缓冲：src 7 可解析、src 99 已滚出缓冲
        conn.execute(
            "INSERT INTO memory_raw (friend_id, raw_json, updated_at) VALUES ('f1', ?1, ?2)",
            params![
                serde_json::json!([
                    {"id": 7, "r": "user", "c": "周末去旧书店拿那本绝版书", "ts": now},
                    {"id": 8, "r": "assistant", "c": "好，我陪你去", "ts": now + 1},
                ])
                .to_string(),
                now
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO memories (id, friend_id, layer, content, category, importance, source_message_ids, created_at, updated_at)
             VALUES ('m1','f1',1,'周末去拿书','fact',0.5,'[7,99]',?1,?1),
                    ('m2','f1',2,'有点困','state',0.5,'[8]',?1,?1)",
            params![now],
        )
        .unwrap();
        add_anchor(&conn, "f1", "喜欢旧书店").unwrap();

        // entries 带 srcIds + 来源摘要；滚出缓冲的 99 只留编号；手动锚点无来源
        let entries = list_memory_entries(&conn, "f1", None).unwrap();
        let m1 = entries.iter().find(|e| e.id == "m1").unwrap();
        assert_eq!(m1.src_ids, vec![7, 99]);
        assert_eq!(m1.sources.len(), 1, "只有仍在 raw 缓冲的来源可解析");
        assert_eq!(m1.sources[0].role, "user");
        assert!(m1.sources[0].snippet.contains("旧书店"));
        let anchor = entries.iter().find(|e| e.layer == 0).unwrap();
        assert!(anchor.src_ids.is_empty() && anchor.sources.is_empty());

        // 任意层改：layer1/layer2/锚点都可改，层与来源保留
        assert!(update_memory_entry(&conn, "f1", "m1", "  周六去拿书  ").unwrap());
        assert!(update_memory_entry(&conn, "f1", "m2", "已经睡醒了").unwrap());
        assert!(update_memory_entry(&conn, "f1", &anchor.id, "喜欢旧书店和唱片店").unwrap());
        let entries = list_memory_entries(&conn, "f1", None).unwrap();
        let m1 = entries.iter().find(|e| e.id == "m1").unwrap();
        assert_eq!(m1.content, "周六去拿书", "trim 后落库");
        assert_eq!(m1.layer, 1);
        assert_eq!(m1.src_ids, vec![7, 99], "改内容不丢来源");
        // 空/超长/重复内容拒绝；错朋友/不存在返回 false
        assert!(update_memory_entry(&conn, "f1", "m1", "   ").is_err());
        assert!(update_memory_entry(&conn, "f1", "m1", &"字".repeat(2001)).is_err());
        assert!(update_memory_entry(&conn, "f1", "m1", "已经睡醒了").is_err(), "与另一条重名拒绝");
        assert!(!update_memory_entry(&conn, "f2", "m1", "串话").unwrap());
        assert!(!update_memory_entry(&conn, "f1", "nope", "x").unwrap());

        // 任意层删：layer1/layer2 软删后列表/统计同步减少；重复删 false
        assert!(delete_memory_entry(&conn, "f1", "m1").unwrap());
        assert!(delete_memory_entry(&conn, "f1", "m2").unwrap());
        assert!(!delete_memory_entry(&conn, "f1", "m1").unwrap());
        assert!(!delete_memory_entry(&conn, "f2", &anchor.id).unwrap(), "错朋友不得删");
        let stats = memory_stats(&conn, "f1").unwrap();
        assert_eq!((stats.anchor_count, stats.active_count, stats.ephemeral_count), (1, 0, 0));
    }

    #[test]
    fn token_budget_warns_at_80_percent() {
        let (_d, conn) = test_db();
        seed_friend(&conn, "f1", "小明", None);
        conn.execute(
            "INSERT INTO conversations (id, friend_id, created_at, updated_at) VALUES ('c1','f1',?1,?1)",
            params![now_ms()],
        )
        .unwrap();
        // 本月 1000 token 消耗
        conn.execute(
            "INSERT INTO messages (id, friend_id, conversation_id, role, content, total_tokens, usage_source, created_at, updated_at)
             VALUES ('m1','f1','c1','assistant','x',1000,'api',?1,?1)",
            params![now_ms()],
        )
        .unwrap();
        let status = token_budget_status(&conn, 0).unwrap();
        assert_eq!(status.month_used, 1000);
        assert_eq!(status.monthly_budget, 0);
        assert!(!status.warn_80);
        // 设 1200 预算 → 1000/1200 ≥ 80%
        crate::db::ops::set_setting(&conn, "token.budget.monthly_budget", "1200", now_ms()).unwrap();
        let status = token_budget_status(&conn, 0).unwrap();
        assert!(status.warn_80, "1000/1200 应触发 80% 提醒");
        assert_eq!(status.month_remaining, 200);
        // 1500 预算 → 未到 80%
        crate::db::ops::set_setting(&conn, "token.budget.monthly_budget", "1500", now_ms()).unwrap();
        assert!(!token_budget_status(&conn, 0).unwrap().warn_80);
    }

    #[test]
    fn memory_inject_switch_defaults_on_and_regen_clear_layers() {
        let (_d, conn) = test_db();
        seed_friend(&conn, "f1", "小雨", None);
        let now = now_ms();
        conn.execute(
            "INSERT INTO conversations (id, friend_id, created_at, updated_at) VALUES ('c1','f1',?1,?1)",
            params![now],
        ).unwrap();
        // 默认开；显式 0 关；1 再开
        assert!(memory_inject_enabled(&conn, "f1").unwrap());
        crate::db::ops::set_setting(&conn, "memory.inject.f1", "0", now).unwrap();
        assert!(!memory_inject_enabled(&conn, "f1").unwrap());
        record_inject_tokens(&conn, "f1", 420).unwrap();
        crate::db::ops::set_setting(&conn, "memory.inject.f1", "0", now).unwrap();
        assert_eq!(memory_stats(&conn, "f1").unwrap().last_inject_tokens, 0, "关注入统计归零");
        crate::db::ops::set_setting(&conn, "memory.inject.f1", "1", now).unwrap();
        assert!(memory_inject_enabled(&conn, "f1").unwrap());
        assert_eq!(memory_stats(&conn, "f1").unwrap().last_inject_tokens, 420);

        for (i, (role, text)) in [
            ("user", "我们约定周末去海边看日出，还要带上相机。"),
            ("assistant", "好呀，海边日出之后我们去吃海鲜面。"),
            ("user", "我最近在学游泳，下周想去游泳馆练习。"),
        ].iter().enumerate() {
            conn.execute(
                "INSERT INTO messages (id, friend_id, conversation_id, role, content, status, created_at, updated_at)
                 VALUES (?1,'f1','c1',?2,?3,'done',?4,?4)",
                params![format!("m{i}"), role, text, now + i as i64],
            ).unwrap();
        }
        // 旧摘要应被整批替换
        conn.execute(
            "INSERT INTO summaries (id, friend_id, conversation_id, content, created_at, updated_at)
             VALUES ('s-old','f1','c1','旧摘要',?1,?1)", params![now],
        ).unwrap();
        let r = regenerate_summary(&conn, "f1").unwrap();
        assert_eq!(r.message_count, 3);
        assert_eq!(r.summary_count, 1);
        let stats = memory_stats(&conn, "f1").unwrap();
        assert_eq!(stats.summary_count, 1, "旧摘要软删后只剩新摘要");
        let content: String = conn.query_row(
            "SELECT content FROM summaries WHERE friend_id='f1' AND deleted_at IS NULL",
            [], |row| row.get(0)).unwrap();
        assert!(content.contains("海边") || content.contains("游泳"), "本地抽取应含对话主题: {content}");

        // 三层 + raw + 摘要全清，人设（friends 行）保留，注入量归零
        add_anchor(&conn, "f1", "喜欢海边").unwrap();
        conn.execute(
            "INSERT INTO memories (id, friend_id, layer, content, created_at, updated_at)
             VALUES ('mem1','f1',1,'活跃条目',?1,?1), ('mem2','f1',2,'临时条目',?1,?1)",
            params![now],
        ).unwrap();
        conn.execute(
            "INSERT INTO memory_raw (friend_id, raw_json, updated_at) VALUES ('f1','[]',?1)",
            params![now],
        ).unwrap();
        record_inject_tokens(&conn, "f1", 420).unwrap();
        let cleared = clear_memory_layers(&conn, "f1").unwrap();
        assert_eq!(cleared.memory_count, 3);
        assert_eq!(cleared.summary_count, 1);
        assert_eq!(cleared.raw_count, 1);
        let stats = memory_stats(&conn, "f1").unwrap();
        assert_eq!((stats.anchor_count, stats.active_count, stats.ephemeral_count, stats.summary_count), (0, 0, 0, 0));
        assert_eq!(stats.last_inject_tokens, 0);
        let friend_left: i64 = conn.query_row(
            "SELECT COUNT(*) FROM friends WHERE id='f1' AND deleted_at IS NULL", [], |row| row.get(0)).unwrap();
        assert_eq!(friend_left, 1, "人设/朋友行不得被清");
    }
}
