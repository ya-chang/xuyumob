//! T3A 桌面互通桥（M4）：桌面数据包预览 / 导入（快照+merge/overwrite）/ 导出为桌面格式。

use base64::Engine as _;
use serde::Serialize;
use tauri::State;
use xuyu_engine::backup::ImportReport;
use xuyu_engine::desktop::{self, DesktopPreview, DroppedFields};

use crate::state::AppState;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopExportResult {
    pub b64: String,
    pub file_name: String,
    pub saved_path: String,
    pub size_bytes: usize,
}

/// 桌面数据包预览：内容构成 + 丢字段清单（apiKey 等）。
#[tauri::command]
pub fn desktop_preview(b64: String) -> Result<DesktopPreviewView, String> {
    if b64.len() > 700 * 1024 * 1024 { return Err("桌面数据包过大".to_string()); }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("桌面数据包解码失败: {e}"))?;
    let p = desktop::preview_desktop(&bytes).map_err(|e| e.to_string())?;
    Ok(DesktopPreviewView::from(p))
}

/// 前端预览视图（与 BackupPreviewView 对齐字段命名，便于复用导入对话框）。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPreviewView {
    pub format: String,
    pub format_version: i64,
    pub app_version: String,
    pub schema_version: i64,
    pub created_at: i64,
    pub sections: Vec<String>,
    pub counts: std::collections::BTreeMap<String, usize>,
    pub image_files: usize,
    pub plugin_files: usize,
    pub providers_need_key: usize,
    pub needs_migration: bool,
    pub dropped: DroppedFields,
}

impl From<DesktopPreview> for DesktopPreviewView {
    fn from(p: DesktopPreview) -> Self {
        let mut counts = std::collections::BTreeMap::new();
        if p.character_count > 0 {
            counts.insert("friends".to_string(), p.character_count);
        }
        if p.message_count > 0 {
            counts.insert("messages".to_string(), p.message_count);
        }
        if p.memory_count > 0 {
            counts.insert("memories".to_string(), p.memory_count);
        }
        if p.moment_count > 0 {
            counts.insert("moments".to_string(), p.moment_count);
        }
        if p.provider_count > 0 {
            counts.insert("providers".to_string(), p.provider_count);
        }
        Self {
            format: "xuyu-desktop".to_string(),
            format_version: 1,
            app_version: "桌面版".to_string(),
            schema_version: 0,
            created_at: xuyu_engine::time::now_ms(),
            sections: vec!["desktop".to_string()],
            counts,
            image_files: 0,
            plugin_files: 0,
            providers_need_key: p.provider_count,
            needs_migration: false,
            dropped: p.dropped,
        }
    }
}

/// 导入桌面数据包（merge=同 id 覆盖/追加，overwrite=清空后导入；导入前自动快照）。
#[tauri::command]
pub async fn desktop_import(state: State<'_, AppState>, b64: String, mode: String) -> Result<ImportReport, String> {
    if b64.len() > 700 * 1024 * 1024 { return Err("桌面数据包过大".to_string()); }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("桌面数据包解码失败: {e}"))?;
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
    let db = crate::state::lock_recover(&state.db);
    let report = desktop::import_desktop(
        db.conn(),
        &state.data_dir,
        &bytes,
        import_mode,
        env!("CARGO_PKG_VERSION"),
    )
    .map_err(|e| e.to_string())?;
    drop(db);
    // M5 修复轮 P0-6：导入（merge/overwrite）直写库后失效记忆缓存，防旧记忆复活。
    state.engine.invalidate_all();
    Ok(report)
}

/// 导出为桌面版格式（zip；models.yaml 不含 apiKey）。
#[tauri::command]
pub fn desktop_export(state: State<'_, AppState>) -> Result<DesktopExportResult, String> {
    let db = crate::state::lock_recover(&state.db);
    let bytes = desktop::export_desktop(db.conn(), &state.data_dir, env!("CARGO_PKG_VERSION"))
        .map_err(|e| e.to_string())?;
    let name = format!("xuyu-desktop-{}.zip", xuyu_engine::time::now_ms());
    let dir = state.data_dir.join("exports");
    if std::fs::symlink_metadata(&dir)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err("导出目录是符号链接，已拒绝".to_string());
    }
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(&name);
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
    Ok(DesktopExportResult {
        b64: base64::engine::general_purpose::STANDARD.encode(&bytes),
        file_name: name,
        saved_path: path.to_string_lossy().to_string(),
        size_bytes: bytes.len(),
    })
}

