//! 快照目录统一：手动/自动快照（auto_backup）与导入前快照（take_snapshot）
//! 同存 snapshots/，list 全列出；旧 backups/auto 文件迁移后可列可解析。

use xuyu_engine::backup::{auto_backup, list_snapshots, resolve_snapshot_path, take_snapshot};
use xuyu_engine::db::Database;

#[test]
fn snapshots_unified_dir_and_legacy_migrates() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(data).unwrap();

    // 旧目录遗留一份手动快照
    let legacy = data.join("backups").join("auto");
    std::fs::create_dir_all(&legacy).unwrap();
    std::fs::write(legacy.join("auto-111.xuyu-backup.zip"), b"legacy").unwrap();

    // 手动/自动快照：落统一目录、snapshot-auto- 前缀
    let manual = auto_backup(db.conn(), data, 5, 0, "test").unwrap().expect("应生成快照");
    assert!(manual.contains("snapshots"), "手动快照应存统一目录: {manual}");
    assert!(manual.contains("snapshot-auto-"), "手动快照命名: {manual}");

    // 导入前快照：同目录、snapshot-<ts> 前缀
    let pre = take_snapshot(db.conn(), data, "test").unwrap();
    assert_eq!(pre.parent().unwrap(), data.join("snapshots").as_path());

    // 全列出：旧文件已迁移改名，三份都在
    let list = list_snapshots(data);
    let names: Vec<&str> = list.iter().map(|i| i.name.as_str()).collect();
    assert!(names.contains(&"snapshot-auto-111.xuyu-backup.zip"), "旧快照迁移后应列出: {names:?}");
    assert!(names.iter().any(|n| n.starts_with("snapshot-auto-") && *n != "snapshot-auto-111.xuyu-backup.zip"));
    assert!(names.iter().any(|n| n.starts_with("snapshot-") && !n.starts_with("snapshot-auto-")));
    assert!(!legacy.join("auto-111.xuyu-backup.zip").exists(), "旧文件应已迁走");

    // 每份都能按名解析到统一目录（可回滚）；非法名拒绝
    for item in &list {
        let path = resolve_snapshot_path(data, &item.name).expect("应可解析");
        assert_eq!(path.parent().unwrap(), data.join("snapshots").as_path());
    }
    assert!(resolve_snapshot_path(data, "../snapshot-1.xuyu-backup.zip").is_none());
    assert!(resolve_snapshot_path(data, "evil.xuyu-backup.zip").is_none());
}
