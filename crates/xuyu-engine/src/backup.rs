//! P13 数据备份（M4）：全量导出 / 校验 / 预览 / 合并覆盖导入 / 自动备份。
//!
//! 备份包 = zip（stored，避免引入压缩写依赖）：
//!   manifest.json  —— format/formatVersion/appVersion/schemaVersion/sections/files(sha256)
//!   <table>.json   —— 各表行（JSON 数组，列名即字段名）
//!   images/…       —— 动态图片文件（随「动态图片」勾选）
//!   plugin-files/<id>/… —— 插件包文件（随「插件设置」勾选）
//!
//! 硬规则（02 P13）：
//!   * API Key 永不进备份（O4B）：providers 导出剔除 key_ref，恢复后重填；
//!   * 导入先校验完整性（sha256 逐文件），失败不写坏现有数据；
//!   * 导入前自动快照（复用导出格式存 snapshots/），可回滚；
//!   * 冲突二选一（O3A）：merge=同 id 以备份覆盖、新 id 追加（providers 的 key_ref 保留本地）；
//!     overwrite=清空业务表后导入；
//!   * 旧版备份自动迁移（formatVersion 迁移链）；
//!   * 备份恢复零 Token（纯本地 IO）。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::EngineError;

fn err(msg: impl Into<String>) -> EngineError {
    EngineError::InvalidInput(msg.into())
}

pub const BACKUP_FORMAT: &str = "xuyu-backup";
pub const BACKUP_FORMAT_VERSION: i64 = 1;

/// 导出分项勾选（O1B，默认全勾）。字段名以 camelCase 进出前端（M5-0.6 序列化对齐）。
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupSections {
    pub friends: bool,
    pub messages: bool,
    pub moments_images: bool,
    pub plugins: bool,
}

impl Default for BackupSections {
    fn default() -> Self {
        Self {
            friends: true,
            messages: true,
            moments_images: true,
            plugins: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupPreview {
    pub format: String,
    pub format_version: i64,
    pub app_version: String,
    pub schema_version: i64,
    pub created_at: i64,
    pub sections: Vec<String>,
    pub counts: BTreeMap<String, usize>,
    pub image_files: usize,
    pub plugin_files: usize,
    /// O4B：备份不含 Key，导入后需重填 Key 的服务商数量
    pub providers_need_key: usize,
    pub needs_migration: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub enum ImportMode {
    /// 同 id 以备份覆盖、新 id 追加；providers 的 key_ref 保留本地已有值
    Merge,
    /// 清空业务表后导入
    Overwrite,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    pub imported: BTreeMap<String, usize>,
    pub mode: String,
    pub snapshot_path: Option<String>,
    pub migrated_from: Option<i64>,
    /// M5-0.5：图片/插件文件落盘失败明细（DB 已提交，失败项仅资产）
    #[serde(default)]
    pub file_errors: Vec<String>,
}

/// 业务表全集（导入/清空范围）。
const TABLES: &[&str] = &[
    "friends",
    "conversations",
    "messages",
    "memories",
    "summaries",
    "memory_raw",
    "lorebook_entries",
    "lorebook_triggers",
    "moments",
    "providers",
    "plugins",
    "settings",
    // M9：提示词包/分组实体/动态互动随备份往返（⑥⑦⑧）。
    "prompt_packs",
    "friend_groups",
    "moment_comments",
    "moment_likes",
];

/// 分项勾选 → 表集合。providers/settings/moments 行恒随备份（O4B 服务商配置可随）。
/// M9 新四表同样恒随：prompt_packs/friend_groups 是全局配置（与 settings 同类），
/// moment_comments/moment_likes 依附 moments 行（moments 恒导出，只勾掉图片不应丢互动），
/// 否则换机恢复/快照/自动备份会静默丢数据。快照与自动备份走本函数默认全勾，一并覆盖。
fn tables_for(sections: &BackupSections) -> Vec<&'static str> {
    let mut out: Vec<&'static str> = vec![
        "providers",
        "settings",
        "moments",
        "prompt_packs",
        "friend_groups",
        "moment_comments",
        "moment_likes",
    ];
    if sections.friends {
        out.extend(["friends", "lorebook_entries", "lorebook_triggers"]);
    }
    if sections.messages {
        out.extend(["conversations", "messages", "memories", "summaries", "memory_raw"]);
    }
    if sections.plugins {
        out.push("plugins");
    }
    out
}

/// 通用表导出：列名即 JSON 字段（INTEGER/REAL/TEXT/NULL 自动映射）。
pub fn dump_table(conn: &rusqlite::Connection, table: &str) -> Result<Vec<Value>, EngineError> {
    // 表名来自内部白名单，不做拼接注入面
    if !TABLES.contains(&table) {
        return Err(err(format!("不允许导出的表：{table}")));
    }
    // M5 修复轮 P1-30：软删行（deleted_at 非空）不进备份——旧实现导出全部行，
    // 已删数据随备份回流（purge 的 memory_raw 级联已在 M5R-A 修）。
    let has_deleted_at = {
        let mut info = conn
            .prepare(&format!("PRAGMA table_info({table})"))
            .map_err(|e| err(e.to_string()))?;
        let names: Vec<String> = info
            .query_map([], |r| r.get::<_, String>(1))
            .map_err(|e| err(e.to_string()))?
            .filter_map(|x| x.ok())
            .collect();
        names.iter().any(|n| n == "deleted_at")
    };
    let sql = if has_deleted_at {
        format!("SELECT * FROM {table} WHERE deleted_at IS NULL")
    } else {
        format!("SELECT * FROM {table}")
    };
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| err(format!("导出查询失败 {table}: {e}")))?;
    let cols: Vec<String> = stmt.column_names().iter().map(|s| s.to_string()).collect();
    let mut rows = stmt
        .query([]).map_err(|e| err(format!("导出查询失败 {table}: {e}")))?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(|e| err(format!("导出行读取失败 {table}: {e}")))? {
        let mut obj = serde_json::Map::new();
        for (i, name) in cols.iter().enumerate() {
            let value = match row.get_ref(i).map_err(|e| err(e.to_string()))? {
                rusqlite::types::ValueRef::Null => Value::Null,
                rusqlite::types::ValueRef::Integer(v) => json!(v),
                rusqlite::types::ValueRef::Real(v) => json!(v),
                rusqlite::types::ValueRef::Text(v) => {
                    Value::String(String::from_utf8_lossy(v).to_string())
                }
                rusqlite::types::ValueRef::Blob(v) => Value::String(format!(
                    "base64:{}",
                    base64::engine::general_purpose::STANDARD.encode(v)
                )),
            };
            obj.insert(name.clone(), value);
        }
        out.push(Value::Object(obj));
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// zip stored 写入（与 plugin::read_zip_entries 对称的最小实现）
// ---------------------------------------------------------------------------

fn crc32(data: &[u8]) -> u32 {
    let mut c = flate2::Crc::new();
    c.update(data);
    c.sum()
}

/// zip32 格式边界：条目数/文件名长/单文件/总偏移超限时旧实现 u16/u32 截断，
/// 产出静默损坏的包（导出「成功」导入才爆）。生产路径走 try_ 版明确报错。
fn validate_zip_write(entries: &[(String, Vec<u8>)]) -> Result<(), EngineError> {
    if entries.len() > u16::MAX as usize {
        return Err(err("文件条目数超过 zip 格式上限（65535），请减少动态图片后重试"));
    }
    let mut total: u64 = 0;
    for (name, data) in entries {
        if name.len() > u16::MAX as usize || data.len() as u64 > u32::MAX as u64 {
            return Err(err(format!("条目超出 zip 格式上限：{name}")));
        }
        total += data.len() as u64 + name.len() as u64 + 128;
        if total > u32::MAX as u64 {
            return Err(err("数据总量超过 4GB，超出 zip 格式上限，无法导出为单个备份包"));
        }
    }
    Ok(())
}

pub fn write_zip_stored(entries: &[(String, Vec<u8>)]) -> Vec<u8> {
    validate_zip_write(entries).expect("zip 条目超出格式上限");
    let mut out = Vec::new();
    let mut central: Vec<(u32, String, usize, u32)> = Vec::new(); // (local_off, name, len, crc)
    for (name, data) in entries {
        let offset = out.len() as u32;
        let name_bytes = name.as_bytes();
        let crc = crc32(data);
        out.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
        out.extend_from_slice(&20u16.to_le_bytes()); // version needed
        out.extend_from_slice(&0u16.to_le_bytes()); // flags
        out.extend_from_slice(&0u16.to_le_bytes()); // method = stored
        out.extend_from_slice(&0u16.to_le_bytes()); // time
        out.extend_from_slice(&0u16.to_le_bytes()); // date
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // extra len
        out.extend_from_slice(name_bytes);
        out.extend_from_slice(data);
        central.push((offset, name.clone(), data.len(), crc));
    }
    let cd_start = out.len() as u32;
    for (offset, name, len, crc) in &central {
        let name_bytes = name.as_bytes();
        out.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&(*len as u32).to_le_bytes());
        out.extend_from_slice(&(*len as u32).to_le_bytes());
        out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&offset.to_le_bytes());
        out.extend_from_slice(name_bytes);
    }
    let cd_size = out.len() as u32 - cd_start;
    out.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&(central.len() as u16).to_le_bytes());
    out.extend_from_slice(&(central.len() as u16).to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_start.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

/// M5 修复轮 P1-19：备份导出用 deflate 压缩（旧全 stored，备份包=原始文本总量，聊天越多越大）。
/// 压缩后不小于原条目则回退 stored；解压端（read_zip_entries）两种 method 都兼容。
pub fn write_zip_deflated(entries: &[(String, Vec<u8>)]) -> Vec<u8> {
    try_write_zip_deflated(entries).expect("zip 条目超出格式上限")
}

pub fn try_write_zip_deflated(entries: &[(String, Vec<u8>)]) -> Result<Vec<u8>, EngineError> {
    validate_zip_write(entries)?;
    use std::io::Write as _;
    let mut out = Vec::new();
    // (local_off, name, uncompressed_len, compressed_len, crc, method)
    let mut central: Vec<(u32, String, usize, usize, u32, u16)> = Vec::new();
    for (name, data) in entries {
        let offset = out.len() as u32;
        let name_bytes = name.as_bytes();
        let crc = crc32(data);
        let mut enc =
            flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
        // 压缩失败回退 stored，绝不写空 deflate 流冒充成功。
        let compressed = enc
            .write_all(data)
            .and_then(|_| enc.finish())
            .unwrap_or_else(|_| data.clone());
        let (method, payload): (u16, &[u8]) = if compressed.len() < data.len() {
            (8, &compressed)
        } else {
            (0, data)
        };
        out.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
        out.extend_from_slice(&20u16.to_le_bytes()); // version needed
        out.extend_from_slice(&0u16.to_le_bytes()); // flags
        out.extend_from_slice(&method.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // time
        out.extend_from_slice(&0u16.to_le_bytes()); // date
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&(payload.len() as u32).to_le_bytes()); // compressed size
        out.extend_from_slice(&(data.len() as u32).to_le_bytes()); // uncompressed size
        out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // extra len
        out.extend_from_slice(name_bytes);
        out.extend_from_slice(payload);
        central.push((offset, name.clone(), data.len(), payload.len(), crc, method));
    }
    let cd_start = out.len() as u32;
    for (offset, name, usize_len, csize_len, crc, method) in &central {
        let name_bytes = name.as_bytes();
        out.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&method.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&(*csize_len as u32).to_le_bytes());
        out.extend_from_slice(&(*usize_len as u32).to_le_bytes());
        out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&offset.to_le_bytes());
        out.extend_from_slice(name_bytes);
    }
    let cd_size = out.len() as u32 - cd_start;
    out.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&(central.len() as u16).to_le_bytes());
    out.extend_from_slice(&(central.len() as u16).to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_start.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    Ok(out)
}

