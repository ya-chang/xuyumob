//! 后端缺口全查回归：zip 恶意包、备份往返、插件 scope 覆盖、搜索转义、
//! 记忆钳制、usage 软删、purge 清理、单朋友包覆盖、预览净化。

use rusqlite::params;
use tempfile::tempdir;
use xuyu_engine::backup::{
    export_backup, export_friend_pack, import_backup, import_friend_pack, write_zip_stored,
    BackupSections, FriendPackSections, ImportMode,
};
use xuyu_engine::db::ops::{insert_friend, purge_friend, Friend};
use xuyu_engine::db::{m9_ops, social_ops, Database};
use xuyu_engine::plugin::{plugin_scope_allows, read_zip_entries, valid_plugin_scope};
use xuyu_engine::time::{new_id, now_ms};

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

fn seed_message(db: &Database, friend_id: &str, content: &str) -> String {
    let conv = new_id();
    let now = now_ms();
    db.conn()
        .execute(
            "INSERT INTO conversations (id, friend_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)",
            params![conv, friend_id, now],
        )
        .unwrap();
    let id = new_id();
    db.conn()
        .execute(
            "INSERT INTO messages (id, friend_id, conversation_id, role, content, content_type, status, meta, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'user', ?4, 'text', 'done', '{}', ?5, ?5)",
            params![id, friend_id, conv, content, now],
        )
        .unwrap();
    id
}

#[test]
fn zip_duplicate_entries_rejected() {
    let zip = write_zip_stored(&[
        ("a.txt".to_string(), b"one".to_vec()),
        ("a.txt".to_string(), b"two".to_vec()),
    ]);
    assert!(read_zip_entries(&zip).is_err(), "重名条目必须整包拒绝");
}

#[test]
fn zip_truncated_central_directory_does_not_panic() {
    let mut zip = write_zip_stored(&[("a.txt".to_string(), b"hello".to_vec())]);
    // 篡改中央目录文件名长度为极大值：旧实现切片越界 panic。
    let pos = zip
        .windows(4)
        .position(|w| w == [0x50, 0x4b, 0x01, 0x02])
        .unwrap();
    zip[pos + 28] = 0xFF;
    zip[pos + 29] = 0xFF;
    assert!(read_zip_entries(&zip).is_err());
}

#[test]
fn backup_roundtrip_preserves_base64_prefixed_content() {
    let (dir, db) = fresh_db();
    let fid = seed_friend(&db, "甲");
    seed_message(&db, &fid, "base64:SGVsbG8sIHdvcmxkIQ==");
    let bytes = export_backup(db.conn(), dir.path(), &BackupSections::default(), "test").unwrap();

    let (dir2, db2) = fresh_db();
    import_backup(db2.conn(), dir2.path(), &bytes, ImportMode::Overwrite, "test").unwrap();
    let content: String = db2
        .conn()
        .query_row("SELECT content FROM messages LIMIT 1", [], |r| r.get(0))
        .unwrap();
    assert_eq!(content, "base64:SGVsbG8sIHdvcmxkIQ==", "TEXT 列不得按 base64 解码");
}

#[test]
fn plugin_scope_settings_override_wins_and_invalid_fails_closed() {
    let (_dir, db) = fresh_db();
    let conn = db.conn();
    assert!(valid_plugin_scope(""));
    assert!(valid_plugin_scope("global"));
    assert!(valid_plugin_scope("friend:abc"));
    assert!(!valid_plugin_scope("friend:"));
    assert!(!valid_plugin_scope("everyone"));

    // 无覆盖：认 manifest。
    assert!(plugin_scope_allows(conn, "p1", "global", "f1"));
    assert!(!plugin_scope_allows(conn, "p1", "friend:f2", "f1"));

    // 覆盖 global→friend:f2 后只对 f2 生效。
    xuyu_engine::db::ops::set_setting(conn, "plugin.scope.p1", "friend:f2", now_ms()).unwrap();
    assert!(!plugin_scope_allows(conn, "p1", "global", "f1"));
    assert!(plugin_scope_allows(conn, "p1", "global", "f2"));

    // 非法覆盖 fail-closed，不回落全局。
    xuyu_engine::db::ops::set_setting(conn, "plugin.scope.p1", "garbage", now_ms()).unwrap();
    assert!(!plugin_scope_allows(conn, "p1", "global", "f1"));
}

