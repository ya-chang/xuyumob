// M3 审计③：社交层自动化测试（此前 social_ops 零测试）。
// 覆盖：会话排序/置顶未读、删会话保留朋友、清空记录语义、搜索命中与隔离、
// 统计口径（含审计④ 组末去重、审计⑫ 相识天数）、示例朋友种子幂等、动态 CRUD 与作者隔离。

use rusqlite::params;
use tempfile::tempdir;
use xuyu_engine::db::ops::{insert_friend, insert_message, Friend, NewMessage};
use xuyu_engine::db::social_ops;
use xuyu_engine::db::Database;
use xuyu_engine::time::{new_id, now_ms};

fn setup() -> (Database, tempfile::TempDir) {
    let dir = tempdir().unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(dir.path()).unwrap();
    (db, dir)
}

fn seed_friend(db: &Database, name: &str, created_at: i64) -> String {
    let id = new_id();
    insert_friend(
        db.conn(),
        &Friend {
            id: id.clone(),
            name: name.to_string(),
            remark: None,
            signature: Some(format!("{name} 的签名")),
            created_at,
            updated_at: created_at,
        },
    )
    .unwrap();
    id
}

fn add_msg(db: &Database, friend_id: &str, role: &str, content: &str, ts: i64) -> String {
    // conversations 外键前置：先确保会话行存在。
    db.conn()
        .execute(
            "INSERT OR IGNORE INTO conversations (id, friend_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)",
            params![format!("conv-{friend_id}"), friend_id, ts],
        )
        .unwrap();
    let id = new_id();
    insert_message(
        db.conn(),
        &NewMessage {
            id: &id,
            friend_id,
            conversation_id: &format!("conv-{friend_id}"),
            role,
            content,
            created_at: ts,
        },
    )
    .unwrap();
    id
}

fn set_usage(db: &Database, msg_id: &str, input: i64, output: i64, group: &str) {
    db.conn()
        .execute(
            "UPDATE messages SET usage_source = 'api', input_tokens = ?2, output_tokens = ?3,
                    total_tokens = ?2 + ?3, reply_group_id = ?4 WHERE id = ?1",
            params![msg_id, input, output, group],
        )
        .unwrap();
}

fn touch(db: &Database, friend_id: &str, role: &str, preview: &str, at: i64, inc_unread: bool) {
    social_ops::conversation_touch(db.conn(), friend_id, role, preview, "done", at, inc_unread).unwrap();
}

#[test]
fn conversation_overview_pinned_first_then_recent_unread_not_first() {
    let (db, _dir) = setup();
    let now = now_ms();
    let a = seed_friend(&db, "阿甲", now - 3000);
    let b = seed_friend(&db, "阿乙", now - 2000);
    let c = seed_friend(&db, "阿丙", now - 1000);
    // a 最新但不置顶；b 较旧但置顶；c 最旧未读最多。
    touch(&db, &a, "assistant", "a 最新", now - 1000, false);
    touch(&db, &b, "assistant", "b 置顶", now - 5000, false);
    touch(&db, &c, "assistant", "c 未读", now - 8000, true);
    touch(&db, &c, "assistant", "c 未读2", now - 7000, true);
    social_ops::conversation_set_flags(db.conn(), &b, Some(true), None).unwrap();

    let list = social_ops::conversation_overview_list(db.conn()).unwrap();
    let ids: Vec<&str> = list.iter().map(|x| x.friend_id.as_str()).collect();
    // 置顶优先（组内按时间倒序），其余按时间倒序；未读不提前。
    assert_eq!(ids, vec![b.as_str(), a.as_str(), c.as_str()]);
    assert!(list[0].pinned);
    assert_eq!(list[2].unread, 2);
    // 未读清零
    social_ops::conversation_mark_read(db.conn(), &c).unwrap();
    let list = social_ops::conversation_overview_list(db.conn()).unwrap();
    assert_eq!(list.iter().find(|x| x.friend_id == c).unwrap().unread, 0);
}

