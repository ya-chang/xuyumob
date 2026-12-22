//! 密钥保管抽象：API Key 只经 Rust 层取用，明文永不落普通文件、永不返回前端。
//!
//! - Android：由移动壳通过 Android Keystore（Kotlin 插件）实现 `KeyBackend`；
//! - 桌面 / 单测：`FileVault`（AES-256-GCM 加密落盘）。

pub mod file_vault;

pub use file_vault::FileVault;

use serde::{Deserialize, Serialize};

use crate::error::{EngineError, Result};

/// Key 保管后端。`get` 只能在 Rust 内部调用（供未来对话引擎取 Key），不直接暴露给前端。
pub trait KeyBackend: Send + Sync {
    /// 后端标识，用于诊断展示（如 `android-keystore` / `file-aes256gcm`）。
    fn backend_name(&self) -> &'static str;
    /// 保存（或覆盖）一个密钥。
    fn put(&self, key_ref: &str, secret: &str) -> Result<()>;
    /// 取出明文（Rust 内部用）。不存在返回 Ok(None)。
    fn get(&self, key_ref: &str) -> Result<Option<String>>;
    /// 删除。返回是否真的删掉了条目。
    fn delete(&self, key_ref: &str) -> Result<bool>;
    /// M5 修复轮 P0-8：清空后端保管的全部密钥（含后端自身的加密主密钥）。
    /// 「清空全部数据」必须连同密钥保管后端一起清干净，默认空实现表示后端无残留。
    fn wipe_all(&self) -> Result<()> {
        Ok(())
    }
}

/// key_ref 只允许安全字符，避免路径/注入问题（providers.key_ref 存的就是它）。
pub fn validate_key_ref(key_ref: &str) -> Result<()> {
    let ok = !key_ref.is_empty()
        && key_ref.len() <= 128
        && !key_ref.contains("..")
        && !key_ref.contains("//")
        && !key_ref.starts_with('/')
        && !key_ref.ends_with('/')
        && !key_ref.split('/').any(|seg| seg.is_empty() || seg == ".")
        && key_ref
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':' | '/'));
    if ok {
        Ok(())
    } else {
        Err(EngineError::InvalidKeyRef(format!(
            "只允许字母数字与 - _ . : /，长度 1..=128：{key_ref:?}"
        )))
    }
}

/// 掩码展示：只露前 3 位与后 4 位；短密钥全遮。
pub fn mask_secret(secret: &str) -> String {
    let chars: Vec<char> = secret.chars().collect();
    if chars.is_empty() {
        return String::new();
    }
    if chars.len() <= 8 {
        return "•".repeat(chars.len());
    }
    let head: String = chars[..3].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}…{tail}")
}

/// 返回给前端 / 命令层的非敏感状态（绝不含明文）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SecretStatus {
    pub key_ref: String,
    pub exists: bool,
    pub masked: Option<String>,
    pub backend: String,
}

/// 读取状态：Rust 内部取明文后立即掩码，只把掩码与是否存在交给调用方。
pub fn status_of(backend: &dyn KeyBackend, key_ref: &str) -> Result<SecretStatus> {
    validate_key_ref(key_ref)?;
    let secret = backend.get(key_ref)?;
    Ok(SecretStatus {
        key_ref: key_ref.to_string(),
        exists: secret.is_some(),
        masked: secret.as_deref().map(mask_secret),
        backend: backend.backend_name().to_string(),
    })
}