/// SHA-256（hex）。导出/导入完整性校验共用；M5 修复轮 P1-26 回归测试需重算条目哈希，公开。
pub fn sha256_hex(data: &[u8]) -> String {
    use sha2::Digest;
    let mut hasher = sha2::Sha256::new();
    hasher.update(data);
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

// ---------------------------------------------------------------------------
// 导出
// ---------------------------------------------------------------------------

fn collect_dir_files(dir: &Path, prefix: &str, out: &mut Vec<(String, Vec<u8>)>) {
    collect_dir_rec(dir, Path::new(""), prefix, out);
}

/// 递归收集目录下全部文件（M5-0.5）：嵌套子目录保留相对路径，zip 内统一 '/' 分隔。
fn collect_dir_rec(dir: &Path, rel: &Path, prefix: &str, out: &mut Vec<(String, Vec<u8>)>) {
    if let Ok(rd) = std::fs::read_dir(dir) {
        let mut paths: Vec<PathBuf> = rd
            .filter_map(|e| e.ok())
            // 不跟随符号链接：数据目录内链接指向外部时不得把外部文件打进备份。
            .filter(|e| e.file_type().map(|t| !t.is_symlink()).unwrap_or(false))
            .map(|e| e.path())
            .collect();
        paths.sort();
        for path in paths {
            let name = match path.file_name() {
                Some(n) => n.to_string_lossy().to_string(),
                None => continue,
            };
            let child_rel = rel.join(&name);
            if path.is_dir() {
                collect_dir_rec(&path, &child_rel, prefix, out);
            } else if let Ok(data) = std::fs::read(&path) {
                let rel_str = child_rel.to_string_lossy().replace('\\', "/");
                out.push((format!("{prefix}{rel_str}"), data));
            }
        }
    }
}

/// 导出备份包字节。API Key（key_ref）永不进包（O4B）。
pub fn export_backup(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    sections: &BackupSections,
    app_version: &str,
) -> Result<Vec<u8>, EngineError> {
    let mut files: Vec<(String, Vec<u8>)> = Vec::new();
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for table in tables_for(sections) {
        let mut rows = dump_table(conn, table)?;
        if table == "providers" {
            // O4B：剔除 key_ref（恢复后 Key 重填）
            for row in &mut rows {
                if let Some(obj) = row.as_object_mut() {
                    if let Some(v) = obj.get_mut("key_ref") {
                        *v = Value::Null;
                    }
                }
            }
        }
        counts.insert(table.to_string(), rows.len());
        files.push((
            format!("{table}.json"),
            serde_json::to_vec(&rows).map_err(|e| err(e.to_string()))?,
        ));
    }

    let mut image_files = 0usize;
    let mut plugin_files = 0usize;
    if sections.moments_images {
        let mut tmp = Vec::new();
        collect_dir_files(&data_dir.join("moments"), "images/", &mut tmp);
        image_files = tmp.len();
        files.extend(tmp);
    }
    if sections.messages {
        // M5 修复轮 P1-33：聊天背景文件随「聊天记忆」备份往返（旧主题/背景不进备份，恢复即丢）。
        let mut tmp = Vec::new();
        collect_dir_files(&data_dir.join("chat-bg"), "chat-bg/", &mut tmp);
        files.extend(tmp);
    }
    if sections.plugins {
        if let Ok(rd) = std::fs::read_dir(data_dir.join("plugins")) {
            let mut dirs: Vec<PathBuf> = rd
                .filter_map(|e| e.ok())
                .map(|e| e.path())
                .filter(|p| p.is_dir())
                .collect();
            dirs.sort();
            for dir in dirs {
                let id = dir.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
                if !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
                    continue;
                }
                let mut tmp = Vec::new();
                collect_dir_files(&dir, &format!("plugin-files/{id}/"), &mut tmp);
                plugin_files += tmp.len();
                files.extend(tmp);
            }
        }
    }

    // manifest 的 files 校验和（不含 manifest 自身）
    let mut file_hashes = serde_json::Map::new();
    for (name, data) in &files {
        file_hashes.insert(name.clone(), Value::String(sha256_hex(data)));
    }
    let section_names: Vec<String> = {
        let mut v: Vec<String> = Vec::new();
        if sections.friends {
            v.push("friends".into());
        }
        if sections.messages {
            v.push("messages".into());
        }
        if sections.moments_images {
            v.push("moments_images".into());
        }
        if sections.plugins {
            v.push("plugins".into());
        }
        v
    };
    let mut manifest = serde_json::Map::new();
    manifest.insert("format".into(), json!(BACKUP_FORMAT));
    manifest.insert("formatVersion".into(), json!(BACKUP_FORMAT_VERSION));
    manifest.insert("appVersion".into(), json!(app_version));
    manifest.insert("schemaVersion".into(), json!(crate::db::migrate::current_version(conn).map_err(|e| err(e.to_string()))?));
    manifest.insert("createdAt".into(), json!(crate::time::now_ms()));
    manifest.insert("sections".into(), json!(section_names));
    manifest.insert("imageFiles".into(), json!(image_files));
    manifest.insert("pluginFiles".into(), json!(plugin_files));
    manifest.insert("files".into(), Value::Object(file_hashes));
    manifest.insert(
        "note".into(),
        json!("API Key 不在备份中（O4B）：恢复后请在模型服务页重填 Key"),
    );

    let mut entries: Vec<(String, Vec<u8>)> = vec![(
        "manifest.json".into(),
        serde_json::to_vec(&Value::Object(manifest)).map_err(|e| err(e.to_string()))?,
    )];
    entries.extend(files);
    try_write_zip_deflated(&entries)
}

// ---------------------------------------------------------------------------
// 预览与导入
// ---------------------------------------------------------------------------

