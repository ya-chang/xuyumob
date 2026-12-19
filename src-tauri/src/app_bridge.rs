//! M4 审计① P1：应用锁（BiometricPrompt 真锁）与系统通知的移动端桥。
//! - Android：注册 Kotlin `LockPlugin` / `NotifyPlugin`，命令转发到插件；
//! - 桌面/测试：no-op 安全降级（锁配置由 settings 表持久化，此处只做镜像同步）。
use serde_json::{json, Value};
use tauri::{plugin::PluginHandle, AppHandle, Manager, Wry};

pub struct AppPlugins {
    pub lock: Option<PluginHandle<Wry>>,
    pub notify: Option<PluginHandle<Wry>>,
    pub update: Option<PluginHandle<Wry>>,
}

pub fn init() -> tauri::plugin::TauriPlugin<Wry> {
    tauri::plugin::Builder::new("xuyu-app")
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            {
                let lock = api.register_android_plugin("app.xuyu.mobile.applock", "LockPlugin")?;
                let notify = api.register_android_plugin("app.xuyu.mobile.notify", "NotifyPlugin")?;
                let update = api.register_android_plugin("app.xuyu.mobile.update", "UpdatePlugin")?;
                app.manage(AppPlugins {
                    lock: Some(lock),
                    notify: Some(notify),
                    update: Some(update),
                });
            }
            #[cfg(not(target_os = "android"))]
            {
                let _ = api;
                app.manage(AppPlugins {
                    lock: None,
                    notify: None,
                    update: None,
                });
            }
            Ok(())
        })
        .build()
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
    app.try_state::<AppPlugins>()
        .map(|s| s.lock.clone())
        .ok_or_else(|| "应用插件未初始化".to_string())
}

fn notify_handle(app: &AppHandle<Wry>) -> Result<Option<PluginHandle<Wry>>, String> {
    app.try_state::<AppPlugins>()
        .map(|s| s.notify.clone())
        .ok_or_else(|| "应用插件未初始化".to_string())
}

/// 应用锁配置镜像到 Kotlin 侧（enabled + timing），供冷启动/切后台自动锁使用。
#[tauri::command]
pub fn app_lock_set_config(
    app: AppHandle<Wry>,
    enabled: bool,
    timing: String,
) -> Result<Value, String> {
    let timing = if timing == "background" {
        "background"
    } else {
        "cold"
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

/// 发一条系统通知（需 POST_NOTIFICATIONS）。
#[tauri::command]
pub fn app_notify_post(app: AppHandle<Wry>, title: String, body: String) -> Result<Value, String> {
    if let Some(handle) = notify_handle(&app)? {
        return call_plugin(
            &handle,
            "notify",
            json!({ "title": title, "body": body, "tag": "xuyu" }),
        );
    }
    Ok(json!({ "sent": false, "reason": "unsupported" }))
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
