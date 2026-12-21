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

fn dir_size(path: &std::path::Path) -> u64 {
    let mut total = 0u64;
    if let Ok(rd) = std::fs::read_dir(path) {
        for entry in rd.filter_map(|e| e.ok()) {
            let p = entry.path();
            if p.is_dir() {
                total += dir_size(&p);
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
    let db = state.db.lock().map_err(|_| "数据库状态锁异常".to_string())?;
    let conn = db.conn();
    let count = |sql: &str| -> i64 {
        conn.query_row(sql, [], |r| r.get(0)).unwrap_or(0)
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
    let db_bytes = std::fs::metadata(state.data_dir.join("xuyu.db"))
        .map(|m| m.len())
        .or_else(|_| std::fs::metadata(state.data_dir.join("xuyumob.db")).map(|m| m.len()))
        .unwrap_or(0);
    let total = db_bytes
        + dir_size(&state.data_dir.join("moments"))
        + dir_size(&state.data_dir.join("plugins"))
        + dir_size(&state.data_dir.join("chat-bg"));
    Ok(BackupStats {
        friend_count: count("SELECT count(*) FROM friends WHERE deleted_at IS NULL"),
        message_count: count("SELECT count(*) FROM messages WHERE deleted_at IS NULL"),
        moment_count: count("SELECT count(*) FROM moments WHERE deleted_at IS NULL"),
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
    let db = state.db.lock().map_err(|_| "数据库状态锁异常".to_string())?;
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
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(&name);
    std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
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
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("备份包解码失败: {e}"))?;
    backup::preview_backup_with_password(&bytes, password.as_deref()).map_err(|e| e.to_string())
}

/// 导入（O3A 冲突二选一：merge | overwrite）：自动快照 + 校验失败不动数据。
/// M9⑩：加密包传 password 解密导入。
#[tauri::command]
pub fn backup_import(
    state: State<'_, AppState>,
    b64: String,
    mode: String,
    password: Option<String>,
) -> Result<ImportReport, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("备份包解码失败: {e}"))?;
    let import_mode = if mode == "overwrite" {
        ImportMode::Overwrite
    } else {
        ImportMode::Merge
    };
    let db = state.db.lock().map_err(|_| "数据库状态锁异常".to_string())?;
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
    state.engine.memory.invalidate_all();
    Ok(report)
}

/// 自动备份（O5A）：本地保留最近 max_copies 份、interval_days 天一次、不上传。
#[tauri::command]
pub fn backup_auto_run(
    state: State<'_, AppState>,
    max_copies: i64,
    interval_days: i64,
) -> Result<Option<String>, String> {
    let db = state.db.lock().map_err(|_| "数据库状态锁异常".to_string())?;
    backup::auto_backup(
        db.conn(),
        &state.data_dir,
        max_copies.max(1) as usize,
        interval_days,
        env!("CARGO_PKG_VERSION"),
    )
    .map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotItem {
    pub name: String,
    pub at_ms: i64,
    pub size_bytes: u64,
}

/// 快照列表（导入前自动快照 + 手动快照），供回滚选择。
#[tauri::command]
pub fn backup_snapshot_list(state: State<'_, AppState>) -> Result<Vec<SnapshotItem>, String> {
    let dir = state.data_dir.join("snapshots");
    let mut out = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for entry in rd.filter_map(|e| e.ok()) {
            let p = entry.path();
            if p.extension().map(|x| x == "zip").unwrap_or(false) {
                let name = p.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
                let at: i64 = name
                    .trim_start_matches("snapshot-")
                    .trim_end_matches(".xuyu-backup.zip")
                    .parse()
                    .unwrap_or(0);
                let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                out.push(SnapshotItem {
                    name,
                    at_ms: at,
                    size_bytes: size,
                });
            }
        }
    }
    out.sort_by(|a, b| b.at_ms.cmp(&a.at_ms));
    Ok(out)
}

/// 回滚到指定快照（覆盖式导入快照包；快照名白名单校验防路径穿越）。
#[tauri::command]
pub fn backup_rollback(state: State<'_, AppState>, snapshot_name: String) -> Result<ImportReport, String> {
    if snapshot_name.contains("..")
        || snapshot_name.contains('/')
        || snapshot_name.contains('\\')
        || !snapshot_name.starts_with("snapshot-")
        || !snapshot_name.ends_with(".xuyu-backup.zip")
    {
        return Err("快照名非法".to_string());
    }
    let path = state.data_dir.join("snapshots").join(&snapshot_name);
    let bytes = std::fs::read(&path).map_err(|e| format!("快照读取失败: {e}"))?;
    let db = state.db.lock().map_err(|_| "数据库状态锁异常".to_string())?;
    let report = backup::import_backup(
        db.conn(),
        &state.data_dir,
        &bytes,
        ImportMode::Overwrite,
        env!("CARGO_PKG_VERSION"),
    )
    .map_err(|e| e.to_string())?;
    drop(db);
    // M5 修复轮 P0-6：快照回滚（覆盖式导入）后失效记忆缓存。
    state.engine.memory.invalidate_all();
    Ok(report)
}