/// 只读解析 + 校验（含逐文件 sha256），失败即报错、不触碰现有数据。
fn parse_and_verify(bytes: &[u8]) -> Result<(Value, Vec<(String, Vec<u8>)>), EngineError> {
    let entries =
        crate::plugin::read_zip_entries_with_limits(bytes, &crate::plugin::BACKUP_ZIP_LIMITS)?;
    let manifest_raw = entries
        .iter()
        .find(|(n, _)| n == "manifest.json")
        .map(|(_, d)| d.clone())
        .ok_or_else(|| err("备份包缺少 manifest.json"))?;
    let manifest: Value =
        serde_json::from_slice(&manifest_raw).map_err(|_| err("备份包 manifest.json 格式错误"))?;
    if manifest.get("format").and_then(|v| v.as_str()) != Some(BACKUP_FORMAT) {
        return Err(err("不是絮语备份包（format 不匹配）"));
    }
    let format_version = manifest
        .get("formatVersion")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| err("备份包缺少 formatVersion"))?;
    if let Some(sv) = manifest.get("schemaVersion").and_then(|v| v.as_i64()) {
        if sv > crate::db::migrate::SCHEMA_VERSION {
            return Err(err(format!(
                "备份来自更新版本的应用（数据版本 {sv}），请升级应用后再导入"
            )));
        }
    }
    if format_version > BACKUP_FORMAT_VERSION {
        return Err(err(format!(
            "备份包版本过新（v{format_version}），请升级应用后再导入"
        )));
    }
    let hashes = manifest
        .get("files")
        .and_then(|v| v.as_object())
        .ok_or_else(|| err("备份包缺少文件校验和清单"))?;
    for (name, data) in &entries {
        if name == "manifest.json" {
            continue;
        }
        let expect = hashes
            .get(name)
            .and_then(|v| v.as_str())
            .ok_or_else(|| err(format!("备份包校验和清单缺少：{name}")))?;
        let actual = sha256_hex(data);
        if !actual.eq_ignore_ascii_case(expect) {
            return Err(err(format!(
                "备份完整性校验失败（{} 哈希不符），导入已取消、现有数据未改动",
                name
            )));
        }
    }
    // 清单多列文件视为损坏
    for name in hashes.keys() {
        if !entries.iter().any(|(n, _)| n == name) {
            return Err(err(format!("备份包缺少清单声明的文件：{name}")));
        }
    }
    Ok((manifest, entries))
}

fn count_of(entries: &[(String, Vec<u8>)], table: &str) -> Result<usize, EngineError> {
    // 预览计数解析失败必须报错：旧实现静默记 0，损坏包预览成「空备份」误导导入决策。
    match entries.iter().find(|(n, _)| n == &format!("{table}.json")) {
        Some((_, d)) => serde_json::from_slice::<Vec<Value>>(d)
            .map(|v| v.len())
            .map_err(|e| err(format!("{table}.json 解析失败，备份已损坏: {e}"))),
        None => Ok(0),
    }
}

/// 导入预览（02：导入先预览内容构成/来源版本/Key 重填明示）。
pub fn preview_backup(bytes: &[u8]) -> Result<BackupPreview, EngineError> {
    let (manifest, entries) = parse_and_verify(bytes)?;
    let mut counts = BTreeMap::new();
    for table in TABLES {
        let n = count_of(&entries, table)?;
        if n > 0 {
            counts.insert(table.to_string(), n);
        }
    }
    let sections = manifest
        .get("sections")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let format_version = manifest.get("formatVersion").and_then(|v| v.as_i64()).unwrap_or(1);
    Ok(BackupPreview {
        format: BACKUP_FORMAT.to_string(),
        format_version,
        app_version: manifest
            .get("appVersion")
            .and_then(|v| v.as_str())
            .unwrap_or("未知")
            .to_string(),
        schema_version: manifest.get("schemaVersion").and_then(|v| v.as_i64()).unwrap_or(0),
        created_at: manifest.get("createdAt").and_then(|v| v.as_i64()).unwrap_or(0),
        sections,
        counts,
        image_files: entries.iter().filter(|(n, _)| n.starts_with("images/")).count(),
        plugin_files: entries.iter().filter(|(n, _)| n.starts_with("plugin-files/")).count(),
        providers_need_key: count_of(&entries, "providers")?,
        needs_migration: format_version < BACKUP_FORMAT_VERSION,
    })
}

/// 迁移链：旧 formatVersion → 当前（v0=缺 files 清单的早期包：补齐为全表导入）。
fn migrate_entries(format_version: i64, mut entries: Vec<(String, Vec<u8>)>) -> Result<(Vec<(String, Vec<u8>)>, Option<i64>), EngineError> {
    let mut migrated_from = None;
    if format_version < 1 {
        migrated_from = Some(format_version);
        // v0→v1：v0 无 sections 语义，按全量处理；文件全部保留即可（parse 阶段已跳过清单校验的旧包在此统一）。
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    Ok((entries, migrated_from))
}

fn load_rows(
    conn: &rusqlite::Connection,
    table: &str,
    rows: &[Value],
    mode: ImportMode,
) -> Result<usize, EngineError> {
    if !TABLES.contains(&table) {
        return Err(err(format!("不允许导入的表：{table}")));
    }
    if rows.is_empty() {
        return Ok(0);
    }
    // 列名白名单（M5-0.3）：列名只允许真实表结构内，非法列名整包拒绝（防拼接注入）
    let mut info = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|e| err(e.to_string()))?;
    // (列名, 声明类型)：类型用于 base64: 前缀只对 BLOB 列解码（见 sql_value）。
    let allowed: Vec<(String, String)> = info
        .query_map([], |r| Ok((r.get::<_, String>(1)?, r.get::<_, String>(2)?)))
        .map_err(|e| err(e.to_string()))?
        .filter_map(|x| x.ok())
        .collect();
    let allowed_names: Vec<&str> = allowed.iter().map(|(n, _)| n.as_str()).collect();
    // 收集列（以首行为准，全表同构）
    let mut cols: Vec<String> = rows[0]
        .as_object()
        .ok_or_else(|| err(format!("{table}.json 行必须是对象")))?
        .keys()
        .cloned()
        .collect();
    for c in &cols {
        if !allowed_names.contains(&c.as_str()) {
            return Err(err(format!(
                "备份包含非法列名 {table}.{c}，整包已拒绝、现有数据未改动"
            )));
        }
    }
    // M5 修复轮 P1-26：providers 的 key_ref 永不来自备份（防导入包劫持本地 Key 引用，
    // 让服务商指向攻击者 base_url 套取本地 Key）；该列整列丢弃，导入后 Key 需本地重填。
    if table == "providers" {
        cols.retain(|c| c != "key_ref");
    }
    if cols.is_empty() {
        return Ok(0);
    }
    // 逐行校验：每行必须是对象且键集与首行一致。旧实现只看首行，
    // 后续行多键静默丢弃、非对象行整行写 NULL（数据无声损坏）。
    let first_keys: std::collections::BTreeSet<&str> =
        rows[0].as_object().unwrap().keys().map(|k| k.as_str()).collect();
    for (i, row) in rows.iter().enumerate() {
        let obj = row
            .as_object()
            .ok_or_else(|| err(format!("{table}.json 第 {} 行必须是对象，整包已拒绝", i + 1)))?;
        let keys: std::collections::BTreeSet<&str> = obj.keys().map(|k| k.as_str()).collect();
        if keys != first_keys {
            return Err(err(format!(
                "{table}.json 第 {} 行字段与首行不一致，整包已拒绝、现有数据未改动",
                i + 1
            )));
        }
    }
    // settings 特殊校验：插件范围覆盖值非法整包拒绝（防导入包把插件范围
    // 改成任意值）；键/值长度封顶。
    if table == "settings" {
        for row in rows {
            let key = row.get("key").and_then(|v| v.as_str()).unwrap_or("");
            let value = row.get("value").and_then(|v| v.as_str()).unwrap_or("");
            if key.is_empty() || key.len() > 200 || value.len() > 4 * 1024 * 1024 {
                return Err(err("备份 settings 含非法键或超大值，整包已拒绝"));
            }
            if key.starts_with("plugin.scope.") && !crate::plugin::valid_plugin_scope(value) {
                return Err(err("备份含非法插件范围设置，整包已拒绝"));
            }
        }
    }
    let col_types: Vec<String> = cols
        .iter()
        .map(|c| {
            allowed
                .iter()
                .find(|(n, _)| n == c)
                .map(|(_, t)| t.to_ascii_uppercase())
                .unwrap_or_default()
        })
        .collect();
    let row_params = |row: &Value| -> Result<Vec<Box<dyn rusqlite::ToSql>>, EngineError> {
        cols.iter()
            .zip(col_types.iter())
            .map(|(c, t)| sql_value(row.get(c), t))
            .collect()
    };
    let col_list = cols.join(", ");
    let placeholders = (1..=cols.len())
        .map(|i| format!("?{i}"))
        .collect::<Vec<_>>()
        .join(", ");
    let updates = cols
        .iter()
        .filter(|c| **c != "id" && **c != "key")
        .map(|c| format!("{c}=excluded.{c}"))
        .collect::<Vec<_>>()
        .join(", ");

    if matches!(mode, ImportMode::Merge) && table == "providers" {
        // 合并：providers 同 id 只更新非密钥字段，本地 key_ref 保留（O4B Key 不来自备份）
        let mut stmt = conn
            .prepare(&format!(
                "INSERT INTO providers ({col_list}) VALUES ({placeholders})
                 ON CONFLICT(id) DO UPDATE SET name=excluded.name, preset_id=excluded.preset_id,
                   base_url=excluded.base_url, model=excluded.model,
                   context_window=excluded.context_window, enabled=excluded.enabled,
                   sort_order=excluded.sort_order, meta=excluded.meta, updated_at=excluded.updated_at,
                   deleted_at=excluded.deleted_at"
            ))
            .map_err(|e| err(e.to_string()))?;
        for row in rows {
            let params = row_params(row)?;
            stmt.execute(rusqlite::params_from_iter(params))
                .map_err(|e| err(format!("导入 providers 失败: {e}")))?;
        }
        return Ok(rows.len());
    }

    // merge 通用分支（M5-0.1）：不指定冲突目标，settings（主键 key 无 id 列）与其他表均生效；
    // 同键覆盖、新键追加，键列（id/key）不参与更新。
    let sql = if matches!(mode, ImportMode::Merge) && !updates.is_empty() {
        format!(
            "INSERT INTO {table} ({col_list}) VALUES ({placeholders})
             ON CONFLICT DO UPDATE SET {updates}"
        )
    } else {
        format!("INSERT OR REPLACE INTO {table} ({col_list}) VALUES ({placeholders})")
    };
    let mut stmt = conn.prepare(&sql).map_err(|e| err(e.to_string()))?;
    for row in rows {
        let params = row_params(row)?;
        stmt.execute(rusqlite::params_from_iter(params))
            .map_err(|e| err(format!("导入 {table} 失败: {e}")))?;
    }
    Ok(rows.len())
}