#[test]
fn delete_conversation_keeps_friend_and_clear_preserves_flags() {
    let (db, _dir) = setup();
    let now = now_ms();
    let a = seed_friend(&db, "阿甲", now);
    add_msg(&db, &a, "user", "你好", now - 1000);
    touch(&db, &a, "user", "你好", now - 1000, false);
    social_ops::conversation_set_flags(db.conn(), &a, Some(true), Some(true)).unwrap();
    social_ops::conversation_set_draft(db.conn(), &a, Some("草稿"), Some("引用")).unwrap();

    // 清空聊天记录（P06）：消息没了，但置顶/免打扰/草稿保留（审计⑫）。
    // 会话列表只显示有过消息的会话（overview 过滤 last_message_at），故直接查库断言状态。
    let n = social_ops::conversation_clear(db.conn(), &a).unwrap();
    assert_eq!(n, 1);
    let (pinned, muted, draft): (i64, i64, Option<String>) = db
        .conn()
        .query_row(
            "SELECT is_pinned, is_muted, draft FROM conversations WHERE friend_id = ?1 AND deleted_at IS NULL",
            params![a],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!((pinned, muted), (1, 1));
    assert_eq!(draft.as_deref(), Some("草稿"));

    // 删除会话（P01）：会话行隐藏、草稿清空；朋友保留可重新发起。
    social_ops::conversation_delete(db.conn(), &a).unwrap();
    let list = social_ops::conversation_overview_list(db.conn()).unwrap();
    assert!(list.iter().find(|x| x.friend_id == a).is_none());
    let friend_alive: i64 = db
        .conn()
        .query_row("SELECT COUNT(*) FROM friends WHERE id = ?1 AND deleted_at IS NULL", params![a], |r| r.get(0))
        .unwrap();
    assert_eq!(friend_alive, 1);
}

#[test]
fn search_all_hits_friends_and_messages_with_isolation() {
    let (db, _dir) = setup();
    let now = now_ms();
    let a = seed_friend(&db, "林小满", now);
    let b = seed_friend(&db, "陈默", now);
    add_msg(&db, &a, "user", "今天在画展看到一幅很棒的画", now - 2000);
    add_msg(&db, &b, "user", "明天一起去爬山吧", now - 1000);

    let hits = social_ops::search_all(db.conn(), "画展", 20).unwrap();
    assert_eq!(hits.friends.len(), 0);
    assert_eq!(hits.messages.len(), 1);
    assert_eq!(hits.messages[0].friend_id, a);

    let hits = social_ops::search_all(db.conn(), "林小满", 20).unwrap();
    assert_eq!(hits.friends.len(), 1);
    assert_eq!(hits.friends[0].friend_id, a);

    let hits = social_ops::search_all(db.conn(), "不存在的词组", 20).unwrap();
    assert!(hits.friends.is_empty() && hits.messages.is_empty());
}

#[test]
fn global_stats_unreturned_usage_counted_per_reply_group() {
    let (db, _dir) = setup();
    let now = now_ms();
    let a = seed_friend(&db, "阿甲", now - 86_400_000 * 10);
    // 一组 3 条分条回复（同 reply_group），均无 usage —— 只算 1 轮未返回。
    let m1 = add_msg(&db, &a, "assistant", "第一条", now - 3000);
    let _m2 = add_msg(&db, &a, "assistant", "第二条", now - 2000);
    let _m3 = add_msg(&db, &a, "assistant", "第三条", now - 1000);
    db.conn()
        .execute(
            "UPDATE messages SET reply_group_id = 'g1', status = 'done' WHERE id IN (?1, ?2, ?3)",
            params![m1, _m2, _m3],
        )
        .unwrap();
    // 另一组正常返回 usage 的 2 条分条回复 —— 算 1 轮、usage 只在组末行。
    let m4 = add_msg(&db, &a, "assistant", "A", now - 600);
    let m5 = add_msg(&db, &a, "assistant", "B", now - 500);
    db.conn()
        .execute(
            "UPDATE messages SET reply_group_id = 'g2', status = 'done' WHERE id IN (?1, ?2)",
            params![m4, m5],
        )
        .unwrap();
    set_usage(&db, &m5, 100, 20, "g2");

    let s = social_ops::global_stats(db.conn(), 0).unwrap();
    // 审计④：未返回用量按组末去重 = 1 轮（不是 3 行）。
    assert_eq!(s.unreturned_usage_turns, 1);
    // 轮数按组去重 = 2 轮（不是 5 行）。
    assert_eq!(s.month_turns, 2);
    assert_eq!(s.month_total_tokens, 120);
}

#[test]
fn relation_days_counts_from_friend_created_at() {
    let (db, _dir) = setup();
    let now = now_ms();
    // 朋友 10 天前创建，但昨天才有第一条消息——相识天数按 created_at 算（审计⑫）。
    let a = seed_friend(&db, "阿甲", now - 86_400_000 * 10);
    add_msg(&db, &a, "user", "刚聊上", now - 86_400_000);
    let stats = social_ops::relation_stats(db.conn(), &a).unwrap();
    assert!(stats.days_since_met >= 10, "相识天数应按创建时间起算，实际 {}", stats.days_since_met);
    assert_eq!(stats.message_count, 1);
}

#[test]
fn seed_example_friend_idempotent_and_survives_delete() {
    let (db, _dir) = setup();
    let first = social_ops::seed_example_friend_if_needed(db.conn()).unwrap();
    assert!(first.is_some());
    // 再次调用不重复预置。
    let second = social_ops::seed_example_friend_if_needed(db.conn()).unwrap();
    assert!(second.is_none());
    // 删除后不复活。
    let id = first.unwrap();
    db.conn()
        .execute("UPDATE friends SET deleted_at = ?2 WHERE id = ?1", params![id, now_ms()])
        .unwrap();
    let third = social_ops::seed_example_friend_if_needed(db.conn()).unwrap();
    assert!(third.is_none());
    let count: i64 = db
        .conn()
        .query_row("SELECT COUNT(*) FROM friends WHERE name = '小语（示例）'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 1);
}

#[test]
fn moments_crud_and_author_isolation() {
    let (db, _dir) = setup();
    let now = now_ms();
    let a = seed_friend(&db, "阿甲", now);
    // 我的动态 1 条 + 朋友代发 1 条。
    social_ops::insert_moment(
        db.conn(),
        &social_ops::NewMoment {
            id: &new_id(),
            author_kind: "me",
            author_friend_id: None,
            content: "我的日常",
            images: &["img1.jpg".to_string()],
            location: Some("杭州"),
            visibility: None,
        },
    )
    .unwrap();
    let friend_moment = new_id();
    social_ops::insert_moment(
        db.conn(),
        &social_ops::NewMoment {
            id: &friend_moment,
            author_kind: "friend",
            author_friend_id: Some(&a),
            content: "她的日常",
            images: &[],
            location: None,
            visibility: None,
        },
    )
    .unwrap();

    let all = social_ops::list_moments(db.conn(), None, 20, None).unwrap();
    assert_eq!(all.len(), 2);
    let mine = social_ops::list_moments(db.conn(), Some("me"), 20, None).unwrap();
    assert_eq!(mine.len(), 1);
    assert_eq!(mine[0].content, "我的日常");
    // 我的动态作者同步资料：me.profile 的名字/头像进 author 字段（此前写死 我/None）。
    xuyu_engine::db::ops::set_setting(
        db.conn(),
        "me.profile",
        r#"{"name":"kk","avatar":"data:image/png;base64,AAA","signature":""}"#,
        now,
    )
    .unwrap();
    let mine = social_ops::list_moments(db.conn(), Some("me"), 20, None).unwrap();
    assert_eq!(mine[0].author_name, "kk");
    assert_eq!(mine[0].author_avatar.as_deref(), Some("data:image/png;base64,AAA"));
    // 作者隔离：只看朋友 a 的动态。
    let hers = social_ops::list_moments(db.conn(), Some(&a), 20, None).unwrap();
    assert_eq!(hers.len(), 1);
    assert_eq!(hers[0].id, friend_moment);
    assert_eq!(social_ops::count_moments(db.conn(), Some("me")).unwrap(), 1);
    // 删除后列表不再出现。
    assert!(social_ops::delete_moment(db.conn(), &friend_moment).unwrap());
    let hers = social_ops::list_moments(db.conn(), Some(&a), 20, None).unwrap();
    assert!(hers.is_empty());
}

#[test]
fn global_stats_cache_invalidates_on_write_and_isolates_dbs() {
    // 1.0.21：进程内缓存靠写指纹失效——写后必须看到新数，不得吃旧缓存；
    // 另一库（同进程并行）不得串到本库统计。
    let (db, _dir) = setup();
    let now = now_ms();
    let a = seed_friend(&db, "阿甲", now - 86_400_000);
    let m1 = add_msg(&db, &a, "assistant", "第一条", now - 1000);
    set_usage(&db, &m1, 10, 5, "g1");
    let s1 = social_ops::global_stats(db.conn(), 0).unwrap();
    assert_eq!((s1.message_count, s1.total_tokens, s1.month_turns), (1, 15, 1));
    // 无写重复调用走缓存，结果一致
    let s1b = social_ops::global_stats(db.conn(), 0).unwrap();
    assert_eq!((s1b.message_count, s1b.total_tokens), (1, 15));
    // 写新消息+usage 后指纹变化，必须重算
    let m2 = add_msg(&db, &a, "assistant", "第二条", now - 500);
    set_usage(&db, &m2, 20, 5, "g2");
    let s2 = social_ops::global_stats(db.conn(), 0).unwrap();
    assert_eq!((s2.message_count, s2.total_tokens, s2.month_turns), (2, 40, 2));
    // 软删也失效
    db.conn()
        .execute("UPDATE messages SET deleted_at = ?2 WHERE id = ?1", params![m2, now])
        .unwrap();
    let s3 = social_ops::global_stats(db.conn(), 0).unwrap();
    assert_eq!((s3.message_count, s3.total_tokens), (1, 15));
    // 另一空库不串
    let (db2, _dir2) = setup();
    let s_other = social_ops::global_stats(db2.conn(), 0).unwrap();
    assert_eq!((s_other.friend_count, s_other.message_count, s_other.total_tokens), (0, 0, 0));
    // 回到本库仍正确（打开 db2 清缓存只是未命中重算）
    let s4 = social_ops::global_stats(db.conn(), 0).unwrap();
    assert_eq!((s4.message_count, s4.total_tokens), (1, 15));
}
