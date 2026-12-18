// SamplingStrategy.ts → sampling.rs
// 消息分类 + 差异化 temperature/top_p/frequency_penalty/presence_penalty。

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MessageType {
    Emotional,
    Factual,
    Flirty,
    Comfort,
    Angry,
    Playful,
    Casual,
}

impl MessageType {
    pub fn as_str(self) -> &'static str {
        match self {
            MessageType::Emotional => "emotional",
            MessageType::Factual => "factual",
            MessageType::Flirty => "flirty",
            MessageType::Comfort => "comfort",
            MessageType::Angry => "angry",
            MessageType::Playful => "playful",
            MessageType::Casual => "casual",
        }
    }

    pub fn chinese_name(self) -> &'static str {
        match self {
            MessageType::Emotional => "情感类",
            MessageType::Factual => "事实类",
            MessageType::Flirty => "撩人类",
            MessageType::Comfort => "安慰类",
            MessageType::Angry => "生气类",
            MessageType::Playful => "俏皮类",
            MessageType::Casual => "日常类",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SamplingParams {
    pub temperature: f64,
    pub top_p: f64,
    pub frequency_penalty: f64,
    pub presence_penalty: f64,
}

#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SamplingOverrides {
    pub temperature: Option<f64>,
    pub top_p: Option<f64>,
    pub frequency_penalty: Option<f64>,
    pub presence_penalty: Option<f64>,
}

const FLIRTY_KEYWORDS: &[&str] = &[
    "亲",
    "抱",
    "宝贝",
    "亲爱的",
    "么么",
    "mua",
    "想你",
    "喜欢你",
    "爱你",
];
const EMOTIONAL_KEYWORDS: &[&str] = &[
    "开心", "难过", "伤心", "感动", "哭", "幸福", "委屈", "紧张", "兴奋",
];
const FACTUAL_KEYWORDS: &[&str] = &["几点", "什么", "哪里", "怎么", "为什么", "多少", "叫什么"];
const PLAYFUL_KEYWORDS: &[&str] = &["哈哈", "嘿嘿", "嘻嘻", "你猜", "才不是", "哼", "切"];

fn contains_any(text: &str, keywords: &[&str]) -> bool {
    keywords.iter().any(|keyword| text.contains(keyword))
}

pub fn classify(
    user_message: &str,
    sadness: Option<f64>,
    anger: Option<f64>,
    happiness: Option<f64>,
) -> MessageType {
    if sadness.is_some_and(|value| value > 60.0) {
        return MessageType::Comfort;
    }
    if anger.is_some_and(|value| value > 50.0) {
        return MessageType::Angry;
    }
    if contains_any(user_message, FLIRTY_KEYWORDS) {
        return MessageType::Flirty;
    }
    if contains_any(user_message, EMOTIONAL_KEYWORDS) {
        return MessageType::Emotional;
    }
    if contains_any(user_message, FACTUAL_KEYWORDS) {
        return MessageType::Factual;
    }
    if contains_any(user_message, PLAYFUL_KEYWORDS) {
        return MessageType::Playful;
    }
    let _ = happiness;
    MessageType::Casual
}

pub fn get_params(message_type: MessageType) -> SamplingParams {
    match message_type {
        MessageType::Emotional => SamplingParams {
            temperature: 1.0,
            top_p: 0.95,
            frequency_penalty: 1.3,
            presence_penalty: 1.2,
        },
        MessageType::Factual => SamplingParams {
            temperature: 0.3,
            top_p: 0.8,
            frequency_penalty: 1.0,
            presence_penalty: 0.8,
        },
        MessageType::Flirty => SamplingParams {
            temperature: 1.2,
            top_p: 0.98,
            frequency_penalty: 1.5,
            presence_penalty: 1.3,
        },
        MessageType::Comfort => SamplingParams {
            temperature: 0.8,
            top_p: 0.9,
            frequency_penalty: 1.2,
            presence_penalty: 1.0,
        },
        MessageType::Angry => SamplingParams {
            temperature: 0.5,
            top_p: 0.85,
            frequency_penalty: 1.0,
            presence_penalty: 0.9,
        },
        MessageType::Playful => SamplingParams {
            temperature: 1.1,
            top_p: 0.95,
            frequency_penalty: 1.4,
            presence_penalty: 1.2,
        },
        MessageType::Casual => SamplingParams {
            temperature: 0.7,
            top_p: 0.9,
            frequency_penalty: 1.2,
            presence_penalty: 1.0,
        },
    }
}

/// CFG 覆盖与差异化采样加权融合：撩人/情感/俏皮偏采样，其余偏人设约束。
pub fn merge(
    strategy: SamplingParams,
    overrides: &SamplingOverrides,
    message_type: MessageType,
) -> SamplingParams {
    let strategy_weight = match message_type {
        MessageType::Flirty | MessageType::Emotional | MessageType::Playful => 0.7,
        _ => 0.4,
    };
    let cfg_weight = 1.0 - strategy_weight;
    SamplingParams {
        temperature: strategy.temperature * strategy_weight
            + overrides.temperature.unwrap_or(strategy.temperature) * cfg_weight,
        top_p: strategy.top_p * strategy_weight
            + overrides.top_p.unwrap_or(strategy.top_p) * cfg_weight,
        frequency_penalty: strategy
            .frequency_penalty
            .max(overrides.frequency_penalty.unwrap_or(0.0)),
        presence_penalty: strategy
            .presence_penalty
            .max(overrides.presence_penalty.unwrap_or(0.0)),
    }
}

pub fn from_params(params: &SamplingParams) -> SamplingOverrides {
    SamplingOverrides {
        temperature: Some(params.temperature),
        top_p: Some(params.top_p),
        frequency_penalty: Some(params.frequency_penalty),
        presence_penalty: Some(params.presence_penalty),
    }
}
