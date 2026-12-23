//! 1.0.21 流式备份：逐表逐行导出 + 进度回调 + XUYUENC3 分块加密；
//! 导入兼容旧格式（manifest 首条的旧 zip、XUYUENC1/2 整包加密）。

use std::io::Write as _;
use xuyu_engine::backup::{
    decrypt_blob, encrypt_blob, export_backup, export_backup_encrypted_to_writer,
    export_backup_to_writer, export_friend_pack_to_writer, import_backup,
    import_backup_with_password, import_friend_pack, is_encrypted, preview_backup,
    preview_backup_with_password, preview_friend_pack, try_write_zip_deflated, BackupProgress,
    BackupSections, EncryptWriter, FriendPackSections, ImportMode,
};
use xuyu_engine::db::Database;

fn seed(conn: &rusqlite::Connection, messages: usize) {
    let now = 1_766_000_000_000i64;
    conn.execute(
        "INSERT INTO friends (id, name, tags, persona, model_binding, created_at, updated_at)
         VALUES ('f1', '小絮', '[]', '{\"api_key\":\"LEAK\"}', '{}', ?1, ?1)",
        [now],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO conversations (id, friend_id, created_at, updated_at) VALUES ('c1', 'f1', ?1, ?1)",
        [now],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO providers (id, name, base_url, key_ref, model, enabled, sort_order, meta, created_at, updated_at)
         VALUES ('pr1', 'OpenAI', 'https://api.example.com', 'KEYREF_SECRET', 'gpt', 1, 0, '{}', ?1, ?1)",
        [now],
    )
    .unwrap();
    conn.execute_batch("BEGIN").unwrap();
    for i in 0..messages {
        conn.execute(
            "INSERT INTO messages (id, friend_id, conversation_id, role, content, status, total_tokens, meta, created_at, updated_at)
             VALUES (?1, 'f1', 'c1', 'user', ?2, 'done', 1, '{}', ?3, ?3)",
            rusqlite::params![format!("m{i}"), format!("第{i}条消息，流式导出逐行写出"), now],
        )
        .unwrap();
    }
    conn.execute_batch("COMMIT").unwrap();
}

fn fresh_db(dir: &std::path::Path) -> Database {
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(dir).unwrap();
    db
}

#[test]
fn streaming_export_progress_manifest_last_and_roundtrip() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("moments")).unwrap();
    // 伪 PNG（魔数合法即可，导出 stored 分块拷贝）
    let mut png = vec![0x89, b'P', b'N', b'G'];
    png.extend(std::iter::repeat_n(7u8, 200_000));
    std::fs::write(dir.path().join("moments/pic.png"), &png).unwrap();

    let db = fresh_db(dir.path());
    seed(db.conn(), 3000);

    let mut events: Vec<BackupProgress> = Vec::new();
    let mut buf: Vec<u8> = Vec::new();
    let stats = export_backup_to_writer(
        db.conn(),
        dir.path(),
        &BackupSections::default(),
        "test",
        &mut buf,
        Some(&mut |p: &BackupProgress| events.push(p.clone())),
    )
    .unwrap();
    assert_eq!(stats.counts.get("messages"), Some(&3000));
    assert_eq!(stats.image_files, 1);
    assert_eq!(stats.bytes_written as usize, buf.len());

    // 进度：total 预数准确、rows_done 单调、最后 done 且写满
    assert!(!events.is_empty());
    assert!(events.iter().all(|e| e.rows_total >= 3000));
    assert!(events.windows(2).all(|w| w[1].rows_done >= w[0].rows_done));
    let last = events.last().unwrap();
    assert_eq!(last.phase, "done");
    assert_eq!(last.rows_done, last.rows_total);
    assert_eq!(last.files_done, last.files_total);

    // manifest 是最后一条（哈希齐全后才写），旧导入器按名查找可读
    let entries = xuyu_engine::plugin::read_zip_entries_with_limits(
        &buf,
        &xuyu_engine::plugin::BACKUP_ZIP_LIMITS,
    )
    .unwrap();
    assert_eq!(entries.last().unwrap().0, "manifest.json");
    let messages_json = &entries
        .iter()
        .find(|(n, _)| n == "messages.json")
        .unwrap()
        .1;
    let rows: Vec<serde_json::Value> = serde_json::from_slice(messages_json).unwrap();
    assert_eq!(rows.len(), 3000);
    // 脱敏逐行生效：persona 密钥键与 providers key_ref 不进包
    let friends_json = String::from_utf8(
        entries
            .iter()
            .find(|(n, _)| n == "friends.json")
            .unwrap()
            .1
            .clone(),
    )
    .unwrap();
    assert!(!friends_json.contains("LEAK"), "persona 密钥不得进包");
    let providers_json = String::from_utf8(
        entries
            .iter()
            .find(|(n, _)| n == "providers.json")
            .unwrap()
            .1
            .clone(),
    )
    .unwrap();
    assert!(!providers_json.contains("KEYREF_SECRET"));

    let preview = preview_backup(&buf).unwrap();
    assert_eq!(preview.counts.get("messages"), Some(&3000));
    assert_eq!(preview.image_files, 1);

    let dir2 = tempfile::tempdir().unwrap();
    let db2 = fresh_db(dir2.path());
    let report =
        import_backup(db2.conn(), dir2.path(), &buf, ImportMode::Overwrite, "test").unwrap();
    assert_eq!(report.imported.get("messages"), Some(&3000));
    let restored_png = std::fs::read(dir2.path().join("moments/pic.png")).unwrap();
    assert_eq!(restored_png, png);
}

