// 1.0.21 子任务B：搜索 <200ms 指标实测（默认 ignore，手动跑：
// cargo test -p xuyu-engine --test search_perf_tests -- --ignored --nocapture）。
// 20 万条消息：稀有短词（旧实现全表 LIKE）、常用短词、FTS 常用/无命中。
use std::time::Instant;
use xuyu_engine::db::ops::search_messages_ex;
use xuyu_engine::db::social_ops;
use xuyu_engine::db::Database;

#[test]
#[ignore]
fn search_under_200ms_on_200k_messages() {
    let dir = tempfile::tempdir().unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(dir.path()).unwrap();
    let conn = db.conn_mut();
    let tx = conn.transaction().unwrap();
    tx.execute(
        "INSERT INTO friends (id,name,created_at,updated_at) VALUES ('f1','林小满',0,0)",
        [],
    )
    .unwrap();
    tx.execute(
        "INSERT INTO conversations (id,friend_id,created_at,updated_at) VALUES ('c1','f1',0,0)",
        [],
    )
    .unwrap();
    {
        let mut stmt = tx
            .prepare(
                "INSERT INTO messages (id,friend_id,conversation_id,role,content,created_at,updated_at)
                 VALUES (?1,'f1','c1','user',?2,?3,?3)",
            )
            .unwrap();
        let body = "今天天气不错我们一起去公园散步聊天吧普通的日常对话内容没有什么特别的".repeat(4);
        for i in 0..200_000i64 {
            let content = if i < 3 {
                "麒麟出现在这里".to_string()
            } else {
                format!("{body}{i}")
            };
            stmt.execute(rusqlite::params![
                format!("m{i}"),
                content,
                1_700_000_000_000i64 + i * 1000
            ])
            .unwrap();
        }
    }
    tx.commit().unwrap();
    let conn = db.conn();

    for (label, q) in [
        ("短词稀有 麒麟", "麒麟"),
        ("短词常用 天气", "天气"),
        ("短词无命中 凤凰", "凤凰"),
        ("FTS常用 公园散步", "公园散步"),
        ("FTS无命中 不存在的词组", "不存在的词组"),
    ] {
        // 预热一轮（页缓存/语句缓存），再测三轮取最大。
        let _ = social_ops::search_all(conn, q, 20).unwrap();
        let mut worst = 0u128;
        let mut truncated = false;
        let mut n = 0;
        for _ in 0..3 {
            let t = Instant::now();
            let hits = social_ops::search_all(conn, q, 20).unwrap();
            worst = worst.max(t.elapsed().as_millis());
            truncated = hits.truncated;
            n = hits.messages.len();
        }
        println!("search_all {label}: worst={worst}ms hits={n} truncated={truncated}");
        assert!(worst < 200, "{label} 超 200ms: {worst}ms");
    }

    let t = Instant::now();
    let r = search_messages_ex(conn, "f1", "麒麟", 20).unwrap();
    let ms = t.elapsed().as_millis();
    println!(
        "search_messages_ex 短词稀有: {ms}ms hits={} truncated={}",
        r.hits.len(),
        r.truncated
    );
    assert!(ms < 200);
}
