use std::path::Path;

use serde::Serialize;
use tauri::State;
use xuyu_engine::keystore::{status_of, validate_key_ref, SecretStatus};

use crate::keystore_bridge;
use crate::state::{append_log, AppState};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub version: String,
    pub version_code: u32,
    pub data_format_version: String,
    pub schema_version: i64,
    pub platform: String,
    pub keystore_backend: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbStatus {
    pub schema_version: i64,
    pub table_count: usize,
    pub business_table_count: usize,
    pub fts_enabled: bool,
    pub journal_mode: String,
    pub db_bytes: u64,
    /// M5 修复轮 P1-24：坏库自愈说明（None=正常；Some=已重建空库需从备份恢复）。
    pub recovery: Option<String>,
}

/// 应用版本与数据版本信息（关于页 / 诊断用）。
#[tauri::command]
pub fn app_info(state: State<'_, AppState>) -> Result<AppInfo, String> {
    let db = crate::state::lock_recover(&state.db);
    let schema_version = db.schema_version().map_err(|e| e.to_string())?;
    let data_format_version = db
        .get_meta("data_format_version")
        .map_err(|e| e.to_string())?
        .unwrap_or_else(|| "0".to_string());
    let backend = keystore_bridge::backend().map(|b| b.backend_name().to_string())?;
    Ok(AppInfo {
        version: env!("CARGO_PKG_VERSION").to_string(),
        version_code: env!("XUYU_VERSION_CODE").parse::<u32>().unwrap_or(0),
        data_format_version,
        schema_version,
        platform: std::env::consts::OS.to_string(),
        keystore_backend: backend,
    })
}

/// M4 审计④ P10：状态栏/导航栏图标明暗随深色。
#[tauri::command]
pub fn system_set_appearance(dark: bool) -> Result<(), String> {
    crate::system_ui_bridge::set_appearance(dark)
}

fn theme_bg_key(friend_id: Option<String>) -> Result<String, String> {
    let key = friend_id
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty())
        .unwrap_or_else(|| "global".to_string());
    if key.len() > 128
        || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("背景图归属标识非法".to_string());
    }
    Ok(key)
}

