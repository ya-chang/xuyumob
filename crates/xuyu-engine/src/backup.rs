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
use std::io::Write as _;
use std::path::{Path, PathBuf};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::EngineError;

/// 流式文件版预览/导入（>1GB 包不全量进内存），实现见 backup_stream.rs。
#[path = "backup_stream.rs"]
mod stream_import;
pub use stream_import::{
    import_backup_file, import_backup_file_with_progress, import_friend_pack_file,
    import_friend_pack_file_with_progress, preview_backup_file, preview_friend_pack_file,
    STREAM_MAX_ENTRIES, STREAM_MAX_SINGLE_FILE, STREAM_MAX_TOTAL_UNCOMPRESSED,
};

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

/// 流式导出进度（回调给桥接层转发前端事件；rows/files 均为累计值，
/// total 在导出开始前预数，bytes_written 为已写出包字节的近似累计）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupProgress {
    /// "table" | "file" | "manifest" | "done"
    pub phase: String,
    pub table: Option<String>,
    pub rows_done: u64,
    pub rows_total: u64,
    pub files_done: u64,
    pub files_total: u64,
    pub bytes_written: u64,
}

/// 流式导出结果统计。
#[derive(Debug, Clone, Default)]
pub struct ExportStats {
    pub counts: BTreeMap<String, u64>,
    pub image_files: u64,
    pub plugin_files: u64,
    pub bytes_written: u64,
}

fn emit_progress(
    progress: &mut Option<&mut dyn FnMut(&BackupProgress)>,
    phase: &str,
    table: Option<&str>,
    rows_done: u64,
    rows_total: u64,
    files_done: u64,
    files_total: u64,
    bytes_written: u64,
) {
    if let Some(cb) = progress.as_deref_mut() {
        cb(&BackupProgress {
            phase: phase.to_string(),
            table: table.map(|t| t.to_string()),
            rows_done,
            rows_total,
            files_done,
            files_total,
            bytes_written,
        });
    }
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
        out.extend([
            "conversations",
            "messages",
            "memories",
            "summaries",
            "memory_raw",
        ]);
    }
    if sections.plugins {
        out.push("plugins");
    }
    out
}

/// 表是否有 deleted_at 列（软删行不进备份的判定）。
fn has_deleted_at(conn: &rusqlite::Connection, table: &str) -> Result<bool, EngineError> {
    let mut info = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|e| err(e.to_string()))?;
    let names: Vec<String> = info
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(|e| err(e.to_string()))?
        .filter_map(|x| x.ok())
        .collect();
    Ok(names.iter().any(|n| n == "deleted_at"))
}

/// 全表导出 SQL（软删行排除，M5 修复轮 P1-30：已删数据不得随备份回流）。
fn table_export_sql(conn: &rusqlite::Connection, table: &str) -> Result<String, EngineError> {
    if !TABLES.contains(&table) {
        return Err(err(format!("不允许导出的表：{table}")));
    }
    Ok(if has_deleted_at(conn, table)? {
        format!("SELECT * FROM {table} WHERE deleted_at IS NULL")
    } else {
        format!("SELECT * FROM {table}")
    })
}

/// 预数导出行数（进度 total；与导出 SQL 同口径）。
fn count_table_rows(conn: &rusqlite::Connection, table: &str) -> Result<u64, EngineError> {
    let sql = table_export_sql(conn, table)?;
    let count_sql = sql.replacen("SELECT *", "SELECT count(*)", 1);
    conn.query_row(&count_sql, [], |r| r.get::<_, i64>(0))
        .map(|n| n.max(0) as u64)
        .map_err(|e| err(format!("导出计数失败 {table}: {e}")))
}

/// 单行 → JSON 对象（列名即字段；BLOB 走 base64: 前缀，与导入 sql_value 对称）。
fn row_to_value(cols: &[String], row: &rusqlite::Row<'_>) -> Result<Value, EngineError> {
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
    Ok(Value::Object(obj))
}

/// 导出前逐行脱敏（O4B）：providers.key_ref 置空、meta/persona 等 JSON 文本
/// 剔除密钥键。流式导出逐行调用，与旧全量实现同口径。
fn scrub_backup_row(table: &str, row: &mut Value) {
    let Some(obj) = row.as_object_mut() else {
        return;
    };
    match table {
        "providers" => {
            if let Some(v) = obj.get_mut("key_ref") {
                *v = Value::Null;
            }
            if let Some(Value::String(meta)) = obj.get_mut("meta") {
                *meta = scrub_secret_keys_json(meta);
            }
        }
        "friends" => {
            for col in ["persona", "model_binding", "schedule"] {
                if let Some(Value::String(text)) = obj.get_mut(col) {
                    *text = scrub_secret_keys_json(text);
                }
            }
        }
        _ => {}
    }
}

/// 通用表导出（全量 Vec 版，保留给小表/测试调用方）：列名即 JSON 字段。
/// 大表生产路径走 stream_query_json 逐行写流，不在此拼全量。
pub fn dump_table(conn: &rusqlite::Connection, table: &str) -> Result<Vec<Value>, EngineError> {
    let sql = table_export_sql(conn, table)?;
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| err(format!("导出查询失败 {table}: {e}")))?;
    let cols: Vec<String> = stmt.column_names().iter().map(|s| s.to_string()).collect();
    let mut rows = stmt
        .query([])
        .map_err(|e| err(format!("导出查询失败 {table}: {e}")))?;
    let mut out = Vec::new();
    while let Some(row) = rows
        .next()
        .map_err(|e| err(format!("导出行读取失败 {table}: {e}")))?
    {
        out.push(row_to_value(&cols, row)?);
    }
    Ok(out)
}

/// 逐行流式写 JSON 数组：`[{row},{row}…]`，内存只驻留一行。
/// scrub_table 非空时逐行脱敏；skip_deleted 时跳过 deleted_at 非空行
/// （单朋友包查询未在 SQL 层过滤的表）；on_row 每行回调（收集图片名等，
/// 只许收集轻量元数据）；progress_rows 每 1000 行及结束时回调本表累计行数。
fn stream_query_json(
    conn: &rusqlite::Connection,
    table: &str,
    sql: &str,
    params: &[&dyn rusqlite::ToSql],
    scrub: bool,
    skip_deleted: bool,
    sink: &mut dyn std::io::Write,
    on_row: &mut dyn FnMut(&Value) -> Result<(), EngineError>,
    progress_rows: &mut dyn FnMut(u64),
) -> Result<u64, EngineError> {
    let mut stmt = conn
        .prepare(sql)
        .map_err(|e| err(format!("导出查询失败 {table}: {e}")))?;
    let cols: Vec<String> = stmt.column_names().iter().map(|s| s.to_string()).collect();
    let mut rows = stmt
        .query(params)
        .map_err(|e| err(format!("导出查询失败 {table}: {e}")))?;
    let write = |sink: &mut dyn std::io::Write, bytes: &[u8]| {
        sink.write_all(bytes)
            .map_err(|e| err(format!("备份写入失败: {e}")))
    };
    write(sink, b"[")?;
    let mut n: u64 = 0;
    while let Some(row) = rows
        .next()
        .map_err(|e| err(format!("导出行读取失败 {table}: {e}")))?
    {
        let mut value = row_to_value(&cols, row)?;
        if skip_deleted {
            if let Some(v) = value.get("deleted_at") {
                if !matches!(v, Value::Null) {
                    continue;
                }
            }
        }
        if scrub {
            scrub_backup_row(table, &mut value);
        }
        on_row(&value)?;
        if n > 0 {
            write(sink, b",")?;
        }
        serde_json::to_writer(&mut *sink, &value).map_err(|e| err(e.to_string()))?;
        n += 1;
        if n % 1000 == 0 {
            progress_rows(n);
        }
    }
    write(sink, b"]")?;
    progress_rows(n);
    Ok(n)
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
    validate_zip_write_inner(entries, true)
}

fn validate_zip_write_inner(
    entries: &[(String, Vec<u8>)],
    strict: bool,
) -> Result<(), EngineError> {
    if entries.len() > u16::MAX as usize {
        return Err(err(
            "文件条目数超过 zip 格式上限（65535），请减少动态图片后重试",
        ));
    }
    let mut total: u64 = 0;
    let mut seen = std::collections::HashSet::new();
    for (name, data) in entries {
        // 重名条目自家导入器会整包拒绝：导出时就报错，绝不产出假成功包。
        if strict && !seen.insert(name.as_str()) {
            return Err(err(format!("导出含重名条目：{name}")));
        }
        if strict
            && (name.is_empty()
                || name.starts_with('/')
                || name.contains('\\')
                || name.chars().any(|c| c.is_control())
                || name
                    .split('/')
                    .any(|seg| seg.is_empty() || seg == "." || seg == ".."))
        {
            return Err(err(format!("导出条目路径非法：{name}")));
        }
        if name.len() > u16::MAX as usize || data.len() as u64 > u32::MAX as u64 {
            return Err(err(format!("条目超出 zip 格式上限：{name}")));
        }
        total += data.len() as u64 + name.len() as u64 + 128;
        if total > u32::MAX as u64 {
            return Err(err(
                "数据总量超过 4GB，超出 zip 格式上限，无法导出为单个备份包",
            ));
        }
    }
    Ok(())
}

pub fn write_zip_stored(entries: &[(String, Vec<u8>)]) -> Vec<u8> {
    validate_zip_write_inner(entries, false).expect("zip 条目超出格式上限");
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

// ---------------------------------------------------------------------------
// 流式 zip 写入（data descriptor）：逐条目写出，内存只驻留压缩缓冲。
// 本地头 crc/大小先写 0 + flags bit3，数据后跟 descriptor，中央目录写真实值。
// 旧导入器（plugin::read_zip_entries）对 bit3 跳过本地头一致性校验、按中央目录
// csize 切数据，故新包旧版可读；标准 zip 工具同样支持 descriptor。
// ---------------------------------------------------------------------------

struct CountingWriter<W: std::io::Write> {
    inner: W,
    written: u64,
}

impl<W: std::io::Write> std::io::Write for CountingWriter<W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.written += n as u64;
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

/// 流式条目写完后的元数据（manifest 哈希/计数用）。
struct ZipEntryMeta {
    name: String,
    sha256: String,
}

struct CentralEntry {
    name: String,
    offset: u64,
    crc: u32,
    csize: u64,
    usize_: u64,
    method: u16,
}

/// 流式 zip 写器（压测 B8 zip64）：小包保持 zip32 旧格式（旧版应用可读）；
/// 单条目/偏移/条目数任一超 zip32 上限时，该条目中央目录改 zip64 extra
/// （0x0001，字段饱和 0xFFFFFFFF、version needed 45）、data descriptor
/// 改 8 字节尺寸，包尾补 ZIP64 EOCD + locator。本地头始终 data-descriptor
/// 形态（尺寸 0），中央目录为权威——标准工具与新版导入器均按中央目录读。
/// zip64_threshold 仅测试可调小以便不写 4GB 也能覆盖 zip64 路径。
struct ZipStreamWriter<W: std::io::Write> {
    w: CountingWriter<W>,
    central: Vec<CentralEntry>,
    seen: std::collections::HashSet<String>,
    zip64_threshold: u64,
}

/// 条目数据汇：明文字节先过 sha256/crc/计数，再进 deflate 或直写。
enum EntryTarget<'a, W: std::io::Write> {
    Deflate(flate2::write::DeflateEncoder<&'a mut CountingWriter<W>>),
    Stored(&'a mut CountingWriter<W>),
}

struct EntrySink<'a, W: std::io::Write> {
    target: EntryTarget<'a, W>,
    crc: flate2::Crc,
    sha: sha2::Sha256,
    usize_: u64,
}

impl<W: std::io::Write> std::io::Write for EntrySink<'_, W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        use sha2::Digest as _;
        self.crc.update(buf);
        self.sha.update(buf);
        self.usize_ += buf.len() as u64;
        match &mut self.target {
            EntryTarget::Deflate(enc) => enc.write_all(buf)?,
            EntryTarget::Stored(w) => w.write_all(buf)?,
        }
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        match &mut self.target {
            EntryTarget::Deflate(enc) => enc.flush(),
            EntryTarget::Stored(w) => w.flush(),
        }
    }
}

/// 条目名校验（与 validate_zip_write strict 同口径：重名/非法路径导出时即报错）。
fn validate_entry_name(name: &str) -> Result<(), EngineError> {
    if name.is_empty()
        || name.len() > u16::MAX as usize
        || name.starts_with('/')
        || name.contains('\\')
        || name.chars().any(|c| c.is_control())
        || name
            .split('/')
            .any(|seg| seg.is_empty() || seg == "." || seg == "..")
    {
        return Err(err(format!("导出条目路径非法：{name}")));
    }
    Ok(())
}

/// 已压缩格式（图片/音视频/压缩包）stored 直写省 CPU 与膨胀，其余 deflate。
fn entry_method(name: &str) -> u16 {
    let lower = name.to_ascii_lowercase();
    if [
        ".jpg", ".jpeg", ".png", ".webp", ".gif", ".img", ".mp3", ".mp4", ".zip", ".gz",
    ]
    .iter()
    .any(|e| lower.ends_with(e))
    {
        0
    } else {
        8
    }
}

impl<W: std::io::Write> ZipStreamWriter<W> {
    fn new(inner: W) -> Self {
        Self {
            w: CountingWriter { inner, written: 0 },
            central: Vec::new(),
            seen: std::collections::HashSet::new(),
            zip64_threshold: u32::MAX as u64,
        }
    }

    fn bytes_written(&self) -> u64 {
        self.w.written
    }