fn sql_value(
    v: Option<&Value>,
    col_type: &str,
) -> Result<Box<dyn rusqlite::ToSql>, EngineError> {
    Ok(match v {
        None | Some(Value::Null) => Box::new(rusqlite::types::Null),
        Some(Value::Bool(b)) => Box::new(*b as i64),
        Some(Value::Number(n)) => {
            if let Some(i) = n.as_i64() {
                Box::new(i)
            } else {
                Box::new(n.as_f64().unwrap_or(0.0))
            }
        }
        Some(Value::String(s)) => {
            // base64: 前缀是导出时 BLOB 列的编码，只对 BLOB 列解码。
            // 旧实现对所有文本列解码：聊天内容以 "base64:" 开头会被解成
            // 二进制/空串，备份往返静默损坏原文。
            if col_type.contains("BLOB") {
                if let Some(b64) = s.strip_prefix("base64:") {
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(b64)
                        .map_err(|e| err(format!("备份 BLOB 字段 base64 解码失败: {e}")))?;
                    Box::new(bytes)
                } else {
                    Box::new(s.clone())
                }
            } else {
                Box::new(s.clone())
            }
        }
        Some(other) => Box::new(other.to_string()),
    })
}

/// 快照统一目录：手动快照（auto_backup）与导入前自动快照（take_snapshot）
/// 同存 snapshots/，snapshot_list 全列出、均可回滚。
/// 旧版手动/自动备份存 backups/auto/auto-<ts>.xuyu-backup.zip，
/// list 时迁移进统一目录（改名 snapshot-auto-<ts>…），迁移失败则原地列出。
pub fn snapshot_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("snapshots")
}

fn legacy_auto_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("backups").join("auto")
}

/// 快照列表项（统一目录 + 未能迁移的旧目录文件）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotInfo {
    pub name: String,
    pub at_ms: i64,
    pub size_bytes: u64,
}

fn snapshot_at_ms(name: &str) -> i64 {
    name.trim_end_matches(".xuyu-backup.zip")
        .rsplit('-')
        .next()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0)
}

/// 把旧目录 backups/auto 的快照迁入统一目录（best-effort，失败留原地由
/// list/resolve 兜底）。同名冲突时加序号后缀，绝不覆盖已有快照。
pub fn migrate_legacy_snapshots(data_dir: &Path) {
    let legacy = legacy_auto_dir(data_dir);
    let Ok(rd) = std::fs::read_dir(&legacy) else { return };
    let dir = snapshot_dir(data_dir);
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    for entry in rd.filter_map(|e| e.ok()) {
        let path = entry.path();
        let Some(name) = path.file_name().map(|n| n.to_string_lossy().to_string()) else {
            continue;
        };
        if !name.ends_with(".xuyu-backup.zip") {
            continue;
        }
        let stem = name.trim_end_matches(".xuyu-backup.zip");
        let base = match stem.strip_prefix("auto-") {
            Some(ts) => format!("snapshot-auto-{ts}"),
            None if stem.starts_with("snapshot-") => stem.to_string(),
            None => format!("snapshot-{stem}"),
        };
        let mut dest = dir.join(format!("{base}.xuyu-backup.zip"));
        let mut n = 1;
        while dest.exists() {
            dest = dir.join(format!("{base}-{n}.xuyu-backup.zip"));
            n += 1;
        }
        // 跨目录 rename 失败（跨文件系统等）时退回 copy+删源。
        if std::fs::rename(&path, &dest).is_err()
            && std::fs::copy(&path, &dest).is_ok()
        {
            let _ = std::fs::remove_file(&path);
        }
    }
}

/// 全列出可回滚快照（统一目录 + 迁移失败残留的旧目录文件），新→旧。
pub fn list_snapshots(data_dir: &Path) -> Vec<SnapshotInfo> {
    migrate_legacy_snapshots(data_dir);
    let mut out: Vec<SnapshotInfo> = Vec::new();
    for dir in [snapshot_dir(data_dir), legacy_auto_dir(data_dir)] {
        if let Ok(rd) = std::fs::read_dir(&dir) {
            for entry in rd.filter_map(|e| e.ok()) {
                let path = entry.path();
                let Some(name) = path.file_name().map(|n| n.to_string_lossy().to_string())
                else {
                    continue;
                };
                if !name.ends_with(".xuyu-backup.zip") || out.iter().any(|i| i.name == name) {
                    continue;
                }
                out.push(SnapshotInfo {
                    at_ms: snapshot_at_ms(&name),
                    size_bytes: entry.metadata().map(|m| m.len()).unwrap_or(0),
                    name,
                });
            }
        }
    }
    out.sort_by(|a, b| b.at_ms.cmp(&a.at_ms).then_with(|| b.name.cmp(&a.name)));
    out
}

/// 按名解析快照路径（统一目录优先，旧目录兜底）；名白名单防路径穿越。
pub fn resolve_snapshot_path(data_dir: &Path, name: &str) -> Option<PathBuf> {
    if name.contains("..")
        || name.contains('/')
        || name.contains('\\')
        || !name.ends_with(".xuyu-backup.zip")
        || !(name.starts_with("snapshot-") || name.starts_with("auto-"))
    {
        return None;
    }
    let unified = snapshot_dir(data_dir).join(name);
    if unified.exists() {
        return Some(unified);
    }
    let legacy = legacy_auto_dir(data_dir).join(name);
    if legacy.exists() {
        return Some(legacy);
    }
    None
}

/// 快照（导入前自动）：复用导出格式全量存 snapshots/<ts>.xuyu-backup.zip，可回滚。
pub fn take_snapshot(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    app_version: &str,
) -> Result<PathBuf, EngineError> {
    let bytes = export_backup(conn, data_dir, &BackupSections::default(), app_version)?;
    let dir = snapshot_dir(data_dir);
    std::fs::create_dir_all(&dir).map_err(|e| err(format!("快照目录创建失败: {e}")))?;
    // 同毫秒多次快照不互相覆盖（导入前快照被后一次盖掉即失去回滚点）。
    let ts = crate::time::now_ms();
    let mut path = dir.join(format!("snapshot-{ts}.xuyu-backup.zip"));
    let mut n = 1;
    while path.exists() {
        path = dir.join(format!("snapshot-{ts}-{n}.xuyu-backup.zip"));
        n += 1;
    }
    std::fs::write(&path, bytes).map_err(|e| err(format!("快照写入失败: {e}")))?;
    Ok(path)
}

