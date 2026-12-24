//! P11 插件包校验/安装/卸载回归测试（M3）：manifest、zip-slip、大小上限、
//! 三类白名单、主题变量白名单、安装失败不影响现有插件。

use xuyu_engine::plugin::{install, list_installed, set_enabled, theme_variables, uninstall, validate_package};

/// 测试用 zip 构造器（stored，无压缩；与读取器字段口径一致）。
fn build_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut central = Vec::new();
    for (name, data) in entries {
        let off = out.len() as u32;
        let mut crc_calc = flate2::Crc::new();
        crc_calc.update(data);
        let crc = crc_calc.sum();
        out.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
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
        central.extend_from_slice(&crc.to_le_bytes());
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
    let list = list_installed(&conn, &root).unwrap();
    assert_eq!(list.len(), 1);
    assert!(list[0].enabled);
    set_enabled(&conn, "demo-emoji", false).unwrap();
    assert!(!list_installed(&conn, &root).unwrap()[0].enabled);
    // 卸载删行删目录
    uninstall(&conn, &root, "demo-emoji").unwrap();
    assert!(list_installed(&conn, &root).unwrap().is_empty());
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
    // 1.0.24：--bg-ambient 带 url（空白绕过）/ image-set 外链被拒
    for evil in [
        "{\"--bg-ambient\":\"url (https://evil/x.png)\"}",
        "{\"--bg-ambient\":\"image-set(https://evil/x.png 1x)\"}",
        "{\"--glass-rim\":\"inset 0 1px 0 url(https://evil)\"}",
    ] {
        let bad = build_zip(&[
            ("manifest.json", &manifest_json("theme", "")),
            ("variables.json", evil.as_bytes()),
        ]);
        assert!(install(&conn, &root, &bad).is_err(), "应拒: {evil}");
    }
    // 合法五段变量 + 1.0.24 玻璃扩展变量（渐变 ambient 合法）可装可读
    // 审计：ambient 多光斑渐变（>200 字符）+ 悬浮胶囊变量可装；>400 仍拒
    let vars3 = "{\"--color-accent\":\"#476b9c\",\"--glass-saturate\":\"160%\",\"--glass-float-x\":\"14px\",\"--glass-rim\":\"inset 0 1px 0 rgba(255,255,255,0.95),inset 0 -1px 0 rgba(255,255,255,0.38)\",\"--glass-edge\":\"rgba(255,255,255,0.78)\",\"--bg-ambient\":\"radial-gradient(320px at 8% 0%,rgba(150,175,205,.42),transparent 68%),radial-gradient(300px at 105% 32%,rgba(170,190,214,.46),transparent 68%),radial-gradient(320px at 0% 62%,rgba(158,182,208,.42),transparent 68%),linear-gradient(180deg,#f2f4f6,#e9edf1 55%,#eef1f4)\"}";
    let too_long = format!("{{\"--bg-ambient\":\"{}\"}}", "radial-gradient(red,blue),".repeat(20));
    let bad3 = build_zip(&[
        ("manifest.json", &manifest_json("theme", "")),
        ("variables.json", too_long.as_bytes()),
    ]);
    assert!(install(&conn, &root, &bad3).is_err(), "超 400 字符应拒");
    let good = build_zip(&[
        ("manifest.json", &manifest_json("theme", "")),
        ("variables.json", vars3.as_bytes()),
    ]);
    install(&conn, &root, &good).unwrap();
    let vars = theme_variables(&root, "demo-theme").unwrap();
    assert_eq!(vars["--color-accent"], "#476b9c");
    assert_eq!(vars["--glass-saturate"], "160%");
    assert!(vars["--bg-ambient"].as_str().unwrap().contains("radial-gradient"));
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
    let list = list_installed(&conn, &root).unwrap();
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
    assert_eq!(list_installed(&conn, &root).unwrap().len(), 1);
}

// —— M9⑫：插件运行时（声明式 UI 白名单 + 签名审核 + 未签名隔离）——

