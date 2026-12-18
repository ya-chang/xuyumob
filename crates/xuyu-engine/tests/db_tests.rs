use std::collections::BTreeSet;

use rusqlite::params;
use tempfile::tempdir;
use xuyu_engine::db::migrate::{Migration, MIGRATIONS, SCHEMA_VERSION};
use xuyu_engine::db::ops::{
    insert_conversation, insert_friend, insert_message, list_messages, search_friends,
    search_messages, set_setting, soft_delete_friend, soft_delete_message, Friend, NewMessage,
};
use xuyu_engine::db::Database;
use xuyu_engine::time::now_ms;
use xuyu_engine::{EngineError, DATA_FORMAT_VERSION};

fn table_names(db: &Database) -> BTreeSet<String> {
    let mut stmt = db
        .conn()
        .prepare("SELECT name FROM sqlite_master WHERE type IN ('table') ORDER BY name")
        .unwrap();
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    rows.into_iter().collect()
}

fn seed_friend(db: &Database, name: &str) -> String {
    let id = xuyu_engine::time::new_id();
    let now = now_ms();
    insert_friend(
        db.conn(),
        &Friend {
            id: id.clone(),
            name: name.to_string(),
            remark: None,
            signature: Some(format!("{name}'s xuyu status")),
            created_at: now,
            updated_at: now,
        },
    )
    .unwrap();
    id
}

#[test]
fn schema_v1_creates_all_tables_and_fts() {
    let dir = tempdir().unwrap();
    let mut db = Database::open_in_memory().unwrap();
    let report = db.migrate(dir.path()).unwrap();

    assert_eq!(report.from_version, 0);
    assert_eq!(report.to_version, SCHEMA_VERSION);
    assert_eq!(report.applied, vec![1]);
    assert!(report.snapshot.is_none(), "新库没有旧数据，不应产生快照");

    let names = table_names(&db);
    let required = [
        "friends",
        "conversations",
        "messages",
        "memories",
        "summaries",
        "lorebook_entries",
        "lorebook_triggers",
        "moments",
        "providers",
        "plugins",
        "settings",
        "schema_meta",
        "schema_migrations",
        "friends_fts",
        "messages_fts",
    ];
    for table in required {
        assert!(names.contains(table), "缺少表 {table}，实际：{names:?}");
    }

    assert_eq!(db.schema_version().unwrap(), 1);
    assert_eq!(
        db.get_meta("data_format_version").unwrap(),
        Some(DATA_FORMAT_VERSION.to_string())
    );
    let migration_rows: i64 = db
        .conn()
        .query_row("SELECT count(*) FROM schema_migrations", [], |r| r.get(0))
        .unwrap();
    assert_eq!(migration_rows, 1);

    // 二次调用幂等
    let again = db.migrate(dir.path()).unwrap();
    assert!(again.applied.is_empty());
    assert_eq!(again.from_version, 1);
    assert_eq!(again.to_version, 1);
}

