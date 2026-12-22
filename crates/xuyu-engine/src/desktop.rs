//! T3A 桌面互通转换层（M4）：桌面版絮语数据包 ↔ 移动数据。
//!
//! 桌面数据布局（只读参考桌面仓库 store/paths.rs）：
//!   characters/<id>/config.yaml   —— CharacterConfig（camelCase，serde_yaml）
//!   messages/<id>.json            —— RawMessage[] {id,r,c,ts,use,lr}
//!   memory/<id>/**.json           —— NMAFC 记忆（SessionMemory{persona,raw,sum,mem,index}
//!                                    落 persona.json/text/raw.json/text/compressed.json；
//!                                    兼容旧名 core.json/session.json，按内容识别收集）
//!   moments.json                  —— MomentEntry[]（images=dataUrl[]）
//!   global/models.yaml            —— ProviderConfig{name,baseUrl,apiKey,models,supportsCache}
//!                                    + DefaultModel{provider,model,temperature,maxTokens}
//!
//! 硬规则（05 T3A）：
//!   * 双向转换，桌面仓库零改动；
//!   * NMAFC 记忆不丢：Entry 全字段映射（layer/weight/importance/use_count/last_turn/
//!     src_ids/category/state/tau 等入列 + meta，往返可还原）；
//!   * apiKey 互通导入时丢弃（丢字段清单），恢复后重填；
//!   * 复用备份的快照 / merge / overwrite 机制。

use std::collections::BTreeMap;

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::backup::{self, ImportMode, ImportReport};
use crate::error::EngineError;

fn err(msg: impl Into<String>) -> EngineError {
    EngineError::InvalidInput(msg.into())
}

// ---------------------------------------------------------------------------
// 桌面数据结构（字段与桌面仓库逐一对齐；camelCase）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CharacterConfig {
    pub id: String,
    pub name: String,
    pub avatar: String,
    pub persona: String,
    pub traits: Vec<String>,
    pub prompt_packs: Vec<String>,
    pub catchphrase: Option<String>,
    pub provider: String,
    pub model: String,
    pub api_key: Option<String>,
    pub base_url: Option<String>,
    pub temperature: f64,
    pub max_tokens: u64,
    pub tts_enabled: bool,
    pub tts_voice: String,
    pub tts_voice_name: String,
    pub tts_rate: Option<i32>,
    pub tts_model: Option<String>,
    pub tts_voice_design_prompt: Option<String>,
    pub tts_clone_audio_name: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RawMessage {
    #[serde(default)]
    pub id: i64,
    #[serde(default)]
    pub r: String,
    #[serde(default)]
    pub c: String,
    #[serde(default)]
    pub ts: i64,
    #[serde(rename = "use", default)]
    pub uses: u32,
    #[serde(default)]
    pub lr: i64,
}

/// NMAFC 条目（sum/mem 共用；字段与桌面 engine/memory/mod.rs Entry 一一对应）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Entry {
    #[serde(default)]
    pub c: String,
    #[serde(default)]
    pub cat: String,
    #[serde(default)]
    pub from: i64,
    #[serde(default)]
    pub to: i64,
    #[serde(default)]
    pub src_ids: Vec<i64>,
    #[serde(default)]
    pub seq: usize,
    #[serde(default)]
    pub ts: i64,
    #[serde(default = "one_f")]
    pub w: f64,
    #[serde(default)]
    pub k: u32,
    #[serde(default)]
    pub tau: u8,
    #[serde(default)]
    pub layer: String,
    #[serde(default)]
    pub lr: i64,
    #[serde(default = "five_i")]
    pub imp: i32,
    #[serde(default)]
    pub lu: i64,
    #[serde(default)]
    pub state: String,
}