    /// 写一个条目：fill 往汇里逐块/逐行写明文，写完自动补 descriptor 并登记中央目录。
    fn write_entry(
        &mut self,
        name: &str,
        method: u16,
        fill: &mut dyn FnMut(&mut dyn std::io::Write) -> Result<(), EngineError>,
    ) -> Result<ZipEntryMeta, EngineError> {
        use sha2::Digest as _;
        validate_entry_name(name)?;
        if !self.seen.insert(name.to_string()) {
            return Err(err(format!("导出含重名条目：{name}")));
        }
        let offset = self.w.written;
        let name_bytes = name.as_bytes();
        let mut head = Vec::with_capacity(30 + name_bytes.len());
        head.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
        head.extend_from_slice(&20u16.to_le_bytes()); // version needed
        head.extend_from_slice(&0x0008u16.to_le_bytes()); // flags: data descriptor
        head.extend_from_slice(&method.to_le_bytes());
        head.extend_from_slice(&0u16.to_le_bytes()); // time
        head.extend_from_slice(&0u16.to_le_bytes()); // date
        head.extend_from_slice(&0u32.to_le_bytes()); // crc（descriptor/中央目录为准）
        head.extend_from_slice(&0u32.to_le_bytes()); // csize
        head.extend_from_slice(&0u32.to_le_bytes()); // usize
        head.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        head.extend_from_slice(&0u16.to_le_bytes()); // extra len
        head.extend_from_slice(name_bytes);
        self.w
            .write_all(&head)
            .map_err(|e| err(format!("备份写入失败: {e}")))?;
        let data_start = self.w.written;
        let (crc, sha256, usize_) = {
            let mut sink = EntrySink {
                target: if method == 8 {
                    EntryTarget::Deflate(flate2::write::DeflateEncoder::new(
                        &mut self.w,
                        flate2::Compression::default(),
                    ))
                } else {
                    EntryTarget::Stored(&mut self.w)
                },
                crc: flate2::Crc::new(),
                sha: sha2::Sha256::new(),
                usize_: 0,
            };
            fill(&mut sink)?;
            let crc = sink.crc.sum();
            let sha256 = sink
                .sha
                .finalize()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>();
            let usize_ = sink.usize_;
            if let EntryTarget::Deflate(enc) = sink.target {
                enc.finish()
                    .map_err(|e| err(format!("备份压缩失败: {e}")))?;
            }
            (crc, sha256, usize_)
        };
        let csize = self.w.written - data_start;
        // data descriptor（带签名）：zip64 条目尺寸 8 字节，否则 4 字节。
        let zip64 = usize_ > self.zip64_threshold
            || csize > self.zip64_threshold
            || offset > self.zip64_threshold;
        let mut desc = Vec::with_capacity(24);
        desc.extend_from_slice(&[0x50, 0x4b, 0x07, 0x08]);
        desc.extend_from_slice(&crc.to_le_bytes());
        if zip64 {
            desc.extend_from_slice(&csize.to_le_bytes());
            desc.extend_from_slice(&usize_.to_le_bytes());
        } else {
            desc.extend_from_slice(&(csize as u32).to_le_bytes());
            desc.extend_from_slice(&(usize_ as u32).to_le_bytes());
        }
        self.w
            .write_all(&desc)
            .map_err(|e| err(format!("备份写入失败: {e}")))?;
        self.central.push(CentralEntry {
            name: name.to_string(),
            offset,
            crc,
            csize,
            usize_,
            method,
        });
        Ok(ZipEntryMeta {
            name: name.to_string(),
            sha256,
        })
    }

    /// 写中央目录 + （必要时 ZIP64 EOCD/locator）+ EOCD 并 flush，
    /// 返回底层 writer 与总字节数。
    fn finish(mut self) -> Result<(W, u64), EngineError> {
        let thr = self.zip64_threshold;
        let cd_start = self.w.written;
        for e in &self.central {
            let name_bytes = e.name.as_bytes();
            let zip64 = e.usize_ > thr || e.csize > thr || e.offset > thr;
            // zip64 extra：仅饱和字段按 usize/csize/offset 顺序出现。
            let mut extra: Vec<u8> = Vec::new();
            if zip64 {
                let mut body: Vec<u8> = Vec::new();
                if e.usize_ > thr {
                    body.extend_from_slice(&e.usize_.to_le_bytes());
                }
                if e.csize > thr {
                    body.extend_from_slice(&e.csize.to_le_bytes());
                }
                if e.offset > thr {
                    body.extend_from_slice(&e.offset.to_le_bytes());
                }
                extra.extend_from_slice(&0x0001u16.to_le_bytes());
                extra.extend_from_slice(&(body.len() as u16).to_le_bytes());
                extra.extend_from_slice(&body);
            }
            let sat32 = |v: u64| -> u32 {
                if v > thr {
                    u32::MAX
                } else {
                    v as u32
                }
            };
            let version: u16 = if zip64 { 45 } else { 20 };
            let mut rec = Vec::with_capacity(46 + name_bytes.len() + extra.len());
            rec.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
            rec.extend_from_slice(&version.to_le_bytes()); // version made by
            rec.extend_from_slice(&version.to_le_bytes()); // version needed
            rec.extend_from_slice(&0x0008u16.to_le_bytes()); // flags 与本地头一致
            rec.extend_from_slice(&e.method.to_le_bytes());
            rec.extend_from_slice(&0u16.to_le_bytes());
            rec.extend_from_slice(&0u16.to_le_bytes());
            rec.extend_from_slice(&e.crc.to_le_bytes());
            rec.extend_from_slice(&sat32(e.csize).to_le_bytes());
            rec.extend_from_slice(&sat32(e.usize_).to_le_bytes());
            rec.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            rec.extend_from_slice(&(extra.len() as u16).to_le_bytes());
            rec.extend_from_slice(&0u16.to_le_bytes()); // comment
            rec.extend_from_slice(&0u16.to_le_bytes()); // disk
            rec.extend_from_slice(&0u16.to_le_bytes()); // internal attrs
            rec.extend_from_slice(&0u32.to_le_bytes()); // external attrs
            rec.extend_from_slice(&sat32(e.offset).to_le_bytes());
            rec.extend_from_slice(name_bytes);
            rec.extend_from_slice(&extra);
            self.w
                .write_all(&rec)
                .map_err(|e| err(format!("备份写入失败: {e}")))?;
        }
        let cd_size = self.w.written - cd_start;
        let count = self.central.len() as u64;
        let need_zip64_eocd = count > u16::MAX as u64
            || cd_size > thr
            || cd_start > thr
            || self
                .central
                .iter()
                .any(|e| e.usize_ > thr || e.csize > thr || e.offset > thr);
        if need_zip64_eocd {
            let eocd64_offset = self.w.written;
            let mut rec = Vec::with_capacity(56);
            rec.extend_from_slice(&[0x50, 0x4b, 0x06, 0x06]); // ZIP64 EOCD
            rec.extend_from_slice(&44u64.to_le_bytes()); // record size - 12
            rec.extend_from_slice(&45u16.to_le_bytes()); // version made by
            rec.extend_from_slice(&45u16.to_le_bytes()); // version needed
            rec.extend_from_slice(&0u32.to_le_bytes()); // disk
            rec.extend_from_slice(&0u32.to_le_bytes()); // cd disk
            rec.extend_from_slice(&count.to_le_bytes());
            rec.extend_from_slice(&count.to_le_bytes());
            rec.extend_from_slice(&cd_size.to_le_bytes());
            rec.extend_from_slice(&cd_start.to_le_bytes());
            self.w
                .write_all(&rec)
                .map_err(|e| err(format!("备份写入失败: {e}")))?;
            let mut loc = Vec::with_capacity(20);
            loc.extend_from_slice(&[0x50, 0x4b, 0x06, 0x07]); // ZIP64 locator
            loc.extend_from_slice(&0u32.to_le_bytes()); // eocd64 disk
            loc.extend_from_slice(&eocd64_offset.to_le_bytes());
            loc.extend_from_slice(&1u32.to_le_bytes()); // total disks
            self.w
                .write_all(&loc)
                .map_err(|e| err(format!("备份写入失败: {e}")))?;
        }
        let sat16 = |v: u64| -> u16 {
            if v > u16::MAX as u64 {
                u16::MAX
            } else {
                v as u16
            }
        };
        let sat32 = |v: u64| -> u32 {
            if v > thr {
                u32::MAX
            } else {
                v as u32
            }
        };
        let mut eocd = Vec::with_capacity(22);
        eocd.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
        eocd.extend_from_slice(&0u16.to_le_bytes());
        eocd.extend_from_slice(&0u16.to_le_bytes());
        eocd.extend_from_slice(&sat16(count).to_le_bytes());
        eocd.extend_from_slice(&sat16(count).to_le_bytes());
        eocd.extend_from_slice(&sat32(cd_size).to_le_bytes());
        eocd.extend_from_slice(&sat32(cd_start).to_le_bytes());
        eocd.extend_from_slice(&0u16.to_le_bytes());
        self.w
            .write_all(&eocd)
            .map_err(|e| err(format!("备份写入失败: {e}")))?;
        self.w
            .flush()
            .map_err(|e| err(format!("备份写入失败: {e}")))?;
        let total = self.w.written;
        Ok((self.w.inner, total))
    }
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

/// 待流式写入的文件条目（只登记路径与大小，不读内容进内存）。
struct FileEntry {
    zip_name: String,
    path: PathBuf,
}

fn list_dir_files(dir: &Path, prefix: &str, out: &mut Vec<FileEntry>) -> Result<(), EngineError> {
    list_dir_rec(dir, Path::new(""), prefix, out, 0)
}

/// 递归登记目录下全部文件（M5-0.5）：嵌套子目录保留相对路径，zip 内统一 '/' 分隔。
/// 读失败/符号链接/超限一律报错：旧实现静默跳过，备份缺文件却报导出成功，
/// manifest 哈希还与缺失后的文件集自洽，用户无从发现。登记阶段不读文件内容，
/// 内容在写入阶段逐文件分块拷贝（流式导出内存与文件总量无关）。
fn list_dir_rec(
    dir: &Path,
    rel: &Path,
    prefix: &str,
    out: &mut Vec<FileEntry>,
    depth: usize,
) -> Result<(), EngineError> {
    if depth > 8 {
        return Err(err(format!("目录层级过深，无法备份：{}", dir.display())));
    }
    match std::fs::symlink_metadata(dir) {
        Ok(m) if m.file_type().is_symlink() => {
            return Err(err(format!(
                "数据目录是符号链接，拒绝备份以防把外部文件打进包：{}",
                dir.display()
            )));
        }
        Ok(m) if !m.is_dir() => return Ok(()),
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(err(format!("读取目录失败 {}: {e}", dir.display()))),
    }
    let rd =
        std::fs::read_dir(dir).map_err(|e| err(format!("读取目录失败 {}: {e}", dir.display())))?;
    let mut paths: Vec<PathBuf> = Vec::new();
    for entry in rd {
        let entry = entry.map_err(|e| err(format!("读取目录失败 {}: {e}", dir.display())))?;
        let ft = entry
            .file_type()
            .map_err(|e| err(format!("读取文件类型失败：{e}")))?;
        if ft.is_symlink() {
            return Err(err(format!(
                "数据目录含符号链接，拒绝备份以防把外部文件打进包：{}",
                entry.path().display()
            )));
        }
        paths.push(entry.path());
    }
    paths.sort();
    for path in paths {
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .ok_or_else(|| err(format!("文件名非法：{}", path.display())))?;
        if name.chars().any(|c| c.is_control()) {
            return Err(err(format!("文件名含控制字符，无法备份：{name}")));
        }
        let child_rel = rel.join(&name);
        let meta = std::fs::symlink_metadata(&path)
            .map_err(|e| err(format!("读取文件失败 {}: {e}", path.display())))?;
        if meta.is_dir() {
            list_dir_rec(&path, &child_rel, prefix, out, depth + 1)?;
        } else if meta.is_file() {
            if meta.len() > 512 * 1024 * 1024 {
                return Err(err(format!(
                    "单个文件超过 512MB，无法备份：{}",
                    path.display()
                )));
            }
            if out.len() >= 100_000 {
                return Err(err("文件数超过备份上限（100000）"));
            }
            let rel_str = child_rel.to_string_lossy().replace('\\', "/");
            out.push(FileEntry {
                zip_name: format!("{prefix}{rel_str}"),
                path: path.clone(),
            });
        }
    }
    Ok(())
}

/// 分块拷贝单个文件进条目汇（64KB 缓冲）；写入期间文件被改大超 512MB 同样拒绝，
/// manifest 哈希以实际写入字节为准，包内自洽。
fn stream_file_into(entry: &FileEntry, sink: &mut dyn std::io::Write) -> Result<(), EngineError> {
    use std::io::Read as _;
    // 打开前再验 symlink：登记与写入之间被换成链接不得跟随读出数据目录外文件。
    let meta = std::fs::symlink_metadata(&entry.path)
        .map_err(|e| err(format!("读取文件失败 {}: {e}", entry.path.display())))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(err(format!(
            "文件已变为符号链接或非常规文件，拒绝备份：{}",
            entry.path.display()
        )));
    }
    let mut f = std::fs::File::open(&entry.path)
        .map_err(|e| err(format!("读取文件失败 {}: {e}", entry.path.display())))?;
    let mut buf = [0u8; 64 * 1024];
    let mut total: u64 = 0;
    loop {
        let n = f
            .read(&mut buf)
            .map_err(|e| err(format!("读取文件失败 {}: {e}", entry.path.display())))?;
        if n == 0 {
            break;
        }
        total += n as u64;
        if total > 512 * 1024 * 1024 {
            return Err(err(format!(
                "单个文件超过 512MB，无法备份：{}",
                entry.path.display()
            )));
        }
        sink.write_all(&buf[..n])
            .map_err(|e| err(format!("备份写入失败: {e}")))?;
    }
    Ok(())
}

/// 递归剔除 JSON 文本中的敏感键（api_key/access_token/secret/password 等）：
/// persona/meta 若被桌面导入或手写污染带进密钥，导出备份时不得随包外泄。
pub(crate) fn scrub_secret_keys_json(text: &str) -> String {
    fn scrub(v: &mut Value) -> bool {
        let mut changed = false;
        match v {
            Value::Object(map) => {
                let keys: Vec<String> = map.keys().cloned().collect();
                for k in keys {
                    let norm: String = k
                        .chars()
                        .filter(|c| c.is_ascii_alphanumeric())
                        .collect::<String>()
                        .to_ascii_lowercase();
                    if matches!(
                        norm.as_str(),
                        "apikey"
                            | "accesstoken"
                            | "authtoken"
                            | "secret"
                            | "password"
                            | "passwd"
                            | "keyref"
                    ) {
                        map.remove(&k);
                        changed = true;
                    } else if let Some(child) = map.get_mut(&k) {
                        changed |= scrub(child);
                    }
                }
            }
            Value::Array(arr) => {
                for child in arr {
                    changed |= scrub(child);
                }
            }
            _ => {}
        }
        changed
    }
    match serde_json::from_str::<Value>(text) {
        Ok(mut v) => {
            if scrub(&mut v) {
                serde_json::to_string(&v).unwrap_or_else(|_| text.to_string())
            } else {
                text.to_string()
            }
        }
        _ => text.to_string(),
    }
}

/// 导出备份包字节（兼容入口）：内部走流式核心写进 Vec，内存随包大小增长，
/// 大数据量生产路径应改用 export_backup_to_writer 直写文件。API Key 永不进包（O4B）。
pub fn export_backup(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    sections: &BackupSections,
    app_version: &str,
) -> Result<Vec<u8>, EngineError> {
    let mut buf: Vec<u8> = Vec::new();
    export_backup_to_writer(conn, data_dir, sections, app_version, &mut buf, None)?;
    Ok(buf)
}

