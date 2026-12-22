//! M4 审计① P1：应用锁（BiometricPrompt 真锁）与系统通知的移动端桥。
//! - Android：注册 Kotlin `LockPlugin` / `NotifyPlugin`，命令转发到插件；
//! - 桌面/测试：no-op 安全降级（锁配置由 settings 表持久化，此处只做镜像同步）。
use serde_json::{json, Value};
use tauri::{plugin::PluginHandle, AppHandle, Manager, Wry};

/// 三个 Android 插件各自独立的 Rust 插件名（关键修复）：
/// Tauri Kotlin 侧 PluginManager 以 Rust 插件名为键存插件（plugins[name] = handle），
/// 旧实现把 Lock/Notify/Update 三个插件注册在同一个 "xuyu-app" 名下，后注册的
/// UpdatePlugin 覆盖前两者，setConfig/auth/notify 等命令全部落到 UpdatePlugin 上，
/// 真机报 "No command setConfig found for plugin app.xuyu.mobile.update.UpdatePlugin"，
/// 应用锁与通知从未真正生效。现拆为三个独立插件，各占一个名字。
pub struct LockPluginHandle(pub Option<PluginHandle<Wry>>);
pub struct NotifyPluginHandle(pub Option<PluginHandle<Wry>>);
pub struct UpdatePluginHandle(pub Option<PluginHandle<Wry>>);

macro_rules! android_plugin {
    ($name:literal, $pkg:literal, $class:literal, $state:ident) => {
        tauri::plugin::Builder::new($name)
            .setup(|app, api| {
                #[cfg(target_os = "android")]
                {
                    let handle = api.register_android_plugin($pkg, $class)?;
                    app.manage($state(Some(handle)));
                }
                #[cfg(not(target_os = "android"))]
                {
                    let _ = api;
                    app.manage($state(None));
                }
                Ok(())
            })
            .build()
    };
}

pub fn init_lock() -> tauri::plugin::TauriPlugin<Wry> {
    android_plugin!("xuyu-lock", "app.xuyu.mobile.applock", "LockPlugin", LockPluginHandle)
}

pub fn init_notify() -> tauri::plugin::TauriPlugin<Wry> {
    android_plugin!("xuyu-notify", "app.xuyu.mobile.notify", "NotifyPlugin", NotifyPluginHandle)
}

pub fn init_update() -> tauri::plugin::TauriPlugin<Wry> {
    android_plugin!("xuyu-update", "app.xuyu.mobile.update", "UpdatePlugin", UpdatePluginHandle)
}

/// 插件命令转发：run_mobile_plugin 仅在移动端 target 可用（Windows host 交叉编译校验友好）。
#[cfg(target_os = "android")]
pub fn call_plugin(
    handle: &PluginHandle<Wry>,
    command: &str,
    payload: Value,
) -> Result<Value, String> {
    handle
        .run_mobile_plugin(command, payload)
        .map_err(|e| e.to_string())
}

#[cfg(not(target_os = "android"))]
pub fn call_plugin(
    _handle: &PluginHandle<Wry>,
    command: &str,
    _payload: Value,
) -> Result<Value, String> {
    Err(format!("命令 {command} 仅移动端支持"))
}

fn lock_handle(app: &AppHandle<Wry>) -> Result<Option<PluginHandle<Wry>>, String> {
    app.try_state::<LockPluginHandle>()
        .map(|s| s.0.clone())
        .ok_or_else(|| "应用锁插件未初始化".to_string())
}

fn notify_handle(app: &AppHandle<Wry>) -> Result<Option<PluginHandle<Wry>>, String> {
    app.try_state::<NotifyPluginHandle>()
        .map(|s| s.0.clone())
        .ok_or_else(|| "通知插件未初始化".to_string())
}