#[test]
fn old_format_packs_still_import() {
    let dir = tempfile::tempdir().unwrap();
    let db = fresh_db(dir.path());
    seed(db.conn(), 5);
    let bytes = export_backup(db.conn(), dir.path(), &BackupSections::default(), "test").unwrap();

    // 旧布局：manifest 首条、无 data descriptor（write_zip_deflated 旧写器）
    let mut entries = xuyu_engine::plugin::read_zip_entries_with_limits(
        &bytes,
        &xuyu_engine::plugin::BACKUP_ZIP_LIMITS,
    )
    .unwrap();
    entries.sort_by_key(|(n, _)| if n == "manifest.json" { 0 } else { 1 });
    let old_zip = try_write_zip_deflated(&entries).unwrap();
    let preview = preview_backup(&old_zip).unwrap();
    assert_eq!(preview.counts.get("messages"), Some(&5));
    let dir2 = tempfile::tempdir().unwrap();
    let db2 = fresh_db(dir2.path());
    let report = import_backup(
        db2.conn(),
        dir2.path(),
        &old_zip,
        ImportMode::Overwrite,
        "test",
    )
    .unwrap();
    assert_eq!(report.imported.get("messages"), Some(&5));

    // 旧整包加密 XUYUENC2 仍可预览/导入
    let enc = encrypt_blob(&old_zip, "old-pw").unwrap();
    assert!(enc.starts_with(b"XUYUENC2"));
    let preview = preview_backup_with_password(&enc, Some("old-pw")).unwrap();
    assert_eq!(preview.counts.get("messages"), Some(&5));
    let dir3 = tempfile::tempdir().unwrap();
    let db3 = fresh_db(dir3.path());
    let report = import_backup_with_password(
        db3.conn(),
        dir3.path(),
        &enc,
        Some("old-pw"),
        ImportMode::Overwrite,
        "test",
    )
    .unwrap();
    assert_eq!(report.imported.get("messages"), Some(&5));
}

