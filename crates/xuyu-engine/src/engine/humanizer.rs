// Humanizer.ts → humanizer.rs
// 按标点分片 + 打字节奏；错别字/撤回/长延迟概率与 TS 版一致。

use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

use crate::engine::sampling::MessageType;

const EMOJIS: &[&str] = &["😊", "😂", "❤️", "👍", "🥰", "😍", "😘", "🥺"];
const TYPOS: &[(&str, &str)] = &[
    ("的", "地"),
    ("在", "再"),
    ("吗", "嘛"),
    ("啊", "阿"),
    ("哦", "噢"),
    ("嗯", "唔"),
    ("哈哈", "蛤蛤"),
    ("可爱", "可耐"),
];

#[derive(Debug, Clone, Serialize)]
pub struct Humanized {
    pub content: String,
    pub is_emoji_only: bool,
    pub should_recall: bool,
    pub should_long_delay: bool,
    pub typing_delay: u64,
}

pub struct Rng(u64);

impl Rng {
    pub fn new() -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos() as u64;
        Self(nanos ^ 0x9E3779B97F4A7C15)
    }

    pub fn next_f64(&mut self) -> f64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        (x as f64) / (u64::MAX as f64)
    }

    fn pick<'a>(&mut self, items: &'a [&'a str]) -> &'a str {
        let index = (self.next_f64() * items.len() as f64) as usize;
        items[index.min(items.len() - 1)]
    }
}

fn typing_multiplier(message_type: MessageType) -> f64 {
    match message_type {
        MessageType::Emotional => 1.5,
        MessageType::Flirty => 1.3,
        MessageType::Factual => 0.7,
        MessageType::Angry => 0.5,
        MessageType::Playful => 1.1,
        MessageType::Comfort => 1.2,
        MessageType::Casual => 1.0,
    }
}

pub fn process(content: &str, message_type: MessageType) -> Humanized {
    let mut rng = Rng::new();

    // 审计修复：整条回复换成单个 emoji 只在短句上做。原先不看长度，30% 概率把一段完整回答
    // 直接吞成一个「😊」，用户提问却什么也没得到。
    if content.chars().count() <= 20 && rng.next_f64() < 0.03 {
        return Humanized {
            content: rng.pick(EMOJIS).to_string(),
            is_emoji_only: true,
            should_recall: false,
            should_long_delay: false,
            typing_delay: 500,
        };
    }

    let mut processed = content.to_string();
    if rng.next_f64() < 0.03 {
        let candidates: Vec<(&str, &str)> = TYPOS
            .iter()
            .copied()
            .filter(|(original, _)| processed.contains(original))
            .collect();
        if let Some((original, typo)) =
            candidates.get((rng.next_f64() * candidates.len() as f64) as usize)
        {
            processed = processed.replacen(original, typo, 1);
        }
    }

    processed = deduplicate(&processed);
    let base_delay = processed.chars().count() as f64 * 50.0;
    let jitter = 0.7 + rng.next_f64() * 0.6;
    let typing_delay = (base_delay * typing_multiplier(message_type) * jitter)
        .round()
        .clamp(500.0, 5000.0) as u64;

    Humanized {
        content: processed,
        is_emoji_only: false,
        should_recall: rng.next_f64() < 0.02,
        should_long_delay: rng.next_f64() < 0.02,
        typing_delay,
    }
}

fn is_punctuation(ch: char) -> bool {
    matches!(
        ch,
        '。' | '！' | '？' | '.' | '!' | '?' | '\n' | '～' | '…' | '，' | ',' | '、' | '；' | ';'
    )
}

