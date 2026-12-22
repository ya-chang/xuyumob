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
        // root/entries/vault.key 任一是 symlink 都拒绝：主密钥与密文不得被
        // 预置链接引到保管目录外读写。
        for p in [&root, &root.join(ENTRY_DIR), &root.join(KEY_FILE)] {
            if std::fs::symlink_metadata(p)
                .map(|m| m.file_type().is_symlink())
                .unwrap_or(false)
            {
                return Err(EngineError::Keystore(format!(
                    "密钥保管路径是符号链接，拒绝打开：{}",
                    p.display()
                )));
            }
        }
        std::fs::create_dir_all(root.join(ENTRY_DIR))?;
        restrict_dir_permissions(&root);
        restrict_dir_permissions(&root.join(ENTRY_DIR));
        let key_path = root.join(KEY_FILE);
        if std::fs::symlink_metadata(&key_path).is_err() {
            let mut key = [0u8; 32];
            OsRng.fill_bytes(&mut key);
            // create_new + 0600 一步到位：旧实现先 write 后 chmod，有权限窗口。
            write_new_restricted(&key_path, &key)?;
        } else {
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
        // 删除失败必须报错（旧实现 let _ = 吞掉：条目残留却报清空成功）。
        let entries = self.root.join(ENTRY_DIR);
        match std::fs::symlink_metadata(&entries) {
            Ok(m) if m.file_type().is_symlink() || !m.is_dir() => {
                std::fs::remove_file(&entries)?;
            }
            Ok(_) => std::fs::remove_dir_all(&entries)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
        std::fs::create_dir_all(&entries)?;
        restrict_dir_permissions(&entries);
        let mut key = [0u8; 32];
        OsRng.fill_bytes(&mut key);
        // 主密钥经临时文件原子替换（0600），不原地 write 跟随 symlink。
        let tmp = self.root.join(format!(".vault.key.tmp-{}", std::process::id()));
        crate::plugin::remove_path_no_follow(&tmp);
        write_new_restricted(&tmp, &key)?;
        std::fs::rename(&tmp, self.root.join(KEY_FILE))?;
        Ok(())
    }

    fn load_key(&self) -> Result<[u8; 32]> {
        let key_path = self.root.join(KEY_FILE);
        let meta = std::fs::symlink_metadata(&key_path)?;
        if meta.file_type().is_symlink() || !meta.is_file() || meta.len() != 32 {
            return Err(EngineError::Keystore("vault.key 损坏或不是普通文件".into()));
        }
        let bytes = std::fs::read(&key_path)?;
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

fn restrict_dir_permissions(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700));
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

/// 以 0600 权限新建文件写入（create_new：已存在/symlink 一律失败，不跟随）。
fn write_new_restricted(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(path)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    Ok(())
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
        if secret.is_empty() || secret.len() > 8192 {
            return Err(EngineError::Keystore("密钥为空或过长".into()));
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

        // 原子写：不可预测临时文件（0600、create_new 不跟随 symlink）+ rename，
        // 进程被杀不会留下半截密文。
        let path = self.entry_path(key_ref);
        let mut rnd = [0u8; 8];
        OsRng.fill_bytes(&mut rnd);
        let suffix: String = rnd.iter().map(|b| format!("{b:02x}")).collect();
        let tmp = path.with_extension(format!("enc.tmp-{suffix}"));
        write_new_restricted(&tmp, &record)?;
        if let Err(e) = std::fs::rename(&tmp, &path) {
            let _ = std::fs::remove_file(&tmp);
            return Err(e.into());
        }
        Ok(())
    }

    fn get(&self, key_ref: &str) -> Result<Option<String>> {
        validate_key_ref(key_ref)?;
        let path = self.entry_path(key_ref);
        match std::fs::symlink_metadata(&path) {
            Ok(m) if m.file_type().is_symlink() || !m.is_file() => {
                return Err(EngineError::Keystore("密文条目不是普通文件".into()));
            }
            Ok(m) if m.len() > 16 * 1024 => {
                return Err(EngineError::Keystore("密文条目过大".into()));
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        }
        let bytes = std::fs::read(&path)?;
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
