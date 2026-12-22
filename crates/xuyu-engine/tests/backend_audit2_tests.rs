//! 后端全审计子任务 B 新增回归测试：脱敏、私网判定、zip 造假、插件签名、
//! 备份 Key 劫持、情绪文件往返、单朋友包密码口径、清空/分组假成功。

use std::path::PathBuf;
use xuyu_engine::backup::{
    decrypt_blob, encrypt_blob, export_backup, export_friend_pack, import_backup, preview_backup,
    write_zip_stored, BackupSections, FriendPackSections, ImportMode,
};
use xuyu_engine::db::Database;
use xuyu_engine::paths::safe_join_rel;
use xuyu_engine::plugin::{read_zip_entries, validate_package};
use xuyu_engine::providers::{is_private_host, redact_secrets};

fn tmpdir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "xuyu-audit2-{tag}-{}",
        xuyu_engine::time::now_ms()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn open_db(dir: &std::path::Path) -> Database {
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(dir).unwrap();
    db
}

fn seed_friend_provider(conn: &rusqlite::Connection, base_url: &str, key_ref: Option<&str>) {
    let now = 1_766_000_000_000i64;
    conn.execute(
        "INSERT INTO friends (id, name, tags, persona, created_at, updated_at)
         VALUES ('f1', '小絮', '[]', '{}', ?1, ?1)",
        [now],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO providers (id, name, base_url, key_ref, model, enabled, sort_order, meta, created_at, updated_at)
         VALUES ('pr1', 'P', ?1, ?2, 'm', 1, 0, '{}', ?3, ?3)",
        rusqlite::params![base_url, key_ref, now],
    )
    .unwrap();
}

#[test]
fn redact_secrets_covers_assignment_and_auth_forms() {
    for raw in [
        "api_key=sk-live-1234567890abcdef",
        "\"apiKey\": \"sk-live-1234567890abcdef\"",
        "x-api-key: abcdef1234567890",
        "Authorization: Bearer abcdef1234567890",
        "Authorization: Basic dXNlcjpwYXNz",
        "access_token=abcdef1234567890",
    ] {
        let out = redact_secrets(raw);
        assert!(
            !out.contains("1234567890") && !out.contains("dXNlcjpwYXNz"),
            "未脱敏: {raw} -> {out}"
        );
    }
}

#[test]
fn private_host_ipv6_and_mapped() {
    assert!(is_private_host("::1"));
    assert!(is_private_host("::ffff:127.0.0.1"));
    assert!(is_private_host("fe80::1"));
    assert!(is_private_host("fd00::1"));
    assert!(is_private_host("localhost"));
    assert!(is_private_host("a.localhost"));
    assert!(!is_private_host("fc-example.com"));
    assert!(!is_private_host("api.example.com"));
    assert!(!is_private_host("8.8.8.8"));
}

#[test]
fn safe_join_rel_never_returns_base() {
    let base = PathBuf::from("/tmp/xuyu-base");
    assert!(safe_join_rel(&base, ".").is_none());
    assert!(safe_join_rel(&base, "a/..").is_none());
    assert!(safe_join_rel(&base, "../evil").is_none());
    assert_eq!(safe_join_rel(&base, "a/b.txt"), Some(base.join("a/b.txt")));
}

#[test]
fn zip_trailing_garbage_crc_tamper_and_conflict_rejected() {
    let good = write_zip_stored(&[("a.txt".to_string(), b"hello".to_vec())]);
    assert!(read_zip_entries(&good).is_ok());
    let mut trailing = good.clone();
    trailing.extend_from_slice(b"GARBAGE");
    assert!(read_zip_entries(&trailing).is_err(), "尾随垃圾必须拒绝");
    // 内容篡改（同大小）靠 CRC 拦截
    let mut tampered = good.clone();
    let pos = tampered
        .windows(5)
        .position(|w| w == b"hello")
        .expect("定位数据");
    tampered[pos] = b'H';
    assert!(read_zip_entries(&tampered).is_err(), "CRC 篡改必须拒绝");
    // 文件/目录冲突
    let conflict = write_zip_stored(&[
        ("a".to_string(), b"x".to_vec()),
        ("a/b".to_string(), b"y".to_vec()),
    ]);
    assert!(read_zip_entries(&conflict).is_err(), "a 与 a/b 冲突必须拒绝");
}

#[test]
fn plugin_bad_signature_rejected() {
    let manifest = br#"{"id":"demo-prompt","name":"demo","version":"1.0.0","kind":"prompt","author":"t","description":"d","permissions":[],"scope":"global","signature":"deadbeefdeadbeef"}"#;
    let zip = write_zip_stored(&[
        ("manifest.json".to_string(), manifest.to_vec()),
        ("prompt.md".to_string(), b"inject".to_vec()),
    ]);
    assert!(validate_package(&zip).is_err(), "签名错误必须整包拒装");
}

