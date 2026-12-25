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
    assert_eq!(report.applied, (1..=SCHEMA_VERSION).collect::<Vec<_>>());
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
        "prompt_packs",
        "friend_groups",
        "moment_comments",
        "moment_likes",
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

    assert_eq!(db.schema_version().unwrap(), SCHEMA_VERSION);
    assert_eq!(
        db.get_meta("data_format_version").unwrap(),
        Some(DATA_FORMAT_VERSION.to_string())
    );
    let migration_rows: i64 = db
        .conn()
        .query_row("SELECT count(*) FROM schema_migrations", [], |r| r.get(0))
        .unwrap();
    assert_eq!(migration_rows, SCHEMA_VERSION);

    // 二次调用幂等
    let again = db.migrate(dir.path()).unwrap();
    assert!(again.applied.is_empty());
    assert_eq!(again.from_version, SCHEMA_VERSION);
    assert_eq!(again.to_version, SCHEMA_VERSION);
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
    // 本测试以 v3 为起点（真实链已到 v4，自定义链覆盖其后的行为），故只执行前三个迁移
    let first = db.migrate_with(&snap_dir, &MIGRATIONS[0..3]).unwrap();
    assert_eq!(first.applied, vec![1, 2, 3]);

    // 写入一条旧版本数据
    let legacy_id = seed_friend(&db, "LegacyFriend");

    const BAD_V3: Migration = Migration {
        version: 4,
        name: "0004_broken",
        sql: "CREATE TABLE should_rollback (id TEXT);
              INSERT INTO not_existing_table VALUES (1);",
    };
    let chain = [MIGRATIONS[0], MIGRATIONS[1], MIGRATIONS[2], BAD_V3];
    let err = db.migrate_with(&snap_dir, &chain).unwrap_err();
    assert!(matches!(err, EngineError::Migration(_)), "错误类型应为 Migration: {err:?}");

    // 失败后：版本不前进、半截 DDL 被回滚、旧的 schema 完好
    assert_eq!(db.schema_version().unwrap(), 3);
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
        .starts_with("pre-migrate-v3-to-v4-"));
    let snap = Database::open(snap_file).unwrap();
    assert_eq!(snap.schema_version().unwrap(), 3);
    let legacy_messages = list_messages(snap.conn(), &legacy_id, None, 10, None).unwrap();
    assert!(legacy_messages.is_empty());
    let found = search_friends(snap.conn(), "LegacyFriend", 10).unwrap();
    assert_eq!(found.len(), 1);

    // 换成合法 v3：正常升级，升级前同样先快照
    const GOOD_V3: Migration = Migration {
        version: 4,
        name: "0004_add_note",
        sql: "CREATE TABLE notes (id TEXT PRIMARY KEY NOT NULL, body TEXT NOT NULL);",
    };
    let ok = db.migrate_with(&snap_dir, &[MIGRATIONS[0], MIGRATIONS[1], MIGRATIONS[2], GOOD_V3]).unwrap();
    assert_eq!(ok.from_version, 3);
    assert_eq!(ok.to_version, 4);
    assert_eq!(ok.applied, vec![4]);
    assert!(ok.snapshot.is_some());
    assert_eq!(db.schema_version().unwrap(), 4);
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
        version: 99,
        name: "dup_a",
        sql: "SELECT 1;",
    };
    const DUP_B: Migration = Migration {
        version: 99,
        name: "dup_b",
        sql: "SELECT 1;",
    };
    // 版本号重复的待执行迁移链必须被拒绝（不能悄悄跳过或重复执行）
    let err = db
        .migrate_with(
            &dir.path().join("snap"),
            &[MIGRATIONS[0], MIGRATIONS[1], MIGRATIONS[2], MIGRATIONS[3], MIGRATIONS[4], MIGRATIONS[5], DUP_A, DUP_B],
        )
        .unwrap_err();
    assert!(matches!(err, EngineError::Migration(_)));
    // 被拒绝后版本保持 5
    assert_eq!(db.schema_version().unwrap(), SCHEMA_VERSION);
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

