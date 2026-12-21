// 豆包情感系统识别层（净室复现，对应 emotion_system.py）。
// 中文情感词典 valence/arousal/权重 + 否定衰减 + 程度副词放大 + 感叹号提唤醒；
// LISTEN -> LABEL -> SUPPORT 三态机，跨轮强度衰减 0.82，情绪切换重新 LABEL；
// 生成层：共情句 + 复述确认 + 每轮仅一条建议，NEUTRAL_BAN 过滤说教句式。
// 本文件只做本地识别与状态推进，不接外部情感分类模型、不碰 learning 桩。

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

/// 识别信号：与 emotion_system.py 的 recognize() 返回结构一致。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmotionSignal {
    pub label: String,
    pub intensity: f64,
    pub valence: f64,
    pub arousal: f64,
}

impl Default for EmotionSignal {
    fn default() -> Self {
        Self {
            label: "未知".to_string(),
            intensity: 0.0,
            valence: 0.0,
            arousal: 0.0,
        }
    }
}

impl EmotionSignal {
    /// 把中文情感标签映射成上游 EmotionFSM.ts 的 userEmotion 枚举
    /// （angry / sad / happy / excited），交给 11 维状态机叠加。
    pub fn user_emotion(&self) -> Option<&'static str> {
        match self.label.as_str() {
            "悲伤" | "孤单" | "忧郁" | "思念" | "焦虑" | "紧张" => Some("sad"),
            "愤怒" => Some("angry"),
            "快乐" | "治愈" | "希望" | "浪漫" | "甜蜜" | "平静" => Some("happy"),
            "兴奋" => Some("excited"),
            _ => None,
        }
    }
}

/// 暴露给 chat_engine 的单轮生成提示（共情句 + 复述确认 + 单条建议）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponseHint {
    pub stage: String,
    pub label: String,
    pub text: String,
    pub confirmed: bool,
}

/// 三态机跨轮状态。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoubaoState {
    pub label: String,
    pub valence: f64,
    pub arousal: f64,
    pub intensity: f64,
    pub stage: String,
    pub confirmed: bool,
    pub turns: u32,
    pub history: Vec<String>,
}

impl Default for DoubaoState {
    fn default() -> Self {
        Self {
            label: "未知".to_string(),
            valence: 0.0,
            arousal: 0.0,
            intensity: 0.0,
            stage: "LISTEN".to_string(),
            confirmed: false,
            turns: 0,
            history: Vec::new(),
        }
    }
}

// ---------------------------------------------------------------------------
// 1. 情感词典：(词, 标签, valence, arousal, 基础权重)
//    覆盖焦急/焦虑/难过/崩溃/开心/愤怒/思念等，与 emotion_system.py 对齐。
// ---------------------------------------------------------------------------
const LEXICON: &[(&str, &str, f64, f64, f64)] = &[
    ("难过", "悲伤", -0.85, 0.45, 1.0),
    ("伤心", "悲伤", -0.85, 0.45, 1.0),
    ("崩溃", "悲伤", -0.95, 0.90, 1.3),
    ("哭", "悲伤", -0.80, 0.70, 1.1),
    ("委屈", "悲伤", -0.75, 0.55, 1.0),
    ("失落", "悲伤", -0.70, 0.40, 0.9),
    ("孤独", "孤单", -0.75, 0.35, 1.0),
    ("孤单", "孤单", -0.75, 0.35, 1.0),
    ("想念", "思念", -0.35, 0.40, 0.9),
    ("思念", "思念", -0.35, 0.40, 0.9),
    ("焦急", "焦虑", -0.78, 0.82, 1.1),
    ("焦虑", "焦虑", -0.75, 0.80, 1.1),
    ("紧张", "焦虑", -0.60, 0.85, 1.0),
    ("担心", "焦虑", -0.55, 0.65, 0.9),
    ("压力", "焦虑", -0.70, 0.75, 1.0),
    ("愤怒", "愤怒", -0.80, 0.95, 1.2),
    ("生气", "愤怒", -0.75, 0.90, 1.1),
    ("烦", "愤怒", -0.60, 0.75, 0.9),
    ("讨厌", "愤怒", -0.65, 0.70, 0.9),
    ("失望", "忧郁", -0.70, 0.45, 1.0),
    ("忧郁", "忧郁", -0.70, 0.35, 1.0),
    ("疲惫", "忧郁", -0.55, 0.25, 0.8),
    ("累", "忧郁", -0.50, 0.30, 0.7),
    ("害怕", "紧张", -0.70, 0.85, 1.1),
    ("恐惧", "紧张", -0.85, 0.95, 1.2),
    ("开心", "快乐", 0.85, 0.70, 1.1),
    ("高兴", "快乐", 0.85, 0.70, 1.1),
    ("快乐", "快乐", 0.85, 0.65, 1.0),
    ("兴奋", "兴奋", 0.80, 0.95, 1.2),
    ("治愈", "治愈", 0.70, 0.30, 1.0),
    ("希望", "希望", 0.65, 0.50, 1.0),
    ("浪漫", "浪漫", 0.75, 0.45, 1.0),
    ("甜蜜", "甜蜜", 0.80, 0.40, 1.0),
    ("平静", "平静", 0.30, 0.15, 0.8),
    ("放松", "平静", 0.45, 0.20, 0.9),
    ("感激", "快乐", 0.75, 0.45, 1.0),
    ("谢谢", "快乐", 0.60, 0.35, 0.8),
];