/// 流式导出备份包：逐表逐行写 deflate 流、逐文件分块拷贝、manifest 最后一条。
/// 内存与数据总量无关（只驻留一行 JSON + 64KB 缓冲 + 条目清单）。
/// 先登记文件清单并预数行数：校验错误尽量在写出任何字节前暴露，进度 total 准确。
/// 中途失败时 writer 里是半截包，调用方须丢弃（桥接层写 tmp 后 rename）。
pub fn export_backup_to_writer<W: std::io::Write>(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    sections: &BackupSections,
    app_version: &str,
    writer: W,
    mut progress: Option<&mut dyn FnMut(&BackupProgress)>,
) -> Result<ExportStats, EngineError> {
    // ---- 登记文件清单（不读内容） ----
    let mut files: Vec<FileEntry> = Vec::new();
    let mut image_files = 0u64;
    let mut plugin_files = 0u64;
    if sections.moments_images {
        let before = files.len();
        list_dir_files(&data_dir.join("moments"), "images/", &mut files)?;
        image_files = (files.len() - before) as u64;
    }
    if sections.messages {
        // M5 修复轮 P1-33：聊天背景文件随「聊天记忆」备份往返。
        list_dir_files(&data_dir.join("chat-bg"), "chat-bg/", &mut files)?;
    }
    if sections.friends {
        // 情绪状态文件（emotions/<id>.json）随朋友备份。
        let before = files.len();
        list_dir_files(&data_dir.join("emotions"), "emotions/", &mut files)?;
        let mut i = before;
        while i < files.len() {
            if files[i].zip_name.ends_with(".json") {
                i += 1;
            } else {
                files.remove(i);
            }
        }
    }
    if sections.plugins {
        let plugins_root = data_dir.join("plugins");
        if std::fs::symlink_metadata(&plugins_root)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false)
        {
            return Err(err("插件目录是符号链接，拒绝备份"));
        }
        if let Ok(rd) = std::fs::read_dir(&plugins_root) {
            let mut dirs: Vec<PathBuf> = Vec::new();
            for entry in rd {
                let entry = entry.map_err(|e| err(format!("读取插件目录失败：{e}")))?;
                let ft = entry.file_type().map_err(|e| err(e.to_string()))?;
                if ft.is_symlink() {
                    return Err(err(format!(
                        "插件目录含符号链接，拒绝备份：{}",
                        entry.path().display()
                    )));
                }
                if ft.is_dir() {
                    dirs.push(entry.path());
                }
            }
            dirs.sort();
            // 只备份已登记插件的文件：无登记的残留目录进包会在导入时被整包拒绝，
            // 导出端先过滤（已卸载插件的残留文件本就不该随备份复活）。
            let registered: std::collections::HashSet<String> = {
                let mut stmt = conn
                    .prepare("SELECT id FROM plugins WHERE deleted_at IS NULL")
                    .map_err(|e| err(e.to_string()))?;
                let ids = stmt
                    .query_map([], |r| r.get::<_, String>(0))
                    .map_err(|e| err(e.to_string()))?
                    .filter_map(|x| x.ok())
                    .collect();
                ids
            };
            for dir in dirs {
                let id = dir
                    .file_name()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_default();
                if id.starts_with('.') || !registered.contains(&id) {
                    continue;
                }
                if crate::plugin::check_plugin_id(&id).is_err() {
                    return Err(err(format!("插件目录名非法，无法备份：{id}")));
                }
                let before = files.len();
                list_dir_files(&dir, &format!("plugin-files/{id}/"), &mut files)?;
                plugin_files += (files.len() - before) as u64;
            }
        }
    }

    // ---- 预数行数（进度 total） ----
    let tables = tables_for(sections);
    let mut rows_total: u64 = 0;
    for table in &tables {
        rows_total += count_table_rows(conn, table)?;
    }
    let files_total = files.len() as u64;

    // ---- 逐表逐行写 ----
    let mut zip = ZipStreamWriter::new(std::io::BufWriter::with_capacity(64 * 1024, writer));
    let mut metas: Vec<ZipEntryMeta> = Vec::new();
    let mut counts: BTreeMap<String, u64> = BTreeMap::new();
    let mut rows_done: u64 = 0;
    for table in &tables {
        let sql = table_export_sql(conn, table)?;
        let base_rows = rows_done;
        let base_bytes = zip.bytes_written();
        let mut n: u64 = 0;
        let meta = zip.write_entry(&format!("{table}.json"), 8, &mut |sink| {
            n = stream_query_json(
                conn,
                table,
                &sql,
                &[],
                true,
                false,
                sink,
                &mut |_| Ok(()),
                &mut |done_in_table| {
                    emit_progress(
                        &mut progress,
                        "table",
                        Some(table),
                        base_rows + done_in_table,
                        rows_total,
                        0,
                        files_total,
                        base_bytes,
                    );
                },
            )?;
            Ok(())
        })?;
        rows_done += n;
        counts.insert(table.to_string(), n);
        metas.push(meta);
    }

    // ---- 逐文件分块写 ----
    let mut files_done: u64 = 0;
    for entry in &files {
        let method = entry_method(&entry.zip_name);
        let meta = zip.write_entry(&entry.zip_name, method, &mut |sink| {
            stream_file_into(entry, sink)
        })?;
        metas.push(meta);
        files_done += 1;
        emit_progress(
            &mut progress,
            "file",
            None,
            rows_done,
            rows_total,
            files_done,
            files_total,
            zip.bytes_written(),
        );
    }

    // ---- manifest 最后一条（哈希此时齐全） ----
    let mut file_hashes = serde_json::Map::new();
    for meta in &metas {
        file_hashes.insert(meta.name.clone(), Value::String(meta.sha256.clone()));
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
    manifest.insert(
        "schemaVersion".into(),
        json!(crate::db::migrate::current_version(conn).map_err(|e| err(e.to_string()))?),
    );
    manifest.insert("createdAt".into(), json!(crate::time::now_ms()));
    manifest.insert("sections".into(), json!(section_names));
    manifest.insert("imageFiles".into(), json!(image_files));
    manifest.insert("pluginFiles".into(), json!(plugin_files));
    manifest.insert("files".into(), Value::Object(file_hashes));
    manifest.insert(
        "note".into(),
        json!("API Key 不在备份中（O4B）：恢复后请在模型服务页重填 Key"),
    );
    let manifest_bytes =
        serde_json::to_vec(&Value::Object(manifest)).map_err(|e| err(e.to_string()))?;
    emit_progress(
        &mut progress,
        "manifest",
        None,
        rows_done,
        rows_total,
        files_done,
        files_total,
        zip.bytes_written(),
    );
    zip.write_entry("manifest.json", 8, &mut |sink| {
        sink.write_all(&manifest_bytes)
            .map_err(|e| err(format!("备份写入失败: {e}")))
    })?;
    let (mut buf_writer, bytes_written) = zip.finish()?;
    buf_writer
        .flush()
        .map_err(|e| err(format!("备份写入失败: {e}")))?;
    emit_progress(
        &mut progress,
        "done",
        None,
        rows_done,
        rows_total,
        files_done,
        files_total,
        bytes_written,
    );
    Ok(ExportStats {
        counts,
        image_files,
        plugin_files,
        bytes_written,
    })
}

/// 流式加密导出：zip 流直接喂 XUYUENC3 分块 AEAD 写器，包字节不进内存。
/// 进度 bytes_written 为明文 zip 字节近似（密文字节略多：每 64KB 块 +20 字节帧头/标签）。
pub fn export_backup_encrypted_to_writer<W: std::io::Write>(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    sections: &BackupSections,
    app_version: &str,
    password: &str,
    writer: W,
    progress: Option<&mut dyn FnMut(&BackupProgress)>,
) -> Result<ExportStats, EngineError> {
    let mut enc = EncryptWriter::new(writer, password)?;
    let stats = export_backup_to_writer(conn, data_dir, sections, app_version, &mut enc, progress)?;
    let (_inner, cipher_bytes) = enc.finish()?;
    Ok(ExportStats {
        bytes_written: cipher_bytes,
        ..stats
    })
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
    if format_version < 0 || format_version > BACKUP_FORMAT_VERSION {
        return Err(err(format!(
            "备份包版本过新（v{format_version}），请升级应用后再导入"
        )));
    }
    // schemaVersion 必须存在且合法（旧实现缺失时放行，来源不明包也能导入）。
    match manifest.get("schemaVersion").and_then(|v| v.as_i64()) {
        Some(sv) if (0..=crate::db::migrate::SCHEMA_VERSION).contains(&sv) => {}
        Some(_) => return Err(err("备份包 schemaVersion 非法，整包已拒绝")),
        None => return Err(err("备份包缺少 schemaVersion，整包已拒绝")),
    }
    if let Some(sections) = manifest.get("sections") {
        // 当前格式为字符串数组；早期包为 {friends:true,...} 对象，两种都认。
        let names: Vec<&str> = match sections {
            Value::Array(arr) => arr.iter().filter_map(|x| x.as_str()).collect(),
            Value::Object(map) => map
                .iter()
                .filter(|(_, v)| v.as_bool().unwrap_or(false))
                .map(|(k, _)| k.as_str())
                .collect(),
            _ => return Err(err("备份包 sections 格式错误")),
        };
        if matches!(sections, Value::Array(arr) if arr.len() != names.len()) {
            return Err(err("备份包 sections 格式错误"));
        }
        for s in names {
            match s {
                "friends" | "messages" | "moments_images" | "plugins" => {}
                _ => return Err(err("备份包 sections 含未知分项，整包已拒绝")),
            }
        }
    }
    // 未知条目整包拒绝：清单里塞 evil.exe 之类额外文件不得静默忽略。
    for (name, _) in &entries {
        let known = name == "manifest.json"
            || TABLES.iter().any(|t| name == &format!("{t}.json"))
            || name.starts_with("images/")
            || name.starts_with("plugin-files/")
            || name.starts_with("chat-bg/")
            || name.starts_with("emotions/");
        if !known {
            return Err(err(format!("备份包含未知文件：{name}，整包已拒绝")));
        }
    }
    for (key, prefix) in [("imageFiles", "images/"), ("pluginFiles", "plugin-files/")] {
        if let Some(declared) = manifest.get(key).and_then(|v| v.as_u64()) {
            let actual = entries
                .iter()
                .filter(|(n, _)| n.starts_with(prefix))
                .count() as u64;
            if declared != actual {
                return Err(err(format!(
                    "备份包 {key} 声明数与实际文件数不符，整包已拒绝"
                )));
            }
        }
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

fn manifest_sections(manifest: &Value) -> Vec<String> {
    match manifest.get("sections") {
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|x| x.as_str().map(|s| s.to_string()))
            .collect(),
        Some(Value::Object(map)) => map
            .iter()
            .filter(|(_, v)| v.as_bool().unwrap_or(false))
            .map(|(k, _)| k.clone())
            .collect(),
        _ => Vec::new(),
    }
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
    // 预览即校验插件文件（与导入同口径）：篡改/无登记插件在预览阶段就明示拒绝。
    {
        let plugin_rows: Vec<Value> = match entries.iter().find(|(n, _)| n == "plugins.json") {
            Some((_, d)) => serde_json::from_slice(d)
                .map_err(|e| err(format!("plugins.json 解析失败，备份已损坏: {e}")))?,
            None => Vec::new(),
        };
        validate_backup_plugin_files(&entries, &[("plugins", plugin_rows)])?;
    }
    let mut counts = BTreeMap::new();
    for table in TABLES {
        let n = count_of(&entries, table)?;
        if n > 0 {
            counts.insert(table.to_string(), n);
        }
    }
    let sections = manifest_sections(&manifest);
    let format_version = manifest
        .get("formatVersion")
        .and_then(|v| v.as_i64())
        .unwrap_or(1);
    Ok(BackupPreview {
        format: BACKUP_FORMAT.to_string(),
        format_version,
        app_version: manifest
            .get("appVersion")
            .and_then(|v| v.as_str())
            .unwrap_or("未知")
            .to_string(),
        schema_version: manifest
            .get("schemaVersion")
            .and_then(|v| v.as_i64())
            .unwrap_or(0),
        created_at: manifest
            .get("createdAt")
            .and_then(|v| v.as_i64())
            .unwrap_or(0),
        sections,
        counts,
        image_files: entries
            .iter()
            .filter(|(n, _)| n.starts_with("images/"))
            .count(),
        plugin_files: entries
            .iter()
            .filter(|(n, _)| n.starts_with("plugin-files/"))
            .count(),
        providers_need_key: count_of(&entries, "providers")?,
        needs_migration: format_version < BACKUP_FORMAT_VERSION,
    })
}

/// 迁移链：旧 formatVersion → 当前（v0=缺 files 清单的早期包：补齐为全表导入）。
fn migrate_entries(
    format_version: i64,
    mut entries: Vec<(String, Vec<u8>)>,
) -> Result<(Vec<(String, Vec<u8>)>, Option<i64>), EngineError> {
    let mut migrated_from = None;
    if format_version < 1 {
        migrated_from = Some(format_version);
        // v0→v1：v0 无 sections 语义，按全量处理；文件全部保留即可（parse 阶段已跳过清单校验的旧包在此统一）。
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    Ok((entries, migrated_from))
}

/// 导入行语义校验：providers 地址策略、plugins manifest 一致性、prompt_packs
/// 范围、friends 字段体量等。任一不合法整包拒绝（事务未开始、数据未改动）。
fn validate_import_rows(table: &str, rows: &[Value]) -> Result<(), EngineError> {
    fn get_str<'a>(row: &'a Value, k: &str) -> &'a str {
        row.get(k).and_then(|v| v.as_str()).unwrap_or("")
    }
    match table {
        "providers" => {
            for row in rows {
                let name = get_str(row, "name");
                if name.is_empty() || name.chars().count() > 100 {
                    return Err(err("备份 providers 含非法名称，整包已拒绝"));
                }
                if get_str(row, "model").len() > 256 {
                    return Err(err("备份 providers 模型名过长，整包已拒绝"));
                }
                let meta = get_str(row, "meta");
                if meta.len() > 64 * 1024 {
                    return Err(err("备份 providers meta 过大，整包已拒绝"));
                }
                let meta_v: Value = if meta.trim().is_empty() {
                    json!({})
                } else {
                    serde_json::from_str(meta)
                        .map_err(|_| err("备份 providers meta 不是合法 JSON，整包已拒绝"))?
                };
                if !meta_v.is_object() {
                    return Err(err("备份 providers meta 必须是对象，整包已拒绝"));
                }
                let allow_private = meta_v
                    .get("allowPrivateHttp")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let base = get_str(row, "base_url");
                let schemed = crate::providers::ensure_scheme(base, allow_private);
                crate::providers::check_base_url(&schemed, allow_private).map_err(|e| {
                    err(format!(
                        "备份 providers 地址不安全：{}，整包已拒绝",
                        e.detail()
                    ))
                })?;
            }
        }
        "plugins" => {
            for row in rows {
                let id = get_str(row, "id");
                crate::plugin::check_plugin_id(id)
                    .map_err(|_| err("备份 plugins 含非法插件 id，整包已拒绝"))?;
                let kind = get_str(row, "kind");
                if !matches!(kind, "theme" | "prompt" | "emoji") {
                    return Err(err("备份 plugins 含非法插件类型，整包已拒绝"));
                }
                let manifest: crate::plugin::PluginManifest =
                    serde_json::from_str(get_str(row, "manifest"))
                        .map_err(|_| err("备份 plugins manifest 格式错误，整包已拒绝"))?;
                if manifest.id != id || manifest.kind != kind {
                    return Err(err("备份 plugins manifest 与行不一致，整包已拒绝"));
                }
                if !crate::plugin::valid_plugin_scope(&manifest.scope) {
                    return Err(err("备份 plugins scope 非法，整包已拒绝"));
                }
                if kind == "prompt"
                    && manifest.scope != "global"
                    && !manifest.scope.starts_with("friend:")
                {
                    return Err(err("备份提示词插件 scope 非法，整包已拒绝"));
                }
            }
        }
        "prompt_packs" => {
            for row in rows {
                let scope = get_str(row, "scope");
                let fid = row.get("friend_id").and_then(|v| v.as_str()).unwrap_or("");
                match scope {
                    "global" if fid.is_empty() => {}
                    "friend" if !fid.is_empty() => {}
                    _ => return Err(err("备份 prompt_packs 范围/归属不一致，整包已拒绝")),
                }
                if get_str(row, "content").len() > 200_000
                    || get_str(row, "name").chars().count() > 100
                {
                    return Err(err("备份 prompt_packs 内容过大，整包已拒绝"));
                }
            }
        }
        "friends" => {
            for row in rows {
                let name = get_str(row, "name");
                if name.trim().is_empty() || name.chars().count() > 100 {
                    return Err(err("备份 friends 含非法名字，整包已拒绝"));
                }
                if get_str(row, "persona").len() > 1024 * 1024 {
                    return Err(err("备份 friends 人设过大，整包已拒绝"));
                }
                for col in ["avatar_path", "cover_path"] {
                    let v = get_str(row, col);
                    if v.len() > 8 * 1024 * 1024 || v.starts_with("data:image/svg") {
                        return Err(err("备份 friends 头像/封面不合法，整包已拒绝"));
                    }
                }
                let binding = get_str(row, "model_binding");
                if !binding.trim().is_empty() {
                    let bv: Value = serde_json::from_str(binding)
                        .map_err(|_| err("备份 friends 模型绑定格式错误，整包已拒绝"))?;
                    if !bv.is_object() {
                        return Err(err("备份 friends 模型绑定格式错误，整包已拒绝"));
                    }
                }
            }
        }
        "settings" => {
            for row in rows {
                let key = get_str(row, "key");
                let value = get_str(row, "value");
                if key.chars().any(|c| c.is_control()) {
                    return Err(err("备份 settings 键含控制字符，整包已拒绝"));
                }
                if key.starts_with("memory.inject.") && !matches!(value, "0" | "1") {
                    return Err(err("备份 settings 记忆注入开关非法，整包已拒绝"));
                }
                if (key == "backup.auto_last_at" || key.starts_with("token.budget."))
                    && value.trim().parse::<i64>().is_err()
                {
                    return Err(err("备份 settings 数值项非法，整包已拒绝"));
                }
            }
        }
        _ => {}
    }
    Ok(())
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
    let first_keys: std::collections::BTreeSet<&str> = rows[0]
        .as_object()
        .unwrap()
        .keys()
        .map(|k| k.as_str())
        .collect();
    for (i, row) in rows.iter().enumerate() {
        let obj = row.as_object().ok_or_else(|| {
            err(format!(
                "{table}.json 第 {} 行必须是对象，整包已拒绝",
                i + 1
            ))
        })?;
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
    // 通用行校验：主键非空字符串且包内不重复（重复行 merge 覆盖会让导入计数虚报）、
    // deleted_at 非空拒绝（导出不含软删行，带软删行的包是造假/会软删本地数据）、
    // 值类型与列声明一致（对象/数组不得字符串化落库）。
    {
        let type_of = |c: &str| {
            allowed
                .iter()
                .find(|(n, _)| n == c)
                .map(|(_, t)| t.to_ascii_uppercase())
                .unwrap_or_default()
        };
        let mut seen_pk = std::collections::HashSet::new();
        for (i, row) in rows.iter().enumerate() {
            let obj = row.as_object().unwrap();
            if let Some(dv) = obj.get("deleted_at") {
                if !dv.is_null() {
                    return Err(err(format!(
                        "{table}.json 第 {} 行含已删除标记，整包已拒绝",
                        i + 1
                    )));
                }
            }
            let pk = if obj.contains_key("id") {
                obj.get("id")
                    .and_then(|v| v.as_str())
                    .map(|x| x.to_string())
            } else if obj.contains_key("key") {
                obj.get("key")
                    .and_then(|v| v.as_str())
                    .map(|x| x.to_string())
            } else {
                Some(row.to_string())
            };
            match pk {
                Some(pk)
                    if !pk.is_empty() && pk.len() <= 512 && !pk.chars().any(|c| c.is_control()) =>
                {
                    if !seen_pk.insert(pk) {
                        return Err(err(format!("{table}.json 含重复主键行，整包已拒绝")));
                    }
                }
                _ => {
                    return Err(err(format!(
                        "{table}.json 第 {} 行主键无效，整包已拒绝",
                        i + 1
                    )));
                }
            }
            for (c, v) in obj {
                if v.is_null() {
                    continue;
                }
                let t = type_of(c);
                let ok = if t.contains("INT") {
                    v.is_i64() || v.is_u64() || v.is_boolean()
                } else if t.contains("REAL") || t.contains("FLOA") || t.contains("DOUB") {
                    v.is_number()
                } else {
                    // TEXT/BLOB/无声明：只接受字符串（BLOB 走 base64: 编码）
                    v.is_string()
                };
                if !ok {
                    return Err(err(format!(
                        "{table}.json 第 {} 行字段 {c} 类型与表结构不符，整包已拒绝",
                        i + 1
                    )));
                }
                if let Some(text) = v.as_str() {
                    if text.len() > 16 * 1024 * 1024 {
                        return Err(err(format!(
                            "{table}.json 第 {} 行字段 {c} 过大，整包已拒绝",
                            i + 1
                        )));
                    }
                }
            }
        }
    }
    // 表级语义校验（导入校验不只靠使用时兜底）。
    validate_import_rows(table, rows)?;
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
        // providers merge 防 Key 劫持：包内同 id 改 base_url（或把私网明文
        // 开关打开）时，本地 key_ref 必须一并清除——否则聊天/探测会把本地
        // Key 发到包里指定的新地址。key_ref 列本身不来自备份（见上）。
        let clear_key = if matches!(mode, ImportMode::Merge) && table == "providers" {
            let id = row.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let old: Option<(String, String)> = conn
                .query_row(
                    "SELECT base_url, meta FROM providers WHERE id = ?1",
                    [id],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                )
                .ok();
            match old {
                Some((old_base, old_meta)) => {
                    let new_base = row.get("base_url").and_then(|v| v.as_str()).unwrap_or("");
                    let allow_of = |meta: &str| {
                        serde_json::from_str::<Value>(meta)
                            .ok()
                            .and_then(|v| v.get("allowPrivateHttp").and_then(|b| b.as_bool()))
                            .unwrap_or(false)
                    };
                    let new_meta = row.get("meta").and_then(|v| v.as_str()).unwrap_or("");
                    old_base.trim() != new_base.trim()
                        || (!allow_of(&old_meta) && allow_of(new_meta))
                }
                None => false,
            }
        } else {
            false
        };
        let params = row_params(row)?;
        stmt.execute(rusqlite::params_from_iter(params))
            .map_err(|e| err(format!("导入 {table} 失败: {e}")))?;
        if clear_key {
            let id = row.get("id").and_then(|v| v.as_str()).unwrap_or("");
            conn.execute("UPDATE providers SET key_ref = NULL WHERE id = ?1", [id])
                .map_err(|e| err(e.to_string()))?;
        }
    }
    Ok(rows.len())
}

