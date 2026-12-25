//! M9 后端补齐轮命令桥：记忆三层/上下文分层用量/提示词包/分组/动态互动/我的页预算/
//! 附件消息/单朋友数据包（.xuyu）。全部本地零 Token；与 m9_ops 数据原语一一对应。

use base64::Engine as _;
use rusqlite::params;
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use xuyu_engine::db::chat_ops::ensure_conversation;
use xuyu_engine::db::m9_ops;
use xuyu_engine::db::ops::set_setting;
use xuyu_engine::time::{new_id, now_ms};

use crate::chat_bridge::{context_usage_view, ContextUsageView};
use crate::state::AppState;

fn with_db<T>(
    state: &State<'_, AppState>,
    f: impl FnOnce(&rusqlite::Connection) -> xuyu_engine::error::Result<T>,
) -> Result<T, String> {
    let db = crate::state::lock_recover(&state.db);
    f(db.conn()).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// M9④ 记忆三层（核心锚点/活跃上下文/临时状态）与锚点增删清
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn memory_stats(state: State<'_, AppState>, friend_id: String) -> Result<m9_ops::MemoryLayerStats, String> {
    with_db(&state, |conn| m9_ops::memory_stats(conn, &friend_id))
}

#[tauri::command]
pub fn memory_anchor_add(state: State<'_, AppState>, friend_id: String, content: String) -> Result<String, String> {
    let id = with_db(&state, |conn| m9_ops::add_anchor(conn, &friend_id, &content))?;
    // 锚点直写库后失效引擎缓存：否则缓存会话不含新锚点，下轮整会话保存
    // 会把它当「消失条目」物理删除（memory_store 另有合并保护双保险），
    // 且新锚点在缓存失效前也不会被注入。
    state.engine.memory.invalidate_session(&friend_id);
    Ok(id)
}

#[tauri::command]
pub fn memory_anchor_delete(state: State<'_, AppState>, friend_id: String, id: String) -> Result<bool, String> {
    let deleted = with_db(&state, |conn| m9_ops::delete_anchor(conn, &friend_id, &id))?;
    // 同上：删锚点后缓存会话仍含旧锚点会继续注入，失效后下轮重载。
    state.engine.memory.invalidate_session(&friend_id);
    Ok(deleted)
}

#[tauri::command]
pub fn memory_anchor_clear(state: State<'_, AppState>, friend_id: String) -> Result<usize, String> {
    let cleared = with_db(&state, |conn| m9_ops::clear_anchors(conn, &friend_id))?;
    state.engine.memory.invalidate_session(&friend_id);
    Ok(cleared)
}

/// 重新生成摘要（本地抽取，零 Token）：整批替换旧摘要；
/// 直写库后失效引擎缓存，防旧摘要被缓存会话保存复活。
#[tauri::command]
pub fn memory_regenerate_summary(
    state: State<'_, AppState>,
    friend_id: String,
) -> Result<m9_ops::RegenerateSummaryResult, String> {
    let result = with_db(&state, |conn| m9_ops::regenerate_summary(conn, &friend_id))?;
    state.engine.memory.invalidate_session(&friend_id);
    Ok(result)
}

/// 清空记忆三层 + 摘要 + raw（保留人设）；失效缓存防复活。
#[tauri::command]
pub fn memory_clear_layers(
    state: State<'_, AppState>,
    friend_id: String,
) -> Result<m9_ops::ClearMemoryLayersResult, String> {
    let result = with_db(&state, |conn| m9_ops::clear_memory_layers(conn, &friend_id))?;
    state.engine.memory.invalidate_session(&friend_id);
    Ok(result)
}

#[tauri::command]
pub fn memory_entries(
    state: State<'_, AppState>,
    friend_id: String,
    layer: Option<i64>,
) -> Result<Vec<m9_ops::MemoryEntryView>, String> {
    with_db(&state, |conn| m9_ops::list_memory_entries(conn, &friend_id, layer))
}

/// 记忆条目改（任意层）：直写库后失效引擎缓存，否则缓存会话仍注入旧内容、
/// 下轮整会话保存还会把旧内容当新条目写回。
#[tauri::command]
pub fn memory_entry_update(
    state: State<'_, AppState>,
    friend_id: String,
    id: String,
    content: String,
) -> Result<bool, String> {
    let updated = with_db(&state, |conn| {
        m9_ops::update_memory_entry(conn, &friend_id, &id, &content)
    })?;
    state.engine.memory.invalidate_session(&friend_id);
    Ok(updated)
}

/// 记忆条目删（任意层）：同上失效缓存，防已删条目继续注入。
#[tauri::command]
pub fn memory_entry_delete(
    state: State<'_, AppState>,
    friend_id: String,
    id: String,
) -> Result<bool, String> {
    let deleted = with_db(&state, |conn| {
        m9_ops::delete_memory_entry(conn, &friend_id, &id)
    })?;
    state.engine.memory.invalidate_session(&friend_id);
    Ok(deleted)
}

// ---------------------------------------------------------------------------
// M9⑤ 上下文分层用量：人设/记忆/历史/thinkingTokens，四项相加=总量（对齐口径）
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn context_usage(state: State<'_, AppState>, friend_id: String) -> Result<ContextUsageView, String> {
    let db = crate::state::lock_recover(&state.db);
    context_usage_view(&state, db.conn(), &friend_id).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// M9⑥ 提示词包 CRUD/排序/启停（混合语义：enabled=自动注入按 scope；芯片临时注入走 chat_send）
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn prompt_pack_list(state: State<'_, AppState>) -> Result<Vec<m9_ops::PromptPack>, String> {
    with_db(&state, m9_ops::list_prompt_packs)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn prompt_pack_save(
    state: State<'_, AppState>,
    id: Option<String>,
    name: String,
    content: String,
    scope: String,
    friend_id: Option<String>,
    enabled: bool,
) -> Result<String, String> {
    with_db(&state, |conn| {
        m9_ops::save_prompt_pack(conn, id.as_deref(), &name, &content, &scope, friend_id.as_deref(), enabled)
    })
}

#[tauri::command]
pub fn prompt_pack_delete(state: State<'_, AppState>, id: String) -> Result<bool, String> {
    with_db(&state, |conn| m9_ops::delete_prompt_pack(conn, &id))
}

#[tauri::command]
pub fn prompt_pack_reorder(state: State<'_, AppState>, ids: Vec<String>) -> Result<(), String> {
    with_db(&state, |conn| m9_ops::reorder_prompt_packs(conn, &ids))
}

#[tauri::command]
pub fn prompt_pack_set_enabled(state: State<'_, AppState>, id: String, enabled: bool) -> Result<bool, String> {
    with_db(&state, |conn| m9_ops::set_prompt_pack_enabled(conn, &id, enabled))
}

// ---------------------------------------------------------------------------
// M9⑧ 分组实体（空组持久化、删组/改名；朋友分组引用随动）
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn group_list(state: State<'_, AppState>) -> Result<Vec<m9_ops::FriendGroup>, String> {
    with_db(&state, m9_ops::list_groups)
}

#[tauri::command]
pub fn group_ensure(state: State<'_, AppState>, name: String) -> Result<m9_ops::FriendGroup, String> {
    with_db(&state, |conn| m9_ops::ensure_group(conn, &name))
}

#[tauri::command]
pub fn group_rename(state: State<'_, AppState>, id: String, name: String) -> Result<(), String> {
    with_db(&state, |conn| m9_ops::rename_group(conn, &id, &name))
}

#[tauri::command]
pub fn group_delete(state: State<'_, AppState>, id: String) -> Result<bool, String> {
    with_db(&state, |conn| m9_ops::delete_group(conn, &id))
}

// ---------------------------------------------------------------------------
// M9⑦ 动态互动：visibility / 评论（200 字上限）/ 点赞（仅自己标注）
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn moment_set_visibility(state: State<'_, AppState>, id: String, visibility: String) -> Result<bool, String> {
    with_db(&state, |conn| m9_ops::set_moment_visibility(conn, &id, &visibility))
}

#[tauri::command]
pub fn moment_comment_list(state: State<'_, AppState>, moment_id: String) -> Result<Vec<m9_ops::MomentComment>, String> {
    with_db(&state, |conn| m9_ops::list_comments(conn, &moment_id))
}

#[tauri::command]
pub fn moment_comment_add(
    state: State<'_, AppState>,
    moment_id: String,
    content: String,
    reply_to: Option<m9_ops::CommentReplyTo>,
) -> Result<m9_ops::MomentComment, String> {
    with_db(&state, |conn| m9_ops::add_comment(conn, &moment_id, &content, reply_to.as_ref()))
}

#[tauri::command]
pub fn moment_comment_delete(state: State<'_, AppState>, id: String) -> Result<bool, String> {
    with_db(&state, |conn| m9_ops::delete_comment(conn, &id))
}

/// M9⑦：动态社交概览（评论数/点赞数/我是否已赞/可见范围）——详情页点赞态与徽标数据源。
#[tauri::command]
pub fn moment_social(state: State<'_, AppState>, moment_id: String) -> Result<m9_ops::MomentSocial, String> {
    with_db(&state, |conn| m9_ops::moment_social(conn, &moment_id))
}

#[tauri::command]
pub fn moment_like_toggle(state: State<'_, AppState>, moment_id: String) -> Result<bool, String> {
    with_db(&state, |conn| m9_ops::toggle_like(conn, &moment_id))
}

// ---------------------------------------------------------------------------
// M9⑨ 我的页：月度 Token 预算/剩余/80% 提醒、本地占用
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn token_budget(state: State<'_, AppState>) -> Result<m9_ops::TokenBudgetStatus, String> {
    let month_start = month_start_ms();
    with_db(&state, |conn| m9_ops::token_budget_status(conn, month_start))
}

#[tauri::command]
pub fn token_budget_set(state: State<'_, AppState>, monthly_budget: i64) -> Result<(), String> {
    if monthly_budget < 0 {
        return Err("月度预算不能为负".to_string());
    }
    with_db(&state, |conn| {
        set_setting(conn, "token.budget.monthly_budget", &monthly_budget.to_string(), now_ms())
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalUsageView {
    pub db_bytes: u64,
    pub total_bytes: u64,
}

#[tauri::command]
pub fn local_usage(state: State<'_, AppState>) -> Result<LocalUsageView, String> {
    let (db_bytes, total_bytes) = m9_ops::local_usage_bytes(&state.data_dir, &state.db_path);
    Ok(LocalUsageView { db_bytes, total_bytes })
}

/// 本地时区当月 1 日 00:00（月度 Token 汇总口径，与 social_bridge 同源）。
fn month_start_ms() -> i64 {
    use chrono::{Datelike, Local, TimeZone};
    let now = Local::now();
    Local
        .with_ymd_and_hms(now.year(), now.month(), 1, 0, 0, 0)
        .single()
        .map(|dt| dt.timestamp_millis())
        .unwrap_or_else(now_ms)
}

// ---------------------------------------------------------------------------
// M9⑪ 附件消息：图片/拍照/文件/位置（对接 ChatPage 九宫格）
//   图片/拍照 → content_type='image'，content=data URL（前端已压缩）；
//   文件/位置 → content_type='text' + meta.attach={kind,...}（messages 的
//   content_type CHECK 不含 file/location，采用 meta 通用标记，兼容旧库与桌面备份，
//   见 M9 报告决策记录）。API Key 不涉入。
// ---------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentSent {
    pub id: String,
}

#[tauri::command]
pub fn message_send_attachment(
    state: State<'_, AppState>,
    friend_id: String,
    kind: String,
    data: String,
    name: Option<String>,
) -> Result<AttachmentSent, String> {
    let file_name = name.unwrap_or_default().trim().to_string();
    if file_name.chars().count() > 200 {
        return Err("附件名称过长".to_string());
    }
    let (content_type, content, meta): (&str, String, Option<String>) = match kind.as_str() {
        "image" | "camera" => {
            if !data.starts_with("data:image/") {
                return Err("图片附件必须是压缩后的 data URL".to_string());
            }
            if data.len() > 8 * 1024 * 1024 {
                return Err("图片附件过大（上限 8MB）".to_string());
            }
            let meta = serde_json::json!({ "attach": { "kind": if kind == "camera" { "camera" } else { "image" } } })
                .to_string();
            ("image", data, Some(meta))
        }
        "file" => {
            if file_name.is_empty() {
                return Err("文件附件缺少文件名".to_string());
            }
            if !data.starts_with("data:") {
                return Err("文件附件必须是 data URL".to_string());
            }
            if data.len() > 8 * 1024 * 1024 {
                return Err("文件附件过大（上限 8MB）".to_string());
            }
            let meta = serde_json::json!({ "attach": { "kind": "file", "name": file_name, "size": data.len() * 3 / 4 } })
                .to_string();
            ("text", format!("[文件] {file_name}"), Some(meta))
        }
        "voice" => {
            // 语音消息：content_type='voice'（DB CHECK 已含），content=data URL；
            // name 可传时长秒数（数字字符串）→ meta.durationSecs。
            if !data.starts_with("data:audio/") {
                return Err("语音附件必须是音频 data URL".to_string());
            }
            if data.len() > 8 * 1024 * 1024 {
                return Err("语音附件过大（上限 8MB）".to_string());
            }
            let duration = file_name.parse::<f64>().ok().filter(|d| *d > 0.0 && *d <= 3600.0);
            let meta = serde_json::json!({ "attach": { "kind": "voice", "durationSecs": duration } })
                .to_string();
            ("voice", data, Some(meta))
        }
        "location" => {
            let place = data.trim().to_string();
            if place.is_empty() || place.chars().count() > 200 {
                return Err("位置附件缺少地点名称或过长".to_string());
            }
            let meta = serde_json::json!({ "attach": { "kind": "location", "name": place } }).to_string();
            ("text", format!("[位置] {place}"), Some(meta))
        }
        other => return Err(format!("不支持的附件类型：{other}")),
    };

    let db = crate::state::lock_recover(&state.db);
    let conn = db.conn();
    let conv = ensure_conversation(conn, &friend_id).map_err(|e| e.to_string())?;
    let id = new_id();
    let now = now_ms();
    conn.execute(
        "INSERT INTO messages (id, friend_id, conversation_id, role, content, content_type, status, meta, created_at, updated_at)
         VALUES (?1, ?2, ?3, 'user', ?4, ?5, 'done', ?6, ?7, ?7)",
        params![id, friend_id, conv, content, content_type, meta.as_deref().unwrap_or("{}"), now],
    )
    .map_err(|e| format!("附件消息写入失败: {e}"))?;
    // 预览由 conversation_touch 统一净化（data URL → [图片]/[语音]）。
    xuyu_engine::db::social_ops::conversation_touch(
        conn,
        &friend_id,
        "user",
        &content,
        "done",
        now,
        false,
    )
    .map_err(|e| format!("附件已保存，但会话摘要更新失败: {e}"))?;
    Ok(AttachmentSent { id })
}

// ---------------------------------------------------------------------------
// M9⑩ 单朋友数据包（.xuyu）：预计大小/导出（可密码加密）/预览/导入恢复
// ---------------------------------------------------------------------------

/// 导出前扫描报告（单朋友包 / 角色卡共用）：findings 预览已打码。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportScanFindingView {
    pub kind: String,
    pub label: String,
    pub source: String,
    pub preview: String,
    pub count: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportScanReportView {
    pub findings: Vec<ExportScanFindingView>,
    pub total: usize,
    pub truncated: bool,
}

impl From<xuyu_engine::export_scan::ExportScanReport> for ExportScanReportView {
    fn from(report: xuyu_engine::export_scan::ExportScanReport) -> Self {
        Self {
            total: report.total,
            truncated: report.truncated,
            findings: report
                .findings
                .into_iter()
                .map(|f| ExportScanFindingView {
                    kind: f.kind,
                    label: f.label,
                    source: f.source,
                    preview: f.preview,
                    count: f.count,
                })
                .collect(),
        }
    }
}

/// 导出前扫描单朋友包文本（不删改）：前端据此决定直出还是弹确认抽屉。
#[tauri::command]
pub fn friend_pack_scan(
    state: State<'_, AppState>,
    friend_id: String,
    sections: xuyu_engine::backup::FriendPackSections,
    include_files: Option<bool>,
) -> Result<ExportScanReportView, String> {
    let db = crate::state::lock_recover(&state.db);
    let mut report = xuyu_engine::backup::scan_friend_pack(
        db.conn(),
        &state.data_dir,
        &friend_id,
        &sections,
        include_files.unwrap_or(true),
        false,
    )
    .map_err(|e| e.to_string())?;
    report.finish();
    Ok(report.into())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendPackEstimate {
    pub size_bytes: usize,
    pub counts: std::collections::BTreeMap<String, usize>,
}

#[tauri::command]
pub fn friend_pack_estimate(
    state: State<'_, AppState>,
    friend_id: String,
    sections: xuyu_engine::backup::FriendPackSections,
) -> Result<FriendPackEstimate, String> {
    let db = crate::state::lock_recover(&state.db);
    let (size_bytes, counts) = xuyu_engine::backup::friend_pack_estimate(
        db.conn(),
        &state.data_dir,
        &friend_id,
        &sections,
    )
    .map_err(|e| e.to_string())?;
    Ok(FriendPackEstimate { size_bytes, counts })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendPackExportResult {
    pub b64: String,
    pub file_name: String,
    pub saved_path: String,
    pub size_bytes: usize,
    pub encrypted: bool,
}

#[tauri::command]
pub fn friend_pack_export(
    app: AppHandle,
    state: State<'_, AppState>,
    friend_id: String,
    sections: xuyu_engine::backup::FriendPackSections,
    password: Option<String>,
    format: Option<String>,
    scan_confirmed: Option<bool>,
) -> Result<FriendPackExportResult, String> {
    let password = password.filter(|p| !p.trim().is_empty());
    let json_only = format.as_deref() == Some("json");
    // 导出前扫描兜底：只兜底没做预扫的旧调用方（前端预扫干净/已确认
    // 都传 true 消双扫）；gate 首命中即停拒绝，绝不静默删改原文。
    if !scan_confirmed.unwrap_or(false) {
        let db = crate::state::lock_recover(&state.db);
        let report = xuyu_engine::backup::scan_friend_pack(
            db.conn(),
            &state.data_dir,
            &friend_id,
            &sections,
            !json_only,
            true,
        )
        .map_err(|e| e.to_string())?;
        if report.has_hits() {
            return Err(
                "导出前扫描发现疑似密钥或本机路径，已暂停导出：请在确认抽屉里核对（不会自动删改）"
                    .to_string(),
            );
        }
    }
    let dir = state.data_dir.join("exports");
    if std::fs::symlink_metadata(&dir)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err("导出目录是符号链接，已拒绝".to_string());
    }
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // 流式直写 tmp（文件名导出后才定），sync 后 rename 到正式名；失败删 tmp。
    let tmp = dir.join(format!(".friend-pack-{}.tmp", xuyu_engine::time::now_ms()));
    let _ = std::fs::remove_file(&tmp);
    let mut on_progress = |p: &xuyu_engine::backup::BackupProgress| {
        let _ = app.emit("backup://export-progress", p);
    };
    let write_result = (|| -> Result<(String, u64), String> {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| e.to_string())?;
        let db = crate::state::lock_recover(&state.db);
        let result = xuyu_engine::backup::export_friend_pack_to_writer(
            db.conn(),
            &state.data_dir,
            &friend_id,
            &sections,
            env!("CARGO_PKG_VERSION"),
            password.as_deref(),
            json_only,
            &mut f,
            Some(&mut on_progress),
        )
        .map_err(|e| e.to_string())?;
        drop(db);
        f.sync_all().map_err(|e| e.to_string())?;
        Ok(result)
    })();
    let (file_name, size_bytes) = match write_result {
        Ok(v) => v,
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            return Err(e);
        }
    };
    let path = dir.join(&file_name);
    std::fs::rename(&tmp, &path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })?;
    Ok(FriendPackExportResult {
        // b64 仅 ≤64MB 兼容前端分享，大包为空只给 saved_path（见 backup_bridge 说明）。
        b64: crate::backup_bridge::read_b64_bounded(&path, size_bytes),
        file_name,
        saved_path: path.to_string_lossy().to_string(),
        size_bytes: size_bytes as usize,
        encrypted: password.is_some() && !json_only,
    })
}

#[tauri::command]
pub fn friend_pack_preview(
    b64: String,
    password: Option<String>,
) -> Result<xuyu_engine::backup::FriendPackPreview, String> {
    if b64.len() > 700 * 1024 * 1024 {
        return Err("数据包过大".to_string());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("数据包解码失败: {e}"))?;
    xuyu_engine::backup::preview_friend_pack(&bytes, password.as_deref()).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn friend_pack_import(
    state: State<'_, AppState>,
    b64: String,
    password: Option<String>,
    mode: String,
) -> Result<xuyu_engine::backup::ImportReport, String> {
    if b64.len() > 700 * 1024 * 1024 {
        return Err("数据包过大".to_string());
    }
    let import_mode = match mode.as_str() {
        "merge" => xuyu_engine::backup::ImportMode::Merge,
        "overwrite" => xuyu_engine::backup::ImportMode::Overwrite,
        other => return Err(format!("不支持的导入模式：{other}")),
    };
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("数据包解码失败: {e}"))?;
    state
        .data_epoch
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    crate::chat_bridge::cancel_all_jobs(&state);
    let _gen_guard = state.gen_lock.lock().await;
    let report = {
        let db = crate::state::lock_recover(&state.db);
        xuyu_engine::backup::import_friend_pack(
            db.conn(),
            &state.data_dir,
            &bytes,
            password.as_deref(),
            import_mode,
            env!("CARGO_PKG_VERSION"),
        )
        .map_err(|e| e.to_string())?
    };
    state.engine.invalidate_all();
    Ok(report)
}

/// 1.0.22 分片上传版单朋友包预览（流式，>512MB 不全量进内存）：
/// 复用 backup_bridge 的分片上传 .part（backup_upload_begin/chunk/abort），
/// 预览走引擎文件版流式路径；文件保留供随后导入。
#[tauri::command]
pub fn friend_pack_preview_upload(
    state: State<'_, AppState>,
    upload_id: String,
    password: Option<String>,
) -> Result<xuyu_engine::backup::FriendPackPreview, String> {
    let path = crate::backup_bridge::upload_path(&state, &upload_id)?;
    if !path.is_file() {
        return Err("上传不存在或已失效，请重新选择文件".to_string());
    }
    xuyu_engine::backup::preview_friend_pack_file(&path, password.as_deref(), &state.data_dir)
        .map_err(|e| e.to_string())
}

/// 1.0.22 分片上传版单朋友包导入（流式落库 + 进度事件）：
/// 成功后删 .part，失败保留（可改密码/模式重试，前端放弃时 abort）。
#[tauri::command]
pub async fn friend_pack_import_upload(
    app: AppHandle,
    state: State<'_, AppState>,
    upload_id: String,
    password: Option<String>,
    mode: String,
) -> Result<xuyu_engine::backup::ImportReport, String> {
    let path = crate::backup_bridge::upload_path(&state, &upload_id)?;
    if !path.is_file() {
        return Err("上传不存在或已失效，请重新选择文件".to_string());
    }
    let import_mode = match mode.as_str() {
        "merge" => xuyu_engine::backup::ImportMode::Merge,
        "overwrite" => xuyu_engine::backup::ImportMode::Overwrite,
        other => return Err(format!("不支持的导入模式：{other}")),
    };
    state
        .data_epoch
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    crate::chat_bridge::cancel_all_jobs(&state);
    let _gen_guard = state.gen_lock.lock().await;
    let mut on_progress = |p: &xuyu_engine::backup::BackupProgress| {
        let _ = app.emit("backup://import-progress", p);
    };
    let report = {
        let db = crate::state::lock_recover(&state.db);
        xuyu_engine::backup::import_friend_pack_file_with_progress(
            db.conn(),
            &state.data_dir,
            &path,
            password.as_deref(),
            import_mode,
            env!("CARGO_PKG_VERSION"),
            Some(&mut on_progress),
        )
        .map_err(|e| e.to_string())?
    };
    state.engine.invalidate_all();
    let _ = std::fs::remove_file(&path);
    Ok(report)
}

// ---------------------------------------------------------------------------
// 测试（行为用例主体在 xuyu-engine m9_ops/tests，此处冒烟桥接面）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn seeded_state() -> (tempfile::TempDir, AppState, String) {
        let temp = tempfile::tempdir().expect("tempdir");
        let state = crate::state::init_state(temp.path()).expect("init_state");
        let friend_id: String = {
            let db = crate::state::lock_recover(&state.db);
            db.conn()
                .query_row("SELECT id FROM friends LIMIT 1", [], |r| r.get(0))
                .expect("seeded friend")
        };
        (temp, state, friend_id)
    }

    #[test]
    fn m9_bridge_memory_pack_budget_smoke() {
        let (_temp, state, friend_id) = seeded_state();
        let db = crate::state::lock_recover(&state.db);
        let conn = db.conn();
        // 记忆三层 + 锚点增删
        m9_ops::add_anchor(conn, &friend_id, "锚点内容").expect("anchor");
        let stats = m9_ops::memory_stats(conn, &friend_id).expect("stats");
        assert_eq!(stats.anchor_count, 1);
        // 提示词包 CRUD 与注入块
        let pack_id =
            m9_ops::save_prompt_pack(conn, None, "包", "内容", "global", None, true).expect("pack");
        let block = m9_ops::prompt_pack_block_for(conn, &friend_id, &[]).expect("block");
        assert!(block.0.contains("包"));
        assert!(m9_ops::delete_prompt_pack(conn, &pack_id).unwrap());
        // 月度预算
        m9_ops::token_budget_status(conn, 0).expect("budget");
    }

    #[test]
    fn attachment_meta_marker_writes_and_lists() {
        let (_temp, state, friend_id) = seeded_state();
        let id;
        {
            let db = crate::state::lock_recover(&state.db);
            let conn = db.conn();
            let conv = ensure_conversation(conn, &friend_id).expect("conv");
            id = new_id();
            let meta =
                serde_json::json!({ "attach": { "kind": "file", "name": "a.txt", "size": 3 } })
                    .to_string();
            conn.execute(
                "INSERT INTO messages (id, friend_id, conversation_id, role, content, content_type, status, meta, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'user', '[文件] a.txt', 'text', 'done', ?4, ?5, ?5)",
                params![id, friend_id, conv, meta, now_ms()],
            )
            .expect("insert");
        }
        let db = crate::state::lock_recover(&state.db);
        let rows =
            xuyu_engine::db::chat_ops::list_chat_messages(db.conn(), &friend_id, 10, None, None)
                .expect("rows");
        let row = rows.iter().find(|r| r.id == id).expect("row");
        assert!(row.meta.as_deref().unwrap_or("").contains("\"kind\":\"file\""));
    }
}