/// 应用锁配置镜像到 Kotlin 侧（enabled + timing 三档），供冷启动/离开后自动锁使用。
#[tauri::command]
pub fn app_lock_set_config(
    app: AppHandle<Wry>,
    enabled: bool,
    timing: String,
) -> Result<Value, String> {
    // 定版三档：immediate / 1m / 5m（离开后锁定时机）；旧 cold/background 迁移为 immediate。
    let timing = match timing.as_str() {
        "1m" => "1m",
        "5m" => "5m",
        _ => "immediate",
    };
    if let Some(handle) = lock_handle(&app)? {
        return call_plugin(
            &handle,
            "setConfig",
            json!({ "enabled": enabled, "timing": timing }),
        );
    }
    Ok(json!({ "ok": true, "enabled": enabled, "timing": timing }))
}

/// 应用锁验证（生物识别 / 设备凭据）。桌面无系统凭据，直接放行并明示。
#[tauri::command]
pub async fn app_lock_auth(app: AppHandle<Wry>, reason: Option<String>) -> Result<Value, String> {
    if let Some(handle) = lock_handle(&app)? {
        return call_plugin(
            &handle,
            "auth",
            json!({ "reason": reason.unwrap_or_else(|| "验证身份以解锁絮语".to_string()) }),
        );
    }
    Ok(json!({ "ok": true, "backend": "desktop-noop" }))
}

/// 发一条系统通知（需 POST_NOTIFICATIONS）。sound/vibrate 由前端按
/// notifySound && soundChoice!=="silent" 与 notify.vibrate 传入，Kotlin
/// 按四组合选渠道；旧调用方未传时默认 true（保持旧行为）。
#[tauri::command]
pub fn app_notify_post(
    app: AppHandle<Wry>,
    title: String,
    body: String,
    sound: Option<bool>,
    vibrate: Option<bool>,
) -> Result<Value, String> {
    if let Some(handle) = notify_handle(&app)? {
        return call_plugin(
            &handle,
            "notify",
            json!({
                "title": title,
                "body": body,
                "tag": "xuyu",
                "sound": sound.unwrap_or(true),
                "vibrate": vibrate.unwrap_or(true),
            }),
        );
    }
    Ok(json!({ "sent": false, "reason": "unsupported" }))
}

/// 清空全部数据后同步重置应用锁/通知的 Kotlin prefs（settings 表已清空，
/// 镜像不清会留「库里无锁、系统仍锁/通知权限标记残留」的不一致）。
/// 专用重置路径：不注册为 Tauri 命令、前端不可直调，仅 data_wipe_all 在
/// 全量数据已删除后调用——此时关锁不构成绕过（受保护数据已不存在），
/// 故不走关锁的 60 秒鉴权窗。返回失败清单供上层如实回报。
pub fn reset_lock_and_notify_prefs(app: &AppHandle<Wry>) -> Vec<String> {
    let mut failures = Vec::new();
    match lock_handle(app) {
        Ok(Some(handle)) => {
            if let Err(e) = call_plugin(&handle, "resetConfig", json!({})) {
                failures.push(format!("应用锁配置重置失败: {e}"));
            }
        }
        Ok(None) => {}
        Err(e) => failures.push(format!("应用锁配置重置失败: {e}")),
    }
    match notify_handle(app) {
        Ok(Some(handle)) => {
            if let Err(e) = call_plugin(&handle, "resetConfig", json!({})) {
                failures.push(format!("通知配置重置失败: {e}"));
            }
        }
        Ok(None) => {}
        Err(e) => failures.push(format!("通知配置重置失败: {e}")),
    }
    failures
}

/// 申请通知权限。
#[tauri::command]
pub fn app_notify_request(app: AppHandle<Wry>) -> Result<Value, String> {
    if let Some(handle) = notify_handle(&app)? {
        return call_plugin(&handle, "requestPermission", json!({}));
    }
    Ok(json!({ "granted": true, "requested": false, "backend": "desktop-noop" }))
}

/// 查询通知权限。
#[tauri::command]
pub fn app_notify_granted(app: AppHandle<Wry>) -> Result<Value, String> {
    if let Some(handle) = notify_handle(&app)? {
        return call_plugin(&handle, "isGranted", json!({}));
    }
    Ok(json!({ "granted": true, "backend": "desktop-noop" }))
}