fn sql_value(v: Option<&Value>, col_type: &str) -> Result<Box<dyn rusqlite::ToSql>, EngineError> {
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
        Some(_) => {
            return Err(err("备份字段类型不合法（对象/数组不能落库）"));
        }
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
    let Ok(rd) = std::fs::read_dir(&legacy) else {
        return;
    };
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
        if entry
            .file_type()
            .map(|t| t.is_symlink() || !t.is_file())
            .unwrap_or(true)
        {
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
        while std::fs::symlink_metadata(&dest).is_ok() {
            dest = dir.join(format!("{base}-{n}.xuyu-backup.zip"));
            n += 1;
        }
        // 跨目录 rename 失败（跨文件系统等）时退回 copy+删源。
        if std::fs::rename(&path, &dest).is_err() && std::fs::copy(&path, &dest).is_ok() {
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
                let Some(name) = path.file_name().map(|n| n.to_string_lossy().to_string()) else {
                    continue;
                };
                if !name.ends_with(".xuyu-backup.zip") || out.iter().any(|i| i.name == name) {
                    continue;
                }
                if entry
                    .file_type()
                    .map(|t| t.is_symlink() || !t.is_file())
                    .unwrap_or(true)
                {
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
    let is_regular = |p: &Path| {
        std::fs::symlink_metadata(p)
            .map(|m| m.is_file() && !m.file_type().is_symlink())
            .unwrap_or(false)
    };
    let unified = snapshot_dir(data_dir).join(name);
    if is_regular(&unified) {
        return Some(unified);
    }
    let legacy = legacy_auto_dir(data_dir).join(name);
    if is_regular(&legacy) {
        return Some(legacy);
    }
    None
}

/// 原子流式写文件：fill 往 tmp 文件流式写（导出不拼全量字节），
/// sync 后 rename；失败删 tmp，不在最终名下留半截文件。
fn write_file_atomic_stream(
    path: &Path,
    fill: &mut dyn FnMut(&mut std::fs::File) -> Result<(), EngineError>,
) -> Result<(), EngineError> {
    let parent = path.parent().ok_or_else(|| err("路径缺少父目录"))?;
    let tmp = parent.join(format!(
        ".tmp-{}-{}",
        std::process::id(),
        crate::time::now_ms()
    ));
    crate::plugin::remove_path_no_follow(&tmp);
    let write = (|| -> Result<(), EngineError> {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| err(e.to_string()))?;
        fill(&mut f)?;
        f.sync_all().map_err(|e| err(e.to_string()))?;
        Ok(())
    })();
    if let Err(e) = write {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        err(e.to_string())
    })
}

/// 快照（导入前自动）：复用导出格式全量存 snapshots/<ts>.xuyu-backup.zip，可回滚。
/// 流式直写 tmp 文件再 rename，内存与数据总量无关。
pub fn take_snapshot(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    app_version: &str,
) -> Result<PathBuf, EngineError> {
    take_snapshot_with_progress(conn, data_dir, app_version, None)
}

pub fn take_snapshot_with_progress(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    app_version: &str,
    mut progress: Option<&mut dyn FnMut(&BackupProgress)>,
) -> Result<PathBuf, EngineError> {
    let dir = snapshot_dir(data_dir);
    if std::fs::symlink_metadata(&dir)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err(err("快照目录是符号链接，拒绝写入"));
    }
    std::fs::create_dir_all(&dir).map_err(|e| err(format!("快照目录创建失败: {e}")))?;
    // 同毫秒多次快照不互相覆盖（导入前快照被后一次盖掉即失去回滚点）。
    let ts = crate::time::now_ms();
    let mut path = dir.join(format!("snapshot-{ts}.xuyu-backup.zip"));
    let mut n = 1;
    while std::fs::symlink_metadata(&path).is_ok() {
        path = dir.join(format!("snapshot-{ts}-{n}.xuyu-backup.zip"));
        n += 1;
    }
    write_file_atomic_stream(&path, &mut |f| {
        export_backup_to_writer(
            conn,
            data_dir,
            &BackupSections::default(),
            app_version,
            f,
            progress
                .as_deref_mut()
                .map(|cb| cb as &mut dyn FnMut(&BackupProgress)),
        )?;
        Ok(())
    })
    .map_err(|e| err(format!("快照写入失败: {e}")))?;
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
    let format_version = manifest
        .get("formatVersion")
        .and_then(|v| v.as_i64())
        .unwrap_or(1);
    let (entries, migrated_from) = migrate_entries(format_version, entries)?;
    let sections: Vec<String> = manifest_sections(&manifest);
    let has_section = |name: &str, prefix: &str| {
        sections.iter().any(|s| s == name)
            || (sections.is_empty() && entries.iter().any(|(n, _)| n.starts_with(prefix)))
    };

    // 前置校验（快照/落库前）：表 JSON 可解析、插件文件与 plugins 行一致且
    // 过完整包校验。被拒的包不产生快照、不触碰现有数据；恢复的插件不得
    // 绕过 validate_package 直接落盘自动注入。
    let mut table_rows: Vec<(&str, Vec<Value>)> = Vec::new();
    for table in TABLES {
        let rows: Vec<Value> = match entries.iter().find(|(n, _)| n == &format!("{table}.json")) {
            Some((_, d)) => serde_json::from_slice(d).map_err(|e| {
                err(format!(
                    "{table}.json 解析失败，已中止导入（数据未改动）: {e}"
                ))
            })?,
            None => Vec::new(),
        };
        table_rows.push((table, rows));
    }
    validate_backup_plugin_files(&entries, &table_rows)?;

    // 快照（O2A：导入前自动留一份当前数据快照可回滚）
    let snapshot = take_snapshot(conn, data_dir, app_version)?;

    let mut image_files: Vec<(String, Vec<u8>)> = Vec::new();
    let mut plugin_files: Vec<(String, Vec<u8>)> = Vec::new();
    let mut chat_bg_files: Vec<(String, Vec<u8>)> = Vec::new();
    let mut emotion_files: Vec<(String, Vec<u8>)> = Vec::new();
    for (name, data) in &entries {
        if let Some(rest) = name.strip_prefix("images/") {
            image_files.push((rest.to_string(), data.clone()));
        } else if let Some(rest) = name.strip_prefix("plugin-files/") {
            plugin_files.push((rest.to_string(), data.clone()));
        } else if let Some(rest) = name.strip_prefix("chat-bg/") {
            chat_bg_files.push((rest.to_string(), data.clone()));
        } else if let Some(rest) = name.strip_prefix("emotions/") {
            emotion_files.push((rest.to_string(), data.clone()));
        }
    }

    let mut imported = BTreeMap::new();
    conn.execute("BEGIN IMMEDIATE", [])
        .map_err(|e| err(e.to_string()))?;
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
        for (table, rows) in &table_rows {
            let n = load_rows(conn, table, rows, mode)?;
            if n > 0 {
                imported.insert(table.to_string(), n);
            }
        }
        Ok(())
    })();
    match result {
        Ok(()) => {
            // COMMIT 失败时尝试 ROLLBACK，避免悬空事务被后续无关写操作带提交。
            if let Err(e) = conn.execute("COMMIT", []) {
                let _ = conn.execute("ROLLBACK", []);
                return Err(err(format!("导入提交失败已回滚（快照可恢复）：{e}")));
            }
        }
        Err(e) => {
            let _ = conn.execute("ROLLBACK", []);
            return Err(err(format!("导入失败已回滚（快照可恢复）：{e}")));
        }
    }

    // 文件落盘（DB 已提交；文件失败只影响图片/插件资产，不回滚数据，失败逐项计入 ImportReport）
    let mut file_errors: Vec<String> = Vec::new();
    if matches!(mode, ImportMode::Overwrite) {
        // overwrite 只替换包内分项的文件资产：旧实现无条件删 moments/plugins，
        // 部分包（未勾选图片/插件）导入会把本地图片与插件文件一并删光；
        // chat-bg/emotions 旧实现不清理，恢复后旧文件残留错配。
        for (section, prefix, dir) in [
            ("moments_images", "images/", "moments"),
            ("plugins", "plugin-files/", "plugins"),
            ("messages", "chat-bg/", "chat-bg"),
            ("friends", "emotions/", "emotions"),
        ] {
            if has_section(section, prefix) {
                let target = data_dir.join(dir);
                crate::plugin::remove_path_no_follow(&target);
                if std::fs::symlink_metadata(&target).is_ok() {
                    file_errors.push(format!("{dir}: 旧文件清理失败，恢复文件可能与旧文件混杂"));
                }
            }
        }
    }
    // 文件扩展名白名单：备份包不得往 moments/chat-bg/plugins 落任意类型文件
    // （插件文件绕过 validate_package 直接落盘，只允许三类插件的合法资产）。
    let ext_ok = |name: &str, allowed: &[&str]| {
        let lower = name.to_ascii_lowercase();
        allowed.iter().any(|e| lower.ends_with(e))
    };
    for (name, data) in &image_files {
        if ext_ok(name, &[".jpg", ".jpeg", ".png", ".webp", ".gif", ".img"])
            && image_magic_ok(name, data)
        {
            write_entry_file(&data_dir.join("moments"), name, data, &mut file_errors);
        } else {
            file_errors.push(format!("{name}: 动态图片类型不允许，已跳过"));
        }
    }
    for (name, data) in &chat_bg_files {
        if ext_ok(name, &[".img", ".jpg", ".jpeg", ".png", ".webp"]) && image_magic_ok(name, data) {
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
                &[
                    ".json", ".txt", ".md", ".png", ".jpg", ".jpeg", ".webp", ".gif",
                ],
            )
        {
            write_entry_file(
                &data_dir.join("plugins").join(parts[0]),
                parts[1],
                data,
                &mut file_errors,
            );
        } else {
            file_errors.push(format!("{rel}: 非法插件文件路径或类型，已跳过"));
        }
    }

    for (name, data) in &emotion_files {
        // 情绪文件只允许扁平 <id>.json 且内容是合法 JSON、体积封顶。
        let flat_ok = !name.contains('/')
            && name.ends_with(".json")
            && crate::paths::safe_asset_name(name)
            && data.len() <= 1024 * 1024
            && serde_json::from_slice::<Value>(data).is_ok();
        if flat_ok {
            write_entry_file(&data_dir.join("emotions"), name, data, &mut file_errors);
        } else {
            file_errors.push(format!("{name}: 情绪文件不合法，已跳过"));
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

/// 图片魔数校验：扩展名对但内容不是图片的条目不落盘（防任意字节伪装资产）。
pub(crate) fn image_magic_ok(name: &str, data: &[u8]) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".png") {
        data.starts_with(&[0x89, b'P', b'N', b'G'])
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        data.starts_with(&[0xff, 0xd8, 0xff])
    } else if lower.ends_with(".gif") {
        data.starts_with(b"GIF8")
    } else if lower.ends_with(".webp") {
        data.len() >= 12 && &data[..4] == b"RIFF" && &data[8..12] == b"WEBP"
    } else {
        // .img（桌面动态图）：任一已知图片魔数即可
        data.starts_with(&[0x89, b'P', b'N', b'G'])
            || data.starts_with(&[0xff, 0xd8, 0xff])
            || data.starts_with(b"GIF8")
            || data.starts_with(b"BM")
            || (data.len() >= 12 && &data[..4] == b"RIFF" && &data[8..12] == b"WEBP")
    }
}