/// 否定词：出现在情感词前 4 字窗口内时权重 ×0.5（保守衰减，不反向）。
const NEGATIONS: &[&str] = &["不", "没", "别", "无", "并非", "并不"];

/// 程度副词：很/非常/特别 → ×1.5；弱化词按 python 原值。
const AMPLIFIERS: &[(&str, f64)] = &[
    ("很", 1.5),
    ("非常", 1.5),
    ("特别", 1.5),
    ("超级", 1.5),
    ("太", 1.5),
    ("真的", 1.3),
    ("好", 1.2),
    ("有点", 0.6),
    ("稍微", 0.5),
];

const DISCLOSURE_CUES: &[&str] = &[
    "最近", "总是", "一直", "不知如何", "怎么办", "好累", "受不了", "不知道", "想说", "其实", "每次",
];

const LISTEN: &[&str] = &["我在听，你慢慢说。", "嗯，我听着呢。", "愿意多说一点吗？我在这儿。"];
const NEUTRAL_BAN: &[&str] = &[
    "你这样想不对", "你想太多了", "这有什么好", "你应该", "不该", "你不应该", "你要学会",
];

const EMPATHY: &[(&str, &[&str])] = &[
    ("悲伤", &["听起来你真的很难过。", "这一定不好受，我在这儿听你说。"]),
    ("孤单", &["一个人扛着的感觉挺难的。", "那种没人接住的感觉，我懂。"]),
    ("焦虑", &["心里一直悬着，确实很消耗人。", "你担心的事情听起来不轻。"]),
    ("愤怒", &["这确实让人火大。", "换我大概也会生气。"]),
    ("忧郁", &["这种提不起劲的状态，很磨人。", "你已经撑了很久了。"]),
    ("紧张", &["那种忐忑的感觉我收到了。", "先别急，我们慢慢说。"]),
    ("思念", &["想念一个人时，心里会空一块。", "你在意的人，一定也在意你。"]),
    ("快乐", &["听你这么说，我也跟着高兴。", "这份开心值得被记住。"]),
    ("兴奋", &["这股劲儿太感染人了！", "我都能感觉到你的期待。"]),
    ("治愈", &["能被这样温柔地接住，真好。", "这一刻很珍贵。"]),
    ("希望", &["你愿意往亮处看，这本身就很有力量。", "这个盼头很珍贵。"]),
    ("浪漫", &["这份心意很动人。", "听起来很温暖。"]),
    ("甜蜜", &["甜到我了。", "这份小确幸值得好好留着。"]),
    ("平静", &["这样的状态挺舒服的。", "能安安静静待着，也很好。"]),
    ("愤怒_默认", &["我听到了。", "嗯，我在。"]),
];