/// M4 审计④ P10：聊天背景落文件存储（localStorage data URL 会静默失败）。
/// 写入 data_dir/chat-bg/<key>.img（临时文件+rename 原子写），返回绝对路径。
#[tauri::command]
pub fn theme_bg_save(
    state: State<'_, AppState>,
    friend_id: Option<String>,
    b64: String,
) -> Result<String, String> {
    use base64::Engine;
    let clean = b64.strip_prefix("data:").and_then(|s| s.split_once(',').map(|(_, b)| b)).unwrap_or(&b64);
    if clean.len() > 12_000_000 {
        return Err("背景图过大（超过 12MB 编码上限），请换更小的图".to_string());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(clean)
        .map_err(|e| format!("背景图编码无效: {e}"))?;
    if bytes.is_empty() {
        return Err("背景图内容为空".to_string());
    }
    // 内容魔数校验：只收 JPEG/PNG/WebP/GIF（扩展名 .img 不代表是图片）。
    let is_image = bytes.starts_with(&[0xFF, 0xD8, 0xFF])
        || bytes.starts_with(&[0x89, b'P', b'N', b'G'])
        || bytes.starts_with(b"GIF8")
        || (bytes.len() > 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP");
    if !is_image {
        return Err("背景图格式不支持（仅 JPG/PNG/WebP/GIF）".to_string());
    }
    let key = theme_bg_key(friend_id)?;
    let dir = state.data_dir.join("chat-bg");
    std::fs::create_dir_all(&dir).map_err(|e| format!("背景目录创建失败: {e}"))?;
    let path = dir.join(format!("{key}.img"));
    let tmp = dir.join(format!("{key}.img.tmp"));
    std::fs::write(&tmp, &bytes).map_err(|e| format!("背景图写入失败: {e}"))?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("背景图落盘失败: {e}"))?;
    Ok(path.to_string_lossy().to_string())
}

/// 删除聊天背景文件（清空背景）。
#[tauri::command]
pub fn theme_bg_remove(state: State<'_, AppState>, friend_id: Option<String>) -> Result<(), String> {
    let key = theme_bg_key(friend_id)?;
    let path = state.data_dir.join("chat-bg").join(format!("{key}.img"));
    let _ = std::fs::remove_file(path);
    Ok(())
}

/// M5 修复轮 P1-29：聊天背景改 data URL 回读（asset 协议保持禁用，缩小攻击面）。
/// 仅读取 chat-bg/ 内按键名寻址的文件，不做任意路径读取。
#[tauri::command]
pub fn theme_bg_load(
    state: State<'_, AppState>,
    friend_id: Option<String>,
) -> Result<Option<String>, String> {
    use base64::Engine;
    let key = theme_bg_key(friend_id)?;
    let path = state.data_dir.join("chat-bg").join(format!("{key}.img"));
    let bytes = match std::fs::read(&path) {
        Ok(b) => b,
        Err(_) => return Ok(None),
    };
    if bytes.len() > 12_000_000 {
        return Err("背景图文件异常过大".to_string());
    }
    Ok(Some(format!(
        "data:image/jpeg;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    )))
}

/// 数据库地基自检：表数量、FTS 是否就绪、日志模式与文件大小（不返回任何业务数据）。
#[tauri::command]
pub fn db_status(state: State<'_, AppState>) -> Result<DbStatus, String> {
    let db = crate::state::lock_recover(&state.db);
    let conn = db.conn();
    let schema_version = db.schema_version().map_err(|e| e.to_string())?;
    let table_count: i64 = conn
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let business_table_count: i64 = conn
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
               AND name NOT LIKE '%_fts%' AND name NOT LIKE 'schema_%'",
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let fts_enabled = conn
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name IN ('messages_fts', 'friends_fts')",
            [],
            |r| r.get::<_, i64>(0),
        )
        .map_err(|e| e.to_string())?
        == 2;
    let journal_mode: String = conn
        .query_row("PRAGMA journal_mode", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    let db_bytes = std::fs::metadata(&state.db_path).map(|m| m.len()).unwrap_or(0);
    Ok(DbStatus {
        schema_version,
        table_count: table_count as usize,
        business_table_count: business_table_count as usize,
        fts_enabled,
        journal_mode,
        db_bytes,
        recovery: state.db_recovery.clone(),
    })
}

/// Keystore 存：前端提交明文 Key → Rust 交给 Keystore 后端加密保管；只回掩码状态。
#[tauri::command]
pub fn keystore_store(
    state: State<'_, AppState>,
    key_ref: String,
    secret: String,
) -> Result<SecretStatus, String> {
    validate_key_ref(&key_ref).map_err(|e| e.to_string())?;
    // 命名空间限制：只允许 provider:<id>，防任意 ref 覆盖其他用途的密钥。
    let ns_ok = key_ref
        .strip_prefix("provider:")
        .map(|id| {
            !id.is_empty()
                && id.len() <= 128
                && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        })
        .unwrap_or(false);
    if !ns_ok {
        return Err("key_ref 命名空间非法（仅 provider:<id>）".to_string());
    }
    if secret.len() > 8192 {
        return Err("API Key 过长".to_string());
    }
    let backend = keystore_bridge::backend()?;
    backend.put(&key_ref, &secret).map_err(|e| e.to_string())?;
    let status = status_of(backend.as_ref(), &key_ref).map_err(|e| e.to_string())?;
    // 日志只记 key_ref 与掩码，不碰明文；同时走一遍脱敏兜底
    state.log(
        "INFO",
        &format!(
            "keystore store key_ref={} masked={} backend={}",
            status.key_ref,
            status.masked.as_deref().unwrap_or(""),
            status.backend
        ),
    );
    Ok(status)
}

/// Keystore 取：只返回是否存在与掩码，明文永不离开 Rust 层。
#[tauri::command]
pub fn keystore_get(key_ref: String) -> Result<SecretStatus, String> {
    validate_key_ref(&key_ref).map_err(|e| e.to_string())?;
    let backend = keystore_bridge::backend()?;
    status_of(backend.as_ref(), &key_ref).map_err(|e| e.to_string())
}

/// Keystore 删：删除后返回已不存在的状态。
#[tauri::command]
pub fn keystore_delete(
    state: State<'_, AppState>,
    key_ref: String,
) -> Result<SecretStatus, String> {
    validate_key_ref(&key_ref).map_err(|e| e.to_string())?;
    let backend = keystore_bridge::backend()?;
    let removed = backend.delete(&key_ref).map_err(|e| e.to_string())?;
    let status = status_of(backend.as_ref(), &key_ref).map_err(|e| e.to_string())?;
    state.log(
        "INFO",
        &format!("keystore delete key_ref={key_ref} removed={removed}"),
    );
    Ok(status)
}

/// Android 系统栏 / 输入法 insets（CSS px）；桌面返回全 0。
#[tauri::command]
pub fn system_insets() -> crate::system_ui_bridge::Insets {
    crate::system_ui_bridge::current_insets()
}

/// 写一条诊断日志（自动脱敏形似 Key 的长串）；不自动上传，只落本地。
#[tauri::command]
pub fn log_line(state: State<'_, AppState>, level: String, message: String) -> Result<(), String> {
    let level = match level.to_ascii_uppercase().as_str() {
        "WARN" => "WARN",
        "ERROR" => "ERROR",
        _ => "INFO",
    };
    let message: String = message.chars().take(8192).collect();
    append_log(Path::new(&state.log_dir), level, &message).map_err(|e| e.to_string())
}

/// 读取最近 N 行本地日志（诊断导出用；日志写入时已脱敏，不含 Key/聊天内容）。
#[tauri::command]
pub fn log_tail(state: State<'_, AppState>, max_lines: usize) -> Result<String, String> {
    let path = Path::new(&state.log_dir).join("app.log");
    let content = std::fs::read_to_string(&path).unwrap_or_default();
    let lines: Vec<&str> = content.lines().collect();
    let start = lines.len().saturating_sub(max_lines.min(200));
    Ok(lines[start..].join("\n"))
}