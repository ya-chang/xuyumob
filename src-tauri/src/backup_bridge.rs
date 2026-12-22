//! P13 数据备份桥（M4）：导出/预览/导入/自动备份/快照回滚。
//! 全部本地零 Token；API Key 永不进备份（O4B）。

use base64::Engine as _;
use serde::Serialize;
use tauri::State;
use xuyu_engine::backup::{self, BackupPreview, BackupSections, ImportMode, ImportReport};

use crate::state::AppState;

fn to_b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupExportResult {
    pub b64: String,
    pub file_name: String,
    pub saved_path: String,
    pub size_bytes: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupStats {
    pub friend_count: i64,
    pub message_count: i64,
    pub moment_count: i64,
    pub total_bytes: u64,
    pub last_backup_at: i64,
}

fn dir_size(path: &std::path::Path, depth: u32) -> u64 {
    if depth == 0 { return 0; }
    let mut total = 0u64;
    if let Ok(rd) = std::fs::read_dir(path) {
        for entry in rd.filter_map(|e| e.ok()) {
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_symlink() { continue; }
            if ft.is_dir() {
                total += dir_size(&entry.path(), depth - 1);
            } else if let Ok(meta) = entry.metadata() {
                total += meta.len();
            }
        }
    }
    total
}

/// 数据概览（朋友/消息/动态数、总占用、上次备份时间）。
#[tauri::command]
pub fn backup_stats(state: State<'_, AppState>) -> Result<BackupStats, String> {
    let db = crate::state::lock_recover(&state.db);
    let conn = db.conn();
    let count = |sql: &str| -> Result<i64, String> {
        conn.query_row(sql, [], |r| r.get(0)).map_err(|e| e.to_string())
    };
    let last_backup_at: i64 = conn
        .query_row(
            "SELECT value FROM settings WHERE key = 'backup.auto_last_at'",
            [],
            |r| r.get::<_, String>(0),
        )
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let total = dir_size(&state.data_dir, 8);
    Ok(BackupStats {
        friend_count: count("SELECT count(*) FROM friends WHERE deleted_at IS NULL")?,
        message_count: count("SELECT count(*) FROM messages WHERE deleted_at IS NULL")?,
        moment_count: count("SELECT count(*) FROM moments WHERE deleted_at IS NULL")?,
        total_bytes: total,
        last_backup_at,
    })
}

/// 导出备份包（分项勾选 O1B）：返回 base64 + 同时落盘 exports/（可分享/拷走）。
/// M9⑩：password 非空 -> 整包 AES-256-GCM 加密（XUYUEnc1 容器）；API Key 仍不进包。
#[tauri::command]
pub fn backup_export(
    state: State<'_, AppState>,
    friends: bool,
    messages: bool,
    moments_images: bool,
    plugins: bool,
    password: Option<String>,
) -> Result<BackupExportResult, String> {
    let db = crate::state::lock_recover(&state.db);
    let sections = BackupSections {
        friends,
        messages,
        moments_images,
        plugins,
    };
    let mut bytes = backup::export_backup(db.conn(), &state.data_dir, &sections, env!("CARGO_PKG_VERSION"))
        .map_err(|e| e.to_string())?;
    let pwd = password
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(|s| s.to_string());
    if let Some(pwd) = pwd.as_deref() {
        bytes = backup::encrypt_blob(&bytes, pwd).map_err(|e| e.to_string())?;
    }
    let ext = if pwd.is_some() { "xuyuenc" } else { "zip" };
    let name = format!("xuyu-backup-{}.{ext}", crate_xuyu_time_ms());
    let dir = state.data_dir.join("exports");
    if std::fs::symlink_metadata(&dir)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err("导出目录是符号链接，已拒绝".to_string());
    }
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(&name);
    // 原子落盘：tmp create_new + rename，预置同名 symlink 不会被跟随写出。
    let tmp = dir.join(format!(".{name}.tmp"));
    {
        use std::io::Write as _;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| e.to_string())?;
        f.write_all(&bytes).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
    }
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    Ok(BackupExportResult {
        b64: to_b64(&bytes),
        file_name: name,
        saved_path: path.to_string_lossy().to_string(),
        size_bytes: bytes.len(),
    })
}
fn crate_xuyu_time_ms() -> i64 {
    xuyu_engine::time::now_ms()
}

