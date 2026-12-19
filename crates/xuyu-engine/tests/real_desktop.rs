//! M5-0.9 真实桌面数据导入验证（一次性取证，数据不入库）。
//! 用法：XUYU_REAL_DESKTOP_DIR=<脱敏桌面数据目录> cargo test -p xuyu-engine --test real_desktop -- --ignored --nocapture
//! 断言：真实 YAML 语法可解析、NMAFC 记忆全量入库、文件恢复无失败。

use std::path::Path;

use xuyu_engine::backup::{write_zip_stored, ImportMode};
use xuyu_engine::db::Database;
use xuyu_engine::desktop::{import_desktop, parse_desktop_zip, preview_desktop};

fn collect(dir: &Path, rel: &str, out: &mut Vec<(String, Vec<u8>)>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut paths: Vec<std::path::PathBuf> = rd.filter_map(|e| e.ok()).map(|e| e.path()).collect();
    paths.sort();
    for p in paths {
        let name = p.file_name().unwrap().to_string_lossy().to_string();
        let rel_path = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
        if p.is_dir() {
            collect(&p, &rel_path, out);
        } else if let Ok(data) = std::fs::read(&p) {
            out.push((rel_path, data));
        }
    }
}

#[test]
#[ignore = "需要 XUYU_REAL_DESKTOP_DIR 指向脱敏真实桌面数据目录"]
fn real_desktop_data_import() {
    let dir = std::env::var("XUYU_REAL_DESKTOP_DIR").expect("set XUYU_REAL_DESKTOP_DIR");
    let mut entries = Vec::new();
    collect(Path::new(&dir), "", &mut entries);
    println!("真实桌面文件数: {}", entries.len());
    assert!(!entries.is_empty(), "数据目录不应为空");
    let zip = write_zip_stored(&entries);

    // 真实 YAML（config.yaml）与 JSON 均需可解析
    let bundle = parse_desktop_zip(&zip).expect("真实数据应可解析");
    let memory_total: usize = bundle.memories.values().map(|v| v.len()).sum();
    println!(
        "解析: 角色 {} / 消息 {} / 记忆 {} / 动态 {} / 服务商 {} / 丢弃 Key {}",
        bundle.characters.len(),
        bundle.messages.values().map(|v| v.len()).sum::<usize>(),
        memory_total,
        bundle.moments.len(),
        bundle.providers.len(),
        bundle.dropped.api_keys
    );
    let preview = preview_desktop(&zip).unwrap();
    assert_eq!(preview.character_count, bundle.characters.len());
    assert_eq!(preview.memory_count, memory_total);

    let tmp = std::env::temp_dir().join("xuyu-real-desktop-import");
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(&tmp).unwrap();
    let report = import_desktop(db.conn(), &tmp, &zip, ImportMode::Merge, "test")
        .expect("真实数据导入应成功");
    println!("导入: {:?} file_errors={:?}", report.imported, report.file_errors);
    assert!(report.file_errors.is_empty(), "文件恢复无失败: {:?}", report.file_errors);

    // NMAFC 记忆全量入库（三层不丢）
    let mem_count: i64 = db
        .conn()
        .query_row("SELECT count(*) FROM memories", [], |r| r.get(0))
        .unwrap();
    assert_eq!(mem_count as usize, memory_total, "NMAFC 记忆条数完整");
    // apiKey 丢弃口径：providers.key_ref 不来自桌面
    let leaked: i64 = db
        .conn()
        .query_row(
            "SELECT count(*) FROM providers WHERE key_ref IS NOT NULL AND key_ref != ''",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(leaked, 0, "桌面 apiKey 不入库");
}
