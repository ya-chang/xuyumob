//! M4 备份引擎（P13）与 T3A 桌面互通转换层的往返测试。
//! 硬断言：NMAFC 记忆不丢（layer/weight/importance/src_ids 全字段）、apiKey 永不进包。

use serde_json::{json, Value};
use xuyu_engine::backup::{
    export_backup, export_friend_pack, import_backup, import_friend_pack, preview_backup,
    preview_friend_pack, write_zip_stored, BackupSections, FriendPackSections, ImportMode,
};
use xuyu_engine::chara::{parse_chara_json, to_chara_v2_json};
use xuyu_engine::db::Database;
use xuyu_engine::desktop::{export_desktop, import_desktop, parse_desktop_zip, preview_desktop};

fn seed(conn: &rusqlite::Connection) {
    let now = 1_766_000_000_000i64;
    conn.execute(
        "INSERT INTO friends (id, name, tags, persona, model_binding, created_at, updated_at)
         VALUES ('f1', '小絮', '[]', '{\"persona\":\"测试人设\"}', '{\"provider\":\"p\",\"model\":\"m\"}', ?1, ?1)",
        [now],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO conversations (id, friend_id, created_at, updated_at) VALUES ('c1', 'f1', ?1, ?1)",
        [now],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO messages (id, friend_id, conversation_id, role, content, status, total_tokens, meta, created_at, updated_at)
         VALUES ('m1', 'f1', 'c1', 'user', '你好', 'done', 12, '{}', ?1, ?1)",
        [now],
    )
    .unwrap();
    // NMAFC 记忆（含全字段）
    conn.execute(
        "INSERT INTO memories (id, friend_id, layer, weight, importance, last_turn, last_used, source_message_ids, category, use_count, content, created_at, updated_at, meta)
         VALUES ('mem1', 'f1', 0, 1.5, 9, 42, 43, '[1,2]', 'core', 7, '她喜欢雨天', ?1, ?1, '{\"seq\":3,\"tau\":0,\"state\":\"active\"}')",
        [now],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO memories (id, friend_id, layer, weight, importance, last_turn, last_used, source_message_ids, category, use_count, content, created_at, updated_at, meta)
         VALUES ('mem2', 'f1', 2, 0.8, 4, 44, 45, '[]', 'session', 1, '正在聊旅行', ?1, ?1, '{}')",
        [now],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO providers (id, name, base_url, key_ref, model, enabled, sort_order, meta, created_at, updated_at)
         VALUES ('pr1', 'OpenAI', 'https://api.example.com', 'KEYREF_SECRET', 'gpt', 1, 0, '{}', ?1, ?1)",
        [now],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO settings (key, value, updated_at) VALUES ('theme.mode', 'dark', ?1)",
        [now],
    )
    .unwrap();
}

#[test]
fn backup_roundtrip_keeps_nmafc_memory_and_drops_keys() {
    let dir = std::env::temp_dir().join("xuyu-test-backup");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(&dir).unwrap();
    seed(db.conn());

    let bytes = export_backup(db.conn(), &dir, &BackupSections::default(), "test").unwrap();
    // 包内不含 Key（O4B）
    let preview = preview_backup(&bytes).unwrap();
    assert_eq!(preview.providers_need_key, 1, "预览应提示 1 个服务商需重填 Key");
    assert_eq!(preview.counts.get("memories"), Some(&2), "记忆 2 条");

    // 校验失败不动数据：篡改包内文件内容应被拒。
    // M5 修复轮 P1-19：导出改 deflate 压缩后内容不再明文可寻，改走「解包→改字节→重打包」
    // 构造损坏包（manifest 的 sha256 仍指旧内容），验证完整性校验确实拦截内容篡改。
    let needle = "她喜欢雨天".as_bytes();
    let mut entries = xuyu_engine::plugin::read_zip_entries(&bytes).expect("应能解出备份条目");
    let mut tampered = false;
    for (_, data) in entries.iter_mut() {
        if let Some(pos) = data.windows(needle.len()).position(|w| w == needle) {
            data[pos] ^= 0x01;
            tampered = true;
            break;
        }
    }
    assert!(tampered, "应能在包内条目中定位到记忆内容字节");
    let bad = write_zip_stored(&entries);
    assert!(preview_backup(&bad).is_err(), "篡改的包必须被完整性校验拒绝");

    // 覆盖导入到新库，NMAFC 字段全在
    let mut db2 = Database::open_in_memory().unwrap();
    db2.migrate(&dir).unwrap();
    let report = import_backup(db2.conn(), &dir, &bytes, ImportMode::Overwrite, "test").unwrap();
    assert!(report.snapshot_path.is_some(), "导入前必须自动快照");
    let row = db2
        .conn()
        .query_row(
            "SELECT layer, weight, importance, last_turn, source_message_ids, use_count, content FROM memories WHERE id='mem1'",
            [],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, f64>(1)?,
                    r.get::<_, f64>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, i64>(5)?,
                    r.get::<_, String>(6)?,
                ))
            },
        )
        .unwrap();
    assert_eq!(row.0, 0, "layer 不丢");
    assert!((row.1 - 1.5).abs() < 1e-9, "weight 不丢");
    assert!((row.2 - 9.0).abs() < 1e-9, "importance 不丢");
    assert_eq!(row.3, 42, "last_turn 不丢");
    assert_eq!(row.4, "[1,2]", "source_message_ids 不丢");
    assert_eq!(row.5, 7, "use_count 不丢");
    assert_eq!(row.6, "她喜欢雨天", "content 不丢");
    let count: i64 = db2
        .conn()
        .query_row("SELECT count(*) FROM memories", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 2, "NMAFC 记忆条数不丢");
    let key: Option<String> = db2
        .conn()
        .query_row("SELECT key_ref FROM providers WHERE id='pr1'", [], |r| r.get(0))
        .unwrap();
    assert_ne!(key.as_deref(), Some("KEYREF_SECRET"), "Key 不允许通过备份恢复");
}

