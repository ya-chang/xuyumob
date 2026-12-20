//! M1-C 朋友资料 / 世界书 / 删除级联测试（朋友隔离原语延续 M0 纪律）。

use rusqlite::params;
use tempfile::tempdir;
use xuyu_engine::db::ops::{
    find_friend_by_name, get_friend_full, insert_friend_full, list_friends_full, list_lorebook,
    purge_friend, replace_lorebook, update_friend_full, FriendFull, LorebookEntry,
};
use xuyu_engine::db::Database;
use xuyu_engine::time::{new_id, now_ms};

fn setup() -> (tempfile::TempDir, Database) {
    let dir = tempdir().unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(dir.path()).unwrap();
    (dir, db)
}

fn full_friend(name: &str) -> FriendFull {
    let now = now_ms();
    FriendFull {
        id: new_id(),
        name: name.to_string(),
        remark: Some("备注".to_string()),
        avatar_path: Some("data:image/png;base64,AAAA".to_string()),
        cover_path: None,
        signature: Some("今天也要好好说话".to_string()),
        gender: Some("女".to_string()),
        age: Some(22),
        birthday: Some("03-15".to_string()),
        region: Some("杭州".to_string()),
        tags: r#"["温柔"]"#.to_string(),
        group_name: Some("朋友".to_string()),
        persona: r#"{"mode":"structured","fields":{"personality":"温柔"},"text":""}"#.to_string(),
        schedule: r#"{"start":"08:00","end":"22:00"}"#.to_string(),
        model_binding: None,
        is_pinned: false,
        is_muted: false,
        sort_order: 0,
        created_at: now,
        updated_at: now,
    }
}

#[test]
fn friend_full_insert_get_update_list() {
    let (_dir, db) = setup();
    let mut f = full_friend("小雨");
    insert_friend_full(db.conn(), &f).unwrap();

    let got = get_friend_full(db.conn(), &f.id).unwrap().unwrap();
    assert_eq!(got.name, "小雨");
    assert_eq!(got.age, Some(22));
    assert_eq!(got.persona, f.persona);
    assert_eq!(list_friends_full(db.conn()).unwrap().len(), 1);

    f.name = "小雨改".to_string();
    f.updated_at = now_ms();
    assert_eq!(update_friend_full(db.conn(), &f).unwrap(), 1);
    let got = get_friend_full(db.conn(), &f.id).unwrap().unwrap();
    assert_eq!(got.name, "小雨改");

    // 重名检查：同名命中、exclude_id 排除自己
    let other = full_friend("小雪");
    insert_friend_full(db.conn(), &other).unwrap();
    assert!(find_friend_by_name(db.conn(), "小雪", None).unwrap().is_some());
    assert!(find_friend_by_name(db.conn(), "小雪", Some(&other.id)).unwrap().is_none());
    assert!(find_friend_by_name(db.conn(), "不存在", None).unwrap().is_none());
}

#[test]
fn purge_friend_cascades_all_tables() {
    let (_dir, db) = setup();
    let f = full_friend("小雨");
    insert_friend_full(db.conn(), &f).unwrap();
    let now = now_ms();
    let conv = new_id();
    let msg = new_id();
    let mem = new_id();
    let sum = new_id();
    let entry = new_id();
    db.conn()
        .execute(
            "INSERT INTO conversations (id, friend_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)",
            params![conv, f.id, now],
        )
        .unwrap();
    db.conn()
        .execute(
            "INSERT INTO messages (id, friend_id, conversation_id, role, content, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'user', '你好', ?4, ?4)",
            params![msg, f.id, conv, now],
        )
        .unwrap();
    db.conn()
        .execute(
            "INSERT INTO memories (id, friend_id, content, created_at, updated_at) VALUES (?1, ?2, '事实', ?3, ?3)",
            params![mem, f.id, now],
        )
        .unwrap();
    db.conn()
        .execute(
            "INSERT INTO summaries (id, friend_id, conversation_id, content, created_at, updated_at)
             VALUES (?1, ?2, ?3, '摘要', ?4, ?4)",
            params![sum, f.id, conv, now],
        )
        .unwrap();
    replace_lorebook(
        db.conn(),
        &f.id,
        &[LorebookEntry {
            id: entry.clone(),
            friend_id: f.id.clone(),
            title: "世界".to_string(),
            keywords: vec!["公园".to_string()],
            content: "公园有一只猫".to_string(),
            is_constant: false,
            priority: 100,
            order_index: 0,
            enabled: true,
            created_at: now,
            updated_at: now,
        }],
        now,
    )
    .unwrap();

    // M5 修复轮 P0-7：级联补全 moments（软删）与 memory_raw/lorebook_triggers（硬删）后，
    // 命中行数 = 6 张软删表 + 1 条世界书关键词关联（硬删）。
    assert_eq!(purge_friend(db.conn(), &f.id, now_ms()).unwrap(), 7);
    assert!(get_friend_full(db.conn(), &f.id).unwrap().is_none());
    assert!(list_lorebook(db.conn(), &f.id).unwrap().is_empty());
    let remaining: i64 = db
        .conn()
        .query_row(
            "SELECT count(*) FROM messages WHERE friend_id = ?1 AND deleted_at IS NULL",
            params![f.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(remaining, 0);
    // 重复删除是 no-op
    assert_eq!(purge_friend(db.conn(), &f.id, now_ms()).unwrap(), 0);
}

#[test]
fn replace_lorebook_rebuilds_entries_and_triggers() {
    let (_dir, db) = setup();
    let f = full_friend("小雨");
    insert_friend_full(db.conn(), &f).unwrap();
    let now = now_ms();
    let mk = |id: &str, kw: &[&str], content: &str, idx: i64| LorebookEntry {
        id: id.to_string(),
        friend_id: f.id.clone(),
        title: format!("条目{idx}"),
        keywords: kw.iter().map(|s| s.to_string()).collect(),
        content: content.to_string(),
        is_constant: false,
        priority: 100,
        order_index: idx,
        enabled: true,
        created_at: now,
        updated_at: now,
    };
    replace_lorebook(
        db.conn(),
        &f.id,
        &[mk("e1", &["公园", "猫"], "公园的猫", 0), mk("e2", &["雨"], "雨天", 1)],
        now,
    )
    .unwrap();
    let list = list_lorebook(db.conn(), &f.id).unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[0].keywords, vec!["公园", "猫"]);
    let triggers: i64 = db
        .conn()
        .query_row(
            "SELECT count(*) FROM lorebook_triggers WHERE friend_id = ?1",
            params![f.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(triggers, 3);

    // 全量替换：旧条目消失、触发索引同步重建
    replace_lorebook(db.conn(), &f.id, &[mk("e3", &["雪"], "雪天", 0)], now).unwrap();
    let list = list_lorebook(db.conn(), &f.id).unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].id, "e3");
    let triggers: i64 = db
        .conn()
        .query_row(
            "SELECT count(*) FROM lorebook_triggers WHERE friend_id = ?1",
            params![f.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(triggers, 1);
}
