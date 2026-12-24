//! P11 插件中心桥（M3）：插件包安装/校验/卸载、主题/提示词/表情资产读取、
//! 官方市场 registry 三源降级、下载 SHA-256 校验拒绝。
//! 网络与哈希实现放在 xuyu-engine（reqwest/sha2 已在引擎侧），桥层只做编排。

use base64::Engine as _;
use serde::Serialize;
use tauri::State;
use xuyu_engine::plugin::{InstalledPlugin, PluginInspect, PluginManifest};

use crate::state::AppState;

pub(crate) fn root_of(state: &AppState) -> std::path::PathBuf {
    state.data_dir.join("plugins")
}

#[tauri::command]
pub fn plugin_install(
    state: State<'_, AppState>,
    b64: String,
    auto: Option<bool>,
) -> Result<PluginManifest, String> {
    // 解码前预检：插件包上限 50MB，base64 约 67MB（防超大串先耗内存再被拒）。
    if b64.len() > 70 * 1024 * 1024 {
        return Err("插件包过大（上限 50MB）".to_string());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("插件包解码失败: {e}"))?;
    let root = root_of(&state);
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let db = crate::state::lock_recover(&state.db);
    // auto=true 为自动/批量更新通道：引擎侧按信任分级拦截非 official；
    // 手动逐包安装/更新不传或传 false。
    xuyu_engine::plugin::install_governed(
        db.conn(),
        &root,
        &bytes,
        auto.unwrap_or(false),
        xuyu_engine::plugin::OFFICIAL_SIGNATURE_PINS,
    )
    .map_err(|e| e.to_string())
}

/// M4 审计③：本地导入先解析 manifest（含权限声明）展示，用户确认后才 install。
#[tauri::command]
pub fn plugin_inspect(b64: String) -> Result<PluginInspect, String> {
    if b64.len() > 70 * 1024 * 1024 {
        return Err("插件包过大（上限 50MB）".to_string());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("插件包解码失败: {e}"))?;
    // 含信任分级/受限面，本地导入确认前先明示（自声明不提升等级）。
    xuyu_engine::plugin::inspect_package(&bytes).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn plugin_uninstall(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let root = root_of(&state);
    let db = crate::state::lock_recover(&state.db);
    xuyu_engine::plugin::uninstall(db.conn(), &root, &id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn plugin_list(state: State<'_, AppState>) -> Result<Vec<InstalledPlugin>, String> {
    let db = crate::state::lock_recover(&state.db);
    xuyu_engine::plugin::list_installed(db.conn(), &root_of(&state)).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn plugin_set_enabled(state: State<'_, AppState>, id: String, enabled: bool) -> Result<(), String> {
    let db = crate::state::lock_recover(&state.db);
    xuyu_engine::plugin::set_enabled(db.conn(), &id, enabled).map_err(|e| e.to_string())
}

/// 资产消费守卫：只读 DB 已登记、已启用、类型匹配且（带签名时）验签通过的插件。
/// 防按任意 id 直读插件目录（含未登记残留/被篡改包）注入主题/提示词/表情。
fn guard_asset(state: &AppState, id: &str, kind: &str) -> Result<InstalledPlugin, String> {
    let db = crate::state::lock_recover(&state.db);
    let installed = xuyu_engine::plugin::list_installed(db.conn(), &root_of(state))
        .map_err(|e| e.to_string())?;
    let hit = installed
        .iter()
        .find(|p| p.manifest.id == id)
        .ok_or_else(|| "插件未安装".to_string())?;
    if !hit.enabled {
        return Err("插件未启用".to_string());
    }
    if hit.manifest.kind != kind {
        return Err("插件类型不匹配".to_string());
    }
    if !hit.manifest.signature.is_empty() && !hit.verified {
        return Err("插件签名校验失败，已拒绝加载".to_string());
    }
    Ok(hit.clone())
}

#[tauri::command]
pub fn plugin_emoji_images(state: State<'_, AppState>, id: String) -> Result<Vec<(String, String)>, String> {
    guard_asset(&state, &id, "emoji")?;
    xuyu_engine::plugin::emoji_images(&root_of(&state), &id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn plugin_prompt_entries(
    state: State<'_, AppState>,
    id: String,
) -> Result<Vec<(String, String)>, String> {
    guard_asset(&state, &id, "prompt")?;
    xuyu_engine::plugin::prompt_entries(&root_of(&state), &id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn plugin_theme_variables(
    state: State<'_, AppState>,
    id: String,
    variant: Option<String>,
) -> Result<serde_json::Value, String> {
    let hit = guard_asset(&state, &id, "theme")?;
    // 以 DB 登记 manifest 复核落盘 manifest（签名不覆盖 manifest 本身，
    // 改 variants 指向/字色在此拦截），引擎内再验内容签名。
    xuyu_engine::plugin::theme_variables_variant_checked(
        &root_of(&state),
        &id,
        variant.as_deref(),
        Some(&hit.manifest),
    )
    .map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryResult {
    /// 实际成功的源（三源降级后）。
    pub source_url: String,
    pub items: serde_json::Value,
}

/// registry 三源降级：按顺序请求，首个 200 且 JSON 合法的源胜出；全部失败报错
/// （前端用缓存兜底并展示重试，不白屏）。
#[tauri::command]
pub async fn plugin_registry_fetch(urls: Vec<String>) -> Result<RegistryResult, String> {
    let (source_url, items) = xuyu_engine::plugin::fetch_registry(&urls).await.map_err(|e| e.to_string())?;
    Ok(RegistryResult { source_url, items })
}

/// 市场下载：返回字节；SHA-256 与清单不一致直接拒绝（不落盘、不安装）。
#[tauri::command]
pub async fn plugin_download(url: String, expect_sha256: String) -> Result<String, String> {
    let bytes = xuyu_engine::plugin::download_verified(&url, &expect_sha256)
        .await
        .map_err(|e| e.to_string())?;
    Ok(base64::engine::general_purpose::STANDARD.encode(&bytes))
}

#[tauri::command]
pub fn message_send_emoji(
    state: State<'_, AppState>,
    friend_id: String,
    data_url: String,
) -> Result<String, String> {
    let ok_mime = ["data:image/png;base64,", "data:image/jpeg;base64,", "data:image/webp;base64,", "data:image/gif;base64,"]
        .iter()
        .any(|p| data_url.starts_with(p));
    if !ok_mime {
        return Err("表情内容必须是 PNG/JPEG/WebP/GIF 图片 data URL".to_string());
    }
    if data_url.len() > 8 * 1024 * 1024 {
        return Err("表情图片过大（上限 8MB）".to_string());
    }
    let db = crate::state::lock_recover(&state.db);
    let conn = db.conn();
    let conv = xuyu_engine::db::chat_ops::ensure_conversation(conn, &friend_id).map_err(|e| e.to_string())?;
    let id = xuyu_engine::time::new_id();
    let now = xuyu_engine::time::now_ms();
    xuyu_engine::db::chat_ops::insert_raw_message(conn, &id, &friend_id, &conv, "user", "emoji", &data_url, now)
        .map_err(|e| e.to_string())?;
    xuyu_engine::db::social_ops::conversation_touch(conn, &friend_id, "user", "[表情]", "done", now, false)
        .map_err(|e| format!("表情已保存，但会话摘要更新失败: {e}"))?;
    Ok(id)
}
