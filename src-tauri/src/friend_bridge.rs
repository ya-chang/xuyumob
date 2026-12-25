//! P07/P08 朋友资料桥：新建/编辑/删除（人设/记忆/记录全删）、重名检查、
//! 角色卡 V2（JSON/PNG）导入解析。前端只传结构化字段，JSON 由 Rust 组装落库。

use serde::{Deserialize, Serialize};
use tauri::State;
use xuyu_engine::chara::{parse_chara_bytes, CharaCard};
use xuyu_engine::db::ops::{
    find_friend_by_name, get_friend_full, insert_friend_full, list_friends_brief, list_lorebook,
    purge_friend, replace_lorebook, update_friend_full, FriendFull, LorebookEntry, ModelBinding,
    parse_model_binding,
};
use xuyu_engine::time::{new_id, now_ms};

use crate::state::AppState;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PersonaFields {
    pub personality: String,
    pub background: String,
    pub speaking: String,
    pub relation: String,
    pub bottom_line: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SamplingInput {
    pub temperature: Option<f64>,
    pub top_p: Option<f64>,
    pub presence_penalty: Option<f64>,
    pub frequency_penalty: Option<f64>,
    pub max_reply_tokens: Option<i64>,
    /// M9⑪：携带对话轮数（一问一答=1 轮）；None=默认 15 条消息窗口。
    #[serde(default)]
    pub carry_turns: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PersonaInput {
    /// "structured" | "text"
    pub mode: String,
    #[serde(default)]
    pub fields: PersonaFields,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub greeting: String,
    #[serde(default)]
    pub examples: String,
    #[serde(default)]
    pub system_prompt_override: String,
    pub sampling: Option<SamplingInput>,
    /// M5 修复轮 P1-16：单朋友提示词包生效顺序（persona.promptPacks，可改可排序）。
    #[serde(default)]
    pub prompt_packs: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleInput {
    pub start: String,
    pub end: String,
    /// M9②：作息总开关（默认开）。关 = 无作息恒在线，休息拦截与困倦注入随之失效。
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// M9②：休息时回复："normal"（正常回）| "sleepy"（困倦简短）| "offline"（不回，后端拦截）。
    #[serde(default)]
    pub rest_reply: String,
    /// M9②：拍一拍后缀（空 = 只显示名字）。
    #[serde(default)]
    pub pat_suffix: String,
}

impl Default for ScheduleInput {
    fn default() -> Self {
        Self {
            start: "08:00".to_string(),
            end: "22:00".to_string(),
            enabled: true,
            rest_reply: "normal".to_string(),
            pat_suffix: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LorebookInput {
    pub id: Option<String>,
    pub title: String,
    pub keywords: Vec<String>,
    pub content: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub constant: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendInput {
    pub id: Option<String>,
    pub name: String,
    pub remark: Option<String>,
    /// 头像/封面为小图 data URL（本地库内文本，不含任何密钥；M4 备份按文本处理）。
    pub avatar: Option<String>,
    pub cover: Option<String>,
    pub signature: Option<String>,
    pub gender: Option<String>,
    pub age: Option<i64>,
    pub birthday: Option<String>,
    pub region: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    pub group_name: Option<String>,
    #[serde(default)]
    pub persona: PersonaInput,
    pub schedule: Option<ScheduleInput>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendView {
    pub full: FriendFull,
    pub lorebook: Vec<LorebookEntry>,
    pub model_binding: Option<ModelBinding>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendBrief {
    pub id: String,
    pub name: String,
    pub avatar: Option<String>,
    pub remark: Option<String>,
    pub signature: Option<String>,
    pub tags: Option<String>,
    pub wake_start: String,
    pub wake_end: String,
    pub model_bound: bool,
    /// M5 修复轮 P1-32：分组名随简表返回（旧缺失→通讯录分组失效）。
    pub group_name: Option<String>,
}

fn view_of(full: FriendFull, lorebook: Vec<LorebookEntry>) -> FriendView {
    let binding = parse_model_binding(full.model_binding.as_deref());
    FriendView {
        full,
        lorebook,
        model_binding: binding,
    }
}

fn validate_friend_input(input: &FriendInput) -> Result<(), String> {
    let cap = |v: &Option<String>, max: usize, label: &str| -> Result<(), String> {
        if v.as_deref().map(|x| x.len()).unwrap_or(0) > max {
            return Err(format!("{label}过大"));
        }
        Ok(())
    };
    cap(&input.avatar, 4 * 1024 * 1024, "头像")?;
    cap(&input.cover, 8 * 1024 * 1024, "封面")?;
    cap(&input.remark, 200, "备注")?;
    cap(&input.signature, 500, "签名")?;
    cap(&input.region, 200, "地区")?;
    cap(&input.birthday, 40, "生日")?;
    cap(&input.gender, 40, "性别")?;
    cap(&input.group_name, 120, "分组名")?;
    if input.tags.len() > 50 || input.tags.iter().any(|t| t.chars().count() > 40) {
        return Err("标签过多或过长".to_string());
    }
    let p = &input.persona;
    let persona_len = p.text.len()
        + p.greeting.len()
        + p.examples.len()
        + p.system_prompt_override.len()
        + p.fields.personality.len()
        + p.fields.background.len()
        + p.fields.speaking.len()
        + p.fields.relation.len()
        + p.fields.bottom_line.len();
    if persona_len > 500_000 {
        return Err("人设内容过长".to_string());
    }
    if p.prompt_packs.len() > 200 {
        return Err("提示词包顺序条目过多".to_string());
    }
    if let Some(sched) = &input.schedule {
        if sched.pat_suffix.chars().count() > 40 {
            return Err("拍一拍后缀过长".to_string());
        }
    }
    Ok(())
}

fn to_full(input: &FriendInput, id: String, now: i64) -> FriendFull {
    let schedule = input.schedule.clone().unwrap_or_default();
    FriendFull {
        id,
        name: input.name.trim().to_string(),
        remark: input.remark.clone(),
        avatar_path: input.avatar.clone(),
        cover_path: input.cover.clone(),
        signature: input.signature.clone(),
        gender: input.gender.clone(),
        age: input.age,
        birthday: input.birthday.clone(),
        region: input.region.clone(),
        tags: serde_json::to_string(&input.tags).unwrap_or_else(|_| "[]".into()),
        group_name: input.group_name.clone(),
        persona: serde_json::to_string(&input.persona).unwrap_or_else(|_| "{}".into()),
        schedule: serde_json::to_string(&schedule).unwrap_or_else(|_| "{}".into()),
        model_binding: None,
        is_pinned: false,
        is_muted: false,
        sort_order: 0,
        created_at: now,
        updated_at: now,
    }
}

/// 朋友列表（通讯录最小组：头像/名字/作息/是否绑定模型）。
#[tauri::command]
pub fn friend_list(state: State<'_, AppState>) -> Result<Vec<FriendBrief>, String> {
    let db = crate::state::lock_recover(&state.db);
    let rows = list_friends_brief(db.conn()).map_err(|e| e.to_string())?;
    Ok(rows
        .into_iter()
        .map(|f| {
            let sched: serde_json::Value = serde_json::from_str(&f.schedule).unwrap_or_default();
            let wake = |k: &str| {
                sched
                    .get(k)
                    .and_then(|v| v.as_str())
                    .unwrap_or(if k == "start" { "08:00" } else { "22:00" })
                    .to_string()
            };
            let model_bound = parse_model_binding(f.model_binding.as_deref()).is_some();
            FriendBrief {
                id: f.id,
                name: f.name,
                avatar: f.avatar_path,
                remark: f.remark,
                signature: f.signature,
                tags: if f.tags.is_empty() { None } else { Some(f.tags) },
                wake_start: wake("start"),
                wake_end: wake("end"),
                model_bound,
                group_name: f.group_name,
            }
        })
        .collect())
}

/// 朋友完整资料（含世界书与解析后的模型绑定）。
#[tauri::command]
pub fn friend_get(state: State<'_, AppState>, id: String) -> Result<Option<FriendView>, String> {
    let db = crate::state::lock_recover(&state.db);
    let Some(full) = get_friend_full(db.conn(), &id).map_err(|e| e.to_string())? else {
        return Ok(None);
    };
    let lorebook = list_lorebook(db.conn(), &id).map_err(|e| e.to_string())?;
    Ok(Some(view_of(full, lorebook)))
}

/// 新建 / 更新朋友 + 世界书全量替换。名字必填；重名由前端先走覆盖/副本/取消弹窗。
#[tauri::command]
pub fn friend_save(
    state: State<'_, AppState>,
    input: FriendInput,
) -> Result<FriendView, String> {
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("名字不能为空".to_string());
    }
    if name.chars().count() > 40 {
        return Err("名字最多 40 字".to_string());
    }
    validate_friend_input(&input)?;
    let db = crate::state::lock_recover(&state.db);
    let conn = db.conn();
    let now = now_ms();
    let id = match input.id.as_deref().filter(|s| !s.is_empty()) {
        Some(existing) => {
            let mut full = to_full(&input, existing.to_string(), now);
            let old = get_friend_full(conn, existing)
                .map_err(|e| e.to_string())?
                .ok_or_else(|| "朋友不存在或已删除，保存未生效".to_string())?;
            full.created_at = old.created_at;
            full.model_binding = old.model_binding;
            full.is_pinned = old.is_pinned;
            full.is_muted = old.is_muted;
            full.sort_order = old.sort_order;
            let n = update_friend_full(conn, &full).map_err(|e| e.to_string())?;
            if n == 0 {
                return Err("朋友不存在或已删除，保存未生效".to_string());
            }
            existing.to_string()
        }
        None => {
            let id = new_id();
            let full = to_full(&input, id.clone(), now);
            insert_friend_full(conn, &full).map_err(|e| e.to_string())?;
            id
        }
    };
    let lorebook = list_lorebook(conn, &id).map_err(|e| e.to_string())?;
    let full = get_friend_full(conn, &id)
        .map_err(|e| e.to_string())?
        .ok_or("朋友保存后读取失败")?;
    Ok(view_of(full, lorebook))
}

fn lorebook_rows(friend_id: &str, entries: &[LorebookInput], now: i64) -> Vec<LorebookEntry> {
    entries
        .iter()
        .enumerate()
        .map(|(i, e)| LorebookEntry {
            id: e
                .id
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(new_id),
            friend_id: friend_id.to_string(),
            title: e.title.clone(),
            keywords: e.keywords.clone(),
            content: e.content.clone(),
            is_constant: e.constant,
            priority: 100,
            order_index: i as i64,
            enabled: e.enabled,
            created_at: now,
            updated_at: now,
        })
        .collect()
}

/// 保存世界书（与 friend_save 分开调用，避免大 JSON 反复传；创建后/保存时调用一次）。
#[tauri::command]
pub fn friend_save_lorebook(
    state: State<'_, AppState>,
    friend_id: String,
    entries: Vec<LorebookInput>,
) -> Result<Vec<LorebookEntry>, String> {
    if entries.len() > 200 {
        return Err("世界书最多 200 条".to_string());
    }
    let db = crate::state::lock_recover(&state.db);
    let conn = db.conn();
    if get_friend_full(conn, &friend_id)
        .map_err(|e| e.to_string())?
        .is_none()
    {
        return Err("朋友不存在".to_string());
    }
    let now = now_ms();
    let rows = lorebook_rows(&friend_id, &entries, now);
    replace_lorebook(conn, &friend_id, &rows, now).map_err(|e| e.to_string())?;
    Ok(list_lorebook(conn, &friend_id).map_err(|e| e.to_string())?)
}

/// 世界书全量替换（不开事务版）：与 ops::replace_lorebook 同语义（旧条目软删、
/// 触发索引同步重建），但复用调用方的外层事务。
/// 真机 bug 根因：ops::replace_lorebook 自带 `BEGIN IMMEDIATE`，在 friend_save_full
/// 的 with_transaction 内调用即嵌套事务，SQLite 报
/// "cannot start a transaction within a transaction"，新建/编辑朋友保存必失败。
/// 独立调用（friend_save_lorebook）仍走 ops 版自带事务；改世界书落库语义时两处同步。
fn replace_lorebook_in_tx(
    conn: &rusqlite::Connection,
    friend_id: &str,
    entries: &[LorebookEntry],
    now: i64,
) -> xuyu_engine::error::Result<()> {
    conn.execute(
        "UPDATE lorebook_entries SET deleted_at = ?1, updated_at = ?1
         WHERE friend_id = ?2 AND deleted_at IS NULL",
        rusqlite::params![now, friend_id],
    )?;
    conn.execute(
        "DELETE FROM lorebook_triggers WHERE friend_id = ?1",
        rusqlite::params![friend_id],
    )?;
    for e in entries {
        conn.execute(
            "INSERT INTO lorebook_entries
               (id, friend_id, title, keywords, content, is_constant, priority, order_index,
                enabled, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            rusqlite::params![
                e.id,
                e.friend_id,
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
                rusqlite::params![kw, e.id, friend_id],
            )?;
        }
    }
    Ok(())
}

/// 原子保存核心：朋友（作息/分组随行）+ 世界书同一事务，任一步失败整体回滚。
/// 从命令中抽出以便单测直达保存链路（State 包装不可构造）。
fn save_friend_full(
    db: &mut xuyu_engine::db::Database,
    input: &FriendInput,
    entries: &[LorebookInput],
    now: i64,
) -> Result<String, String> {
    db.with_transaction(|tx| {
        let id = match input.id.as_deref().filter(|s| !s.is_empty()) {
            Some(existing) => {
                let mut full = to_full(input, existing.to_string(), now);
                let old = get_friend_full(tx, existing)?.ok_or_else(|| {
                    xuyu_engine::error::EngineError::InvalidInput(
                        "朋友不存在或已删除，保存未生效".into(),
                    )
                })?;
                full.created_at = old.created_at;
                full.model_binding = old.model_binding;
                full.is_pinned = old.is_pinned;
                full.is_muted = old.is_muted;
                full.sort_order = old.sort_order;
                update_friend_full(tx, &full)?;
                existing.to_string()
            }
            None => {
                let id = new_id();
                insert_friend_full(tx, &to_full(input, id.clone(), now))?;
                id
            }
        };
        let rows = lorebook_rows(&id, entries, now);
        replace_lorebook_in_tx(tx, &id, &rows, now)?;
        Ok(id)
    })
    .map_err(|e| e.to_string())
}

/// 原子保存：朋友 + 世界书在同一事务里落库，任一步失败整体回滚（审计⑪：不留半成品）。
#[tauri::command]
pub fn friend_save_full(
    state: State<'_, AppState>,
    input: FriendInput,
    entries: Vec<LorebookInput>,
) -> Result<FriendView, String> {
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("名字不能为空".to_string());
    }
    if name.chars().count() > 40 {
        return Err("名字最多 40 字".to_string());
    }
    if entries.len() > 200 {
        return Err("世界书最多 200 条".to_string());
    }
    validate_friend_input(&input)?;
    let mut db = crate::state::lock_recover(&state.db);
    let now = now_ms();
    let id = save_friend_full(&mut db, &input, &entries, now)?;
    let full = get_friend_full(db.conn(), &id)
        .map_err(|e| e.to_string())?
        .ok_or("朋友保存后读取失败")?;
    let lorebook = list_lorebook(db.conn(), &id).map_err(|e| e.to_string())?;
    Ok(view_of(full, lorebook))
}

/// 重名检查：返回已存在的同名朋友 id（exclude_id 编辑时排除自己）。
#[tauri::command]
pub fn friend_name_exists(
    state: State<'_, AppState>,
    name: String,
    exclude_id: Option<String>,
) -> Result<Option<String>, String> {
    let db = crate::state::lock_recover(&state.db);
    let hit = find_friend_by_name(db.conn(), name.trim(), exclude_id.as_deref())
        .map_err(|e| e.to_string())?;
    Ok(hit.map(|f| f.id))
}

/// 删朋友 = 人设/记忆/摘要/世界书/记录全删（软删除）。与「删会话」不同。
#[tauri::command]
pub fn friend_delete(state: State<'_, AppState>, id: String) -> Result<u32, String> {
    crate::chat_bridge::cancel_job(&state, &id);
    let db = crate::state::lock_recover(&state.db);
    let exists: i64 = db
        .conn()
        .query_row(
            "SELECT count(*) FROM friends WHERE id = ?1 AND deleted_at IS NULL",
            [&id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if exists == 0 {
        return Err("朋友不存在".to_string());
    }
    let n = purge_friend(db.conn(), &id, now_ms()).map_err(|e| e.to_string())?;
    drop(db);
    // 情绪文件同步删（safe_id 映射与引擎一致）。
    let _ = std::fs::remove_file(
        state
            .data_dir
            .join("emotions")
            .join(format!("{}.json", xuyu_engine::engine::emotion::safe_id(&id))),
    );
    // 该朋友专属聊天背景文件同步删（id 白名单字符才拼路径）。
    if !id.is_empty()
        && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        let _ = std::fs::remove_file(
            state.data_dir.join("chat-bg").join(format!("{id}.img")),
        );
    }
    state.engine.invalidate_session(&id);
    Ok(n as u32)
}

/// 移动分组（M3 审计⑩ P02）：只改分组字段，不动人设。
#[tauri::command]
pub fn friend_set_group(state: State<'_, AppState>, friend_id: String, group_name: Option<String>) -> Result<u32, String> {
    let db = crate::state::lock_recover(&state.db);
    let n = xuyu_engine::db::ops::set_friend_group(db.conn(), &friend_id, group_name.as_deref())
        .map_err(|e| e.to_string())?;
    Ok(n as u32)
}

/// 角色卡 V2 解析（JSON / PNG，字节走 base64）。只解析不落库；
/// 白名单字段，绝不携带 API Key / 模型服务信息。解析失败给明确原因。
#[tauri::command]
pub fn chara_parse(file_base64: String) -> Result<CharaCard, String> {
    use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
    if file_base64.len() > 30 * 1024 * 1024 {
        return Err("角色卡文件过大".to_string());
    }
    let bytes = B64
        .decode(file_base64.trim())
        .map_err(|e| format!("文件读取失败：{e}"))?;
    parse_chara_bytes(&bytes).map_err(|e| e.message())
}

/// 组装角色卡（导出与导出前扫描共用同一份将要写出的内容）。
fn build_chara_card(
    conn: &rusqlite::Connection,
    data_dir: &std::path::Path,
    friend_id: &str,
) -> Result<CharaCard, String> {
    let (name, remark, tags_json, persona_json, avatar_path): (String, String, String, String, String) = conn
        .query_row(
            "SELECT name, remark, tags, persona, avatar_path FROM friends WHERE id = ?1 AND deleted_at IS NULL",
            [friend_id],
            |r| {
                Ok((
                    r.get(0)?,
                    // M5 修复轮 P1-32：remark 可为 NULL——旧 get(1)? 直接让整个导出失败。
                    r.get::<_, String>(1).unwrap_or_default(),
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4).unwrap_or_default(),
                ))
            },
        )
        .map_err(|e| format!("朋友不存在：{e}"))?;
    let persona: serde_json::Value = serde_json::from_str(&persona_json).unwrap_or_default();
    let tags: Vec<String> = serde_json::from_str(&tags_json).unwrap_or_default();
    let get = |keys: &[&str]| -> String {
        for key in keys {
            if let Some(v) = persona.get(*key).and_then(|v| v.as_str()) {
                if !v.is_empty() {
                    return v.to_string();
                }
            }
        }
        String::new()
    };

    // 世界书：friends 的 lorebook_entries 全量（title/keywords/content/constant/priority/enabled）
    let mut worldbook = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT title, keywords, content, is_constant, priority, enabled FROM lorebook_entries
         WHERE friend_id = ?1 AND deleted_at IS NULL ORDER BY order_index, priority",
    ) {
        if let Ok(rows) = stmt.query_map([friend_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, i64>(5)?,
            ))
        }) {
            for row in rows.flatten() {
                worldbook.push(xuyu_engine::chara::WorldbookEntry {
                    title: row.0,
                    keywords: serde_json::from_str(&row.1).unwrap_or_default(),
                    content: row.2,
                    enabled: row.5 != 0,
                    constant: row.3 != 0,
                    priority: row.4,
                });
            }
        }
    }

    // 头像：data URL 直接带出；文件引用读字节转 data URL（≤3MB 防卡死）
    // M5 修复轮 P1-22：文件名防路径穿越（DB/导入数据可含 ../），非法名不读。
    let avatar = if avatar_path.starts_with("data:image/") {
        Some(avatar_path)
    } else if !avatar_path.is_empty() {
        xuyu_engine::paths::safe_join_rel(data_dir, &avatar_path)
            .and_then(|p| std::fs::read(p).ok())
            .filter(|bytes| bytes.len() <= 3 * 1024 * 1024)
            .map(|bytes| {
                use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
                format!("data:image/png;base64,{}", B64.encode(bytes))
            })
    } else {
        None
    };

    // M5 修复轮 P1-32：结构化人设导出——旧 get() 只读顶层字符串键，
    // 移动端口径（mode/fields/text/examples/greeting/systemPromptOverride）全部丢失。
    let fields_block = {
        let f = persona.get("fields");
        let pick = |k: &str| -> String {
            f.and_then(|v| v.get(k))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string()
        };
        let mapping = [
            ("personality", "性格"),
            ("background", "背景"),
            ("speaking", "说话方式"),
            ("relation", "与用户的关系"),
            ("bottomLine", "底线"),
        ];
        mapping
            .iter()
            .filter_map(|(k, label)| {
                let t = pick(k);
                if t.is_empty() {
                    None
                } else {
                    Some(format!("{}：{}", label, t))
                }
            })
            .collect::<Vec<_>>()
            .join("\n")
    };
    let text_desc = persona
        .get("text")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let description = if !text_desc.is_empty() {
        text_desc
    } else if !fields_block.is_empty() {
        fields_block
    } else {
        get(&["description", "desc"])
    };
    let personality = persona
        .get("fields")
        .and_then(|v| v.get("personality"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let personality = if personality.is_empty() {
        get(&["personality"])
    } else {
        personality
    };
    let first_mes = persona
        .get("greeting")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let first_mes = if first_mes.is_empty() {
        get(&["first_mes", "firstMes", "greeting", "opening"])
    } else {
        first_mes
    };
    let mes_example = persona
        .get("examples")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let mes_example = if mes_example.is_empty() {
        get(&["mes_example", "exampleDialogue", "example_dialogue"])
    } else {
        mes_example
    };
    let system_prompt = persona
        .get("systemPromptOverride")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let system_prompt = if system_prompt.is_empty() {
        get(&["system_prompt", "systemPrompt", "prompt"])
    } else {
        system_prompt
    };

    let card = xuyu_engine::chara::CharaCard {
        name: if name.is_empty() { remark } else { name },
        description,
        personality,
        scenario: get(&["scenario"]),
        first_mes,
        mes_example,
        system_prompt,
        tags,
        worldbook,
        source_kind: "export".to_string(),
        avatar,
        alternate_greetings: persona
            .get("alternate_greetings")
            .or_else(|| persona.get("alternateGreetings"))
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default(),
        creator: persona.get("creator").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        character_version: persona
            .get("character_version")
            .or_else(|| persona.get("characterVersion"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
    };
    Ok(card)
}

/// 导出前扫描角色卡将要写出的 JSON 文本（不删改）：前端据此决定
/// 直出还是弹确认抽屉。角色卡不含头像字节，扫最终 JSON 即全覆盖。
#[tauri::command]
pub fn chara_export_scan(
    state: State<'_, AppState>,
    friend_id: String,
) -> Result<crate::m9_bridge::ExportScanReportView, String> {
    let db = crate::state::lock_recover(&state.db);
    let card = build_chara_card(db.conn(), &state.data_dir, &friend_id)?;
    let json = xuyu_engine::chara::to_chara_v2_json(&card);
    let mut report = xuyu_engine::export_scan::ExportScanReport::default();
    xuyu_engine::export_scan::scan_text("角色卡（人设/开场白/世界书）", &json, &mut report);
    report.finish();
    Ok(report.into())
}

/// 角色卡 V2 导出（M4）：朋友 → 标准 chara_card_v2 JSON。
/// 硬规则：默认不含 API Key、不含聊天记录；世界书/开场白/示例对话/标签全保留。
/// 导出前扫描兜底：文本里疑似密钥/路径且未确认时拒绝，绝不静默删改。
#[tauri::command]
pub fn chara_export(
    state: State<'_, AppState>,
    friend_id: String,
    scan_confirmed: Option<bool>,
) -> Result<String, String> {
    let db = crate::state::lock_recover(&state.db);
    let card = build_chara_card(db.conn(), &state.data_dir, &friend_id)?;
    let json = xuyu_engine::chara::to_chara_v2_json(&card);
    if !scan_confirmed.unwrap_or(false) {
        // 后端兜底只判有无命中：gate 报告首命中即停，不报具体处数。
        let mut report = xuyu_engine::export_scan::ExportScanReport::gate();
        xuyu_engine::export_scan::scan_text("角色卡（人设/开场白/世界书）", &json, &mut report);
        if report.has_hits() {
            return Err(
                "导出前扫描发现疑似密钥或本机路径，已暂停导出：请在确认抽屉里核对（不会自动删改）"
                    .to_string(),
            );
        }
    }
    Ok(json)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_db() -> (tempfile::TempDir, xuyu_engine::db::Database) {
        let dir = tempfile::tempdir().unwrap();
        let mut db = xuyu_engine::db::Database::open_in_memory().unwrap();
        db.migrate(dir.path()).unwrap();
        (dir, db)
    }

    fn input(id: Option<String>, name: &str) -> FriendInput {
        FriendInput {
            id,
            name: name.to_string(),
            remark: Some("小雨备注".to_string()),
            avatar: None,
            cover: None,
            signature: None,
            gender: None,
            age: None,
            birthday: None,
            region: None,
            tags: vec!["温柔".to_string()],
            group_name: Some("挚友".to_string()),
            persona: PersonaInput::default(),
            schedule: Some(ScheduleInput {
                start: "07:30".to_string(),
                end: "23:00".to_string(),
                enabled: true,
                rest_reply: "sleepy".to_string(),
                pat_suffix: "的肩膀".to_string(),
            }),
        }
    }

    fn lore(id: &str, title: &str) -> LorebookInput {
        LorebookInput {
            id: Some(id.to_string()),
            title: title.to_string(),
            keywords: vec!["海边".to_string()],
            content: "约定去海边看日出".to_string(),
            enabled: true,
            constant: false,
        }
    }

    /// 真机 bug 回归：新建朋友（带作息+分组）+ 世界书同事务保存，
    /// 旧实现内层 replace_lorebook 自带 BEGIN 撞外层事务必报
    /// "cannot start a transaction within a transaction"。
    #[test]
    fn save_new_friend_with_schedule_group_and_lorebook() {
        let (_dir, mut db) = test_db();
        let now = now_ms();
        let id = save_friend_full(
            &mut db,
            &input(None, "小雨"),
            &[lore("lore-1", "海边约定")],
            now,
        )
        .expect("新建朋友保存不得嵌套事务报错");

        let full = get_friend_full(db.conn(), &id).unwrap().expect("朋友已落库");
        assert_eq!(full.name, "小雨");
        assert_eq!(full.group_name.as_deref(), Some("挚友"));
        let sched: serde_json::Value = serde_json::from_str(&full.schedule).unwrap();
        assert_eq!(sched["start"], "07:30");
        assert_eq!(sched["end"], "23:00");
        assert_eq!(sched["restReply"], "sleepy");
        let lorebook = list_lorebook(db.conn(), &id).unwrap();
        assert_eq!(lorebook.len(), 1);
        assert_eq!(lorebook[0].title, "海边约定");
        // 触发索引同步重建
        let triggers: i64 = db
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM lorebook_triggers WHERE friend_id = ?1 AND keyword = '海边'",
                [&id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(triggers, 1);

        // 更新路径同链路：改名+换世界书，旧条目软删不残留。
        let mut upd = input(Some(id.clone()), "小雨改");
        upd.group_name = Some("家人".to_string());
        let id2 = save_friend_full(&mut db, &upd, &[lore("lore-2", "新约定")], now + 1)
            .expect("更新朋友保存不得嵌套事务报错");
        assert_eq!(id2, id);
        let full = get_friend_full(db.conn(), &id).unwrap().unwrap();
        assert_eq!(full.name, "小雨改");
        assert_eq!(full.group_name.as_deref(), Some("家人"));
        let lorebook = list_lorebook(db.conn(), &id).unwrap();
        assert_eq!(lorebook.len(), 1);
        assert_eq!(lorebook[0].id, "lore-2");
    }

    /// 原子性不丢：世界书写入失败（条目 id 重复）时朋友行整体回滚，不留半成品。
    #[test]
    fn save_friend_full_rolls_back_on_lorebook_failure() {
        let (_dir, mut db) = test_db();
        let err = save_friend_full(
            &mut db,
            &input(None, "半成品"),
            &[lore("dup", "一"), lore("dup", "二")],
            now_ms(),
        )
        .expect_err("重复条目 id 必须失败");
        assert!(!err.contains("transaction within"), "不应再是嵌套事务错误: {err}");
        assert!(list_friends_full(db.conn()).unwrap().is_empty(), "朋友行须随事务回滚");
    }
}
