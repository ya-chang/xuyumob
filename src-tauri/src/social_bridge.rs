//! M2 社交壳命令桥（P01/P02/P03/P04/P06/P09）：会话、本地搜索、动态、统计、我的资料。
//! 全部本地零 Token；动态图片经前端压缩后以 data URL 传入，这里写入私有目录
//! （压缩图 + 缩略图，原图不进库不外发），列表读回时转 data URL 供 WebView 直接显示。

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use std::path::PathBuf;
use tauri::{AppHandle, State, Wry};
use xuyu_engine::db::social_ops::{self, MomentRow, NewMoment};
use xuyu_engine::time::{new_id, now_ms};

use crate::state::AppState;

fn with_db<T>(state: &State<'_, AppState>, f: impl FnOnce(&rusqlite::Connection) -> xuyu_engine::error::Result<T>) -> Result<T, String> {
    let db = crate::state::lock_recover(&state.db);
    f(db.conn()).map_err(|e| e.to_string())
}

/// 本地时区当月 1 日 00:00 的毫秒时间戳（本月 Token 汇总口径，真实日历）。
fn month_start_ms() -> i64 {
    use chrono::{Datelike, Local, TimeZone};
    let now = Local::now();
    Local
        .with_ymd_and_hms(now.year(), now.month(), 1, 0, 0, 0)
        .single()
        .map(|dt| dt.timestamp_millis())
        .unwrap_or(now_ms())
}
// ---------------------------------------------------------------------------
// 会话（P01）
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn conversation_list(state: State<'_, AppState>) -> Result<Vec<social_ops::ConversationOverview>, String> {
    with_db(&state, |conn| social_ops::conversation_overview_list(conn))
}

#[tauri::command]
pub fn conversation_set_flags(
    state: State<'_, AppState>,
    friend_id: String,
    pinned: Option<bool>,
    muted: Option<bool>,
) -> Result<(), String> {
    with_db(&state, |conn| {
        social_ops::conversation_set_flags(conn, &friend_id, pinned, muted)
    })
}

#[tauri::command]
pub fn conversation_mark_read(state: State<'_, AppState>, friend_id: String) -> Result<(), String> {
    with_db(&state, |conn| social_ops::conversation_mark_read(conn, &friend_id))
}

#[tauri::command]
pub fn conversation_set_draft(
    state: State<'_, AppState>,
    friend_id: String,
    draft: Option<String>,
    quote: Option<String>,
) -> Result<(), String> {
    with_db(&state, |conn| {
        let draft = draft.filter(|d| !d.trim().is_empty());
        social_ops::conversation_set_draft(conn, &friend_id, draft.as_deref(), quote.as_deref())
    })
}

#[tauri::command]
pub fn conversation_clear(state: State<'_, AppState>, friend_id: String) -> Result<usize, String> {
    with_db(&state, |conn| social_ops::conversation_clear(conn, &friend_id))
}

/// 删除会话（P01）：删记录与会话状态，朋友保留。
#[tauri::command]
pub fn conversation_delete(state: State<'_, AppState>, friend_id: String) -> Result<usize, String> {
    with_db(&state, |conn| social_ops::conversation_delete(conn, &friend_id))
}

// ---------------------------------------------------------------------------
// 本地搜索（P01）
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn search_all(state: State<'_, AppState>, query: String) -> Result<social_ops::SearchHits, String> {
    with_db(&state, |conn| social_ops::search_all(conn, &query, 20))
}

#[tauri::command]
pub fn message_friend(state: State<'_, AppState>, message_id: String) -> Result<Option<String>, String> {
    with_db(&state, |conn| social_ops::message_friend(conn, &message_id))
}

// ---------------------------------------------------------------------------
// 动态（P03/P09）
// ---------------------------------------------------------------------------

fn moments_dir(data_dir: &PathBuf) -> PathBuf {
    data_dir.join("moments")
}

fn thumb_name(full_name: &str) -> String {
    // 派生命名（M3 审计⑪）：<id>-<i>.jpg → <id>-<i>.thumb.jpg，无需额外落库。
    full_name.replace(".jpg", ".thumb.jpg")
}

fn write_images(
    data_dir: &PathBuf,
    moment_id: &str,
    images: &[String],
    thumbs: &[String],
) -> Result<Vec<String>, String> {
    let dir = moments_dir(data_dir);
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建动态图片目录失败: {e}"))?;
    let mut names: Vec<String> = Vec::new();
    let result = write_images_inner(&dir, moment_id, images, thumbs, &mut names);
    if result.is_err() {
        for name in &names {
            let _ = std::fs::remove_file(dir.join(name));
            let _ = std::fs::remove_file(dir.join(thumb_name(name)));
        }
    }
    result
}

