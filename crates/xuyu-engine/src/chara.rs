//! 角色卡 V2 解析（JSON / PNG）：只解析与预览，不落库。
//! 白名单取字段，导入内容绝不携带 API Key / 模型服务信息（O4B 同口径）。

use std::io::Read;

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use flate2::read::ZlibDecoder;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// 世界书条目（导入白名单结构）。
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorldbookEntry {
    pub title: String,
    pub keywords: Vec<String>,
    pub content: String,
    pub enabled: bool,
    pub constant: bool,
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
        .and_then(Value::as_array);
    let mut out = Vec::new();
    if let Some(entries) = entries {
        for (i, e) in entries.iter().enumerate() {
            let keys: Vec<String> = e
                .get("keys")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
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
                constant: e
                    .get("constant")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            });
        }
    }
    out
}

/// 解析 V2 JSON 文本（白名单字段；extensions 等一律丢弃，防泄漏 API 信息）。
pub fn parse_chara_json(text: &str) -> Result<CharaCard, CharaError> {
    let root: Value =
        serde_json::from_str(text).map_err(|e| CharaError::Json(e.to_string()))?;
    let name = json_str(&root, "name").trim().to_string();
    if name.is_empty() {
        return Err(CharaError::MissingName);
    }
    let tags = root
        .get("tags")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    Ok(CharaCard {
        name,
        description: json_str(&root, "description"),
        personality: json_str(&root, "personality"),
        scenario: json_str(&root, "scenario"),
        first_mes: json_str(&root, "first_mes"),
        mes_example: json_str(&root, "mes_example"),
        system_prompt: json_str(&root, "system_prompt"),
        tags,
        worldbook: parse_worldbook(&root),
        source_kind: "json".to_string(),
        // 头像白名单：只接受内嵌 data URL 图片，外部 URL/路径一律丢弃。
        avatar: root
            .get("avatar")
            .and_then(Value::as_str)
            .filter(|s| s.starts_with("data:image/"))
            .map(str::to_string),
    })
}

/// 从 PNG 里取 chara 数据块：tEXt / iTXt，keyword = chara（大小写不敏感）。
/// 值为 base64(zlib(base64(JSON)))，SillyTavern 通行格式。
fn extract_png_chara_json(bytes: &[u8]) -> Result<String, CharaError> {
    if bytes.len() < 8 || &bytes[..8] != b"\x89PNG\r\n\x1a\n" {
        return Err(CharaError::UnsupportedFormat);
    }
    let mut pos = 8usize;
    while pos + 8 <= bytes.len() {
        let len = u32::from_be_bytes(bytes[pos..pos + 4].try_into().unwrap()) as usize;
        let kind = &bytes[pos + 4..pos + 8];
        let data_start = pos + 8;
        let data_end = data_start
            .checked_add(len)
            .filter(|&e| e + 4 <= bytes.len())
            .ok_or(CharaError::PngNoCharaChunk)?;
        let data = &bytes[data_start..data_end];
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
            return std::str::from_utf8(raw)
                .map(str::to_string)
                .map_err(|e| CharaError::Decompress(e.to_string()));
        }
        pos = data_end + 4; // 跳过 CRC
        if kind == b"IEND" {
            break;
        }
    }
    Err(CharaError::PngNoCharaChunk)
}

/// 解析角色卡文件字节：自动识别 JSON / PNG。不做任何落库。
pub fn parse_chara_bytes(bytes: &[u8]) -> Result<CharaCard, CharaError> {
    if bytes.is_empty() {
        return Err(CharaError::Empty);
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
        let mut inflated = Vec::new();
        ZlibDecoder::new(&compressed[..])
            .read_to_end(&mut inflated)
            .map_err(|e| CharaError::Decompress(format!("zlib：{e}")))?;
        let inner_b64 = std::str::from_utf8(&inflated)
            .map_err(|e| CharaError::Decompress(format!("内容不是文本：{e}")))?;
        let json_text = B64
            .decode(inner_b64.trim())
            .map_err(|e| CharaError::Decompress(format!("内层 base64：{e}")))?;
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
