//! D 组边界条件审计回归：空数据 / 超大 / 损坏 / 坏 settings 水合。
//! 只新增独立文件，不改 A 组正在动的引擎源码；发现的问题在报告中列明。

use rusqlite::params;
use tempfile::tempdir;
use xuyu_engine::backup::{decrypt_blob, encrypt_blob, preview_backup};
use xuyu_engine::chara::{parse_chara_bytes, parse_chara_json};
use xuyu_engine::db::chat_ops::{list_chat_messages, usage_summary};
use xuyu_engine::db::ops::{
    friends_missing_model, get_setting, insert_friend, list_friends_brief, list_providers,
    parse_model_binding, search_friends, search_messages, set_setting, Friend,
};
use xuyu_engine::db::{m9_ops, social_ops, Database};
use xuyu_engine::plugin::read_zip_entries;
use xuyu_engine::time::{new_id, now_ms};
use xuyu_engine::update::parse_manifest;

fn fresh_db() -> (tempfile::TempDir, Database) {
    let dir = tempdir().unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(dir.path()).unwrap();
    (dir, db)
}

fn seed_friend(db: &Database, name: &str) -> String {
    let id = new_id();
    let now = now_ms();
    insert_friend(
        db.conn(),
        &Friend {
            id: id.clone(),
            name: name.to_string(),
            remark: None,
            signature: None,
            created_at: now,
            updated_at: now,
        },
    )
    .unwrap();
    id
}

/// ① 空数据：无朋友/无消息/无服务商/空动态时各列表与统计返回空/零，不报错。
#[test]
fn empty_db_lists_and_stats_are_empty_not_errors() {
    let (_dir, db) = fresh_db();
    let conn = db.conn();
    assert!(list_friends_brief(conn).unwrap().is_empty());
    assert!(list_providers(conn).unwrap().is_empty());
    assert!(friends_missing_model(conn).unwrap().is_empty());
    assert!(social_ops::conversation_overview_list(conn).unwrap().is_empty());
    assert!(social_ops::list_moments(conn, None, 50, None).unwrap().is_empty());
    assert!(social_ops::list_moments(conn, Some("me"), 50, None).unwrap().is_empty());
    assert_eq!(social_ops::count_moments(conn, None).unwrap(), 0);
    assert!(list_chat_messages(conn, "不存在的朋友", 50, None, None).unwrap().is_empty());
    assert_eq!(usage_summary(conn, "不存在的朋友", None).unwrap().total_tokens, 0);
    assert_eq!(get_setting(conn, "不存在的键").unwrap(), None);
    let stats = social_ops::global_stats(conn, 0).unwrap();
    assert_eq!(stats.friend_count, 0);
    assert_eq!(stats.message_count, 0);
    let budget = m9_ops::token_budget_status(conn, 0).unwrap();
    assert_eq!(budget.monthly_budget, 0);
    assert_eq!(budget.month_remaining, -1, "未设预算 = 不限");
    assert!(!budget.warn_80);
}

/// ①② 空/超大搜索词与极端 limit：钳制不崩、不全表误命中。
#[test]
fn search_empty_huge_query_and_extreme_limits() {
    let (_dir, db) = fresh_db();
    let fid = seed_friend(&db, "小絮");
    let conn = db.conn();
    for q in ["", "   ", "%", "___", "\\"] {
        let hits = social_ops::search_all(conn, q, 50).unwrap();
        assert!(hits.friends.is_empty() && hits.messages.is_empty(), "查询 {q:?} 不得误命中");
    }
    let huge = "絮".repeat(100_000);
    // 跨界收口修复：search_all 查询词截断 ~200 字，超长词不再触发 SQLite
    // "LIKE pattern too complex" 报错，按截断词正常返回（无命中）。
    let hits = social_ops::search_all(conn, &huge, u32::MAX).unwrap();
    assert!(hits.friends.is_empty() && hits.messages.is_empty());
    let _ = search_messages(conn, &fid, &huge, u32::MAX).unwrap();
    let _ = search_friends(conn, &huge, 0).unwrap();
    assert!(list_chat_messages(conn, &fid, 0, None, None).unwrap().is_empty());
    assert!(list_chat_messages(conn, &fid, u32::MAX, Some(i64::MIN), Some(i64::MIN))
        .unwrap()
        .is_empty());
}