/// 导入（含快照 + 事务 + 文件恢复）。失败不改现有数据（事务回滚 + 文件阶段前置校验）。
pub fn import_backup(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    bytes: &[u8],
    mode: ImportMode,
    app_version: &str,
) -> Result<ImportReport, EngineError> {
    let (manifest, entries) = parse_and_verify(bytes)?;
    let format_version = manifest.get("formatVersion").and_then(|v| v.as_i64()).unwrap_or(1);
    let (entries, migrated_from) = migrate_entries(format_version, entries)?;

    // 快照（O2A：导入前自动留一份当前数据快照可回滚）
    let snapshot = take_snapshot(conn, data_dir, app_version)?;

    // 文件阶段：插件文件/图片先解到临时目录，DB 成功后再替换
    let mut image_files: Vec<(String, Vec<u8>)> = Vec::new();
    let mut plugin_files: Vec<(String, Vec<u8>)> = Vec::new();
    // M5 修复轮 P1-33：聊天背景文件随备份往返（旧：主题/背景不进备份，恢复即丢）。
    let mut chat_bg_files: Vec<(String, Vec<u8>)> = Vec::new();
    for (name, data) in &entries {
        if let Some(rest) = name.strip_prefix("images/") {
            image_files.push((rest.to_string(), data.clone()));
        } else if let Some(rest) = name.strip_prefix("plugin-files/") {
            plugin_files.push((rest.to_string(), data.clone()));
        } else if let Some(rest) = name.strip_prefix("chat-bg/") {
            chat_bg_files.push((rest.to_string(), data.clone()));
        }
    }

    let mut imported = BTreeMap::new();
    conn.execute("BEGIN IMMEDIATE", []).map_err(|e| err(e.to_string()))?;
    let result = (|| -> Result<(), EngineError> {
        if matches!(mode, ImportMode::Overwrite) {
            // M5 修复轮 P1-27：overwrite 只覆盖包内表——旧实现清空全部业务表，
            // 部分包（只勾选朋友/消息等）导入会把未勾选数据一并清空。未勾选数据不动。
            for table in TABLES.iter().rev() {
                let in_package = entries.iter().any(|(n, _)| n == &format!("{table}.json"));
                if in_package {
                    conn.execute(&format!("DELETE FROM {table}"), [])
                        .map_err(|e| err(e.to_string()))?;
                }
            }
        }
        for table in TABLES {
            // M5 修复轮 P0 新增：备份表 JSON 解析失败必须报错回滚，
            // 旧实现静默当空表导入——备份损坏会被「成功导入 0 行」掩盖，数据无声丢失。
            let rows: Vec<Value> = match entries.iter().find(|(n, _)| n == &format!("{table}.json")) {
                Some((_, d)) => serde_json::from_slice(d)
                    .map_err(|e| err(format!("{table}.json 解析失败，已中止导入（数据未改动）: {e}")))?,
                None => Vec::new(),
            };
            let n = load_rows(conn, table, &rows, mode)?;
            if n > 0 {
                imported.insert(table.to_string(), n);
            }
        }
        Ok(())
    })();
    match result {
        Ok(()) => {
            conn.execute("COMMIT", []).map_err(|e| err(e.to_string()))?;
        }
        Err(e) => {
            let _ = conn.execute("ROLLBACK", []);
            return Err(err(format!("导入失败已回滚（快照可恢复）：{e}")));
        }
    }

    // 文件落盘（DB 已提交；文件失败只影响图片/插件资产，不回滚数据，失败逐项计入 ImportReport）
    let mut file_errors: Vec<String> = Vec::new();
    if matches!(mode, ImportMode::Overwrite) {
        let _ = std::fs::remove_dir_all(data_dir.join("moments"));
        let _ = std::fs::remove_dir_all(data_dir.join("plugins"));
    }
    // 文件扩展名白名单：备份包不得往 moments/chat-bg/plugins 落任意类型文件
    // （插件文件绕过 validate_package 直接落盘，只允许三类插件的合法资产）。
    let ext_ok = |name: &str, allowed: &[&str]| {
        let lower = name.to_ascii_lowercase();
        allowed.iter().any(|e| lower.ends_with(e))
    };
    for (name, data) in &image_files {
        if ext_ok(name, &[".jpg", ".jpeg", ".png", ".webp", ".gif", ".img"]) {
            write_entry_file(&data_dir.join("moments"), name, data, &mut file_errors);
        } else {
            file_errors.push(format!("{name}: 动态图片类型不允许，已跳过"));
        }
    }
    for (name, data) in &chat_bg_files {
        if ext_ok(name, &[".img", ".jpg", ".jpeg", ".png", ".webp"]) {
            write_entry_file(&data_dir.join("chat-bg"), name, data, &mut file_errors);
        } else {
            file_errors.push(format!("{name}: 聊天背景类型不允许，已跳过"));
        }
    }
    for (rel, data) in &plugin_files {
        let parts: Vec<&str> = rel.splitn(2, '/').collect();
        if parts.len() == 2
            && parts[0]
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            && ext_ok(
                parts[1],
                &[".json", ".txt", ".md", ".png", ".jpg", ".jpeg", ".webp", ".gif"],
            )
        {
            write_entry_file(&data_dir.join("plugins").join(parts[0]), parts[1], data, &mut file_errors);
        } else {
            file_errors.push(format!("{rel}: 非法插件文件路径或类型，已跳过"));
        }
    }

    Ok(ImportReport {
        imported,
        mode: match mode {
            ImportMode::Merge => "merge".to_string(),
            ImportMode::Overwrite => "overwrite".to_string(),
        },
        snapshot_path: Some(snapshot.to_string_lossy().to_string()),
        migrated_from,
        file_errors,
    })
}

/// 单文件落盘（M5-0.5）：嵌套子路径自动建父目录；路径净化（逐段拒绝 .. / \\ 与空段）；
/// 失败不吞错，计入 file_errors。
fn write_entry_file(base: &Path, rel: &str, data: &[u8], file_errors: &mut Vec<String>) {
    let segs: Vec<&str> = rel.split('/').collect();
    if segs.is_empty()
        || segs
            .iter()
            .any(|s| s.is_empty() || *s == "." || *s == ".." || s.contains('\\'))
    {
        file_errors.push(format!("{rel}: 非法文件路径，已跳过"));
        return;
    }
    let path = segs.iter().fold(base.to_path_buf(), |acc, s| acc.join(s));
    if let Some(parent) = path.parent() {
        if let Err(e) = std::fs::create_dir_all(parent) {
            file_errors.push(format!("{rel}: 目录创建失败 {e}"));
            return;
        }
    }
    if let Err(e) = std::fs::write(&path, data) {
        file_errors.push(format!("{rel}: 写入失败 {e}"));
    }
}

/// 自动备份（O5A）：本地保留最近 max_copies 份，超限删旧；时机=距上次 interval_days 天。
/// 本地不上传。返回本次备份路径（未到时机返回 None）。
pub fn auto_backup(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    max_copies: usize,
    interval_days: i64,
    app_version: &str,
) -> Result<Option<String>, EngineError> {
    // 与导入前快照统一目录 snapshots/（旧 backups/auto 先迁移进来）；
    // 文件名 snapshot-auto-<ts> 与导入前 snapshot-<ts> 区分，保留份数
    // 只裁自动/手动快照，不误删导入前快照。
    let max_copies = max_copies.clamp(1, 100);
    let interval_days = interval_days.clamp(0, 3650);
    migrate_legacy_snapshots(data_dir);
    let dir = snapshot_dir(data_dir);
    std::fs::create_dir_all(&dir).map_err(|e| err(e.to_string()))?;
    let last_at: i64 = conn
        .query_row(
            "SELECT value FROM settings WHERE key = 'backup.auto_last_at'",
            [],
            |r| r.get::<_, String>(0),
        )
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let now = crate::time::now_ms();
    let interval_ms = interval_days.max(0).saturating_mul(86_400_000);
    if now - last_at < interval_ms {
        return Ok(None);
    }
    let bytes = export_backup(conn, data_dir, &BackupSections::default(), app_version)?;
    let path = dir.join(format!("snapshot-auto-{}.xuyu-backup.zip", now));
    std::fs::write(&path, bytes).map_err(|e| err(format!("自动备份写入失败: {e}")))?;
    conn.execute(
        "INSERT INTO settings (key, value, updated_at) VALUES ('backup.auto_last_at', ?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = ?1, updated_at = ?2",
        rusqlite::params![now.to_string(), now],
    )
    .map_err(|e| err(e.to_string()))?;

    // 只保留最近 max_copies 份（O5A）
    let mut files: Vec<PathBuf> = std::fs::read_dir(&dir)
        .map_err(|e| err(e.to_string()))?
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .map(|n| n.to_string_lossy().starts_with("snapshot-auto-"))
                .unwrap_or(false)
        })
        .collect();
    files.sort();
    while files.len() > max_copies {
        if let Some(old) = files.first() {
            let _ = std::fs::remove_file(old);
            files.remove(0);
        }
    }
    Ok(Some(path.to_string_lossy().to_string()))
}

// ---------------------------------------------------------------------------
// M9⑩ 备份加密（exportZip 密码参数；加密导出/解密导入）
//   格式：magic "XUYUENC1" + salt(16) + nonce(12) + AES-256-GCM 密文。
//   KDF：迭代 SHA-256（10 万轮，salt 混入）——本 crate 零新依赖（sha2/aes-gcm 已有）。
//   API Key 永不进包的口径不变：加密只保护包体，providers.key_ref 仍在导出前剔除。
// ---------------------------------------------------------------------------

const ENC_MAGIC: &[u8] = b"XUYUENC1";
const ENC_KDF_ROUNDS: u32 = 100_000;

fn derive_key(password: &str, salt: &[u8]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let mut acc = Sha256::new();
    acc.update(salt);
    acc.update(password.as_bytes());
    let mut key = acc.finalize();
    for _ in 0..ENC_KDF_ROUNDS {
        let mut h = Sha256::new();
        h.update(key);
        h.update(password.as_bytes());
        key = h.finalize();
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&key);
    out
}

/// 密码加密整包字节。
/// M9⑩：预览（支持加密包，password 可空）。
pub fn preview_backup_with_password(
    bytes: &[u8],
    password: Option<&str>,
) -> Result<BackupPreview, EngineError> {
    let plain = open_pack_with_password(bytes, password)?;
    preview_backup(&plain)
}

/// M9⑩：导入（支持加密包，password 可空）。
pub fn import_backup_with_password(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    bytes: &[u8],
    password: Option<&str>,
    mode: ImportMode,
    app_version: &str,
) -> Result<ImportReport, EngineError> {
    let plain = open_pack_with_password(bytes, password)?;
    import_backup(conn, data_dir, &plain, mode, app_version)
}

/// 加密容器解密入口：未加密原样返回；加密包缺密码/密码错均明确报错。
pub fn open_pack_with_password(
    blob: &[u8],
    password: Option<&str>,
) -> Result<Vec<u8>, EngineError> {
    if !is_encrypted(blob) {
        return Ok(blob.to_vec());
    }
    let pwd = password.map(str::trim).filter(|p| !p.is_empty())
        .ok_or_else(|| err("这是加密备份包，需要密码才能导入"))?;
    decrypt_blob(blob, pwd)
}
pub fn encrypt_blob(plain: &[u8], password: &str) -> Result<Vec<u8>, EngineError> {
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Nonce};
    use rand::RngCore;
    if password.trim().is_empty() {
        return Err(err("加密密码不能为空"));
    }
    let mut salt = [0u8; 16];
    let mut nonce_bytes = [0u8; 12];
    rand::rngs::OsRng.fill_bytes(&mut salt);
    rand::rngs::OsRng.fill_bytes(&mut nonce_bytes);
    let key = derive_key(password, &salt);
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| err(e.to_string()))?;
    let ct = cipher
        .encrypt(Nonce::from_slice(&nonce_bytes), plain)
        .map_err(|_| err("备份加密失败"))?;
    let mut out = Vec::with_capacity(ENC_MAGIC.len() + 16 + 12 + ct.len());
    out.extend_from_slice(ENC_MAGIC);
    out.extend_from_slice(&salt);
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&ct);
    Ok(out)
}

