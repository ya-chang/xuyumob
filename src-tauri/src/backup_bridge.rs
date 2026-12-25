//! P13 数据备份桥（M4）：导出/预览/导入/自动备份/快照回滚。
//! 全部本地零 Token；API Key 永不进备份（O4B）。

use base64::Engine as _;
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use xuyu_engine::backup::{self, BackupPreview, BackupSections, ImportMode, ImportReport};

use crate::state::AppState;

fn to_b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// 前端分享仍走 b64（旧契约）：包 ≤64MB 时读回编码兼容分享；
/// 超过则 b64 为空、只给 saved_path——大包全量读回正是本次流式改造要消掉的 OOM 点，
/// 前端见 b64 为空应提示已存路径而非调起分享（待前端同步）。
pub(crate) const B64_COMPAT_MAX: u64 = 64 * 1024 * 1024;

pub(crate) fn read_b64_bounded(path: &std::path::Path, size_bytes: u64) -> String {
    if size_bytes > B64_COMPAT_MAX {
        return String::new();
    }
    std::fs::read(path).map(|b| to_b64(&b)).unwrap_or_default()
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

/// 导出前扫描全量备份文本（不删改）：前端据此决定直出还是弹确认抽屉。
/// 只拦手动导出；自动备份/快照直调引擎 export_backup，不经此处。
#[tauri::command]
pub fn backup_scan(
    state: State<'_, AppState>,
    friends: bool,
    messages: bool,
    moments_images: bool,
    plugins: bool,
) -> Result<crate::m9_bridge::ExportScanReportView, String> {
    let sections = BackupSections {
        friends,
        messages,
        moments_images,
        plugins,
    };
    let db = crate::state::lock_recover(&state.db);
    let mut report = backup::scan_backup(db.conn(), &state.data_dir, &sections, false)
        .map_err(|e| e.to_string())?;
    report.finish();
    Ok(report.into())
}

/// 导出备份包（分项勾选 O1B）：流式直写 exports/ tmp 文件后 rename，
/// 包字节不进内存；进度经 "backup://export-progress" 事件推送（BackupProgress）。
/// M9⑩：password 非空 -> XUYUENC3 分块加密流；API Key 仍不进包。
#[tauri::command]
pub fn backup_export(
    app: AppHandle,
    state: State<'_, AppState>,
    friends: bool,
    messages: bool,
    moments_images: bool,
    plugins: bool,
    password: Option<String>,
    scan_confirmed: Option<bool>,
) -> Result<BackupExportResult, String> {
    let sections = BackupSections {
        friends,
        messages,
        moments_images,
        plugins,
    };
    // 导出前扫描兜底：只兜底没做预扫的旧调用方（前端预扫干净/已确认
    // 都传 true 消双扫）；gate 首命中即停拒绝，绝不静默删改原文。
    // 自动备份/快照不走本命令，不受影响。
    if !scan_confirmed.unwrap_or(false) {
        let db = crate::state::lock_recover(&state.db);
        let report = backup::scan_backup(db.conn(), &state.data_dir, &sections, true)
            .map_err(|e| e.to_string())?;
        if report.has_hits() {
            return Err(
                "导出前扫描发现疑似密钥或本机路径，已暂停导出：请在确认抽屉里核对（不会自动删改）"
                    .to_string(),
            );
        }
    }
    let pwd = password
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(|s| s.to_string());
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
    // 原子落盘：tmp create_new 流式写 + sync + rename，失败删 tmp 不留半截包，
    // 预置同名 symlink 不会被跟随写出。
    let tmp = dir.join(format!(".{name}.tmp"));
    // 清掉同名残留 tmp（remove_file 只删链接本身不跟随）；create_new 兜底防竞态跟随。
    let _ = std::fs::remove_file(&tmp);
    let mut on_progress = |p: &backup::BackupProgress| {
        let _ = app.emit("backup://export-progress", p);
    };
    let write_result = (|| -> Result<u64, String> {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| e.to_string())?;
        let db = crate::state::lock_recover(&state.db);
        let stats = match pwd.as_deref() {
            Some(pwd) => backup::export_backup_encrypted_to_writer(
                db.conn(),
                &state.data_dir,
                &sections,
                env!("CARGO_PKG_VERSION"),
                pwd,
                &mut f,
                Some(&mut on_progress),
            ),
            None => backup::export_backup_to_writer(
                db.conn(),
                &state.data_dir,
                &sections,
                env!("CARGO_PKG_VERSION"),
                &mut f,
                Some(&mut on_progress),
            ),
        }
        .map_err(|e| e.to_string())?;
        drop(db);
        f.sync_all().map_err(|e| e.to_string())?;
        Ok(stats.bytes_written)
    })();
    let size_bytes = match write_result {
        Ok(n) => n,
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            return Err(e);
        }
    };
    std::fs::rename(&tmp, &path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })?;
    Ok(BackupExportResult {
        b64: read_b64_bounded(&path, size_bytes),
        file_name: name,
        saved_path: path.to_string_lossy().to_string(),
        size_bytes: size_bytes as usize,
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
    app: AppHandle,
    state: State<'_, AppState>,
    max_copies: i64,
    interval_days: i64,
) -> Result<Option<String>, String> {
    let db = crate::state::lock_recover(&state.db);
    let mut on_progress = |p: &backup::BackupProgress| {
        let _ = app.emit("backup://export-progress", p);
    };
    backup::auto_backup_with_progress(
        db.conn(),
        &state.data_dir,
        max_copies.clamp(1, 100) as usize,
        interval_days.clamp(0, 3650),
        env!("CARGO_PKG_VERSION"),
        Some(&mut on_progress),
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
    // 快照可达 GB 级：文件版流式导入，不整文件读内存
    state
        .data_epoch
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    crate::chat_bridge::cancel_all_jobs(&state);
    let _gen_guard = state.gen_lock.lock().await;
    let db = crate::state::lock_recover(&state.db);
    let report = backup::import_backup_file(
        db.conn(),
        &state.data_dir,
        &path,
        None,
        ImportMode::Overwrite,
        env!("CARGO_PKG_VERSION"),
    )
    .map_err(|e| e.to_string())?;
    drop(db);
    // M5 修复轮 P0-6：快照回滚（覆盖式导入）后失效全部引擎缓存。
    state.engine.invalidate_all();
    Ok(report)
}


// ---------------------------------------------------------------------------
// 流式导入分片上传（>1GB 包）：前端按 4MiB 切片 b64 逐块追加到
// data_dir/import-uploads/<id>.part，预览/导入走引擎文件版流式路径，
// 包字节与行集都不全量进内存（旧 b64 整包路径保留兼容小包/桌面包）。
// ---------------------------------------------------------------------------

const UPLOAD_CHUNK_B64_MAX: usize = 12 * 1024 * 1024;
const UPLOAD_TOTAL_MAX: u64 = 32 * 1024 * 1024 * 1024;

fn upload_dir(state: &AppState) -> std::path::PathBuf {
    state.data_dir.join("import-uploads")
}

pub(crate) fn upload_path(state: &AppState, upload_id: &str) -> Result<std::path::PathBuf, String> {
    // id 形态 upload-<ms>-<hex>，白名单校验防路径穿越
    let ok = upload_id.starts_with("upload-")
        && upload_id.len() <= 64
        && upload_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-');
    if !ok {
        return Err("上传 id 非法".to_string());
    }
    Ok(upload_dir(state).join(format!("{upload_id}.part")))
}

/// 清理超过 24h 的残留分片（上次导入中断/放弃预览留下的）。
fn prune_stale_uploads(dir: &std::path::Path) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let cutoff = std::time::SystemTime::now() - std::time::Duration::from_secs(24 * 3600);
    for entry in rd.filter_map(|e| e.ok()) {
        let p = entry.path();
        if p.extension().map(|e| e == "part").unwrap_or(false)
            && entry
                .metadata()
                .and_then(|m| m.modified())
                .map(|t| t < cutoff)
                .unwrap_or(false)
        {
            let _ = std::fs::remove_file(&p);
        }
    }
}

/// 开始分片上传：建空 .part 文件返回 uploadId。
#[tauri::command]
pub fn backup_upload_begin(state: State<'_, AppState>) -> Result<String, String> {
    let dir = upload_dir(&state);
    if std::fs::symlink_metadata(&dir)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err("上传目录是符号链接，已拒绝".to_string());
    }
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    prune_stale_uploads(&dir);
    // id 只需本地唯一（白名单校验 + create_new 兜底），不引入随机依赖
    static UPLOAD_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = UPLOAD_SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let id = format!(
        "upload-{}-{:x}{:x}",
        crate_xuyu_time_ms(),
        std::process::id(),
        seq
    );
    let path = upload_path(&state, &id)?;
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|e| e.to_string())?;
    Ok(id)
}