fn deduplicate(content: &str) -> String {
    let mut sentences: Vec<String> = Vec::new();
    let mut current = String::new();
    for ch in content.chars() {
        current.push(ch);
        if is_punctuation(ch) {
            sentences.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        sentences.push(current);
    }

    let mut seen: Vec<String> = Vec::new();
    let mut result = String::new();
    for sentence in sentences {
        let key: String = sentence
            .chars()
            .filter(|ch| !is_punctuation(*ch) && !ch.is_whitespace())
            .collect();
        if key.is_empty() {
            result.push_str(&sentence);
            continue;
        }
        if seen.contains(&key) || seen.iter().any(|old| char_similarity(&key, old) > 0.7) {
            continue;
        }
        seen.push(key);
        result.push_str(&sentence);
    }
    result
}

fn char_similarity(a: &str, b: &str) -> f64 {
    if a == b {
        return 1.0;
    }
    let short: Vec<char> = a.chars().collect();
    let long: Vec<char> = b.chars().collect();
    if short.is_empty() || long.is_empty() {
        return 0.0;
    }
    let (short, long) = if short.len() <= long.len() {
        (short, long)
    } else {
        (long, short)
    };
    if (short.len() as f64) / (long.len() as f64) < 0.5 {
        return 0.0;
    }
    let mut counts: HashMap<char, usize> = HashMap::new();
    for ch in &short {
        *counts.entry(*ch).or_insert(0) += 1;
    }
    let mut intersection = 0usize;
    for ch in &long {
        if let Some(count) = counts.get_mut(ch) {
            if *count > 0 {
                intersection += 1;
                *count -= 1;
            }
        }
    }
    (2 * intersection) as f64 / (short.len() + long.len()) as f64
}

/// 长文判定（1.0.18 长文单气泡，与前端 model-window.ts isLongFormReply 同口径）：
/// 正文 ≥160 字 / 非空行 ≥5 行 / 含块级 Markdown（分隔线/标题/列表/代码围栏）
/// 任一命中即长文，整段一条气泡不分条——分条会切碎 **粗体** 与块级结构。
pub fn is_long_form(message: &str) -> bool {
    let t = message.trim();
    if t.is_empty() {
        return false;
    }
    if t.chars().count() >= 160 {
        return true;
    }
    let lines: Vec<&str> = t.lines().filter(|l| !l.trim().is_empty()).collect();
    if lines.len() >= 5 {
        return true;
    }
    lines.iter().any(|line| {
        let l = line.trim();
        if l.starts_with("```") {
            return true;
        }
        if l.len() >= 3
            && (l.chars().all(|c| c == '-')
                || l.chars().all(|c| c == '*')
                || l.chars().all(|c| c == '_'))
        {
            return true;
        }
        // 标题：#{1,6} + 空格
        let hashes = l.chars().take_while(|c| *c == '#').count();
        if (1..=6).contains(&hashes)
            && l[hashes..].starts_with(char::is_whitespace)
            && !l[hashes..].trim().is_empty()
        {
            return true;
        }
        // 列表：-/*/+ 或 1. / 1) + 空格
        let mut chars = l.chars();
        match chars.next() {
            Some('-' | '*' | '+') => {
                let rest = chars.as_str();
                rest.starts_with(char::is_whitespace) && !rest.trim().is_empty()
            }
            Some(c) if c.is_ascii_digit() => {
                let digits = l.chars().take_while(|c| c.is_ascii_digit()).count();
                if digits > 3 {
                    return false;
                }
                let rest = &l[digits..];
                (rest.starts_with(". ") || rest.starts_with(") "))
                    && !rest[2..].trim().is_empty()
            }
            _ => false,
        }
    })
}

/// 真人聊天：短闲聊按句号/感叹号/问号拆分后每 1-2 句合并为一条；
/// 长文（is_long_form）整段单条，不分条。
pub fn split_message(message: &str) -> Vec<String> {
    if is_long_form(message) {
        return vec![message.to_string()];
    }
    if message.chars().count() < 15 {
        return vec![message.to_string()];
    }
    let mut sentences: Vec<String> = Vec::new();
    let mut current = String::new();
    for ch in message.chars() {
        current.push(ch);
        if matches!(ch, '。' | '！' | '？' | '~' | '～') {
            sentences.push(std::mem::take(&mut current));
        }
    }
    if !current.trim().is_empty() {
        sentences.push(current);
    }
    if sentences.len() <= 1 {
        return vec![message.to_string()];
    }
    sentences.chunks(2).map(|chunk| chunk.concat()).collect()
}

#[cfg(test)]
mod tests {
    use super::{is_long_form, split_message};

    #[test]
    fn short_chat_still_splits() {
        let parts = split_message("第一条分句。第二条分句！第三条分句。第四条分句？");
        assert_eq!(parts.len(), 2);
        assert!(!is_long_form("好呀。那就这么定了！"));
    }

    #[test]
    fn long_form_single_bubble() {
        // ≥160 字长文不分条
        let long = "这是一段很长的回复。".repeat(20);
        assert!(is_long_form(&long));
        assert_eq!(split_message(&long).len(), 1);
        // 块级 Markdown 不分条，** 不被切碎
        let md = "前言第一句。\n---\n**结论**在这里。第二句。第三句。";
        assert!(is_long_form(md));
        assert_eq!(split_message(md), vec![md.to_string()]);
        assert!(is_long_form("# 标题\n正文。"));
        assert!(is_long_form("- 第一项\n- 第二项"));
        assert!(is_long_form("一\n二\n三\n四\n五"));
    }
}