fn seed_cn_friend(db: &Database, name: &str, signature: &str) -> String {
    let id = xuyu_engine::time::new_id();
    let now = now_ms();
    insert_friend(
        db.conn(),
        &Friend {
            id: id.clone(),
            name: name.to_string(),
            remark: None,
            signature: Some(signature.to_string()),
            created_at: now,
            updated_at: now,
        },
    )
    .unwrap();
    id
}

fn seed_cn_message(db: &Database, friend_id: &str, conv_id: &str, content: &str, ts: i64) -> String {
    let id = xuyu_engine::time::new_id();
    insert_message(
        db.conn(),
        &NewMessage {
            id: &id,
            friend_id,
            conversation_id: conv_id,
            role: "user",
            content,
            created_at: ts,
        },
    )
    .unwrap();
    id
}

#[test]
fn chinese_fts_trigram_and_short_query_like_fallback() {
    let dir = tempdir().unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(dir.path()).unwrap();

    let rain = seed_cn_friend(&db, "小雨", "喜欢在公园散步");
    let zhe = seed_cn_friend(&db, "阿哲", "篮球爱好者");
    let conv_r = xuyu_engine::time::new_id();
    let conv_z = xuyu_engine::time::new_id();
    let t0 = now_ms();
    insert_conversation(db.conn(), &conv_r, &rain, t0).unwrap();
    insert_conversation(db.conn(), &conv_z, &zhe, t0).unwrap();

    let m1 = seed_cn_message(&db, &rain, &conv_r, "今天天气真好，我们去公园散步吧", t0 + 1);
    let m2 = seed_cn_message(&db, &rain, &conv_r, "明天天气如何还不确定", t0 + 2);
    let _m3 = seed_cn_message(&db, &zhe, &conv_z, "我在公园跑步", t0 + 3);

    // ≥3 字走 trigram：中文词组整句命中
    let hits = search_messages(db.conn(), &rain, "公园散步", 20).unwrap();
    assert_eq!(hits.len(), 1, "「公园散步」应命中 m1：{hits:?}");
    assert_eq!(hits[0].id, m1);

    // 2 字与 1 字走 LIKE 兜底
    let hits2 = search_messages(db.conn(), &rain, "天气", 20).unwrap();
    assert_eq!(hits2.len(), 2, "「天气」应命中 m1+m2：{hits2:?}");
    assert!(hits2.iter().any(|h| h.id == m2), "m2 应在命中里");
    let hits1 = search_messages(db.conn(), &rain, "天", 20).unwrap();
    assert_eq!(hits1.len(), 2, "单字「天」应命中 m1+m2：{hits1:?}");

    // 朋友隔离：小雨搜「公园」不能串到阿哲的「我在公园跑步」
    let iso = search_messages(db.conn(), &rain, "公园", 20).unwrap();
    assert_eq!(iso.len(), 1);
    assert_eq!(iso[0].id, m1);
    let zhe_hits = search_messages(db.conn(), &zhe, "公园", 20).unwrap();
    assert_eq!(zhe_hits.len(), 1);

    // 软删除后不命中
    assert_eq!(soft_delete_message(db.conn(), &rain, &m1, t0 + 9).unwrap(), 1);
    assert!(search_messages(db.conn(), &rain, "公园散步", 20).unwrap().is_empty());
    assert!(search_messages(db.conn(), &rain, "天气", 20)
        .unwrap()
        .iter()
        .all(|h| h.id != m1));

    // 朋友：中文名/签名可搜（词组 + 短查询），软删除后不命中
    assert_eq!(search_friends(db.conn(), "公园散步", 10).unwrap().len(), 1);
    assert_eq!(search_friends(db.conn(), "小雨", 10).unwrap().len(), 1);
    assert!(search_friends(db.conn(), "篮", 10).unwrap().iter().any(|f| f.id == zhe));
    assert_eq!(soft_delete_friend(db.conn(), &rain, t0 + 10).unwrap(), 1);
    assert!(search_friends(db.conn(), "小雨", 10).unwrap().is_empty());
    assert!(search_friends(db.conn(), "公园散步", 10).unwrap().is_empty());
}