fn write_images_inner(
    dir: &PathBuf,
    moment_id: &str,
    images: &[String],
    thumbs: &[String],
    names: &mut Vec<String>,
) -> Result<Vec<String>, String> {
    for (i, data_url) in images.iter().enumerate() {
        // 审计⑪：格式与单图大小校验（只收 jpeg/png/webp，≤10MB）
        let (meta, b64) = data_url
            .split_once(',')
            .ok_or_else(|| format!("第 {} 张图片数据格式错误", i + 1))?;
        let meta = meta.to_ascii_lowercase();
        if !(meta.contains("image/jpeg") || meta.contains("image/png") || meta.contains("image/webp")) {
            return Err(format!("第 {} 张图片格式不支持（仅 JPG/PNG/WebP）", i + 1));
        }
        if b64.len() > 14 * 1024 * 1024 {
            return Err(format!("第 {} 张图片超过 10MB 上限", i + 1));
        }
        let bytes = B64
            .decode(b64.trim())
            .map_err(|e| format!("第 {} 张图片解码失败: {e}", i + 1))?;
        if bytes.len() > 10 * 1024 * 1024 {
            return Err(format!("第 {} 张图片超过 10MB 上限", i + 1));
        }
        let name = format!("{moment_id}-{i}.jpg");
        std::fs::write(dir.join(&name), &bytes).map_err(|e| format!("保存第 {} 张图片失败: {e}", i + 1))?;
        // 缩略图同步落盘（列表渲染用，不全量读回大图）
        if let Some(t) = thumbs.get(i) {
            if t.len() <= 2 * 1024 * 1024 {
                if let Some(tb) = t.split(',').nth(1) {
                    if let Ok(bytes) = B64.decode(tb.trim()) {
                        if bytes.len() <= 1024 * 1024 {
                            let _ = std::fs::write(dir.join(thumb_name(&name)), &bytes);
                        }
                    }
                }
            }
        }
        names.push(name);
    }
    Ok(names.clone())
}