/// 导入预览（O2A：内容构成/来源版本/Key 重填明示；校验失败即拒）。
/// M9⑩：加密包传 password 解密；缺密码明确报错。
#[tauri::command]
pub fn backup_preview(b64: String, password: Option<String>) -> Result<BackupPreview, String> {
    if b64.len() > 700 * 1024 * 1024 { return Err("备份包过大".to_string()); }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("备份包解码失败: {e}"))?;
    backup::preview_backup_with_password(&bytes, password.as_deref()).map_err(|e| e.to_string())
}

/// 导入（O3A 冲突二选一：merge | overwrite）：自动快照 + 校验失败不动数据。
/// M9⑩：加密包传 password 解密导入。
#[tauri::command]
pub async fn backup_import(
    state: State<'_, AppState>,
    b64: String,
    mode: String,
    password: Option<String>,
) -> Result<ImportReport, String> {
    if b64.len() > 700 * 1024 * 1024 { return Err("备份包过大".to_string()); }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("备份包解码失败: {e}"))?;
    let import_mode = match mode.as_str() {
        "merge" => ImportMode::Merge,
        "overwrite" => ImportMode::Overwrite,
        other => return Err(format!("不支持的导入模式：{other}")),
    };
    // 先递增纪元并停掉在途生成，防导入后被旧回复写回。
    state
        .data_epoch
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    crate::chat_bridge::cancel_all_jobs(&state);
    let _gen_guard = state.gen_lock.lock().await;
    let db = crate::state::lock_recover(&state.db);
    let report = backup::import_backup_with_password(
        db.conn(),
        &state.data_dir,
        &bytes,
        password.as_deref(),
        import_mode,
        env!("CARGO_PKG_VERSION"),
    )
    .map_err(|e| e.to_string())?;
    drop(db);
    // M5 修复轮 P0-6：导入（merge/overwrite）直写库后失效记忆缓存，防旧记忆复活。
    state.engine.invalidate_all();
    Ok(report)
}

/// 自动备份（O5A）：本地保留最近 max_copies 份、interval_days 天一次、不上传。
#[tauri::command]
pub fn backup_auto_run(
    state: State<'_, AppState>,
    max_copies: i64,
    interval_days: i64,
) -> Result<Option<String>, String> {
    let db = crate::state::lock_recover(&state.db);
    backup::auto_backup(
        db.conn(),
        &state.data_dir,
        max_copies.clamp(1, 100) as usize,
        interval_days.clamp(0, 3650),
        env!("CARGO_PKG_VERSION"),
    )
    .map_err(|e| e.to_string())
}

pub use xuyu_engine::backup::SnapshotInfo as SnapshotItem;

/// 快照列表：手动/自动快照与导入前自动快照统一目录全列出
/// （旧 backups/auto 文件由引擎迁移进来），供回滚选择。
#[tauri::command]
pub fn backup_snapshot_list(state: State<'_, AppState>) -> Result<Vec<SnapshotItem>, String> {
    Ok(backup::list_snapshots(&state.data_dir))
}

/// 回滚到指定快照（覆盖式导入快照包；快照名白名单校验防路径穿越）。
#[tauri::command]
pub async fn backup_rollback(state: State<'_, AppState>, snapshot_name: String) -> Result<ImportReport, String> {
    // 统一目录优先、旧目录兜底；名白名单（snapshot-/auto- 前缀）防路径穿越。
    let path = backup::resolve_snapshot_path(&state.data_dir, &snapshot_name)
        .ok_or_else(|| "快照名非法或快照不存在".to_string())?;
    let bytes = std::fs::read(&path).map_err(|e| format!("快照读取失败: {e}"))?;
    state
        .data_epoch
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    crate::chat_bridge::cancel_all_jobs(&state);
    let _gen_guard = state.gen_lock.lock().await;
    let db = crate::state::lock_recover(&state.db);
    let report = backup::import_backup(
        db.conn(),
        &state.data_dir,
        &bytes,
        ImportMode::Overwrite,
        env!("CARGO_PKG_VERSION"),
    )
    .map_err(|e| e.to_string())?;
    drop(db);
    // M5 修复轮 P0-6：快照回滚（覆盖式导入）后失效全部引擎缓存。
    state.engine.invalidate_all();
    Ok(report)
}