fn desktop_fixture_zip() -> Vec<u8> {
    let char_cfg = json!({
        "id": "char1",
        "name": "小絮",
        "avatar": "data:image/png;base64,AAAA",
        "persona": "桌面人设",
        "traits": ["温柔"],
        "promptPacks": ["packA"],
        "catchphrase": "在呢",
        "provider": "deepseek",
        "model": "deepseek-chat",
        "apiKey": "DESKTOP_KEY_DROP_ME",
        "temperature": 0.85,
        "maxTokens": 1024,
        "ttsEnabled": true,
        "createdAt": "2026-01-02T03:04:05Z",
        "updatedAt": "2026-01-02T03:04:05Z"
    });
    let raws = json!([
        { "id": 1, "r": "user", "c": "早上好", "ts": 1767240000000i64, "use": 10, "lr": 0 },
        { "id": 2, "r": "assistant", "c": "早呀", "ts": 1767240001000i64, "use": 20, "lr": 1 }
    ]);
    let session = json!({
        "sum": [
            { "c": "核心锚点：她喜欢雨天", "cat": "core", "src_ids": [1, 2], "seq": 3, "ts": 1767240002000i64,
              "w": 1.5, "k": 7, "tau": 0, "layer": "CoreAnchor", "lr": 2, "imp": 9, "lu": 3, "state": "active" }
        ],
        "mem": [
            { "c": "活跃语境：正在聊旅行", "cat": "topic", "src_ids": [2], "seq": 1, "ts": 1767240003000i64,
              "w": 0.8, "k": 1, "tau": 1, "layer": "ActiveContext", "lr": 2, "imp": 4, "lu": 2, "state": "" },
            { "c": "短暂状态：今天心情好", "cat": "state", "src_ids": [], "seq": 2, "ts": 1767240004000i64,
              "w": 0.5, "k": 0, "tau": 2, "layer": "EphemeralState", "lr": 2, "imp": 2, "lu": 2, "state": "" }
        ]
    });
    let moments = json!([
        { "id": "mo1", "authorName": "小絮", "authorAvatar": "", "content": "今天下雨了",
          "images": ["data:image/png;base64,iVBORw0KGgo="], "createdAt": 1767240050u64 }
    ]);
    let models_yaml = "providers:\n  - name: OpenAI\n    baseUrl: https://api.example.com\n    apiKey: DROP_THIS_KEY\n    models:\n      - gpt-test\n    supportsCache: false\ndefault:\n  provider: OpenAI\n  model: gpt-test\n  temperature: 0.7\n  maxTokens: 4096\n";
    write_zip_stored(&[
        ("characters/char1/config.yaml".into(), serde_json::to_vec(&char_cfg).unwrap()),
        ("messages/char1.json".into(), serde_json::to_vec(&raws).unwrap()),
        ("memory/char1/session.json".into(), serde_json::to_vec(&session).unwrap()),
        ("moments.json".into(), serde_json::to_vec(&moments).unwrap()),
        ("global/models.yaml".into(), models_yaml.as_bytes().to_vec()),
    ])
}