fn one_f() -> f64 {
    1.0
}
fn five_i() -> i32 {
    5
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MomentEntry {
    pub id: String,
    pub author_name: String,
    pub author_avatar: String,
    pub content: String,
    pub images: Vec<String>,
    pub created_at: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ProviderConfig {
    #[serde(default)]
    pub name: String,
    #[serde(rename = "baseUrl", default)]
    pub base_url: String,
    #[serde(rename = "apiKey", default)]
    pub api_key: String,
    #[serde(default)]
    pub models: Vec<String>,
    #[serde(rename = "supportsCache", default)]
    pub supports_cache: bool,
}

// ---------------------------------------------------------------------------
// 解析
// ---------------------------------------------------------------------------

/// 丢字段清单（报告素材）：互通导入时明确丢弃、需重填/不迁移的字段。
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DroppedFields {
    /// CharacterConfig.apiKey / ProviderConfig.apiKey 丢弃数量
    pub api_keys: usize,
    /// 桌面插件状态、日志、会话外观等不迁字段说明
    pub others: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct DesktopBundle {
    pub characters: Vec<CharacterConfig>,
    pub messages: BTreeMap<String, Vec<RawMessage>>,
    /// 每角色 NMAFC 记忆：sum + mem 两桶（顺序保留）
    pub memories: BTreeMap<String, Vec<Entry>>,
    pub memory_persona: BTreeMap<String, String>,
    pub moments: Vec<MomentEntry>,
    pub providers: Vec<ProviderConfig>,
    pub default_model: Option<Value>,
    pub dropped: DroppedFields,
}

fn looks_like_entry(v: &Value) -> bool {
    v.get("c").is_some() && (v.get("imp").is_some() || v.get("tau").is_some() || v.get("cat").is_some() || v.get("w").is_some())
}

/// 从任意记忆 JSON 内容收集 Entry（数组 / {sum,mem} 对象 / {entries} 包装，文件名无关——
/// 同时兼容 text/*、core.json、session.json 命名，NMAFC 全层不丢）。
fn collect_entries(content: &str, out: &mut Vec<Entry>) {
    let Ok(value) = serde_json::from_str::<Value>(content) else {
        // 真 YAML 条目列表兜底
        if let Ok(list) = serde_yaml::from_str::<Vec<Entry>>(content) {
            out.extend(list);
        }
        return;
    };
    match value {
        Value::Array(items) => {
            for item in items {
                if looks_like_entry(&item) {
                    if let Ok(e) = serde_json::from_value::<Entry>(item) {
                        out.push(e);
                    }
                }
            }
        }
        Value::Object(map) => {
            for key in ["sum", "mem", "entries", "core", "session"] {
                if let Some(Value::Array(items)) = map.get(key) {
                    for item in items {
                        if looks_like_entry(item) || key == "sum" || key == "mem" {
                            if let Ok(e) = serde_json::from_value::<Entry>(item.clone()) {
                                out.push(e);
                            }
                        }
                    }
                }
            }
        }
        _ => {}
    }
}

fn parse_yaml_or_json<T: serde::de::DeserializeOwned>(name: &str, content: &str) -> Result<T, EngineError> {
    if name.ends_with(".yaml") || name.ends_with(".yml") {
        serde_yaml::from_str(content).map_err(|e| err(format!("{name} 解析失败: {e}")))
    } else {
        serde_json::from_str(content).map_err(|e| err(format!("{name} 解析失败: {e}")))
    }
}

/// 桌面 id 校验：进 DB 主键与路径拼接，拒绝分隔符/控制字符/过长。
fn valid_desktop_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id != "."
        && id != ".."
        && !id.chars().any(|c| c.is_control() || matches!(c, '/' | '\\' | ':'))
}

fn safe_segment(id: &str) -> String {
    let cleaned: String = id.chars().map(|c| {
        if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }
    }).collect();
    if cleaned.is_empty() { "unknown".to_string() } else { cleaned }
}

/// 解析桌面数据包（zip：目录结构与桌面数据目录一致）。
pub fn parse_desktop_zip(bytes: &[u8]) -> Result<DesktopBundle, EngineError> {
    let entries =
        crate::plugin::read_zip_entries_with_limits(bytes, &crate::plugin::BACKUP_ZIP_LIMITS)?;
    for (name, _) in &entries {
        if name.starts_with('/')
            || name.contains('\\')
            || name.chars().any(|c| c.is_control())
            || name.split('/').any(|seg| seg.is_empty() || seg == "." || seg == "..")
        {
            return Err(err(format!("桌面数据包含非法路径：{name}，整包已拒绝")));
        }
    }
    let mut bundle = DesktopBundle::default();

    let find_prefix = |prefix: &str| -> Vec<(String, Vec<u8>)> {
        entries
            .iter()
            .filter(|(n, _)| n.starts_with(prefix))
            .cloned()
            .collect()
    };

    // characters/<id>/config.yaml
    for (name, data) in find_prefix("characters/") {
        if !name.ends_with("config.yaml") && !name.ends_with("config.json") {
            continue;
        }
        if data.len() > 2 * 1024 * 1024 {
            bundle.dropped.others.push(format!("角色配置过大已跳过：{name}"));
            continue;
        }
        let content = String::from_utf8_lossy(&data);
        let Ok(mut cfg) = parse_yaml_or_json::<CharacterConfig>(&name, &content) else {
            bundle.dropped.others.push(format!("角色配置解析失败已跳过：{name}"));
            continue;
        };
        if cfg.id.is_empty() {
            cfg.id = name
                .trim_start_matches("characters/")
                .split('/')
                .next()
                .unwrap_or("desktop")
                .to_string();
        }
        if !valid_desktop_id(&cfg.id)
            || cfg.name.trim().is_empty()
            || cfg.name.chars().count() > 100
            || cfg.persona.len() > 1024 * 1024
            || cfg.avatar.len() > 8 * 1024 * 1024
            || cfg.avatar.starts_with("data:image/svg")
        {
            bundle.dropped.others.push(format!("角色配置字段非法已跳过：{name}"));
            continue;
        }
        if bundle.characters.iter().any(|c| c.id == cfg.id) {
            bundle.dropped.others.push(format!("角色 id 重复已跳过后一份：{}", cfg.id));
            continue;
        }
        if cfg.api_key.is_some() {
            bundle.dropped.api_keys += 1;
            cfg.api_key = None; // apiKey 互通导入时丢弃
        }
        // extra 是 flatten 捕获的未知字段：递归剔除敏感键，防 api_key 变体落库随备份外泄。
        let extra_json = serde_json::to_string(&cfg.extra).unwrap_or_else(|_| "{}".into());
        let scrubbed = backup::scrub_secret_keys_json(&extra_json);
        cfg.extra = serde_json::from_str(&scrubbed).unwrap_or_default();
        cfg.traits.truncate(50);
        cfg.prompt_packs.truncate(50);
        bundle.characters.push(cfg);
    }

    // messages/<id>.json
    for (name, data) in find_prefix("messages/") {
        let Some(stem) = name.strip_prefix("messages/") else { continue };
        let Some(stem) = stem.strip_suffix(".json") else { continue };
        if !valid_desktop_id(stem) || stem.contains('/') {
            bundle.dropped.others.push(format!("消息文件名非法已跳过：{name}"));
            continue;
        }
        let content = String::from_utf8_lossy(&data);
        match serde_json::from_str::<Vec<RawMessage>>(&content) {
            Ok(mut list) => {
                list.truncate(200_000);
                list.retain(|m| m.c.len() <= 200_000);
                bundle.messages.insert(stem.to_string(), list);
            }
            Err(_) => bundle.dropped.others.push(format!("消息文件解析失败已跳过：{name}")),
        }
    }

    // memory/<id>/**（NMAFC：sum+mem 桶 + persona）
    for (name, data) in find_prefix("memory/") {
        let Some(rest) = name.strip_prefix("memory/") else { continue };
        let mut parts = rest.splitn(2, '/');
        let Some(char_id) = parts.next() else { continue };
        let Some(file) = parts.next() else { continue };
        if !valid_desktop_id(char_id) || file.contains("..") {
            continue;
        }
        let content = String::from_utf8_lossy(&data);
        if file.contains("persona") {
            if let Ok(v) = serde_json::from_str::<Value>(&content) {
                if let Some(p) = v.get("persona").and_then(|x| x.as_str()) {
                    bundle.memory_persona.insert(char_id.to_string(), p.to_string());
                }
            }
            continue;
        }
        let bucket = bundle.memories.entry(char_id.to_string()).or_default();
        if file.contains("raw") {
            if let Ok(list) = serde_json::from_str::<Vec<RawMessage>>(&content) {
                bundle.messages.entry(char_id.to_string()).or_default().extend(list);
                continue;
            }
        }
        collect_entries(&content, bucket);
    }

    // moments.json（images=dataUrl[]，导入时落盘换文件引用）
    if let Some((_, data)) = entries.iter().find(|(n, _)| n.ends_with("moments.json") || n == &"moments.json".to_string()) {
        match serde_json::from_str::<Vec<MomentEntry>>(&String::from_utf8_lossy(data)) {
            Ok(mut list) => {
                list.truncate(50_000);
                let mut seen = std::collections::HashSet::new();
                list.retain(|m| {
                    m.content.len() <= 20_000
                        && m.images.len() <= 20
                        && (m.id.is_empty() || (valid_desktop_id(&m.id) && seen.insert(m.id.clone())))
                });
                bundle.moments = list;
            }
            Err(_) => bundle.dropped.others.push("moments.json 解析失败，动态未导入".to_string()),
        }
    }

    // global/models.yaml（apiKey 丢弃）
    for (name, data) in find_prefix("global/") {
        if !name.ends_with("models.yaml") && !name.ends_with("models.yml") {
            continue;
        }
        if data.len() > 1024 * 1024 {
            bundle.dropped.others.push("models.yaml 过大已跳过".to_string());
            continue;
        }
        let content = String::from_utf8_lossy(&data);
        if let Ok(v) = serde_yaml::from_str::<Value>(&content) {
            if let Some(list) = v.get("providers").and_then(|x| x.as_array()) {
                for item in list.iter().take(100) {
                    if let Ok(mut p) = serde_json::from_value::<ProviderConfig>(item.clone()) {
                        if !p.api_key.is_empty() {
                            bundle.dropped.api_keys += 1;
                            p.api_key = String::new();
                        }
                        let slug = p.name.to_lowercase().replace(' ', "-");
                        let base_ok = {
                            let schemed = crate::providers::ensure_scheme(&p.base_url, true);
                            crate::providers::check_base_url(&schemed, true).is_ok()
                        };
                        if p.name.trim().is_empty()
                            || p.name.chars().count() > 100
                            || !base_ok
                            || bundle.providers.iter().any(|x| {
                                x.name.to_lowercase().replace(' ', "-") == slug
                            })
                        {
                            bundle.dropped.others.push(format!(
                                "服务商配置非法或重名已跳过：{}",
                                p.name
                            ));
                            continue;
                        }
                        p.models.truncate(500);
                        bundle.providers.push(p);
                    }
                }
            }
            if let Some(d) = v.get("default").cloned() {
                bundle.default_model = Some(d);
            }
        }
    }

    bundle.dropped.others.push("桌面插件状态、日志、窗口与外观设置不迁移".to_string());
    bundle.dropped.others.push("表情贴纸（emotions/）随「动态图片」之外单独保留在桌面，暂不迁移".to_string());
    Ok(bundle)
}

// ---------------------------------------------------------------------------
// 时间与角色映射
// ---------------------------------------------------------------------------

/// 桌面时间戳单位宽容：>1e12 视为毫秒，否则按秒放大。
fn to_ms(ts: i64) -> i64 {
    if ts.abs() > 1_000_000_000_000 {
        ts
    } else {
        ts.saturating_mul(1000)
    }
}

/// 精确解析 RFC3339 → 毫秒（UTC；支持 Z / ±hh:mm 偏移）。
fn parse_rfc3339_ms(s: &str) -> i64 {
    let s = s.trim();
    if s.len() < 19 {
        return crate::time::now_ms();
    }
    // 导入文件的时间戳不可信：按字节切片前先验字符边界，含多字节字符不得 panic。
    let Some(date_part) = s.get(0..10) else {
        return crate::time::now_ms();
    };
    let mut parts = date_part.split('-').filter_map(|x| x.parse::<i64>().ok());
    let (Some(y), Some(m), Some(d)) = (parts.next(), parts.next(), parts.next()) else {
        return crate::time::now_ms();
    };
    let Some(time_part) = s.get(11..19) else {
        return crate::time::now_ms();
    };
    let mut tparts = time_part.split(':').filter_map(|x| x.parse::<i64>().ok());
    let (Some(h), Some(mi), Some(sec)) = (tparts.next(), tparts.next(), tparts.next()) else {
        return crate::time::now_ms();
    };
    let mut offset_min = 0i64;
    let tail = s.get(19..).unwrap_or("");
    if let Some(rest) = tail.strip_prefix('Z') {
        let _ = rest;
    } else if tail.starts_with('+') || tail.starts_with('-') {
        let sign = if tail.starts_with('-') { -1 } else { 1 };
        let nums: Vec<i64> = tail[1..].split(':').filter_map(|x| x.parse().ok()).collect(); // tail[0] 为 ASCII +/-，边界安全
        if let Some(oh) = nums.first() {
            offset_min = sign * (oh * 60 + nums.get(1).copied().unwrap_or(0));
        }
    }
    let days = days_from_civil(y, m, d);
    days.saturating_mul(86_400)
        .saturating_add(h.saturating_mul(3600))
        .saturating_add(mi.saturating_mul(60))
        .saturating_add(sec)
        .saturating_sub(offset_min.saturating_mul(60))
        .saturating_mul(1000)
}

/// Hinnant civil 历法换算（精确）。
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// 毫秒 → RFC3339（UTC，精确）。
fn chrono_like_rfc3339(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let ms_rem = ms.rem_euclid(1000);
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{ms_rem:03}Z",
        sod / 3600,
        (sod % 3600) / 60,
        sod % 60
    )
}