#[test]
fn prompt_pack_reorder_quote_id_no_injection_and_no_duplicate_inject() {
    let (_dir, db) = fresh_db();
    let fid = seed_friend(&db, "甲");
    let pack_id = m9_ops::save_prompt_pack(db.conn(), None, "包", "内容X", "global", None, true).unwrap();
    // 含引号的 id 不得拼进 SQL（旧实现注入/报错）。
    m9_ops::reorder_prompt_packs(
        db.conn(),
        &[pack_id.clone(), "x'); DROP TABLE prompt_packs;--".to_string()],
    )
    .unwrap();
    let count: i64 = db
        .conn()
        .query_row("SELECT COUNT(*) FROM prompt_packs", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 1);
    // order 重复不重复注入。
    let (block, _) =
        m9_ops::prompt_pack_block_for(db.conn(), &fid, &[pack_id.clone(), pack_id.clone()])
            .unwrap();
    assert_eq!(block.matches("内容X").count(), 1);
}

#[test]
fn search_percent_does_not_match_everything() {
    let (_dir, db) = fresh_db();
    let fid = seed_friend(&db, "甲");
    seed_message(&db, &fid, "普通消息一");
    seed_message(&db, &fid, "折扣 50% 优惠");
    let hits = social_ops::search_all(db.conn(), "%", 20).unwrap();
    assert_eq!(hits.messages.len(), 1, "搜 % 只应命中含 % 的消息");
    let hits = social_ops::search_all(db.conn(), "_", 20).unwrap();
    assert_eq!(hits.messages.len(), 0);
}

#[test]
fn list_moments_deleted_friend_author_not_me() {
    let (_dir, db) = fresh_db();
    let fid = seed_friend(&db, "已删朋友");
    let now = now_ms();
    db.conn()
        .execute(
            "INSERT INTO moments (id, author_type, friend_id, content, images, visibility, created_at, updated_at)
             VALUES ('m1', 'friend', ?1, 'hi', '[]', 'all', ?2, ?2)",
            params![fid, now],
        )
        .unwrap();
    db.conn()
        .execute("UPDATE friends SET deleted_at=?2 WHERE id=?1", params![fid, now])
        .unwrap();
    let rows = social_ops::list_moments(db.conn(), None, 10, None).unwrap();
    assert_eq!(rows[0].author_name, "朋友");
}

#[test]
fn preview_sanitizes_data_urls() {
    assert_eq!(social_ops::sanitize_preview("data:image/png;base64,AAAA"), "[图片]");
    assert_eq!(social_ops::sanitize_preview("data:audio/mpeg;base64,AAAA"), "[语音]");
    assert_eq!(social_ops::sanitize_preview("data:application/pdf;base64,AA"), "[附件]");
    assert_eq!(social_ops::sanitize_preview("你好"), "你好");
}

#[test]
fn memory_inject_tokens_clamped_and_anchor_validates_friend() {
    let (_dir, db) = fresh_db();
    let fid = seed_friend(&db, "甲");
    // 默认三层预算 600 + 摘要独立上限 200 = 注入合计钳制 800。
    m9_ops::record_inject_tokens(db.conn(), &fid, 99999).unwrap();
    let stats = m9_ops::memory_stats(db.conn(), &fid).unwrap();
    assert_eq!(stats.last_inject_tokens, 800);
    // 用户调大预算（settings memory.token_budget=2000）：钳制随之为 2200。
    xuyu_engine::db::ops::set_setting(db.conn(), "memory.token_budget", "2000", now_ms()).unwrap();
    m9_ops::record_inject_tokens(db.conn(), &fid, 99999).unwrap();
    assert_eq!(m9_ops::memory_stats(db.conn(), &fid).unwrap().last_inject_tokens, 2200);
    // 调小到下限 200：已落库的 2200 展示时按 200+200=400 钳制。
    xuyu_engine::db::ops::set_setting(db.conn(), "memory.token_budget", "200", now_ms()).unwrap();
    assert_eq!(m9_ops::memory_stats(db.conn(), &fid).unwrap().last_inject_tokens, 400);
    assert!(m9_ops::add_anchor(db.conn(), "不存在的朋友", "锚点").is_err());
}