/// ② 万条历史：分页 limit 封顶 500，复合游标逐页不重不漏（抽查首尾页）。
#[test]
fn ten_thousand_messages_paginate_with_clamped_limit() {
    let (_dir, db) = fresh_db();
    let fid = seed_friend(&db, "历史君");
    let conn = db.conn();
    let conv = new_id();
    let now = now_ms();
    conn.execute(
        "INSERT INTO conversations (id, friend_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)",
        params![conv, fid, now],
    )
    .unwrap();
    conn.execute_batch("BEGIN").unwrap();
    for i in 0..10_000i64 {
        conn.execute(
            "INSERT INTO messages (id, friend_id, conversation_id, role, content, content_type, status, meta, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'user', ?4, 'text', 'done', '{}', ?5, ?5)",
            params![format!("m{i}"), fid, conv, format!("第{i}条"), now + i],
        )
        .unwrap();
    }
    conn.execute_batch("COMMIT").unwrap();

    let page1 = list_chat_messages(conn, &fid, u32::MAX, None, None).unwrap();
    assert_eq!(page1.len(), 500, "limit 必须封顶 500");
    assert_eq!(page1[0].content, "第9999条", "倒序首条为最新");
    let last = page1.last().unwrap();
    let page2 = list_chat_messages(conn, &fid, 500, Some(last.created_at), Some(last.row_id)).unwrap();
    assert_eq!(page2.len(), 500);
    assert_eq!(page2[0].content, "第9499条", "游标下一页紧接上一页末尾");
    // 最旧一页：游标指向第 1 条之前应为空
    let oldest = list_chat_messages(conn, &fid, 500, Some(now), None).unwrap();
    assert!(oldest.is_empty());
}

/// ③ 坏 DB 行：meta 坏 JSON / 空正文 / 极端时间戳的消息仍可列出，不崩整页。
#[test]
fn corrupt_message_rows_do_not_break_listing() {
    let (_dir, db) = fresh_db();
    let fid = seed_friend(&db, "坏行君");
    let conn = db.conn();
    let conv = new_id();
    let now = now_ms();
    conn.execute(
        "INSERT INTO conversations (id, friend_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)",
        params![conv, fid, now],
    )
    .unwrap();
    // meta=NULL 不得被 summary 过滤吞掉（跨界收口修复）。本库 schema meta
    // NOT NULL，NULL 只可能来自导入/旧库的可空列——重建无约束表模拟该来源。
    conn.execute_batch(
        "DROP TRIGGER IF EXISTS messages_fts_ai;
         DROP TRIGGER IF EXISTS messages_fts_ad;
         DROP TRIGGER IF EXISTS messages_fts_au;
         ALTER TABLE messages RENAME TO messages_constrained;
         CREATE TABLE messages AS SELECT * FROM messages_constrained;
         DROP TABLE messages_constrained;",
    )
    .unwrap();
    for (id, content, meta, ts) in [
        ("null-meta", "meta 为 NULL", None, now - 1),
        ("bad-meta", "meta 是坏 JSON", Some("{不是JSON"), now),
        ("empty", "", Some("{}"), now + 1),
        ("ancient", "远古消息", Some("{}"), i64::MIN + 1),
        ("future", "未来消息", Some("{}"), i64::MAX - 1),
        ("summary-like", "正文含 summary 字样", Some("{\"kind\":\"other\"}"), now + 2),
    ] {
        conn.execute(
            "INSERT INTO messages (id, friend_id, conversation_id, role, content, content_type, status, meta, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'user', ?4, 'text', 'done', ?5, ?6, ?6)",
            params![id, fid, conv, content, meta, ts],
        )
        .unwrap();
    }
    let rows = list_chat_messages(conn, &fid, 50, None, None).unwrap();
    assert_eq!(rows.len(), 6, "坏 meta/NULL meta/极端时间戳不得让整页消失或报错");
    assert!(rows.iter().any(|r| r.id == "null-meta" && r.meta.is_none()));
}