#[test]
fn friend_isolation_soft_delete_and_fts_search() {
    let dir = tempdir().unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(dir.path()).unwrap();

    let alice = seed_friend(&db, "Alice");
    let bob = seed_friend(&db, "Bob");
    let conv_a = xuyu_engine::time::new_id();
    let conv_b = xuyu_engine::time::new_id();
    let t0 = now_ms();
    insert_conversation(db.conn(), &conv_a, &alice, t0).unwrap();
    insert_conversation(db.conn(), &conv_b, &bob, t0).unwrap();

    let m1 = xuyu_engine::time::new_id();
    let m2 = xuyu_engine::time::new_id();
    let m3 = xuyu_engine::time::new_id();
    insert_message(
        db.conn(),
        &NewMessage {
            id: &m1,
            friend_id: &alice,
            conversation_id: &conv_a,
            role: "user",
            content: "hello xuyu companion",
            created_at: t0 + 1,
        },
    )
    .unwrap();
    insert_message(
        db.conn(),
        &NewMessage {
            id: &m2,
            friend_id: &alice,
            conversation_id: &conv_a,
            role: "assistant",
            content: "sunny picnic plan",
            created_at: t0 + 2,
        },
    )
    .unwrap();
    insert_message(
        db.conn(),
        &NewMessage {
            id: &m3,
            friend_id: &bob,
            conversation_id: &conv_b,
            role: "assistant",
            content: "hello xuyu from bob",
            created_at: t0 + 3,
        },
    )
    .unwrap();

    // 列表严格按 friend_id 隔离
    let alice_msgs = list_messages(db.conn(), &alice, None, 50, None).unwrap();
    assert_eq!(alice_msgs.len(), 2);
    assert!(alice_msgs.iter().all(|m| m.friend_id == alice));
    let alice_msgs_asc: Vec<_> = alice_msgs.iter().map(|m| m.created_at).collect();
    assert_eq!(alice_msgs_asc, vec![t0 + 2, t0 + 1]);

    // 分页 before_ms
    let older = list_messages(db.conn(), &alice, None, 50, Some(t0 + 2)).unwrap();
    assert_eq!(older.len(), 1);
    assert_eq!(older[0].id, m1);

    // FTS 搜索同样按朋友隔离：bob 的 "hello xuyu from bob" 不应被 alice 搜到
    let hits_a = search_messages(db.conn(), &alice, "xuyu", 20).unwrap();
    assert_eq!(hits_a.len(), 1);
    assert_eq!(hits_a[0].id, m1);
    let hits_picnic = search_messages(db.conn(), &alice, "picnic", 20).unwrap();
    assert_eq!(hits_picnic.len(), 1);
    assert_eq!(hits_picnic[0].id, m2);
    let hits_b = search_messages(db.conn(), &bob, "xuyu", 20).unwrap();
    assert_eq!(hits_b.len(), 1);
    assert_eq!(hits_b[0].id, m3);
    assert!(search_messages(db.conn(), &alice, "", 20).unwrap().is_empty());

    // 用错朋友 id 删消息 → 0 行受影响；用对的 → 1 行，且软删除后 FTS 不再命中
    let wrong = soft_delete_message(db.conn(), &bob, &m1, t0 + 10).unwrap();
    assert_eq!(wrong, 0);
    let deleted = soft_delete_message(db.conn(), &alice, &m1, t0 + 10).unwrap();
    assert_eq!(deleted, 1);
    assert!(search_messages(db.conn(), &alice, "xuyu", 20).unwrap().is_empty());
    let remaining = list_messages(db.conn(), &alice, None, 50, None).unwrap();
    assert_eq!(remaining.len(), 1);

    // 朋友 FTS：名字/签名可搜，改签名后索引同步，软删除后不再命中
    let found = search_friends(db.conn(), "Alice", 10).unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].id, alice);
    let found_by_sig = search_friends(db.conn(), "status", 10).unwrap();
    assert_eq!(found_by_sig.len(), 2);

    db.conn()
        .execute(
            "UPDATE friends SET signature = ?1, updated_at = ?2 WHERE id = ?3",
            params!["renamed moonwalker", t0 + 20, alice],
        )
        .unwrap();
    assert!(search_friends(db.conn(), "status", 10).unwrap().iter().all(|f| f.id != alice));
    assert_eq!(search_friends(db.conn(), "moonwalker", 10).unwrap().len(), 1);

    assert_eq!(soft_delete_friend(db.conn(), &alice, t0 + 30).unwrap(), 1);
    assert!(search_friends(db.conn(), "Alice", 10).unwrap().is_empty());
}

#[test]
fn transaction_rolls_back_on_error_and_commits_on_ok() {
    let dir = tempdir().unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(dir.path()).unwrap();

    let friend_id = xuyu_engine::time::new_id();
    let now = now_ms();
    let result: Result<(), EngineError> = db.with_transaction(|tx| {
        insert_friend(
            tx,
            &Friend {
                id: friend_id.clone(),
                name: "Rollback Me".into(),
                remark: None,
                signature: None,
                created_at: now,
                updated_at: now,
            },
        )?;
        set_setting(tx, "probe", "value", now)?;
        Err(EngineError::Migration("模拟中途失败".into()))
    });
    assert!(result.is_err());

    let count: i64 = db
        .conn()
        .query_row("SELECT count(*) FROM friends", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 0, "失败事务必须整笔回滚");
    assert!(xuyu_engine::db::ops::get_setting(db.conn(), "probe")
        .unwrap()
        .is_none());

    db.with_transaction(|tx| {
        insert_friend(
            tx,
            &Friend {
                id: friend_id.clone(),
                name: "Commit Me".into(),
                remark: None,
                signature: None,
                created_at: now,
                updated_at: now,
            },
        )?;
        set_setting(tx, "probe", "value", now)?;
        Ok(())
    })
    .unwrap();
    let count: i64 = db
        .conn()
        .query_row("SELECT count(*) FROM friends", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 1);
    assert_eq!(
        xuyu_engine::db::ops::get_setting(db.conn(), "probe").unwrap(),
        Some("value".into())
    );
}