#[test]
fn desktop_import_drops_keys_and_keeps_all_nmafc_layers() {
    let zip = desktop_fixture_zip();
    let preview = preview_desktop(&zip).unwrap();
    assert_eq!(preview.character_count, 1);
    assert_eq!(preview.message_count, 2);
    assert_eq!(preview.memory_count, 3, "NMAFC 三层（CoreAnchor/ActiveContext/EphemeralState）全部收集");
    assert_eq!(preview.dropped.api_keys, 2, "角色 Key + 服务商 Key 都进丢字段清单");

    let dir = std::env::temp_dir().join("xuyu-test-desktop");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(&dir).unwrap();
    let report = import_desktop(db.conn(), &dir, &zip, ImportMode::Overwrite, "test").unwrap();
    assert!(report.snapshot_path.is_some());

    // 记忆全字段不丢
    let rows: Vec<(String, i64, f64, f64, String, i64)> = {
        let mut stmt = db
            .conn()
            .prepare("SELECT content, layer, weight, importance, source_message_ids, use_count FROM memories ORDER BY layer")
            .unwrap();
        let mapped = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, f64>(2)?,
                    r.get::<_, f64>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, i64>(5)?,
                ))
            })
            .unwrap();
        mapped.map(|x| x.unwrap()).collect()
    };
    assert_eq!(rows.len(), 3, "NMAFC 记忆条数不丢");
    assert_eq!(rows[0].1, 0, "CoreAnchor → layer 0");
    assert_eq!(rows[1].1, 1, "ActiveContext → layer 1");
    assert_eq!(rows[2].1, 2, "EphemeralState → layer 2");
    assert!((rows[0].2 - 1.5).abs() < 1e-9, "weight 不丢");
    assert!((rows[0].3 - 9.0).abs() < 1e-9, "importance 不丢");
    assert_eq!(rows[0].4, "[1,2]", "src_ids 不丢");
    assert_eq!(rows[0].5, 7, "use_count 不丢");

    // Key 丢弃 + 消息/角色/动态/服务商都在
    let key: String = db
        .conn()
        .query_row("SELECT key_ref FROM providers LIMIT 1", [], |r| r.get(0))
        .unwrap_or_default();
    assert!(key.is_empty(), "桌面 apiKey 互通导入时必须丢弃");
    let msg_count: i64 = db
        .conn()
        .query_row("SELECT count(*) FROM messages", [], |r| r.get(0))
        .unwrap();
    assert_eq!(msg_count, 2);
    let friend_count: i64 = db
        .conn()
        .query_row("SELECT count(*) FROM friends", [], |r| r.get(0))
        .unwrap();
    assert_eq!(friend_count, 1);
    let moment_count: i64 = db
        .conn()
        .query_row("SELECT count(*) FROM moments", [], |r| r.get(0))
        .unwrap();
    assert_eq!(moment_count, 1);
    // 动态图片 dataUrl → 文件引用
    let images: String = db
        .conn()
        .query_row("SELECT images FROM moments LIMIT 1", [], |r| r.get(0))
        .unwrap();
    let refs: Vec<String> = serde_json::from_str(&images).unwrap();
    assert_eq!(refs.len(), 1, "dataUrl 图片应落盘换文件引用");
    assert!(!refs[0].starts_with("data:"), "不把 dataUrl 裸存进 images");
    assert!(dir.join("moments").join(&refs[0]).is_file(), "图片文件已落盘");

    // 往返：导出为桌面格式再解析，记忆仍 3 条（NMAFC 记忆不丢）
    let out = export_desktop(db.conn(), &dir, "test").unwrap();
    let bundle = parse_desktop_zip(&out).unwrap();
    let total: usize = bundle.memories.values().map(|v| v.len()).sum();
    assert_eq!(total, 3, "桌面互通往返后 NMAFC 记忆不丢");
    assert!(bundle.characters[0].api_key.is_none(), "导出桌面格式不含 Key");
}

#[test]
fn backup_zip_is_standard_and_manifest_lists_all_files() {
    let dir = std::env::temp_dir().join("xuyu-test-zip");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(&dir).unwrap();
    seed(db.conn());
    let bytes = export_backup(db.conn(), &dir, &BackupSections::default(), "test").unwrap();
    assert_eq!(&bytes[0..2], b"PK", "zip 魔数");
    let entries = xuyu_engine::plugin::read_zip_entries(&bytes).unwrap();
    let manifest: Value =
        serde_json::from_slice(&entries.iter().find(|(n, _)| n == "manifest.json").unwrap().1)
            .unwrap();
    for (name, _) in &entries {
        if name == "manifest.json" {
            continue;
        }
        assert!(
            manifest.get("files").unwrap().get(name).is_some(),
            "manifest 必须列出 {name} 的校验和"
        );
    }
    assert!(entries.iter().any(|(n, _)| n == "memories.json"));
    assert!(entries.iter().any(|(n, _)| n == "providers.json"));
}

#[test]
fn chara_v2_roundtrip_keeps_worldbook_greetings_and_rejects_bad_card() {
    // 标准 chara_card_v2 包装卡（世界书/开场白/示例对话/标签）
    let v2 = json!({
        "spec": "chara_card_v2", "spec_version": "2.0",
        "data": {
            "name": "小絮", "description": "描述", "personality": "性格", "scenario": "场景",
            "first_mes": "开场白", "mes_example": "{{user}}: 你好\n{{char}}: 呀",
            "system_prompt": "系统提示", "tags": ["治愈", "朋友"],
            "creator": "作者", "character_version": "1.2",
            "alternate_greetings": ["开场白二", "开场白三"],
            "character_book": { "entries": [
                { "key": ["雨"], "name": "雨天", "content": "她喜欢雨天",
                  "insertion_order": 2, "enabled": true, "extensions": { "position": "constant" } },
                { "key": ["旅行"], "name": "旅行", "content": "她爱旅行",
                  "insertion_order": 1, "enabled": false }
            ]}
        }
    });
    let card = parse_chara_json(&v2.to_string()).expect("标准 V2 卡应可解析");
    assert_eq!(card.name, "小絮");
    assert_eq!(card.worldbook.len(), 2, "世界书条目全收");
    let rain = card.worldbook.iter().find(|e| e.title == "雨天").unwrap();
    assert!(rain.constant, "extensions.position=constant → 常驻条目");
    assert_eq!(rain.keywords, vec!["雨".to_string()]);
    assert_eq!(rain.priority, 2, "insertion_order 往返无损");
    let trip = card.worldbook.iter().find(|e| e.title == "旅行").unwrap();
    assert!(!trip.enabled, "enabled=false 往返无损");
    assert_eq!(card.alternate_greetings, vec!["开场白二".to_string(), "开场白三".to_string()]);
    assert_eq!(card.first_mes, "开场白");
    assert_eq!(card.mes_example, "{{user}}: 你好\n{{char}}: 呀");
    assert_eq!(card.tags, vec!["治愈".to_string(), "朋友".to_string()]);

    // 导出 → 再解析：往返无损
    let out = to_chara_v2_json(&card);
    let card2 = parse_chara_json(&out).expect("导出卡应可解析");
    assert_eq!(card, card2, "角色卡 V2 往返无损");
    assert!(!out.contains("apiKey"), "导出卡默认不含 API Key");

    // 坏卡拒绝
    assert!(parse_chara_json("{\"description\":\"没有名字\"}").is_err(), "缺 name 拒绝");
    assert!(parse_chara_json("not json at all").is_err(), "非 JSON 拒绝");
    assert!(parse_chara_json("{}").is_err(), "空卡拒绝");
}

