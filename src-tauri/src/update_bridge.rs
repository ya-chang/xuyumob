//! 更新全链路桥（M4-C）：清单拉取 → 下载落盘 → SHA-256 校验 → Kotlin 签名校验 → FileProvider 真安装。
//!
//! 双校验分工：Rust 层哈希校验（update::download_apk_blocking）+
//! Kotlin 层签名比对（UpdatePlugin.verifySignatures / install 内强制）。

use serde::Serialize;
use tauri::{AppHandle, Manager, State, Wry};
use xuyu_engine::update::{self, UpdateManifest};

use crate::app_bridge::{call_plugin, UpdatePluginHandle};
use crate::state::AppState;

/// 清单源（M5）：GitHub raw 真源为唯一清单源。原 xuyu.lxi.be 镜像位长期未上线，
/// M5 明确弃用（见《发布流程》），不再作为清单源，避免死链等待超时。
const MANIFEST_URLS: &[&str] =
    &["https://raw.githubusercontent.com/ya-chang/xuyumob/main/docs/release/version.json"];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckView {
    pub manifest: UpdateManifest,
    pub is_newer: bool,
    pub current_version_code: i64,
}

/// 检查更新：拉清单 + 与当前 versionCode 比较（当前值由前端 appInfo 注入传参）。
#[tauri::command]
pub async fn update_check(current_version_code: i64) -> Result<UpdateCheckView, String> {
    let manifest = update::fetch_manifest(MANIFEST_URLS)
        .await
        .map_err(|e| e.to_string())?;
    let is_newer = manifest.version_code > current_version_code;
    Ok(UpdateCheckView {
        manifest,
        is_newer,
        current_version_code,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDownloadView {
    pub path: String,
    pub size_bytes: u64,
    pub sha256_ok: bool,
}

/// 下载 APK 到应用私有目录 updates/，SHA-256 与清单不符即拒（文件删除、不进入安装）。
#[tauri::command]
pub async fn update_download(
    state: State<'_, AppState>,
    apk_url: String,
    sha256: String,
) -> Result<UpdateDownloadView, String> {
    // 不只信前端传参：重新拉清单并要求 apk_url/sha256 与清单一致，
    // 防任意白名单域名文件被当更新包下载。
    let manifest = update::fetch_manifest(MANIFEST_URLS)
        .await
        .map_err(|e| e.to_string())?;
    if manifest.apk_url != apk_url || !manifest.sha256.eq_ignore_ascii_case(&sha256) {
        return Err("更新包与最新清单不一致，请重新检查更新".to_string());
    }
    let dir = state.data_dir.join("updates");
    let (path, size) = update::download_apk(&apk_url, &dir, &sha256)
        .await
        .map_err(|e| e.to_string())?;
    Ok(UpdateDownloadView {
        path: path.to_string_lossy().to_string(),
        size_bytes: size,
        sha256_ok: true,
    })
}

/// Rust 层强制：APK 必须位于 data_dir/updates/ 且扩展名 .apk
/// （旧实现只靠注释与 Kotlin 侧，桥层可传任意路径进安装器）。
fn validate_apk_path(state: &State<'_, AppState>, apk_path: &str) -> Result<String, String> {
    let updates = state.data_dir.join("updates");
    let canonical_dir = std::fs::canonicalize(&updates)
        .map_err(|_| "更新目录不存在，请先下载更新包".to_string())?;
    let canonical = std::fs::canonicalize(apk_path)
        .map_err(|_| "更新包文件不存在".to_string())?;
    if canonical.parent() != Some(canonical_dir.as_path()) {
        return Err("更新包路径非法（仅接受应用更新目录内的文件）".to_string());
    }
    if canonical
        .extension()
        .map(|e| !e.eq_ignore_ascii_case("apk"))
        .unwrap_or(true)
    {
        return Err("更新包必须是 .apk 文件".to_string());
    }
    Ok(canonical.to_string_lossy().to_string())
}

/// 安装前签名校验（Kotlin：APK 证书指纹 vs 当前包证书指纹，不一致拒绝）。
#[tauri::command]
pub fn update_verify_signature(
    app: AppHandle<Wry>,
    state: State<'_, AppState>,
    apk_path: String,
) -> Result<serde_json::Value, String> {
    let apk_path = validate_apk_path(&state, &apk_path)?;
    let plugins = app
        .try_state::<UpdatePluginHandle>()
        .ok_or_else(|| "更新插件未初始化".to_string())?;
    let handle = plugins
        .0
        .clone()
        .ok_or_else(|| "更新插件仅移动端可用".to_string())?;
    call_plugin(&handle, "verifySignatures", serde_json::json!({ "path": apk_path }))
}

/// FileProvider 真安装（系统安装器；仅接受应用私有目录 updates/ 下的 APK）。
#[tauri::command]
pub fn update_install(
    app: AppHandle<Wry>,
    state: State<'_, AppState>,
    apk_path: String,
) -> Result<serde_json::Value, String> {
    let apk_path = validate_apk_path(&state, &apk_path)?;
    let plugins = app
        .try_state::<UpdatePluginHandle>()
        .ok_or_else(|| "更新插件未初始化".to_string())?;
    let handle = plugins
        .0
        .clone()
        .ok_or_else(|| "更新插件仅移动端可用".to_string())?;
    call_plugin(
        &handle,
        "install",
        serde_json::json!({ "path": apk_path }),
    )
}