fn role_of(r: &str) -> &'static str {
    match r.trim().to_ascii_lowercase().as_str() {
        "user" | "u" | "human" => "user",
        "assistant" | "a" | "bot" | "ai" => "assistant",
        _ => "system",
    }
}

/// 桌面 layer/tau → 移动 memories.layer（0=CoreAnchor 1=ActiveContext 2=EphemeralState）。
fn layer_of(tau: u8, layer: &str) -> i64 {
    match layer {
        "CoreAnchor" => 0,
        "EphemeralState" => 2,
        "ActiveContext" => 1,
        _ => match tau {
            0 => 0,
            2 => 2,
            _ => 1,
        },
    }
}

// ---------------------------------------------------------------------------
// 导入（复用备份快照/事务/文件恢复机制）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPreview {
    pub character_count: usize,
    pub message_count: usize,
    pub memory_count: usize,
    pub moment_count: usize,
    pub provider_count: usize,
    pub dropped: DroppedFields,
    pub has_default_model: bool,
}

pub fn preview_desktop(bytes: &[u8]) -> Result<DesktopPreview, EngineError> {
    let bundle = parse_desktop_zip(bytes)?;
    let message_count: usize = bundle.messages.values().map(|v| v.len()).sum();
    let memory_count: usize = bundle.memories.values().map(|v| v.len()).sum();
    Ok(DesktopPreview {
        character_count: bundle.characters.len(),
        message_count,
        memory_count,
        moment_count: bundle.moments.len(),
        provider_count: bundle.providers.len(),
        dropped: bundle.dropped.clone(),
        has_default_model: bundle.default_model.is_some(),
    })
}

