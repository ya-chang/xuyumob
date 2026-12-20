//! Keystore 桥：Rust 侧统一以 `KeyBackend` 使用密钥保管。
//! - Android：Kotlin 插件 `KeystorePlugin` 用 AndroidKeyStore 的 AES-256-GCM 主密钥加解密，密文存应用私有 SharedPreferences；
//! - 桌面 / 测试：`FileVault`（AES-256-GCM 加密文件）。
//! 无论哪种后端，明文只在 Rust 内部流转，Tauri 命令只返回掩码状态。

use std::sync::{Arc, OnceLock};

use tauri::{plugin::TauriPlugin, Runtime};
use xuyu_engine::keystore::KeyBackend;

static BACKEND: OnceLock<Arc<dyn KeyBackend>> = OnceLock::new();

fn install_backend(backend: Arc<dyn KeyBackend>) -> Result<(), String> {
    BACKEND
        .set(backend)
        .map_err(|_| "keystore backend 已初始化，不能重复安装".to_string())
}

pub fn backend() -> Result<Arc<dyn KeyBackend>, String> {
    BACKEND
        .get()
        .cloned()
        .ok_or_else(|| "keystore backend 尚未初始化".to_string())
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("xuyu-keystore")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                let handle = _api.register_android_plugin("app.xuyu.mobile.keystore", "KeystorePlugin")?;
                install_backend(Arc::new(AndroidVault { handle }))
                    .map_err(|e| -> Box<dyn std::error::Error> { e.into() })?;
            }
            #[cfg(not(target_os = "android"))]
            {
                use tauri::Manager;
                let data_dir = _app
                    .path()
                    .app_data_dir()
                    .map_err(|e| -> Box<dyn std::error::Error> { Box::new(e) })?;
                let vault = xuyu_engine::keystore::FileVault::open(data_dir.join("keystore"))
                    .map_err(|e| -> Box<dyn std::error::Error> { Box::new(e) })?;
                install_backend(Arc::new(vault))
                    .map_err(|e| -> Box<dyn std::error::Error> { e.into() })?;
            }
            Ok(())
        })
        .build()
}

#[cfg(target_os = "android")]
mod android {
    use serde::{Deserialize, Serialize};
    use tauri::plugin::PluginHandle;
    use tauri::Runtime;
    use xuyu_engine::keystore::validate_key_ref;
    use xuyu_engine::{EngineError, Result};

    use super::KeyBackend;

    pub struct AndroidVault<R: Runtime> {
        pub handle: PluginHandle<R>,
    }

    #[derive(Serialize)]
#[serde(rename_all = "camelCase")]
    struct PutPayload<'a> {
        #[serde(rename = "keyRef")]
        key_ref: &'a str,
        secret: &'a str,
    }

    #[derive(Serialize)]
#[serde(rename_all = "camelCase")]
    struct KeyPayload<'a> {
        #[serde(rename = "keyRef")]
        key_ref: &'a str,
    }

    #[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
    struct GetResponse {
        value: Option<String>,
    }

    #[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
    struct DeleteResponse {
        deleted: bool,
    }

    impl<R: Runtime> KeyBackend for AndroidVault<R> {
        fn backend_name(&self) -> &'static str {
            "android-keystore"
        }

        fn put(&self, key_ref: &str, secret: &str) -> Result<()> {
            validate_key_ref(key_ref)?;
            if secret.is_empty() {
                return Err(EngineError::Keystore("密钥不能为空".into()));
            }
            let _: serde_json::Value = self
                .handle
                .run_mobile_plugin("put", PutPayload { key_ref, secret })
                .map_err(|e| EngineError::Keystore(format!("Android Keystore 写入失败: {e}")))?;
            Ok(())
        }

        fn get(&self, key_ref: &str) -> Result<Option<String>> {
            validate_key_ref(key_ref)?;
            let resp: GetResponse = self
                .handle
                .run_mobile_plugin("get", KeyPayload { key_ref })
                .map_err(|e| EngineError::Keystore(format!("Android Keystore 读取失败: {e}")))?;
            Ok(resp.value)
        }

        fn delete(&self, key_ref: &str) -> Result<bool> {
            validate_key_ref(key_ref)?;
            let resp: DeleteResponse = self
                .handle
                .run_mobile_plugin("delete", KeyPayload { key_ref })
                .map_err(|e| EngineError::Keystore(format!("Android Keystore 删除失败: {e}")))?;
            Ok(resp.deleted)
        }

        /// M5 修复轮 P0-8：清空 Android 侧全部密钥（SharedPreferences 密文 + AndroidKeyStore 主密钥）。
        fn wipe_all(&self) -> Result<()> {
            let _: serde_json::Value = self
                .handle
                .run_mobile_plugin("wipeAll", serde_json::json!({}))
                .map_err(|e| EngineError::Keystore(format!("Android Keystore 全清失败: {e}")))?;
            Ok(())
        }
    }

    pub use AndroidVault as Vault;

    #[allow(dead_code)]
    fn _assert_send_sync<T: Send + Sync>(_: &T) {}
}

#[cfg(target_os = "android")]
use android::Vault as AndroidVault;