const SUGGESTIONS: &[(&str, &str)] = &[
    ("悲伤", "如果愿意，可以先跟我说说最让你难受的那一部分。"),
    ("孤单", "要不要说说，此刻你最想谁在身边？"),
    ("焦虑", "我们先把最担心的那一件事写下来，好吗？"),
    ("愤怒", "先给自己几分钟缓一缓，再决定要不要回应。"),
    ("忧郁", "今天只做一件小事就好，比如喝口水。"),
    ("紧张", "试着慢慢吸气四秒、呼气六秒，我在陪你。"),
    ("思念", "可以给那个人发一句很短的话，不用想太多。"),
];

fn empathy_for(label: &str) -> &'static [&'static str] {
    EMPATHY
        .iter()
        .find(|(key, _)| *key == label)
        .map(|(_, lines)| *lines)
        .unwrap_or_else(|| EMPATHY.last().map(|e| e.1).unwrap_or(&[]))
}

fn suggestion_for(label: &str) -> Option<&'static str> {
    SUGGESTIONS
        .iter()
        .find(|(key, _)| *key == label)
        .map(|(_, text)| *text)
}

fn describe(label: &str) -> &'static str {
    match label {
        "悲伤" => "很难过",
        "焦虑" => "挺焦虑",
        "愤怒" => "有些生气",
        "孤单" => "觉得孤单",
        "忧郁" => "有点低落",
        "思念" => "在想念谁",
        "紧张" => "有点紧张",
        "快乐" => "很开心",
        "兴奋" => "很兴奋",
        _ => "有情绪波动",
    }
}

