//! 流式导入（文件版）：>1GB 包的内存形态验证——逐条目解压、逐行解析、
//! 分批落库；校验口径与旧字节版一致（哈希/行语义/主键去重/插件/快照）。

use std::io::Write as _;
use xuyu_engine::backup::{
    export_backup_encrypted_to_writer, export_backup_to_writer, import_backup_file,
    preview_backup_file, BackupSections, ImportMode,
};
use xuyu_engine::db::Database;

fn seed(conn: &rusqlite::Connection, messages: usize) {
    let now = 1_766_000_000_000i64;
    conn.execute(
        "INSERT INTO friends (id, name, tags, persona, model_binding, created_at, updated_at)
         VALUES ('f1', '小絮', '[]', '人设', '{}', ?1, ?1)",
        [now],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO conversations (id, friend_id, created_at, updated_at) VALUES ('c1', 'f1', ?1, ?1)",
        [now],
    )
    .unwrap();
    conn.execute_batch("BEGIN").unwrap();
    for i in 0..messages {
        // 内容含 JSON 特殊字符：引号/反斜杠/花括号/换行，压扫描器转义状态机
        let content = format!("第{i}条 \"引号\" \\ 反斜杠 {{花括号}} [方括号]\n换行，流式逐行解析");
        conn.execute(
            "INSERT INTO messages (id, friend_id, conversation_id, role, content, status, total_tokens, meta, created_at, updated_at)
             VALUES (?1, 'f1', 'c1', 'user', ?2, 'done', 1, '{}', ?3, ?3)",
            rusqlite::params![format!("m{i}"), content, now],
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

fn export_to_file(db: &Database, dir: &std::path::Path, name: &str) -> std::path::PathBuf {
    let path = dir.join(name);
    let mut f = std::fs::File::create(&path).unwrap();
    export_backup_to_writer(
        db.conn(),
        dir,
        &BackupSections::default(),
        "test",
        &mut f,
        None,
    )
    .unwrap();
    f.flush().unwrap();
    path
}

#[test]
fn file_preview_and_import_roundtrip_batched() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("moments")).unwrap();
    let mut png = vec![0x89, b'P', b'N', b'G'];
    png.extend(std::iter::repeat_n(7u8, 300_000));
    std::fs::write(dir.path().join("moments/pic.png"), &png).unwrap();

    let src = fresh_db(dir.path());
    seed(src.conn(), 2500); // 跨 1000 行批次
    let pack = export_to_file(&src, dir.path(), "pack.zip");

    let preview = preview_backup_file(&pack, None, dir.path()).unwrap();
    assert_eq!(preview.counts.get("messages"), Some(&2500));
    assert_eq!(preview.counts.get("friends"), Some(&1));
    assert_eq!(preview.image_files, 1);

    let dst_dir = tempfile::tempdir().unwrap();
    let dst = fresh_db(dst_dir.path());
    let report = import_backup_file(
        dst.conn(),
        dst_dir.path(),
        &pack,
        None,
        ImportMode::Overwrite,
        "test",
    )
    .unwrap();
    assert_eq!(report.imported.get("messages"), Some(&2500));
    assert!(report.snapshot_path.is_some());
    assert!(report.file_errors.is_empty(), "{:?}", report.file_errors);
    let content: String = dst
        .conn()
        .query_row("SELECT content FROM messages WHERE id='m2499'", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert!(content.contains("流式逐行解析") && content.contains("{花括号}"));
    // 图片流式落盘完整
    let restored = std::fs::read(dst_dir.path().join("moments/pic.png")).unwrap();
    assert_eq!(restored, png);
    // FTS 触发器/索引完好（小表不延后，但结构必须在）
    let hits: i64 = dst
        .conn()
        .query_row(
            "SELECT count(*) FROM messages_fts WHERE messages_fts MATCH '流式逐行'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(hits > 0);
}

#[test]
fn encrypted_v3_file_import_streams_and_wrong_password_rejected() {
    let dir = tempfile::tempdir().unwrap();
    let src = fresh_db(dir.path());
    seed(src.conn(), 120);
    let pack = dir.path().join("pack.xuyuenc");
    {
        let mut f = std::fs::File::create(&pack).unwrap();
        export_backup_encrypted_to_writer(
            src.conn(),
            dir.path(),
            &BackupSections::default(),
            "test",
            "密码123",
            &mut f,
            None,
        )
        .unwrap();
    }
    // 缺密码 / 错密码明确拒绝
    assert!(preview_backup_file(&pack, None, dir.path()).is_err());
    assert!(preview_backup_file(&pack, Some("错的"), dir.path()).is_err());
    let preview = preview_backup_file(&pack, Some("密码123"), dir.path()).unwrap();
    assert_eq!(preview.counts.get("messages"), Some(&120));
    // 解密临时文件不残留
    let leftovers: Vec<_> = std::fs::read_dir(dir.path())
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().contains("import-decrypt"))
        .collect();
    assert!(leftovers.is_empty());

    let dst_dir = tempfile::tempdir().unwrap();
    let dst = fresh_db(dst_dir.path());
    let report = import_backup_file(
        dst.conn(),
        dst_dir.path(),
        &pack,
        Some("密码123"),
        ImportMode::Merge,
        "test",
    )
    .unwrap();
    assert_eq!(report.imported.get("messages"), Some(&120));
}

#[test]
fn tampered_entry_rejected_before_touching_data() {
    let dir = tempfile::tempdir().unwrap();
    let src = fresh_db(dir.path());
    seed(src.conn(), 50);
    let pack = export_to_file(&src, dir.path(), "pack.zip");
    // 篡改包内一字节（messages.json 内容区）：哈希/CRC 必须拦截
    let mut bytes = std::fs::read(&pack).unwrap();
    // 定位 messages.json 本地头，翻转其数据区字节：解压/CRC/哈希任一必须拦截
    let mut pos = None;
    for i in 0..bytes.len().saturating_sub(30) {
        if &bytes[i..i + 4] == [0x50, 0x4b, 0x03, 0x04] {
            let name_len = u16::from_le_bytes([bytes[i + 26], bytes[i + 27]]) as usize;
            let extra_len = u16::from_le_bytes([bytes[i + 28], bytes[i + 29]]) as usize;
            if &bytes[i + 30..i + 30 + name_len] == b"messages.json" {
                pos = Some(i + 30 + name_len + extra_len + 4);
                break;
            }
        }
    }
    let pos = pos.expect("messages.json 本地头");
    for b in &mut bytes[pos..pos + 8] {
        *b ^= 0xff;
    }
    std::fs::write(&pack, &bytes).unwrap();

    let dst_dir = tempfile::tempdir().unwrap();
    let dst = fresh_db(dst_dir.path());
    seed(dst.conn(), 3);
    let err = import_backup_file(
        dst.conn(),
        dst_dir.path(),
        &pack,
        None,
        ImportMode::Overwrite,
        "test",
    )
    .unwrap_err();
    assert!(
        ["校验", "CRC", "解压", "损坏", "哈希"]
            .iter()
            .any(|k| err.to_string().contains(k)),
        "{err}"
    );
    let n: i64 = dst
        .conn()
        .query_row("SELECT count(*) FROM messages", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 3, "被拒的包不得触碰现有数据");
}

#[test]
fn duplicate_pk_across_batches_rejected() {
    // 构造跨批次重复主键的包：导出后改 messages.json 需重算哈希太繁，
    // 直接用引擎 zip 写器拼包（manifest 哈希用 sha256_hex 计算）。
    use xuyu_engine::backup::{sha256_hex, try_write_zip_deflated};
    let dir = tempfile::tempdir().unwrap();
    let rows: Vec<String> = (0..1500)
        .map(|i| {
            let id = if i == 1499 { "m0".to_string() } else { format!("m{i}") };
            format!(
                "{{\"id\":\"{id}\",\"friend_id\":\"f1\",\"conversation_id\":\"c1\",\"role\":\"user\",\"content\":\"x\",\"status\":\"done\",\"created_at\":1,\"updated_at\":1}}"
            )
        })
        .collect();
    let messages_json = format!("[{}]", rows.join(","));
    let manifest = format!(
        "{{\"format\":\"xuyu-backup\",\"formatVersion\":1,\"appVersion\":\"test\",\"schemaVersion\":8,\"createdAt\":1,\"sections\":[\"messages\"],\"files\":{{\"messages.json\":\"{}\"}}}}",
        sha256_hex(messages_json.as_bytes())
    );
    let zip = try_write_zip_deflated(&[
        ("messages.json".to_string(), messages_json.into_bytes()),
        ("manifest.json".to_string(), manifest.into_bytes()),
    ])
    .unwrap();
    let pack = dir.path().join("dup.zip");
    std::fs::write(&pack, &zip).unwrap();

    let dst = fresh_db(dir.path());
    let err = import_backup_file(
        dst.conn(),
        dir.path(),
        &pack,
        None,
        ImportMode::Merge,
        "test",
    )
    .unwrap_err();
    assert!(err.to_string().contains("重复主键"), "{err}");
}

#[test]
fn large_table_import_defers_and_restores_indexes_and_fts() {
    // ≥20000 行触发索引/FTS 延后：导入后索引与触发器必须全部恢复、FTS 可查
    let dir = tempfile::tempdir().unwrap();
    let src = fresh_db(dir.path());
    seed(src.conn(), 21_000);
    let pack = export_to_file(&src, dir.path(), "big.zip");

    let dst_dir = tempfile::tempdir().unwrap();
    let dst = fresh_db(dst_dir.path());
    let report = import_backup_file(
        dst.conn(),
        dst_dir.path(),
        &pack,
        None,
        ImportMode::Overwrite,
        "test",
    )
    .unwrap();
    assert_eq!(report.imported.get("messages"), Some(&21_000));
    for idx in [
        "idx_messages_friend_time",
        "idx_messages_time_deleted",
        "idx_messages_api_usage_time",
    ] {
        let c: i64 = dst
            .conn()
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE type='index' AND name=?1",
                [idx],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(c, 1, "{idx} 延后重建后应存在");
    }
    let trig: i64 = dst
        .conn()
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE type='trigger' AND name LIKE 'messages_fts%'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(trig, 3, "FTS 触发器应全部恢复");
    let hits: i64 = dst
        .conn()
        .query_row(
            "SELECT count(*) FROM messages_fts WHERE messages_fts MATCH '流式逐行'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(hits, 21_000, "FTS rebuild 后全量可查");
    // 触发器恢复后新写入仍进 FTS
    dst.conn()
        .execute(
            "INSERT INTO messages (id, friend_id, conversation_id, role, content, status, created_at, updated_at)
             VALUES ('new1','f1','c1','user','全新关键词探针','done',1,1)",
            [],
        )
        .unwrap();
    let hits: i64 = dst
        .conn()
        .query_row(
            "SELECT count(*) FROM messages_fts WHERE messages_fts MATCH '关键词探针'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(hits, 1);
}