fn read_image_data_url(dir: &PathBuf, name: &str) -> Option<String> {
    // M5 修复轮 P1-22：图片文件名防路径穿越（DB/导入数据可含 ../），非法名不读。
    let path = xuyu_engine::paths::safe_join(dir, name)?;
    if std::fs::metadata(&path).map(|m| m.len()).unwrap_or(u64::MAX) > 12 * 1024 * 1024 {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    Some(format!("data:image/jpeg;base64,{}", B64.encode(bytes)))
}

/// 列表水合（审计⑪）：只读缩略图，读不到回退大图（旧数据无缩略图文件）。
fn hydrate_moment_thumbs(data_dir: &PathBuf, mut m: MomentRow) -> MomentRow {
    let dir = moments_dir(data_dir);
    m.thumbs = m
        .images
        .iter()
        .map(|name| read_image_data_url(&dir, &thumb_name(name)).or_else(|| read_image_data_url(&dir, name)))
        .flatten()
        .collect();
    m.images = Vec::new(); // 列表不携带大图，点开详情再取
    m
}

fn hydrate_moment(data_dir: &PathBuf, mut m: MomentRow) -> MomentRow {
    let dir = moments_dir(data_dir);
    m.images = m
        .images
        .iter()
        .filter_map(|name| read_image_data_url(&dir, name))
        .collect();
    m.thumbs = m
        .images
        .iter()
        .map(|img| img.clone())
        .collect(); // 详情页直接复用大图作缩略
    m
}

#[tauri::command]
pub fn moment_list(
    state: State<'_, AppState>,
    author: Option<String>,
    limit: Option<u32>,
    before: Option<i64>,
) -> Result<Vec<MomentRow>, String> {
    let data_dir = state.data_dir.clone();
    let rows = with_db(&state, |conn| {
        social_ops::list_moments(conn, author.as_deref(), limit.unwrap_or(20), before)
    })?;
    Ok(rows
        .into_iter()
        .map(|m| hydrate_moment_thumbs(&data_dir, m))
        .collect())
}

#[tauri::command]
pub fn moment_get(state: State<'_, AppState>, id: String) -> Result<Option<MomentRow>, String> {
    let data_dir = state.data_dir.clone();
    let row = with_db(&state, |conn| social_ops::get_moment(conn, &id))?;
    Ok(row.map(|m| hydrate_moment(&data_dir, m)))
}

#[tauri::command]
pub fn moment_save(
    state: State<'_, AppState>,
    content: String,
    images: Vec<String>,
    thumbs: Option<Vec<String>>,
    location: Option<String>,
    author_friend_id: Option<String>,
    visibility: Option<String>,
) -> Result<MomentRow, String> {
    if images.len() > 9 {
        return Err("最多 9 张图片".to_string());
    }
    if content.trim().is_empty() && images.is_empty() {
        return Err("动态内容不能为空".to_string());
    }
    if content.chars().count() > 5000 {
        return Err("动态内容最多 5000 字".to_string());
    }
    if location.as_deref().map(|l| l.chars().count()).unwrap_or(0) > 200 {
        return Err("位置名称过长".to_string());
    }
    if let Some(fid) = author_friend_id.as_deref() {
        let exists = with_db(&state, |conn| {
            let row: Option<String> = conn
                .query_row(
                    "SELECT id FROM friends WHERE id = ?1 AND deleted_at IS NULL",
                    rusqlite::params![fid],
                    |r| r.get(0),
                )
                .ok();
            Ok(row.is_some())
        })?;
        if !exists {
            return Err("动态作者朋友不存在".to_string());
        }
    }
    let id = new_id();
    let names = write_images(&state.data_dir, &id, &images, thumbs.as_deref().unwrap_or(&[]))?;
    let author_kind = if author_friend_id.is_some() { "friend" } else { "me" };
    let moment = NewMoment {
        id: &id,
        author_kind,
        author_friend_id: author_friend_id.as_deref(),
        content: content.trim(),
        images: &names,
        location: location.as_deref(),
        visibility: visibility.as_deref(),
    };
    if let Err(e) = with_db(&state, |conn| social_ops::insert_moment(conn, &moment)) {
        let dir = moments_dir(&state.data_dir);
        for name in &names {
            let _ = std::fs::remove_file(dir.join(name));
            let _ = std::fs::remove_file(dir.join(thumb_name(name)));
        }
        return Err(e);
    }
    let data_dir = state.data_dir.clone();
    let row = with_db(&state, |conn| social_ops::get_moment(conn, &id))?
        .ok_or_else(|| "动态保存后读取失败".to_string())?;
    Ok(hydrate_moment(&data_dir, row))
}

#[tauri::command]
pub fn moment_delete(state: State<'_, AppState>, id: String) -> Result<bool, String> {
    let names: Vec<String> = {
        let db = crate::state::lock_recover(&state.db);
        let conn = db.conn();
        let row = social_ops::get_moment(conn, &id).map_err(|e| e.to_string())?;
        let ok = social_ops::delete_moment(conn, &id).map_err(|e| e.to_string())?;
        if !ok {
            return Ok(false);
        }
        row.map(|m| m.images).unwrap_or_default()
    };
    // 审计⑪：删动态同步删图片文件（含派生缩略图），不留孤儿文件
    // M5 修复轮 P1-22：文件名防路径穿越，非法名跳过（不得删出目录外）。
    let dir = moments_dir(&state.data_dir);
    for name in names {
        if let Some(path) = xuyu_engine::paths::safe_join(&dir, &name) {
            let _ = std::fs::remove_file(path);
        }
        if let Some(path) = xuyu_engine::paths::safe_join(&dir, &thumb_name(&name)) {
            let _ = std::fs::remove_file(path);
        }
    }
    Ok(true)
}

/// P14 清空全部数据（危险区）：删库内业务数据 + 动态图片文件 + 密钥库 Key。
/// 保留 schema；应用回到首次使用状态（示例朋友由 init 逻辑重新预置）。
#[tauri::command]
pub async fn data_wipe_all(app: AppHandle<Wry>, state: State<'_, AppState>) -> Result<(), String> {
    // 先递增纪元、停在途生成并等引擎管线停下，防清空后被旧回复写回。
    state
        .data_epoch
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    crate::chat_bridge::cancel_all_jobs(&state);
    let _gen_guard = state.gen_lock.lock().await;
    {
        let db = crate::state::lock_recover(&state.db);
        xuyu_engine::db::ops::wipe_all_data(db.conn()).map_err(|e| e.to_string())?;
    }
    let mut failures: Vec<String> = Vec::new();
    for sub in [
        "moments", "keystore", "backups", "snapshots", "exports", "plugins",
        "chat-bg", "emotions", "updates", "logs",
    ] {
        let dir = state.data_dir.join(sub);
        match std::fs::symlink_metadata(&dir) {
            Ok(m) if m.file_type().is_symlink() => {
                // 符号链接只删链接本身，绝不递归删目标。
                if let Err(e) = std::fs::remove_file(&dir) {
                    failures.push(format!("{sub}: {e}"));
                }
            }
            Ok(_) => {
                if let Err(e) = std::fs::remove_dir_all(&dir) {
                    failures.push(format!("{sub}: {e}"));
                }
            }
            Err(_) => {}
        }
    }
    match crate::keystore_bridge::backend() {
        Ok(backend) => {
            if let Err(e) = backend.wipe_all() {
                failures.push(format!("keystore: {e}"));
            }
        }
        Err(e) => failures.push(format!("keystore: {e}")),
    }
    // 坏库证据文件一并清（清空全部数据口径）。
    if let Ok(rd) = std::fs::read_dir(&state.data_dir) {
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with("xuyu.db.corrupt-")
                && entry.file_type().map(|t| t.is_file() && !t.is_symlink()).unwrap_or(false)
            {
                if let Err(e) = std::fs::remove_file(entry.path()) {
                    failures.push(format!("{name}: {e}"));
                }
            }
        }
    }
    state.engine.invalidate_all();
    // settings 已清空：同步重置应用锁/通知 Kotlin prefs（专用重置路径，
    // 见 app_bridge::reset_lock_and_notify_prefs），防镜像与库不一致。
    failures.extend(crate::app_bridge::reset_lock_and_notify_prefs(&app));
    if failures.is_empty() {
        Ok(())
    } else {
        Err(format!("数据库已清空，但以下内容删除失败：{}", failures.join("；")))
    }
}