#[test]
fn m9_ui_entries_whitelist_rejected() {
    // 挂点不在定版 12 个 → 拒
    let m1 = format!(r#"{{"id":"demo-ui1","name":"UI","version":"1.0.0","kind":"emoji","author":"","description":"","permissions":[],"scope":"","ui":[{{"slot":"{s}","label":"潜入","icon":"","action":"open:/me"}}]}}"#, s = "hacker.slot");
    assert!(validate_package(&build_zip(&[("manifest.json", m1.as_bytes()), ("a.png", b"x")])).is_err());
    // 动作动词不在白名单 → 拒（禁任意指令/脚本）
    let m2 = format!(r#"{{"id":"demo-ui2","name":"UI","version":"1.0.0","kind":"emoji","author":"","description":"","permissions":[],"scope":"","ui":[{{"slot":"mine.entries","label":"入口","icon":"","action":"eval:alert(1)"}}]}}"#);
    assert!(validate_package(&build_zip(&[("manifest.json", m2.as_bytes()), ("a.png", b"x")])).is_err());
    // prompt: 动作只许出现在聊天挂点 → 拒
    let m3 = format!(r#"{{"id":"demo-ui3","name":"UI","version":"1.0.0","kind":"emoji","author":"","description":"","permissions":[],"scope":"","ui":[{{"slot":"mine.entries","label":"填词","icon":"","action":"prompt:你好"}}]}}"#);
    assert!(validate_package(&build_zip(&[("manifest.json", m3.as_bytes()), ("a.png", b"x")])).is_err());
    // 路由不在白名单 → 拒
    let m4 = format!(r#"{{"id":"demo-ui4","name":"UI","version":"1.0.0","kind":"emoji","author":"","description":"","permissions":[],"scope":"","ui":[{{"slot":"mine.entries","label":"跳转","icon":"","action":"open:/etc/passwd"}}]}}"#);
    assert!(validate_package(&build_zip(&[("manifest.json", m4.as_bytes()), ("a.png", b"x")])).is_err());
    // 合法条目 → 通过
    let m5 = format!(r#"{{"id":"demo-ui5","name":"UI","version":"1.0.0","kind":"emoji","author":"","description":"","permissions":[],"scope":"","ui":[{{"slot":"mine.entries","label":"入口","icon":"sparkles","action":"open:/me"}}]}}"#);
    assert!(validate_package(&build_zip(&[("manifest.json", m5.as_bytes()), ("a.png", b"x")])).is_ok());
}

#[test]
fn m9_signature_verified_and_unsigned_isolated() {
    let tmp = tempfile::tempdir().unwrap();
    let conn = open_db(tmp.path());
    let root = tmp.path().join("plugins");
    let png: &[u8] = &[0x89, 80, 78, 71, 1, 2, 3];
    let entries: Vec<(String, Vec<u8>)> = vec![("a.png".to_string(), png.to_vec())];
    // 未签名包：可装但 verified=false（前端隔离 UI 扩展位）
    let m0 = format!(r#"{{"id":"demo-unsigned","name":"U","version":"1.0.0","kind":"emoji","author":"","description":"","permissions":[],"scope":"","ui":[{{"slot":"mine.entries","label":"入口","icon":"","action":"open:/me"}}]}}"#);
    let zip0 = build_zip(&[("manifest.json", m0.as_bytes()), ("a.png", png)]);
    install(&conn, &root, &zip0).unwrap();
    let list0 = list_installed(&conn, &root).unwrap();
    let unsigned = list0.iter().find(|p| p.id == "demo-unsigned").unwrap();
    assert!(!unsigned.verified);
    assert_eq!(unsigned.manifest.ui.len(), 1);
    // 签名有效：verified=true
    let sig = xuyu_engine::plugin::package_signature(&entries);
    let m1 = format!(r#"{{"id":"demo-signed","name":"S","version":"1.0.0","kind":"emoji","author":"","description":"","permissions":[],"scope":"","signature":"{sig}","ui":[{{"slot":"mine.entries","label":"入口","icon":"","action":"open:/me"}}]}}"#);
    let zip1 = build_zip(&[("manifest.json", m1.as_bytes()), ("a.png", png)]);
    install(&conn, &root, &zip1).unwrap();
    let list1 = list_installed(&conn, &root).unwrap();
    let signed = list1.iter().find(|p| p.id == "demo-signed").unwrap();
    assert!(signed.verified);
    // 篡改落盘内容后重新列出 → verified=false（隔离）
    std::fs::write(root.join("demo-signed").join("a.png"), b"tampered").unwrap();
    let list2 = list_installed(&conn, &root).unwrap();
    let tampered = list2.iter().find(|p| p.id == "demo-signed").unwrap();
    assert!(!tampered.verified);
}


// —— 插件治理：官方签名信任分级 + 受限模式 ——

fn signed_manifest(id: &str, author: &str, sig: &str) -> Vec<u8> {
    format!(
        r#"{{"id":"{id}","name":"G","version":"1.0.0","kind":"emoji","author":"{author}","description":"","permissions":[],"scope":"","signature":"{sig}","ui":[{{"slot":"tabbar.slot","label":"底栏","icon":"","action":"open:/me"}},{{"slot":"mine.entries","label":"入口","icon":"","action":"open:/me"}}]}}"#
    )
    .into_bytes()
}

#[test]
fn governance_trust_tiers_and_restricted_slots() {
    use xuyu_engine::plugin::{
        auto_update_allowed, blocked_slots, classify_trust_with_pins, inspect_package,
        is_restricted, official_digest, package_signature, slot_allowed, PluginTrust,
    };
    let tmp = tempfile::tempdir().unwrap();
    let conn = open_db(tmp.path());
    let root = tmp.path().join("plugins");
    let png: &[u8] = &[0x89, 80, 78, 71, 9];
    let entries: Vec<(String, Vec<u8>)> = vec![("a.png".to_string(), png.to_vec())];
    let sig = package_signature(&entries);

    // 未签名：unverified，受限，全部挂点拦截，禁自动更新；预览口径一致
    let unsigned_zip = build_zip(&[
        ("manifest.json", &signed_manifest("gov-unsigned", "x", "")),
        ("a.png", png),
    ]);
    let preview = inspect_package(&unsigned_zip).unwrap();
    assert_eq!(preview.trust, PluginTrust::Unverified);
    assert!(preview.restricted && !preview.auto_update_allowed);
    assert_eq!(preview.blocked_slots, vec!["tabbar.slot", "mine.entries"]);
    install(&conn, &root, &unsigned_zip).unwrap();

    // 自签名 + 自称官方作者：仍只是 verified（自声明不提升），
    // 受限只拦高风险挂点，低风险放行，禁自动更新
    let signed_zip = build_zip(&[
        ("manifest.json", &signed_manifest("gov-signed", "絮语官方", &sig)),
        ("a.png", png),
    ]);
    let preview = inspect_package(&signed_zip).unwrap();
    assert_eq!(preview.trust, PluginTrust::Verified);
    assert!(preview.restricted && !preview.auto_update_allowed);
    assert_eq!(preview.blocked_slots, vec!["tabbar.slot"]);
    install(&conn, &root, &signed_zip).unwrap();

    let list = list_installed(&conn, &root).unwrap();
    let unsigned = list.iter().find(|p| p.id == "gov-unsigned").unwrap();
    assert_eq!(unsigned.trust, PluginTrust::Unverified);
    assert!(unsigned.restricted && !unsigned.auto_update_allowed);
    assert_eq!(unsigned.blocked_slots.len(), 2);
    let signed = list.iter().find(|p| p.id == "gov-signed").unwrap();
    assert_eq!(signed.trust, PluginTrust::Verified);
    assert_eq!(signed.blocked_slots, vec!["tabbar.slot"]);
    assert!(slot_allowed(PluginTrust::Verified, "mine.entries"));
    assert!(!slot_allowed(PluginTrust::Verified, "tabbar.slot"));
    assert!(!slot_allowed(PluginTrust::Unverified, "mine.entries"));
    assert!(slot_allowed(PluginTrust::Official, "tabbar.slot"));
    assert!(!is_restricted(PluginTrust::Official) && auto_update_allowed(PluginTrust::Official));

    // 官方：摘要命中钉扎才 official；改 manifest 任一字段即降级 verified
    let (manifest, _) = validate_package(&signed_zip).unwrap();
    let pin = official_digest(&manifest);
    assert_eq!(
        classify_trust_with_pins(&manifest, true, &[pin.as_str()]),
        PluginTrust::Official
    );
    assert!(blocked_slots(&manifest, PluginTrust::Official).is_empty());
    let mut forged = manifest.clone();
    forged.name = "冒充官方".to_string();
    assert_eq!(
        classify_trust_with_pins(&forged, true, &[pin.as_str()]),
        PluginTrust::Verified
    );
    // 签名无效时钉扎也不救：unverified
    assert_eq!(
        classify_trust_with_pins(&manifest, false, &[pin.as_str()]),
        PluginTrust::Unverified
    );

    // 落盘篡改后 verified 降 unverified
    std::fs::write(root.join("gov-signed").join("a.png"), b"tampered").unwrap();
    let list = list_installed(&conn, &root).unwrap();
    let tampered = list.iter().find(|p| p.id == "gov-signed").unwrap();
    assert_eq!(tampered.trust, PluginTrust::Unverified);
    assert_eq!(tampered.blocked_slots.len(), 2);
}

#[test]
fn governance_auto_update_channel_rejects_non_official() {
    use xuyu_engine::plugin::{install_governed, official_digest, package_signature};
    let tmp = tempfile::tempdir().unwrap();
    let conn = open_db(tmp.path());
    let root = tmp.path().join("plugins");
    let png: &[u8] = &[0x89, 80, 78, 71, 7];
    let entries: Vec<(String, Vec<u8>)> = vec![("a.png".to_string(), png.to_vec())];
    let sig = package_signature(&entries);
    let signed_zip = build_zip(&[
        ("manifest.json", &signed_manifest("gov-auto", "x", &sig)),
        ("a.png", png),
    ]);
    let unsigned_zip = build_zip(&[
        ("manifest.json", &signed_manifest("gov-auto-u", "x", "")),
        ("a.png", png),
    ]);
    // 自动/批量通道：verified 与 unverified 都拒绝且不落盘登记
    assert!(install_governed(&conn, &root, &signed_zip, true, &[]).is_err());
    assert!(install_governed(&conn, &root, &unsigned_zip, true, &[]).is_err());
    assert!(list_installed(&conn, &root).unwrap().is_empty());
    // 手动逐包通道放行
    install_governed(&conn, &root, &signed_zip, false, &[]).unwrap();
    // 官方钉扎命中时自动通道放行
    let (manifest, _) = validate_package(&signed_zip).unwrap();
    let pin = official_digest(&manifest);
    install_governed(&conn, &root, &signed_zip, true, &[pin.as_str()]).unwrap();
}

#[test]
fn theme_variants_inject_bubble_image_and_reject_bad() {
    let tmp = tempfile::tempdir().unwrap();
    let conn = open_db(tmp.path());
    let root = tmp.path().join("plugins");
    let manifest = br##"{"id":"gold-bubbles","name":"Gold","version":"1.0.0","kind":"theme","author":"Official","description":"d","permissions":[],"variants":[{"id":"brown","name":"Brown","asset":"assets/brown.webp","textColor":"#fff7e6"},{"id":"silver","name":"Silver","asset":"assets/silver.webp","textColor":"#2b2b26"}]}"##;
    let zip = build_zip(&[
        ("manifest.json", manifest),
        ("variables.json", br#"{"--bubble-radius":"18px"}"#),
        ("assets/brown.webp", b"RIFFbrown"),
        ("assets/silver.webp", b"RIFFsilver"),
    ]);
    install(&conn, &root, &zip).unwrap();
    // 缺省取首个变体；显式切换取选中项，文字色双写 self/other
    let vars = theme_variables(&root, "gold-bubbles").unwrap();
    assert!(vars["--bubble-bg-image"].as_str().unwrap().starts_with("url(data:image/webp;base64,"));
    assert_eq!(vars["--bubble-self-text"], "#fff7e6");
    assert_eq!(vars["--bubble-other-text"], "#fff7e6");
    let vars2 = xuyu_engine::plugin::theme_variables_variant(&root, "gold-bubbles", Some("silver")).unwrap();
    assert_eq!(vars2["--bubble-self-text"], "#2b2b26");
    assert_ne!(vars["--bubble-bg-image"], vars2["--bubble-bg-image"]);
    // 不存在变体报错；坏变体（图不在包内 / textColor 非 hex / 非主题包带 variants）拒装
    assert!(xuyu_engine::plugin::theme_variables_variant(&root, "gold-bubbles", Some("nope")).is_err());
    for bad_manifest in [
        br##"{"id":"bad1","name":"x","version":"1","kind":"theme","variants":[{"id":"a","name":"A","asset":"assets/missing.webp","textColor":"#fff"}]}"##.as_slice(),
        br##"{"id":"bad2","name":"x","version":"1","kind":"theme","variants":[{"id":"a","name":"A","asset":"assets/a.webp","textColor":"red;}"}]}"##.as_slice(),
        br##"{"id":"bad3","name":"x","version":"1","kind":"emoji","variants":[{"id":"a","name":"A","asset":"a.webp"}]}"##.as_slice(),
    ] {
        let bad = build_zip(&[
            ("manifest.json", bad_manifest),
            ("variables.json", br#"{"--bubble-radius":"18px"}"#),
            ("assets/a.webp", b"RIFF"),
            ("a.webp", b"RIFF"),
        ]);
        assert!(install(&conn, &root, &bad).is_err());
    }
}