/// 追加一片（b64，单片解码后 ≤8MiB）；返回累计字节数。
#[tauri::command]
pub fn backup_upload_chunk(
    state: State<'_, AppState>,
    upload_id: String,
    b64: String,
) -> Result<u64, String> {
    if b64.len() > UPLOAD_CHUNK_B64_MAX {
        return Err("上传分片过大".to_string());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("上传分片解码失败: {e}"))?;
    let path = upload_path(&state, &upload_id)?;
    if std::fs::symlink_metadata(&path)
        .map(|m| m.file_type().is_symlink() || !m.is_file())
        .unwrap_or(true)
    {
        return Err("上传不存在或已失效，请重新选择文件".to_string());
    }
    let current = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    if current + bytes.len() as u64 > UPLOAD_TOTAL_MAX {
        let _ = std::fs::remove_file(&path);
        return Err("备份包过大（上限 32GB），已取消".to_string());
    }
    use std::io::Write as _;
    let mut f = std::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .map_err(|e| e.to_string())?;
    f.write_all(&bytes).map_err(|e| e.to_string())?;
    Ok(current + bytes.len() as u64)
}

/// 放弃上传（取消预览/换文件时清 .part）。
#[tauri::command]
pub fn backup_upload_abort(state: State<'_, AppState>, upload_id: String) -> Result<(), String> {
    let path = upload_path(&state, &upload_id)?;
    let _ = std::fs::remove_file(&path);
    Ok(())
}