#[tauri::command]
pub fn moment_count(state: State<'_, AppState>, author: Option<String>) -> Result<i64, String> {
    with_db(&state, |conn| social_ops::count_moments(conn, author.as_deref()))
}

// ---------------------------------------------------------------------------
// 统计（P04/P06）
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn relation_stats(state: State<'_, AppState>, friend_id: String) -> Result<social_ops::RelationStats, String> {
    with_db(&state, |conn| social_ops::relation_stats(conn, &friend_id))
}

#[tauri::command]
pub fn global_stats(state: State<'_, AppState>) -> Result<social_ops::GlobalStats, String> {
    let month_start = month_start_ms();
    with_db(&state, |conn| social_ops::global_stats(conn, month_start))
}

// ---------------------------------------------------------------------------
// 我的资料（P04，本地 settings 存储）
// ---------------------------------------------------------------------------

const ME_PROFILE_KEY: &str = "me.profile";

#[tauri::command]
pub fn me_profile_get(state: State<'_, AppState>) -> Result<Option<serde_json::Value>, String> {
    with_db(&state, |conn| {
        let raw = xuyu_engine::db::ops::get_setting(conn, ME_PROFILE_KEY)?;
        Ok(raw.and_then(|s| serde_json::from_str(&s).ok()))
    })
}

#[tauri::command]
pub fn me_profile_set(state: State<'_, AppState>, profile: serde_json::Value) -> Result<(), String> {
    if !profile.is_object() {
        return Err("资料格式错误".to_string());
    }
    let raw = serde_json::to_string(&profile).map_err(|e| e.to_string())?;
    if raw.len() > 4 * 1024 * 1024 {
        return Err("资料过大（头像请压缩后保存）".to_string());
    }
    with_db(&state, |conn| {
        xuyu_engine::db::ops::set_setting(conn, ME_PROFILE_KEY, &raw, now_ms())
    })
}

// ---------------------------------------------------------------------------
// 测试（M3 审计③：social_bridge 命令接线冒烟；行为用例见 xuyu-engine tests/social_tests.rs）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use xuyu_engine::db::social_ops;

    #[test]
    fn init_state_seeds_example_friend_and_commands_data_path_works() {
        let temp = tempfile::tempdir().expect("tempdir");
        let state = crate::state::init_state(temp.path()).expect("init_state");
        let db = crate::state::lock_recover(&state.db);
        let conn = db.conn();
        // init_state 已预置示例朋友（幂等由 social_tests 覆盖）
        let overview = social_ops::conversation_overview_list(conn).expect("overview");
        assert!(overview.is_empty(), "新库会话列表应为空（示例朋友未聊过）");
        // 命令层同链路冒烟：清空/删会话/搜索/统计可调
        let friend_id: String = conn
            .query_row("SELECT id FROM friends LIMIT 1", [], |r| r.get(0))
            .expect("seeded friend");
        social_ops::conversation_set_flags(conn, &friend_id, Some(true), Some(false)).expect("flags");
        social_ops::conversation_clear(conn, &friend_id).expect("clear");
        social_ops::conversation_delete(conn, &friend_id).expect("delete");
        let hits = social_ops::search_all(conn, "小语", 10).expect("search");
        assert_eq!(hits.friends.len(), 1);
        let stats = social_ops::global_stats(conn, 0).expect("stats");
        assert_eq!(stats.friend_count, 1);
    }
}
