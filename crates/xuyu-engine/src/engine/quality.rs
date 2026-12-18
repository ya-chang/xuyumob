// QualityChecker.ts → quality.rs
// 空回复 / 超长 / 重复（Levenshtein）/ 人设偏离 / 语气一致性 / 禁用词。

use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Ok,
    Warn,
    Fail,
}

#[derive(Debug, Clone, Serialize)]
pub struct QualityResult {
    pub passed: bool,
    pub issues: Vec<String>,
    pub severity: Severity,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PersonaStyle {
    Gentle,
    Playful,
    Serious,
    Tsundere,
}

#[derive(Debug, Clone)]
pub struct PersonaConfig {
    pub style: PersonaStyle,
    pub banned_words: Vec<String>,
}

pub fn check(
    reply: &str,
    recent_messages: &[String],
    persona: Option<&PersonaConfig>,
) -> QualityResult {
    let mut issues: Vec<String> = Vec::new();

    if reply.trim().is_empty() {
        issues.push("空回复".to_string());
        return QualityResult {
            passed: false,
            issues,
            severity: Severity::Fail,
        };
    }
    if reply.chars().count() > 500 {
        issues.push("回复过长".to_string());
    }
    if reply.chars().count() < 2 && !is_emoji(reply) {
        issues.push("回复过短".to_string());
    }
    if is_repetitive(reply, recent_messages) {
        issues.push("回复内容与之前重复".to_string());
    }
    if is_out_of_character(reply) {
        issues.push("回复偏离人设".to_string());
    }
    if let Some(config) = persona {
        if !is_tone_consistent(reply, config.style) {
            issues.push("语气与人设不一致".to_string());
        }
        if config.banned_words.iter().any(|word| reply.contains(word)) {
            issues.push("使用了禁用词".to_string());
        }
    }

    let severity = match issues.len() {
        0 => Severity::Ok,
        1 => Severity::Warn,
        _ => Severity::Fail,
    };
    QualityResult {
        passed: issues.is_empty(),
        issues,
        severity,
    }
}

fn is_repetitive(reply: &str, recent: &[String]) -> bool {
    for previous in recent.iter().rev().take(5) {
        if similarity(reply, previous) > 0.7 {
            return true;
        }
    }
    let mut sentences: Vec<&str> = Vec::new();
    let mut start = 0usize;
    for (index, ch) in reply.char_indices() {
        if matches!(ch, '。' | '！' | '？' | '~' | '～') {
            let piece = reply[start..index].trim();
            if piece.chars().count() > 5 {
                sentences.push(piece);
            }
            start = index + ch.len_utf8();
        }
    }
    let mut unique: Vec<&str> = Vec::new();
    for sentence in &sentences {
        if !unique.contains(&sentence) {
            unique.push(sentence);
        }
    }
    sentences.len() > unique.len() + 1
}

fn similarity(a: &str, b: &str) -> f64 {
    if a == b {
        return 1.0;
    }
    let s1: Vec<char> = a.chars().take(100).collect();
    let s2: Vec<char> = b.chars().take(100).collect();
    if s1.is_empty() || s2.is_empty() {
        return 0.0;
    }
    let rows = s1.len() + 1;
    let cols = s2.len() + 1;
    let mut matrix = vec![vec![0usize; cols]; rows];
    for i in 0..rows {
        matrix[i][0] = i;
    }
    for j in 0..cols {
        matrix[0][j] = j;
    }
    for i in 1..rows {
        for j in 1..cols {
            let cost = if s1[i - 1] == s2[j - 1] { 0 } else { 1 };
            matrix[i][j] = (matrix[i - 1][j] + 1)
                .min(matrix[i][j - 1] + 1)
                .min(matrix[i - 1][j - 1] + cost);
        }
    }
    let distance = matrix[s1.len()][s2.len()] as f64;
    1.0 - distance / s1.len().max(s2.len()) as f64
}

fn is_out_of_character(reply: &str) -> bool {
    let patterns = [
        "作为一个AI",
        "作为AI",
        "我是语言模型",
        "我作为语言模型",
        "我是助手",
        "我作为助手",
        "我是程序",
        "我作为程序",
        "OpenAI",
        "ChatGPT",
        "Claude",
        "DeepSeek",
        "MiMo",
        "我没有情感",
        "我无法情感",
    ];
    patterns.iter().any(|pattern| reply.contains(pattern))
}

fn is_tone_consistent(reply: &str, style: PersonaStyle) -> bool {
    match style {
        PersonaStyle::Gentle => !["滚", "烦", "闭嘴", "切", "笨蛋"]
            .iter()
            .any(|word| reply.contains(word)),
        PersonaStyle::Playful => !["严肃", "认真", "正经", "抱歉"]
            .iter()
            .any(|word| reply.contains(word)),
        PersonaStyle::Tsundere => !["喜欢你", "爱你", "想你"]
            .iter()
            .any(|word| reply.contains(word)),
        PersonaStyle::Serious => true,
    }
}

fn is_emoji(text: &str) -> bool {
    !text.is_empty()
        && text
            .chars()
            .all(|ch| ch.is_whitespace() || !ch.is_alphanumeric())
}