/// 备份内插件文件前置校验：每个 plugin-files/<id>/ 必须有对应 plugins 行，
/// 且重组后过 validate_package（类型白名单/scope/UI/签名），manifest 与行一致。
fn validate_backup_plugin_files(
    entries: &[(String, Vec<u8>)],
    table_rows: &[(&str, Vec<Value>)],
) -> Result<(), EngineError> {
    let mut by_id: BTreeMap<String, Vec<(String, Vec<u8>)>> = BTreeMap::new();
    for (name, data) in entries {
        if let Some(rest) = name.strip_prefix("plugin-files/") {
            let (id, rel) = rest
                .split_once('/')
                .ok_or_else(|| err(format!("备份插件文件路径非法：{name}，整包已拒绝")))?;
            crate::plugin::check_plugin_id(id)
                .map_err(|_| err(format!("备份插件 id 非法：{id}，整包已拒绝")))?;
            by_id
                .entry(id.to_string())
                .or_default()
                .push((rel.to_string(), data.clone()));
        }
    }
    if by_id.is_empty() {
        return Ok(());
    }
    let plugin_rows: &[Value] = table_rows
        .iter()
        .find(|(t, _)| *t == "plugins")
        .map(|(_, rows)| rows.as_slice())
        .unwrap_or(&[]);
    for (id, files) in &by_id {
        let row = plugin_rows
            .iter()
            .find(|r| r.get("id").and_then(|v| v.as_str()) == Some(id.as_str()))
            .ok_or_else(|| {
                err(format!(
                    "备份含无登记的插件文件（{id}），整包已拒绝、现有数据未改动"
                ))
            })?;
        let zip = write_zip_stored(files);
        let (manifest, _) = crate::plugin::validate_package(&zip).map_err(|e| {
            err(format!(
                "备份插件 {id} 校验失败：{e}，整包已拒绝、现有数据未改动"
            ))
        })?;
        let row_manifest: crate::plugin::PluginManifest =
            serde_json::from_str(row.get("manifest").and_then(|v| v.as_str()).unwrap_or(""))
                .map_err(|_| err(format!("备份插件 {id} manifest 格式错误，整包已拒绝")))?;
        if manifest.id != *id
            || manifest.kind != row_manifest.kind
            || manifest.scope != row_manifest.scope
            || manifest.signature != row_manifest.signature
            || manifest.name != row_manifest.name
            || manifest.version != row_manifest.version
        {
            return Err(err(format!(
                "备份插件 {id} 文件 manifest 与登记不一致，整包已拒绝"
            )));
        }
    }
    Ok(())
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
    if segs
        .iter()
        .any(|s| s.len() > 255 || s.chars().any(|c| c.is_control()))
    {
        file_errors.push(format!("{rel}: 非法文件路径，已跳过"));
        return;
    }
    let path = segs.iter().fold(base.to_path_buf(), |acc, s| acc.join(s));
    // 已存在组件含 symlink 时拒绝写入：预置链接会把文件写出数据目录。
    if !crate::paths::ensure_no_symlink_components(base, &path) {
        file_errors.push(format!("{rel}: 路径含符号链接，已跳过"));
        return;
    }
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
    auto_backup_with_progress(conn, data_dir, max_copies, interval_days, app_version, None)
}

pub fn auto_backup_with_progress(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    max_copies: usize,
    interval_days: i64,
    app_version: &str,
    mut progress: Option<&mut dyn FnMut(&BackupProgress)>,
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
    let mut path = dir.join(format!("snapshot-auto-{}.xuyu-backup.zip", now));
    let mut n = 1;
    while std::fs::symlink_metadata(&path).is_ok() {
        path = dir.join(format!("snapshot-auto-{}-{}.xuyu-backup.zip", now, n));
        n += 1;
    }
    // 流式直写 tmp 再 rename：自动备份不再把全量包字节拼进内存。
    write_file_atomic_stream(&path, &mut |f| {
        export_backup_to_writer(
            conn,
            data_dir,
            &BackupSections::default(),
            app_version,
            f,
            progress
                .as_deref_mut()
                .map(|cb| cb as &mut dyn FnMut(&BackupProgress)),
        )?;
        Ok(())
    })
    .map_err(|e| err(format!("自动备份写入失败: {e}")))?;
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
//   v1 格式（旧包，只解密不新写）：magic "XUYUENC1" + salt(16) + nonce(12)
//     + AES-256-GCM 密文；KDF 为迭代 SHA-256 10 万轮（无内存硬度、非标准 KDF）。
//   v2 格式（新写）：magic "XUYUENC2" + kdf_id(1) + iterations(u32 LE)
//     + salt(16) + nonce(12) + AES-256-GCM 密文；整个头部作 GCM AAD，
//     篡改 KDF 参数/盐/nonce 即解密失败（防降迭代攻击）。
//   v3 格式（流式新写）：magic "XUYUENC3" + 与 v2 相同的头部（kdf_id/iterations/
//     salt/nonce）+ 分块帧 [ct_len u32 LE][ct]，明文块 ≤64KiB，
//     nonce_i = base_nonce 末 4 字节加 i，AAD = 头部 || i(u64 LE) || final(0/1)。
//     截断/重排/重复/尾随垃圾均被 AAD 与 final 标记拦截；导出不拼全量明文/密文。
//     旧版应用不识 v3（加密包需新版导入）；明文 zip 新包旧版可读（descriptor）。
//   v2 KDF：PBKDF2-HMAC-SHA256，600,000 轮（OWASP 2023 推荐值）。
//     选型：已有依赖无 argon2/pbkdf2/scrypt；引入 argon2 需连带
//     password-hash/blake2 等一串新依赖，与「轻量化」核心相悖且增大包体，
//     PBKDF2 可用已有 sha2 手写 HMAC 实现（零新增依赖、零体积增量）。
//     代价写明：PBKDF2 无内存硬度，GPU/ASIC 并行爆破弱密码仍快于 Argon2id；
//     60 万轮把单次猜测成本抬到旧格式的约 3 倍（每轮 2 次 SHA-256），
//     备份密码强度仍是主要防线。格式已版本化，后续可加 kdf_id=2（Argon2id）
//     而不破坏旧包解密。
//   API Key 永不进包的口径不变：加密只保护包体，providers.key_ref 仍在导出前剔除。
// ---------------------------------------------------------------------------

const ENC_MAGIC_V1: &[u8] = b"XUYUENC1";
const ENC_MAGIC_V2: &[u8] = b"XUYUENC2";
const ENC_MAGIC_V3: &[u8] = b"XUYUENC3";
/// v3 分块明文上限（64KiB）：内存驻留一块，帧开销 4 字节长度 + 16 字节 GCM 标签。
const ENC_CHUNK_PLAIN: usize = 64 * 1024;
/// 兼容旧引用名：v1 magic。
const ENC_MAGIC: &[u8] = ENC_MAGIC_V1;
const ENC_KDF_ROUNDS_V1: u32 = 100_000;
/// kdf_id=1：PBKDF2-HMAC-SHA256。
const KDF_ID_PBKDF2_SHA256: u8 = 1;
/// v2 新写迭代数（OWASP 2023 对 PBKDF2-HMAC-SHA256 的推荐值）。
pub const ENC_KDF_ITERATIONS_V2: u32 = 600_000;
/// 解密侧接受的迭代数区间：下限防造假包把成本降到可忽略（头部有 AAD 保护，
/// 此为纵深防御）；上限防造假包用天文数字迭代数把导入卡死（DoS）。
const ENC_KDF_ITERATIONS_MIN: u32 = 10_000;
const ENC_KDF_ITERATIONS_MAX: u32 = 5_000_000;

/// v1 KDF（仅供旧包解密，勿用于新写）：迭代 SHA-256。
fn derive_key_v1(password: &str, salt: &[u8]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let mut acc = Sha256::new();
    acc.update(salt);
    acc.update(password.as_bytes());
    let mut key = acc.finalize();
    for _ in 0..ENC_KDF_ROUNDS_V1 {
        let mut h = Sha256::new();
        h.update(key);
        h.update(password.as_bytes());
        key = h.finalize();
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&key);
    out
}

/// PBKDF2-HMAC-SHA256（RFC 8018），输出固定 32 字节（单块）。
/// HMAC（RFC 2104）用已有 sha2 实现，零新增依赖；ipad/opad 的哈希
/// 中间态只算一次、每轮克隆复用（60 万轮下省约 1/3 压缩次数）。
fn derive_key_pbkdf2(password: &str, salt: &[u8], iterations: u32) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let key = password.as_bytes();
    let mut key_block = [0u8; 64];
    if key.len() > 64 {
        let hashed = Sha256::digest(key);
        key_block[..32].copy_from_slice(&hashed);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0u8; 64];
    let mut opad = [0u8; 64];
    for i in 0..64 {
        ipad[i] = key_block[i] ^ 0x36;
        opad[i] = key_block[i] ^ 0x5c;
    }
    let mut inner0 = Sha256::new();
    inner0.update(ipad);
    let mut outer0 = Sha256::new();
    outer0.update(opad);
    let hmac = |parts: &[&[u8]]| -> [u8; 32] {
        let mut inner = inner0.clone();
        for part in parts {
            inner.update(part);
        }
        let inner_hash = inner.finalize();
        let mut outer = outer0.clone();
        outer.update(inner_hash);
        let mut out = [0u8; 32];
        out.copy_from_slice(&outer.finalize());
        out
    };
    let mut u = hmac(&[salt, &1u32.to_be_bytes()]);
    let mut out = u;
    for _ in 1..iterations.max(1) {
        u = hmac(&[&u]);
        for i in 0..32 {
            out[i] ^= u[i];
        }
    }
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
    let pwd = password
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .ok_or_else(|| err("这是加密备份包，需要密码才能导入"))?;
    decrypt_blob(blob, pwd)
}
pub fn encrypt_blob(plain: &[u8], password: &str) -> Result<Vec<u8>, EngineError> {
    encrypt_blob_with_iterations(plain, password, ENC_KDF_ITERATIONS_V2)
}

/// v2 加密（迭代数参数化仅供测试降速；生产入口固定 ENC_KDF_ITERATIONS_V2）。
fn encrypt_blob_with_iterations(
    plain: &[u8],
    password: &str,
    iterations: u32,
) -> Result<Vec<u8>, EngineError> {
    use aes_gcm::aead::{Aead, KeyInit, Payload};
    use aes_gcm::{Aes256Gcm, Nonce};
    use rand::RngCore;
    // 密码规范化与解密侧一致（trim）：旧实现加密用原文、解密先 trim，
    // 带首尾空格的密码导出后正常路径永远解不开。
    let password = password.trim();
    if password.is_empty() || password.len() > 1024 {
        return Err(err("加密密码为空或过长"));
    }
    let mut salt = [0u8; 16];
    let mut nonce_bytes = [0u8; 12];
    rand::rngs::OsRng.fill_bytes(&mut salt);
    rand::rngs::OsRng.fill_bytes(&mut nonce_bytes);
    // 头部：magic + kdf_id + iterations + salt + nonce，整体作 AAD。
    let mut header = Vec::with_capacity(ENC_MAGIC_V2.len() + 1 + 4 + 16 + 12);
    header.extend_from_slice(ENC_MAGIC_V2);
    header.push(KDF_ID_PBKDF2_SHA256);
    header.extend_from_slice(&iterations.to_le_bytes());
    header.extend_from_slice(&salt);
    header.extend_from_slice(&nonce_bytes);
    let key = derive_key_pbkdf2(password, &salt, iterations);
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| err(e.to_string()))?;
    let ct = cipher
        .encrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: plain,
                aad: &header,
            },
        )
        .map_err(|_| err("备份加密失败"))?;
    let mut out = Vec::with_capacity(header.len() + ct.len());
    out.extend_from_slice(&header);
    out.extend_from_slice(&ct);
    Ok(out)
}

/// v3 分块加密写器：明文流式喂入，满 64KiB 封一块写出，finish 写 final 块。
/// 内存只驻留一块明文 + 一块密文；zip 流可直接喂入（见 export_backup_encrypted_to_writer）。
pub struct EncryptWriter<W: std::io::Write> {
    inner: CountingWriter<W>,
    header: Vec<u8>,
    key: [u8; 32],
    base_nonce: [u8; 12],
    buf: Vec<u8>,
    index: u64,
}