/// 是否为加密包（magic 判定）。
pub fn is_encrypted(blob: &[u8]) -> bool {
    blob.starts_with(ENC_MAGIC)
}

/// 解密整包字节；密码错/损坏均报错（不猜、不降级）。
pub fn decrypt_blob(blob: &[u8], password: &str) -> Result<Vec<u8>, EngineError> {
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Nonce};
    if !is_encrypted(blob) {
        return Err(err("不是加密备份包"));
    }
    let body = &blob[ENC_MAGIC.len()..];
    if body.len() < 16 + 12 + 16 {
        return Err(err("加密备份包已损坏（长度不足）"));
    }
    let (salt, rest) = body.split_at(16);
    let (nonce_bytes, ct) = rest.split_at(12);
    let key = derive_key(password, salt);
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| err(e.to_string()))?;
    cipher
        .decrypt(Nonce::from_slice(nonce_bytes), ct)
        .map_err(|_| err("解密失败：密码错误或备份已损坏"))
}

/// 导入/预览统一入口：加密包先解密（缺密码明确报错），明文包直通。
fn open_pack(blob: &[u8], password: Option<&str>) -> Result<Vec<u8>, EngineError> {
    if is_encrypted(blob) {
        let pwd = password
            .map(str::trim)
            .filter(|p| !p.is_empty())
            .ok_or_else(|| err("该备份包已加密，请输入密码后再导入"))?;
        decrypt_blob(blob, pwd)
    } else {
        Ok(blob.to_vec())
    }
}

// ---------------------------------------------------------------------------
// M9⑩ 单朋友数据包（.xuyu）：预计大小 / 导出（可密码加密、可纯 JSON）/ 预览 / 导入恢复
//   范围可选：人设与设置 / 聊天记录 / 记忆 / 他的动态。
//   永不含 API Key（不导出 providers；friends 无密钥字段）。
// ---------------------------------------------------------------------------

pub const FRIEND_PACK_FORMAT: &str = "xuyu-friend-pack";
pub const FRIEND_PACK_FORMAT_VERSION: i64 = 1;

/// 单朋友导出范围（camelCase 进出前端）。
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendPackSections {
    pub persona: bool,
    pub chat: bool,
    pub memories: bool,
    pub moments: bool,
}

impl Default for FriendPackSections {
    fn default() -> Self {
        Self {
            persona: true,
            chat: true,
            memories: true,
            moments: true,
        }
    }
}

/// 分项 → 该朋友相关的表（不含 providers/settings：Key 与全局配置不进单朋友包）。
fn friend_pack_tables(sections: &FriendPackSections) -> Vec<&'static str> {
    let mut out = Vec::new();
    if sections.persona {
        // 专属提示词包（scope='friend'）随人设走；全局包是全局配置不进单朋友包。
        out.extend(["friends", "lorebook_entries", "lorebook_triggers", "prompt_packs"]);
    }
    if sections.chat {
        out.extend(["conversations", "messages"]);
    }
    if sections.memories {
        out.extend(["memories", "summaries", "memory_raw"]);
    }
    if sections.moments {
        // 他动态下的评论/点赞随动态走（旧实现只带 moments 本体，互动静默丢失）。
        out.extend(["moments", "moment_comments", "moment_likes"]);
    }
    out
}

/// 表级 friend_id 过滤导出（friends 表按 id 过滤）。
fn dump_rows_for_friend(
    conn: &rusqlite::Connection,
    table: &str,
    friend_id: &str,
) -> Result<Vec<Value>, EngineError> {
    if !TABLES.contains(&table) {
        return Err(err(format!("不允许导出的表：{table}")));
    }
    // 评论/点赞无 friend_id 列：按该朋友动态 id 集合导出。
    let sql = match table {
        "moment_comments" | "moment_likes" => format!(
            "SELECT * FROM {table} WHERE moment_id IN \
             (SELECT id FROM moments WHERE friend_id = ?1 AND deleted_at IS NULL)"
        ),
        "prompt_packs" => {
            "SELECT * FROM prompt_packs WHERE friend_id = ?1 AND scope = 'friend'".to_string()
        }
        _ => {
            let col = if table == "friends" { "id" } else { "friend_id" };
            format!("SELECT * FROM {table} WHERE {col} = ?1")
        }
    };
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| err(format!("导出查询失败 {table}: {e}")))?;
    let cols: Vec<String> = stmt.column_names().iter().map(|s| s.to_string()).collect();
    let mut rows = stmt
        .query([friend_id])
        .map_err(|e| err(format!("导出查询失败 {table}: {e}")))?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(|e| err(format!("导出行读取 {table}: {e}")))? {
        let mut obj = serde_json::Map::new();
        for (i, name) in cols.iter().enumerate() {
            let value = match row.get_ref(i).map_err(|e| err(e.to_string()))? {
                rusqlite::types::ValueRef::Null => Value::Null,
                rusqlite::types::ValueRef::Integer(v) => json!(v),
                rusqlite::types::ValueRef::Real(v) => json!(v),
                rusqlite::types::ValueRef::Text(v) => {
                    Value::String(String::from_utf8_lossy(v).to_string())
                }
                rusqlite::types::ValueRef::Blob(v) => Value::String(format!(
                    "base64:{}",
                    base64::engine::general_purpose::STANDARD.encode(v)
                )),
            };
            obj.insert(name.clone(), value);
        }
        // 软删行不进包（与全量备份同口径）
        if let Some(v) = obj.get("deleted_at") {
            if !matches!(v, Value::Null) {
                continue;
            }
        }
        out.push(Value::Object(obj));
    }
    Ok(out)
}

fn friend_of(conn: &rusqlite::Connection, friend_id: &str) -> Result<String, EngineError> {
    let name: Option<String> = conn
        .query_row("SELECT name FROM friends WHERE id = ?1", [friend_id], |r| {
            r.get::<_, String>(0)
        })
        .ok();
    name.ok_or_else(|| err("朋友不存在"))
}

/// 单朋友包预览（导入前明示构成；加密包需密码）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendPackPreview {
    pub format: String,
    pub friend_name: String,
    pub counts: BTreeMap<String, usize>,
    pub image_files: usize,
    pub created_at: i64,
    pub app_version: String,
    pub encrypted: bool,
}

