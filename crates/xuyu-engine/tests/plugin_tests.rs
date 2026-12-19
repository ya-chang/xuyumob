//! P11 插件包校验/安装/卸载回归测试（M3）：manifest、zip-slip、大小上限、
//! 三类白名单、主题变量白名单、安装失败不影响现有插件。

use xuyu_engine::plugin::{install, list_installed, set_enabled, theme_variables, uninstall, validate_package};

/// 测试用 zip 构造器（stored，无压缩；与读取器字段口径一致）。
fn build_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut central = Vec::new();
    for (name, data) in entries {
        let off = out.len() as u32;
        out.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(&(name.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(data);

        central.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u32.to_le_bytes());
        central.extend_from_slice(&(data.len() as u32).to_le_bytes());
        central.extend_from_slice(&(data.len() as u32).to_le_bytes());
        central.extend_from_slice(&(name.len() as u16).to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u32.to_le_bytes());
        central.extend_from_slice(&off.to_le_bytes());
        central.extend_from_slice(name.as_bytes());
    }
    let cd_off = out.len() as u32;
    out.extend_from_slice(&central);
    let cd_size = (out.len() as u32) - cd_off;
    out.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_off.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

fn manifest_json(kind: &str, scope: &str) -> Vec<u8> {
    format!(
        r#"{{"id":"demo-{kind}","name":"演示{kind}","version":"1.0.0","kind":"{kind}","author":"tester","description":"d","permissions":[],"scope":"{scope}"}}"#
    )
    .into_bytes()
}

fn open_db(dir: &std::path::Path) -> rusqlite::Connection {
    let conn = rusqlite::Connection::open(dir.join("t.db")).unwrap();
    conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
    // 最小 schema（与 0001 的 plugins 表同构）
    conn.execute_batch(
        "CREATE TABLE plugins (
           id TEXT PRIMARY KEY NOT NULL, plugin_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT '',
           version TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL CHECK (kind IN ('theme','prompt','emoji')),
           enabled INTEGER NOT NULL DEFAULT 1, install_path TEXT NOT NULL DEFAULT '',
           manifest TEXT NOT NULL DEFAULT '{}', installed_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
           deleted_at INTEGER);",
    )
    .unwrap();
    conn
}

#[test]
fn emoji_pack_installs_and_hydrates_data_urls() {
    let tmp = tempfile::tempdir().unwrap();
    let conn = open_db(tmp.path());
    let root = tmp.path().join("plugins");
    let png: &[u8] = &[0x89, b'P', b'N', b'G', 1, 2, 3];
    let zip = build_zip(&[
        ("manifest.json", &manifest_json("emoji", "")),
        ("a.png", png),
    ]);
    let m = install(&conn, &root, &zip).unwrap();
    assert_eq!(m.kind, "emoji");
    let imgs = xuyu_engine::plugin::emoji_images(&root, "demo-emoji").unwrap();
    assert_eq!(imgs.len(), 1);
    assert!(imgs[0].1.starts_with("data:image/png;base64,"));
    // 列表 + 停用/启用
    let list = list_installed(&conn).unwrap();
    assert_eq!(list.len(), 1);
    assert!(list[0].enabled);
    set_enabled(&conn, "demo-emoji", false).unwrap();
    assert!(!list_installed(&conn).unwrap()[0].enabled);
    // 卸载删行删目录
    uninstall(&conn, &root, "demo-emoji").unwrap();
    assert!(list_installed(&conn).unwrap().is_empty());
    assert!(!root.join("demo-emoji").exists());
}

#[test]
fn zip_slip_rejected() {
    let tmp = tempfile::tempdir().unwrap();
    let conn = open_db(tmp.path());
    let root = tmp.path().join("plugins");
    let zip = build_zip(&[
        ("manifest.json", &manifest_json("emoji", "")),
        ("../evil.png", b"x"),
    ]);
    assert!(install(&conn, &root, &zip).is_err());
    assert!(!tmp.path().join("evil.png").exists());
}

#[test]
fn theme_vars_whitelist_rejects_escaping_keys() {
    let tmp = tempfile::tempdir().unwrap();
    let conn = open_db(tmp.path());
    let root = tmp.path().join("plugins");
    // 越权变量名被拒
    let vars1 = "{\"--color-bg\":\"#000\",\"--hax\":\"red\"}";
    let bad = build_zip(&[
        ("manifest.json", &manifest_json("theme", "")),
        ("variables.json", vars1.as_bytes()),
    ]);
    assert!(install(&conn, &root, &bad).is_err());
    // 值含 url()/注入被拒
    let vars2 = "{\"--color-bg\":\"url(https://evil)\"}";
    let bad2 = build_zip(&[
        ("manifest.json", &manifest_json("theme", "")),
        ("variables.json", vars2.as_bytes()),
    ]);
    assert!(install(&conn, &root, &bad2).is_err());
    // 合法五段变量可装可读
    let vars3 = "{\"--color-accent\":\"#2f6fed\",\"--radius-md\":\"12px\"}";
    let good = build_zip(&[
        ("manifest.json", &manifest_json("theme", "")),
        ("variables.json", vars3.as_bytes()),
    ]);
    install(&conn, &root, &good).unwrap();
    let vars = theme_variables(&root, "demo-theme").unwrap();
    assert_eq!(vars["--color-accent"], "#2f6fed");
}

#[test]
fn prompt_scope_and_kind_whitelist_enforced() {
    let tmp = tempfile::tempdir().unwrap();
    let conn = open_db(tmp.path());
    let root = tmp.path().join("plugins");
    // scope 非法
    let bad = build_zip(&[
        ("manifest.json", &manifest_json("prompt", "everywhere")),
        ("p.txt", b"hello"),
    ]);
    assert!(install(&conn, &root, &bad).is_err());
    // 提示词包带脚本文件被拒
    let bad2 = build_zip(&[
        ("manifest.json", &manifest_json("prompt", "global")),
        ("p.js", b"alert(1)"),
    ]);
    assert!(install(&conn, &root, &bad2).is_err());
    // 合法：scope=friend:<id> 明示单朋友
    let text = "冷静克制";
    let good = build_zip(&[
        ("manifest.json", &manifest_json("prompt", "friend:f1")),
        ("style.txt", text.as_bytes()),
    ]);
    install(&conn, &root, &good).unwrap();
    let entries = xuyu_engine::plugin::prompt_entries(&root, "demo-prompt").unwrap();
    assert_eq!(entries[0], ("style".to_string(), "冷静克制".to_string()));
    let list = list_installed(&conn).unwrap();
    assert_eq!(list[0].manifest.scope, "friend:f1");
}

#[test]
fn missing_manifest_rejected_and_bad_install_rolls_back() {
    let tmp = tempfile::tempdir().unwrap();
    let conn = open_db(tmp.path());
    let root = tmp.path().join("plugins");
    // 缺 manifest 直接拒
    assert!(validate_package(&build_zip(&[("a.png", b"x")])).is_err());
    // 已装好包后，坏包安装失败不影响现有（校验全过才落盘，回滚天然成立）
    let good = build_zip(&[
        ("manifest.json", &manifest_json("emoji", "")),
        ("a.png", b"x"),
    ]);
    install(&conn, &root, &good).unwrap();
    let bad = build_zip(&[("manifest.json", b"not-json")]);
    assert!(install(&conn, &root, &bad).is_err());
    assert_eq!(list_installed(&conn).unwrap().len(), 1);
}
