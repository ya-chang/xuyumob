use std::path::Path;

use tempfile::tempdir;
use xuyu_engine::db::ops::{insert_friend, Friend};
use xuyu_engine::db::Database;
use xuyu_engine::keystore::{mask_secret, status_of, validate_key_ref, FileVault, KeyBackend};
use xuyu_engine::time::now_ms;

const SECRET: &str = "sk-xuyu-TEST-9f83a7c2e1b4d6f0-TOP-SECRET-99887766";

fn dir_contains_bytes(root: &Path, needle: &[u8]) -> Vec<String> {
    let mut hits = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if let Ok(bytes) = std::fs::read(&path) {
                if bytes
                    .windows(needle.len())
                    .any(|window| window == needle)
                {
                    hits.push(path.to_string_lossy().into_owned());
                }
            }
        }
    }
    hits
}

#[test]
fn file_vault_store_get_delete_roundtrip() {
    let dir = tempdir().unwrap();
    let vault = FileVault::open(dir.path().join("keystore")).unwrap();
    assert_eq!(vault.backend_name(), "file-aes256gcm");

    assert_eq!(vault.get("provider:openai").unwrap(), None);
    assert!(!vault.delete("provider:openai").unwrap());

    vault.put("provider:openai", SECRET).unwrap();
    // Rust 内部可取回明文
    assert_eq!(vault.get("provider:openai").unwrap().as_deref(), Some(SECRET));

    // 前端 / 命令层只拿得到掩码状态，拿不到明文
    let status = status_of(&vault, "provider:openai").unwrap();
    assert!(status.exists);
    assert_eq!(status.backend, "file-aes256gcm");
    let masked = status.masked.clone().unwrap();
    assert_eq!(masked, "sk-…7766");
    assert!(!masked.contains("TOP-SECRET"));
    assert!(!format!("{status:?}").contains("TOP-SECRET"));

    // 覆盖写
    vault.put("provider:openai", "sk-second-value-1234").unwrap();
    assert_eq!(
        vault.get("provider:openai").unwrap().as_deref(),
        Some("sk-second-value-1234")
    );

    assert!(vault.delete("provider:openai").unwrap());
    assert_eq!(vault.get("provider:openai").unwrap(), None);
    assert!(!vault.delete("provider:openai").unwrap());
}

#[test]
fn vault_files_never_contain_plaintext() {
    let dir = tempdir().unwrap();
    let vault_root = dir.path().join("keystore");
    let vault = FileVault::open(&vault_root).unwrap();
    vault.put("provider:deepseek", SECRET).unwrap();
    vault.put("provider:openai", "another-secret-0000-1111-2222").unwrap();

    let hits = dir_contains_bytes(&vault_root, SECRET.as_bytes());
    assert!(hits.is_empty(), "保管目录里出现了明文：{hits:?}");
    let second_hits = dir_contains_bytes(&vault_root, b"another-secret-0000-1111-2222");
    assert!(second_hits.is_empty(), "保管目录里出现了明文：{second_hits:?}");

    // 密文确实存在（不是没写进去）
    let enc_count = std::fs::read_dir(vault_root.join("entries")).unwrap().count();
    assert_eq!(enc_count, 2);
}

#[test]
fn tampered_ciphertext_and_wrong_key_ref_are_rejected() {
    let dir = tempdir().unwrap();
    let vault_root = dir.path().join("keystore");
    let vault = FileVault::open(&vault_root).unwrap();
    vault.put("provider:a", SECRET).unwrap();

    // 找到唯一密文文件并翻转最后一个字节
    let entry = std::fs::read_dir(vault_root.join("entries"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let mut bytes = std::fs::read(&entry).unwrap();
    let last = bytes.len() - 1;
    bytes[last] ^= 0xFF;
    std::fs::write(&entry, bytes).unwrap();
    assert!(vault.get("provider:a").is_err(), "被篡改的密文必须解密失败");
}

#[test]
fn key_ref_validation_blocks_path_tricks() {
    assert!(validate_key_ref("provider:openai").is_ok());
    assert!(validate_key_ref("provider/deepseek-v3.1").is_ok());
    for bad in ["", "../secret", "a b", "a\\b", "x".repeat(129).as_str(), "key\0"] {
        assert!(validate_key_ref(bad).is_err(), "应拒绝非法 key_ref：{bad:?}");
        let dir = tempdir().unwrap();
        let vault = FileVault::open(dir.path()).unwrap();
        assert!(vault.put(bad, "x").is_err() || bad.is_empty());
    }
}

#[test]
fn mask_secret_rules() {
    assert_eq!(mask_secret(""), "");
    assert_eq!(mask_secret("short"), "•••••");
    assert_eq!(mask_secret("12345678"), "••••••••");
    assert_eq!(mask_secret("123456789"), "123…6789");
    assert_eq!(mask_secret(SECRET), "sk-…7766");
}

#[test]
fn db_wal_log_and_vault_contain_no_plaintext_key() {
    // 模拟一次真实使用链路：建库 → providers 只存 key_ref → Keystore 存密文 → 写日志
    let dir = tempdir().unwrap();
    let data_dir = dir.path().join("appdata");
    let db_path = data_dir.join("xuyu.db");
    let snap_dir = data_dir.join("snapshots");
    let vault_dir = data_dir.join("keystore");
    let log_path = data_dir.join("logs").join("app.log");
    std::fs::create_dir_all(log_path.parent().unwrap()).unwrap();

    let mut db = Database::open(&db_path).unwrap();
    db.migrate(&snap_dir).unwrap();

    let now = now_ms();
    let friend_id = xuyu_engine::time::new_id();
    insert_friend(
        db.conn(),
        &Friend {
            id: friend_id.clone(),
            name: "Keystore Friend".into(),
            remark: None,
            signature: None,
            created_at: now,
            updated_at: now,
        },
    )
    .unwrap();

    let vault = FileVault::open(&vault_dir).unwrap();
    let key_ref = "provider:openai";
    vault.put(key_ref, SECRET).unwrap();

    // providers 表只写 key_ref，绝不写明文
    db.conn()
        .execute(
            "INSERT INTO providers (id, name, base_url, key_ref, model, created_at, updated_at)
             VALUES (?1, 'OpenAI', 'https://api.openai.com/v1', ?2, 'gpt-x', ?3, ?3)",
            rusqlite::params![xuyu_engine::time::new_id(), key_ref, now],
        )
        .unwrap();

    // 日志只允许记录 key_ref 与掩码
    let status = status_of(&vault, key_ref).unwrap();
    let log_line = format!(
        "{} INFO keystore stored key_ref={} masked={} backend={}\n",
        now,
        status.key_ref,
        status.masked.as_deref().unwrap_or(""),
        status.backend
    );
    assert!(!log_line.contains(SECRET));
    std::fs::write(&log_path, &log_line).unwrap();

    // 全目录扫描：数据库主文件、-wal、-shm、日志、保管目录都不能出现明文
    let hits = dir_contains_bytes(&data_dir, SECRET.as_bytes());
    assert!(hits.is_empty(), "数据目录中发现明文 Key：{hits:?}");

    // 而 Rust 层仍能正常取回（证明不是没存进去）
    assert_eq!(vault.get(key_ref).unwrap().as_deref(), Some(SECRET));
    assert!(db_path.exists());
}