/// 稳定选取（不用 HashMap 随机 hash，保证测试可复现）。
fn pick<'a>(items: &'a [&'a str], text: &str) -> &'a str {
    let sum: u64 = text.chars().map(|c| c as u64).sum();
    items[(sum as usize) % items.len()]
}

/// NEUTRAL_BAN：过滤说教句式（不评价、不说教）。
pub fn sanitize_reply(reply: &str) -> String {
    let mut out = reply.to_string();
    for bad in NEUTRAL_BAN {
        out = out.replace(bad, "");
    }
    out
}

fn is_confirmation(text: &str) -> bool {
    ["是", "对", "嗯", "没错", "确实", "就是"]
        .iter()
        .any(|key| text.contains(key))
}

fn has_disclosure_cue(text: &str) -> bool {
    DISCLOSURE_CUES.iter().any(|cue| text.contains(cue))
}

// ---------------------------------------------------------------------------
// 2. 识别
// ---------------------------------------------------------------------------
pub fn analyze_user_emotion(content: &str) -> EmotionSignal {
    let chars: Vec<char> = content.chars().collect();
    let mut scores: HashMap<String, f64> = HashMap::new();
    let mut val_sum = 0.0;
    let mut aro_sum = 0.0;
    let mut w_sum = 0.0;

    for &(word, label, valence, arousal, base) in LEXICON {
        let needle: Vec<char> = word.chars().collect();
        if needle.is_empty() || needle.len() > chars.len() {
            continue;
        }
        for start in 0..=chars.len() - needle.len() {
            if chars[start..start + needle.len()] != needle[..] {
                continue;
            }
            let mut weight = base;
            let window: String = chars[start.saturating_sub(4)..start].iter().collect();
            for neg in NEGATIONS {
                if window.contains(neg) {
                    weight *= 0.5;
                }
            }
            for (amp, factor) in AMPLIFIERS {
                if window.contains(amp) {
                    weight *= factor;
                }
            }
            *scores.entry(label.to_string()).or_insert(0.0) += weight;
            val_sum += valence * weight;
            aro_sum += arousal * weight;
            w_sum += weight;
        }
    }

    let bangs = content.chars().filter(|c| *c == '!' || *c == '！').count();
    if bangs >= 2 {
        let max_score = scores.values().copied().fold(0.0, f64::max);
        aro_sum += 0.3 * max_score;
    }

    if scores.is_empty() {
        return EmotionSignal::default();
    }

    let label = scores
        .iter()
        .max_by(|a, b| a.1.partial_cmp(b.1).unwrap_or(std::cmp::Ordering::Equal))
        .map(|(k, _)| k.clone())
        .unwrap_or_else(|| "未知".to_string());
    let intensity = (scores[&label] / 2.0).min(1.0);
    let valence = if w_sum > 0.0 { val_sum / w_sum } else { 0.0 };
    let arousal = if w_sum > 0.0 { (aro_sum / w_sum).min(1.0) } else { 0.0 };

    EmotionSignal {
        label,
        intensity,
        valence,
        arousal,
    }
}

// ---------------------------------------------------------------------------
// 3. 三态机推进 + 生成
// ---------------------------------------------------------------------------
impl DoubaoState {
    /// 推进状态机并返回本轮生成提示。
    pub fn step(&mut self, content: &str, rec: &EmotionSignal) -> String {
        // 确认语先于情绪词判定：回答"嗯，是的"时本轮无情感词，
        // 但这是对上一轮"我理解得对吗？"的确认，必须推进 LABEL -> SUPPORT。
        if self.stage == "LABEL" && is_confirmation(content) && self.label != "未知" {
            self.confirmed = true;
            self.stage = "SUPPORT".to_string();
        } else if rec.label != "未知" && rec.intensity >= 0.18 {
            if self.label != "未知" && self.label != rec.label {
                self.stage = "LABEL".to_string();
                self.confirmed = false;
            }
            self.label = rec.label.clone();
            self.valence = rec.valence;
            self.arousal = rec.arousal;
            self.intensity = self.intensity.max(rec.intensity);
            self.history.push(rec.label.clone());
            if self.stage == "LISTEN" {
                self.stage = "LABEL".to_string();
            } else if self.stage == "LABEL" && is_confirmation(content) {
                self.confirmed = true;
                self.stage = "SUPPORT".to_string();
            } else if self.stage == "SUPPORT" {
                self.intensity = self.intensity.max(rec.intensity); // 情绪重燃
            }
        } else if has_disclosure_cue(content) && self.stage == "LISTEN" {
            self.stage = "LISTEN".to_string();
        } else {
            self.intensity *= 0.82;
            self.arousal *= 0.82;
            self.turns += 1;
            if self.intensity < 0.06 && self.stage != "LISTEN" {
                self.stage = "LISTEN".to_string();
                self.confirmed = false;
            }
            // M5 修复轮 P1-35：情绪 label 不重置——旧实现强度衰减到阈值只回 LISTEN，
            // label 保留旧值，共情提示（按 label 注入）永远沿用上一次情绪。
            // 衰减至阈值即重置 label/valence 回「未知」基线。
            if self.intensity < 0.06 {
                self.label = "未知".to_string();
                self.valence = 0.0;
            }
        }

        self.generate(content, rec)
    }

    pub fn generate(&self, content: &str, rec: &EmotionSignal) -> String {
        if self.stage == "LISTEN" {
            return pick(LISTEN, content).to_string();
        }
        if rec.label == "未知" && self.label == "未知" {
            return "我在听，你接着说。".to_string();
        }

        let label = if EMPATHY.iter().any(|(key, _)| *key == self.label) {
            self.label.as_str()
        } else {
            "愤怒_默认"
        };
        let mut parts = vec![pick(empathy_for(label), content).to_string()];
        if rec.label != "未知" && (self.stage == "LABEL" || !self.confirmed) {
            parts.push(format!("你提到自己{}，我理解得对吗？", describe(label)));
        }
        if self.stage == "SUPPORT" || (self.confirmed && rec.label != "未知") {
            if let Some(suggestion) = suggestion_for(label) {
                parts.push(suggestion.to_string());
            }
        }

        sanitize_reply(&parts.join(""))
    }

    /// 供持久化层读取的提示快照。
    pub fn hint(&self, text: String) -> ResponseHint {
        ResponseHint {
            stage: self.stage.clone(),
            label: self.label.clone(),
            text,
            confirmed: self.confirmed,
        }
    }
}