fn json_str(v: &Value) -> String {
    v.to_string()
}

/// 导入前碰撞预检：包内 id 若本地已属其他朋友（或动态属我），整包拒绝，
/// merge 的 ON CONFLICT 覆盖不得改写他人数据。
fn check_desktop_collisions(
    conn: &rusqlite::Connection,
    bundle: &DesktopBundle,
) -> Result<(), EngineError> {
    use rusqlite::OptionalExtension;
    let owner = |table: &str, id: &str| -> Result<Option<Option<String>>, EngineError> {
        conn.query_row(
            &format!("SELECT friend_id FROM {table} WHERE id = ?1"),
            [id],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()
        .map_err(|e| err(e.to_string()))
    };
    let reject = |what: &str| {
        err(format!(
            "桌面数据包 {what} 与本地其他朋友的数据冲突，整包已拒绝、现有数据未改动"
        ))
    };
    for (char_id, list) in &bundle.messages {
        if let Some(o) = owner("conversations", &format!("conv-{char_id}"))? {
            if o.as_deref() != Some(char_id.as_str()) {
                return Err(reject("会话"));
            }
        }
        for m in list {
            if let Some(o) = owner("messages", &format!("dt-{char_id}-{}", m.id))? {
                if o.as_deref() != Some(char_id.as_str()) {
                    return Err(reject("消息"));
                }
            }
        }
    }
    for (char_id, entries) in &bundle.memories {
        for i in 0..entries.len() {
            if let Some(o) = owner("memories", &format!("dtm-{char_id}-{i}"))? {
                if o.as_deref() != Some(char_id.as_str()) {
                    return Err(reject("记忆"));
                }
            }
        }
    }
    for (i, m) in bundle.moments.iter().enumerate() {
        let moment_id = if m.id.is_empty() {
            format!("dtm-{i}")
        } else {
            format!("dtm-{}", m.id)
        };
        let author = bundle
            .characters
            .iter()
            .find(|c| c.name == m.author_name && !m.author_name.is_empty())
            .map(|c| c.id.clone());
        if let Some(o) = owner("moments", &moment_id)? {
            if o != author {
                return Err(reject("动态"));
            }
        }
    }
    Ok(())
}

/// 桌面数据包 → 移动数据（SQLite + 文件）。mode：merge=同 id 覆盖/新 id 追加；overwrite=清空后导入。
pub fn import_desktop(
    conn: &rusqlite::Connection,
    data_dir: &std::path::Path,
    bytes: &[u8],
    mode: ImportMode,
    app_version: &str,
) -> Result<ImportReport, EngineError> {
    let bundle = parse_desktop_zip(bytes)?;
    // id 碰撞预检：同 id 行若本地属于其他朋友/我，merge 覆盖会改写他人数据，整包拒绝。
    check_desktop_collisions(conn, &bundle)?;
    // 动态图片先解码校验并以内容哈希唯一名落盘：事务回滚只留孤儿新文件，
    // 不覆盖旧图；DB 引用只指向已成功落盘的文件。
    let mut file_errors: Vec<String> = Vec::new();
    let mut moment_image_refs: Vec<Vec<String>> = Vec::new();
    for (i, m) in bundle.moments.iter().enumerate() {
        let mut refs = Vec::new();
        for (j, data_url) in m.images.iter().enumerate() {
            let decoded = data_url
                .split(',')
                .nth(1)
                .and_then(|b64| base64::engine::general_purpose::STANDARD.decode(b64).ok());
            match decoded {
                Some(raw) if raw.len() <= 12 * 1024 * 1024 && backup::image_magic_ok("x.img", &raw) => {
                    let hash = &backup::sha256_hex(&raw)[..8];
                    let fname = format!("dtm-{}-{i}-{j}-{hash}.img", safe_segment(&m.id));
                    let dir = data_dir.join("moments");
                    if std::fs::symlink_metadata(&dir)
                        .map(|md| md.file_type().is_symlink())
                        .unwrap_or(false)
                    {
                        file_errors.push(format!("{fname}: 动态图片目录是符号链接，已跳过"));
                        continue;
                    }
                    match std::fs::create_dir_all(&dir)
                        .and_then(|_| std::fs::write(dir.join(&fname), &raw))
                    {
                        Ok(()) => refs.push(fname),
                        Err(e) => file_errors.push(format!("{fname}: 写入失败 {e}")),
                    }
                }
                _ => file_errors.push(format!(
                    "动态 {} 第 {} 张图片损坏/过大/非图片，已跳过",
                    m.id,
                    j + 1
                )),
            }
        }
        moment_image_refs.push(refs);
    }
    let snapshot = backup::take_snapshot(conn, data_dir, app_version)?;
    let now = crate::time::now_ms();

    conn.execute("BEGIN IMMEDIATE", []).map_err(|e| err(e.to_string()))?;
    let mut imported = BTreeMap::new();
    let result = (|| -> Result<(), EngineError> {
        if matches!(mode, ImportMode::Overwrite) {
            // M5 修复轮 P0 新增：删序按外键依赖反序——先删被引用侧（引用 friends 的表），
            // 最后删 friends；旧实现先删 friends 违反外键（lorebook_triggers/moments 引用它）。
            conn.execute("DELETE FROM moment_comments", []).map_err(|e| err(e.to_string()))?;
            conn.execute("DELETE FROM moment_likes", []).map_err(|e| err(e.to_string()))?;
            conn.execute("DELETE FROM prompt_packs WHERE scope = 'friend'", [])
                .map_err(|e| err(e.to_string()))?;
            for table in [
                "messages",
                "conversations",
                "memories",
                "summaries",
                "memory_raw",
                "moments",
                "lorebook_triggers",
                "lorebook_entries",
                "providers",
                "friends",
            ] {
                conn.execute(&format!("DELETE FROM {table}"), [])
                    .map_err(|e| err(e.to_string()))?;
            }
        }

        // friends（CharacterConfig → friends + persona/model_binding JSON；apiKey 已丢）
        for cfg in &bundle.characters {
            // M5 修复轮 P1-31：persona/绑定口径对齐移动端——旧实现 persona 写桌面字段名
            // （persona/traits/…），parse_persona 按 mode/text/fields 解析为空=人设全丢；
            // model_binding 写 "provider" 键，与 providerId/provider_id 两种口径都不匹配=绑定丢。
            let mut text_parts: Vec<String> = Vec::new();
            if !cfg.persona.trim().is_empty() {
                text_parts.push(cfg.persona.trim().to_string());
            }
            if !cfg.traits.is_empty() {
                text_parts.push(format!("性格特质：{}", cfg.traits.join("、")));
            }
            if let Some(cp) = cfg.catchphrase.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                text_parts.push(format!("口头禅：{}", cp));
            }
            let persona = json!({
                "mode": "text",
                "text": text_parts.join("\n"),
                "systemPromptOverride": "",
                "sampling": {
                    "temperature": cfg.temperature,
                    "maxReplyTokens": cfg.max_tokens,
                },
                "promptPacks": cfg.prompt_packs,
                "tts": {
                    "enabled": cfg.tts_enabled,
                    "voice": cfg.tts_voice,
                    "voiceName": cfg.tts_voice_name,
                    "rate": cfg.tts_rate,
                    "model": cfg.tts_model,
                    "voiceDesignPrompt": cfg.tts_voice_design_prompt,
                    "cloneAudioName": cfg.tts_clone_audio_name,
                },
                "baseUrl": cfg.base_url,
                "extra": cfg.extra,
                "from": "desktop",
            });
            let model_binding = json!({
                "providerId": cfg.provider,
                "model": cfg.model,
            });
            conn.execute(
                "INSERT INTO friends (id, name, avatar_path, signature, tags, persona, model_binding, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                 ON CONFLICT(id) DO UPDATE SET name=?2, avatar_path=?3, signature=?4, tags=?5,
                   persona=?6, model_binding=?7, updated_at=?9, deleted_at=NULL",
                rusqlite::params![
                    cfg.id,
                    cfg.name,
                    cfg.avatar,
                    bundle.memory_persona.get(&cfg.id).cloned().unwrap_or_default(),
                    json_str(&json!(cfg.traits)),
                    json_str(&persona),
                    json_str(&model_binding),
                    parse_rfc3339_ms(&cfg.created_at),
                    now,
                ],
            )
            .map_err(|e| err(format!("导入朋友失败 {}: {e}", cfg.name)))?;
            imported.insert("friends".to_string(), imported.get("friends").copied().unwrap_or(0) + 1);
        }

        // 孤儿数据（M5-0.9 真实数据实测发现）：消息/记忆指向已删除的角色时补建占位朋友，
        // 保证消息与 NMAFC 记忆不丢；占位标记 from=desktop-orphan，用户可自行改名或删除。
        let known: std::collections::HashSet<&str> =
            bundle.characters.iter().map(|c| c.id.as_str()).collect();
        let mut orphan_ids: Vec<String> = bundle
            .messages
            .keys()
            .chain(bundle.memories.keys())
            .filter(|id| !known.contains(id.as_str()))
            .cloned()
            .collect();
        orphan_ids.sort();
        orphan_ids.dedup();
        for id in &orphan_ids {
            conn.execute(
                "INSERT INTO friends (id, name, avatar_path, signature, tags, persona, model_binding, created_at, updated_at)
                 VALUES (?1, '已删除的角色', '', '', '[]', ?2, '{}', ?3, ?3)
                 ON CONFLICT(id) DO NOTHING",
                rusqlite::params![id, json_str(&json!({"from": "desktop-orphan"})), now],
            )
            .map_err(|e| err(format!("补建占位角色失败 {id}: {e}")))?;
        }
        if !orphan_ids.is_empty() {
            imported.insert("orphan_friends".to_string(), orphan_ids.len());
        }

        // messages（RawMessage → messages + conversations）
        for (char_id, list) in &bundle.messages {
            let friend_id = char_id.clone();
            conn.execute(
                "INSERT INTO conversations (id, friend_id, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?3)
                 ON CONFLICT(id) DO NOTHING",
                rusqlite::params![format!("conv-{friend_id}"), friend_id, now],
            )
            .map_err(|e| err(e.to_string()))?;
            for m in list {
                conn.execute(
                    "INSERT INTO messages (id, friend_id, conversation_id, role, content, content_type, status, total_tokens, meta, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, 'text', 'done', ?6, ?7, ?8, ?8)
                     ON CONFLICT(id) DO UPDATE SET friend_id=?2, conversation_id=?3, role=?4,
                       content=?5, total_tokens=?6, meta=?7, updated_at=?8, deleted_at=NULL",
                    rusqlite::params![
                        format!("dt-{friend_id}-{}", m.id),
                        friend_id,
                        format!("conv-{friend_id}"),
                        role_of(&m.r),
                        m.c,
                        m.uses,
                        json_str(&json!({ "lr": m.lr, "from": "desktop" })),
                        to_ms(m.ts),
                    ],
                )
                .map_err(|e| err(format!("导入消息失败: {e}")))?;
            }
            if !list.is_empty() {
                imported.insert("messages".to_string(), imported.get("messages").copied().unwrap_or(0) + list.len());
            }
        }

        // memories（NMAFC Entry → memories，全字段映射不丢）
        for (char_id, entries) in &bundle.memories {
            for (i, e) in entries.iter().enumerate() {
                let meta = json!({
                    "seq": e.seq,
                    "from": e.from,
                    "to": e.to,
                    "tau": e.tau,
                    "state": e.state,
                    "fromApp": "desktop",
                });
                conn.execute(
                    "INSERT INTO memories (id, friend_id, layer, weight, importance, last_turn, last_used, source_message_ids, category, use_count, content, created_at, updated_at, meta)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12, ?13)
                     ON CONFLICT(id) DO UPDATE SET friend_id=?2, layer=?3, weight=?4, importance=?5, last_turn=?6,
                       last_used=?7, source_message_ids=?8, category=?9, use_count=?10, content=?11, updated_at=?12, meta=?13, deleted_at=NULL",
                    rusqlite::params![
                        format!("dtm-{char_id}-{i}"),
                        char_id,
                        layer_of(e.tau, &e.layer),
                        e.w,
                        e.imp,
                        e.lr,
                        e.lu,
                        json_str(&json!(e.src_ids)),
                        e.cat,
                        e.k,
                        e.c,
                        to_ms(e.ts),
                        json_str(&meta),
                    ],
                )
                .map_err(|e| err(format!("导入记忆失败: {e}")))?;
            }
            if !entries.is_empty() {
                imported.insert("memories".to_string(), imported.get("memories").copied().unwrap_or(0) + entries.len());
            }
        }

        // moments（图片已在事务前落盘，引用见 moment_image_refs）
        for (i, m) in bundle.moments.iter().enumerate() {
            let image_refs = &moment_image_refs[i];
            let author = if bundle.characters.iter().any(|c| c.name == m.author_name && !m.author_name.is_empty()) {
                bundle
                    .characters
                    .iter()
                    .find(|c| c.name == m.author_name)
                    .map(|c| c.id.clone())
                    .unwrap_or_default()
            } else {
                String::new() // 空=我
            };
            // M5 修复轮 P0 新增：moments.author_type CHECK 只允许 'me'/'friend'，
            // 旧实现写 'user' 违反约束导致含「我」的动态导入必失败。
            let author_type = if author.is_empty() { "me" } else { "friend" };
            let author_opt = if author.is_empty() { None::<String> } else { Some(author.clone()) };
            conn.execute(
                "INSERT INTO moments (id, friend_id, author_type, content, images, location, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, '', ?6, ?6)
                 ON CONFLICT(id) DO UPDATE SET friend_id=?2, author_type=?3, content=?4,
                   images=?5, updated_at=?6, deleted_at=NULL",
                rusqlite::params![
                    if m.id.is_empty() { format!("dtm-{i}") } else { format!("dtm-{}", m.id) },
                    author_opt,
                    author_type,
                    m.content,
                    json_str(&json!(image_refs)),
                    to_ms(m.created_at as i64),
                ],
            )
            .map_err(|e| err(format!("导入动态失败: {e}")))?;
            imported.insert("moments".to_string(), imported.get("moments").copied().unwrap_or(0) + 1);
        }

        // providers（ProviderConfig → providers；key_ref 留空=需重填）
        for (p, idx) in bundle.providers.iter().zip(0..) {
            let provider_id = format!("dt-{}", p.name.to_lowercase().replace(' ', "-"));
            let old_base: Option<String> = conn
                .query_row(
                    "SELECT base_url FROM providers WHERE id = ?1",
                    [&provider_id],
                    |r| r.get::<_, String>(0),
                )
                .ok();
            conn.execute(
                "INSERT INTO providers (id, name, base_url, key_ref, model, enabled, sort_order, meta, created_at, updated_at)
                 VALUES (?1, ?2, ?3, '', ?4, 1, ?5, ?6, ?7, ?7)
                 ON CONFLICT(id) DO UPDATE SET name=?2, base_url=?3, model=?4, meta=?6,
                   updated_at=?7, deleted_at=NULL",
                rusqlite::params![
                    provider_id.clone(),
                    p.name,
                    p.base_url,
                    p.models.first().cloned().unwrap_or_default(),
                    idx as i64,
                    json_str(&json!({
                        "models": p.models,
                        "supportsCache": p.supports_cache,
                        "keyRefEmpty": true,
                        "from": "desktop",
                    })),
                    now,
                ],
            )
            .map_err(|e| err(format!("导入服务商失败: {e}")))?;
            // 连接目标变化清本地 Key（同全量备份 merge 防劫持口径）。
            if let Some(old) = old_base {
                if old.trim() != p.base_url.trim() {
                    conn.execute(
                        "UPDATE providers SET key_ref = NULL WHERE id = ?1",
                        [&provider_id],
                    )
                    .map_err(|e| err(e.to_string()))?;
                }
            }
            imported.insert("providers".to_string(), imported.get("providers").copied().unwrap_or(0) + 1);
        }

        if let Some(default_model) = &bundle.default_model {
            conn.execute(
                "INSERT INTO settings (key, value, updated_at) VALUES ('desktop.default_model', ?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value=?1, updated_at=?2",
                rusqlite::params![backup::scrub_secret_keys_json(&json_str(default_model)), now],
            )
            .map_err(|e| err(e.to_string()))?;
        }
        Ok(())
    })();

    match result {
        Ok(()) => {
            if let Err(e) = conn.execute("COMMIT", []) {
                let _ = conn.execute("ROLLBACK", []);
                return Err(err(format!("桌面数据导入提交失败已回滚（快照可恢复）：{e}")));
            }
        }
        Err(e) => {
            let _ = conn.execute("ROLLBACK", []);
            return Err(err(format!("桌面数据导入失败已回滚（快照可恢复）：{e}")));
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

// ---------------------------------------------------------------------------
// 导出（移动 → 桌面格式；models.yaml 不含 apiKey）
// ---------------------------------------------------------------------------

/// 导出桌面数据包（characters/config.yaml（JSON 内容=合法 YAML）、messages、memory、moments、global/models.yaml）。
pub fn export_desktop(
    conn: &rusqlite::Connection,
    data_dir: &std::path::Path,
    app_version: &str,
) -> Result<Vec<u8>, EngineError> {
    let mut files: Vec<(String, Vec<u8>)> = Vec::new();
    let now = crate::time::now_ms();

    // friends → characters/<id>/config.yaml（apiKey 不导出）
    let mut stmt = conn
        .prepare("SELECT id, name, avatar_path, persona, tags, model_binding, created_at, updated_at FROM friends WHERE deleted_at IS NULL")
        .map_err(|e| err(e.to_string()))?;
    let rows = stmt
        .query_map([], |r| {
            // M5 修复轮 P0 新增：avatar/persona/tags/model_binding 列可 NULL，
            // 旧实现按 String 读 NULL 整个导出失败；空值按空串/空结构降级。
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                r.get::<_, Option<String>>(3)?.unwrap_or_default(),
                r.get::<_, Option<String>>(4)?.unwrap_or_default(),
                r.get::<_, Option<String>>(5)?.unwrap_or_default(),
                r.get::<_, i64>(6)?,
            ))
        })
        .map_err(|e| err(e.to_string()))?;
    let mut friend_ids: Vec<String> = Vec::new();
    for row in rows {
        let (id, name, avatar, persona_json, tags_json, binding_json, created_at) =
            row.map_err(|e| err(e.to_string()))?;
        friend_ids.push(id.clone());
        let persona: Value = serde_json::from_str(&persona_json).unwrap_or(json!({}));
        let tags: Value = serde_json::from_str(&tags_json).unwrap_or(json!([]));
        let binding: Value = serde_json::from_str(&binding_json).unwrap_or(json!({}));
        let cfg = CharacterConfig {
            id: id.clone(),
            name,
            avatar,
            persona: {
                let text = persona.get("text").and_then(|v| v.as_str()).unwrap_or("");
                if !text.trim().is_empty() {
                    text.to_string()
                } else if let Some(fields) = persona.get("fields").and_then(|v| v.as_object()) {
                    ["personality", "background", "speaking", "relation", "bottomLine"]
                        .iter()
                        .filter_map(|k| fields.get(*k).and_then(|v| v.as_str()))
                        .filter(|t| !t.trim().is_empty())
                        .collect::<Vec<_>>()
                        .join("\n")
                } else {
                    persona.get("persona").and_then(|v| v.as_str()).unwrap_or("").to_string()
                }
            },
            traits: serde_json::from_value(tags).unwrap_or_default(),
            prompt_packs: persona
                .get("promptPacks")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default(),
            catchphrase: persona
                .get("catchphrase")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            provider: binding.get("providerId")
                .or_else(|| binding.get("provider_id"))
                .or_else(|| binding.get("provider"))
                .and_then(|v| v.as_str()).unwrap_or("").to_string(),
            model: binding.get("model").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            api_key: None, // Key 永不出包
            base_url: persona.get("baseUrl").and_then(|v| v.as_str()).map(|s| s.to_string()),
            temperature: binding.get("temperature").and_then(|v| v.as_f64()).unwrap_or(0.85),
            max_tokens: binding.get("maxTokens").and_then(|v| v.as_u64()).unwrap_or(1024),
            tts_enabled: persona.pointer("/tts/enabled").and_then(|v| v.as_bool()).unwrap_or(false),
            tts_voice: persona.pointer("/tts/voice").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            tts_voice_name: persona.pointer("/tts/voiceName").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            tts_rate: persona.pointer("/tts/rate").and_then(|v| v.as_i64()).map(|v| v as i32),
            tts_model: persona.pointer("/tts/model").and_then(|v| v.as_str()).map(|s| s.to_string()),
            tts_voice_design_prompt: persona
                .pointer("/tts/voiceDesignPrompt")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            tts_clone_audio_name: persona
                .pointer("/tts/cloneAudioName")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            created_at: chrono_like_rfc3339(created_at),
            updated_at: chrono_like_rfc3339(now),
            extra: BTreeMap::new(),
        };
        // JSON 是 YAML 子集：用 JSON 序列化写 config.yaml，桌面 serde_yaml 可直接读
        let yaml = serde_json::to_vec_pretty(&cfg).map_err(|e| err(e.to_string()))?;
        files.push((format!("characters/{}/config.yaml", safe_segment(&id)), yaml));
    }

    // messages → messages/<id>.json（RawMessage[]）
    for friend_id in &friend_ids {
        let mut stmt = conn
            .prepare("SELECT id, role, content, total_tokens, meta, created_at FROM messages WHERE friend_id = ?1 AND deleted_at IS NULL ORDER BY created_at")
            .map_err(|e| err(e.to_string()))?;
        let rows = stmt
            .query_map([friend_id], |r| {
                // M5 修复轮 P0 新增：total_tokens/meta 可 NULL（usage 未返回/无 meta），
                // 按 i64/String 硬读会让整包导出失败；空值降级为 0/空串。
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<i64>>(3)?.unwrap_or(0),
                    r.get::<_, Option<String>>(4)?.unwrap_or_default(),
                    r.get::<_, i64>(5)?,
                ))
            })
            .map_err(|e| err(e.to_string()))?;
        let mut raws: Vec<RawMessage> = Vec::new();
        for (i, row) in rows.enumerate() {
            let (_id, role, content, tokens, meta, created_at) = row.map_err(|e| err(e.to_string()))?;
            let meta_v: Value = serde_json::from_str(&meta).unwrap_or(json!({}));
            raws.push(RawMessage {
                id: i as i64,
                r: match role.as_str() {
                    "user" => "user".to_string(),
                    "assistant" => "assistant".to_string(),
                    other => other.to_string(),
                },
                c: content,
                ts: created_at,
                uses: tokens.max(0) as u32,
                lr: meta_v.get("lr").and_then(|v| v.as_i64()).unwrap_or(0),
            });
        }
        if !raws.is_empty() {
            let data = serde_json::to_vec(&raws).map_err(|e| err(e.to_string()))?;
            files.push((format!("messages/{}.json", safe_segment(friend_id)), data));
        }
    }

    // memories → memory/<id>/session.json（{sum: [], mem: [Entry…]}，NMAFC 全字段）
    for friend_id in &friend_ids {
        let mut stmt = conn
            .prepare("SELECT layer, weight, importance, last_turn, last_used, source_message_ids, category, use_count, content, meta, created_at FROM memories WHERE friend_id = ?1 AND deleted_at IS NULL")
            .map_err(|e| err(e.to_string()))?;
        let rows = stmt
            .query_map([friend_id], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, f64>(1)?,
                    r.get::<_, f64>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, i64>(7)?,
                    r.get::<_, String>(8)?,
                    r.get::<_, String>(9)?,
                    r.get::<_, i64>(10)?,
                ))
            })
            .map_err(|e| err(e.to_string()))?;
        let mut entries: Vec<Entry> = Vec::new();
        for row in rows {
            let (layer, w, imp, lr, lu, src_ids, cat, k, c, meta, ts) =
                row.map_err(|e| err(e.to_string()))?;
            let meta_v: Value = serde_json::from_str(&meta).unwrap_or(json!({}));
            let srcs: Vec<i64> = serde_json::from_str(&src_ids).unwrap_or_default();
            entries.push(Entry {
                c,
                cat,
                from: meta_v.get("from").and_then(|v| v.as_i64()).unwrap_or(0),
                to: meta_v.get("to").and_then(|v| v.as_i64()).unwrap_or(0),
                src_ids: srcs,
                seq: meta_v.get("seq").and_then(|v| v.as_u64()).unwrap_or(0) as usize,
                ts,
                w,
                k: k as u32,
                tau: match layer {
                    0 => 0,
                    2 => 2,
                    _ => 1,
                },
                layer: match layer {
                    0 => "CoreAnchor".to_string(),
                    2 => "EphemeralState".to_string(),
                    _ => "ActiveContext".to_string(),
                },
                lr,
                imp: imp as i32,
                lu,
                state: meta_v
                    .get("state")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
            });
        }
        if !entries.is_empty() {
            let payload = json!({ "sum": [], "mem": entries });
            let data = serde_json::to_vec(&payload).map_err(|e| err(e.to_string()))?;
            files.push((format!("memory/{}/session.json", safe_segment(friend_id)), data));
        }
    }

    // moments → moments.json（dataUrl 由移动文件回填）
    let mut stmt = conn
        .prepare("SELECT m.id, m.friend_id, m.content, m.images, m.created_at, f.name FROM moments m LEFT JOIN friends f ON f.id = m.friend_id WHERE m.deleted_at IS NULL ORDER BY m.created_at")
        .map_err(|e| err(e.to_string()))?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, Option<String>>(5)?.unwrap_or_default(),
            ))
        })
        .map_err(|e| err(e.to_string()))?;
    let mut moments: Vec<MomentEntry> = Vec::new();
    for row in rows {
        let (id, _friend_id, content, images_json, created_at, author_name) = row.map_err(|e| err(e.to_string()))?;
        let refs: Vec<String> = serde_json::from_str(&images_json).unwrap_or_default();
        let mut images: Vec<String> = Vec::new();
        for name in &refs {
            if name.starts_with("data:") {
                images.push(name.clone());
            } else {
                // M5 修复轮 P1-22：图片文件名防路径穿越（DB/导入数据可含 ../），非法名跳过。
                // 图片缺失/读失败明确报错：静默跳过会导出缺图的假成功包。
                let raw = crate::paths::safe_join(&data_dir.join("moments"), name)
                    .and_then(|p| std::fs::read(p).ok())
                    .or_else(|| {
                        crate::paths::safe_join(&data_dir.join("chat-bg"), name)
                            .and_then(|p| std::fs::read(p).ok())
                    })
                    .ok_or_else(|| err(format!("动态图片缺失或读取失败（{name}），导出已取消")))?;
                images.push(format!(
                    "data:image/jpeg;base64,{}",
                    base64::engine::general_purpose::STANDARD.encode(&raw)
                ));
            }
        }
        moments.push(MomentEntry {
            id,
            author_name,
            author_avatar: String::new(),
            content,
            images,
            created_at: (created_at / 1000).max(0) as u64,
        });
    }
    if !moments.is_empty() {
        let data = serde_json::to_vec(&moments).map_err(|e| err(e.to_string()))?;
        files.push(("moments.json".to_string(), data));
    }

    // providers → global/models.yaml（apiKey 不导出）
    let mut stmt = conn
        .prepare("SELECT name, base_url, model, meta FROM providers WHERE deleted_at IS NULL")
        .map_err(|e| err(e.to_string()))?;
    let rows = stmt
        .query_map([], |r| {
            // M5 修复轮 P0 新增：model/meta 可 NULL，按 String 硬读会让整包导出失败。
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                r.get::<_, Option<String>>(3)?.unwrap_or_default(),
            ))
        })
        .map_err(|e| err(e.to_string()))?;
    let mut providers: Vec<Value> = Vec::new();
    for row in rows {
        let (name, base_url, model, meta) = row.map_err(|e| err(e.to_string()))?;
        let meta_v: Value = serde_json::from_str(&meta).unwrap_or(json!({}));
        let models: Vec<String> = serde_json::from_value(
            meta_v.get("models").cloned().unwrap_or(json!([model.clone()])),
        )
        .unwrap_or_else(|_| vec![model.clone()]);
        providers.push(json!({
            "name": name,
            "baseUrl": base_url,
            "apiKey": "", // Key 永不出包
            "models": models,
            "supportsCache": meta_v.get("supportsCache").and_then(|v| v.as_bool()).unwrap_or(false),
        }));
    }
    if !providers.is_empty() {
        let models_yaml = json!({ "providers": providers });
        let data = serde_yaml::to_string(&models_yaml)
            .map_err(|e| err(e.to_string()))?
            .into_bytes();
        files.push(("global/models.yaml".to_string(), data));
    }

    files.push((
        "README.txt".to_string(),
        format!(
            "絮语桌面互通数据包（T3A）\n由移动端絮语 v{app_version} 导出：{}\n导入桌面版：把本包内容放入桌面数据目录（characters/messages/memory/moments 覆盖对应目录）。\n注意：本包不含 API Key（O4B），桌面侧请在模型设置里重填。\n",
            chrono_like_rfc3339(now)
        )
        .into_bytes(),
    ));

    backup::try_write_zip_deflated(&files)
}

#[cfg(test)]
mod tests {
    use super::parse_rfc3339_ms;

    #[test]
    fn rfc3339_multibyte_input_does_not_panic() {
        // 导入包时间戳含多字节字符：旧字节切片 s[0..10] 在字符边界 panic 闪退。
        let _ = parse_rfc3339_ms("2026-12-2一T10:00:00Z");
        let _ = parse_rfc3339_ms("絮语絮语絮语絮语絮语絮语");
        assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:00Z"), 0);
        assert_eq!(parse_rfc3339_ms("1970-01-01T08:00:00+08:00"), 0);
    }
}
