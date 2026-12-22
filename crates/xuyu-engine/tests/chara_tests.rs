//! 角色卡 V2（JSON / PNG）解析测试：白名单字段、错误明确、无半成品、无密钥泄漏。

use std::io::Write;

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use flate2::write::ZlibEncoder;
use flate2::Compression;
use xuyu_engine::chara::{parse_chara_bytes, parse_chara_json, rough_tokens, CharaError};

const V2_JSON: &str = r#"{
  "name": "林小满",
  "description": "住隔壁的插画师",
  "personality": "慢热、细腻",
  "scenario": "雨天的咖啡馆",
  "first_mes": "你也来躲雨吗？",
  "mes_example": "{{user}}: 你好\n{{char}}: 你好呀",
  "system_prompt": "你是林小满",
  "creator_notes": "作者注",
  "tags": ["日常", "温柔"],
  "alternate_greetings": ["嗨"],
  "extensions": {"api_key": "sk-LEAK-NEVER-PASS", "model": "secret-model"},
  "character_book": {
    "entries": [
      {"name": "咖啡馆", "keys": ["咖啡", "雨天"], "content": "街角的咖啡馆", "enabled": true, "constant": false},
      {"keys": ["猫"], "content": "有一只白猫", "enabled": false, "constant": true}
    ]
  }
}"#;

fn png_with_chara(json_text: &str) -> Vec<u8> {
    let inner_b64 = B64.encode(json_text.as_bytes());
    let mut z = ZlibEncoder::new(Vec::new(), Compression::default());
    z.write_all(inner_b64.as_bytes()).unwrap();
    let compressed = z.finish().unwrap();
    let payload = B64.encode(&compressed);

    let mut out = Vec::new();
    out.extend_from_slice(b"\x89PNG\r\n\x1a\n");
    let mut chunk = |kind: &[u8; 4], data: &[u8]| {
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        out.extend_from_slice(kind);
        out.extend_from_slice(data);
        let mut crc = flate2::Crc::new();
        crc.update(kind);
        crc.update(data);
        out.extend_from_slice(&crc.sum().to_be_bytes());
    };
    chunk(b"tEXt", &[b"chara".as_slice(), b"\0", payload.as_bytes()].concat());
    chunk(b"IEND", b"");
    out
}

#[test]
fn parses_v2_json_with_worldbook() {
    let card = parse_chara_json(V2_JSON).unwrap();
    assert_eq!(card.name, "林小满");
    assert_eq!(card.personality, "慢热、细腻");
    assert_eq!(card.first_mes, "你也来躲雨吗？");
    assert_eq!(card.tags, vec!["日常", "温柔"]);
    assert_eq!(card.worldbook.len(), 2);
    assert_eq!(card.worldbook[0].keywords, vec!["咖啡", "雨天"]);
    assert!(card.worldbook[0].enabled);
    assert!(!card.worldbook[1].enabled);
    assert!(card.worldbook[1].constant);
}

#[test]
fn import_never_carries_api_info() {
    let card = parse_chara_json(V2_JSON).unwrap();
    let dumped = serde_json::to_string(&card).unwrap();
    assert!(!dumped.contains("sk-LEAK"), "导入内容不得携带 API Key");
    assert!(!dumped.contains("secret-model"), "导入内容不得携带模型服务信息");
    assert!(!dumped.contains("extensions"));
}

#[test]
fn parses_png_chara_chunk() {
    let png = png_with_chara(V2_JSON);
    let card = parse_chara_bytes(&png).unwrap();
    assert_eq!(card.name, "林小满");
    assert_eq!(card.source_kind, "png");
    assert_eq!(card.worldbook.len(), 2);
}

#[test]
fn errors_are_specific_no_partial_output() {
    assert_eq!(parse_chara_bytes(b""), Err(CharaError::Empty));
    assert_eq!(
        parse_chara_bytes(b"\x00\x01\x02binary"),
        Err(CharaError::UnsupportedFormat)
    );
    assert_eq!(
        parse_chara_bytes(&png_with_chara("{}")),
        Err(CharaError::MissingName)
    );
    // PNG 但没有 chara 数据块
    let mut png = png_with_chara(V2_JSON);
    png.truncate(8); // 只留 PNG 签名
    png.extend_from_slice(&0u32.to_be_bytes());
    png.extend_from_slice(b"IEND");
    png.extend_from_slice(&0xAE42_6082u32.to_be_bytes()); // IEND 标准 CRC
    assert_eq!(parse_chara_bytes(&png), Err(CharaError::PngNoCharaChunk));
    // 坏 JSON 给明确原因
    let err = parse_chara_bytes(b"{not json").unwrap_err();
    assert!(matches!(err, CharaError::Json(_)));
    assert!(err.message().contains("JSON 解析失败"));
}

#[test]
fn rough_tokens_is_ui_only_estimate() {
    assert_eq!(rough_tokens("你好呀"), 3);
    assert_eq!(rough_tokens("hello world"), 3); // 10 非空白字符 / 4 向上取整
    assert_eq!(rough_tokens("你好 hello"), 4); // 2 汉字 + 5 字母 ceil(5/4)=2
}