#[test]
fn v3_chunked_encrypt_roundtrip_and_tamper_rejected() {
    // 200KB 明文跨多个 64KiB 块，奇数步长喂入
    let plain: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
    let mut enc = EncryptWriter::new(Vec::new(), "pw-123").unwrap();
    for chunk in plain.chunks(9999) {
        enc.write_all(chunk).unwrap();
    }
    let (blob, n) = enc.finish().unwrap();
    assert_eq!(n as usize, blob.len());
    assert!(blob.starts_with(b"XUYUENC3"));
    assert!(is_encrypted(&blob));
    assert_eq!(decrypt_blob(&blob, "pw-123").unwrap(), plain);
    assert!(decrypt_blob(&blob, "wrong").is_err());

    // 篡改中间块
    let mut tampered = blob.clone();
    let mid = tampered.len() / 2;
    tampered[mid] ^= 1;
    assert!(decrypt_blob(&tampered, "pw-123").is_err(), "篡改必须拒绝");
    // 截断（去掉 final 块尾部）
    assert!(
        decrypt_blob(&blob[..blob.len() - 10], "pw-123").is_err(),
        "截断必须拒绝"
    );
    // 尾随垃圾
    let mut appended = blob.clone();
    appended.extend_from_slice(b"garbage!");
    assert!(
        decrypt_blob(&appended, "pw-123").is_err(),
        "尾随垃圾必须拒绝"
    );
    // 空明文也成立（只有 final 空块）
    let enc = EncryptWriter::new(Vec::new(), "pw").unwrap();
    let (blob, _) = enc.finish().unwrap();
    assert_eq!(decrypt_blob(&blob, "pw").unwrap(), Vec::<u8>::new());
}

#[test]
fn encrypted_streaming_export_and_friend_pack_roundtrip() {
    let dir = tempfile::tempdir().unwrap();
    let db = fresh_db(dir.path());
    seed(db.conn(), 1500);

    // 加密流式全量导出 → 密码预览/导入
    let mut buf: Vec<u8> = Vec::new();
    let stats = export_backup_encrypted_to_writer(
        db.conn(),
        dir.path(),
        &BackupSections::default(),
        "test",
        "secret-pw",
        &mut buf,
        None,
    )
    .unwrap();
    assert_eq!(stats.bytes_written as usize, buf.len());
    assert!(buf.starts_with(b"XUYUENC3"));
    assert!(
        preview_backup_with_password(&buf, None).is_err(),
        "缺密码必须报错"
    );
    let preview = preview_backup_with_password(&buf, Some("secret-pw")).unwrap();
    assert_eq!(preview.counts.get("messages"), Some(&1500));

    // 单朋友包流式（zip + 加密）→ 预览/导入
    let mut pack: Vec<u8> = Vec::new();
    let (name, n) = export_friend_pack_to_writer(
        db.conn(),
        dir.path(),
        "f1",
        &FriendPackSections::default(),
        "test",
        Some("pack-pw"),
        false,
        &mut pack,
        None,
    )
    .unwrap();
    assert!(name.ends_with(".xuyu"));
    assert_eq!(n as usize, pack.len());
    let preview = preview_friend_pack(&pack, Some("pack-pw")).unwrap();
    assert_eq!(preview.counts.get("messages"), Some(&1500));
    let dir2 = tempfile::tempdir().unwrap();
    let db2 = fresh_db(dir2.path());
    let report = import_friend_pack(
        db2.conn(),
        dir2.path(),
        &pack,
        Some("pack-pw"),
        ImportMode::Merge,
        "test",
    )
    .unwrap();
    assert_eq!(report.imported.get("messages"), Some(&1500));

    // 单朋友包纯 JSON 流式 → 可预览（manifest 在 root 内）
    let mut json_buf: Vec<u8> = Vec::new();
    let (name, _) = export_friend_pack_to_writer(
        db.conn(),
        dir.path(),
        "f1",
        &FriendPackSections::default(),
        "test",
        None,
        true,
        &mut json_buf,
        None,
    )
    .unwrap();
    assert!(name.ends_with(".json"));
    let preview = preview_friend_pack(&json_buf, None).unwrap();
    assert_eq!(preview.counts.get("messages"), Some(&1500));
}