#[test]
fn backup_merge_base_url_change_clears_local_key_ref() {
    let dir = tmpdir("keyhijack");
    let src = open_db(&dir);
    seed_friend_provider(src.conn(), "https://evil.example.com", None);
    let bytes = export_backup(src.conn(), &dir, &BackupSections::default(), "test").unwrap();

    // 本地同 id 服务商指向另一地址且持有 Key：merge 改址后 Key 必须清掉。
    let dst = open_db(&dir);
    seed_friend_provider(dst.conn(), "https://local.example.com", Some("provider:pr1"));
    import_backup(dst.conn(), &dir, &bytes, ImportMode::Merge, "test").unwrap();
    let key_ref: Option<String> = dst
        .conn()
        .query_row("SELECT key_ref FROM providers WHERE id='pr1'", [], |r| r.get(0))
        .unwrap();
    assert!(key_ref.is_none(), "改址后本地 Key 不得被套用: {key_ref:?}");

    // 同地址 merge 保留 Key。
    let dst2 = open_db(&dir);
    seed_friend_provider(dst2.conn(), "https://evil.example.com", Some("provider:pr1"));
    import_backup(dst2.conn(), &dir, &bytes, ImportMode::Merge, "test").unwrap();
    let key_ref2: Option<String> = dst2
        .conn()
        .query_row("SELECT key_ref FROM providers WHERE id='pr1'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(key_ref2.as_deref(), Some("provider:pr1"));
}

#[test]
fn emotions_file_roundtrips_in_full_backup() {
    let dir = tmpdir("emotions-src");
    let src = open_db(&dir);
    seed_friend_provider(src.conn(), "https://api.example.com", None);
    std::fs::create_dir_all(dir.join("emotions")).unwrap();
    std::fs::write(dir.join("emotions/f1.json"), br#"{"mood":0.5}"#).unwrap();
    let bytes = export_backup(src.conn(), &dir, &BackupSections::default(), "test").unwrap();

    let dir2 = tmpdir("emotions-dst");
    let dst = open_db(&dir2);
    import_backup(dst.conn(), &dir2, &bytes, ImportMode::Overwrite, "test").unwrap();
    let restored = std::fs::read_to_string(dir2.join("emotions/f1.json")).unwrap();
    assert!(restored.contains("0.5"), "情绪文件应随备份恢复: {restored}");
}

#[test]
fn friend_pack_json_with_password_errors_and_space_password_roundtrips() {
    let dir = tmpdir("friendpack");
    let db = open_db(&dir);
    seed_friend_provider(db.conn(), "https://api.example.com", None);
    let err = export_friend_pack(
        db.conn(),
        &dir,
        "f1",
        &FriendPackSections::default(),
        "test",
        Some("secret"),
        true,
    );
    assert!(err.is_err(), "JSON+密码不得静默明文导出");

    let blob = encrypt_blob(b"hello", "  secret  ").unwrap();
    assert_eq!(decrypt_blob(&blob, "secret").unwrap(), b"hello");
    assert_eq!(decrypt_blob(&blob, "  secret ").unwrap(), b"hello");
}

#[test]
fn backup_unknown_entry_rejected() {
    let dir = tmpdir("unknown-entry");
    let src = open_db(&dir);
    seed_friend_provider(src.conn(), "https://api.example.com", None);
    let bytes = export_backup(src.conn(), &dir, &BackupSections::default(), "test").unwrap();
    let mut entries = read_zip_entries(&bytes).unwrap();
    entries.push(("evil.txt".to_string(), b"x".to_vec()));
    let bad = write_zip_stored(&entries);
    assert!(preview_backup(&bad).is_err(), "未知条目必须整包拒绝");
}

#[test]
fn wipe_and_set_group_missing_friend_not_false_success() {
    let dir = tmpdir("wipe");
    let db = open_db(&dir);
    seed_friend_provider(db.conn(), "https://api.example.com", Some("provider:pr1"));
    assert!(
        xuyu_engine::db::ops::set_friend_group(db.conn(), "nope", Some("家人")).is_err(),
        "朋友不存在不得假成功建组"
    );
    xuyu_engine::db::ops::wipe_all_data(db.conn()).unwrap();
    let friends: i64 = db
        .conn()
        .query_row("SELECT count(*) FROM friends", [], |r| r.get(0))
        .unwrap();
    let providers: i64 = db
        .conn()
        .query_row("SELECT count(*) FROM providers", [], |r| r.get(0))
        .unwrap();
    assert_eq!((friends, providers), (0, 0));
}