impl<W: std::io::Write> EncryptWriter<W> {
    pub fn new(writer: W, password: &str) -> Result<Self, EngineError> {
        Self::with_iterations(writer, password, ENC_KDF_ITERATIONS_V2)
    }

    /// 迭代数参数化仅供测试降速；生产入口固定 ENC_KDF_ITERATIONS_V2。
    fn with_iterations(writer: W, password: &str, iterations: u32) -> Result<Self, EngineError> {
        use rand::RngCore as _;
        // 密码规范化与解密侧一致（trim）。
        let password = password.trim();
        if password.is_empty() || password.len() > 1024 {
            return Err(err("加密密码为空或过长"));
        }
        let mut salt = [0u8; 16];
        let mut base_nonce = [0u8; 12];
        rand::rngs::OsRng.fill_bytes(&mut salt);
        rand::rngs::OsRng.fill_bytes(&mut base_nonce);
        let mut header = Vec::with_capacity(ENC_MAGIC_V3.len() + 1 + 4 + 16 + 12);
        header.extend_from_slice(ENC_MAGIC_V3);
        header.push(KDF_ID_PBKDF2_SHA256);
        header.extend_from_slice(&iterations.to_le_bytes());
        header.extend_from_slice(&salt);
        header.extend_from_slice(&base_nonce);
        let key = derive_key_pbkdf2(password, &salt, iterations);
        let mut inner = CountingWriter {
            inner: writer,
            written: 0,
        };
        inner
            .write_all(&header)
            .map_err(|e| err(format!("备份写入失败: {e}")))?;
        Ok(Self {
            inner,
            header,
            key,
            base_nonce,
            buf: Vec::with_capacity(ENC_CHUNK_PLAIN),
            index: 0,
        })
    }

    fn seal_chunk(&mut self, plain: &[u8], final_chunk: bool) -> Result<(), EngineError> {
        use aes_gcm::aead::{Aead, KeyInit, Payload};
        use aes_gcm::{Aes256Gcm, Nonce};
        let mut nonce_bytes = self.base_nonce;
        let counter = u32::from_le_bytes(nonce_bytes[8..].try_into().unwrap())
            .wrapping_add(self.index as u32);
        nonce_bytes[8..].copy_from_slice(&counter.to_le_bytes());
        let mut aad = Vec::with_capacity(self.header.len() + 9);
        aad.extend_from_slice(&self.header);
        aad.extend_from_slice(&self.index.to_le_bytes());
        aad.push(final_chunk as u8);
        let cipher = Aes256Gcm::new_from_slice(&self.key).map_err(|e| err(e.to_string()))?;
        let ct = cipher
            .encrypt(
                Nonce::from_slice(&nonce_bytes),
                Payload {
                    msg: plain,
                    aad: &aad,
                },
            )
            .map_err(|_| err("备份加密失败"))?;
        self.inner
            .write_all(&(ct.len() as u32).to_le_bytes())
            .and_then(|_| self.inner.write_all(&ct))
            .map_err(|e| err(format!("备份写入失败: {e}")))?;
        self.index += 1;
        Ok(())
    }

    /// 写 final 块（剩余明文，可为空）并 flush，返回底层 writer 与密文总字节。
    pub fn finish(mut self) -> Result<(W, u64), EngineError> {
        let rest = std::mem::take(&mut self.buf);
        self.seal_chunk(&rest, true)?;
        self.inner
            .flush()
            .map_err(|e| err(format!("备份写入失败: {e}")))?;
        let total = self.inner.written;
        Ok((self.inner.inner, total))
    }
}

impl<W: std::io::Write> std::io::Write for EncryptWriter<W> {
    fn write(&mut self, mut data: &[u8]) -> std::io::Result<usize> {
        let total = data.len();
        while !data.is_empty() {
            let room = ENC_CHUNK_PLAIN - self.buf.len();
            let take = room.min(data.len());
            self.buf.extend_from_slice(&data[..take]);
            data = &data[take..];
            if self.buf.len() == ENC_CHUNK_PLAIN {
                let chunk = std::mem::take(&mut self.buf);
                self.seal_chunk(&chunk, false)
                    .map_err(std::io::Error::other)?;
            }
        }
        Ok(total)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        // 只 flush 底层，不封块：块边界只由满块/finish 决定，解密端按帧读。
        self.inner.flush()
    }
}

/// v3 分块解密（整包 Vec 入口内部逐块解，峰值 = 明文总量 + 一块；
/// 旧 v1/v2 整包格式走 decrypt_blob 原路径，兼容不变）。
fn decrypt_blob_v3(blob: &[u8], password: &str) -> Result<Vec<u8>, EngineError> {
    use aes_gcm::aead::{Aead, KeyInit, Payload};
    use aes_gcm::{Aes256Gcm, Nonce};
    let header_len = ENC_MAGIC_V3.len() + 1 + 4 + 16 + 12;
    if blob.len() < header_len + 4 + 16 {
        return Err(err("加密备份包已损坏（长度不足）"));
    }
    let (header, mut rest) = blob.split_at(header_len);
    let kdf_id = header[ENC_MAGIC_V3.len()];
    if kdf_id != KDF_ID_PBKDF2_SHA256 {
        return Err(err(format!(
            "加密备份包 KDF 版本过新（kdf_id={kdf_id}），请升级应用后再导入"
        )));
    }
    let iterations = u32::from_le_bytes(
        header[ENC_MAGIC_V3.len() + 1..ENC_MAGIC_V3.len() + 5]
            .try_into()
            .unwrap(),
    );
    if !(ENC_KDF_ITERATIONS_MIN..=ENC_KDF_ITERATIONS_MAX).contains(&iterations) {
        return Err(err("加密备份包 KDF 参数非法，整包已拒绝"));
    }
    let salt = &header[ENC_MAGIC_V3.len() + 5..ENC_MAGIC_V3.len() + 21];
    let base_nonce: [u8; 12] = header[ENC_MAGIC_V3.len() + 21..].try_into().unwrap();
    let key = derive_key_pbkdf2(password, salt, iterations);
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| err(e.to_string()))?;
    let mut out: Vec<u8> = Vec::new();
    let mut index: u64 = 0;
    loop {
        if rest.len() < 4 {
            return Err(err("解密失败：备份已截断（缺 final 块）"));
        }
        let ct_len = u32::from_le_bytes(rest[..4].try_into().unwrap()) as usize;
        if ct_len < 16 || ct_len > ENC_CHUNK_PLAIN + 16 {
            return Err(err("解密失败：备份分块长度非法，整包已拒绝"));
        }
        if rest.len() < 4 + ct_len {
            return Err(err("解密失败：备份已截断"));
        }
        let (ct, tail) = rest[4..].split_at(ct_len);
        // final 标记在 AAD 里：先按「非 final 且后面还有帧 / final 且恰好到尾」
        // 两种形态试解，哪种形态与帧位置不符都拒绝（截断/尾随垃圾拦截）。
        let is_last = tail.is_empty();
        let mut nonce_bytes = base_nonce;
        let counter =
            u32::from_le_bytes(nonce_bytes[8..].try_into().unwrap()).wrapping_add(index as u32);
        nonce_bytes[8..].copy_from_slice(&counter.to_le_bytes());
        let mut aad = Vec::with_capacity(header.len() + 9);
        aad.extend_from_slice(header);
        aad.extend_from_slice(&index.to_le_bytes());
        aad.push(is_last as u8);
        let plain = cipher
            .decrypt(
                Nonce::from_slice(&nonce_bytes),
                Payload { msg: ct, aad: &aad },
            )
            .map_err(|_| err("解密失败：密码错误或备份已损坏"))?;
        out.extend_from_slice(&plain);
        index += 1;
        if is_last {
            break;
        }
        // 非 final 块必须是满块：短块只允许出现在 final，防帧边界造假。
        if plain.len() != ENC_CHUNK_PLAIN {
            return Err(err("解密失败：备份分块不完整，整包已拒绝"));
        }
        rest = tail;
    }
    Ok(out)
}

/// 是否为加密包（v1/v2/v3 magic 判定）。
pub fn is_encrypted(blob: &[u8]) -> bool {
    blob.starts_with(ENC_MAGIC_V1)
        || blob.starts_with(ENC_MAGIC_V2)
        || blob.starts_with(ENC_MAGIC_V3)
}

/// 解密整包字节；密码错/损坏/篡改均报错（不猜、不降级）。
/// v1 旧包按旧 KDF 解密（向后兼容），v2 按头部 kdf_id/iterations 解密。
pub fn decrypt_blob(blob: &[u8], password: &str) -> Result<Vec<u8>, EngineError> {
    let password = password.trim();
    use aes_gcm::aead::{Aead, KeyInit, Payload};
    use aes_gcm::{Aes256Gcm, Nonce};
    if blob.starts_with(ENC_MAGIC_V3) {
        return decrypt_blob_v3(blob, password);
    }
    if blob.starts_with(ENC_MAGIC_V2) {
        let header_len = ENC_MAGIC_V2.len() + 1 + 4 + 16 + 12;
        if blob.len() < header_len + 16 {
            return Err(err("加密备份包已损坏（长度不足）"));
        }
        let (header, ct) = blob.split_at(header_len);
        let kdf_id = header[ENC_MAGIC_V2.len()];
        if kdf_id != KDF_ID_PBKDF2_SHA256 {
            return Err(err(format!(
                "加密备份包 KDF 版本过新（kdf_id={kdf_id}），请升级应用后再导入"
            )));
        }
        let iterations = u32::from_le_bytes(
            header[ENC_MAGIC_V2.len() + 1..ENC_MAGIC_V2.len() + 5]
                .try_into()
                .unwrap(),
        );
        if !(ENC_KDF_ITERATIONS_MIN..=ENC_KDF_ITERATIONS_MAX).contains(&iterations) {
            return Err(err("加密备份包 KDF 参数非法，整包已拒绝"));
        }
        let salt = &header[ENC_MAGIC_V2.len() + 5..ENC_MAGIC_V2.len() + 21];
        let nonce_bytes = &header[ENC_MAGIC_V2.len() + 21..];
        let key = derive_key_pbkdf2(password, salt, iterations);
        let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| err(e.to_string()))?;
        return cipher
            .decrypt(
                Nonce::from_slice(nonce_bytes),
                Payload {
                    msg: ct,
                    aad: header,
                },
            )
            .map_err(|_| err("解密失败：密码错误或备份已损坏"));
    }
    if !blob.starts_with(ENC_MAGIC) {
        return Err(err("不是加密备份包"));
    }
    // v1 旧格式：magic + salt(16) + nonce(12) + 密文，迭代 SHA-256 KDF。
    let body = &blob[ENC_MAGIC.len()..];
    if body.len() < 16 + 12 + 16 {
        return Err(err("加密备份包已损坏（长度不足）"));
    }
    let (salt, rest) = body.split_at(16);
    let (nonce_bytes, ct) = rest.split_at(12);
    let key = derive_key_v1(password, salt);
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
        out.extend([
            "friends",
            "lorebook_entries",
            "lorebook_triggers",
            "prompt_packs",
        ]);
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

/// 表级 friend_id 过滤 SQL（friends 表按 id 过滤；软删行由流式写出时跳过）。
fn friend_table_sql(table: &str) -> Result<String, EngineError> {
    if !TABLES.contains(&table) {
        return Err(err(format!("不允许导出的表：{table}")));
    }
    // 评论/点赞无 friend_id 列：按该朋友动态 id 集合导出。
    Ok(match table {
        "moment_comments" | "moment_likes" => format!(
            "SELECT * FROM {table} WHERE moment_id IN \
             (SELECT id FROM moments WHERE friend_id = ?1 AND deleted_at IS NULL)"
        ),
        "prompt_packs" => {
            "SELECT * FROM prompt_packs WHERE friend_id = ?1 AND scope = 'friend'".to_string()
        }
        _ => {
            let col = if table == "friends" {
                "id"
            } else {
                "friend_id"
            };
            format!("SELECT * FROM {table} WHERE {col} = ?1")
        }
    })
}

/// 预数该朋友某表导出行数（进度 total / manifest counts；软删行不计）。
fn count_friend_rows(
    conn: &rusqlite::Connection,
    table: &str,
    friend_id: &str,
) -> Result<u64, EngineError> {
    let sql = friend_table_sql(table)?;
    let wrapped = if has_deleted_at(conn, table)? {
        format!("SELECT count(*) FROM ({sql}) WHERE deleted_at IS NULL")
    } else {
        format!("SELECT count(*) FROM ({sql})")
    };
    conn.query_row(&wrapped, [friend_id], |r| r.get::<_, i64>(0))
        .map(|n| n.max(0) as u64)
        .map_err(|e| err(format!("导出计数失败 {table}: {e}")))
}

/// 该朋友动态引用的图片名（去重、校验文件名；只收集名字不读内容）。
fn friend_moment_images(
    conn: &rusqlite::Connection,
    friend_id: &str,
) -> Result<Vec<String>, EngineError> {
    let mut stmt = conn
        .prepare("SELECT images FROM moments WHERE friend_id = ?1 AND deleted_at IS NULL")
        .map_err(|e| err(e.to_string()))?;
    let mut rows = stmt
        .query([friend_id])
        .map_err(|e| err(format!("导出查询失败 moments: {e}")))?;
    let mut seen = std::collections::HashSet::new();
    let mut names = Vec::new();
    while let Some(row) = rows
        .next()
        .map_err(|e| err(format!("导出行读取 moments: {e}")))?
    {
        let imgs: Option<String> = row.get(0).map_err(|e| err(e.to_string()))?;
        let Some(imgs) = imgs else { continue };
        let parsed: Vec<String> =
            serde_json::from_str(&imgs).map_err(|_| err("动态图片列表损坏，无法完整导出"))?;
        for name in parsed {
            if !crate::paths::safe_asset_name(&name) {
                return Err(err(format!("动态图片文件名非法，无法导出：{name}")));
            }
            if seen.insert(name.clone()) {
                names.push(name);
            }
        }
    }
    Ok(names)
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

/// 导出扫描出处标签（单朋友包 / 全量备份共用）。
fn scan_table_label(table: &str) -> &'static str {
    match table {
        "friends" => "人设与资料",
        "lorebook_entries" | "lorebook_triggers" => "世界书",
        "prompt_packs" => "专属提示词包",
        "conversations" | "messages" => "聊天记录",
        "memories" | "summaries" | "memory_raw" => "记忆",
        "moments" => "他的动态",
        "moment_comments" => "动态评论",
        "moment_likes" => "动态点赞",
        "providers" => "服务商配置",
        "settings" => "设置",
        "plugins" => "插件登记",
        "friend_groups" => "朋友分组",
        _ => "导出内容",
    }
}

/// 结构字段不扫：id/时间/角色等不可能含密钥形态，跳过省掉每行大半
/// RegexSet 调用；嵌套 JSON 同口径（persona 里名为 type 的字段带密钥
/// 属可忽略残留）。
fn is_structural_key(key: &str) -> bool {
    matches!(
        key,
        "id" | "created_at"
            | "updated_at"
            | "deleted_at"
            | "role"
            | "status"
            | "kind"
            | "type"
            | "mime_type"
    ) || key.ends_with("_id")
}