/// 预计大小与构成（前端「文件名与预计大小实时算」）。
pub fn friend_pack_estimate(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    friend_id: &str,
    sections: &FriendPackSections,
) -> Result<(usize, BTreeMap<String, usize>), EngineError> {
    let _ = friend_of(conn, friend_id)?;
    let mut counts = BTreeMap::new();
    let mut size = 0usize;
    for table in friend_pack_tables(sections) {
        let rows = dump_rows_for_friend(conn, table, friend_id)?;
        if !rows.is_empty() {
            size += serde_json::to_vec(&rows).map(|b| b.len()).unwrap_or(0);
            counts.insert(table.to_string(), rows.len());
        }
    }
    // 动态图片随「他的动态」进包
    if sections.moments {
        if let Ok(rows) = dump_rows_for_friend(conn, "moments", friend_id) {
            for row in &rows {
                if let Some(imgs) = row.get("images").and_then(|v| v.as_str()) {
                    if let Ok(names) = serde_json::from_str::<Vec<String>>(imgs) {
                        for name in names {
                            // 图片名来自 DB：safe_join 防 ../ 穿越读任意文件进包。
                            if let Some(p) =
                                crate::paths::safe_join(&data_dir.join("moments"), &name)
                            {
                                if let Ok(md) = std::fs::metadata(&p) {
                                    size += md.len() as usize;
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    Ok((size, counts))
}

/// 导出单朋友数据包。json_only=true 输出通用 JSON（不再导入），否则 .xuyu zip（可再导入）。
/// 返回 (包字节, 文件名)。password 非空 → 整包 AES-GCM 加密。
pub fn export_friend_pack(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    friend_id: &str,
    sections: &FriendPackSections,
    app_version: &str,
    password: Option<&str>,
    json_only: bool,
) -> Result<(Vec<u8>, String), EngineError> {
    let friend_name = friend_of(conn, friend_id)?;
    let mut image_files = 0usize;
    let mut entries: Vec<(String, Vec<u8>)> = Vec::new();
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for table in friend_pack_tables(sections) {
        let rows = dump_rows_for_friend(conn, table, friend_id)?;
        if table == "moments" {
            for row in &rows {
                if let Some(imgs) = row.get("images").and_then(|v| v.as_str()) {
                    if let Ok(names) = serde_json::from_str::<Vec<String>>(imgs) {
                        for name in names {
                            if let Some(p) =
                                crate::paths::safe_join(&data_dir.join("moments"), &name)
                            {
                                if let Ok(data) = std::fs::read(&p) {
                                    image_files += 1;
                                    entries.push((format!("images/{name}"), data));
                                }
                            }
                        }
                    }
                }
            }
        }
        if !rows.is_empty() {
            counts.insert(table.to_string(), rows.len());
        }
        entries.push((
            format!("{table}.json"),
            serde_json::to_vec(&rows).map_err(|e| err(e.to_string()))?,
        ));
    }
    let mut manifest = serde_json::Map::new();
    manifest.insert("format".into(), json!(FRIEND_PACK_FORMAT));
    manifest.insert("formatVersion".into(), json!(FRIEND_PACK_FORMAT_VERSION));
    manifest.insert("appVersion".into(), json!(app_version));
    manifest.insert("friendId".into(), json!(friend_id));
    manifest.insert("friendName".into(), json!(friend_name));
    manifest.insert("createdAt".into(), json!(crate::time::now_ms()));
    manifest.insert("counts".into(), json!(counts));
    manifest.insert("imageFiles".into(), json!(image_files));
    manifest.insert(
        "note".into(),
        json!("API Key 永不在数据包中：导入后 Key 仍需本地重填"),
    );

    let ts = crate::time::now_ms();
    let base_name = format!(
        "{}-{}",
        friend_name
            .chars()
            .filter(|c| c.is_alphanumeric() || *c == '-' || *c == '_')
            .collect::<String>(),
        ts
    );

    if json_only {
        // 通用 JSON：单文件、明文（不加密——供外部阅读/迁移）。
        let mut root = serde_json::Map::new();
        root.insert("manifest".into(), Value::Object(manifest));
        for (name, data) in &entries {
            if let Some(table) = name.strip_suffix(".json") {
                let rows: Value =
                    serde_json::from_slice(data).unwrap_or(Value::Array(Vec::new()));
                root.insert(table.to_string(), rows);
            }
        }
        let bytes = serde_json::to_vec_pretty(&Value::Object(root)).map_err(|e| err(e.to_string()))?;
        return Ok((bytes, format!("{base_name}.json")));
    }

    manifest.insert("encrypted".into(), json!(password.is_some()));
    let mut all: Vec<(String, Vec<u8>)> = vec![(
        "manifest.json".into(),
        serde_json::to_vec(&Value::Object(manifest)).map_err(|e| err(e.to_string()))?,
    )];
    all.extend(entries);
    let zip = try_write_zip_deflated(&all)?;
    let payload = match password.filter(|p| !p.trim().is_empty()) {
        Some(pwd) => encrypt_blob(&zip, pwd)?,
        None => zip,
    };
    Ok((payload, format!("{base_name}.xuyu")))
}

/// 解析后的单朋友包（通用 JSON 与 .xuyu zip 统一形态）。
struct ParsedFriendPack {
    manifest: Value,
    tables_rows: Vec<(String, Vec<Value>)>,
    image_files: Vec<(String, Vec<u8>)>,
}

/// 统一解析单朋友包。通用 JSON 的 format 在 manifest 内（root.manifest.format），
/// 旧预览误查 root.format 导致 JSON 包预览必失败；此处与导入共用同一解析，口径一致。
fn parse_friend_pack(bytes: &[u8]) -> Result<ParsedFriendPack, EngineError> {
    if let Ok(root) = serde_json::from_slice::<Value>(bytes) {
        if let Some(obj) = root.as_object() {
            // manifest 优先；无 manifest 时容忍 format 在 root 的手写包。
            let manifest = match obj.get("manifest") {
                Some(m) if m.is_object() => Some(m.clone()),
                _ if obj.get("format").and_then(|v| v.as_str()) == Some(FRIEND_PACK_FORMAT) => {
                    Some(root.clone())
                }
                _ => None,
            };
            if let Some(manifest) = manifest {
                if manifest.get("format").and_then(|v| v.as_str()) != Some(FRIEND_PACK_FORMAT) {
                    return Err(err("不是絮语单朋友数据包（format 不匹配）"));
                }
                let mut tables_rows = Vec::new();
                for (key, value) in obj {
                    if key == "manifest" {
                        continue;
                    }
                    if let Some(rows) = value.as_array() {
                        tables_rows.push((key.clone(), rows.clone()));
                    }
                }
                return Ok(ParsedFriendPack {
                    manifest,
                    tables_rows,
                    image_files: Vec::new(),
                });
            }
        }
    }
    let entries = crate::plugin::read_zip_entries_with_limits(
        bytes,
        &crate::plugin::BACKUP_ZIP_LIMITS,
    )?;
    let manifest_raw = entries
        .iter()
        .find(|(n, _)| n == "manifest.json")
        .map(|(_, d)| d.clone())
        .ok_or_else(|| err("数据包缺少 manifest.json"))?;
    let manifest: Value =
        serde_json::from_slice(&manifest_raw).map_err(|_| err("数据包 manifest.json 格式错误"))?;
    if manifest.get("format").and_then(|v| v.as_str()) != Some(FRIEND_PACK_FORMAT) {
        return Err(err("不是絮语单朋友数据包（format 不匹配）"));
    }
    let mut tables_rows = Vec::new();
    let mut image_files = Vec::new();
    for (name, data) in &entries {
        if name == "manifest.json" {
            continue;
        }
        // images/ 优先于 .json 后缀判断，避免图片被误认成表。
        if let Some(rest) = name.strip_prefix("images/") {
            image_files.push((rest.to_string(), data.clone()));
        } else if let Some(table) = name.strip_suffix(".json") {
            let rows: Vec<Value> = serde_json::from_slice(data)
                .map_err(|e| err(format!("{table}.json 解析失败，已中止导入: {e}")))?;
            tables_rows.push((table.to_string(), rows));
        }
    }
    Ok(ParsedFriendPack {
        manifest,
        tables_rows,
        image_files,
    })
}

/// 单朋友包范围校验（P0 防劫持）：只允许该朋友相关表/行。
/// providers/settings/plugins/prompt_packs/friend_groups/moment_comments/moment_likes
/// 等全局或他人数据一律整包拒绝——恶意 .xuyu 不得改服务商 base_url 套用本地 key_ref、
/// 不得改全局设置、不得写其他朋友的数据。返回包内唯一 friend_id。
fn validate_friend_pack_scope(
    manifest: &Value,
    tables_rows: &[(String, Vec<Value>)],
) -> Result<String, EngineError> {
    let allowed = friend_pack_tables(&FriendPackSections::default());
    for (table, _) in tables_rows {
        if !allowed.contains(&table.as_str()) {
            return Err(err(format!(
                "单朋友数据包不允许包含 {table} 表（仅限该朋友的人设/聊天/记忆/动态），整包已拒绝、现有数据未改动"
            )));
        }
    }
    let manifest_fid: Option<String> = match manifest.get("friendId") {
        None => None,
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        Some(_) => return Err(err("数据包 manifest.friendId 无效，整包已拒绝")),
    };
    let friend_rows: &[Value] = tables_rows
        .iter()
        .find(|(t, _)| t == "friends")
        .map(|(_, rows)| rows.as_slice())
        .unwrap_or(&[]);
    if friend_rows.len() > 1 {
        return Err(err("单朋友数据包包含多位朋友，整包已拒绝、现有数据未改动"));
    }
    let friend_id = match friend_rows.first() {
        Some(row) => {
            let id = row
                .get("id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| err("数据包 friends 行缺少 id，整包已拒绝"))?;
            if let Some(mfid) = &manifest_fid {
                if mfid != id {
                    return Err(err(
                        "数据包 manifest.friendId 与 friends 行不一致，整包已拒绝、现有数据未改动",
                    ));
                }
            }
            id.to_string()
        }
        None => manifest_fid
            .ok_or_else(|| err("数据包缺少 friendId，无法校验归属，整包已拒绝"))?,
    };
    // 评论/点赞归属：moment_id 必须属于包内动态集合，且作者/点赞者只能是我或该朋友。
    let pack_moment_ids: std::collections::HashSet<&str> = tables_rows
        .iter()
        .find(|(t, _)| t == "moments")
        .map(|(_, rows)| {
            rows.iter()
                .filter_map(|r| r.get("id").and_then(|v| v.as_str()))
                .collect()
        })
        .unwrap_or_default();
    // 逐行归属：非 friends 表每行 friend_id 必须就是该朋友（moments 的 NULL=我 亦拒绝）。
    for (table, rows) in tables_rows {
        if table == "friends" {
            continue;
        }
        for row in rows {
            let obj = row
                .as_object()
                .ok_or_else(|| err(format!("{table} 行必须是对象，整包已拒绝")))?;
            if table == "moment_comments" || table == "moment_likes" {
                let mid = obj.get("moment_id").and_then(|v| v.as_str()).unwrap_or("");
                if !pack_moment_ids.contains(mid) {
                    return Err(err(format!(
                        "单朋友数据包 {table} 含不属于包内动态的行，整包已拒绝、现有数据未改动"
                    )));
                }
                let actor = obj
                    .get("author_friend_id")
                    .or_else(|| obj.get("liker_friend_id"))
                    .and_then(|v| v.as_str());
                if let Some(a) = actor {
                    if a != friend_id {
                        return Err(err(format!(
                            "单朋友数据包 {table} 含其他朋友的行，整包已拒绝"
                        )));
                    }
                }
            } else if obj.get("friend_id").and_then(|v| v.as_str()) != Some(friend_id.as_str()) {
                return Err(err(format!(
                    "单朋友数据包 {table} 含不属于该朋友的行，整包已拒绝、现有数据未改动"
                )));
            }
            // prompt_packs 只允许专属包（全局包属全局配置，单朋友包不得夹带）。
            if table == "prompt_packs"
                && obj.get("scope").and_then(|v| v.as_str()) != Some("friend")
            {
                return Err(err("单朋友数据包只允许专属提示词包，整包已拒绝"));
            }
            // 带 id 的表要求 id 为非空字符串（防无 id 行绕过碰撞校验）。
            if table != "memory_raw" && table != "lorebook_triggers" && table != "moment_likes" {
                if obj
                    .get("id")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .is_none()
                {
                    return Err(err(format!("{table} 行缺少 id，整包已拒绝")));
                }
            }
        }
    }
    Ok(friend_id)
}

/// id 碰撞校验：包内行 id 若已存在于本地且属于其他朋友（或 moments 属于我），
/// merge 的 ON CONFLICT 覆盖会改写他人数据，必须整包拒绝。引用列同理
/// （messages/summaries 的 conversation_id、lorebook_triggers 的 entry_id）。
fn check_friend_pack_collisions(
    conn: &rusqlite::Connection,
    friend_id: &str,
    tables_rows: &[(String, Vec<Value>)],
) -> Result<(), EngineError> {
    use rusqlite::OptionalExtension;
    let owner_of = |table: &str, id: &str| -> Result<Option<Option<String>>, EngineError> {
        conn.query_row(
            &format!("SELECT friend_id FROM {table} WHERE id = ?1"),
            [id],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()
        .map_err(|e| err(e.to_string()))
    };
    let reject = |table: &str| {
        err(format!(
            "单朋友数据包 {table} 行 id 与本地其他朋友的数据冲突，整包已拒绝、现有数据未改动"
        ))
    };
    for (table, rows) in tables_rows {
        for row in rows {
            match table.as_str() {
                "friends" | "memory_raw" | "moment_likes" => {}
                "moment_comments" => {
                    // 评论无 friend_id：id 已存在且所属动态不在包内动态集合即碰撞。
                    if let Some(id) = row.get("id").and_then(|v| v.as_str()) {
                        let existing_moment: Option<String> = conn
                            .query_row(
                                "SELECT moment_id FROM moment_comments WHERE id = ?1",
                                [id],
                                |r| r.get(0),
                            )
                            .optional()
                            .map_err(|e| err(e.to_string()))?;
                        if let Some(mid) = existing_moment {
                            let in_pack = tables_rows
                                .iter()
                                .find(|(t, _)| t == "moments")
                                .map(|(_, rows)| {
                                    rows.iter().any(|r| {
                                        r.get("id").and_then(|v| v.as_str()) == Some(mid.as_str())
                                    })
                                })
                                .unwrap_or(false);
                            if !in_pack {
                                return Err(reject(table));
                            }
                        }
                    }
                }
                "lorebook_triggers" => {
                    if let Some(entry_id) = row.get("entry_id").and_then(|v| v.as_str()) {
                        if let Some(owner) = owner_of("lorebook_entries", entry_id)? {
                            if owner.as_deref() != Some(friend_id) {
                                return Err(reject(table));
                            }
                        }
                    }
                }
                _ => {
                    if let Some(id) = row.get("id").and_then(|v| v.as_str()) {
                        if let Some(owner) = owner_of(table, id)? {
                            if owner.as_deref() != Some(friend_id) {
                                return Err(reject(table));
                            }
                        }
                    }
                    if table == "messages" || table == "summaries" {
                        if let Some(conv_id) =
                            row.get("conversation_id").and_then(|v| v.as_str())
                        {
                            if let Some(owner) = owner_of("conversations", conv_id)? {
                                if owner.as_deref() != Some(friend_id) {
                                    return Err(reject(table));
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

/// 预览单朋友包（加密包需密码；失败不触碰现有数据）。
/// 构成按实际行数统计并先做范围校验，manifest 自报 counts 不可信、不采用。
pub fn preview_friend_pack(
    blob: &[u8],
    password: Option<&str>,
) -> Result<FriendPackPreview, EngineError> {
    let encrypted = is_encrypted(blob);
    let bytes = open_pack(blob, password)?;
    let pack = parse_friend_pack(&bytes)?;
    validate_friend_pack_scope(&pack.manifest, &pack.tables_rows)?;
    let mut counts = BTreeMap::new();
    for (table, rows) in &pack.tables_rows {
        if !rows.is_empty() {
            counts.insert(table.clone(), rows.len());
        }
    }
    Ok(FriendPackPreview {
        format: FRIEND_PACK_FORMAT.to_string(),
        friend_name: pack
            .manifest
            .get("friendName")
            .and_then(|v| v.as_str())
            .unwrap_or("未知")
            .to_string(),
        counts,
        image_files: pack.image_files.len(),
        created_at: pack
            .manifest
            .get("createdAt")
            .and_then(|v| v.as_i64())
            .unwrap_or(0),
        app_version: pack
            .manifest
            .get("appVersion")
            .and_then(|v| v.as_str())
            .unwrap_or("未知")
            .to_string(),
        encrypted,
    })
}

/// 导入单朋友包（.xuyu zip 或通用 JSON）。merge=同 id 覆盖/新 id 追加；
/// overwrite=先清该朋友在包内表中的旧行。范围外表/行整包拒绝（见 validate_friend_pack_scope），
/// providers/settings 永不被单朋友包触碰，本地 key_ref 不可能被包内数据劫持。
pub fn import_friend_pack(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    blob: &[u8],
    password: Option<&str>,
    mode: ImportMode,
    app_version: &str,
) -> Result<ImportReport, EngineError> {
    let bytes = open_pack(blob, password)?;
    let mut pack = parse_friend_pack(&bytes)?;
    if pack.tables_rows.iter().all(|(_, rows)| rows.is_empty()) {
        return Err(err("数据包不含任何可导入数据"));
    }
    // 先校验范围与碰撞再快照/落库：被拒的包不产生快照、不触碰现有数据。
    let friend_id = validate_friend_pack_scope(&pack.manifest, &pack.tables_rows)?;
    check_friend_pack_collisions(conn, &friend_id, &pack.tables_rows)?;
    // 按外键依赖序导入（friends→世界书→会话→消息/摘要…），与导出表序一致。
    let order = friend_pack_tables(&FriendPackSections::default());
    pack.tables_rows.sort_by_key(|(t, _)| {
        order.iter().position(|x| x == t).unwrap_or(usize::MAX)
    });

    let snapshot = take_snapshot(conn, data_dir, app_version)?;
    let mut imported = BTreeMap::new();

    conn.execute("BEGIN IMMEDIATE", []).map_err(|e| err(e.to_string()))?;
    let result = (|| -> Result<(), EngineError> {
        if matches!(mode, ImportMode::Overwrite) {
            // 只清包内出现的表（未选分项的本地数据不动，与全量备份 overwrite 同口径）；
            // 删序按外键反序：评论/点赞→消息/摘要→会话→记忆→触发→条目→动态。
            let present = |t: &str| pack.tables_rows.iter().any(|(name, _)| name == t);
            if present("moments") {
                for table in ["moment_comments", "moment_likes"] {
                    conn.execute(
                        &format!(
                            "DELETE FROM {table} WHERE moment_id IN \
                             (SELECT id FROM moments WHERE friend_id = ?1)"
                        ),
                        [&friend_id as &dyn rusqlite::ToSql],
                    )
                    .map_err(|e| err(e.to_string()))?;
                }
            }
            if present("prompt_packs") {
                conn.execute(
                    "DELETE FROM prompt_packs WHERE friend_id = ?1 AND scope = 'friend'",
                    [&friend_id as &dyn rusqlite::ToSql],
                )
                .map_err(|e| err(e.to_string()))?;
            }
            for table in [
                "messages",
                "summaries",
                "conversations",
                "memories",
                "memory_raw",
                "lorebook_triggers",
                "lorebook_entries",
                "moments",
            ] {
                if present(table) {
                    conn.execute(
                        &format!("DELETE FROM {table} WHERE friend_id = ?1"),
                        [&friend_id as &dyn rusqlite::ToSql],
                    )
                    .map_err(|e| err(e.to_string()))?;
                }
            }
        }
        for (table, rows) in &pack.tables_rows {
            let n = load_rows(conn, table, rows, mode)?;
            if n > 0 {
                imported.insert(table.clone(), n);
            }
        }
        Ok(())
    })();
    match result {
        Ok(()) => {
            conn.execute("COMMIT", []).map_err(|e| err(e.to_string()))?;
        }
        Err(e) => {
            let _ = conn.execute("ROLLBACK", []);
            return Err(err(format!("导入失败已回滚（快照可恢复）：{e}")));
        }
    }

    let mut file_errors: Vec<String> = Vec::new();
    for (name, data) in &pack.image_files {
        let lower = name.to_ascii_lowercase();
        if [".jpg", ".jpeg", ".png", ".webp", ".gif", ".img"]
            .iter()
            .any(|e| lower.ends_with(e))
        {
            write_entry_file(&data_dir.join("moments"), name, data, &mut file_errors);
        } else {
            file_errors.push(format!("{name}: 动态图片类型不允许，已跳过"));
        }
    }
    Ok(ImportReport {
        imported,
        mode: match mode {
            ImportMode::Merge => "merge".to_string(),
            ImportMode::Overwrite => "overwrite".to_string(),
        },
        snapshot_path: Some(snapshot.to_string_lossy().to_string()),
        migrated_from: None,
        file_errors,
    })
}
