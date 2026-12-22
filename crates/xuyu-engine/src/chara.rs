//! 角色卡 V2 解析（JSON / PNG）：只解析与预览，不落库。
//! 白名单取字段，导入内容绝不携带 API Key / 模型服务信息（O4B 同口径）。

use std::io::Read;

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use flate2::read::ZlibDecoder;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// 世界书条目（导入白名单结构）。
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorldbookEntry {
    pub title: String,
    pub keywords: Vec<String>,
    pub content: String,
    pub enabled: bool,
    pub constant: bool,
    /// V2 insertion_order（往返无损）
    #[serde(default)]
    pub priority: i64,
}

/// 角色卡规范化结果（V2 字段 → 絮语朋友草稿的中间表示）。
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CharaCard {
    pub name: String,
    pub description: String,
    pub personality: String,
    pub scenario: String,
    pub first_mes: String,
    pub mes_example: String,
    pub system_prompt: String,
    pub tags: Vec<String>,
    pub worldbook: Vec<WorldbookEntry>,
    /// "json" | "png"
    pub source_kind: String,
    /// 头像（data URL）：JSON 卡取 avatar 字段，PNG 卡取整图；预览确认后由前端压缩导入。
    pub avatar: Option<String>,
    /// V2 完整版（M4）：开场白候选 / 作者 / 版本，导入导出往返无损。
    #[serde(default)]
    pub alternate_greetings: Vec<String>,
    #[serde(default)]
    pub creator: String,
    #[serde(default)]
    pub character_version: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum CharaError {
    Empty,
    UnsupportedFormat,
    PngNoCharaChunk,
    Decompress(String),
    Json(String),
    MissingName,
}

impl CharaError {
    pub fn message(&self) -> String {
        match self {
            CharaError::Empty => "文件为空".to_string(),
            CharaError::UnsupportedFormat => "不是角色卡文件：仅支持 V2 JSON 与 PNG（chara 数据块）".to_string(),
            CharaError::PngNoCharaChunk => "PNG 中没有角色卡数据块（chara chunk），可能不是 AI 生成的角色卡图".to_string(),
            CharaError::Decompress(d) => format!("角色卡数据解压失败：{d}"),
            CharaError::Json(d) => format!("角色卡 JSON 解析失败：{d}"),
            CharaError::MissingName => "角色卡缺少名字（name）字段".to_string(),
        }
    }
}

fn json_str(v: &Value, key: &str) -> String {
    v.get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn parse_worldbook(root: &Value) -> Vec<WorldbookEntry> {
    let entries = root
        .get("character_book")
        .and_then(|cb| cb.get("entries"))
        .and_then(Value::as_array)
        .or_else(|| root.get("worldbook").and_then(Value::as_array));
    let mut out = Vec::new();
    if let Some(entries) = entries {
        for (i, e) in entries.iter().take(500).enumerate() {
            // V2 规范字段是 key（数组），旧卡/自定义卡兼容 keys / keywords
            let keys: Vec<String> = e
                .get("key")
                .or_else(|| e.get("keys"))
                .or_else(|| e.get("keywords"))
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .filter(|k| k.chars().count() <= 100)
                        .take(50)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let constant = e
                .get("constant")
                .and_then(Value::as_bool)
                .unwrap_or_else(|| {
                    e.get("extensions")
                        .and_then(|x| x.get("position"))
                        .and_then(Value::as_str)
                        .map(|p| p == "constant")
                        .unwrap_or(false)
                });
            out.push(WorldbookEntry {
                title: e
                    .get("name")
                    .or_else(|| e.get("title"))
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("条目 {}", i + 1)),
                keywords: keys,
                content: json_str(e, "content"),
                // V2 里 enabled 缺省视为启用
                enabled: e.get("enabled").and_then(Value::as_bool).unwrap_or(true),
                constant,
                priority: e
                    .get("insertion_order")
                    .or_else(|| e.get("priority"))
                    .and_then(Value::as_i64)
                    .unwrap_or(i as i64),
            });
        }
    }
    out
}

/// 解析 V2 JSON 文本（白名单字段；extensions 等一律丢弃，防泄漏 API 信息）。
/// 兼容标准 V2 包装 {spec:"chara_card_v2", data:{…}} 与平铺 JSON / PNG 内嵌卡。
pub fn parse_chara_json(text: &str) -> Result<CharaCard, CharaError> {
    if text.len() > 20 * 1024 * 1024 {
        return Err(CharaError::Json("角色卡 JSON 过大".to_string()));
    }
    let root: Value =
        serde_json::from_str(text).map_err(|e| CharaError::Json(e.to_string()))?;
    // 标准 V2：字段在 data 下；平铺卡直接用 root
    let data = root
        .get("data")
        .filter(|d| d.is_object() && (d.get("name").is_some() || root.get("spec").is_some()))
        .cloned()
        .unwrap_or(root);
    let name = json_str(&data, "name").trim().to_string();
    if name.is_empty() {
        return Err(CharaError::MissingName);
    }
    // 字段体量封顶：恶意卡可带 MB 级人设/世界书，导入后每轮都进上下文烧 Token。
    if name.chars().count() > 200 {
        return Err(CharaError::Json("角色卡名字过长".to_string()));
    }
    for key in ["description", "personality", "scenario", "first_mes", "mes_example", "system_prompt"] {
        if json_str(&data, key).len() > 200_000 {
            return Err(CharaError::Json(format!("角色卡字段 {key} 过大")));
        }
    }
    let tags = data
        .get("tags")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter(|t| t.chars().count() <= 50)
                .take(50)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let alternate_greetings = data
        .get("alternate_greetings")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter(|g| g.len() <= 20_000)
                .take(20)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    Ok(CharaCard {
        name,
        description: json_str(&data, "description"),
        personality: json_str(&data, "personality"),
        scenario: json_str(&data, "scenario"),
        first_mes: json_str(&data, "first_mes"),
        mes_example: json_str(&data, "mes_example"),
        system_prompt: json_str(&data, "system_prompt"),
        tags,
        worldbook: {
            let mut wb = parse_worldbook(&data);
            for e in &mut wb {
                e.title = e.title.chars().take(200).collect();
                if e.content.len() > 50_000 {
                    e.content = e.content.chars().take(50_000).collect();
                }
                e.priority = e.priority.clamp(-10_000, 10_000);
            }
            wb
        },
        source_kind: "json".to_string(),
        // 头像白名单：只接受内嵌 data URL 位图（拒绝可带脚本的 SVG）、
        // 外部 URL/路径一律丢弃，体积封顶。
        avatar: data
            .get("avatar")
            .and_then(Value::as_str)
            .filter(|s| {
                s.len() <= 8 * 1024 * 1024
                    && ["data:image/png;base64,", "data:image/jpeg;base64,", "data:image/webp;base64,", "data:image/gif;base64,"]
                        .iter()
                        .any(|p| s.starts_with(p))
            })
            .map(str::to_string),
        alternate_greetings,
        creator: json_str(&data, "creator").chars().take(100).collect(),
        character_version: json_str(&data, "character_version").chars().take(100).collect(),
    })
}

/// 导出为标准角色卡 V2 JSON（spec/data 包装）。
/// 硬规则（M4）：导出默认不含 API Key、不含聊天记录；世界书/开场白/示例对话/标签全保留。
pub fn to_chara_v2_json(card: &CharaCard) -> String {
    let entries: Vec<Value> = card
        .worldbook
        .iter()
        .map(|e| {
            json!({
                "key": e.keywords,
                "name": e.title,
                "content": e.content,
                "insertion_order": e.priority,
                "enabled": e.enabled,
                "extensions": { "position": if e.constant { "constant" } else { "before_char" } },
                "comment": e.title,
            })
        })
        .collect();
    let data = json!({
        "name": card.name,
        "description": card.description,
        "personality": card.personality,
        "scenario": card.scenario,
        "first_mes": card.first_mes,
        "mes_example": card.mes_example,
        "system_prompt": card.system_prompt,
        "tags": card.tags,
        "creator": card.creator,
        "character_version": card.character_version,
        "alternate_greetings": card.alternate_greetings,
        "character_book": {
            "name": format!("{} 的世界书", card.name),
            "description": "",
            "scan_depth": 4,
            "token_budget": 600,
            "recursive_scanning": false,
            "entries": entries,
        },
        "extensions": {},
    });
    let root = json!({
        "spec": "chara_card_v2",
        "spec_version": "2.0",
        "data": data,
    });
    serde_json::to_string_pretty(&root).unwrap_or_else(|_| "{}".to_string())
}

/// 从 PNG 里取 chara 数据块：tEXt / iTXt，keyword = chara（大小写不敏感）。
/// 值为 base64(zlib(base64(JSON)))，SillyTavern 通行格式。
fn extract_png_chara_json(bytes: &[u8]) -> Result<String, CharaError> {
    if bytes.len() < 8 || &bytes[..8] != b"\x89PNG\r\n\x1a\n" {
        return Err(CharaError::UnsupportedFormat);
    }
    let mut pos = 8usize;
    let mut found: Option<String> = None;
    while pos + 8 <= bytes.len() {
        let len = u32::from_be_bytes(bytes[pos..pos + 4].try_into().map_err(|_| CharaError::PngNoCharaChunk)?) as usize;
        let kind = &bytes[pos + 4..pos + 8];
        let data_start = pos + 8;
        let data_end = data_start
            .checked_add(len)
            .filter(|&e| e + 4 <= bytes.len())
            .ok_or(CharaError::PngNoCharaChunk)?;
        let data = &bytes[data_start..data_end];
        // chunk CRC 校验：篡改/损坏的卡图不继续解析。
        let stored_crc = u32::from_be_bytes(
            bytes[data_end..data_end + 4].try_into().map_err(|_| CharaError::PngNoCharaChunk)?,
        );
        let mut crc = flate2::Crc::new();
        crc.update(kind);
        crc.update(data);
        if crc.sum() != stored_crc {
            return Err(CharaError::Decompress("PNG chunk CRC 校验失败".to_string()));
        }
        let mut payload: Option<&[u8]> = None;
        if kind == b"tEXt" {
            if let Some(zero) = data.iter().position(|&b| b == 0) {
                if data[..zero].eq_ignore_ascii_case(b"chara") {
                    payload = Some(&data[zero + 1..]);
                }
            }
        } else if kind == b"iTXt" {
            // keyword\0 compFlag compMethod lang\0 transKey\0 text
            if let Some(zero) = data.iter().position(|&b| b == 0) {
                if data[..zero].eq_ignore_ascii_case(b"chara") && data.len() > zero + 3 {
                    // 跳过 compFlag/compMethod 与两个以 \0 结尾的字符串
                    let mut p = zero + 3;
                    for _ in 0..2 {
                        p = data[p..]
                            .iter()
                            .position(|&b| b == 0)
                            .map(|o| p + o + 1)
                            .unwrap_or(data.len());
                    }
                    if p <= data.len() && data[zero + 1] == 0 {
                        payload = Some(&data[p..]);
                    }
                }
            }
        }
        if let Some(raw) = payload {
            // 多个 chara chunk 时拒绝：不同解析器取首/取尾不一致是造假面。
            if found.is_some() {
                return Err(CharaError::Decompress("PNG 含多个 chara 数据块".to_string()));
            }
            found = Some(
                std::str::from_utf8(raw)
                    .map(str::to_string)
                    .map_err(|e| CharaError::Decompress(e.to_string()))?,
            );
        }
        pos = data_end + 4; // 跳过 CRC
        if kind == b"IEND" {
            break;
        }
    }
    found.ok_or(CharaError::PngNoCharaChunk)
}

/// 解析角色卡文件字节：自动识别 JSON / PNG。不做任何落库。
pub fn parse_chara_bytes(bytes: &[u8]) -> Result<CharaCard, CharaError> {
    if bytes.is_empty() {
        return Err(CharaError::Empty);
    }
    if bytes.len() > 32 * 1024 * 1024 {
        return Err(CharaError::Json("角色卡文件过大".to_string()));
    }
    let trimmed_start = bytes.iter().position(|&b| !b.is_ascii_whitespace());
    if let Some(i) = trimmed_start {
        if bytes[i] == b'{' {
            return parse_chara_json(std::str::from_utf8(bytes).map_err(|e| {
                CharaError::Json(format!("JSON 文件不是 UTF-8 文本：{e}"))
            })?);
        }
    }
    if bytes.len() >= 8 && &bytes[..8] == b"\x89PNG\r\n\x1a\n" {
        let b64_text = extract_png_chara_json(bytes)?;
        let compressed = B64
            .decode(b64_text.trim())
            .map_err(|e| CharaError::Decompress(format!("base64：{e}")))?;
        // M5 修复轮 P1-23：PNG 卡内嵌数据限额——zlib 解压封顶（防解压炸弹），
        // 内层 base64 / JSON 解码体量同样封顶，避免小卡图解出超大内容耗尽内存。
        const MAX_CARD_INFLATED: u64 = 20 * 1024 * 1024;
        if compressed.len() as u64 > MAX_CARD_INFLATED {
            return Err(CharaError::Decompress("卡内嵌数据过大".to_string()));
        }
        let mut inflated = Vec::new();
        // take(MAX+1) 区分「恰好到顶」与「超限被截断」：旧实现截断后继续当完整内容解析。
        ZlibDecoder::new(&compressed[..])
            .take(MAX_CARD_INFLATED + 1)
            .read_to_end(&mut inflated)
            .map_err(|e| CharaError::Decompress(format!("zlib：{e}")))?;
        if inflated.len() as u64 > MAX_CARD_INFLATED {
            return Err(CharaError::Decompress("卡内嵌数据解压后过大".to_string()));
        }
        let inner_b64 = std::str::from_utf8(&inflated)
            .map_err(|e| CharaError::Decompress(format!("内容不是文本：{e}")))?;
        if inner_b64.len() as u64 > MAX_CARD_INFLATED {
            return Err(CharaError::Decompress("卡内嵌文本过大".to_string()));
        }
        let json_text = B64
            .decode(inner_b64.trim())
            .map_err(|e| CharaError::Decompress(format!("内层 base64：{e}")))?;
        if json_text.len() as u64 > MAX_CARD_INFLATED {
            return Err(CharaError::Decompress("卡 JSON 过大".to_string()));
        }
        let json_text = std::str::from_utf8(&json_text)
            .map_err(|e| CharaError::Decompress(format!("内层不是 UTF-8：{e}")))?;
        let mut card = parse_chara_json(json_text)?;
        card.source_kind = "png".to_string();
        // PNG 卡头像 = 整张卡图（预览确认后由前端压缩导入，原图不落库）。
        card.avatar = Some(format!("data:image/png;base64,{}", B64.encode(bytes)));
        return Ok(card);
    }
    Err(CharaError::UnsupportedFormat)
}

/// 人设粗略 Token 估算（仅 UI 标注「粗略估算」，不落库、不进月汇总——T5B 口径）。
pub fn rough_tokens(text: &str) -> u64 {
    let mut cjk = 0u64;
    let mut other = 0u64;
    for ch in text.chars() {
        if ch.is_whitespace() {
            continue;
        }
        if (ch as u32) >= 0x2E80 {
            cjk += 1;
        } else {
            other += 1;
        }
    }
    cjk + other.div_ceil(4)
}