/// 递归扫一行 JSON（单朋友包 / 全量备份共用）：出处只在命中时格式化，
/// 干净字段零分配；报告达早停条件即标 truncated 并停。
fn scan_value(
    label: &str,
    key: Option<&str>,
    suffix: Option<&str>,
    value: &Value,
    report: &mut crate::export_scan::ExportScanReport,
) {
    if report.should_stop() {
        report.truncated = true;
        return;
    }
    match value {
        Value::String(text) => {
            // 头像 data URL / BLOB base64 不是文本泄漏面，跳过防误伤。
            if text.starts_with("data:image/") || text.starts_with("base64:") {
                return;
            }
            crate::export_scan::scan_field(
                crate::export_scan::ScanSource {
                    label,
                    key,
                    suffix,
                },
                text,
                report,
            );
        }
        Value::Array(items) => {
            for item in items {
                scan_value(label, key, suffix, item, report);
            }
        }
        Value::Object(map) => {
            for (k, child) in map {
                if !is_structural_key(k) {
                    scan_value(label, Some(k), suffix, child, report);
                }
            }
        }
        _ => {}
    }
}

/// 行 created_at（毫秒整数）→ 日期串作出处定位（UTC 日期，±1 天不影响
/// 定位到哪段记录）；拿不到/越界传 None。引擎无日期格式化工具，此处
/// 用 civil-from-days 算法（Howard Hinnant）零依赖换算。
fn scan_row_date_suffix(value: &Value) -> Option<String> {
    let ms = value.get("created_at")?.as_i64()?;
    if ms <= 0 {
        return None;
    }
    let days = ms.div_euclid(86_400_000);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    Some(format!("{y:04}-{m:02}-{d:02} 的记录"))
}

/// 导出前扫描单朋友包将要写出的文本（与导出同口径：同表、同软删过滤、
/// 先 scrub 结构化密钥键再扫自由文本形态）。只报告不删改；命中确认由
/// 前端抽屉完成，未确认时桥接层拒绝导出。include_files=false（纯 JSON）
/// 时不扫情绪状态文件（该格式不带文件）；动态图片为二进制不在扫描范围。
/// gate=true 为后端兜底门（首命中即停）；前端预扫传 false（全量报告）。
pub fn scan_friend_pack(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    friend_id: &str,
    sections: &FriendPackSections,
    include_files: bool,
    gate: bool,
) -> Result<crate::export_scan::ExportScanReport, EngineError> {
    let _ = friend_of(conn, friend_id)?;
    let mut report = if gate {
        crate::export_scan::ExportScanReport::gate()
    } else {
        crate::export_scan::ExportScanReport::default()
    };
    for table in friend_pack_tables(sections) {
        if report.should_stop() {
            report.truncated = true;
            break;
        }
        let sql = friend_table_sql(table)?;
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| err(format!("导出扫描查询失败 {table}: {e}")))?;
        let cols: Vec<String> = stmt.column_names().iter().map(|s| s.to_string()).collect();
        let mut rows = stmt
            .query([friend_id])
            .map_err(|e| err(format!("导出扫描查询失败 {table}: {e}")))?;
        while let Some(row) = rows
            .next()
            .map_err(|e| err(format!("导出扫描行读取失败 {table}: {e}")))?
        {
            let mut value = row_to_value(&cols, row)?;
            if let Some(deleted) = value.get("deleted_at") {
                if !matches!(deleted, Value::Null) {
                    continue;
                }
            }
            scrub_backup_row(table, &mut value);
            let suffix = scan_row_date_suffix(&value);
            scan_value(
                scan_table_label(table),
                None,
                suffix.as_deref(),
                &value,
                &mut report,
            );
            if report.should_stop() {
                report.truncated = true;
                break;
            }
        }
    }
    if sections.persona && include_files && !report.should_stop() {
        let emotion_name = format!("{}.json", crate::engine::emotion::safe_id(friend_id));
        let emotion_path = data_dir.join("emotions").join(emotion_name);
        if let Ok(text) = std::fs::read_to_string(&emotion_path) {
            crate::export_scan::scan_text("情绪状态", &text, &mut report);
        }
    }
    Ok(report)
}

/// 导出前扫描全量备份将要写出的文本（与 export_backup 同口径：同表集合
/// tables_for、同软删过滤 table_export_sql、逐行先 scrub 再扫；逐表流式
/// 读行不全量物化）。只拦手动导出：自动备份/快照直调 export_backup，
/// 不经此处、不受影响。不扫范围（明示残留）：插件文件目录、动态图片与
/// chat-bg 二进制、文件名本身；plugins 登记表文本仍扫。
/// gate=true 为后端兜底门（首命中即停）；前端预扫传 false。
pub fn scan_backup(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    sections: &BackupSections,
    gate: bool,
) -> Result<crate::export_scan::ExportScanReport, EngineError> {
    let mut report = if gate {
        crate::export_scan::ExportScanReport::gate()
    } else {
        crate::export_scan::ExportScanReport::default()
    };
    for table in tables_for(sections) {
        if report.should_stop() {
            report.truncated = true;
            break;
        }
        let sql = table_export_sql(conn, table)?;
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| err(format!("备份扫描查询失败 {table}: {e}")))?;
        let cols: Vec<String> = stmt.column_names().iter().map(|s| s.to_string()).collect();
        let mut rows = stmt
            .query([])
            .map_err(|e| err(format!("备份扫描查询失败 {table}: {e}")))?;
        while let Some(row) = rows
            .next()
            .map_err(|e| err(format!("备份扫描行读取失败 {table}: {e}")))?
        {
            let mut value = row_to_value(&cols, row)?;
            scrub_backup_row(table, &mut value);
            let suffix = scan_row_date_suffix(&value);
            scan_value(
                scan_table_label(table),
                None,
                suffix.as_deref(),
                &value,
                &mut report,
            );
            if report.should_stop() {
                report.truncated = true;
                break;
            }
        }
    }
    if sections.friends && !report.should_stop() {
        // 情绪状态文件随 friends 段进包（export_backup 同口径只带 .json）。
        if let Ok(rd) = std::fs::read_dir(data_dir.join("emotions")) {
            let mut paths: Vec<PathBuf> = rd
                .filter_map(|e| e.ok())
                .map(|e| e.path())
                .filter(|p| p.extension().map(|x| x == "json").unwrap_or(false))
                .collect();
            paths.sort();
            for path in paths {
                if report.should_stop() {
                    report.truncated = true;
                    break;
                }
                if let Ok(text) = std::fs::read_to_string(&path) {
                    crate::export_scan::scan_text("情绪状态", &text, &mut report);
                }
            }
        }
    }
    Ok(report)
}

/// 预计大小与构成（前端「文件名与预计大小实时算」）。
/// 流式计数：逐行序列化进计数汇量字节，不驻留全量行/JSON。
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
        let sql = friend_table_sql(table)?;
        let mut counter = CountingWriter {
            inner: std::io::sink(),
            written: 0,
        };
        let n = stream_query_json(
            conn,
            table,
            &sql,
            &[&friend_id as &dyn rusqlite::ToSql],
            false,
            true,
            &mut counter,
            &mut |_| Ok(()),
            &mut |_| {},
        )?;
        if n > 0 {
            size += counter.written as usize;
            counts.insert(table.to_string(), n as usize);
        }
    }
    // 动态图片随「他的动态」进包（只量文件大小，不读内容）
    if sections.moments {
        if let Ok(names) = friend_moment_images(conn, friend_id) {
            for name in names {
                // 图片名来自 DB：safe_join 防 ../ 穿越读任意文件进包。
                if let Some(p) = crate::paths::safe_join(&data_dir.join("moments"), &name) {
                    if let Ok(md) = std::fs::metadata(&p) {
                        size += md.len() as usize;
                    }
                }
            }
        }
    }
    Ok((size, counts))
}

/// 导出单朋友数据包（兼容入口，内部流式写进 Vec）。
/// json_only=true 输出通用 JSON（不再导入），否则 .xuyu zip（可再导入）。
/// 返回 (包字节, 文件名)。password 非空 → 整包加密（流式 v3）。
pub fn export_friend_pack(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    friend_id: &str,
    sections: &FriendPackSections,
    app_version: &str,
    password: Option<&str>,
    json_only: bool,
) -> Result<(Vec<u8>, String), EngineError> {
    let mut buf: Vec<u8> = Vec::new();
    let (file_name, _) = export_friend_pack_to_writer(
        conn,
        data_dir,
        friend_id,
        sections,
        app_version,
        password,
        json_only,
        &mut buf,
        None,
    )?;
    Ok((buf, file_name))
}

/// 流式导出单朋友数据包：逐表逐行、图片分块、manifest 最后一条（zip 模式）；
/// 加密走 XUYUENC3 分块流。返回 (文件名, 写出字节数)。
#[allow(clippy::too_many_arguments)]
pub fn export_friend_pack_to_writer<W: std::io::Write>(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    friend_id: &str,
    sections: &FriendPackSections,
    app_version: &str,
    password: Option<&str>,
    json_only: bool,
    writer: W,
    mut progress: Option<&mut dyn FnMut(&BackupProgress)>,
) -> Result<(String, u64), EngineError> {
    // JSON + 密码不得静默明文导出（旧实现忽略密码直接返回明文 JSON）。
    let password = password.filter(|p| !p.trim().is_empty());
    if json_only && password.is_some() {
        return Err(err(
            "纯 JSON 导出不支持加密：请改用 .xuyu 数据包加密，或清空密码后导出明文 JSON",
        ));
    }
    let friend_name = friend_of(conn, friend_id)?;
    let tables = friend_pack_tables(sections);

    // 预数行数 + 登记图片/情绪文件（校验在写出字节前完成）
    let mut counts: BTreeMap<String, u64> = BTreeMap::new();
    let mut rows_total: u64 = 0;
    for table in &tables {
        let n = count_friend_rows(conn, table, friend_id)?;
        rows_total += n;
        if n > 0 {
            counts.insert(table.to_string(), n);
        }
    }
    let mut image_entries: Vec<FileEntry> = Vec::new();
    if sections.moments && !json_only {
        for name in friend_moment_images(conn, friend_id)? {
            let path = crate::paths::safe_join(&data_dir.join("moments"), &name)
                .ok_or_else(|| err(format!("动态图片路径非法：{name}")))?;
            let meta = std::fs::symlink_metadata(&path)
                .map_err(|e| err(format!("动态图片缺失或读取失败（{name}）：{e}，导出已取消")))?;
            if meta.file_type().is_symlink() {
                return Err(err(format!("动态图片是符号链接，拒绝导出：{name}")));
            }
            if !meta.is_file() {
                return Err(err(format!("动态图片缺失或读取失败（{name}），导出已取消")));
            }
            image_entries.push(FileEntry {
                zip_name: format!("images/{name}"),
                path,
            });
        }
    }
    let emotion_entry: Option<FileEntry> = if sections.persona && !json_only {
        let emotion_name = format!("{}.json", crate::engine::emotion::safe_id(friend_id));
        let emotion_path = data_dir.join("emotions").join(&emotion_name);
        match std::fs::symlink_metadata(&emotion_path) {
            Ok(m) if m.is_file() && !m.file_type().is_symlink() => Some(FileEntry {
                zip_name: format!("emotions/{emotion_name}"),
                path: emotion_path,
            }),
            Ok(_) => return Err(err("情绪状态文件不合法，拒绝导出")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(err(format!("情绪状态读取失败：{e}"))),
        }
    } else {
        None
    };
    let image_files = image_entries.len() as u64;
    let files_total = image_files + emotion_entry.is_some() as u64;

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
        // 通用 JSON：单文件、明文（不加密——供外部阅读/迁移），逐表逐行流式写。
        // images/、emotions/ 文件不进纯 JSON（与旧版同口径）。
        let mut out = CountingWriter {
            inner: std::io::BufWriter::with_capacity(64 * 1024, writer),
            written: 0,
        };
        let write = |out: &mut dyn std::io::Write, bytes: &[u8]| {
            out.write_all(bytes)
                .map_err(|e| err(format!("备份写入失败: {e}")))
        };
        write(&mut out, b"{\"manifest\":")?;
        serde_json::to_writer(&mut out, &Value::Object(manifest))
            .map_err(|e| err(e.to_string()))?;
        let mut rows_done: u64 = 0;
        for table in &tables {
            write(&mut out, format!(",\"{table}\":").as_bytes())?;
            let sql = friend_table_sql(table)?;
            let base_rows = rows_done;
            let n = stream_query_json(
                conn,
                table,
                &sql,
                &[&friend_id as &dyn rusqlite::ToSql],
                false,
                true,
                &mut out,
                &mut |_| Ok(()),
                &mut |done_in_table| {
                    emit_progress(
                        &mut progress,
                        "table",
                        Some(table),
                        base_rows + done_in_table,
                        rows_total,
                        0,
                        files_total,
                        0,
                    );
                },
            )?;
            rows_done += n;
        }
        write(&mut out, b"}\n")?;
        out.flush().map_err(|e| err(format!("备份写入失败: {e}")))?;
        let bytes = out.written;
        emit_progress(
            &mut progress,
            "done",
            None,
            rows_done,
            rows_total,
            0,
            files_total,
            bytes,
        );
        return Ok((format!("{base_name}.json"), bytes));
    }

    // manifest 的 encrypted 必须与实际加密一致（空密码不声称已加密）。
    manifest.insert("encrypted".into(), json!(password.is_some()));
    let manifest_bytes =
        serde_json::to_vec(&Value::Object(manifest)).map_err(|e| err(e.to_string()))?;

    // zip 流（可选外层加密流）：内部闭包对任意 writer 写同一套条目。
    let write_zip = |w: &mut dyn std::io::Write,
                     progress: &mut Option<&mut dyn FnMut(&BackupProgress)>|
     -> Result<u64, EngineError> {
        let mut zip = ZipStreamWriter::new(std::io::BufWriter::with_capacity(64 * 1024, w));
        let mut rows_done: u64 = 0;
        for table in &tables {
            let sql = friend_table_sql(table)?;
            let base_rows = rows_done;
            let base_bytes = zip.bytes_written();
            let mut n: u64 = 0;
            zip.write_entry(&format!("{table}.json"), 8, &mut |sink| {
                n = stream_query_json(
                    conn,
                    table,
                    &sql,
                    &[&friend_id as &dyn rusqlite::ToSql],
                    false,
                    true,
                    sink,
                    &mut |_| Ok(()),
                    &mut |done_in_table| {
                        emit_progress(
                            progress,
                            "table",
                            Some(table),
                            base_rows + done_in_table,
                            rows_total,
                            0,
                            files_total,
                            base_bytes,
                        );
                    },
                )?;
                Ok(())
            })?;
            rows_done += n;
        }
        let mut files_done: u64 = 0;
        for entry in image_entries.iter().chain(emotion_entry.iter()) {
            let method = entry_method(&entry.zip_name);
            zip.write_entry(&entry.zip_name, method, &mut |sink| {
                stream_file_into(entry, sink)
            })?;
            files_done += 1;
            emit_progress(
                progress,
                "file",
                None,
                rows_done,
                rows_total,
                files_done,
                files_total,
                zip.bytes_written(),
            );
        }
        zip.write_entry("manifest.json", 8, &mut |sink| {
            sink.write_all(&manifest_bytes)
                .map_err(|e| err(format!("备份写入失败: {e}")))
        })?;
        let (mut buf_writer, bytes) = zip.finish()?;
        buf_writer
            .flush()
            .map_err(|e| err(format!("备份写入失败: {e}")))?;
        emit_progress(
            progress,
            "done",
            None,
            rows_done,
            rows_total,
            files_done,
            files_total,
            bytes,
        );
        Ok(bytes)
    };

    let bytes = match password {
        Some(pwd) => {
            let mut enc = EncryptWriter::new(writer, pwd)?;
            write_zip(&mut enc, &mut progress)?;
            let (_inner, cipher_bytes) = enc.finish()?;
            cipher_bytes
        }
        None => {
            let mut w = writer;
            write_zip(&mut w, &mut progress)?
        }
    };
    Ok((format!("{base_name}.xuyu"), bytes))
}

