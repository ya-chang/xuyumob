//! M2 社交壳命令桥（P01/P02/P03/P04/P06/P09）：会话、本地搜索、动态、统计、我的资料。
//! 全部本地零 Token；动态图片经前端压缩后以 data URL 传入，这里写入私有目录
//! （压缩图 + 缩略图，原图不进库不外发），列表读回时转 data URL 供 WebView 直接显示。

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use std::path::PathBuf;
use tauri::State;
use xuyu_engine::db::social_ops::{self, MomentRow, NewMoment};
use xuyu_engine::time::{new_id, now_ms};

use crate::state::AppState;

fn with_db<T>(state: &State<'_, AppState>, f: impl FnOnce(&rusqlite::Connection) -> xuyu_engine::error::Result<T>) -> Result<T, String> {
    let db = state.db.lock().expect("db mutex poisoned");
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

fn read_image_data_url(dir: &PathBuf, name: &str) -> Option<String> {
    let path = dir.join(name);
    let bytes = std::fs::read(path).ok()?;
    Some(format!("data:image/jpeg;base64,{}", B64.encode(bytes)))
}

fn write_images(data_dir: &PathBuf, moment_id: &str, images: &[String]) -> Result<Vec<String>, String> {
    let dir = moments_dir(data_dir);
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建动态图片目录失败: {e}"))?;
    let mut names = Vec::new();
    for (i, data_url) in images.iter().enumerate() {
        let b64 = data_url
            .split(',')
            .nth(1)
            .ok_or_else(|| format!("第 {} 张图片数据格式错误", i + 1))?;
        let bytes = B64
            .decode(b64.trim())
            .map_err(|e| format!("第 {} 张图片解码失败: {e}", i + 1))?;
        let name = format!("{moment_id}-{i}.jpg");
        std::fs::write(dir.join(&name), &bytes).map_err(|e| format!("保存第 {} 张图片失败: {e}", i + 1))?;
        names.push(name);
    }
    Ok(names)
}

fn hydrate_moment(data_dir: &PathBuf, mut m: MomentRow) -> MomentRow {
    let dir = moments_dir(data_dir);
    m.images = m
        .images
        .iter()
        .filter_map(|name| read_image_data_url(&dir, name))
        .collect();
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
        .map(|m| hydrate_moment(&data_dir, m))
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
    location: Option<String>,
    author_friend_id: Option<String>,
) -> Result<MomentRow, String> {
    if images.len() > 9 {
        return Err("最多 9 张图片".to_string());
    }
    if content.trim().is_empty() && images.is_empty() {
        return Err("动态内容不能为空".to_string());
    }
    let id = new_id();
    let names = write_images(&state.data_dir, &id, &images)?;
    let author_kind = if author_friend_id.is_some() { "friend" } else { "me" };
    let moment = NewMoment {
        id: &id,
        author_kind,
        author_friend_id: author_friend_id.as_deref(),
        content: content.trim(),
        images: &names,
        location: location.as_deref(),
    };
    with_db(&state, |conn| social_ops::insert_moment(conn, &moment))?;
    let data_dir = state.data_dir.clone();
    let row = with_db(&state, |conn| social_ops::get_moment(conn, &id))?
        .ok_or_else(|| "动态保存后读取失败".to_string())?;
    Ok(hydrate_moment(&data_dir, row))
}

#[tauri::command]
pub fn moment_delete(state: State<'_, AppState>, id: String) -> Result<bool, String> {
    with_db(&state, |conn| social_ops::delete_moment(conn, &id))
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
    with_db(&state, |conn| {
        let raw = serde_json::to_string(&profile).unwrap_or_else(|_| "{}".to_string());
        xuyu_engine::db::ops::set_setting(conn, ME_PROFILE_KEY, &raw, now_ms())
    })
}