/// ③ 坏 settings 值水合：预算/绑定等解析回落安全值，不 panic、不负数误判。
#[test]
fn corrupt_settings_values_fall_back_safely() {
    let (_dir, db) = fresh_db();
    let conn = db.conn();
    for bad in ["", "abc", "-500", "99999999999999999999999", "1.5", "  "] {
        set_setting(conn, "token.budget.monthly_budget", bad, now_ms()).unwrap();
        let s = m9_ops::token_budget_status(conn, 0).unwrap();
        assert!(!s.warn_80, "坏预算 {bad:?} 不得误报 80% 警告");
        assert!(s.month_remaining == -1 || s.month_remaining >= 0);
    }
    // 绑定坏 JSON 一律视为未绑定
    for bad in ["{坏", "{\"providerId\":123}", "  "] {
        assert!(parse_model_binding(Some(bad)).is_none(), "坏绑定 {bad:?}");
    }
    // 跨界收口修复："null"/"[]"/空 providerId 不当 provider id，不误报已绑定。
    for bad in ["null", "[]", "[1]", "{\"providerId\":\"\"}", "{\"providerId\":\"  \"}"] {
        assert!(parse_model_binding(Some(bad)).is_none(), "坏绑定 {bad:?}");
    }
    assert!(parse_model_binding(None).is_none());
}

/// ③ 损坏文件：角色卡/备份预览/插件 zip/更新清单对空、随机、截断输入只报错不 panic。
#[test]
fn corrupt_files_error_instead_of_panicking() {
    assert!(parse_chara_bytes(b"").is_err());
    assert!(parse_chara_bytes(b"\x89PNG\r\n\x1a\n").is_err(), "只有 PNG 签名");
    assert!(parse_chara_bytes(&[0x89, b'P', b'N', b'G', 0, 0, 0, 1]).is_err());
    assert!(parse_chara_json("").is_err());
    assert!(parse_chara_json("null").is_err());
    assert!(parse_chara_json("[1,2,3]").is_err());
    assert!(parse_chara_json(&"{\"name\":\"".to_string()).is_err());
    // 超大角色卡 JSON（>上限）拒绝而非全量解析
    let huge = format!("{{\"name\":\"{}\"}}", "x".repeat(30 * 1024 * 1024));
    assert!(parse_chara_json(&huge).is_err());

    assert!(preview_backup(b"").is_err());
    assert!(preview_backup(b"not a zip at all").is_err());
    assert!(preview_backup(&[0x50, 0x4b, 0x03, 0x04]).is_err(), "截断 zip 头");

    assert!(read_zip_entries(b"").is_err());
    assert!(read_zip_entries(b"PK\x03\x04garbagegarbage").is_err());

    assert!(parse_manifest("").is_err());
    assert!(parse_manifest("{}").is_err());
    assert!(parse_manifest("null").is_err());
    assert!(parse_manifest(
        r#"{"version":"1.0.1","versionCode":"1000005","apkUrl":"https://github.com/a.apk","sha256":"aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899","minSystem":"Android 8"}"#
    )
    .is_err(), "versionCode 字符串型应拒绝");
}

/// ③④ 加密包：截断/篡改/错密码只报错；空明文往返不崩。
#[test]
fn encrypted_blob_truncation_and_wrong_password_error() {
    let blob = encrypt_blob(b"hello boundary", "pw123").unwrap();
    assert_eq!(decrypt_blob(&blob, "pw123").unwrap(), b"hello boundary");
    assert!(decrypt_blob(&blob, "wrong").is_err());
    for cut in [0usize, blob.len() - 1] {
        assert!(decrypt_blob(&blob[..cut], "pw123").is_err(), "截断到 {cut} 字节应报错");
    }
    let mut tampered = blob.clone();
    let last = tampered.len() - 1;
    tampered[last] ^= 0xff;
    assert!(decrypt_blob(&tampered, "pw123").is_err());
    let empty = encrypt_blob(b"", "pw123").unwrap();
    assert_eq!(decrypt_blob(&empty, "pw123").unwrap(), Vec::<u8>::new());
}

/// ⑤ 断网类：市场源为空/非 https 时快速报错（不挂起）；清单源为空同理。
#[tokio::test]
async fn offline_sources_fail_fast_without_hanging() {
    let err = xuyu_engine::plugin::fetch_registry(&[]).await.unwrap_err();
    assert!(err.to_string().contains("无可用市场源"), "{err}");
    let err = xuyu_engine::plugin::fetch_registry(&["http://example.com/r.json".into()])
        .await
        .unwrap_err();
    assert!(err.to_string().contains("https"), "{err}");
    let err = xuyu_engine::update::fetch_manifest(&[]).await.unwrap_err();
    assert!(err.to_string().contains("更新清单获取失败"), "{err}");
    // 下载入口对白名单外地址同步拒绝（不发网络请求）
    let dir = tempdir().unwrap();
    let err = xuyu_engine::update::download_apk("https://evil.example/x.apk", dir.path(), &"a".repeat(64))
        .await
        .unwrap_err();
    assert!(err.to_string().contains("白名单"), "{err}");
}