/// 解析后的单朋友包（通用 JSON 与 .xuyu zip 统一形态）。
struct ParsedFriendPack {
    manifest: Value,
    tables_rows: Vec<(String, Vec<Value>)>,
    image_files: Vec<(String, Vec<u8>)>,
    emotion_files: Vec<(String, Vec<u8>)>,
}

/// 统一解析单朋友包。通用 JSON 的 format 在 manifest 内（root.manifest.format），
/// 旧预览误查 root.format 导致 JSON 包预览必失败；此处与导入共用同一解析，口径一致。
fn parse_friend_pack(bytes: &[u8]) -> Result<ParsedFriendPack, EngineError> {
    if bytes.len() > 512 * 1024 * 1024 {
        return Err(err("数据包过大"));
    }
    let looks_json = bytes
        .iter()
        .find(|b| !b.is_ascii_whitespace())
        .map(|b| *b == b'{')
        .unwrap_or(false);
    if looks_json {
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
                        match value.as_array() {
                            Some(rows) => tables_rows.push((key.clone(), rows.clone())),
                            None => {
                                return Err(err(format!("数据包 {key} 不是行数组，整包已拒绝")));
                            }
                        }
                    }
                    return Ok(ParsedFriendPack {
                        manifest,
                        tables_rows,
                        image_files: Vec::new(),
                        emotion_files: Vec::new(),
                    });
                }
            }
        }
    }
    let entries =
        crate::plugin::read_zip_entries_with_limits(bytes, &crate::plugin::BACKUP_ZIP_LIMITS)?;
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
    match manifest.get("formatVersion").and_then(|v| v.as_i64()) {
        Some(v) if (0..=FRIEND_PACK_FORMAT_VERSION).contains(&v) => {}
        _ => return Err(err("数据包 formatVersion 非法或过新，整包已拒绝")),
    }
    let mut tables_rows = Vec::new();
    let mut image_files = Vec::new();
    let mut emotion_files = Vec::new();
    for (name, data) in &entries {
        if name == "manifest.json" {
            continue;
        }
        // images/、emotions/ 优先于 .json 后缀判断，避免文件被误认成表。
        if let Some(rest) = name.strip_prefix("images/") {
            image_files.push((rest.to_string(), data.clone()));
        } else if let Some(rest) = name.strip_prefix("emotions/") {
            emotion_files.push((rest.to_string(), data.clone()));
        } else if let Some(table) = name.strip_suffix(".json") {
            if table.contains('/') {
                return Err(err(format!("数据包含未知文件：{name}，整包已拒绝")));
            }
            let rows: Vec<Value> = serde_json::from_slice(data)
                .map_err(|e| err(format!("{table}.json 解析失败，已中止导入: {e}")))?;
            tables_rows.push((table.to_string(), rows));
        } else {
            return Err(err(format!("数据包含未知文件：{name}，整包已拒绝")));
        }
    }
    Ok(ParsedFriendPack {
        manifest,
        tables_rows,
        image_files,
        emotion_files,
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
    if let Some(v) = manifest.get("formatVersion") {
        match v.as_i64() {
            Some(n) if (0..=FRIEND_PACK_FORMAT_VERSION).contains(&n) => {}
            _ => return Err(err("数据包 formatVersion 非法或过新，整包已拒绝")),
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
        None => manifest_fid.ok_or_else(|| err("数据包缺少 friendId，无法校验归属，整包已拒绝"))?,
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
                // kind 与 actor 必须一致：kind=me 时 actor 须空，kind=friend 时须为该朋友。
                let kind = obj
                    .get("author_kind")
                    .or_else(|| obj.get("liker_kind"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("me");
                let kind_ok = match kind {
                    "me" => actor.is_none(),
                    "friend" => actor == Some(friend_id.as_str()),
                    _ => false,
                };
                if !kind_ok {
                    return Err(err(format!(
                        "单朋友数据包 {table} 作者类型与归属不一致，整包已拒绝"
                    )));
                }
            } else if obj.get("friend_id").and_then(|v| v.as_str()) != Some(friend_id.as_str()) {
                return Err(err(format!(
                    "单朋友数据包 {table} 含不属于该朋友的行，整包已拒绝、现有数据未改动"
                )));
            }
            if table == "moments"
                && obj.get("author_type").and_then(|v| v.as_str()) != Some("friend")
            {
                return Err(err("单朋友数据包动态作者类型非法，整包已拒绝"));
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
                        if let Some(conv_id) = row.get("conversation_id").and_then(|v| v.as_str()) {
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
    pack.tables_rows
        .sort_by_key(|(t, _)| order.iter().position(|x| x == t).unwrap_or(usize::MAX));

    let snapshot = take_snapshot(conn, data_dir, app_version)?;
    let mut imported = BTreeMap::new();

    conn.execute("BEGIN IMMEDIATE", [])
        .map_err(|e| err(e.to_string()))?;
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
            if let Err(e) = conn.execute("COMMIT", []) {
                let _ = conn.execute("ROLLBACK", []);
                return Err(err(format!("导入提交失败已回滚（快照可恢复）：{e}")));
            }
        }
        Err(e) => {
            let _ = conn.execute("ROLLBACK", []);
            return Err(err(format!("导入失败已回滚（快照可恢复）：{e}")));
        }
    }

    // 图片只允许包内动态实际引用的扁平安全文件名（孤儿/子路径文件不落盘）。
    let referenced: std::collections::HashSet<String> = pack
        .tables_rows
        .iter()
        .find(|(t, _)| t == "moments")
        .map(|(_, rows)| {
            rows.iter()
                .filter_map(|r| r.get("images").and_then(|v| v.as_str()))
                .filter_map(|imgs| serde_json::from_str::<Vec<String>>(imgs).ok())
                .flatten()
                .collect()
        })
        .unwrap_or_default();
    let mut file_errors: Vec<String> = Vec::new();
    for (name, data) in &pack.image_files {
        let lower = name.to_ascii_lowercase();
        if crate::paths::safe_asset_name(name)
            && referenced.contains(name)
            && [".jpg", ".jpeg", ".png", ".webp", ".gif", ".img"]
                .iter()
                .any(|e| lower.ends_with(e))
            && image_magic_ok(name, data)
        {
            write_entry_file(&data_dir.join("moments"), name, data, &mut file_errors);
        } else {
            file_errors.push(format!("{name}: 非包内动态引用的图片或类型不允许，已跳过"));
        }
    }
    // 情绪文件只允许该朋友自己的那一份。
    let expect_emotion = format!("{}.json", crate::engine::emotion::safe_id(&friend_id));
    for (name, data) in &pack.emotion_files {
        if name == &expect_emotion
            && data.len() <= 1024 * 1024
            && serde_json::from_slice::<Value>(data).is_ok()
        {
            write_entry_file(&data_dir.join("emotions"), name, data, &mut file_errors);
        } else {
            file_errors.push(format!("{name}: 非该朋友的情绪文件，已跳过"));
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

#[cfg(test)]
mod kdf_tests {
    use super::*;

    /// 按 v1 旧格式规范手工构造 fixture（固定 salt/nonce），
    /// 证明旧备份在新代码下仍可解密（向后兼容）。
    fn legacy_v1_blob(plain: &[u8], password: &str) -> Vec<u8> {
        use aes_gcm::aead::{Aead, KeyInit};
        use aes_gcm::{Aes256Gcm, Nonce};
        let salt = [7u8; 16];
        let nonce_bytes = [9u8; 12];
        let key = derive_key_v1(password, &salt);
        let cipher = Aes256Gcm::new_from_slice(&key).unwrap();
        let ct = cipher
            .encrypt(Nonce::from_slice(&nonce_bytes), plain)
            .unwrap();
        let mut out = Vec::new();
        out.extend_from_slice(b"XUYUENC1");
        out.extend_from_slice(&salt);
        out.extend_from_slice(&nonce_bytes);
        out.extend_from_slice(&ct);
        out
    }

    #[test]
    fn pbkdf2_hmac_sha256_known_vector() {
        // RFC 8018 测试向量：password/salt，1 轮，dkLen=32。
        let dk = derive_key_pbkdf2("password", b"salt", 1);
        assert_eq!(
            dk.iter().map(|b| format!("{b:02x}")).collect::<String>(),
            "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"
        );
        // 4096 轮向量。
        let dk = derive_key_pbkdf2("password", b"salt", 4096);
        assert_eq!(
            dk.iter().map(|b| format!("{b:02x}")).collect::<String>(),
            "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a"
        );
    }

    /// 压测 B8 zip64：阈值调小模拟 >4GB 条目——写出 ZIP64 EOCD/extra/
    /// 8 字节 descriptor，自家导入器可读回；小包保持 zip32 无 zip64 标记
    /// （旧版应用仍可读）。
    #[test]
    fn zip64_stream_writer_roundtrip_and_small_pack_stays_zip32() {
        let data = vec![b'x'; 5000];
        let mut zip = ZipStreamWriter::new(Vec::new());
        zip.zip64_threshold = 1024;
        zip.write_entry("messages.json", 0, &mut |sink| {
            sink.write_all(&data)
                .map_err(|e| err(format!("备份写入失败: {e}")))
        })
        .unwrap();
        zip.write_entry("manifest.json", 0, &mut |sink| {
            sink.write_all(b"{}")
                .map_err(|e| err(format!("备份写入失败: {e}")))
        })
        .unwrap();
        let (bytes, _) = zip.finish().unwrap();
        assert!(
            bytes.windows(4).any(|w| w == [0x50, 0x4b, 0x06, 0x06]),
            "超限包必须含 ZIP64 EOCD"
        );
        assert!(
            bytes.windows(4).any(|w| w == [0x50, 0x4b, 0x06, 0x07]),
            "超限包必须含 ZIP64 locator"
        );
        let entries = crate::plugin::read_zip_entries_with_limits(
            &bytes,
            &crate::plugin::BACKUP_ZIP_LIMITS,
        )
        .unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].0, "messages.json");
        assert_eq!(entries[0].1, data, "zip64 条目内容往返一致");
        assert_eq!(entries[1].1, b"{}");

        // 小包：无 zip64 标记，旧格式不变。
        let mut zip = ZipStreamWriter::new(Vec::new());
        zip.write_entry("a.txt", 0, &mut |sink| {
            sink.write_all(b"hello")
                .map_err(|e| err(format!("备份写入失败: {e}")))
        })
        .unwrap();
        let (bytes, _) = zip.finish().unwrap();
        assert!(
            !bytes.windows(4).any(|w| w == [0x50, 0x4b, 0x06, 0x06]),
            "小包不得带 ZIP64 EOCD（旧版兼容）"
        );
        let entries = crate::plugin::read_zip_entries(&bytes).unwrap();
        assert_eq!(entries[0].1, b"hello");
    }

    #[test]
    fn legacy_v1_backup_still_decrypts() {
        let blob = legacy_v1_blob("旧备份内容".as_bytes(), "old-pass");
        assert!(is_encrypted(&blob));
        assert_eq!(
            decrypt_blob(&blob, "old-pass").unwrap(),
            "旧备份内容".as_bytes()
        );
        assert!(
            decrypt_blob(&blob, "wrong-pass").is_err(),
            "旧包错密码必须拒绝"
        );
        // open_pack_with_password 入口同样兼容旧包。
        assert_eq!(
            open_pack_with_password(&blob, Some("old-pass")).unwrap(),
            "旧备份内容".as_bytes()
        );
    }

    #[test]
    fn v2_roundtrip_wrong_password_and_tamper_rejected() {
        // 测试用低迭代降速（格式/路径与生产一致，迭代数走头部字段）。
        let blob = encrypt_blob_with_iterations(b"hello backup", "s3cret", 10_000).unwrap();
        assert!(blob.starts_with(b"XUYUENC2"), "新写必须是 v2 格式");
        assert_eq!(blob[8], KDF_ID_PBKDF2_SHA256);
        assert_eq!(u32::from_le_bytes(blob[9..13].try_into().unwrap()), 10_000);
        assert!(is_encrypted(&blob));
        assert_eq!(decrypt_blob(&blob, "s3cret").unwrap(), b"hello backup");
        assert!(decrypt_blob(&blob, "wrong").is_err(), "错密码必须拒绝");

        // 篡改密文一位 → GCM 校验失败。
        let mut tampered = blob.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 1;
        assert!(
            decrypt_blob(&tampered, "s3cret").is_err(),
            "篡改密文必须拒绝"
        );

        // 篡改迭代数（降成本攻击）→ 头部 AAD 不符，拒绝。
        let mut downgraded = blob.clone();
        downgraded[9..13].copy_from_slice(&10_001u32.to_le_bytes());
        assert!(
            decrypt_blob(&downgraded, "s3cret").is_err(),
            "篡改 KDF 迭代数必须拒绝"
        );

        // 篡改 salt → 拒绝。
        let mut salt_tampered = blob.clone();
        salt_tampered[13] ^= 1;
        assert!(decrypt_blob(&salt_tampered, "s3cret").is_err());

        // 未知 kdf_id → 明确报错不猜。
        let mut future = blob.clone();
        future[8] = 99;
        let e = decrypt_blob(&future, "s3cret").unwrap_err();
        assert!(e.to_string().contains("KDF"), "未知 kdf 应明示: {e}");

        // 迭代数越界（过低/天文数字 DoS）→ 派生前直接拒绝。
        for bad in [1u32, u32::MAX] {
            let mut crafted = blob.clone();
            crafted[9..13].copy_from_slice(&bad.to_le_bytes());
            assert!(
                decrypt_blob(&crafted, "s3cret").is_err(),
                "迭代数 {bad} 必须拒绝"
            );
        }
    }

    #[test]
    fn production_encrypt_writes_v2_with_600k_iterations() {
        let blob = encrypt_blob(b"prod", "pw").unwrap();
        assert!(blob.starts_with(b"XUYUENC2"));
        assert_eq!(
            u32::from_le_bytes(blob[9..13].try_into().unwrap()),
            ENC_KDF_ITERATIONS_V2
        );
        assert_eq!(ENC_KDF_ITERATIONS_V2, 600_000);
        assert_eq!(decrypt_blob(&blob, "pw").unwrap(), b"prod");
    }
}