#[test]
fn usage_source_only_allows_real_api_values() {
    let dir = tempdir().unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(dir.path()).unwrap();
    let fid = seed_friend(&db, "UsageFriend");
    let conv = xuyu_engine::time::new_id();
    let t0 = now_ms();
    insert_conversation(db.conn(), &conv, &fid, t0).unwrap();

    // estimated 被 CHECK 拒绝（T5B：只认真实 usage）
    let err = db.conn().execute(
        "INSERT INTO messages (id, friend_id, conversation_id, role, content, usage_source, created_at, updated_at)
         VALUES ('m-est', ?1, ?2, 'assistant', 'x', 'estimated', ?3, ?3)",
        params![fid, conv, t0],
    );
    assert!(err.is_err(), "usage_source='estimated' 必须被拒绝");

    // 'api' 与 NULL 允许
    db.conn().execute(
        "INSERT INTO messages (id, friend_id, conversation_id, role, content, usage_source, created_at, updated_at)
         VALUES ('m-api', ?1, ?2, 'assistant', 'x', 'api', ?3, ?3)",
        params![fid, conv, t0],
    ).unwrap();
    db.conn().execute(
        "INSERT INTO messages (id, friend_id, conversation_id, role, content, created_at, updated_at)
         VALUES ('m-null', ?1, ?2, 'assistant', 'x', ?3, ?3)",
        params![fid, conv, t0],
    ).unwrap();
}

#[test]
fn model_binding_json_roundtrip_and_legacy_provider_id() {
    use xuyu_engine::db::ops::{parse_model_binding, ModelBinding};

    let b = ModelBinding {
        provider_id: "prov-1".into(),
        model: Some("qwen3-32b".into()),
        context_window: Some(131072),
    };
    let json = b.to_json();
    assert_eq!(parse_model_binding(Some(&json)).unwrap(), b);

    // M0 遗留：裸 provider id 也解析为只带 provider_id 的绑定
    let legacy = parse_model_binding(Some("prov-2")).unwrap();
    assert_eq!(legacy.provider_id, "prov-2");
    assert_eq!(legacy.model, None);
    assert_eq!(legacy.context_window, None);

    assert!(parse_model_binding(None).is_none());
    assert!(parse_model_binding(Some("")).is_none());
    assert!(parse_model_binding(Some("{坏 JSON")).is_none());
}

