//! 系统栏 / 输入法 insets 桥：Android 的 WebView 不支持 env(safe-area-inset-*)，
//! 由 Kotlin 插件读取 systemBars / displayCutout / ime，Rust 交给前端写入 CSS 变量。

use serde::{Deserialize, Serialize};
use tauri::{plugin::TauriPlugin, Wry};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Insets {
    /// 状态栏 / 刘海（CSS px）
    pub top: f64,
    pub right: f64,
    /// 底部手势条 / 导航栏（CSS px）
    pub bottom: f64,
    pub left: f64,
    /// 输入法键盘高度（CSS px），键盘收起时为 0
    pub ime_bottom: f64,
    pub density: f64,
}

#[cfg(target_os = "android")]
static HANDLE: std::sync::OnceLock<tauri::plugin::PluginHandle<Wry>> = std::sync::OnceLock::new();

pub fn init() -> TauriPlugin<Wry> {
    tauri::plugin::Builder::new("xuyu-systemui")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                let handle =
                    _api.register_android_plugin("app.xuyu.mobile.systemui", "SystemUiPlugin")?;
                let _ = HANDLE.set(handle);
            }
            Ok(())
        })
        .build()
}

/// 查询当前系统栏与输入法 insets；非 Android（桌面 / 测试）返回全 0。
pub fn current_insets() -> Insets {
    #[cfg(target_os = "android")]
    {
        if let Some(handle) = HANDLE.get() {
            if let Ok(insets) = handle.run_mobile_plugin::<Insets>("getInsets", serde_json::json!({})) {
                return insets;
            }
        }
    }
    Insets::default()
}