/// 分片上传版预览：流式计数+哈希校验；文件保留供随后导入。
#[tauri::command]
pub fn backup_preview_upload(
    state: State<'_, AppState>,
    upload_id: String,
    password: Option<String>,
) -> Result<BackupPreview, String> {
    let path = upload_path(&state, &upload_id)?;
    if !path.is_file() {
        return Err("上传不存在或已失效，请重新选择文件".to_string());
    }
    backup::preview_backup_file(&path, password.as_deref(), &state.data_dir)
        .map_err(|e| e.to_string())
}

/// 分片上传版导入：流式落库 + "backup://import-progress" 进度事件；
/// 成功后删 .part，失败保留（可改密码/模式重试，前端放弃时 abort）。
#[tauri::command]
pub async fn backup_import_upload(
    app: AppHandle,
    state: State<'_, AppState>,
    upload_id: String,
    mode: String,
    password: Option<String>,
) -> Result<ImportReport, String> {
    let path = upload_path(&state, &upload_id)?;
    if !path.is_file() {
        return Err("上传不存在或已失效，请重新选择文件".to_string());
    }
    let import_mode = match mode.as_str() {
        "merge" => ImportMode::Merge,
        "overwrite" => ImportMode::Overwrite,
        other => return Err(format!("不支持的导入模式：{other}")),
    };
    state
        .data_epoch
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    crate::chat_bridge::cancel_all_jobs(&state);
    let _gen_guard = state.gen_lock.lock().await;
    let mut on_progress = |p: &backup::BackupProgress| {
        let _ = app.emit("backup://import-progress", p);
    };
    let report = {
        let db = crate::state::lock_recover(&state.db);
        backup::import_backup_file_with_progress(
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