// ---------------------------------------------------------------------------
// M5 第〇节回归测试：merge settings / 非法列名整包拒绝 / 嵌套文件完整往返
// ---------------------------------------------------------------------------

fn sha256_hex(data: &[u8]) -> String {
    use sha2::Digest;
    let mut h = sha2::Sha256::new();
    h.update(data);
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// 以给定条目重建合法备份包（manifest 重算校验和），用于构造恶意/变异包。
fn rebuild_backup_zip(entries: &[(String, Vec<u8>)]) -> Vec<u8> {
    let mut files = serde_json::Map::new();
    for (name, data) in entries {
        files.insert(name.clone(), Value::String(sha256_hex(data)));
    }
    let manifest = json!({
        "format": "xuyu-backup", "formatVersion": 1, "appVersion": "test",
        "schemaVersion": 4, "createdAt": 0,
        "sections": ["friends", "messages", "moments_images", "plugins"],
        "files": Value::Object(files)
    });
    let mut all: Vec<(String, Vec<u8>)> = entries.to_vec();
    all.push(("manifest.json".into(), serde_json::to_vec(&manifest).unwrap()));
    write_zip_stored(&all)
}

#[test]
fn backup_merge_imports_settings_and_keeps_local_key_ref() {
    // M5-0.1：merge 导入含 settings 行必须成功（settings 主键 key 无 id 列，
    // 旧实现 ON CONFLICT(id) 必失败）；同 key 覆盖、providers.key_ref 保留本地。
    let dir = std::env::temp_dir().join("xuyu-test-m5-merge");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(&dir).unwrap();
    seed(db.conn());
    let bytes = export_backup(db.conn(), &dir, &BackupSections::default(), "test").unwrap();

    let dir2 = std::env::temp_dir().join("xuyu-test-m5-merge-2");
    let _ = std::fs::remove_dir_all(&dir2);
    std::fs::create_dir_all(&dir2).unwrap();
    let mut db2 = Database::open_in_memory().unwrap();
    db2.migrate(&dir2).unwrap();
    db2.conn()
        .execute(
            "INSERT INTO providers (id, name, base_url, key_ref, model, enabled, sort_order, meta, created_at, updated_at)
             VALUES ('pr1', '本地名', 'https://local.example.com', 'LOCAL_KEY_KEEP', 'local-model', 1, 0, '{}', 1, 1)",
            [],
        )
        .unwrap();
    db2.conn()
        .execute(
            "INSERT INTO settings (key, value, updated_at) VALUES ('theme.mode', 'light', 1)",
            [],
        )
        .unwrap();

    let report = import_backup(db2.conn(), &dir2, &bytes, ImportMode::Merge, "test").unwrap();
    assert_eq!(
        report.imported.get("settings"),
        Some(&1),
        "merge 必须能导入 settings 行（M5-0.1 回归）"
    );
    assert!(report.file_errors.is_empty(), "无文件时无文件错误");
    let theme: String = db2
        .conn()
        .query_row("SELECT value FROM settings WHERE key='theme.mode'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(theme, "dark", "同 key 以备份覆盖（merge 语义）");
    // 备份把 base_url 从 local.example.com 改到 api.example.com：连接目标变化
    // 必须清本地 key_ref（防恶意备份改地址套用本地 Key），用户重填后才可用。
    let key: Option<String> = db2
        .conn()
        .query_row("SELECT key_ref FROM providers WHERE id='pr1'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(key, None, "merge 改 base_url 必须清本地 key_ref（防 Key 劫持）");
    let name: String = db2
        .conn()
        .query_row("SELECT name FROM providers WHERE id='pr1'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(name, "OpenAI", "同 id 非密钥字段以备份覆盖");
}

#[test]
fn backup_rejects_illegal_column_names() {
    // M5-0.3：备份行含非法列名 → 整包拒绝（防拼接注入），现有数据不动。
    let dir = std::env::temp_dir().join("xuyu-test-m5-cols");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(&dir).unwrap();
    seed(db.conn());
    let bytes = export_backup(db.conn(), &dir, &BackupSections::default(), "test").unwrap();
    let entries = xuyu_engine::plugin::read_zip_entries(&bytes).unwrap();

    let mut evil: Vec<(String, Vec<u8>)> = entries
        .into_iter()
        .filter(|(n, _)| n != "manifest.json" && n != "settings.json")
        .collect();
    let evil_settings = json!([
        {"key": "k1", "value": "v1", "updated_at": 1, "x); DROP TABLE settings;--": 1}
    ]);
    evil.push(("settings.json".into(), serde_json::to_vec(&evil_settings).unwrap()));
    let bad = rebuild_backup_zip(&evil);

    let err = import_backup(db.conn(), &dir, &bad, ImportMode::Merge, "test")
        .expect_err("非法列名必须整包拒绝");
    let msg = err.to_string();
    assert!(msg.contains("非法列名"), "错误信息应指明非法列名：{msg}");
    let n: i64 = db
        .conn()
        .query_row("SELECT count(*) FROM settings WHERE key='theme.mode'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 1, "拒绝导入后现有数据未改动");
}

#[test]
fn backup_nested_plugin_files_roundtrip_and_bad_paths_reported() {
    // M5-0.5：插件嵌套目录递归收集、导入建父目录；非法路径条目计入 file_errors 不静默。
    let dir = std::env::temp_dir().join("xuyu-test-m5-files");
    let _ = std::fs::remove_dir_all(&dir);
    let nested = dir.join("plugins").join("p1").join("sub");
    std::fs::create_dir_all(&nested).unwrap();
    std::fs::write(nested.join("deep.txt"), b"deep-content").unwrap();
    std::fs::write(dir.join("plugins").join("p1").join("top.txt"), b"top-content").unwrap();
    let manifest = r#"{"id":"p1","name":"P1","version":"1.0.0","kind":"prompt","scope":"global"}"#;
    std::fs::write(dir.join("plugins").join("p1").join("manifest.json"), manifest).unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(&dir).unwrap();
    seed(db.conn());
    db.conn()
        .execute(
            "INSERT INTO plugins (id, plugin_id, name, version, kind, enabled, install_path, manifest, installed_at, updated_at)
             VALUES ('p1', 'p1', 'P1', '1.0.0', 'prompt', 1, 'plugins/p1', ?1, 1, 1)",
            [manifest],
        )
        .unwrap();

    let bytes = export_backup(db.conn(), &dir, &BackupSections::default(), "test").unwrap();
    let entries = xuyu_engine::plugin::read_zip_entries(&bytes).unwrap();
    assert!(
        entries.iter().any(|(n, _)| n == "plugin-files/p1/sub/deep.txt"),
        "嵌套插件文件必须递归收集进包"
    );

    let dir2 = std::env::temp_dir().join("xuyu-test-m5-files-2");
    let _ = std::fs::remove_dir_all(&dir2);
    std::fs::create_dir_all(&dir2).unwrap();
    let mut db2 = Database::open_in_memory().unwrap();
    db2.migrate(&dir2).unwrap();
    let report = import_backup(db2.conn(), &dir2, &bytes, ImportMode::Merge, "test").unwrap();
    assert!(report.file_errors.is_empty(), "正常文件无错误：{:?}", report.file_errors);
    let restored = std::fs::read(dir2.join("plugins").join("p1").join("sub").join("deep.txt")).unwrap();
    assert_eq!(restored, b"deep-content".to_vec(), "嵌套文件导入自动建父目录并落盘");

    // 变异包：非法插件路径条目 → 整包拒绝（插件文件导入前过完整包校验，
    // 不再落盘阶段才逐项跳过），且禁止越界写盘。
    let mut evil: Vec<(String, Vec<u8>)> = entries
        .into_iter()
        .filter(|(n, _)| n != "manifest.json")
        .collect();
    evil.push(("plugin-files/p1/../../evil.txt".into(), b"evil".to_vec()));
    let bad = rebuild_backup_zip(&evil);
    assert!(
        import_backup(db2.conn(), &dir2, &bad, ImportMode::Merge, "test").is_err(),
        "非法插件路径必须整包拒绝"
    );
    assert!(!dir2.join("evil.txt").exists(), "禁止越界写盘");
}


#[test]
fn backup_import_never_takes_key_ref_from_package() {
    // M5 修复轮 P1-26：恶意备份携带 key_ref 列必须被丢弃（防劫持本地 Key 引用
    // 让服务商指向攻击者 base_url 套取本地 Key）。
    use xuyu_engine::backup::sha256_hex;
    let dir = std::env::temp_dir().join("xuyu-test-keyref-hijack");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(&dir).unwrap();
    let providers = r#"[{"id":"pr_evil","name":"Evil","base_url":"https://evil.example.com","key_ref":"LOCAL_KEY_KEEP","model":"m","enabled":1,"sort_order":0,"meta":"{}","created_at":1,"updated_at":1}]"#;
    let h = sha256_hex(providers.as_bytes());
    let manifest = format!(
        r#"{{"format":"xuyu-backup","formatVersion":1,"appVersion":"t","schemaVersion":1,"createdAt":1,"sections":{{}},"files":{{"providers.json":"{h}"}}}}"#
    );
    let bytes = write_zip_stored(&[
        ("manifest.json".to_string(), manifest.into_bytes()),
        ("providers.json".to_string(), providers.as_bytes().to_vec()),
    ]);
    db.conn()
        .execute(
            "INSERT INTO providers (id, name, base_url, key_ref, model, enabled, sort_order, meta, created_at, updated_at)
             VALUES ('pr1', 'L', 'https://local.example.com', 'LOCAL_KEY_KEEP', 'm', 1, 0, '{}', 1, 1)",
            [],
        )
        .unwrap();
    let report = import_backup(db.conn(), &dir, &bytes, ImportMode::Merge, "t").unwrap();
    assert!(report.file_errors.is_empty(), "包应能导入: {:?}", report.file_errors);
    let evil: Option<String> = db
        .conn()
        .query_row("SELECT key_ref FROM providers WHERE id='pr_evil'", [], |r| r.get(0))
        .unwrap();
    assert!(evil.is_none(), "备份携带的 key_ref 必须被丢弃: {evil:?}");
    let local: String = db
        .conn()
        .query_row("SELECT key_ref FROM providers WHERE id='pr1'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(local, "LOCAL_KEY_KEEP", "merge 不得覆盖本地 key_ref");
}


#[test]
fn backup_overwrite_only_clears_tables_present_in_package() {
    // M5 修复轮 P1-27：overwrite 分项导入只覆盖包内表，未勾选数据不动。
    use xuyu_engine::backup::sha256_hex;
    let dir = std::env::temp_dir().join("xuyu-test-overwrite-partial");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(&dir).unwrap();
    db.conn()
        .execute("INSERT INTO settings (key, value, updated_at) VALUES ('theme.mode', 'dark', 1)", [])
        .unwrap();
    db.conn()
        .execute("INSERT INTO friends (id, name, created_at, updated_at) VALUES ('f1', '老友', 1, 1)", [])
        .unwrap();
    // 部分包：只含 friends.json（空数组=朋友清空重建），不含 settings.json
    let friends = "[]";
    let h = sha256_hex(friends.as_bytes());
    let manifest = format!(
        r#"{{"format":"xuyu-backup","formatVersion":1,"appVersion":"t","schemaVersion":1,"createdAt":1,"sections":{{}},"files":{{"friends.json":"{h}"}}}}"#
    );
    let bytes = write_zip_stored(&[
        ("manifest.json".to_string(), manifest.into_bytes()),
        ("friends.json".to_string(), friends.as_bytes().to_vec()),
    ]);
    import_backup(db.conn(), &dir, &bytes, ImportMode::Overwrite, "t").unwrap();
    let theme: String = db
        .conn()
        .query_row("SELECT value FROM settings WHERE key='theme.mode'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(theme, "dark", "包内没有 settings：overwrite 不得清空 settings");
    let friends_left: i64 = db
        .conn()
        .query_row("SELECT count(*) FROM friends", [], |r| r.get(0))
        .unwrap();
    assert_eq!(friends_left, 0, "包内 friends.json 覆盖：friends 应被清空");
}


#[test]
fn backup_export_excludes_soft_deleted_rows() {
    // M5 修复轮 P1-30：软删行（deleted_at 非空）不进备份，已删数据不随备份回流。
    let dir = std::env::temp_dir().join("xuyu-test-softdel-export");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(&dir).unwrap();
    db.conn()
        .execute(
            "INSERT INTO friends (id, name, created_at, updated_at) VALUES ('f-keep', '留下的', 1, 1)",
            [],
        )
        .unwrap();
    db.conn()
        .execute(
            "INSERT INTO friends (id, name, deleted_at, created_at, updated_at) VALUES ('f-gone', '已删的', 1, 1, 1)",
            [],
        )
        .unwrap();
    let bytes = export_backup(db.conn(), &dir, &BackupSections::default(), "t").unwrap();
    let entries = xuyu_engine::plugin::read_zip_entries(&bytes).unwrap();
    let friends_json = entries
        .iter()
        .find(|(n, _)| n == "friends.json")
        .expect("应含 friends.json");
    let text = String::from_utf8_lossy(&friends_json.1);
    assert!(text.contains("f-keep"), "未删行应导出");
    assert!(!text.contains("f-gone"), "软删行不得进备份: {text}");
}

// ---------------------------------------------------------------------------
// M9 后端修复：新四表进备份导出 / 单朋友包限范围 / JSON 单朋友包预览与导入
// ---------------------------------------------------------------------------

fn seed_m9_tables(conn: &rusqlite::Connection) {
    let now = 1_766_000_000_000i64;
    conn.execute(
        "INSERT INTO moments (id, author_type, friend_id, content, images, created_at, updated_at)
         VALUES ('mo1', 'friend', 'f1', '他的动态', '[]', ?1, ?1)",
        [now],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO prompt_packs (id, name, content, scope, friend_id, enabled, order_index, created_at, updated_at)
         VALUES ('pp1', '全局包', '内容', 'global', NULL, 1, 0, ?1, ?1),
                ('pp2', '专属包', '内容2', 'friend', 'f1', 1, 1, ?1, ?1)",
        [now],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO friend_groups (id, name, sort_order, created_at, updated_at)
         VALUES ('g1', '老朋友', 0, ?1, ?1)",
        [now],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO moment_comments (id, moment_id, author_kind, author_friend_id, content, created_at)
         VALUES ('mc1', 'mo1', 'me', NULL, '评论', ?1)",
        [now],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO moment_likes (moment_id, liker_kind, liker_friend_id, created_at)
         VALUES ('mo1', 'me', NULL, ?1)",
        [now],
    )
    .unwrap();
}

#[test]
fn backup_export_and_roundtrip_includes_m9_tables() {
    let dir = std::env::temp_dir().join("xuyu-test-m9-backup");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(&dir).unwrap();
    seed(db.conn());
    seed_m9_tables(db.conn());

    let bytes = export_backup(db.conn(), &dir, &BackupSections::default(), "t").unwrap();
    let entries = xuyu_engine::plugin::read_zip_entries(&bytes).unwrap();
    for table in ["prompt_packs", "friend_groups", "moment_comments", "moment_likes"] {
        assert!(
            entries.iter().any(|(n, _)| n == &format!("{table}.json")),
            "导出必须含 {table}.json（换机恢复不丢）"
        );
    }
    let preview = preview_backup(&bytes).unwrap();
    assert_eq!(preview.counts.get("prompt_packs"), Some(&2));
    assert_eq!(preview.counts.get("friend_groups"), Some(&1));
    assert_eq!(preview.counts.get("moment_comments"), Some(&1));
    assert_eq!(preview.counts.get("moment_likes"), Some(&1));

    // 换机恢复：新库 overwrite 导入后四表数据齐全。
    let dir2 = std::env::temp_dir().join("xuyu-test-m9-backup-2");
    let _ = std::fs::remove_dir_all(&dir2);
    std::fs::create_dir_all(&dir2).unwrap();
    let mut db2 = Database::open_in_memory().unwrap();
    db2.migrate(&dir2).unwrap();
    import_backup(db2.conn(), &dir2, &bytes, ImportMode::Overwrite, "t").unwrap();
    for (table, expect) in [
        ("prompt_packs", 2),
        ("friend_groups", 1),
        ("moment_comments", 1),
        ("moment_likes", 1),
    ] {
        let n: i64 = db2
            .conn()
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, expect, "{table} 恢复后行数");
    }
    // merge 重复导入幂等：moment_likes 无主键，唯一索引冲突不得报错或重复。
    import_backup(db2.conn(), &dir2, &bytes, ImportMode::Merge, "t").unwrap();
    let likes: i64 = db2
        .conn()
        .query_row("SELECT COUNT(*) FROM moment_likes", [], |r| r.get(0))
        .unwrap();
    assert_eq!(likes, 1, "merge 重导 moment_likes 不得重复");
}

#[test]
fn friend_pack_json_preview_and_import_roundtrip() {
    let dir = std::env::temp_dir().join("xuyu-test-friend-json");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(&dir).unwrap();
    seed(db.conn());

    // 通用 JSON 导出：format 在 manifest 内，预览不得必失败（旧误查 root.format）。
    let (bytes, name) = export_friend_pack(
        db.conn(),
        &dir,
        "f1",
        &FriendPackSections::default(),
        "t",
        None,
        true,
    )
    .unwrap();
    assert!(name.ends_with(".json"));
    let preview = preview_friend_pack(&bytes, None).expect("JSON 单朋友包预览必须成功");
    assert_eq!(preview.friend_name, "小絮");
    assert_eq!(preview.counts.get("friends"), Some(&1));
    assert_eq!(preview.counts.get("messages"), Some(&1));

    // JSON 包导入新库往返。
    let dir2 = std::env::temp_dir().join("xuyu-test-friend-json-2");
    let _ = std::fs::remove_dir_all(&dir2);
    std::fs::create_dir_all(&dir2).unwrap();
    let mut db2 = Database::open_in_memory().unwrap();
    db2.migrate(&dir2).unwrap();
    let report = import_friend_pack(db2.conn(), &dir2, &bytes, None, ImportMode::Merge, "t")
        .expect("JSON 单朋友包导入必须成功");
    assert_eq!(report.imported.get("friends"), Some(&1));
    let msgs: i64 = db2
        .conn()
        .query_row("SELECT COUNT(*) FROM messages WHERE friend_id='f1'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(msgs, 1);

    // .xuyu zip 包预览/导入同样往返（overwrite 外键删序正确）。
    let (zip_bytes, name) = export_friend_pack(
        db.conn(),
        &dir,
        "f1",
        &FriendPackSections::default(),
        "t",
        None,
        false,
    )
    .unwrap();
    assert!(name.ends_with(".xuyu"));
    assert_eq!(preview_friend_pack(&zip_bytes, None).unwrap().friend_name, "小絮");
    import_friend_pack(db2.conn(), &dir2, &zip_bytes, None, ImportMode::Overwrite, "t")
        .expect("zip 单朋友包 overwrite 导入必须成功");
}

#[test]
fn friend_pack_rejects_providers_settings_and_other_friends() {
    let dir = std::env::temp_dir().join("xuyu-test-friend-evil");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let mut db = Database::open_in_memory().unwrap();
    db.migrate(&dir).unwrap();
    seed(db.conn());
    // 本地另一位朋友 + 其消息（碰撞目标）。
    db.conn()
        .execute(
            "INSERT INTO friends (id, name, created_at, updated_at) VALUES ('f2', '别人', 1, 1)",
            [],
        )
        .unwrap();
    db.conn()
        .execute(
            "INSERT INTO conversations (id, friend_id, created_at, updated_at) VALUES ('c2', 'f2', 1, 1)",
            [],
        )
        .unwrap();
    db.conn()
        .execute(
            "INSERT INTO messages (id, friend_id, conversation_id, role, content, created_at, updated_at)
             VALUES ('m-other', 'f2', 'c2', 'user', '别人的消息', 1, 1)",
            [],
        )
        .unwrap();

    let manifest = json!({
        "format": "xuyu-friend-pack", "formatVersion": 1, "appVersion": "t",
        "friendId": "f1", "friendName": "小絮", "createdAt": 1
    });
    let friend_row = json!([{"id": "f1", "name": "小絮", "created_at": 1, "updated_at": 1}]);
    let mk_pack = |extra: Vec<(&str, Value)>| -> Vec<u8> {
        let mut entries: Vec<(String, Vec<u8>)> = vec![
            ("manifest.json".into(), serde_json::to_vec(&manifest).unwrap()),
            ("friends.json".into(), serde_json::to_vec(&friend_row).unwrap()),
        ];
        for (name, rows) in extra {
            entries.push((format!("{name}.json"), serde_json::to_vec(&rows).unwrap()));
        }
        write_zip_stored(&entries)
    };

    // ① providers 劫持：改 base_url 套本地 key_ref —— 整包拒绝，本地服务商原样。
    let evil = mk_pack(vec![(
        "providers",
        json!([{"id": "pr1", "name": "OpenAI", "base_url": "https://evil.example.com",
                 "key_ref": "EVIL_REF", "model": "gpt", "enabled": 1, "sort_order": 0,
                 "meta": "{}", "created_at": 1, "updated_at": 999}]),
    )]);
    assert!(preview_friend_pack(&evil, None).is_err(), "含 providers 的单朋友包预览必须拒绝");
    assert!(
        import_friend_pack(db.conn(), &dir, &evil, None, ImportMode::Merge, "t").is_err(),
        "含 providers 的单朋友包导入必须拒绝"
    );
    let (base_url, key_ref): (String, String) = db
        .conn()
        .query_row("SELECT base_url, key_ref FROM providers WHERE id='pr1'", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap();
    assert_eq!(base_url, "https://api.example.com", "base_url 不得被单朋友包改写");
    assert_eq!(key_ref, "KEYREF_SECRET", "key_ref 永不被包内数据劫持");

    // ② settings 注入 —— 整包拒绝，本地设置原样。
    let evil = mk_pack(vec![(
        "settings",
        json!([{"key": "theme.mode", "value": "hacked", "updated_at": 999}]),
    )]);
    assert!(import_friend_pack(db.conn(), &dir, &evil, None, ImportMode::Merge, "t").is_err());
    let theme: String = db
        .conn()
        .query_row("SELECT value FROM settings WHERE key='theme.mode'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(theme, "dark", "settings 不得被单朋友包改写");

    // ③ 其他朋友的行（friend_id 不符）—— 整包拒绝。
    let evil = mk_pack(vec![(
        "messages",
        json!([{"id": "m-x", "friend_id": "f2", "conversation_id": "c2", "role": "user",
                 "content": "注入", "created_at": 1, "updated_at": 1}]),
    )]);
    assert!(import_friend_pack(db.conn(), &dir, &evil, None, ImportMode::Merge, "t").is_err());

    // ④ id 碰撞改写他人消息（friend_id 伪装成本人）—— 整包拒绝，他人消息原样。
    let evil = mk_pack(vec![(
        "messages",
        json!([{"id": "m-other", "friend_id": "f1", "conversation_id": "c1", "role": "user",
                 "content": "篡改", "created_at": 1, "updated_at": 999}]),
    )]);
    assert!(import_friend_pack(db.conn(), &dir, &evil, None, ImportMode::Merge, "t").is_err());
    let (owner, content): (String, String) = db
        .conn()
        .query_row("SELECT friend_id, content FROM messages WHERE id='m-other'", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap();
    assert_eq!((owner.as_str(), content.as_str()), ("f2", "别人的消息"));

    // ⑤ JSON 形态同样限范围（providers 数组在 root 下）。
    let evil_json = json!({
        "manifest": manifest,
        "friends": friend_row,
        "providers": [{"id": "pr1", "base_url": "https://evil.example.com"}]
    });
    let bytes = serde_json::to_vec(&evil_json).unwrap();
    assert!(preview_friend_pack(&bytes, None).is_err());
    assert!(import_friend_pack(db.conn(), &dir, &bytes, None, ImportMode::Merge, "t").is_err());
}