#[test]
fn provider_crud_and_delete_hint_friend_binding() {
    use xuyu_engine::db::ops::{
        friends_using_provider, get_provider, insert_provider, list_providers,
        set_friend_model_binding, soft_delete_provider, update_provider, Provider,
    };

    let dir = tempdir().unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(dir.path()).unwrap();

    let now = now_ms();
    let p = Provider {
        id: "prov-1".into(),
        name: "DeepSeek".into(),
        preset_id: Some("deepseek".into()),
        base_url: "https://api.deepseek.com/v1".into(),
        key_ref: Some("provider:prov-1".into()),
        model: Some("deepseek-chat".into()),
        context_window: Some(65536),
        enabled: true,
        sort_order: 0,
        meta: "{}".into(),
        created_at: now,
        updated_at: now,
    };
    insert_provider(db.conn(), &p).unwrap();

    let got = get_provider(db.conn(), "prov-1").unwrap().unwrap();
    assert_eq!(got.key_ref.as_deref(), Some("provider:prov-1"));
    assert_eq!(list_providers(db.conn()).unwrap().len(), 1);

    let mut updated = got.clone();
    updated.model = Some("deepseek-reasoner".into());
    updated.updated_at = now + 1;
    assert_eq!(update_provider(db.conn(), &updated).unwrap(), 1);
    assert_eq!(
        get_provider(db.conn(), "prov-1").unwrap().unwrap().model,
        Some("deepseek-reasoner".into())
    );

    // 删除提示：两位朋友分别用 JSON 绑定与遗留裸 id 绑定
    let f1 = seed_friend(&db, "BindJson");
    let f2 = seed_friend(&db, "BindLegacy");
    let f3 = seed_friend(&db, "BindOther");
    set_friend_model_binding(
        db.conn(),
        &f1,
        Some(r#"{"provider_id":"prov-1","model":"m1","context_window":null}"#),
        now,
    )
    .unwrap();
    set_friend_model_binding(db.conn(), &f2, Some("prov-1"), now).unwrap();
    set_friend_model_binding(db.conn(), &f3, Some("prov-2"), now).unwrap();

    let users = friends_using_provider(db.conn(), "prov-1").unwrap();
    let names: Vec<_> = users.iter().map(|f| f.name.as_str()).collect();
    assert_eq!(names, vec!["BindJson", "BindLegacy"], "删除提示应含两种绑定写法");

    assert_eq!(soft_delete_provider(db.conn(), "prov-1", now + 2).unwrap(), 1);
    assert!(get_provider(db.conn(), "prov-1").unwrap().is_none());
    assert!(list_providers(db.conn()).unwrap().is_empty());
}

#[test]
fn snapshot_prune_keeps_latest_only() {
    let dir = tempdir().unwrap();
    let snap_dir = dir.path().join("snapshots");
    std::fs::create_dir_all(&snap_dir).unwrap();
    for i in 0..7u64 {
        std::fs::write(
            snap_dir.join(format!("pre-migrate-v1-to-v2-{i}.db")),
            vec![0u8; 8],
        )
        .unwrap();
        // 保证修改时间可区分
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    // 不相关文件不许被删
    std::fs::write(snap_dir.join("user-note.txt"), "keep").unwrap();

    xuyu_engine::db::migrate::prune_snapshots(&snap_dir, 5);
    let left = std::fs::read_dir(&snap_dir)
        .unwrap()
        .filter(|e| {
            e.as_ref()
                .unwrap()
                .path()
                .extension()
                .map(|x| x == "db")
                .unwrap_or(false)
        })
        .count();
    assert_eq!(left, 5, "快照应保留上限 5 份");
    assert!(snap_dir.join("user-note.txt").exists());
    // 保留的是最新的（后写的）
    assert!(snap_dir.join("pre-migrate-v1-to-v2-6.db").exists());
    assert!(snap_dir.join("pre-migrate-v1-to-v2-2.db").exists());
    assert!(!snap_dir.join("pre-migrate-v1-to-v2-1.db").exists());
    assert!(!snap_dir.join("pre-migrate-v1-to-v2-0.db").exists());
}

// ===== M5 修复轮 P0-1：模型绑定口径统一（camelCase 规范 + 旧 snake_case/裸串兼容） =====

#[test]
fn model_binding_parses_camel_snake_and_bare() {
    use xuyu_engine::db::ops::{parse_model_binding, ModelBinding};

    // 规范 camelCase（本轮统一落库口径）
    let b = parse_model_binding(Some(r#"{"providerId":"p1","model":"m","contextWindow":8192}"#)).unwrap();
    assert_eq!(b.provider_id, "p1");
    assert_eq!(b.context_window, Some(8192));

    // 旧 snake_case 数据兼容（修复轮前前端写入）
    let legacy = parse_model_binding(Some(r#"{"provider_id":"p2","model":"m2","context_window":4096}"#)).unwrap();
    assert_eq!(legacy.provider_id, "p2");
    assert_eq!(legacy.model.as_deref(), Some("m2"));

    // M0 裸 provider id 字符串
    let bare = parse_model_binding(Some("p3")).unwrap();
    assert_eq!(bare.provider_id, "p3");

    // 非法 JSON 视为未绑定（不 panic）
    assert!(parse_model_binding(Some("{not-json")).is_none());
    assert!(parse_model_binding(Some("")).is_none());

    // to_json 规范化输出 camelCase
    let out = ModelBinding { provider_id: "p".into(), model: None, context_window: None }.to_json();
    assert!(out.contains("providerId"), "to_json 应输出 camelCase: {out}");
}

#[test]
fn friends_using_provider_matches_both_key_styles() {
    use xuyu_engine::db::ops::{friends_using_provider, set_friend_model_binding};

    let dir = tempdir().unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(dir.path()).unwrap();
    let f_new = seed_friend(&db, "新口径");
    let f_old = seed_friend(&db, "旧口径");

    set_friend_model_binding(db.conn(), &f_new, Some(r#"{"providerId":"pX","model":"m"}"#), now_ms()).unwrap();
    set_friend_model_binding(db.conn(), &f_old, Some(r#"{"provider_id":"pX"}"#), now_ms()).unwrap();

    let hits = friends_using_provider(db.conn(), "pX").unwrap();
    let ids: Vec<&str> = hits.iter().map(|h| h.id.as_str()).collect();
    assert!(ids.contains(&f_new.as_str()), "camelCase 口径应查得到");
    assert!(ids.contains(&f_old.as_str()), "旧 snake_case 口径应查得到（删服务商提示一致）");
}

#[test]
fn set_friend_model_binding_unknown_friend_returns_zero() {
    use xuyu_engine::db::ops::set_friend_model_binding;

    let dir = tempdir().unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(dir.path()).unwrap();
    let n = set_friend_model_binding(db.conn(), "no-such-friend", Some("{}"), now_ms()).unwrap();
    assert_eq!(n, 0, "朋友不存在必须 0 行，由命令层报错而非静默成功");
}

#[test]
fn purge_friend_cascades_moments_memory_raw_triggers() {
    let dir = tempdir().unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(dir.path()).unwrap();
    let fid = seed_friend(&db, "待删");
    let now = now_ms();
    let conn = db.conn();

    // 世界书 entry + 关键词关联（lorebook_triggers 无 deleted_at，FK 无级联）。
    let entry = xuyu_engine::db::ops::LorebookEntry {
        id: xuyu_engine::time::new_id(),
        friend_id: fid.clone(),
        title: "条目".to_string(),
        keywords: vec!["关键词".to_string()],
        content: "内容".to_string(),
        is_constant: true,
        priority: 1,
        order_index: 0,
        enabled: true,
        created_at: now,
        updated_at: now,
    };
    // replace_lorebook 内部会随 entry 建 keyword→trigger 关联，无需手插。
    xuyu_engine::db::ops::replace_lorebook(conn, &fid, std::slice::from_ref(&entry), now).unwrap();
    // 动态（软删表）。
    conn.execute(
        "INSERT INTO moments (id, author_type, friend_id, content, images, created_at, updated_at)
         VALUES ('m1', 'friend', ?1, '动态', '[]', ?2, ?2)",
        params![fid, now],
    )
    .unwrap();
    // 记忆 raw 快照（无 deleted_at）。
    conn.execute(
        "INSERT INTO memory_raw (friend_id, raw_json, updated_at) VALUES (?1, '[]', ?2)",
        params![fid, now],
    )
    .unwrap();

    xuyu_engine::db::ops::purge_friend(conn, &fid, now).unwrap();

    let live: i64 = conn
        .query_row("SELECT COUNT(*) FROM moments WHERE deleted_at IS NULL", [], |r| r.get(0))
        .unwrap();
    assert_eq!(live, 0, "P0-7：moments 必须随删朋友清除");
    let raw: i64 = conn
        .query_row("SELECT COUNT(*) FROM memory_raw WHERE friend_id = ?1", params![fid], |r| r.get(0))
        .unwrap();
    assert_eq!(raw, 0, "P0-7：memory_raw 必须随删朋友清除");
    let trig: i64 = conn
        .query_row("SELECT COUNT(*) FROM lorebook_triggers WHERE friend_id = ?1", params![fid], |r| r.get(0))
        .unwrap();
    assert_eq!(trig, 0, "P0-7：lorebook_triggers 必须随删朋友清除");
}



#[test]
fn memory_save_with_summaries_persists_and_wipe_respects_fk() {
    use xuyu_engine::db::memory_store::SqliteMemoryStore;
    use xuyu_engine::engine::memory::{Entry, MemoryStore, SessionMemory};

    let dir = tempdir().unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(dir.path()).unwrap();
    let fid = seed_friend(&db, "记忆朋友");
    let conn = db.conn();

    // ① 记忆保存含摘要条目必须落库（第五节 P0：旧 INSERT 缺 conversation_id 必失败）。
    let mem_path = dir.path().join("mem.db");
    let mut mem_db = Database::open(&mem_path).unwrap();
    mem_db.migrate(dir.path()).unwrap();
    // mem.db 需同样存在该朋友（summaries.friend_id 外键在迁移时开启约束）。
    insert_friend(
        mem_db.conn(),
        &xuyu_engine::db::ops::Friend {
            id: fid.clone(),
            name: "记忆朋友".to_string(),
            remark: None,
            signature: None,
            created_at: now_ms(),
            updated_at: now_ms(),
        },
    )
    .unwrap();
    let store = SqliteMemoryStore::new(std::sync::Arc::new(std::sync::Mutex::new(mem_db)));
    let _ = (conn, fid.clone());
    let mut sess = SessionMemory::default();
    sess.sum.push(Entry {
        c: "摘要内容".to_string(),
        cat: String::new(),
        from: 1,
        to: 5,
        src_ids: vec![],
        seq: 1,
        ts: now_ms(),
        w: 1.0,
        k: 1,
        tau: 1,
        layer: "mid".to_string(),
        lr: 5,
        imp: 50,
        lu: now_ms(),
        state: String::new(),
        method: "local".to_string(),
        tokens: Some(10),
        title: String::new(),
    });
    store.save_session(&fid, &sess);
    let loaded = store.load_session(&fid);
    assert_eq!(loaded.sum.len(), 1, "第五节 P0：含摘要的记忆保存必须成功落库");
    assert_eq!(loaded.sum[0].c, "摘要内容");
}

#[test]
fn wipe_all_data_works_with_foreign_keys_on() {
    let dir = tempdir().unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(dir.path()).unwrap();
    let fid = seed_friend(&db, "待清");
    let conn = db.conn();
    conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
    // 引 friends 的关联数据（lorebook_triggers/moments）建立外键引用。
    conn.execute(
        "INSERT INTO moments (id, author_type, friend_id, content, images, created_at, updated_at)
         VALUES ('m1', 'friend', ?1, '动态', '[]', 1, 1)",
        params![fid],
    )
    .unwrap();

    // 第五节 P0：外键开启时 wipe 不得违反约束，且整体事务性。
    xuyu_engine::db::ops::wipe_all_data(conn).unwrap();
    let n: i64 = conn
        .query_row("SELECT COUNT(*) FROM friends", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 0, "wipe 后 friends 必须清空");
    let n: i64 = conn
        .query_row("SELECT COUNT(*) FROM moments", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 0, "wipe 后 moments 必须清空");
}

#[test]
fn desktop_export_tolerates_null_columns() {
    let dir = tempdir().unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(dir.path()).unwrap();
    let fid = seed_friend(&db, "空字段朋友");
    let conn = db.conn();
    // 直接把可空列置 NULL（绕过上层默认值），模拟存量脏数据。
    conn.execute(
        "UPDATE friends SET avatar_path = NULL, model_binding = NULL WHERE id = ?1",
        params![fid],
    )
    .unwrap();
    let conv = xuyu_engine::db::chat_ops::ensure_conversation(conn, &fid).unwrap();
    conn.execute(
        "INSERT INTO messages (id, friend_id, conversation_id, role, content, status, total_tokens, meta, created_at, updated_at)
         VALUES ('ms1', ?1, ?2, 'assistant', '回复', 'done', NULL, '{}', 1, 1)",
        params![fid, conv],
    )
    .unwrap();

    // 第五节 P0：NULL 列不得让整包导出失败。
    let bytes = xuyu_engine::desktop::export_desktop(conn, dir.path(), "test").expect("导出必须容忍 NULL 列");
    assert!(!bytes.is_empty());
}



#[test]
fn backup_import_rejects_corrupt_table_json() {
    fn hex_lower(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    let dir = tempdir().unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(dir.path()).unwrap();
    let conn = db.conn();

    // 构造含损坏 friends.json 的备份包（第五节 P0：解析失败必须报错，不得静默当空表）。
    // manifest 给出正确的 sha256（完整性校验通过），坏的是 JSON 本身——
    // 这正是旧实现静默当空表、无声丢数据的路径。
    let bad = b"{ this is not valid json".to_vec();
    use sha2::Digest;
    let hash = {
        let mut h = sha2::Sha256::new();
        h.update(&bad);
        hex_lower(&h.finalize())
    };
    let manifest = serde_json::json!({
        "format": "xuyu-backup",
        "formatVersion": 1,
        "appVersion": "test",
        "schemaVersion": SCHEMA_VERSION,
        "sections": {},
        "files": { "friends.json": hash }
    })
    .to_string();
    let bytes = xuyu_engine::backup::write_zip_stored(&[
        ("manifest.json".to_string(), manifest.into_bytes()),
        ("friends.json".to_string(), bad),
    ]);
    let err = xuyu_engine::backup::import_backup(
        conn,
        dir.path(),
        &bytes,
        xuyu_engine::backup::ImportMode::Merge,
        "test",
    )
    .expect_err("损坏的表 JSON 必须报错");
    assert!(
        err.to_string().contains("解析失败"),
        "错误必须明示解析失败，实际: {err}"
    );
}

/// M5 修复轮 P1-12 回归：usage 账本独立于删除——软删消息的已计费用量仍计入汇总，
/// 删除聊天记录不改变历史消耗事实（旧实现汇总带已删过滤，删完统计凭空变少）。
#[test]
fn usage_summary_counts_soft_deleted_rows() {
    use xuyu_engine::db::chat_ops::{
        ensure_conversation, insert_chat_message, soft_delete_chat_message, usage_summary,
        NewChatMessage,
    };

    let dir = tempdir().unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(dir.path()).unwrap();
    let fid = seed_friend(&db, "账本");
    let conn = db.conn();
    let cid = ensure_conversation(conn, &fid).unwrap();
    for id in ["m1", "m2"] {
        insert_chat_message(conn, &NewChatMessage {
            id,
            friend_id: &fid,
            conversation_id: &cid,
            role: "assistant",
            content: "回复",
            status: "done",
            reply_group_id: None,
            usage_input: Some(10),
            usage_output: Some(20),
            usage_total: Some(30),
            usage_source: Some("api"),
            model: Some("m"),
            meta: None,
            created_at: now_ms(),
        })
        .unwrap();
    }
    soft_delete_chat_message(conn, &fid, "m1").unwrap();
    let sum = usage_summary(conn, &fid, None).unwrap();
    assert_eq!(
        sum.total_tokens, 60,
        "删除后账本仍应合计两条已计费用量（旧实现只剩一条）"
    );
}


/// M5 修复轮 P1-24：降级拒绝——库版本高于本版支持时拒绝打开，绝不静默放行损坏数据。
#[test]
fn migrate_rejects_newer_schema_version() {
    let dir = tempdir().unwrap();
    let mut db = Database::open(&dir.path().join("xuyu.db")).unwrap();
    db.migrate(&dir.path().join("snap")).unwrap();
    db.conn()
        .execute(
            "UPDATE schema_meta SET value = '9999' WHERE key = 'schema_version'",
            [],
        )
        .unwrap();
    let err = db.migrate(&dir.path().join("snap")).unwrap_err();
    let msg = format!("{err:?}");
    assert!(msg.contains("数据来自更新版本"), "降级必须明示拒绝: {msg}");
}

#[test]
fn wipe_and_purge_clear_m9_tables() {
    let dir = tempdir().unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(dir.path()).unwrap();
    let fid = seed_friend(&db, "待删");
    let other = seed_friend(&db, "留下");
    let now = now_ms();
    let conn = db.conn();

    // 两位朋友的动态 + 互动 + 专属/全局提示词包 + 分组。
    for (mid, owner) in [("mo-del", &fid), ("mo-keep", &other)] {
        conn.execute(
            "INSERT INTO moments (id, author_type, friend_id, content, images, created_at, updated_at)
             VALUES (?1, 'friend', ?2, '动态', '[]', ?3, ?3)",
            params![mid, owner, now],
        )
        .unwrap();
    }
    conn.execute(
        "INSERT INTO prompt_packs (id, name, content, scope, friend_id, enabled, order_index, created_at, updated_at)
         VALUES ('pp-del', '专属', 'c', 'friend', ?1, 1, 0, ?2, ?2),
                ('pp-keep', '他人专属', 'c', 'friend', ?3, 1, 1, ?2, ?2),
                ('pp-global', '全局', 'c', 'global', NULL, 1, 2, ?2, ?2)",
        params![fid, now, other],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO friend_groups (id, name, sort_order, created_at, updated_at)
         VALUES ('g1', '分组', 0, ?1, ?1)",
        params![now],
    )
    .unwrap();
    // 评论：我评他的动态、他评别人的动态、我评别人的动态（应留）。
    conn.execute(
        "INSERT INTO moment_comments (id, moment_id, author_kind, author_friend_id, content, created_at)
         VALUES ('mc1', 'mo-del', 'me', NULL, '评他的', ?1),
                ('mc2', 'mo-keep', 'friend', ?2, '他评的', ?1),
                ('mc3', 'mo-keep', 'me', NULL, '评别人的', ?1)",
        params![now, fid],
    )
    .unwrap();
    // 点赞：我赞他的动态、他赞别人的动态、我赞别人的动态（应留）。
    conn.execute(
        "INSERT INTO moment_likes (moment_id, liker_kind, liker_friend_id, created_at)
         VALUES ('mo-del', 'me', NULL, ?1),
                ('mo-keep', 'friend', ?2, ?1),
                ('mo-keep', 'me', NULL, ?1)",
        params![now, fid],
    )
    .unwrap();

    // 删朋友：专属包/相关评论软删、相关点赞硬删；全局包、他人数据、分组保留。
    xuyu_engine::db::ops::purge_friend(conn, &fid, now).unwrap();
    let live_packs: Vec<String> = {
        let mut stmt = conn
            .prepare("SELECT id FROM prompt_packs WHERE deleted_at IS NULL ORDER BY id")
            .unwrap();
        stmt.query_map([], |r| r.get::<_, String>(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    };
    assert_eq!(live_packs, vec!["pp-global", "pp-keep"], "删朋友只清其专属提示词包");
    let live_comments: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM moment_comments WHERE deleted_at IS NULL",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(live_comments, 1, "只剩我评别人动态的评论");
    let likes: i64 = conn
        .query_row("SELECT COUNT(*) FROM moment_likes", [], |r| r.get(0))
        .unwrap();
    assert_eq!(likes, 1, "只剩我赞别人动态的点赞");
    let groups: i64 = conn
        .query_row("SELECT COUNT(*) FROM friend_groups WHERE deleted_at IS NULL", [], |r| r.get(0))
        .unwrap();
    assert_eq!(groups, 1, "删朋友不删全局分组实体");

    // 清空全部数据：新四表一并清空（含软删行）。
    xuyu_engine::db::ops::wipe_all_data(conn).unwrap();
    for table in ["prompt_packs", "friend_groups", "moment_comments", "moment_likes"] {
        let n: i64 = conn
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 0, "wipe 后 {table} 必须清空");
    }
}
