//! 文件型加密保管后端（桌面 / 单测用；Android 由 Keystore 插件替代）。
//!
//! 落盘格式：`[1B 版本][12B 随机 nonce][密文+16B tag]`，AES-256-GCM，
//! AAD = key_ref，文件名 = SHA-256(key_ref)，主密钥存于同目录 `vault.key`。

use std::path::{Path, PathBuf};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use rand::rngs::OsRng;
use rand::RngCore;
use sha2::{Digest, Sha256};

use super::{validate_key_ref, KeyBackend};
use crate::error::{EngineError, Result};

const KEY_FILE: &str = "vault.key";
const ENTRY_DIR: &str = "entries";
const FORMAT_VERSION: u8 = 1;
const NONCE_LEN: usize = 12;

pub struct FileVault {
    root: PathBuf,
}

impl FileVault {
    /// 打开（或初始化）一个加密保管目录。
    pub fn open(dir: impl AsRef<Path>) -> Result<Self> {
        let root = dir.as_ref().to_path_buf();
        std::fs::create_dir_all(root.join(ENTRY_DIR))?;
        let key_path = root.join(KEY_FILE);
        if !key_path.exists() {
            let mut key = [0u8; 32];
            OsRng.fill_bytes(&mut key);
            std::fs::write(&key_path, key)?;
            restrict_permissions(&key_path);
        }
        Ok(Self { root })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// M5 修复轮 P0-8：清空保管目录并销毁加密主密钥——
    /// 密文条目全删，主密钥覆盖式重生成（旧主密钥不可恢复，旧密文永久不可解；
    /// 后端保持可用，供后续写入）。
    pub fn wipe_all(&self) -> Result<()> {
        let _ = std::fs::remove_dir_all(self.root.join(ENTRY_DIR));
        std::fs::create_dir_all(self.root.join(ENTRY_DIR))?;
        let mut key = [0u8; 32];
        OsRng.fill_bytes(&mut key);
        std::fs::write(self.root.join(KEY_FILE), key)?;
        restrict_permissions(&self.root.join(KEY_FILE));
        Ok(())
    }

    fn load_key(&self) -> Result<[u8; 32]> {
        let bytes = std::fs::read(self.root.join(KEY_FILE))?;
        if bytes.len() != 32 {
            return Err(EngineError::Keystore(
                "vault.key 损坏（长度不是 32 字节）".into(),
            ));
        }
        let mut key = [0u8; 32];
        key.copy_from_slice(&bytes);
        Ok(key)
    }

    fn entry_path(&self, key_ref: &str) -> PathBuf {
        let mut hasher = Sha256::new();
        hasher.update(key_ref.as_bytes());
        let name = hasher
            .finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        self.root.join(ENTRY_DIR).join(format!("{name}.enc"))
    }
}

fn restrict_permissions(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

impl KeyBackend for FileVault {
    fn backend_name(&self) -> &'static str {
        "file-aes256gcm"
    }

    fn put(&self, key_ref: &str, secret: &str) -> Result<()> {
        validate_key_ref(key_ref)?;
        if secret.is_empty() {
            return Err(EngineError::Keystore("密钥不能为空".into()));
        }
        let key = self.load_key()?;
        let cipher = Aes256Gcm::new_from_slice(&key)
            .map_err(|_| EngineError::Keystore("AES key 初始化失败".into()))?;
        let mut nonce = [0u8; NONCE_LEN];
        OsRng.fill_bytes(&mut nonce);
        let ciphertext = cipher
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: secret.as_bytes(),
                    aad: key_ref.as_bytes(),
                },
            )
            .map_err(|_| EngineError::Keystore("加密失败".into()))?;
        let mut record = Vec::with_capacity(1 + NONCE_LEN + ciphertext.len());
        record.push(FORMAT_VERSION);
        record.extend_from_slice(&nonce);
        record.extend_from_slice(&ciphertext);

        // 原子写：临时文件 + rename，进程被杀不会留下半截密文
        let path = self.entry_path(key_ref);
        let tmp = path.with_extension("enc.tmp");
        std::fs::write(&tmp, &record)?;
        std::fs::rename(&tmp, &path)?;
        Ok(())
    }

    fn get(&self, key_ref: &str) -> Result<Option<String>> {
        validate_key_ref(key_ref)?;
        let path = self.entry_path(key_ref);
        let bytes = match std::fs::read(&path) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        if bytes.len() < 1 + NONCE_LEN + 16 || bytes[0] != FORMAT_VERSION {
            return Err(EngineError::Keystore("密文格式损坏".into()));
        }
        let key = self.load_key()?;
        let cipher = Aes256Gcm::new_from_slice(&key)
            .map_err(|_| EngineError::Keystore("AES key 初始化失败".into()))?;
        let plaintext = cipher
            .decrypt(
                Nonce::from_slice(&bytes[1..1 + NONCE_LEN]),
                Payload {
                    msg: &bytes[1 + NONCE_LEN..],
                    aad: key_ref.as_bytes(),
                },
            )
            .map_err(|_| EngineError::Keystore("解密失败（密文被篡改或 key_ref 不匹配）".into()))?;
        String::from_utf8(plaintext)
            .map(Some)
            .map_err(|_| EngineError::Keystore("解出的明文不是合法 UTF-8".into()))
    }

    fn delete(&self, key_ref: &str) -> Result<bool> {
        validate_key_ref(key_ref)?;
        let path = self.entry_path(key_ref);
        match std::fs::remove_file(path) {
            Ok(_) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e.into()),
        }
    }

    /// M5 修复轮 P0-8：FileVault 全清（条目 + 主密钥文件）。
    fn wipe_all(&self) -> Result<()> {
        FileVault::wipe_all(self)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::keystore::KeyBackend;

    /// M5 修复轮 P0-8 回归：wipe_all 必须清空密文条目并销毁加密主密钥（覆盖式重生成）。
    #[test]
    fn wipe_all_clears_entries_and_master_key() {
        let dir = tempfile::tempdir().expect("tempdir");
        let vault = FileVault::open(dir.path().join("vault")).expect("open");
        vault.put("provider:p1", "secret-a").expect("put");
        assert!(KeyBackend::get(&vault, "provider:p1").expect("get").is_some());
        let old_key = std::fs::read(dir.path().join("vault").join(KEY_FILE)).expect("read key");

        KeyBackend::wipe_all(&vault).expect("wipe");

        assert!(
            KeyBackend::get(&vault, "provider:p1").expect("get after wipe").is_none(),
            "P0-8：wipe 后密文条目必须清空"
        );
        let new_key = std::fs::read(dir.path().join("vault").join(KEY_FILE)).expect("read key2");
        assert_ne!(old_key, new_key, "P0-8：wipe 后加密主密钥必须销毁（重生成）");
        // wipe 后可重新写入（后端保持可用）。
        vault.put("provider:p2", "secret-b").expect("put after wipe");
        assert!(KeyBackend::get(&vault, "provider:p2").expect("get2").is_some());
    }
}