#[test]
fn failed_migration_keeps_old_schema_and_snapshot_protects_data() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("xuyu.db");
    let snap_dir = dir.path().join("snapshots");

    let mut db = Database::open(&db_path).unwrap();
    let first = db.migrate(&snap_dir).unwrap();
    assert_eq!(first.applied, vec![1]);

    // 写入一条旧版本数据
    let legacy_id = seed_friend(&db, "LegacyFriend");

    const BAD_V2: Migration = Migration {
        version: 2,
        name: "0002_broken",
        sql: "CREATE TABLE should_rollback (id TEXT);
              INSERT INTO not_existing_table VALUES (1);",
    };
    let chain = [MIGRATIONS[0], BAD_V2];
    let err = db.migrate_with(&snap_dir, &chain).unwrap_err();
    assert!(matches!(err, EngineError::Migration(_)), "错误类型应为 Migration: {err:?}");

    // 失败后：版本不前进、半截 DDL 被回滚、旧的 schema 完好
    assert_eq!(db.schema_version().unwrap(), 1);
    let names = table_names(&db);
    assert!(!names.contains("should_rollback"));
    assert!(names.contains("friends"));

    // 迁移前自动快照已生成，且快照里包含旧数据与旧版本号
    let snaps: Vec<_> = std::fs::read_dir(&snap_dir)
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().map(|e| e == "db").unwrap_or(false))
        .collect();
    assert_eq!(snaps.len(), 1, "升级前应自动生成一份快照");
    let snap_file = &snaps[0];
    assert!(snap_file
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with("pre-migrate-v1-to-v2-"));
    let snap = Database::open(snap_file).unwrap();
    assert_eq!(snap.schema_version().unwrap(), 1);
    let legacy_messages = list_messages(snap.conn(), &legacy_id, None, 10, None).unwrap();
    assert!(legacy_messages.is_empty());
    let found = search_friends(snap.conn(), "LegacyFriend", 10).unwrap();
    assert_eq!(found.len(), 1);

    // 换成合法 v2：正常升级，升级前同样先快照
    const GOOD_V2: Migration = Migration {
        version: 2,
        name: "0002_add_note",
        sql: "CREATE TABLE notes (id TEXT PRIMARY KEY NOT NULL, body TEXT NOT NULL);",
    };
    let ok = db.migrate_with(&snap_dir, &[MIGRATIONS[0], GOOD_V2]).unwrap();
    assert_eq!(ok.from_version, 1);
    assert_eq!(ok.to_version, 2);
    assert_eq!(ok.applied, vec![2]);
    assert!(ok.snapshot.is_some());
    assert_eq!(db.schema_version().unwrap(), 2);
    assert!(table_names(&db).contains("notes"));
    let snap_count = std::fs::read_dir(&snap_dir)
        .unwrap()
        .filter(|e| e.as_ref().unwrap().path().extension().map(|x| x == "db").unwrap_or(false))
        .count();
    assert_eq!(snap_count, 2);

    // 旧数据在升级后依然完整
    assert_eq!(search_friends(db.conn(), "LegacyFriend", 10).unwrap().len(), 1);
}

#[test]
fn migration_chain_must_strictly_increase() {
    let dir = tempdir().unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(&dir.path().join("snap")).unwrap();

    const DUP_A: Migration = Migration {
        version: 2,
        name: "dup_a",
        sql: "SELECT 1;",
    };
    const DUP_B: Migration = Migration {
        version: 2,
        name: "dup_b",
        sql: "SELECT 1;",
    };
    // 版本号重复的待执行迁移链必须被拒绝（不能悄悄跳过或重复执行）
    let err = db
        .migrate_with(&dir.path().join("snap"), &[MIGRATIONS[0], DUP_A, DUP_B])
        .unwrap_err();
    assert!(matches!(err, EngineError::Migration(_)));
    // 被拒绝后版本保持 1
    assert_eq!(db.schema_version().unwrap(), 1);
}

#[test]
fn providers_table_has_no_plaintext_key_column() {
    let dir = tempdir().unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(dir.path()).unwrap();

    let mut stmt = db
        .conn()
        .prepare("PRAGMA table_info(providers)")
        .unwrap();
    let cols: Vec<String> = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert!(cols.contains(&"key_ref".to_string()));
    for col in &cols {
        assert!(
            !matches!(col.as_str(), "api_key" | "key" | "secret" | "apiKey"),
            "providers 不允许存 Key 明文字段：{col}"
        );
    }

    // 每张朋友相关业务表都必须带 friend_id 隔离列
    for table in [
        "conversations",
        "messages",
        "memories",
        "summaries",
        "lorebook_entries",
        "lorebook_triggers",
        "moments",
    ] {
        let mut s = db
            .conn()
            .prepare(&format!("PRAGMA table_info({table})"))
            .unwrap();
        let has_friend: bool = s
            .query_map([], |row| row.get::<_, String>(1))
            .unwrap()
            .any(|c| c.unwrap() == "friend_id");
        assert!(has_friend, "{table} 缺少 friend_id 隔离列");
    }
}