#[test]
fn usage_summary_is_billing_ledger_including_soft_deleted() {
    let (_dir, db) = fresh_db();
    let fid = seed_friend(&db, "甲");
    let mid = seed_message(&db, &fid, "hi");
    db.conn()
        .execute(
            "UPDATE messages SET role='assistant', input_tokens=10, output_tokens=5,
                    total_tokens=15, usage_source='api' WHERE id=?1",
            params![mid],
        )
        .unwrap();
    let s = xuyu_engine::db::chat_ops::usage_summary(db.conn(), &fid, None).unwrap();
    assert_eq!(s.total_tokens, 15);
    db.conn()
        .execute("UPDATE messages SET deleted_at=?2 WHERE id=?1", params![mid, now_ms()])
        .unwrap();
    let s = xuyu_engine::db::chat_ops::usage_summary(db.conn(), &fid, None).unwrap();
    assert_eq!(s.total_tokens, 15, "计费账本口径：已计费用量软删后仍计");
}

#[test]
fn purge_friend_clears_per_friend_settings_and_plugin_scope() {
    let (_dir, db) = fresh_db();
    let fid = seed_friend(&db, "甲");
    let conn = db.conn();
    xuyu_engine::db::ops::set_setting(conn, &format!("memory.inject.{fid}"), "1", now_ms())
        .unwrap();
    xuyu_engine::db::ops::set_setting(conn, "plugin.scope.p1", &format!("friend:{fid}"), now_ms())
        .unwrap();
    purge_friend(conn, &fid, now_ms()).unwrap();
    let left: i64 = conn
        .query_row("SELECT COUNT(*) FROM settings", [], |r| r.get(0))
        .unwrap();
    assert_eq!(left, 0);
}

#[test]
fn friend_pack_carries_prompt_packs_comments_and_likes() {
    let (dir, db) = fresh_db();
    let fid = seed_friend(&db, "甲");
    m9_ops::save_prompt_pack(db.conn(), None, "专属包", "专属内容", "friend", Some(&fid), true).unwrap();
    let now = now_ms();
    db.conn()
        .execute(
            "INSERT INTO moments (id, author_type, friend_id, content, images, visibility, created_at, updated_at)
             VALUES ('m1', 'friend', ?1, '动态', '[]', 'all', ?2, ?2)",
            params![fid, now],
        )
        .unwrap();
    db.conn()
        .execute(
            "INSERT INTO moment_comments (id, moment_id, author_kind, author_friend_id, content, created_at)
             VALUES ('c1', 'm1', 'me', NULL, '评论', ?1)",
            params![now],
        )
        .unwrap();
    db.conn()
        .execute(
            "INSERT INTO moment_likes (moment_id, liker_kind, liker_friend_id, created_at)
             VALUES ('m1', 'me', NULL, ?1)",
            params![now],
        )
        .unwrap();

    let (bytes, _) = export_friend_pack(
        db.conn(),
        dir.path(),
        &fid,
        &FriendPackSections::default(),
        "test",
        None,
        false,
    )
    .unwrap();

    let (dir2, db2) = fresh_db();
    import_friend_pack(db2.conn(), dir2.path(), &bytes, None, ImportMode::Merge, "test").unwrap();
    let packs: i64 = db2
        .conn()
        .query_row("SELECT COUNT(*) FROM prompt_packs WHERE scope='friend'", [], |r| r.get(0))
        .unwrap();
    let comments: i64 = db2
        .conn()
        .query_row("SELECT COUNT(*) FROM moment_comments", [], |r| r.get(0))
        .unwrap();
    let likes: i64 = db2
        .conn()
        .query_row("SELECT COUNT(*) FROM moment_likes", [], |r| r.get(0))
        .unwrap();
    assert_eq!((packs, comments, likes), (1, 1, 1));
}

#[test]
fn toggle_like_and_moment_social_reject_missing_moment() {
    let (_dir, db) = fresh_db();
    assert!(m9_ops::toggle_like(db.conn(), "不存在").is_err());
    assert!(m9_ops::moment_social(db.conn(), "不存在").is_err());
}

#[test]
fn migration_v6_indexes_exist() {
    let (_dir, db) = fresh_db();
    assert_eq!(db.schema_version().unwrap(), 6);
    let n: i64 = db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%_time_deleted'
             OR name IN ('idx_messages_usage','idx_conversations_list','idx_friends_name_alive',
                         'idx_prompt_packs_order','idx_moment_likes_liker')",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(n, 6);
}
