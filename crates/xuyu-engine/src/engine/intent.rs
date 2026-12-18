// IntentClassifier.ts → intent.rs
// 规则预判：白名单直走模型；纯应答/纯表情/超短消息走模板；其余走模型。

use crate::engine::humanizer::Rng;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IntentAction {
    Skip,
    TemplateReply,
    DelayedReply,
    ModelReply,
}

#[derive(Debug, Clone)]
pub struct IntentResult {
    pub action: IntentAction,
    pub template: Option<String>,
}

const ACK_PATTERN: &[&str] = &[
    "嗯",
    "哦",
    "好",
    "ok",
    "OK",
    "嗯嗯",
    "好的",
    "行",
    "可以",
    "知道了",
    "收到",
    "好嘞",
    "好叭",
    "哈哈",
    "嘿嘿",
];

const MODEL_WHITELIST: &[&str] = &[
    "早安",
    "晚安",
    "早上好",
    "晚上好",
    "你好",
    "在吗",
    "在不在",
    "干嘛",
    "干嘛呢",
    "干嘛呀",
    "怎么了",
    "怎么啦",
    "怎么了你",
    "想你",
    "想你了",
    "喜欢你",
    "爱你",
    "我爱你",
    "讨厌",
    "无聊",
    "好无聊",
    "好累",
    "累了",
    "饿了",
    "困了",
    "开心",
    "难过",
    "生气",
    "害怕",
    "伤心",
    "谢谢",
    "感谢",
    "对不起",
    "抱歉",
    "help",
    "hi",
    "hello",
];

const ACK_REPLIES: &[&str] = &["嗯嗯", "好的", "收到", "好嘞", "👌", "👍"];
const SHORT_REPLIES: &[&str] = &["嗯？", "怎么啦", "？"];

fn emoji_map(trimmed: &str) -> Option<&'static str> {
    match trimmed {
        "😊" => Some("😊"),
        "😂" => Some("😂"),
        "❤️" => Some("❤️"),
        "👍" => Some("👍"),
        "🥰" => Some("🥰"),
        "😭" => Some("😢"),
        _ => None,
    }
}

fn is_emoji_only(text: &str) -> bool {
    !text.is_empty()
        && text
            .chars()
            .all(|ch| ch.is_whitespace() || !ch.is_alphanumeric())
}

fn pick<'a>(items: &'a [&'a str], rng: &mut Rng) -> String {
    let index = (rng.next_f64() * items.len() as f64) as usize;
    items[index.min(items.len() - 1)].to_string()
}

pub fn classify(content: &str) -> IntentResult {
    let trimmed = content.trim();
    let mut rng = Rng::new();

    if MODEL_WHITELIST.contains(&trimmed) {
        return IntentResult {
            action: IntentAction::ModelReply,
            template: None,
        };
    }
    if ACK_PATTERN.contains(&trimmed) {
        if rng.next_f64() < 0.3 {
            return IntentResult {
                action: IntentAction::Skip,
                template: None,
            };
        }
        return IntentResult {
            action: IntentAction::TemplateReply,
            template: Some(pick(ACK_REPLIES, &mut rng)),
        };
    }
    if is_emoji_only(trimmed) {
        return IntentResult {
            action: IntentAction::TemplateReply,
            template: Some(emoji_map(trimmed).unwrap_or(trimmed).to_string()),
        };
    }
    if trimmed.chars().count() <= 2 && !trimmed.is_empty() {
        return IntentResult {
            action: IntentAction::TemplateReply,
            template: Some(pick(SHORT_REPLIES, &mut rng)),
        };
    }
    IntentResult {
        action: IntentAction::ModelReply,
        template: None,
    }
}

/// 碰一碰规则：^碰了碰.*?(?:的(.+))?$
/// 兼容旧版「拍了拍」写法，历史消息/旧习惯输入仍可触发。
pub fn pat_target(content: &str) -> Option<String> {
    let trimmed = content.trim();
    let rest = trimmed
        .strip_prefix("碰了碰")
        .or_else(|| trimmed.strip_prefix("拍了拍"))?;
    rest.find('的')
        .map(|index| rest[index + '的'.len_utf8()..].trim().to_string())
}

pub fn pat_reply(target: &str) -> String {
    if target.is_empty() {
        "碰了碰你的肩膀，乖~".to_string()
    } else {
        format!("碰了碰{}的肩膀，乖~", target)
    }
}
