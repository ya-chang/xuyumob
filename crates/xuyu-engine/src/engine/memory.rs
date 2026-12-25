// neuromorphic-rp-memory → moli-min 文字记忆移植（NMAFC）。
// 只实现文字记忆：三层衰减 / LTP / REM 巩固 / 两级存储 / 倒排索引 /
// 融合检索 / 语义去重 / 快速路径 / token 预算 / 梦境整理 / 编号回溯。
// 不接入 LLM；不触碰情感、知识及其余 13 个系统。

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::{Arc, RwLock};

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::engine::MemoryContext;

// ---------------------------------------------------------------------------
// 策略参数（config.py 对照；TOKEN_BUDGET 按 moli-min 中文场景取 600）
// ---------------------------------------------------------------------------
pub const RECENT: usize = 15;
pub const RAW_MAX: usize = 500;
pub const LAMBDA_CORE: f64 = 0.0;
pub const LAMBDA_ACTIVE: f64 = 0.005;
pub const LAMBDA_EPHEMERAL: f64 = 0.69;
pub const ETA: f64 = 0.15;
pub const REM_INTERVAL: i64 = 10;
pub const K_PROMOTE: u32 = 10;
/// 压测 B1（1.0.21）：核心锚点永不降层。旧值 50 表示召回轮把 lr 超 50 轮的
/// 全部 tau0 批量降为活跃——锚点 lr 只在被召回命中时刷新，于是「问一次生日，
/// 其余锚点全灭」（10 万条模拟锚点 1796→190、答对率 4/8）。锚点语义是
/// 「始终记住」，降层只能由用户删除/编辑触发；常量保留为 0 表示禁用降层。
pub const CORE_DEMOTE_K: i64 = 0;
/// 锚点膨胀上限（压测 B9）：抽取/晋升进核心层的条数封顶，超限的新事实
/// 先落活跃层（仍可召回、不强制注入）；imp≥9（生日/约定/设定）不受此限，
/// 手动锚点（m9_ops::add_anchor 直写库）亦不受此限。
pub const CORE_ANCHOR_CAP: usize = 48;
/// 晋升门槛（压测 B9）：仅高重要度条目可由活跃晋升锚点。旧实现 k≥10
/// 无条件晋升，「地点：了湖」等 imp=5 碎片被反复命中后成锚点强制注入。
pub const PROMOTE_MIN_IMPORTANCE: i32 = 8;
pub const COMPRESS_USE: u32 = 3;
pub const COMP_WIN: usize = 30;
pub const SUMMARY_UPDATE_INTERVAL: i64 = 50;
pub const DREAM_INTERVAL: i64 = 50;
pub const DREAM_MIN_INTERVAL: i64 = 20;
pub const DREAM_MAX_INTERVAL: i64 = 100;
pub const TOP_K: usize = 5;
pub const RAW_TOP_K: usize = 8;
pub const KW_WEIGHT: f64 = 0.5;
pub const COS_WEIGHT: f64 = 1.5;
pub const IMP_WEIGHT: f64 = 0.1;
pub const K_WEIGHT: f64 = 0.05;
/// 记忆三层（锚点/活跃/临时）注入预算默认值。规格口径（2026-12-20 澄清）：
/// 上限只算三层，摘要与最近对话不占此预算（摘要另有 SUMMARY_TOKEN_BUDGET）。
/// 用户可调：settings 键 `memory.token_budget`，范围 200–2000，默认 600；
/// 读取点在壳层 chat_bridge（get_setting 后经 SendParams.memory_token_budget 传入）。
pub const TOKEN_BUDGET: usize = 600;
pub const TOKEN_BUDGET_MIN: usize = 200;
pub const TOKEN_BUDGET_MAX: usize = 2000;
/// 摘要注入独立上限默认值（不占三层预算）：摘要再多也只注入约 200 Token。
/// 用户可调：settings 键 `memory.summary_token_budget`，范围 0–1000（0=不注入摘要），
/// 默认 200；读取点在壳层 chat_bridge（经 SendParams.summary_token_budget 传入）。
pub const SUMMARY_TOKEN_BUDGET: usize = 200;
pub const SUMMARY_TOKEN_BUDGET_MIN: usize = 0;
pub const SUMMARY_TOKEN_BUDGET_MAX: usize = 1000;
/// 最近对话轮数默认值（一问一答=1 轮）：用户可调 settings 键 `chat.recent_rounds`，
/// 范围 5–100、默认 15；壳层 chat_bridge 读后换算消息窗口（轮数×2），
/// 朋友级 persona.sampling.carryTurns 显式设置时优先于此全局值。
pub const RECENT_ROUNDS_DEFAULT: usize = 15;
pub const RECENT_ROUNDS_MIN: usize = 5;
pub const RECENT_ROUNDS_MAX: usize = 100;

/// 三层注入预算钳制到用户可调范围 200–2000。
pub fn clamp_token_budget(value: usize) -> usize {
    value.clamp(TOKEN_BUDGET_MIN, TOKEN_BUDGET_MAX)
}

/// 解析 settings `memory.token_budget` 原始值：缺失/非法回默认 600，越界钳制。
pub fn parse_token_budget(raw: Option<&str>) -> usize {
    raw.and_then(|v| v.trim().parse::<i64>().ok())
        .map(|n| clamp_token_budget(n.max(0) as usize))
        .unwrap_or(TOKEN_BUDGET)
}

/// 摘要注入上限钳制到用户可调范围 0–1000（0=不注入摘要）。
pub fn clamp_summary_token_budget(value: usize) -> usize {
    value.clamp(SUMMARY_TOKEN_BUDGET_MIN, SUMMARY_TOKEN_BUDGET_MAX)
}

/// 解析 settings `memory.summary_token_budget` 原始值：缺失/非法回默认 200，越界钳制。
pub fn parse_summary_token_budget(raw: Option<&str>) -> usize {
    raw.and_then(|v| v.trim().parse::<i64>().ok())
        .map(|n| clamp_summary_token_budget(n.max(0) as usize))
        .unwrap_or(SUMMARY_TOKEN_BUDGET)
}

/// 最近对话轮数钳制到用户可调范围 5–100。
pub fn clamp_recent_rounds(value: usize) -> usize {
    value.clamp(RECENT_ROUNDS_MIN, RECENT_ROUNDS_MAX)
}

/// 解析 settings `chat.recent_rounds` 原始值：缺失/非法回默认 15 轮，越界钳制。
pub fn parse_recent_rounds(raw: Option<&str>) -> usize {
    raw.and_then(|v| v.trim().parse::<i64>().ok())
        .map(|n| clamp_recent_rounds(n.max(0) as usize))
        .unwrap_or(RECENT_ROUNDS_DEFAULT)
}
pub const SUMMARY_CHAR_CAP: usize = 100;
/// 单条检索命中的字符上限：命中条目永不裁剪数量，但限制单条长度以免挤爆预算。
pub const RELEVANT_CHAR_CAP: usize = 120;
/// 1.0.22 长句锚点压缩：锚点入库短式上限（字符）。抽取事实本就短，长句主要
/// 来自约定/设定整句与摘要晋升——存短式后 48 条锚点才可能装进 600 预算；
/// 原文仍可经 src_ids 回溯 raw，不靠锚点正文保存全文。
pub const ANCHOR_STORE_CHAR_CAP: usize = 40;
/// 注入时锚点为活跃/临时层预留的预算比例（1/5，钳制 40–150 token）：
/// 锚点再多也不得把相关记忆饿死（旧实现锚点先占满、活跃全裁）。
pub const ANCHOR_ACTIVE_RESERVE_DIV: usize = 5;
pub const MEM_DEDUP_THRESHOLD: f64 = 0.80;
/// 1.0.31 B 融入 S1：标题卡字符上限（本地规则生成，零 Token）。
/// 标题卡 = 「实体/标签+属性+值」短式，注入密度约为全文 3 倍量级；
/// 全文仍存条目 c，命中时按需展开（S2），溯源靠 src_ids（S4）。
pub const TITLE_CARD_CHAR_CAP: usize = 24;
/// 1.0.31 B 融入 S2：单轮命中展开全文的记忆条目上限（其余命中只注标题卡）。
pub const EXPAND_HIT_MAX: usize = 3;
/// 1.0.31 B 融入 S3：superseded 旧条目保留上限（可查不注入，超限删最旧防膨胀）。
pub const SUPERSEDED_KEEP_MAX: usize = 200;
pub const VEC_DIM: usize = 256;
pub const COS_MIN: f64 = 0.05;
pub const LOCAL_SUMMARY_MAX_CHARS: usize = 120;
pub const MIN_KW_COMP: usize = 2;
pub const STOP_CHARS: &str =
    "的第件事详细内容回应我们你们他她它们和与及或是在有没不也都很就还要去来能会做说看给带";

pub const TAU_CORE: u8 = 0;
pub const TAU_ACTIVE: u8 = 1;
pub const TAU_EPHEMERAL: u8 = 2;

const RECALL_HINTS: &[&str] = &[
    "还记得",
    "记得吗",
    "之前",
    "上次",
    "说过",
    "那个",
    "之前说",
    "之前聊",
    "之前提",
    "你说过",
    "我们说",
    "约定",
    "他",
    "她",
    "它",
    "那件事",
    "那个人",
    "为什么",
    "怎么",
    "后来",
    "然后呢",
    "继续说",
    "那时候",
    "那时候的事",
    "当时",
    "从前",
    "早先",
    "之前的事",
    "那回",
    "那阵",
    "上次聊的",
    "之前聊的",
    "提到的",
    "说过的",
];
const NO_RECALL_PATTERNS: &[&str] = &[
    "^(你好|嗨|哈喽|hi|hello|早|晚安|再见|拜拜|谢谢|感谢)",
    "(?i)^(好的|嗯|哦|啊|哦哦|嗯嗯|ok|okay)",
    "^(在吗|在么|在不在)",
    "^(继续|好的吧|知道了)",
];
const RECALL_QUESTION_WORDS: &[&str] = &[
    "怎么",
    "为什么",
    "如何",
    "哪",
    "哪个",
    "什么时候",
    "在哪",
    "哪里",
    "多少",
    "怎样",
];
const RECALL_PAST_REFS: &[&str] = &[
    "后来",
    "然后",
    "接着",
    "再然后",
    "最后",
    "结果怎样",
    "怎么样了",
    "后来呢",
];
const VAGUE_REFS: &[&str] = &[
    "那时候",
    "那回",
    "当时",
    "从前",
    "早先",
    "之前的事",
    "提到的",
    "说过的",
    "聊过的",
];

// ---------------------------------------------------------------------------
// 数据结构
// ---------------------------------------------------------------------------
fn one() -> f64 {
    1.0
}
fn five() -> i32 {
    5
}
fn active_tau() -> u8 {
    TAU_ACTIVE
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RawMessage {
    pub id: i64,
    pub r: String,
    pub c: String,
    pub ts: i64,
    #[serde(rename = "use", default)]
    pub uses: u32,
    #[serde(default)]
    pub lr: i64,
}

/// sum / mem 两个桶共用同一条目结构；缺失字段按上游默认值反序列化。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Entry {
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
    #[serde(default = "one")]
    pub w: f64,
    #[serde(default)]
    pub k: u32,
    #[serde(default = "active_tau")]
    pub tau: u8,
    /// 可读层级名；持久化时由 tau 同步（CoreAnchor/ActiveContext/EphemeralState）。
    #[serde(default)]
    pub layer: String,
    #[serde(default)]
    pub lr: i64,
    #[serde(default = "five")]
    pub imp: i32,
    #[serde(default)]
    pub lu: i64,
    #[serde(default)]
    pub state: String,
    /// V4 摘要来源（local/llm）；mem 条目留空。桌面无此字段，缺失按 local。
    #[serde(default)]
    pub method: String,
    /// 摘要真实 token 用量（LLM 摘要 = API usage；服务商未返回 / 本地抽取摘要 = None）。
    /// M2 审计⑥：不得用估算值冒充，None 落库为 NULL 并由 UI 明示。
    #[serde(default)]
    pub tokens: Option<i64>,
    /// 1.0.31 B 融入 S1：本地规则标题卡（零 Token），落 memories.meta.title；
    /// 旧数据为空，注入时懒生成（title_card()）。摘要条目留空。
    #[serde(default)]
    pub title: String,
}

/// 1.0.31 B 融入 S1：本地规则生成标题卡（零 Token）。
/// 已是「标签：值」骨架或 AI· 前缀的直接压缩短式；自由文本补类别前缀
/// 形成「类别·要点」。上限 TITLE_CARD_CHAR_CAP 字，关键值（数字/否定/
/// 约定分句）由 compress_anchor_text 的分句选句保留。
pub fn make_title_card(category: &str, content: &str) -> String {
    let body = compress_anchor_text(content, TITLE_CARD_CHAR_CAP);
    let cat = category.trim();
    if cat.is_empty()
        || cat == "anchor"
        || cat == "AI自述"
        || body.contains('：')
        || body.starts_with("AI·")
        || body.starts_with(cat)
    {
        return body;
    }
    let room = TITLE_CARD_CHAR_CAP.saturating_sub(cat.chars().count() + 1).max(4);
    format!("{cat}·{}", compress_anchor_text(content, room))
}

pub fn layer_name(tau: u8) -> &'static str {
    match tau {
        TAU_CORE => "CoreAnchor",
        TAU_EPHEMERAL => "EphemeralState",
        _ => "ActiveContext",
    }
}

fn sync_layers(sess: &mut SessionMemory) {
    for item in sess.sum.iter_mut().chain(sess.mem.iter_mut()) {
        item.layer = layer_name(item.tau).to_string();
    }
}

impl Entry {
    pub fn new_memory(category: &str, content: &str, importance: i32, cur: i64) -> Self {
        Self {
            c: content.to_string(),
            cat: category.to_string(),
            from: 0,
            to: 0,
            src_ids: Vec::new(),
            seq: 0,
            ts: now(),
            w: 1.0,
            k: 0,
            tau: TAU_ACTIVE,
            layer: layer_name(TAU_ACTIVE).to_string(),
            lr: cur,
            imp: importance,
            lu: now(),
            state: String::new(),
            method: String::new(),
            tokens: None,
            title: make_title_card(category, content),
        }
    }

    /// 1.0.31 B 融入 S3：被同槽位新值替代的旧条目（保留可查、不注入/不检索）。
    /// mem 条目 state 字段此前未用，借作 supersede 标记，落 memories.meta.state。
    pub fn is_superseded(&self) -> bool {
        self.state == "superseded"
    }

    /// 标题卡（旧数据懒生成，零 Token）。
    pub fn title_card(&self) -> String {
        if self.title.trim().is_empty() {
            make_title_card(&self.cat, &self.c)
        } else {
            self.title.clone()
        }
    }

    pub fn new_summary(
        digest: &str,
        from: i64,
        to: i64,
        src_ids: Vec<i64>,
        seq: usize,
        cur: i64,
    ) -> Self {
        Self {
            c: digest.to_string(),
            cat: String::new(),
            from,
            to,
            src_ids,
            seq,
            ts: now(),
            w: 1.0,
            k: 0,
            tau: TAU_ACTIVE,
            layer: layer_name(TAU_ACTIVE).to_string(),
            lr: cur,
            imp: 5,
            lu: now(),
            state: "done".to_string(),
            method: "local".to_string(),
            tokens: None,
            title: String::new(),
        }
    }
}

/// 会话记忆内存态（与桌面 NMAFC 同构）。
#[derive(Debug, Clone, Default)]
pub struct SessionMemory {
    pub persona: String,
    /// 摘要方式（local/llm，空=local）。不落库：壳层每轮发送前由
    /// chat_engine 写入（同 persona 路径）。llm 档时 add_text 不跑本地
    /// 摘要、不推进摘要水位，否则本地摘要先把水位推到 cur，
    /// maybe_llm_summary 的水位差恒为 0、LLM 摘要永不触发。
    pub summary_mode: String,
    /// llm 摘要连续失败次数 / 下次允许重试的轮次水位（不落库，重启重置可接受）。
    /// 退避 10/30/90 条消息，3 次后本地摘要兜底推进水位（见 chat_engine）。
    pub llm_summary_attempts: u32,
    pub llm_summary_retry_at: i64,
    pub raw: Vec<RawMessage>,
    pub sum: Vec<Entry>,
    pub mem: Vec<Entry>,
    /// term → session_id → item_key（raw:{id} / sum:{idx} / mem:{idx}）
    pub index: BTreeMap<String, BTreeMap<String, Vec<String>>>,
}

// ---------------------------------------------------------------------------
// 存储层抽象（移植改造点，见报告）：桌面端为 per-role JSON 文件目录；
// 移动端换 SQLite —— mem 条目落 memories 表、sum 条目落 summaries 表、
// raw 环形缓冲（含 uses/lr 计数语义）整体落 memory_raw 表的 JSON 列。
// 倒排索引属派生数据：加载时 rebuild_index 重建，不参与持久化。
// ---------------------------------------------------------------------------
pub trait MemoryStore: Send + Sync {
    fn load_session(&self, friend_id: &str) -> SessionMemory;
    /// M5 修复轮 P0-5：带成败标志的加载。失败时（false）调用方必须把会话当作
    /// 「临时/只读」——不得缓存进内存层，也不得回写存储（防一次读失败把持久记忆清库）。
    fn load_session_checked(&self, friend_id: &str) -> (SessionMemory, bool) {
        (self.load_session(friend_id), true)
    }
    fn save_session(&self, friend_id: &str, sess: &SessionMemory);
}

/// 进程内存储：测试与无外部依赖时的默认实现（不落盘）。
#[derive(Default)]
pub struct InMemoryStore {
    sessions: RwLock<HashMap<String, SessionMemory>>,
}

impl InMemoryStore {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }
}

impl MemoryStore for InMemoryStore {
    fn load_session(&self, friend_id: &str) -> SessionMemory {
        let mut sess = self
            .sessions
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(friend_id)
            .cloned()
            .unwrap_or_default();
        rebuild_index(&mut sess, friend_id);
        sess
    }

    fn save_session(&self, friend_id: &str, sess: &SessionMemory) {
        self.sessions
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(friend_id.to_string(), sess.clone());
    }
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

fn truncate_chars(text: &str, cap: usize) -> String {
    text.chars().take(cap).collect()
}

/// 按标点断句，避免把词截断在中间。
fn truncate_smart(text: &str, cap: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= cap {
        return text.to_string();
    }
    let cut: Vec<char> = chars[..cap].to_vec();
    for punct in ['；', '，', '。', '！', '？', '、', '：'] {
        if let Some(pos) = cut.iter().rposition(|c| *c == punct) {
            if pos > cap / 2 {
                return cut[..=pos].iter().collect();
            }
        }
    }
    cut.into_iter().collect()
}

/// 粗略 token 估算（M2 审计⑤修正口径）：中文约 1 字 1 token，非 CJK 约 4 字符 1 token。
/// 原 chars/2 口径对中文低估一半，会破坏 600 Token 注入上限的硬约束。仅用于本地注入预算裁剪。
fn est_tokens(text: &str) -> usize {
    let mut cjk = 0usize;
    let mut other = 0usize;
    for ch in text.chars() {
        if ch.is_whitespace() {
            continue;
        }
        // 与前端 roughTokens 同口径：码位 ≥ 0x2e80（CJK 及全角符号）按 1 字 1 token。
        if (ch as u32) >= 0x2e80 {
            cjk += 1;
        } else {
            other += 1;
        }
    }
    let n = cjk + (other + 3) / 4;
    if n == 0 {
        1
    } else {
        n
    }
}

/// 1.0.22 锚点短式压缩（零 Token 规则）：长句锚点压到 `cap` 字符内，
/// 保留「标签：值」骨架与含数字/否定/约定等关键信息的分句，丢括号旁白、
/// 语气填充与重复分句。不是盲截断：盲截会把值截没（如约定只剩前半句），
/// 这里先剥填充、再按分句重要度选句、最后才按标点截。
/// 例：「约定：这个周六早上一起去海边看日出，记得带上相机和野餐垫」
///   cap=12 → 「约定：周六海边日出带相机」量级（保留时间/地点/事项关键词）。
pub fn compress_anchor_text(text: &str, cap: usize) -> String {
    let cap = cap.max(4);
    let mut s = text.trim().replace(['\n', '\r', '\t'], " ");
    // 剥括号旁白（中英文括号整段丢弃，旁白不承载锚点事实）。
    for (open, close) in [('（', '）'), ('(', ')'), ('【', '】'), ('[', ']')] {
        while let Some(start) = s.find(open) {
            match s[start..].find(close) {
                Some(rel) => {
                    let end = start + rel + close.len_utf8();
                    s.replace_range(start..end, "");
                }
                None => break,
            }
        }
    }
    // 语气/填充短语：删掉不改变事实，只占预算。激进填充（时段/指示词）
    // 只在超 cap 时删——短锚点「约定：明天早上见」的时段是事实本身，
    // 不得为压缩而压缩；长句才以日期代时段、细节靠 src_ids 回溯。
    let aggressive = s.chars().count() > cap;
    for filler in [
        "我觉得",
        "其实",
        "就是说",
        "就是",
        "然后",
        "还有",
        "另外",
        "对了",
        "的话",
        "的时候",
        "这件事",
        "的话呢",
        "啊",
        "呢",
        "哦",
        "吧",
    ] {
        // 单字语气词只删句尾/标点前，避免误删词中字（如「呢」在人名里罕见，
        // 但「吧」在「酒吧」里是实词）——单字填充只处理尾随形态。
        if filler.chars().count() == 1 {
            let trimmed = s.trim_end_matches(['。', '！', '？', '；', '，', ' ']);
            if let Some(stripped) = trimmed.strip_suffix(filler) {
                s = stripped.to_string();
            }
        } else {
            s = s.replace(filler, "");
        }
    }
    if aggressive {
        for filler in [
            "这个", "那个", "这些", "那些", "这个事情", "记得", "一定要",
            "千万要", "一起", "早上", "晚上",
        ] {
            s = s.replace(filler, "");
        }
    }
    let s = s
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim_matches(['。', '！', '？', '；', '，', '、', ' '])
        .to_string();
    if s.chars().count() <= cap {
        return if s.is_empty() {
            truncate_smart(text.trim(), cap)
        } else {
            s
        };
    }
    // 分句选句：首分句（通常含标签+主体）必留，其余按关键度排序补入。
    let clauses: Vec<&str> = s
        .split(['，', '；', '。', '、', ',', ';'])
        .map(str::trim)
        .filter(|c| !c.is_empty())
        .collect();
    if clauses.len() <= 1 {
        return truncate_smart(&s, cap);
    }
    let clause_score = |c: &str| -> i32 {
        let mut score = 0;
        if c.chars().any(|ch| ch.is_ascii_digit()) {
            score += 4;
        }
        for kw in [
            "不", "没", "别", "约定", "生日", "过敏", "喜欢", "讨厌", "叫", "住", "工作", "周",
            "月", "日", "号", "年",
        ] {
            if c.contains(kw) {
                score += 2;
            }
        }
        score += meaningful_count(c).min(8) as i32 / 4;
        score
    };
    let mut picked: Vec<(usize, &str)> = vec![(0, clauses[0])];
    let mut used = clauses[0].chars().count();
    let mut rest: Vec<(usize, &str)> = clauses.iter().copied().enumerate().skip(1).collect();
    rest.sort_by(|a, b| {
        clause_score(b.1)
            .cmp(&clause_score(a.1))
            .then(a.0.cmp(&b.0))
    });
    for (idx, clause) in rest {
        let cost = clause.chars().count();
        if used + cost <= cap {
            picked.push((idx, clause));
            used += cost;
        }
    }
    picked.sort_by_key(|(idx, _)| *idx);
    let joined: String = picked.iter().map(|(_, c)| *c).collect();
    if joined.chars().count() <= cap && meaningful_count(&joined) >= 2 {
        return joined;
    }
    // 首分句本身就超 cap：保标签（冒号前）+ 值头，值尾按标点截。
    truncate_smart(&joined, cap)
}

/// 事实主体判定（1.0.22 AI 自述）：内容以「AI·」开头或类别为 AI自述
/// 即 AI 本人事实；其余（生日：/喜好：等无前缀）为用户事实。
/// 去重/晋升/注入都必须按主体隔离——「生日：3月7日」与
/// 「AI·生日：3月7日」语义余弦极高，混池去重会把一方事实吞掉。
pub fn fact_is_ai_subject(category: &str, content: &str) -> bool {
    category == "AI自述" || content.trim_start().starts_with("AI·")
}

/// 冲突替换槽位键（记忆验收 + 再优化 P0/P1 槽位修正）：同主体（用户/AI
/// 分开）+ 同槽位的单值事实，新值替换旧值。旧实现只有语义去重
/// （cos≥0.80）：「生日：3月7日」与「生日：4月1日」cos≈0.33 双双进锚点
/// 每轮同注；「AI·现状：住在杭州」与「住在成都」cos≈0.80 反被去重吞掉
/// 新值。两头都错，故冲突判定必须先于语义去重、按槽位裁决。
///
/// 槽位表按 v2 收窄误杀、补漏替换：
/// - 关系：已怀孕/怀孕中独立妊娠槽（不顶已结婚）；关系状态补已订婚/未婚/
///   离异/同居中/暧昧中；只有唯一称谓（妈妈/爸爸/伴侣类，母亲→妈妈、
///   对象/女朋友→伴侣同义归一）占关系人槽，朋友/同事/同学多值不占槽。
/// - 现状：泛现状不占槽（备考/入职等多维共存），只分就业/学习小闭集；
///   住酒店/医院/朋友家等临时住宿进现住临时槽（强制临时层，不顶常住地）。
/// - 工作：兼职/副业、实习分槽，辞职只替主业。
/// - 设定：去 imp 门槛改形态判定——只有名字形态/「名字是·叫我」占身份
///   名字槽，特质词（素食主义者/学生等）不占槽；中国人/外国人独立国籍槽
///   与北京人等籍贯（≥3 字「X人」）共存；老家/年龄/属相各自成槽。
/// - 偏好极性：同对象喜好·不喜欢·不再喜欢·不太喜欢·曾经喜欢·讨厌·爱
///   互斥，对象循环剥「颜色是/吃/喝/是」+ 剥尾标点语气 + 同义（芫荽→香菜）。
/// - 过敏：健康：对X过敏 进过敏槽，与同对象偏好单向压制（见 store）。
/// 多值事实不入槽：不同对象喜好、忌口、习惯、约定、宠物、事件仍共存。
/// 手动锚点自由文本（无「标签：值」骨架）不入槽；恰写成标签格式的
/// 手动锚点（cat=anchor）由 store 层保护，抽取事实不得顶掉。
pub fn fact_conflict_key(category: &str, content: &str, _importance: i32) -> Option<String> {
    let text = content.trim();
    let subject = if fact_is_ai_subject(category, text) {
        "ai"
    } else {
        "user"
    };
    let body = text.strip_prefix("AI·").unwrap_or(text);
    let (label, value) = body.split_once('：')?;
    let (label, value) = (label.trim(), strip_fact_tail(value.trim()));
    if value.is_empty() {
        return None;
    }
    const TRAIT_WORDS: &[&str] = &[
        "学生", "老师", "医生", "素食主义者", "左撇子", "独生子女", "夜猫子",
        "好人", "坏人", "新人", "老人", "年轻人", "成年人", "军人", "工人",
        "商人", "诗人", "艺人", "匠人", "猎人",
    ];
    let slot: String = match label {
        "生日" => "生日".to_string(),
        "现状" => {
            const TEMP_RES: &[&str] = &[
                "酒店", "宾馆", "医院", "朋友家", "亲戚家", "民宿", "宿舍临时",
            ];
            if value.starts_with("暂住")
                || value.starts_with("临时住")
                || value.starts_with("出差住")
                || (value.starts_with("住在") && TEMP_RES.iter().any(|w| value.contains(w)))
            {
                "现住临时".to_string()
            } else if value.starts_with("住在") {
                "现住".to_string()
            } else if matches!(value, "待业" | "刚入职" | "已入职" | "在职" | "退休")
                || value.starts_with("入职")
            {
                "就业状态".to_string()
            } else if matches!(value, "备考中" | "在读研" | "在读本科" | "休学" | "已毕业") {
                "学习状态".to_string()
            } else {
                return None;
            }
        }
        "工作" => {
            if value.starts_with("兼职") || value.starts_with("副业") {
                "工作副业".to_string()
            } else if value.starts_with("实习") {
                "工作实习".to_string()
            } else {
                "工作".to_string()
            }
        }
        "设定" => {
            if value.starts_with("老家") {
                "老家".to_string()
            } else if value.starts_with("今年") && value.ends_with('岁') {
                "年龄".to_string()
            } else if value.starts_with('属') {
                "属相".to_string()
            } else if matches!(value, "中国人" | "外国人") {
                "国籍".to_string()
            } else if value.ends_with('人')
                && value.chars().count() >= 3
                && !TRAIT_WORDS.contains(&value)
            {
                "籍贯".to_string()
            } else if value.starts_with("名字是") || value.starts_with("叫我") {
                "身份名字".to_string()
            } else if (2..=4).contains(&value.chars().count())
                && !TRAIT_WORDS.contains(&value)
                && !value.ends_with(['者', '员', '师', '生', '子'])
                && value.chars().all(is_cjk)
            {
                "身份名字".to_string()
            } else {
                return None;
            }
        }
        "关系" => {
            if matches!(value, "已怀孕" | "怀孕中") {
                "妊娠状态".to_string()
            } else if matches!(
                value,
                "单身" | "有对象" | "有女朋友" | "有男朋友" | "恋爱中" | "已结婚"
                    | "已离婚" | "已分手" | "已订婚" | "未婚" | "离异" | "同居中" | "暧昧中"
            ) {
                "关系状态".to_string()
            } else if value.starts_with("在一起") {
                "在一起时长".to_string()
            } else if let Some((noun, _name)) = value.split_once('叫') {
                let canon = match noun {
                    "母亲" | "妈妈" | "妈" => "妈妈",
                    "父亲" | "爸爸" | "爸" => "爸爸",
                    "女友" | "女朋友" | "男友" | "男朋友" | "对象" | "老婆" | "老公"
                    | "妻子" | "丈夫" | "媳妇" | "未婚妻" | "未婚夫" => "伴侣",
                    "哥哥" | "哥" => "哥哥",
                    "姐姐" | "姐" => "姐姐",
                    "弟弟" | "弟" => "弟弟",
                    "妹妹" | "妹" => "妹妹",
                    "爷爷" => "爷爷",
                    "奶奶" => "奶奶",
                    "外公" | "姥爷" => "外公",
                    "外婆" | "姥姥" => "外婆",
                    "儿子" => "儿子",
                    "女儿" => "女儿",
                    _ => return None,
                };
                format!("关系人:{canon}")
            } else {
                return None;
            }
        }
        "喜好" | "不喜欢" | "不再喜欢" | "不太喜欢" | "曾经喜欢" | "讨厌" | "爱" => {
            format!("偏好:{}", pref_object(value))
        }
        "健康" => match allergy_object(value) {
            Some(object) => format!("过敏:{object}"),
            None => return None,
        },
        _ => return None,
    };
    Some(format!("{subject}:{slot}"))
}

/// 剥值尾标点/语气词（「蓝色。」与「蓝色」同槽位对象）。
fn strip_fact_tail(value: &str) -> &str {
    value.trim_end_matches(['。', '！', '？', '；', '，', '、', '了', '啊', '呢', '吧', '的'])
}

/// 偏好对象归一：循环剥前缀 + 同义小表。
fn pref_object(value: &str) -> String {
    let mut object = strip_fact_tail(value);
    loop {
        let mut stripped = None;
        for prefix in ["颜色是", "吃", "喝", "是"] {
            if let Some(rest) = object.strip_prefix(prefix) {
                if !rest.is_empty() {
                    stripped = Some(rest);
                }
                break;
            }
        }
        match stripped {
            Some(rest) => object = rest,
            None => break,
        }
    }
    match object {
        "芫荽" | "香菜叶" => "香菜".to_string(),
        other => other.to_string(),
    }
}

/// 「对X过敏」→ 过敏对象 X（同偏好归一口径）。
fn allergy_object(value: &str) -> Option<String> {
    let inner = value.strip_prefix('对')?.strip_suffix("过敏")?;
    if inner.is_empty() {
        None
    } else {
        Some(pref_object(inner))
    }
}

/// 去重判别词：仅差名字（叫X）/数字/星期/极性的近似句 cos 常 ≥0.80
/// （朋友叫阿强/阿珍、约定周六/周日、猫叫团团/圆圆），语义去重不得
/// 把它们合并吞掉一条。判别词集不同即跳过合并。
fn discriminators(text: &str) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let mut digits = String::new();
    for ch in text.chars() {
        if ch.is_ascii_digit() {
            digits.push(ch);
        } else if !digits.is_empty() {
            out.insert(std::mem::take(&mut digits));
        }
    }
    if !digits.is_empty() {
        out.insert(digits);
    }
    if let Some(pos) = text.find('叫') {
        out.insert(format!("叫{}", strip_fact_tail(&text[pos + '叫'.len_utf8()..])));
    }
    let chars: Vec<char> = text.chars().collect();
    for pair in chars.windows(2) {
        if pair[0] == '周' && "一二三四五六日天".contains(pair[1]) {
            out.insert(format!("周{}", pair[1]));
        }
    }
    if ["不喜欢", "不再", "讨厌", "没", "未"]
        .iter()
        .any(|w| text.contains(w))
    {
        out.insert("NEG".to_string());
    }
    out
}

/// 冲突替换后摘要旧值清理（零 API）：已生成摘要仍写旧生日会继续注入。
/// 段内把旧值核心替换为新值核心（不整段删，免连带丢同段其他事实）；
/// 含历史标记（去年/曾经/以前/当时）的叙述段保留原样。
fn scrub_stale_summaries(sess: &mut SessionMemory, old_contents: &[String], new_content: &str) {
    let core = |c: &str| -> String {
        let body = c.trim().strip_prefix("AI·").unwrap_or(c.trim());
        match body.split_once('：') {
            Some((_, v)) => strip_fact_tail(v.trim()).to_string(),
            None => body.to_string(),
        }
    };
    let new_core = core(new_content);
    if new_core.chars().count() < 2 {
        return;
    }
    for old in old_contents {
        let old_core = core(old);
        if old_core.chars().count() < 2
            || old_core == new_core
            || new_core.contains(&old_core)
            || old_core.contains(&new_core)
        {
            continue;
        }
        for sum in sess.sum.iter_mut() {
            if !sum.c.contains(&old_core) {
                continue;
            }
            sum.c = sum
                .c
                .split('；')
                .map(|seg| {
                    if seg.contains(&old_core)
                        && !["去年", "曾经", "以前", "当时"]
                            .iter()
                            .any(|w| seg.contains(w))
                    {
                        seg.replace(&old_core, &new_core)
                    } else {
                        seg.to_string()
                    }
                })
                .collect::<Vec<_>>()
                .join("；");
        }
    }
}

/// llm 摘要失败退避：第 1/2 次失败后隔 10/30 条消息再试，第 3 次失败
/// 返回 None——调用方改走本地摘要兜底推进水位，不再每条消息重试烧 API。
pub fn llm_summary_retry_delay(attempts_after_failure: u32) -> Option<i64> {
    match attempts_after_failure {
        1 => Some(10),
        2 => Some(30),
        _ => None,
    }
}

/// 摘要落库前密钥形态扫描：含密钥形态的摘要拒入（防对话里的 Key 被
/// 摘要长期保存并反复注入）。
pub fn summary_has_secret_shape(text: &str) -> bool {
    let lower = text.to_lowercase();
    if lower.contains("bearer ") || lower.contains("api_key") || lower.contains("api-key") {
        return true;
    }
    // sk- 后跟 ≥8 位字母数字
    let bytes = text.as_bytes();
    let mut i = 0;
    while i + 3 < bytes.len() {
        if &bytes[i..i + 3] == b"sk-" {
            let run = bytes[i + 3..]
                .iter()
                .take_while(|b| b.is_ascii_alphanumeric())
                .count();
            if run >= 8 {
                return true;
            }
        }
        i += 1;
    }
    false
}

/// llm 摘要输入：全窗口（水位后全部消息）本地抽取 ≤120 字 + 最近 20 条
/// 原文。旧实现只喂最近 50 条、触发间隔 100 条，前半窗口永远进不了
/// 摘要水位却推进标记全覆盖。本地抽取质量决定上限，真实增益未验。
pub fn llm_summary_input(sess: &SessionMemory, last_summary_to: i64) -> String {
    let window: Vec<String> = sess
        .raw
        .iter()
        .filter(|m| m.id > last_summary_to)
        .map(|m| format!("{}: {}", m.r, truncate_chars(&m.c, 120)))
        .collect();
    if window.is_empty() {
        return String::new();
    }
    let extract = truncate_chars(&local_summary(&window), LOCAL_SUMMARY_MAX_CHARS);
    let recent: Vec<&String> = window.iter().rev().take(20).collect();
    let mut input = String::new();
    if !extract.trim().is_empty() {
        input.push_str("窗口要点：");
        input.push_str(extract.trim());
        input.push('\n');
    }
    for line in recent.into_iter().rev() {
        input.push_str(&truncate_chars(line, 160));
        input.push('\n');
    }
    truncate_chars(&input, 2400)
}

/// 追加一条摘要条目（llm 成功 / 失败兜底 local 共用）：窗口 = 水位后
/// 全部 raw，from/to/src_ids 按窗口实算，method/tokens 如实标注。
pub fn append_summary(sess: &mut SessionMemory, text: &str, method: &str, tokens: Option<i64>) {
    let cur = current_turn(sess);
    let last_to = sess.sum.iter().map(|e| e.to).max().unwrap_or(0);
    let window: Vec<i64> = sess
        .raw
        .iter()
        .filter(|m| m.id > last_to)
        .map(|m| m.id)
        .collect();
    let from = window.first().copied().unwrap_or(0);
    let to = window.last().copied().unwrap_or(0);
    let seq = sess.sum.len() + 1;
    let mut entry = Entry::new_summary(text, from, to, window, seq, cur);
    entry.method = method.to_string();
    entry.tokens = tokens;
    sess.sum.push(entry);
}

fn is_cjk(ch: char) -> bool {
    ('\u{4e00}'..='\u{9fff}').contains(&ch)
}

fn is_stop(ch: char) -> bool {
    STOP_CHARS.contains(ch)
}

// ---------------------------------------------------------------------------
// 本地向量：FNV-1a bigram 哈希，VEC_DIM=256，与 Python 版逐位一致
// ---------------------------------------------------------------------------
fn hash32(s: &str) -> u32 {
    let mut h: u32 = 2_166_136_261;
    for ch in s.chars() {
        h ^= ch as u32;
        h = h.wrapping_mul(16_777_619);
    }
    h
}

pub fn embed(text: &str) -> Vec<f32> {
    let normalized: String = text
        .chars()
        .filter(|c| !c.is_whitespace())
        .flat_map(|c| c.to_lowercase())
        .filter(|c| !is_stop(*c))
        .collect();
    let chars: Vec<char> = normalized.chars().collect();
    let mut vec = vec![0.0f32; VEC_DIM];
    for pair in chars.windows(2) {
        let key: String = pair.iter().collect();
        let idx = (hash32(&key) as usize) & (VEC_DIM - 1);
        vec[idx] += 1.0;
    }
    let norm: f32 = vec.iter().map(|v| v * v).sum::<f32>().sqrt();
    if norm > 0.0 {
        for v in &mut vec {
            *v /= norm;
        }
    }
    vec
}

pub fn cos(a: &[f32], b: &[f32]) -> f64 {
    a.iter()
        .zip(b.iter())
        .map(|(x, y)| (*x as f64) * (*y as f64))
        .sum()
}

fn ascii_words(content: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut current = String::new();
    for ch in content.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            current.push(ch.to_ascii_lowercase());
        } else if !current.is_empty() {
            words.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        words.push(current);
    }
    words
}

fn meaningful_cjk(content: &str) -> Vec<char> {
    content
        .chars()
        .filter(|c| is_cjk(*c) && !is_stop(*c))
        .collect()
}

/// 索引词：中文单字 + 双字短语 + 英文/数字词。
pub fn index_terms(content: &str) -> BTreeSet<String> {
    let mut terms = BTreeSet::new();
    for word in ascii_words(content) {
        terms.insert(word);
    }
    for ch in content.chars() {
        if is_cjk(ch) && !is_stop(ch) {
            terms.insert(ch.to_string());
        }
    }
    let chars = meaningful_cjk(content);
    for pair in chars.windows(2) {
        terms.push_pair(pair);
    }
    terms
}

trait PushPair {
    fn push_pair(&mut self, pair: &[char]);
}

impl PushPair for BTreeSet<String> {
    fn push_pair(&mut self, pair: &[char]) {
        self.insert(pair.iter().collect());
    }
}

/// 检索词：与索引词同源，但保留查询中的连续非停用字短语。
pub fn terms(query: &str) -> BTreeSet<String> {
    index_terms(query)
}

// ---------------------------------------------------------------------------
// 倒排索引
// ---------------------------------------------------------------------------
fn idx_add(sess: &mut SessionMemory, sid: &str, item_key: &str, content: &str) {
    let value = item_key.to_string();
    for term in index_terms(content) {
        let sessions = sess.index.entry(term).or_default();
        let keys = sessions.entry(sid.to_string()).or_default();
        if !keys.contains(&value) {
            keys.push(value.clone());
        }
    }
}

fn idx_remove(sess: &mut SessionMemory, sid: &str, item_key: &str) {
    let mut empty_terms = Vec::new();
    for (term, sessions) in sess.index.iter_mut() {
        let mut empty_sid = false;
        if let Some(keys) = sessions.get_mut(sid) {
            keys.retain(|key| key != item_key);
            empty_sid = keys.is_empty();
        }
        if empty_sid {
            sessions.remove(sid);
        }
        if sessions.is_empty() {
            empty_terms.push(term.clone());
        }
    }
    for term in empty_terms {
        sess.index.remove(&term);
    }
}

fn idx_remove_prefix(sess: &mut SessionMemory, sid: &str, prefix: &str) {
    let mut empty_terms = Vec::new();
    for (term, sessions) in sess.index.iter_mut() {
        let mut empty_sid = false;
        if let Some(keys) = sessions.get_mut(sid) {
            keys.retain(|key| !key.starts_with(prefix));
            empty_sid = keys.is_empty();
        }
        if empty_sid {
            sessions.remove(sid);
        }
        if sessions.is_empty() {
            empty_terms.push(term.clone());
        }
    }
    for term in empty_terms {
        sess.index.remove(&term);
    }
}

pub fn idx_candidates(
    sess: &SessionMemory,
    sid: &str,
    query_terms: &BTreeSet<String>,
) -> HashSet<String> {
    let mut expanded: BTreeSet<String> = query_terms.iter().cloned().collect();
    for term in query_terms {
        for ch in term.chars() {
            if is_cjk(ch) {
                expanded.insert(ch.to_string());
            }
        }
    }
    let mut candidates = HashSet::new();
    for term in expanded {
        if let Some(sessions) = sess.index.get(&term) {
            if let Some(keys) = sessions.get(sid) {
                for key in keys {
                    candidates.insert(key.clone());
                }
            }
        }
    }
    candidates
}

fn update_sum_index(sess: &mut SessionMemory, sid: &str, sums: &[Entry]) {
    idx_remove_prefix(sess, sid, "sum:");
    for (i, entry) in sums.iter().enumerate() {
        idx_add(sess, sid, &format!("sum:{}", i), &entry.c);
    }
}

fn rebuild_mem_index(sess: &mut SessionMemory, sid: &str) {
    idx_remove_prefix(sess, sid, "mem:");
    let entries = sess.mem.clone();
    for (i, entry) in entries.iter().enumerate() {
        // S3：superseded 旧值不进倒排索引，检索永不命中。
        if !entry.is_superseded() {
            idx_add(sess, sid, &format!("mem:{}", i), &entry.c);
        }
    }
}

pub fn rebuild_index(sess: &mut SessionMemory, sid: &str) {
    for term in sess.index.keys().cloned().collect::<Vec<_>>() {
        if let Some(sessions) = sess.index.get_mut(&term) {
            sessions.remove(sid);
            if sessions.is_empty() {
                sess.index.remove(&term);
            }
        }
    }
    let raw = sess.raw.clone();
    let sums = sess.sum.clone();
    let mem = sess.mem.clone();
    for message in &raw {
        idx_add(sess, sid, &format!("raw:{}", message.id), &message.c);
    }
    for (i, entry) in sums.iter().enumerate() {
        idx_add(sess, sid, &format!("sum:{}", i), &entry.c);
    }
    for (i, entry) in mem.iter().enumerate() {
        if !entry.is_superseded() {
            idx_add(sess, sid, &format!("mem:{}", i), &entry.c);
        }
    }
}

// ---------------------------------------------------------------------------
// NMAFC 核心：衰减 / LTP / REM 巩固 / 梦境
// ---------------------------------------------------------------------------
/// 单调轮次时钟：raw 是环形缓冲，len 达到 RAW_MAX 后会轮转变小，
/// 不能用 len/2 当累计轮数（会倒退震荡，令衰减/巩固/梦境时钟失效）。
/// RawMessage.id 自增且轮转保留最新消息，取尾部 id 即得单调时钟。
pub fn current_turn(sess: &SessionMemory) -> i64 {
    sess.raw.last().map(|m| m.id).unwrap_or(0)
}

/// w = e^(-λ_eff·Δt)，λ_eff = λ_base·e^(-η·k)
pub fn decay(tau: u8, k: u32, last_turn: i64, cur_turn: i64) -> f64 {
    let lambda = match tau {
        TAU_CORE => LAMBDA_CORE,
        TAU_EPHEMERAL => LAMBDA_EPHEMERAL,
        _ => LAMBDA_ACTIVE,
    };
    let lambda_eff = lambda * (-ETA * k as f64).exp();
    let dt = (cur_turn - last_turn).max(0) as f64;
    (-lambda_eff * dt).exp()
}

pub fn ltp(item: &mut Entry, cur_turn: i64) {
    item.w = 1.0;
    item.k = item.k.saturating_add(1);
    item.lr = cur_turn;
}

/// 实义字计数（非停用 CJK / 英文数字），垃圾碎片判定共用。
fn meaningful_count(text: &str) -> usize {
    text.chars()
        .filter(|c| (is_cjk(*c) && !is_stop(*c)) || c.is_ascii_alphanumeric())
        .count()
}

/// 条目是否可晋升核心锚点：k 达标 + 高重要度 + 非碎片类别 + 内容有实义。
/// 摘要条目 imp 默认 5，不再因被反复命中晋升为强制注入的锚点。
fn promotable(item: &Entry) -> bool {
    !item.is_superseded()
        && item.tau == TAU_ACTIVE
        && item.k >= K_PROMOTE
        && item.imp >= PROMOTE_MIN_IMPORTANCE
        && !matches!(item.cat.as_str(), "地点" | "时间" | "情绪" | "事件")
        && meaningful_count(&item.c) >= 4
}

fn core_count(sess: &SessionMemory) -> usize {
    sess.mem
        .iter()
        .chain(sess.sum.iter())
        .filter(|e| e.tau == TAU_CORE && !e.is_superseded())
        .count()
}

/// 目标层裁决：想进核心层但锚点已达上限且重要度 <9 时落活跃层，防膨胀
/// 饿死相关记忆注入（28 条锚点即填满 600 预算）。
fn effective_tau(sess: &SessionMemory, tau: u8, importance: i32) -> u8 {
    if tau == TAU_CORE && importance < 9 && core_count(sess) >= CORE_ANCHOR_CAP {
        TAU_ACTIVE
    } else {
        tau
    }
}

/// 溯源 src_ids 合并：去重排序、只留最近 20 个来源（防长聊无限膨胀）。
fn merge_src_ids(item: &mut Entry, src_id: Option<i64>) {
    if let Some(id) = src_id.filter(|id| *id > 0) {
        if !item.src_ids.contains(&id) {
            item.src_ids.push(id);
            item.src_ids.sort_unstable();
            if item.src_ids.len() > 20 {
                let drop = item.src_ids.len() - 20;
                item.src_ids.drain(..drop);
            }
        }
    }
}

pub fn consolidate(sess: &mut SessionMemory, sid: &str) -> (u32, u32) {
    let cur = current_turn(sess);
    if cur == 0 || cur % REM_INTERVAL != 0 {
        return (0, 0);
    }
    // 压测 B1：只晋升、永不降层（见 CORE_DEMOTE_K）。晋升受重要度/类别/
    // 锚点上限三重门槛（压测 B9），垃圾碎片不得成锚点。
    let mut promoted = 0;
    let mut cores = core_count(sess);
    for bucket in [&mut sess.sum, &mut sess.mem] {
        for item in bucket.iter_mut() {
            if promotable(item) && (item.imp >= 9 || cores < CORE_ANCHOR_CAP) {
                // 1.0.22 晋升即存短式：长摘要/长句晋升锚点后不再整段强制注入。
                item.c = compress_anchor_text(&item.c, ANCHOR_STORE_CHAR_CAP);
                item.title = make_title_card(&item.cat, &item.c);
                item.tau = TAU_CORE;
                item.layer = layer_name(TAU_CORE).to_string();
                item.w = 1.0;
                promoted += 1;
                cores += 1;
            }
        }
    }
    let _ = sid;
    (promoted, 0)
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DreamReport {
    pub turn: i64,
    pub merged: i64,
    pub pruned: i64,
    pub promoted: i64,
    pub summaries_before: i64,
    pub summaries_after: i64,
}

fn prune_bucket(items: &mut Vec<Entry>, cur: i64) -> i64 {
    let mut pruned = 0;
    let mut kept = Vec::with_capacity(items.len());
    for item in items.drain(..) {
        if !item.is_superseded()
            && item.tau == TAU_EPHEMERAL
            && decay(TAU_EPHEMERAL, item.k, item.lr, cur) < 0.05
        {
            pruned += 1;
            continue;
        }
        kept.push(item);
    }
    *items = kept;
    pruned
}

fn merge_payload(old: &mut Entry, other: &Entry) {
    old.c = truncate_chars(&format!("{}；{}", old.c, other.c), 200);
    old.to = old.to.max(other.to);
    let mut ids = old.src_ids.clone();
    ids.extend(other.src_ids.iter().copied());
    ids.sort_unstable();
    ids.dedup();
    old.src_ids = ids;
    old.k = old.k.max(other.k);
    old.imp = old.imp.max(other.imp);
}

/// 后台静默整理：合并重叠区间 → 语义相似摘要合并 → 巩固晋升；报告不进对话 token。
pub fn dream(sess: &mut SessionMemory, sid: &str) -> DreamReport {
    let cur = current_turn(sess);
    let mut report = DreamReport {
        turn: cur,
        ..Default::default()
    };

    report.pruned += prune_bucket(&mut sess.sum, cur);
    report.pruned += prune_bucket(&mut sess.mem, cur);

    let mut sums = std::mem::take(&mut sess.sum);
    report.summaries_before = sums.len() as i64;

    if sums.len() > 1 {
        sums.sort_by(|a, b| (a.from, a.to).cmp(&(b.from, b.to)));
        let mut merged: Vec<Entry> = Vec::with_capacity(sums.len());
        for entry in sums {
            if let Some(last) = merged.last_mut() {
                if entry.from <= last.to + 1 {
                    merge_payload(last, &entry);
                    report.merged += 1;
                    continue;
                }
            }
            merged.push(entry);
        }
        sums = merged;
    }

    if sums.len() > 1 {
        let mut semantic: Vec<Entry> = Vec::with_capacity(sums.len());
        let mut used = HashSet::new();
        for i in 0..sums.len() {
            if used.contains(&i) {
                continue;
            }
            semantic.push(sums[i].clone());
            let base_vec = embed(&sums[i].c);
            for j in (i + 1)..sums.len() {
                if used.contains(&j) {
                    continue;
                }
                if cos(&base_vec, &embed(&sums[j].c)) >= MEM_DEDUP_THRESHOLD {
                    if let Some(last) = semantic.last_mut() {
                        merge_payload(last, &sums[j]);
                    }
                    report.merged += 1;
                    used.insert(j);
                }
            }
        }
        sums = semantic;
    }

    // 与 consolidate 同门槛（压测 B9）：梦境整理不得把 imp=5 碎片晋升锚点。
    let mut cores = sums
        .iter()
        .chain(sess.mem.iter())
        .filter(|e| e.tau == TAU_CORE && !e.is_superseded())
        .count();
    for item in sums.iter_mut().chain(sess.mem.iter_mut()) {
        if promotable(item) && (item.imp >= 9 || cores < CORE_ANCHOR_CAP) {
            item.c = compress_anchor_text(&item.c, ANCHOR_STORE_CHAR_CAP);
            item.title = make_title_card(&item.cat, &item.c);
            item.tau = TAU_CORE;
            item.layer = layer_name(TAU_CORE).to_string();
            item.w = 1.0;
            report.promoted += 1;
            cores += 1;
        }
    }

    report.summaries_after = sums.len() as i64;
    sess.sum = sums.clone();
    update_sum_index(sess, sid, &sums);
    report
}

// ---------------------------------------------------------------------------
// 本地摘要与 8 类规则抽取（不调用 LLM）
// ---------------------------------------------------------------------------
const RULES: &[(&str, &[&str])] = &[
    (
        // 1.0.20 记忆修复：生日此前无规则，用户说「我生日 3 月 7 日」永不进锚点。
        "生日",
        &[r"(?:我的)?生日(?:是|在|:|：)?\s*(.{1,15})"],
    ),
    (
        "设定",
        &[
            r"我是(.{1,20})",
            r"我叫(.{1,20})",
            r"我是(.{1,20})，(.{1,20})",
            r"本人是(.{1,20})",
        ],
    ),
    (
        "关系",
        &[
            r"(?:我们|我和他|她和)是(.{1,10})",
            r"(?:他|她)是(.{1,10})",
            r"(?:我们|我和)是(.{1,10})",
        ],
    ),
    (
        "承诺",
        &[
            r"(?:答应|约定|承诺|说好)(.{0,20})",
            r"(?:以后|接下来)(.{0,20})",
        ],
    ),
    (
        "情绪",
        &[
            r"(?:感到|觉得|心里)(.{1,15})",
            r"(?:开心|难过|生气|害怕|紧张|兴奋)(.{0,10})",
        ],
    ),
    (
        "事件",
        &[
            r"(?:去了|来到|到达)(.{1,15})",
            r"(?:讨论|商量|决定|安排)(.{1,15})",
            r"(?:发生|出事)(.{1,15})",
        ],
    ),
    (
        "喜好",
        &[
            r"(?:不喜欢|讨厌|受不了|忍不了|怕)(.{1,15})",
            r"(?:喜欢|爱好|最爱|偏爱|钟爱|爱)(.{1,15})",
        ],
    ),
    (
        "时间",
        &[
            r"(?:明天|后天|下周|周末|下月|明年)(.{0,15})",
            r"(?:星期[一二三四五六日]|周[一二三四五六日])(.{0,15})",
        ],
    ),
    (
        "地点",
        &[r"(?:去|到|在)(.{1,15}?(?:海边|山|城|园|馆|店|街|湖|林|谷))"],
    ),
];

/// 捕获片段首尾可能出现的标点（与 STOP_CHARS 一起用于清理规则抽取的碎片）。
const CAPTURE_EDGE_PUNCT: &str =
    "，。！？；：、“”‘’「」『』【】《》〈〉（）()〔〕…—-·,.!?;:()[]{}\"'`~ ";

/// 清理规则抽取的捕获片段：丢掉「的颜色」「的，对吧。」这类分词碎片。
/// 规则：首尾剥掉标点与停用字；剩余实义字（非停用中文 / 英文数字）少于 2 个丢弃；
/// 原片段以标点或停用字开头（截在词中间的碎片）时，要求实义字不少于 3 个。
fn clean_captured(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let starts_junk = trimmed
        .chars()
        .next()
        .map(|c| is_stop(c) || CAPTURE_EDGE_PUNCT.contains(c))
        .unwrap_or(true);
    let cleaned: String = trimmed
        .trim_matches(|c: char| is_stop(c) || CAPTURE_EDGE_PUNCT.contains(c))
        .to_string();
    if cleaned.chars().count() < 2 {
        return None;
    }
    let meaningful = cleaned
        .chars()
        .filter(|c| (is_cjk(*c) && !is_stop(*c)) || c.is_ascii_alphanumeric())
        .count();
    if meaningful < 2 || (starts_junk && meaningful < 3) {
        return None;
    }
    Some(cleaned)
}

/// M5 修复轮 P1-35：前缀否定检测（丢否定造假记忆）。
fn prefix_ends_with_negation(prefix: &str) -> bool {
    const NEG: &[&str] = &[
        "不",
        "没",
        "没有",
        "别",
        "未",
        "无",
        "从未",
        "不再",
        "不是",
        "绝非",
        "不太",
        "并不",
        "不怎么",
        "没那么",
        "谈不上",
        "不是很",
        "不大",
    ];
    NEG.iter().any(|n| prefix.ends_with(n))
}

/// 规则正则只编译一次：即时抽取在每条用户消息上跑，逐条重编译浪费明显。
fn compiled_rules() -> &'static Vec<(&'static str, Vec<Regex>)> {
    static RULES_COMPILED: std::sync::OnceLock<Vec<(&'static str, Vec<Regex>)>> =
        std::sync::OnceLock::new();
    RULES_COMPILED.get_or_init(|| {
        RULES
            .iter()
            .map(|(category, patterns)| {
                (
                    *category,
                    patterns.iter().filter_map(|p| Regex::new(p).ok()).collect(),
                )
            })
            .collect()
    })
}

pub fn local_extract(texts: &[String]) -> Vec<(String, String, i32)> {
    let mut found: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for text in texts {
        for (category, patterns) in compiled_rules() {
            for re in patterns {
                {
                    for captures in re.captures_iter(text) {
                        // M5 修复轮 P1-35：否定前置检测——「我不喜欢猫」不得抽成「喜欢猫」。
                        // 命中片段前缀以否定词结尾则整条丢弃（丢弃优于造假记忆）。
                        if let Some(m0) = captures.get(0) {
                            if prefix_ends_with_negation(&text[..m0.start()]) {
                                continue;
                            }
                        }
                        for part in captures.iter().skip(1).flatten() {
                            // 回归修复：分词碎片（如「的颜色」「的，对吧。」）不再进压缩记忆桶
                            if let Some(value) = clean_captured(part.as_str()) {
                                found
                                    .entry((*category).to_string())
                                    .or_default()
                                    .insert(value);
                            }
                        }
                    }
                }
            }
        }
    }
    found
        .into_iter()
        .map(|(category, values)| {
            (
                category,
                values.into_iter().collect::<Vec<_>>().join("；"),
                5,
            )
        })
        .collect()
}

/// 一条即时抽取的事实：(类别, 带类别标签的内容, 重要度, 目标层 tau)。
pub type ExtractedFact = (String, String, i32, u8);

/// 生日值清洗：须含日期成分（数字/中文数字 + 月/日/号），否则「生日快到了」
/// 这类无日期碎片不入库；值截到「日/号」为止，丢掉尾随的「，记得哦」。
fn clean_birthday_value(value: &str) -> Option<String> {
    let has_digit = value
        .chars()
        .any(|c| c.is_ascii_digit() || "一二三四五六七八九十".contains(c));
    let has_unit = value.chars().any(|c| matches!(c, '月' | '日' | '号'));
    if !has_digit || !has_unit {
        return None;
    }
    let mut out = String::new();
    for c in value.chars() {
        if matches!(c, '，' | ',' | '。' | '！' | '？' | '；' | ';') {
            break;
        }
        out.push(c);
        if matches!(c, '日' | '号') {
            break;
        }
    }
    let out = out.trim().to_string();
    if out.chars().count() >= 2 {
        Some(out)
    } else {
        None
    }
}

/// 亲属/关系名词（隐含关系抽取与主语判定共用）。长词在前，避免「妈妈」被「妈」截断。
const RELATION_NOUNS: &[&str] = &[
    "女朋友",
    "男朋友",
    "未婚妻",
    "未婚夫",
    "老婆",
    "老公",
    "妻子",
    "丈夫",
    "妈妈",
    "爸爸",
    "母亲",
    "父亲",
    "哥哥",
    "姐姐",
    "弟弟",
    "妹妹",
    "爷爷",
    "奶奶",
    "外公",
    "外婆",
    "姥爷",
    "姥姥",
    "儿子",
    "女儿",
    "闺蜜",
    "室友",
    "同事",
    "老板",
    "上司",
    "朋友",
    "同学",
    "邻居",
    "对象",
    "媳妇",
    "嫂子",
    "姐夫",
    "弟妹",
    "妹夫",
    "堂哥",
    "堂姐",
    "表哥",
    "表姐",
    "表弟",
    "表妹",
    "叔叔",
    "阿姨",
    "舅舅",
    "姑姑",
    "妈",
    "爸",
    "哥",
    "姐",
    "弟",
    "妹",
];

/// 段内出现的第一个关系名词（如「我妈妈叫王芳」→ 妈妈）。
fn relation_in(segment: &str) -> Option<&'static str> {
    RELATION_NOUNS
        .iter()
        .filter_map(|noun| segment.find(noun).map(|pos| (pos, *noun)))
        .min_by_key(|(pos, _)| *pos)
        .map(|(_, noun)| noun)
}

/// 非用户主语判定：关键词（喜欢/生日等）之前出现关系名词或他/她，且其间没有
/// 「我」作主语（「我妈喜欢…」的我只是领属）→ 这条事实的主人不是用户。
/// 返回主人称谓（关系名词，或代词原样，调用方再用上文关系消解指代）。
fn other_subject_before(segment: &str, keyword_pos: usize) -> Option<String> {
    let head = &segment[..keyword_pos];
    // 「我喜欢/我生日」：我紧贴关键词（中间至多程度副词）→ 用户本人。
    let trimmed = head.trim_end();
    if trimmed.ends_with('我')
        || [
            "我最",
            "我很",
            "我也",
            "我真",
            "我超",
            "我特别",
            "我一直",
            "我以前",
            "我现在",
        ]
        .iter()
        .any(|p| trimmed.ends_with(p))
    {
        return None;
    }
    if let Some(noun) = relation_in(head) {
        return Some(noun.to_string());
    }
    // 他/她作主语：出现在段首或紧贴关键词之前（「她喜欢」「他生日」）。
    for pronoun in ["他", "她"] {
        if let Some(pos) = head.rfind(pronoun) {
            let between = &head[pos + pronoun.len()..];
            if between.chars().count() <= 3 && !between.contains('我') {
                return Some(pronoun.to_string());
            }
        }
    }
    None
}

/// 隐含事实值清洗：剥首尾标点/语气词，实义字不足 2 丢弃（复用 clean_captured 口径）。
fn clean_fact_value(raw: &str) -> Option<String> {
    let mut value = clean_captured(raw)?;
    for tail in ["了啊", "了呢", "了哦", "啊", "呢", "哦", "吧", "了", "的"] {
        if let Some(stripped) = value.strip_suffix(tail) {
            if stripped.chars().count() >= 2 {
                value = stripped.to_string();
            }
            break;
        }
    }
    Some(value)
}

fn implicit_regexes() -> &'static Vec<Regex> {
    static RE: std::sync::OnceLock<Vec<Regex>> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        [
            // 0 关系人名字：我妈妈叫王芳 / 我哥的名字是阿强
            r"我(?:的)?(女朋友|男朋友|老婆|老公|妈妈|爸爸|母亲|父亲|哥哥|姐姐|弟弟|妹妹|爷爷|奶奶|外公|外婆|儿子|女儿|闺蜜|室友|同事|老板|朋友|对象|妈|爸|哥|姐|弟|妹)(?:的名字)?(?:叫|是)(.{1,8})",
            // 1 有个关系人：我有个妹妹 / 我有一个哥哥
            r"我有(?:一)?个(女朋友|男朋友|哥哥|姐姐|弟弟|妹妹|儿子|女儿|闺蜜|对象|老婆|老公)",
            // 2 代词名字（指代消解靠上文关系）：她叫小敏
            r"^(?:她|他)(?:的名字)?叫(.{1,8})",
            // 3 关系状态：结婚/离婚/分手/有对象/单身/怀孕
            r"我(?:去年|今年|前年|已经|早就|刚)?(结婚|离婚|分手|怀孕)了",
            // 4 在一起时长：我们在一起三年了 / 在一起快两年
            r"(?:我们)?在一起(?:快|已经|有)?(.{1,6}?)(?:了|$)",
            // 5 过敏：我对花生过敏
            r"(?:我)?对(.{1,10}?)过敏",
            // 6 忌口/不能吃：不能吃辣 / 忌口海鲜
            r"(?:我)?(?:不能吃|吃不了|忌口)(.{1,10})",
            // 7 习惯性不吃/不喝/不抽/不碰：我不吃香菜（时间性「今天不吃」在调用方挡）
            r"我(?:从来|从|一直)?不(吃|喝|抽|碰)(.{1,10})",
            // 8 从不：我从不喝酒 / 从来不熬夜
            r"我(?:从不|从来不)(.{1,12})",
            // 9 习惯：我习惯熬夜 / 我每天早上跑步 / 我总是晚睡
            r"我(?:习惯|每天|总是|经常)(.{1,15})",
            // 10 现住：我住在杭州 / 我搬到成都了 / 现在在上海生活
            r"我(?:现在)?(?:住在|搬到|搬去了?|定居在?)(.{1,10})",
            // 11 老家/籍贯：我老家在四川 / 我是四川人
            r"(?:我)?老家(?:在|是)(.{1,10})",
            // 12 工作：我在医院上班 / 我做设计的 / 我转行做产品了
            r"我(?:转行)?(?:做|是做)(.{1,10}?)(?:的|了|$)",
            // 13 年龄/生肖：我今年28岁 / 我属龙
            r"我今年(.{1,4}?)岁",
            // 14 宠物：我养了一只猫叫团团 / 我家猫叫团团
            r"(?:我养了?(?:一)?(?:只|条)?|我家)(猫|狗|兔子|仓鼠|鹦鹉)(?:叫|名字叫|名叫)(.{1,8})",
            // 15 弱否定偏好：不太喜欢/不怎么喜欢/没那么喜欢
            r"我(?:不太|不怎么|没那么|不是很|谈不上)喜欢(.{1,15})",
            // 16 不再喜欢（对象可省略，靠上文偏好消解）：现在不喜欢了 / 不再喜欢熬夜
            r"(?:现在|如今)?(?:不喜欢|不再喜欢|不爱)(.{0,15})",
            // 17 戒除：把烟戒了 / 我戒了咖啡
            r"(?:我)?(?:把(.{1,8}?)戒了|戒了(.{1,8}))",
            // 18 籍贯人：我是四川人（地名+人，排除职业类「我是老师」无此后缀）
            r"我是(.{2,6}?)人$",
            // 19 属相
            r"我属([鼠牛虎兔龙蛇马羊猴鸡狗猪])",
            // 20 单身/有对象
            r"我(?:现在)?(单身|有对象了|有女朋友了|有男朋友了)",
            // 21 在某地工作/生活（关系人或代词主语在调用方拼称谓）：在上海工作
            r"在(.{1,10}?)(?:工作|上班|生活|读书|上学)",
        ]
        .iter()
        .filter_map(|p| Regex::new(p).ok())
        .collect()
    })
}

/// 隐含事实抽取（零 Token 规则）：显式「喜欢/生日」之外的关系、指代、偏好否定、
/// 习惯、现状。`last_relation`/`last_pref` 为同条消息上文消解出的关系称谓与
/// 偏好对象（「我有个妹妹，她叫小敏」「以前喜欢熬夜，现在不喜欢了」）。
/// 返回 (事实列表, 本段是否已产出关系类事实)——后者用于抑制 local_extract 的
/// 碎片关系（「她是我姐姐」只留一条）。
fn implicit_facts(
    segment: &str,
    last_relation: Option<&str>,
    last_pref: Option<&str>,
) -> (Vec<ExtractedFact>, bool) {
    let res = implicit_regexes();
    let mut out: Vec<ExtractedFact> = Vec::new();
    let mut has_relation = false;
    let push = |out: &mut Vec<ExtractedFact>, cat: &str, text: String, imp: i32, tau: u8| {
        if !out.iter().any(|(_, c, _, _)| *c == text) {
            out.push((cat.to_string(), text, imp, tau));
        }
    };
    let cap = |idx: usize, group: usize| -> Option<String> {
        res.get(idx)?
            .captures(segment)?
            .get(group)
            .and_then(|m| clean_fact_value(m.as_str()))
    };

    // 关系人名字（锚点）：我妈妈叫王芳
    if let Some(caps) = res[0].captures(segment) {
        if let (Some(noun), Some(name)) = (
            caps.get(1).map(|m| m.as_str()),
            caps.get(2).and_then(|m| clean_fact_value(m.as_str())),
        ) {
            // 「我朋友是医生」是职业不是名字：名字组以职业/身份词结尾时不冒充。
            if ![
                "医生", "老师", "学生", "护士", "律师", "警察", "司机", "厨师",
            ]
            .iter()
            .any(|job| name.ends_with(job))
                && !["新", "刚", "也", "都", "很", "在"]
                    .iter()
                    .any(|w| name.starts_with(w))
            {
                push(
                    &mut out,
                    "关系",
                    format!("关系：{noun}叫{name}"),
                    9,
                    TAU_CORE,
                );
                has_relation = true;
            }
        }
    }
    // 有个关系人（活跃层，名字另有锚点时不重复占锚点）
    if let Some(noun) = cap(1, 1) {
        push(&mut out, "关系", format!("关系：有个{noun}"), 7, TAU_ACTIVE);
        has_relation = true;
    }
    // 代词指代名字：上文有关系称谓才消解，否则「她叫…」无主人不入库（防假记忆）
    if let (Some(name), Some(noun)) = (cap(2, 1), last_relation) {
        push(
            &mut out,
            "关系",
            format!("关系：{noun}叫{name}"),
            9,
            TAU_CORE,
        );
        has_relation = true;
    }
    // 关系状态变化（锚点，imp 9 覆盖旧状态语义靠新条目时间序）
    if let Some(state) = cap(3, 1) {
        push(&mut out, "关系", format!("关系：已{state}"), 9, TAU_CORE);
        has_relation = true;
    }
    if let Some(state) = cap(20, 1) {
        let text = if state == "单身" {
            "关系：单身".to_string()
        } else {
            format!("关系：{}", state.trim_end_matches('了'))
        };
        push(&mut out, "关系", text, 8, TAU_CORE);
        has_relation = true;
    }
    if segment.contains("在一起") {
        if let Some(span) = cap(4, 1) {
            if span
                .chars()
                .any(|c| c.is_ascii_digit() || "一二三四五六七八九十半".contains(c))
            {
                push(&mut out, "关系", format!("关系：在一起{span}"), 8, TAU_CORE);
                has_relation = true;
            }
        }
    }
    // 健康：过敏（锚点最高）/ 忌口。单字食物（辣/葱/姜）是完整对象，
    // 不走 clean_fact_value 的 ≥2 实义字门槛，单独清洗（不吃葱同口径）。
    let cap_food = |idx: usize, group: usize| -> Option<String> {
        let raw = res.get(idx)?.captures(segment)?.get(group)?.as_str();
        let value = raw
            .trim()
            .trim_matches(|c: char| CAPTURE_EDGE_PUNCT.contains(c))
            .trim_end_matches('了')
            .to_string();
        if meaningful_count(&value) >= 1 {
            Some(value)
        } else {
            None
        }
    };
    if let Some(value) = cap_food(5, 1) {
        push(
            &mut out,
            "健康",
            format!("健康：对{value}过敏"),
            10,
            TAU_CORE,
        );
    }
    if let Some(value) = cap_food(6, 1) {
        push(&mut out, "健康", format!("忌口：{value}"), 9, TAU_CORE);
    }
    // 偏好否定：弱否定单独标注，不抽成喜欢也不丢弃
    if let Some(value) = cap(15, 1) {
        push(&mut out, "喜好", format!("不太喜欢：{value}"), 8, TAU_CORE);
    }
    // 不再喜欢：对象省略时用上文偏好对象消解（「现在不喜欢了」）
    if segment.contains("不喜欢") || segment.contains("不再喜欢") || segment.contains("不爱")
    {
        let explicit = cap(16, 1).filter(|v| v.chars().count() >= 2);
        let past_or_change = ["现在", "如今", "不再", "以前", "曾经"]
            .iter()
            .any(|w| segment.contains(w));
        if past_or_change {
            if let Some(value) = explicit.or_else(|| last_pref.map(str::to_string)) {
                push(&mut out, "喜好", format!("不再喜欢：{value}"), 8, TAU_CORE);
            }
        } else if segment.contains("不爱") {
            // 「我不爱吃香菜/不爱说话」是现行厌恶，标不喜欢（规则层裸「爱」已被前缀否定挡下）。
            if let Some(value) = explicit {
                push(&mut out, "喜好", format!("不喜欢：{value}"), 8, TAU_CORE);
            }
        }
    }
    // 习惯性不吃/不喝/不抽：时间性拒绝（今天/现在/等下不吃）不是偏好，不入库
    let temporal = [
        "今天", "今晚", "现在", "等下", "待会", "明天", "这顿", "刚才",
    ]
    .iter()
    .any(|w| segment.contains(w));
    if !temporal {
        if let Some(caps) = res[7].captures(segment) {
            if let (Some(verb), Some(value)) = (caps.get(1).map(|m| m.as_str()), cap_food(7, 2)) {
                // 「不吃饭」多为当下状态；对象是泛称餐食时不作偏好。
                if !matches!(value.as_str(), "饭" | "东西" | "晚饭" | "午饭" | "早饭") {
                    push(
                        &mut out,
                        "喜好",
                        format!("不喜欢：{verb}{value}"),
                        8,
                        TAU_CORE,
                    );
                }
            }
        }
    }
    if let Some(value) = cap(8, 1) {
        push(&mut out, "习惯", format!("习惯：从不{value}"), 8, TAU_CORE);
    }
    if let Some(value) = cap(17, 1).or_else(|| cap(17, 2)) {
        push(&mut out, "习惯", format!("习惯：已戒{value}"), 8, TAU_CORE);
    }
    if let Some(value) = cap(9, 1) {
        // 「我经常去那家店」是习惯；「我每天都很累」是状态——状态词尾不入库。
        if !["累", "困", "忙", "饿", "开心", "难过"]
            .iter()
            .any(|w| value.ends_with(w))
        {
            push(&mut out, "习惯", format!("习惯：{value}"), 7, TAU_ACTIVE);
        }
    }
    // 现状/身份隐含
    if let Some(value) = cap(10, 1) {
        push(&mut out, "现状", format!("现状：住在{value}"), 9, TAU_CORE);
    }
    if let Some(value) = cap(11, 1) {
        push(&mut out, "设定", format!("设定：老家{value}"), 8, TAU_CORE);
    } else if let Some(value) = cap(18, 1) {
        push(&mut out, "设定", format!("设定：{value}人"), 8, TAU_CORE);
    }
    if let Some(value) = cap(12, 1) {
        // 「我做饭很好吃/做家务/做梦」不是职业。
        let not_job = ["饭", "菜", "家务", "作业", "梦", "运动"]
            .iter()
            .any(|w| value.starts_with(w))
            || value.contains('好')
            || value.contains('很');
        if meaningful_count(&value) >= 2 && !not_job {
            push(&mut out, "工作", format!("工作：做{value}"), 8, TAU_CORE);
        }
    }
    if segment.contains("辞职") || segment.contains("换工作") || segment.contains("失业") {
        let state = if segment.contains("辞职") {
            "已辞职"
        } else if segment.contains("换工作") {
            "已换工作"
        } else {
            "失业中"
        };
        push(&mut out, "工作", format!("工作：{state}"), 9, TAU_CORE);
    }
    if let Some(value) = cap(13, 1) {
        if value.chars().any(|c| c.is_ascii_digit()) {
            push(
                &mut out,
                "设定",
                format!("设定：今年{value}岁"),
                8,
                TAU_CORE,
            );
        }
    }
    // 属相是单字（龙/虎），同单字食物口径不走 ≥2 实义字门槛。
    if let Some(value) = cap_food(19, 1) {
        push(&mut out, "设定", format!("设定：属{value}"), 8, TAU_CORE);
    }
    if let Some(caps) = res[14].captures(segment) {
        if let (Some(kind), Some(name)) = (
            caps.get(1).map(|m| m.as_str()),
            caps.get(2).and_then(|m| clean_fact_value(m.as_str())),
        ) {
            push(
                &mut out,
                "宠物",
                format!("宠物：{kind}叫{name}"),
                8,
                TAU_CORE,
            );
        }
    }
    // 关系人所在地/工作（活跃层）：我哥在上海工作 / 她在上海工作（指代消解）
    if !has_relation {
        if let Some(place) = cap(21, 1) {
            let owner = relation_in(segment).map(str::to_string).or_else(|| {
                if segment.starts_with(['她', '他']) {
                    last_relation.map(str::to_string)
                } else {
                    None
                }
            });
            if let Some(owner) = owner {
                let verb = ["工作", "上班", "生活", "读书", "上学"]
                    .iter()
                    .find(|v| segment.contains(**v))
                    .copied()
                    .unwrap_or("工作");
                push(
                    &mut out,
                    "关系",
                    format!("关系：{owner}在{place}{verb}"),
                    6,
                    TAU_ACTIVE,
                );
                has_relation = true;
            }
        }
    }
    (out, has_relation)
}

/// 1.0.20 记忆修复①：事实即时本地抽取（零 Token）。按句跑 local_extract，
/// 内容带类别标签入库（如「生日：3月7日」「喜好：颜色是蓝色」），注入时模型
/// 能读懂、召回关键词也命中标签词。高重要度类别直接进核心锚点（tau 0）：
/// 生日（须有日期）、约定类承诺（约定/答应/承诺/说好，非「以后」泛指）、
/// 喜好（喜欢/爱好/不喜欢/讨厌，非裸「爱/怕」）、名字类设定（我叫/本人是，
/// 「我是…」碎片只进活跃层防锚点污染）；其余事实进活跃层（tau 1）。
/// 不喜欢/讨厌单独标注，绝不抽成喜欢（丢否定造假记忆的反面）。
///
/// 1.0.21 隐含事实补强（仍零 Token）：implicit_facts 抽关系人名字/状态、过敏忌口、
/// 弱否定与不再喜欢、习惯、现住/老家/工作/宠物等显式关键词之外的事实；同条
/// 消息内做指代消解（上文关系称谓、偏好对象）；主语守卫——他人的生日/喜好
/// （「我妈生日…」「朋友喜欢…」「她喜欢…」）改标关系类，绝不冒充用户本人进锚点；
/// 过去时偏好（「以前喜欢…」）降活跃层标「曾经喜欢」，不冒充现行偏好。
pub fn extract_facts(content: &str) -> Vec<ExtractedFact> {
    let mut facts: Vec<ExtractedFact> = Vec::new();
    let push_fact = |facts: &mut Vec<ExtractedFact>, fact: ExtractedFact| {
        if !facts.iter().any(|(_, c, _, _)| *c == fact.1) {
            facts.push(fact);
        }
    };
    // 同条消息内的指代上下文：最近提到的关系称谓与偏好对象。
    let mut last_relation: Option<String> = None;
    let mut last_pref: Option<String> = None;
    // 按句与逗号分段：同句「喜欢蓝色，不喜欢红色」分开标注，捕获也不跨子句带碎片。
    for segment in content.split(['。', '！', '？', '；', '，', '\n']) {
        let segment = segment.trim();
        if segment.is_empty() {
            continue;
        }
        // 1.0.22 主体守卫（反向）：用户对 AI 说的事实（「你生日是1月1日」
        // 「你喜欢蓝色」「你叫小雨」）是 AI 的事实，不得记成用户生日/喜好。
        // 本段抽出的事实在段末统一改标 AI· 前缀；疑问语气（…吗）整段不抽。
        let seg_fact_start = facts.len();
        let ai_subject_segment = [
            "你的生日",
            "你生日",
            "你喜欢",
            "你不喜欢",
            "你讨厌",
            "你叫",
            "你的名字",
            "你住在",
            "你的喜好",
        ]
        .iter()
        .any(|w| segment.contains(w));
        let question_like = segment.ends_with(['吗', '呢']);
        let (implicit, implicit_relation) =
            implicit_facts(segment, last_relation.as_deref(), last_pref.as_deref());
        let implicit_pref_negation = implicit.iter().any(|(cat, text, _, _)| {
            cat == "喜好" && (text.starts_with("不太喜欢") || text.starts_with("不再喜欢"))
        });
        for fact in implicit {
            push_fact(&mut facts, fact);
        }
        for (category, value, _imp) in local_extract(&[segment.to_string()]) {
            // 隐含层已给出更准的关系/偏好否定标注时，抑制同段碎片版，避免双份。
            if category == "关系" && implicit_relation {
                continue;
            }
            if category == "喜好" && implicit_pref_negation {
                continue;
            }
            let dislike = category == "喜好"
                && ["不喜欢", "讨厌", "受不了", "忍不了"]
                    .iter()
                    .any(|w| segment.contains(w));
            let past_pref = category == "喜好"
                && !dislike
                && ["以前", "曾经", "过去", "原来"]
                    .iter()
                    .any(|w| segment.contains(w));
            let (label, value, importance, tau) = match category.as_str() {
                "生日" => match clean_birthday_value(&value) {
                    Some(date) => {
                        // 主语守卫：他人的生日改标关系，不进用户生日锚点。
                        let kw = segment.find("生日").unwrap_or(0);
                        match other_subject_before(segment, kw) {
                            Some(owner) => {
                                let owner = if owner == "他" || owner == "她" {
                                    last_relation.clone().unwrap_or(owner)
                                } else {
                                    owner
                                };
                                (
                                    "关系".to_string(),
                                    format!("{owner}生日{date}"),
                                    8,
                                    TAU_CORE,
                                )
                            }
                            None => ("生日".to_string(), date, 10, TAU_CORE),
                        }
                    }
                    None => continue,
                },
                "承诺"
                    if ["约定", "答应", "承诺", "说好"]
                        .iter()
                        .any(|w| segment.contains(w)) =>
                {
                    ("约定".to_string(), value, 9, TAU_CORE)
                }
                "喜好"
                    if [
                        "喜欢",
                        "爱好",
                        "不喜欢",
                        "讨厌",
                        "最爱",
                        "偏爱",
                        "钟爱",
                        "受不了",
                    ]
                    .iter()
                    .any(|w| segment.contains(w)) =>
                {
                    // 主语守卫：他人的喜好改标关系（活跃层），不冒充用户偏好。
                    let kw = [
                        "不喜欢",
                        "喜欢",
                        "讨厌",
                        "爱好",
                        "最爱",
                        "偏爱",
                        "钟爱",
                        "受不了",
                    ]
                    .iter()
                    .filter_map(|w| segment.find(w))
                    .min()
                    .unwrap_or(0);
                    if let Some(owner) = other_subject_before(segment, kw) {
                        let owner = if owner == "他" || owner == "她" {
                            last_relation.clone().unwrap_or(owner)
                        } else {
                            owner
                        };
                        let verb = if dislike { "不喜欢" } else { "喜欢" };
                        (
                            "关系".to_string(),
                            format!("{owner}{verb}{value}"),
                            6,
                            TAU_ACTIVE,
                        )
                    } else if past_pref {
                        last_pref = Some(value.clone());
                        ("曾经喜欢".to_string(), value, 5, TAU_ACTIVE)
                    } else {
                        if !dislike {
                            last_pref = Some(value.clone());
                        }
                        let label = if dislike { "不喜欢" } else { "喜好" };
                        (label.to_string(), value, 8, TAU_CORE)
                    }
                }
                "设定" if segment.contains("我叫") || segment.contains("本人是") => {
                    ("设定".to_string(), value, 9, TAU_CORE)
                }
                _ => (category.clone(), value, 5, TAU_ACTIVE),
            };
            // 压测 B9 碎片过滤：「了湖」「早起开」类截断碎片不入库——
            // 以了/过/着开头且实义字 <4 直接丢弃（「海边」实义 2 字是正常
            // 地点，不得误杀；其余碎片靠晋升门槛挡在锚点外）。
            let meaningful = meaningful_count(&value);
            let junk_start = value.starts_with(['了', '过', '着']);
            if junk_start && meaningful < 4 {
                continue;
            }
            // 生日/喜好主语守卫改标后类别随标签走，召回与总览口径一致。
            let category = if label == "关系" && category != "关系" {
                "关系".to_string()
            } else {
                category
            };
            let text = format!("{label}：{value}");
            push_fact(&mut facts, (category, text, importance, tau));
        }
        if ai_subject_segment {
            if question_like {
                facts.truncate(seg_fact_start);
            } else {
                for fact in facts[seg_fact_start..].iter_mut() {
                    if !fact.1.starts_with("AI·") {
                        fact.1 = format!("AI·{}", fact.1);
                    }
                    fact.0 = "AI自述".to_string();
                    fact.2 = fact.2.min(8);
                }
                // 「你叫小雨/你的名字是小雨」规则层抽不到（只认我叫），单独补。
                for marker in ["你叫", "你的名字是", "你的名字叫"] {
                    if let Some(pos) = segment.find(marker) {
                        let rest = &segment[pos + marker.len()..];
                        let name: String = rest
                            .chars()
                            .take_while(|c| is_cjk(*c) || c.is_ascii_alphanumeric())
                            .take(8)
                            .collect();
                        if name.chars().count() >= 2 {
                            push_fact(
                                &mut facts,
                                (
                                    "AI自述".to_string(),
                                    format!("AI·设定：{name}"),
                                    8,
                                    TAU_CORE,
                                ),
                            );
                        }
                        break;
                    }
                }
            }
        }
        if let Some(noun) = relation_in(segment) {
            last_relation = Some(noun.to_string());
        }
    }
    // 改标后可能与先前 AI 事实同文，去重保留首条。
    let mut seen_text = std::collections::HashSet::new();
    facts.retain(|(_, c, _, _)| seen_text.insert(c.clone()));
    facts
}

/// 1.0.22 AI 自述抽取：assistant 消息里 AI 关于自己的事实（生日/喜好/
/// 设定/关系/约定/习惯等）也进记忆，解决「AI 自己说过的设定聊远了就忘、
/// 前后不一致」。与用户事实严格分主体：
/// * 内容统一加「AI·」前缀、类别 AI自述（「AI·生日：1月1日」），
///   注入时模型能分清是谁的事实，去重也按主体隔离（见 store_memory_layered）；
/// * AI 转述用户事实的句子（「你生日是…」「你喜欢…」「你说过…」）整段丢弃——
///   用户事实只认用户原话，AI 复述可能是幻觉，绝不记成 AI 的、也不冒充用户；
/// * 疑问句、假设/扮演句、引号内引用、给用户的建议句不抽（不是自述）；
/// * 人设优先：与 persona 已声明的同类单值事实（生日/名字/现住等）冲突
///   或重复的自述不入库——人设每轮注入、是最高权威，自述不得与之打架
///   或重复占锚点预算；
/// * 重要度封顶 8（低于用户生日/约定 9–10 与锚点上限豁免线）：
///   稳定自述进核心锚点但受 48 条上限约束，事件/时间/地点/情绪只进活跃层。
/// 溯源 src_id 由调用方（add_text/compress_entries）传入 assistant raw id。
pub fn extract_assistant_facts(content: &str, persona: &str) -> Vec<ExtractedFact> {
    // 剥引号内引用（AI 引用户原话/台词不是自述）。
    let mut unquoted = content.to_string();
    for (open, close) in [('“', '”'), ('「', '」'), ('『', '』')] {
        while let Some(start) = unquoted.find(open) {
            match unquoted[start..].find(close) {
                Some(rel) => {
                    let end = start + rel + close.len_utf8();
                    unquoted.replace_range(start..end, "");
                }
                None => break,
            }
        }
    }
    // 按句过滤：保留句末标点信息判疑问句。
    let mut kept_segments: Vec<String> = Vec::new();
    let mut buf = String::new();
    let mut segments: Vec<(String, bool)> = Vec::new();
    for ch in unquoted.chars() {
        if matches!(ch, '。' | '！' | '？' | '；' | '\n' | '!' | '?') {
            segments.push((buf.trim().to_string(), matches!(ch, '？' | '?')));
            buf.clear();
        } else {
            buf.push(ch);
        }
    }
    if !buf.trim().is_empty() {
        segments.push((buf.trim().to_string(), false));
    }
    for (segment, is_question) in segments {
        if segment.is_empty() || is_question {
            continue;
        }
        // 疑问语气（无问号的反问/征询）不是自述。
        if segment.ends_with(['吗', '呢']) && segment.contains('你') {
            continue;
        }
        // 假设/扮演/条件句：说的是假想身份，不是既定自述。
        if [
            "如果",
            "假如",
            "假设",
            "要是",
            "万一",
            "假装",
            "扮演",
            "假如我是",
        ]
        .iter()
        .any(|w| segment.contains(w))
        {
            continue;
        }
        // 转述用户：你说/你告诉我/记得你…整段丢弃。
        if ["你说", "你告诉", "你提过", "记得你", "听说你", "你刚才"]
            .iter()
            .any(|w| segment.contains(w))
        {
            continue;
        }
        // 用户作主语的事实句（你的生日/你喜欢/你叫/你妈妈…）：是用户事实，
        // 不记成 AI 的；「我答应你…」「我喜欢你」中你是宾语，不在此列。
        let user_subject = segment.starts_with('你')
            || [
                "你的生日",
                "你生日",
                "你喜欢",
                "你不喜欢",
                "你讨厌",
                "你叫",
                "你的名字",
                "你妈妈",
                "你爸爸",
                "你家",
                "你住",
                "你的工作",
                "你过敏",
                "你习惯",
                "你的喜好",
                "你应该",
                "建议你",
                "你可以",
                "你需要",
                "你最好",
            ]
            .iter()
            .any(|w| segment.contains(w));
        if user_subject {
            continue;
        }
        kept_segments.push(segment);
    }
    if kept_segments.is_empty() {
        return Vec::new();
    }
    let cleaned = kept_segments.join("。");

    // 人设已声明事实（单值标签 → 值集合）：冲突/重复裁决用。
    // 人设多为第三人称（「她叫小雨，生日3月7日，喜欢蓝色」），
    // extract_facts 的关系改标（关系：她喜欢蓝色）在此还原成喜好标签。
    let mut persona_facts: Vec<(String, String)> = Vec::new();
    if !persona.trim().is_empty() {
        for (_cat, text, _imp, _tau) in extract_facts(persona) {
            if let Some((label, value)) = text.split_once('：') {
                persona_facts.push((label.to_string(), value.to_string()));
                if label == "关系" {
                    for (pronoun_verb, real_label) in [
                        ("她喜欢", "喜好"),
                        ("他喜欢", "喜好"),
                        ("她不喜欢", "不喜欢"),
                        ("他不喜欢", "不喜欢"),
                    ] {
                        if let Some(v) = value.strip_prefix(pronoun_verb) {
                            persona_facts.push((real_label.to_string(), v.to_string()));
                        }
                    }
                }
            }
        }
        // 人设名字（她叫X/名字是X）extract_facts 抽不到，单独补。
        for marker in ["她叫", "他叫", "名字叫", "名字是", "名叫"] {
            if let Some(pos) = persona.find(marker) {
                let rest = &persona[pos + marker.len()..];
                let name: String = rest
                    .chars()
                    .take_while(|c| is_cjk(*c) || c.is_ascii_alphanumeric())
                    .take(8)
                    .collect();
                if name.chars().count() >= 2 {
                    persona_facts.push(("设定".to_string(), name));
                }
                break;
            }
        }
    }
    // 单值标签：人设已有不同值 → 自述丢弃（人设优先）；喜好等多值标签
    // 只去重不冲突（喜欢蓝色与喜欢红色可共存）。
    const SINGLE_VALUE_LABELS: &[&str] = &["生日", "设定", "现状", "工作"];

    let mut out: Vec<ExtractedFact> = Vec::new();
    for (category, text, importance, _tau) in extract_facts(&cleaned) {
        let Some((label, value)) = text.split_once('：') else {
            continue;
        };
        let (label, value) = (label.to_string(), value.to_string());
        // 他/她作主人的关系事实身份不明（AI 聊的第三人），不入库防假记忆；
        // 关系名词主人（妈妈叫王芳）是 AI 的家人，保留并标 AI 主体。
        if label == "关系" && (value.starts_with('他') || value.starts_with('她')) {
            continue;
        }
        // AI 破角自述（我是AI/机器人）不是角色事实，人设优先于模型自认。
        if label == "设定"
            && ["AI", "人工智能", "机器人", "语言模型", "虚拟", "助手"]
                .iter()
                .any(|w| value.contains(w))
        {
            continue;
        }
        // 人设优先：同标签同值重复、或单值标签冲突，均不入库。
        let persona_dup = persona_facts
            .iter()
            .any(|(l, v)| *l == label && *v == value);
        let persona_conflict = SINGLE_VALUE_LABELS.contains(&label.as_str())
            && persona_facts
                .iter()
                .any(|(l, v)| *l == label && *v != value);
        // 人设原文已含该值（身份类标签）：人设每轮注入，重复存只占预算。
        let persona_contains = !persona.trim().is_empty()
            && value.chars().count() >= 2
            && [
                "生日",
                "设定",
                "喜好",
                "不喜欢",
                "健康",
                "忌口",
                "现状",
                "工作",
                "宠物",
            ]
            .contains(&label.as_str())
            && persona.contains(&value);
        if persona_dup || persona_conflict || persona_contains {
            continue;
        }
        // 分层：稳定自述（生日/喜好/设定/关系/约定/健康/习惯/现状/工作/
        // 宠物/忌口/不太喜欢/不再喜欢/曾经喜欢）进锚点（imp 封顶 8、
        // 受 48 上限约束）；事件/时间/地点/情绪等瞬时内容只进活跃层。
        let stable = !matches!(category.as_str(), "事件" | "时间" | "地点" | "情绪");
        let (imp, tau) = if stable && importance >= 7 {
            (importance.min(8), TAU_CORE)
        } else if stable {
            (importance.min(7), TAU_ACTIVE)
        } else {
            (importance.min(5), TAU_ACTIVE)
        };
        let fact = (
            "AI自述".to_string(),
            if text.starts_with("AI·") {
                text.clone()
            } else {
                format!("AI·{text}")
            },
            imp,
            tau,
        );
        if !out.iter().any(|(_, c, _, _)| *c == fact.1) {
            out.push(fact);
        }
    }
    out
}

/// 本地摘要（零 Token 抽取式，1.0.21 质量提升）。
///
/// 旧实现按「实义字数」排序取句——本质是越长越靠前，长闲聊挤掉短关键句、
/// 重复句占满 120 字、句序被打乱、末尾硬截断在词中间。新实现：
/// 1. 预处理：剥角色前缀（压缩路径的 `user:`/`assistant:`）、URL、Markdown 符号；
/// 2. 打分：批内 bigram IDF（区分度高的词权高）按长度^0.75 归一压长度红利，
///    事实词（生日/约定/决定/时间…）与数字日期加权，疑问句/语气填充句降权；
/// 3. 去重：完全重复与近重复（bigram Jaccard ≥0.85）只留一句；
/// 4. MMR 贪心选句：分数 − 与已选句的冗余惩罚，整句装入 120 字预算，
///    装不下的长句跳过选短句；单句超预算时按分句边界裁剪，不截词中间；
/// 5. 选后恢复原文时序，摘要读起来是连贯的事件顺序而非分数顺序。
pub fn local_summary(texts: &[String]) -> String {
    // ---- 1. 切句（含句末标点类型，疑问句降权要用）----
    struct Cand {
        idx: usize,
        text: String,
        question: bool,
        bigrams: BTreeSet<(char, char)>,
        score: f64,
    }
    let mut raw_sentences: Vec<(String, bool)> = Vec::new();
    for text in texts {
        let cleaned = strip_summary_noise(text);
        let mut buf = String::new();
        for ch in cleaned.chars() {
            if matches!(ch, '。' | '！' | '？' | '；' | '\n' | '…' | '!' | '?') {
                let sentence = buf.trim().trim_end_matches(['：', ':']).trim().to_string();
                if !sentence.is_empty() {
                    raw_sentences.push((sentence, matches!(ch, '？' | '?')));
                }
                buf.clear();
            } else {
                buf.push(ch);
            }
        }
        let sentence = buf.trim().trim_end_matches(['：', ':']).trim().to_string();
        if !sentence.is_empty() {
            raw_sentences.push((sentence, false));
        }
    }
    // 完全重复（去标点空格后）只留首次出现；实义字 <2 的纯语气句直接丢。
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut cands: Vec<Cand> = Vec::new();
    for (text, question) in raw_sentences {
        if meaningful_count(&text) < 2 {
            continue;
        }
        let key: String = text
            .chars()
            .filter(|c| is_cjk(*c) || c.is_ascii_alphanumeric())
            .collect();
        if !seen.insert(key) {
            continue;
        }
        let idx = cands.len();
        cands.push(Cand {
            idx,
            bigrams: summary_bigrams(&text),
            text,
            question,
            score: 0.0,
        });
    }
    if cands.is_empty() {
        return String::new();
    }

    // ---- 2. 打分：IDF 密度 + 事实信号 − 填充/疑问惩罚 ----
    let n = cands.len() as f64;
    let mut df: BTreeMap<(char, char), usize> = BTreeMap::new();
    for cand in &cands {
        for bigram in &cand.bigrams {
            *df.entry(*bigram).or_insert(0) += 1;
        }
    }
    const FACT_WORDS: &[&str] = &[
        "生日",
        "约定",
        "答应",
        "承诺",
        "决定",
        "计划",
        "准备",
        "打算",
        "明天",
        "后天",
        "下周",
        "周末",
        "下月",
        "明年",
        "喜欢",
        "不喜欢",
        "讨厌",
        "过敏",
        "工作",
        "搬家",
        "结婚",
        "分手",
        "辞职",
        "面试",
        "出差",
        "旅行",
        "回家",
        "医院",
        "学校",
        "考试",
        "重要",
        "记得",
        "别忘",
        "名字",
        "住在",
        "老家",
        "习惯",
        "每天",
        "第一次",
        "终于",
        "结果",
        "后来",
        "因为",
        "所以",
        "但是",
        "如果",
    ];
    const FILLER_WORDS: &[&str] = &[
        "哈哈",
        "呵呵",
        "嗯嗯",
        "哦哦",
        "好的",
        "好吧",
        "谢谢",
        "对吧",
        "是吧",
        "你觉得",
        "随便",
        "无所谓",
        "没事",
        "晚安",
        "早安",
        "拜拜",
        "在吗",
        "嘿嘿",
        "哎呀",
        "真的吗",
    ];
    let last_idx = cands.len() - 1;
    for cand in &mut cands {
        let idf_sum: f64 = cand
            .bigrams
            .iter()
            .map(|b| 0.35 + ((n + 1.0) / (*df.get(b).unwrap_or(&1) as f64 + 0.5)).ln())
            .sum();
        let meaningful = meaningful_count(&cand.text).max(1) as f64;
        let mut score = idf_sum / meaningful.powf(0.75);
        let fact_hits = FACT_WORDS
            .iter()
            .filter(|w| cand.text.contains(**w))
            .count();
        score += (fact_hits.min(2) as f64) * 0.9;
        if cand.text.chars().any(|c| c.is_ascii_digit()) {
            score += 0.7;
        }
        if cand.text.contains('《') || cand.text.contains('“') {
            score += 0.4;
        }
        // 首句定话题、末句是最新进展，各给小权重（不压过事实句）。
        if cand.idx == 0 || cand.idx == last_idx {
            score += 0.3;
        }
        if cand.question
            || ["吗", "呢", "什么", "为什么", "怎么", "哪"]
                .iter()
                .any(|w| cand.text.ends_with(w))
        {
            score -= 1.2;
        }
        let filler_hits = FILLER_WORDS
            .iter()
            .filter(|w| cand.text.contains(**w))
            .count();
        score -= filler_hits as f64 * 0.8;
        let chars = cand.text.chars().count();
        if chars > 55 {
            score -= (chars - 55) as f64 / 40.0;
        }
        if chars < 4 && fact_hits == 0 {
            score -= 0.5;
        }
        cand.score = score;
    }

    // ---- 3. 近重复过滤：Jaccard ≥0.85 只留高分者（位置取早者保时序）----
    let mut order: Vec<usize> = (0..cands.len()).collect();
    order.sort_by(|a, b| cands[*b].score.total_cmp(&cands[*a].score));
    let mut kept: Vec<usize> = Vec::new();
    for i in order {
        let near_dup = kept.iter().any(|j| {
            bigram_jaccard(&cands[i].bigrams, &cands[*j].bigrams) >= 0.85
                || (cands[i].text.chars().count() >= 6
                    && cands[*j].text.contains(cands[i].text.as_str()))
        });
        if !near_dup {
            kept.push(i);
        }
    }

    // ---- 4. MMR 选句装入预算（整句优先，装不下跳过选更短的）----
    let max_score = kept
        .iter()
        .map(|i| cands[*i].score)
        .fold(f64::MIN, f64::max)
        .max(0.1);
    let mut selected: Vec<usize> = Vec::new();
    let mut used_chars = 0usize;
    loop {
        if selected.len() >= 6 {
            break;
        }
        let mut best: Option<(f64, usize)> = None;
        for i in &kept {
            if selected.contains(i) {
                continue;
            }
            let len = cands[*i].text.chars().count();
            let sep = if selected.is_empty() { 0 } else { 1 };
            if used_chars + sep + len > LOCAL_SUMMARY_MAX_CHARS {
                continue;
            }
            let redundancy = selected
                .iter()
                .map(|j| bigram_jaccard(&cands[*i].bigrams, &cands[*j].bigrams))
                .fold(0.0f64, f64::max);
            // 负分/低分句（纯填充/疑问）除非一句都没选上，否则不进摘要：
            // 120 字是上限不是配额，宁缺毋滥不拿语气句凑满。
            if !selected.is_empty() && cands[*i].score < 0.35 * max_score {
                continue;
            }
            let mmr = cands[*i].score / max_score - 0.55 * redundancy;
            if best.map(|(b, _)| mmr > b).unwrap_or(true) {
                best = Some((mmr, *i));
            }
        }
        match best {
            Some((_, i)) => {
                used_chars +=
                    cands[i].text.chars().count() + if selected.is_empty() { 0 } else { 1 };
                selected.push(i);
            }
            None => break,
        }
    }
    if selected.is_empty() {
        // 全部句子都超预算：取最高分句按分句边界裁剪（不截词中间）。
        let best = kept
            .iter()
            .max_by(|a, b| cands[**a].score.total_cmp(&cands[**b].score))
            .copied()
            .unwrap_or(0);
        return trim_sentence_to_budget(&cands[best].text, LOCAL_SUMMARY_MAX_CHARS);
    }

    // ---- 5. 恢复时序拼接 ----
    selected.sort_by_key(|i| cands[*i].idx);
    selected
        .iter()
        .map(|i| cands[*i].text.as_str())
        .collect::<Vec<_>>()
        .join("；")
}

/// 摘要预处理：剥角色前缀、URL 与 Markdown 标记，折叠空白。
fn strip_summary_noise(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for token in text.split_whitespace() {
        if token.starts_with("http://")
            || token.starts_with("https://")
            || token.starts_with("www.")
        {
            continue;
        }
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(token.trim_matches(['#', '*', '`', '>', '_']));
    }
    let mut s = out.trim().to_string();
    for prefix in [
        "user:",
        "assistant:",
        "system:",
        "用户：",
        "用户:",
        "助手：",
        "助手:",
    ] {
        if let Some(stripped) = s.strip_prefix(prefix) {
            s = stripped.trim().to_string();
            break;
        }
    }
    s
}

/// 实义字 bigram 集合（去停用字后相邻组对；单字句退化为自配对）。
fn summary_bigrams(text: &str) -> BTreeSet<(char, char)> {
    let chars: Vec<char> = text
        .chars()
        .filter(|c| (is_cjk(*c) && !is_stop(*c)) || c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    if chars.len() < 2 {
        return chars.into_iter().map(|c| (c, c)).collect();
    }
    chars.windows(2).map(|w| (w[0], w[1])).collect()
}

fn bigram_jaccard(a: &BTreeSet<(char, char)>, b: &BTreeSet<(char, char)>) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let inter = a.intersection(b).count() as f64;
    let union = a.union(b).count() as f64;
    inter / union
}

/// 超预算长句按分句（，、：）边界裁剪：保序装入能装下的分句，
/// 单分句仍超预算才用标点感知截断，永不硬截词中间后留半个词。
fn trim_sentence_to_budget(sentence: &str, budget: usize) -> String {
    if sentence.chars().count() <= budget {
        return sentence.to_string();
    }
    let mut out = String::new();
    for clause in sentence.split(['，', '、', '：', ',']) {
        let clause = clause.trim();
        if clause.is_empty() {
            continue;
        }
        let sep = if out.is_empty() { 0 } else { 1 };
        if out.chars().count() + sep + clause.chars().count() > budget {
            break;
        }
        if !out.is_empty() {
            out.push('，');
        }
        out.push_str(clause);
    }
    if out.is_empty() {
        truncate_smart(sentence, budget)
            .trim_end_matches(['，', '、', '：', '；'])
            .to_string()
    } else {
        out
    }
}

/// 新建一条 local 摘要并登记索引（sum 为空与全部满额后新建共用）。
fn push_local_summary(
    sess: &mut SessionMemory,
    sid: &str,
    content: &str,
    from: i64,
    cur: i64,
    src_ids: Vec<i64>,
) {
    // 压测 B10：本地摘要带来源 raw id（旧实现 vec![]，溯源断链）。
    let mut entry = Entry::new_summary(
        &truncate_chars(content.trim(), LOCAL_SUMMARY_MAX_CHARS),
        from,
        cur,
        src_ids,
        sess.sum.len(),
        cur,
    );
    entry.method = "local".to_string();
    let i = sess.sum.len();
    let c = entry.c.clone();
    sess.sum.push(entry);
    idx_add(sess, sid, &format!("sum:{i}"), &c);
}

fn update_summaries(sess: &mut SessionMemory, sid: &str, cur: i64) {
    if sess.sum.len() > 50 {
        return;
    }
    let recent: Vec<RawMessage> = sess.raw.iter().rev().take(RECENT).cloned().collect();
    let mut recent_ids: Vec<i64> = recent.iter().map(|m| m.id).collect();
    recent_ids.sort_unstable();
    if recent.is_empty() {
        return;
    }
    let recent_text: String = recent
        .iter()
        .map(|m| m.c.as_str())
        .collect::<Vec<_>>()
        .join(" ");
    let recent_lines: Vec<String> = recent.iter().map(|m| m.c.clone()).collect();
    let new_part = local_summary(&recent_lines);
    let from = recent.iter().map(|m| m.id).min().unwrap_or(0);

    // M5 修复轮 P1-11：local 摘要允许新建——旧实现 sum 为空直接 return，
    // 摘要永不新建（只能在已有摘要上合并），长聊记忆链从第一步就断。
    if sess.sum.is_empty() {
        if !new_part.trim().is_empty() {
            push_local_summary(sess, sid, &new_part, from, cur, recent_ids.clone());
        }
        return;
    }

    let mut merged_any = false;
    for i in 0..sess.sum.len() {
        if sess.sum[i].state != "done" || sess.sum[i].c.chars().count() >= LOCAL_SUMMARY_MAX_CHARS {
            continue;
        }
        let theme: BTreeSet<char> = sess.sum[i]
            .c
            .chars()
            .filter(|c| is_cjk(*c) && !is_stop(*c))
            .collect();
        if theme.is_empty() || !theme.iter().any(|c| recent_text.contains(*c)) {
            continue;
        }
        let combined = truncate_chars(
            &format!("{}；{}", sess.sum[i].c, new_part),
            LOCAL_SUMMARY_MAX_CHARS,
        );
        if combined != sess.sum[i].c {
            sess.sum[i].c = combined.clone();
            // M5 修复轮 P1-11：合并后推进摘要水位（to/lr/lu），否则差值触发每条消息都命中。
            sess.sum[i].to = cur;
            for id in &recent_ids {
                merge_src_ids(&mut sess.sum[i], Some(*id));
            }
            sess.sum[i].lr = cur;
            sess.sum[i].lu = now();
            idx_add(sess, sid, &format!("sum:{}", i), &combined);
            merged_any = true;
        }
    }
    // 1.0.20 记忆修复②：无可合并摘要时新建一条——旧实现全部摘要满 120 字
    // （或主题不合）后只推进水位，长聊后段话题永远进不了「最近话题」，
    // 本地摘要停产。新建内容与已有摘要同文时不重复建（只推进水位防重触发）。
    if !merged_any && !new_part.trim().is_empty() {
        let candidate = truncate_chars(new_part.trim(), LOCAL_SUMMARY_MAX_CHARS);
        if !sess.sum.iter().any(|s| s.c == candidate) {
            push_local_summary(sess, sid, &candidate, from, cur, recent_ids.clone());
            return;
        }
    }
    // M5 修复轮 P1-11：即便本轮无内容合并（全部跳过/合并无变化），也推进最新水位到 cur，
    // 否则差值触发条件恒成立，每条消息都重复尝试摘要。
    if let Some(s) = sess.sum.iter_mut().max_by_key(|s| s.to) {
        if s.to < cur {
            s.to = cur;
            s.lr = cur;
        }
    }
}

// ---------------------------------------------------------------------------
// 条目写入 / 语义去重 / 编号回溯
// ---------------------------------------------------------------------------
pub fn store_memory(
    sess: &mut SessionMemory,
    sid: &str,
    category: &str,
    content: &str,
    importance: i32,
    action: &str,
    old_content: Option<&str>,
    cur: i64,
) {
    let content = content.trim();
    if content.is_empty() {
        return;
    }
    if action == "delete" {
        sess.mem.retain(|item| item.c != content);
        rebuild_mem_index(sess, sid);
        return;
    }
    if action == "update" {
        if let Some(old) = old_content {
            sess.mem.retain(|item| item.c != old);
            rebuild_mem_index(sess, sid);
        }
    }
    // 显式写入（工具/手动路径）：manual 来源可更正抽取事实，不受
    // 时间序守卫与过敏偏好守卫限制（手动锚点 cat=anchor 仍不可顶，
    // 其编辑走 m9 锚点路径，落库侧对 anchor 行有删除保护）。
    store_memory_layered_origin(
        sess,
        sid,
        category,
        content,
        importance,
        TAU_ACTIVE,
        cur,
        Some(cur),
        true,
    );
}

/// 分层写入：冲突替换（同主体同槽位新值替旧值）先于语义去重裁决；
/// 语义去重（cos ≥ 阈值）命中已有条目时不重复存，只 LTP 强化；
/// 目标层为核心锚点时把已有条目晋升 tau 0，反之永不降级已有锚点
/// （临时住宿槽例外：强制临时层）。
/// 1.0.31 B 融入 S3：superseded 保留上限裁剪（删最旧，位置变化由调用方重建索引）。
fn prune_superseded(sess: &mut SessionMemory) {
    let total = sess.mem.iter().filter(|e| e.is_superseded()).count();
    if total <= SUPERSEDED_KEEP_MAX {
        return;
    }
    let mut drop_left = total - SUPERSEDED_KEEP_MAX;
    sess.mem.retain(|e| {
        if e.is_superseded() && drop_left > 0 {
            drop_left -= 1;
            false
        } else {
            true
        }
    });
}

pub fn store_memory_layered(
    sess: &mut SessionMemory,
    sid: &str,
    category: &str,
    content: &str,
    importance: i32,
    tau: u8,
    cur: i64,
    src_id: Option<i64>,
) {
    store_memory_layered_origin(
        sess, sid, category, content, importance, tau, cur, src_id, false,
    );
}

#[allow(clippy::too_many_arguments)]
fn store_memory_layered_origin(
    sess: &mut SessionMemory,
    sid: &str,
    category: &str,
    content: &str,
    importance: i32,
    tau: u8,
    cur: i64,
    src_id: Option<i64>,
    manual: bool,
) {
    let content = content.trim();
    if content.is_empty() {
        return;
    }
    // 1.0.22 锚点存短式：进核心层的长句先压到 ANCHOR_STORE_CHAR_CAP，
    // 48 条锚点注入时才装得进 600 预算；活跃层条目保留原文（召回靠细节）。
    // 已是短式的抽取事实（生日/喜好等）压缩为恒等，不受影响。
    let stored;
    let content = if tau == TAU_CORE {
        stored = compress_anchor_text(content, ANCHOR_STORE_CHAR_CAP);
        stored.as_str()
    } else {
        content
    };
    let key = fact_conflict_key(category, content, importance);
    // 临时住宿永不进锚点、不顶常住地。
    let tau = if key.as_deref().is_some_and(|k| k.ends_with(":现住临时")) {
        TAU_EPHEMERAL
    } else {
        tau
    };
    // 过敏 ↔ 偏好同对象单向压制（安全事实优先）：过敏入库删同对象
    // 偏好（手动锚点行落库侧受保护、删不掉，不在此删以免重载双存）；
    // 已有过敏时抽取的同对象喜好拒入，喜好永不顶掉过敏。
    if let Some(k) = key.as_deref() {
        if k.contains(":过敏:") {
            let pref_key = k.replace(":过敏:", ":偏好:");
            let mut changed = false;
            for e in sess.mem.iter_mut() {
                if e.cat != "anchor"
                    && !e.is_superseded()
                    && fact_conflict_key(&e.cat, &e.c, e.imp).as_deref()
                        == Some(pref_key.as_str())
                {
                    // S3：同对象偏好标 superseded 保留可查，不再物理删除。
                    e.state = "superseded".to_string();
                    changed = true;
                }
            }
            if changed {
                prune_superseded(sess);
                rebuild_mem_index(sess, sid);
            }
        } else if k.contains(":偏好:") && !manual {
            let allergy_key = k.replace(":偏好:", ":过敏:");
            if sess
                .mem
                .iter()
                .any(|e| {
                    !e.is_superseded()
                        && fact_conflict_key(&e.cat, &e.c, e.imp).as_deref()
                            == Some(allergy_key.as_str())
                })
            {
                return;
            }
        }
    }
    // 冲突替换（先于语义去重）：同主体同槽位新值替代旧条目。
    // 1.0.31 B 融入 S3 冲突算子：旧条目标 superseded 保留可查、不注入/
    // 不检索（此前就地改写删除旧值），新条目继承层级/k 上限、imp 取高、
    // 合并全部溯源 src_ids。落库经 memories.meta.state 持久化标记。
    if let Some(key) = key.as_deref() {
        let hits: Vec<usize> = sess
            .mem
            .iter()
            .enumerate()
            .filter(|(_, e)| {
                !e.is_superseded()
                    && fact_conflict_key(&e.cat, &e.c, e.imp).as_deref() == Some(key)
            })
            .map(|(i, _)| i)
            .collect();
        if !hits.is_empty() {
            // 手动锚点保护：恰写成「生日：X」格式的手动锚点不被任何
            // store 路径顶掉（落库侧 anchor 行删除保护会让旧值重载
            // 复活双存）；更正手动锚点走 m9 编辑。抽取事实直接丢弃，
            // 不另存一条与手动锚点矛盾的条目。
            if hits
                .iter()
                .any(|&i| sess.mem[i].cat == "anchor" && sess.mem[i].c != content)
            {
                return;
            }
            let mut merged_src: Vec<i64> = hits
                .iter()
                .flat_map(|&i| sess.mem[i].src_ids.iter().copied())
                .collect();
            if let Some(id) = src_id.filter(|id| *id > 0) {
                merged_src.push(id);
            }
            merged_src.sort_unstable();
            merged_src.dedup();
            if merged_src.len() > 20 {
                merged_src.drain(..merged_src.len() - 20);
            }
            let exact: Vec<usize> = hits
                .iter()
                .copied()
                .filter(|&i| sess.mem[i].c == content)
                .collect();
            if !exact.is_empty() {
                // 存量双条收敛：保留与新值相同条（手动锚点优先），
                // 合并溯源、删其余同槽位条目。旧实现 hits 中有相同值
                // 就整步跳过，存量双生日永存。
                let keep = exact
                    .iter()
                    .copied()
                    .find(|&i| sess.mem[i].cat == "anchor")
                    .unwrap_or(exact[0]);
                let removed = hits.len() > 1;
                let removed_contents: Vec<String> = hits
                    .iter()
                    .filter(|&&i| sess.mem[i].c != content)
                    .map(|&i| sess.mem[i].c.clone())
                    .collect();
                let keep_imp = hits
                    .iter()
                    .map(|&i| sess.mem[i].imp)
                    .max()
                    .unwrap_or(importance)
                    .max(importance);
                for &i in hits.iter().filter(|&&i| i != keep) {
                    sess.mem[i].state = "superseded".to_string();
                }
                let item = &mut sess.mem[keep];
                item.imp = keep_imp;
                item.src_ids = merged_src;
                if tau == TAU_EPHEMERAL && key.ends_with(":现住临时") {
                    item.tau = TAU_EPHEMERAL;
                    item.layer = layer_name(TAU_EPHEMERAL).to_string();
                }
                item.title = make_title_card(&item.cat, &item.c);
                item.lu = now();
                ltp(item, cur);
                if removed {
                    prune_superseded(sess);
                    rebuild_mem_index(sess, sid);
                    scrub_stale_summaries(sess, &removed_contents, content);
                }
                return;
            }
            // 时间序守卫：旧 raw 压缩重抽到的旧值不得翻回已更正的新值；
            // 无 src 的抽取来源同样不得替换（旧实现只在 src 有值时守，
            // 无 src 重抽取可翻回）。手动来源可更正。
            let latest_src = hits
                .iter()
                .flat_map(|&i| sess.mem[i].src_ids.iter().copied())
                .max();
            if !manual {
                if let Some(latest) = latest_src {
                    if src_id.is_none_or(|src| src < latest) {
                        return;
                    }
                }
            }
            let old_contents: Vec<String> =
                hits.iter().map(|&i| sess.mem[i].c.clone()).collect();
            let old_tau = hits.iter().map(|&i| sess.mem[i].tau).min().unwrap_or(tau);
            let old_k = hits.iter().map(|&i| sess.mem[i].k).max().unwrap_or(0);
            let new_imp = hits
                .iter()
                .map(|&i| sess.mem[i].imp)
                .max()
                .unwrap_or(importance)
                .max(importance);
            // 层级只升不降；新进核心仍受锚点上限（旧条目已占核心位时
            // 替换不新增占位，不受上限影响）。临时住宿强制临时层。
            let can_core =
                effective_tau(sess, TAU_CORE, importance.max(0)) == TAU_CORE || importance >= 9;
            let desired_tau = old_tau.min(tau);
            let new_tau = if key.ends_with(":现住临时") {
                TAU_EPHEMERAL
            } else if desired_tau == TAU_CORE && old_tau != TAU_CORE && !can_core && new_imp < 9 {
                TAU_ACTIVE
            } else {
                desired_tau
            };
            // S3：旧值标 superseded 保留（可查不注入），新值独立成条；
            // 翻回曾经的旧值时复活同文 superseded 条目，不另存同文双条
            // （落库按 content 同步，同文双条会互相吞没）。
            for &i in &hits {
                sess.mem[i].state = "superseded".to_string();
            }
            if let Some(item) = sess
                .mem
                .iter_mut()
                .find(|e| e.is_superseded() && e.c == content)
            {
                item.state = String::new();
                item.cat = category.to_string();
                item.imp = new_imp;
                item.tau = new_tau;
                item.layer = layer_name(new_tau).to_string();
                item.src_ids = merged_src;
                item.k = item.k.max(old_k);
                item.title = make_title_card(category, content);
                item.ts = now();
                item.lu = now();
                ltp(item, cur);
            } else {
                let mut entry = Entry::new_memory(category, content, new_imp, cur);
                entry.tau = new_tau;
                entry.layer = layer_name(new_tau).to_string();
                entry.src_ids = merged_src;
                entry.k = old_k;
                ltp(&mut entry, cur);
                sess.mem.push(entry);
            }
            prune_superseded(sess);
            // 旧词索引残留会让旧值仍可被检索命中，重建（superseded 不入索引）；
            // 已生成摘要里的旧值段内替换为新值（历史叙述段保留）。
            rebuild_mem_index(sess, sid);
            scrub_stale_summaries(sess, &old_contents, content);
            return;
        }
    }
    let vec_c = embed(content);
    // 锚点上限裁决须在借用 sess.mem 前算好（压测 B9）。
    let can_core = effective_tau(sess, TAU_CORE, importance.max(0)) == TAU_CORE || importance >= 9;
    let ai_subject = fact_is_ai_subject(category, content);
    let new_disc = discriminators(content);
    let mut revived = false;
    for item in sess.mem.iter_mut() {
        if item.is_superseded() {
            // S3 翻回旧值：同文 superseded 条目复活（不另存同文双条，
            // 落库按 content 同步会互相吞没）；其余 superseded 不参与去重。
            if !revived
                && item.c == content
                && fact_is_ai_subject(&item.cat, &item.c) == ai_subject
            {
                item.state = String::new();
                item.cat = category.to_string();
                item.imp = item.imp.max(importance);
                item.title = make_title_card(category, content);
                merge_src_ids(item, src_id);
                if tau == TAU_CORE && item.tau != TAU_CORE && (can_core || item.imp >= 9) {
                    item.tau = TAU_CORE;
                    item.layer = layer_name(TAU_CORE).to_string();
                }
                ltp(item, cur);
                revived = true;
            }
            continue;
        }
        // 1.0.22 主体隔离去重：用户事实与 AI 自述永不互吞（同生日不同主体
        // 是两条事实）；同主体内仍走语义去重 + LTP + 溯源合并。
        if fact_is_ai_subject(&item.cat, &item.c) != ai_subject {
            continue;
        }
        // 去重判别词守卫：仅差名字/数字/星期/极性的近似句不得合并。
        if item.c != content
            && !new_disc.is_empty()
            && !discriminators(&item.c).is_empty()
            && discriminators(&item.c) != new_disc
        {
            continue;
        }
        if item.c == content || cos(&vec_c, &embed(&item.c)) >= MEM_DEDUP_THRESHOLD {
            if item.title.trim().is_empty() {
                item.title = make_title_card(&item.cat, &item.c);
            }
            item.imp = item.imp.max(importance);
            // 压测 B10：去重命中也补溯源（旧条目 src_ids 为空时靠重复提及回填）。
            merge_src_ids(item, src_id);
            if tau == TAU_CORE && item.tau != TAU_CORE && (can_core || item.imp >= 9) {
                item.tau = TAU_CORE;
                item.layer = layer_name(TAU_CORE).to_string();
            }
            ltp(item, cur); // 语义命中同样触发 LTP
            return;
        }
    }
    if revived {
        rebuild_mem_index(sess, sid);
        return;
    }
    let mut entry = Entry::new_memory(category, content, importance, cur);
    // 压测 B10：抽取入库写来源 raw id，落库为 memories.source_message_ids。
    merge_src_ids(&mut entry, src_id);
    entry.tau = effective_tau(sess, tau, importance);
    entry.layer = layer_name(entry.tau).to_string();
    idx_add(sess, sid, &format!("mem:{}", sess.mem.len()), &entry.c);
    sess.mem.push(entry);
}

pub fn get_original<'a>(sess: &'a SessionMemory, src_id: i64) -> Option<&'a RawMessage> {
    sess.raw.iter().find(|m| m.id == src_id)
}

pub fn locate_compressed<'a>(sess: &'a SessionMemory, src_id: i64) -> Option<(usize, &'a Entry)> {
    sess.sum
        .iter()
        .enumerate()
        .find(|(_, entry)| entry.src_ids.contains(&src_id))
}

pub fn list_compressed_ids(sess: &SessionMemory) -> BTreeMap<i64, (usize, i64, i64)> {
    let mut result = BTreeMap::new();
    for entry in &sess.sum {
        for src_id in &entry.src_ids {
            result.insert(*src_id, (entry.seq, entry.from, entry.to));
        }
    }
    result
}

// ---------------------------------------------------------------------------
// 融合检索
// ---------------------------------------------------------------------------
#[derive(Debug, Clone)]
pub struct Hit {
    pub content: String,
    pub imp: i32,
    pub k: u32,
    pub tau: u8,
    pub kind: String,
    pub id: Option<i64>,
    pub role: Option<String>,
    pub used: u32,
}

fn keyword_score(content: &str, query_terms: &BTreeSet<String>) -> f64 {
    let lower = content.to_lowercase();
    let phrase_hits = query_terms
        .iter()
        .filter(|term| term.chars().count() >= 2 && lower.contains(term.as_str()))
        .count();
    let char_hits = query_terms
        .iter()
        .filter(|term| term.chars().count() == 1 && lower.contains(term.as_str()))
        .count();
    phrase_hits as f64 * 2.0 + char_hits as f64 * 0.5
}

pub fn score(
    content: &str,
    query_terms: &BTreeSet<String>,
    vec_q: &[f32],
    item: &Entry,
    cur_turn: i64,
) -> f64 {
    let kw = keyword_score(content, query_terms);
    let cos_sim = cos(vec_q, &embed(content));
    if kw == 0.0 && cos_sim < COS_MIN {
        return 0.0;
    }
    let weight = decay(item.tau, item.k, item.lr, cur_turn);
    kw * KW_WEIGHT * weight
        + cos_sim * COS_WEIGHT
        + item.imp as f64 * IMP_WEIGHT
        + item.k as f64 * K_WEIGHT
}

fn search_comp(
    sess: &SessionMemory,
    sid: &str,
    query_terms: &BTreeSet<String>,
    vec_q: &[f32],
    top_k: usize,
) -> Vec<Hit> {
    let cur = current_turn(sess);
    let candidates = idx_candidates(sess, sid, query_terms);
    let mut scored: Vec<(f64, Hit)> = Vec::new();

    for (i, entry) in sess.sum.iter().enumerate() {
        if !candidates.is_empty() && !candidates.contains(&format!("sum:{}", i)) {
            continue;
        }
        let value = score(&entry.c, query_terms, vec_q, entry, cur);
        if value > 0.0 {
            scored.push((
                value,
                Hit {
                    content: entry.c.clone(),
                    imp: entry.imp,
                    k: entry.k,
                    tau: entry.tau,
                    kind: "summary".to_string(),
                    id: None,
                    role: None,
                    used: 0,
                },
            ));
        }
    }
    for (i, entry) in sess.mem.iter().enumerate() {
        if entry.is_superseded() {
            continue;
        }
        if !candidates.is_empty() && !candidates.contains(&format!("mem:{}", i)) {
            continue;
        }
        let value = score(&entry.c, query_terms, vec_q, entry, cur);
        if value > 0.0 {
            scored.push((
                value,
                Hit {
                    content: entry.c.clone(),
                    imp: entry.imp,
                    k: entry.k,
                    tau: entry.tau,
                    kind: "memory".to_string(),
                    id: None,
                    role: None,
                    used: 0,
                },
            ));
        }
    }
    scored.sort_by(|a, b| b.0.total_cmp(&a.0));
    scored.into_iter().take(top_k).map(|(_, hit)| hit).collect()
}

fn search_raw(
    sess: &SessionMemory,
    sid: &str,
    query_terms: &BTreeSet<String>,
    vec_q: &[f32],
    top_k: usize,
) -> Vec<Hit> {
    let cur = current_turn(sess);
    let candidates = idx_candidates(sess, sid, query_terms);
    let mut scored: Vec<(f64, Hit)> = Vec::new();
    for message in &sess.raw {
        let key = format!("raw:{}", message.id);
        if !candidates.is_empty() && !candidates.contains(&key) {
            continue;
        }
        let kw = keyword_score(&message.c, query_terms);
        let cos_sim = cos(vec_q, &embed(&message.c));
        if kw == 0.0 && cos_sim < COS_MIN {
            continue;
        }
        let last = if message.lr != 0 {
            message.lr
        } else {
            (message.id - 1) / 2
        };
        let weight = decay(TAU_ACTIVE, message.uses, last, cur);
        let value = (kw * KW_WEIGHT + cos_sim * COS_WEIGHT) * weight;
        if value > 0.0 {
            scored.push((
                value,
                Hit {
                    content: message.c.clone(),
                    imp: 5,
                    k: message.uses,
                    tau: TAU_ACTIVE,
                    kind: "raw".to_string(),
                    id: Some(message.id),
                    role: Some(message.r.clone()),
                    used: message.uses,
                },
            ));
        }
    }
    scored.sort_by(|a, b| b.0.total_cmp(&a.0));
    scored.into_iter().take(top_k).map(|(_, hit)| hit).collect()
}

fn compress_entries(sess: &mut SessionMemory, sid: &str, message_ids: &[i64], cur: i64) {
    for id in message_ids {
        let messages: Vec<RawMessage> = sess.raw.iter().filter(|m| m.id == *id).cloned().collect();
        if messages.is_empty() {
            continue;
        }
        let texts: Vec<String> = messages
            .iter()
            .map(|m| format!("{}: {}", m.r, m.c))
            .collect();
        let digest = local_summary(&texts);
        let seq = sess.sum.len() + 1;
        let entry = Entry::new_summary(
            &digest,
            *id,
            *id,
            messages.iter().map(|m| m.id).collect(),
            seq,
            cur,
        );
        idx_add(sess, sid, &format!("sum:{}", sess.sum.len()), &entry.c);
        sess.sum.push(entry);
        // 与即时抽取同一格式化/分层口径：压缩时重复抽到同一事实走语义去重，
        // 不再另存一份无标签碎片；用户消息抽用户事实、assistant 消息抽
        // AI 自述（主体隔离，助手的话不冒充用户事实），溯源各自 raw id。
        for message in messages.iter() {
            let facts = if message.r == "user" {
                extract_facts(&message.c)
            } else if message.r == "assistant" {
                extract_assistant_facts(&message.c, &sess.persona.clone())
            } else {
                Vec::new()
            };
            for (category, content, importance, tau) in facts {
                store_memory_layered(
                    sess,
                    sid,
                    &category,
                    &content,
                    importance,
                    tau,
                    cur,
                    Some(message.id),
                );
            }
        }
    }
}

fn bump_use(sess: &mut SessionMemory, hits: &mut [Hit], cur: i64) {
    for hit in hits.iter_mut() {
        if let Some(id) = hit.id {
            if let Some(message) = sess.raw.iter_mut().find(|m| m.id == id) {
                message.uses = message.uses.saturating_add(1);
                message.lr = cur;
                // 与上游一致：_bump_use 就地改写命中项，供后续压缩阈值判断。
                hit.used = message.uses;
            }
        }
    }
}

fn maybe_compress(sess: &mut SessionMemory, sid: &str, hits: &[Hit], cur: i64) {
    let ids: Vec<i64> = hits
        .iter()
        .filter(|hit| hit.used >= COMPRESS_USE)
        .filter_map(|hit| hit.id)
        .take(COMP_WIN)
        .collect();
    compress_entries(sess, sid, &ids, cur);
}

pub fn retrieve_text(
    sess: &mut SessionMemory,
    sid: &str,
    query: &str,
    vec_q: &[f32],
) -> (Vec<Hit>, Option<String>) {
    let query_terms = terms(query);
    let cur = current_turn(sess);

    let hits = search_comp(sess, sid, &query_terms, vec_q, TOP_K);
    if !hits.is_empty() {
        for hit in &hits {
            for item in sess.sum.iter_mut().chain(sess.mem.iter_mut()) {
                if !item.is_superseded() && item.c == hit.content {
                    ltp(item, cur);
                    item.lu = now();
                }
            }
        }
        consolidate(sess, sid);
        return (hits, Some("compressed".to_string()));
    }

    let mut hits = search_raw(sess, sid, &query_terms, vec_q, RAW_TOP_K);
    if !hits.is_empty() {
        bump_use(sess, &mut hits, cur);
        maybe_compress(sess, sid, &hits, cur);
        consolidate(sess, sid);
        return (hits, Some("raw".to_string()));
    }
    (Vec::new(), None)
}

fn add_text(sess: &mut SessionMemory, sid: &str, role: &str, content: &str) {
    let id = sess.raw.last().map(|m| m.id + 1).unwrap_or(1);
    sess.raw.push(RawMessage {
        id,
        r: role.to_string(),
        c: content.to_string(),
        ts: now(),
        uses: 0,
        lr: 0,
    });
    idx_add(sess, sid, &format!("raw:{}", id), content);

    let cur = current_turn(sess);
    // 1.0.20 记忆修复①：用户消息入记忆时同步本地抽取事实（零 Token）——
    // 旧实现只在 raw 被召回 ≥3 次压缩时才抽取，生日/约定/喜好聊远了就丢。
    // 高重要度进锚点、其余进活跃层，语义去重防重复存（见 extract_facts）。
    if role == "user" {
        for (category, fact, importance, tau) in extract_facts(content) {
            store_memory_layered(sess, sid, &category, &fact, importance, tau, cur, Some(id));
        }
    } else if role == "assistant" {
        // 1.0.22 AI 自述：assistant 关于自己的事实进记忆（AI· 前缀分主体、
        // 人设优先、去重、src_id 溯源到本条 assistant raw）。
        let persona = sess.persona.clone();
        for (category, fact, importance, tau) in extract_assistant_facts(content, &persona) {
            store_memory_layered(sess, sid, &category, &fact, importance, tau, cur, Some(id));
        }
    }
    if sess.raw.len() > RAW_MAX {
        let keep_recent = RAW_MAX / 2;
        let split = sess.raw.len() - keep_recent;
        let mut old: Vec<RawMessage> = sess.raw[..split].to_vec();
        let recent: Vec<RawMessage> = sess.raw[split..].to_vec();
        old.sort_by_key(|m| (m.uses, m.id));
        let drop_count = old.len() / 2;
        let to_drop: Vec<i64> = old[..drop_count].iter().map(|m| m.id).collect();
        for id in &to_drop {
            let can_compress = sess
                .raw
                .iter()
                .find(|m| m.id == *id)
                .map(|m| m.uses >= COMPRESS_USE)
                .unwrap_or(false);
            if can_compress {
                compress_entries(sess, sid, &[*id], cur);
            }
            idx_remove(sess, sid, &format!("raw:{}", id));
        }
        let mut keep = old[drop_count..].to_vec();
        keep.extend(recent);
        keep.sort_by_key(|m| m.id);
        sess.raw = keep;
        // 轮转后重建一次索引，防止压缩桶新增条目与摘要索引漂移。
        rebuild_index(sess, sid);
    }

    // M5 修复轮 P1-11：轮数口径修正——SUMMARY_UPDATE_INTERVAL 的单位是「轮」（1 轮≈2 条消息），
    // 旧实现按消息条数取模（实际每半数轮次就触发一次，频率翻倍），且精确取模在失败后过号永不补触发。
    // 改为「距上次摘要水位的新增消息数 ≥ INTERVAL×2」：失败不推进水位，下次自动重试。
    let last_summary_to = sess.sum.iter().map(|s| s.to).max().unwrap_or(0);
    // 摘要双档互斥：llm 档不在此跑本地摘要（见 SessionMemory.summary_mode），
    // 水位留给 maybe_llm_summary；local 档行为不变。
    if sess.summary_mode != "llm"
        && cur > 0
        && cur - last_summary_to >= SUMMARY_UPDATE_INTERVAL * 2
    {
        update_summaries(sess, sid, cur);
    }
    let count = sess.raw.len();
    let dream_interval = if count < 100 {
        DREAM_MIN_INTERVAL
    } else if count < 500 {
        DREAM_INTERVAL
    } else {
        DREAM_MAX_INTERVAL
    };
    if cur > 0 && cur % dream_interval == 0 {
        dream(sess, sid);
    }
}

// ---------------------------------------------------------------------------
// 快速路径与 token 预算
// ---------------------------------------------------------------------------
pub fn should_recall(message: &str) -> bool {
    if RECALL_HINTS.iter().any(|hint| message.contains(hint)) {
        return true;
    }
    let trimmed = message.trim();
    if trimmed.chars().count() <= 6 {
        for pattern in NO_RECALL_PATTERNS {
            if Regex::new(pattern)
                .map(|re| re.is_match(trimmed))
                .unwrap_or(false)
            {
                return false;
            }
        }
    }
    if local_recall_heuristic(trimmed) {
        return true;
    }
    if VAGUE_REFS.iter().any(|word| trimmed.contains(word)) {
        return true;
    }
    // 无 LLM 判断路径：不确定即不回忆。
    false
}

fn local_recall_heuristic(message: &str) -> bool {
    if message.chars().count() < 8 {
        return false;
    }
    let has_question = RECALL_QUESTION_WORDS
        .iter()
        .any(|word| message.contains(word));
    let has_past = RECALL_PAST_REFS.iter().any(|word| message.contains(word));
    if has_question && has_past {
        return true;
    }
    has_question && message.chars().count() >= 12
}

/// 分层预算分配：groups 按保留优先级从高到低排列，依次占用 budget。
/// 即裁剪顺序与优先级相反——排在后面的组先被裁。
/// 每组参数：(条目, 单条字符上限 0=不截断, 超预算时是否允许把首个放不下的
/// 条目截短到剩余预算)。组内顺序即保留顺序，放不下且不可截短的条目跳过续装。
fn fit_groups(groups: Vec<(Vec<String>, usize, bool)>, budget: usize) -> Vec<Vec<String>> {
    let mut used: usize = 0;
    let mut out: Vec<Vec<String>> = Vec::with_capacity(groups.len());
    for (items, char_cap, allow_partial) in groups {
        let mut kept: Vec<String> = Vec::new();
        for line in items {
            let truncated = if char_cap > 0 {
                truncate_smart(&line, char_cap)
            } else {
                line
            };
            let cost = est_tokens(&truncated);
            if used + cost <= budget {
                used += cost;
                kept.push(truncated);
                continue;
            }
            // 超预算：允许截短的组把该条截到剩余预算（中文 1 字 1 token），
            // 剩余不足 2 字则舍弃该条与本组后续条目。
            let remain = budget.saturating_sub(used);
            if allow_partial && remain >= 2 {
                let shortened: String = truncated.chars().take(remain).collect();
                used = budget;
                kept.push(shortened);
                break;
            }
            // 跳过续装：一条超长行不得堵死后面能装下的短行（旧实现 break）。
            continue;
        }
        out.push(kept);
    }
    out
}

/// 三层记忆分层裁剪（默认预算 600）：见 fit_budget_layered_with_budget。
pub fn fit_budget_layered(
    anchors: Vec<String>,
    active: Vec<String>,
    ephemeral: Vec<String>,
    summaries: Vec<String>,
    recent: Vec<String>,
) -> (Vec<String>, Vec<String>, Vec<String>, Vec<String>) {
    fit_budget_layered_with_budget(anchors, active, ephemeral, summaries, recent, TOKEN_BUDGET)
}

/// 1.0.20 记忆修复③ + 预算可调：注入上限只算记忆三层（锚点/活跃/临时），
/// 预算 = settings `memory.token_budget`（默认 600、钳制 200–2000）；
/// 保留优先级锚点 > 活跃 > 临时，即临时先裁、活跃其次、锚点最后裁。
/// 摘要不占三层预算，单独上限 = settings `memory.summary_token_budget`
/// （默认 200、钳制 0–1000，0=不注入摘要）；
/// 最近对话不占三层预算、原样透传（实际注入走消息数组历史，窗口由
/// chat.recent_rounds / 朋友级 carryTurns 在壳层限定，不经记忆块），
/// 不再挤掉三层记忆。
/// 返回 (锚点, 相关记忆[活跃在前+临时在后], 摘要, 最近对话)。
pub fn fit_budget_layered_with_budget(
    anchors: Vec<String>,
    active: Vec<String>,
    ephemeral: Vec<String>,
    summaries: Vec<String>,
    recent: Vec<String>,
    token_budget: usize,
) -> (Vec<String>, Vec<String>, Vec<String>, Vec<String>) {
    fit_budget_layered_with_budgets(
        anchors,
        active,
        ephemeral,
        summaries,
        recent,
        token_budget,
        SUMMARY_TOKEN_BUDGET,
    )
}

/// 同 fit_budget_layered_with_budget，摘要上限另行传入（用户可调）。
#[allow(clippy::too_many_arguments)]
pub fn fit_budget_layered_with_budgets(
    anchors: Vec<String>,
    active: Vec<String>,
    ephemeral: Vec<String>,
    summaries: Vec<String>,
    recent: Vec<String>,
    token_budget: usize,
    summary_token_budget: usize,
) -> (Vec<String>, Vec<String>, Vec<String>, Vec<String>) {
    let budget = clamp_token_budget(token_budget);
    // 1.0.22 长句锚点注入压缩 + 活跃层预留：
    // 旧实现锚点按 120 字/条先占预算，48 条长锚点（或十几条长句）即占满
    // 600、活跃层全裁（饿死相关记忆），且靠后的锚点整条被丢。
    // 新口径：有活跃/临时条目时先预留 1/5 预算给相关记忆，锚点在剩余
    // 预算内逐级压缩短式（120→64→48→32→24→16→12→10→8 字/条，取能
    // 装下全部锚点的最大档）；仍装不下（如 200 预算塞 48 条）才按
    // 重要度顺序截断保留。600 预算 + 48 条时每条压到约 10 字，
    // 锚点约占 480、活跃层保底约 120，两边都不饿死。
    // 预留只保活跃层：临时层优先级本就低于锚点，不为它压缩锚点。
    let reserve = if active.is_empty() {
        0
    } else {
        (budget / ANCHOR_ACTIVE_RESERVE_DIV).clamp(40, 150)
    };
    let anchor_budget = budget.saturating_sub(reserve);
    let anchors = {
        // 压缩后同文去重（两条长锚点压成同一短式只注入一份）。
        let dedup = |items: Vec<String>| -> Vec<String> {
            let mut seen = std::collections::HashSet::new();
            items
                .into_iter()
                .filter(|s| seen.insert(s.clone()))
                .collect()
        };
        let mut chosen: Option<Vec<String>> = None;
        for cap in [RELEVANT_CHAR_CAP, 64, 48, 32, 24, 16, 12, 10, 8] {
            let compressed = dedup(
                anchors
                    .iter()
                    .map(|a| compress_anchor_text(a, cap))
                    .collect(),
            );
            let total: usize = compressed.iter().map(|a| est_tokens(a)).sum();
            if total <= anchor_budget {
                chosen = Some(compressed);
                break;
            }
            chosen = Some(compressed);
        }
        chosen.unwrap_or_default()
    };
    // 锚点组单独按 anchor_budget 裁剪（预留是硬约束，极端档锚点按序
    // 截断也不得吃掉活跃层保底）；相关记忆用总预算的剩余部分。
    let anchors = fit_groups(vec![(anchors, 0, true)], anchor_budget)
        .into_iter()
        .next()
        .unwrap_or_default();
    let anchors_used: usize = anchors.iter().map(|a| est_tokens(a)).sum();
    let mut layers = fit_groups(
        vec![
            (active, RELEVANT_CHAR_CAP, true),
            (ephemeral, RELEVANT_CHAR_CAP, false),
        ],
        budget.saturating_sub(anchors_used),
    )
    .into_iter();
    let mut relevant = layers.next().unwrap_or_default();
    relevant.extend(layers.next().unwrap_or_default());
    let summaries = fit_groups(
        vec![(summaries, SUMMARY_CHAR_CAP, false)],
        clamp_summary_token_budget(summary_token_budget),
    )
    .into_iter()
    .next()
    .unwrap_or_default();
    (anchors, relevant, summaries, recent)
}

/// 检索命中条目按优先级保留（单条内容按 RELEVANT_CHAR_CAP 截断），整体受
/// 三层预算硬上限约束（M2 审计⑤：「永不裁」不得突破预算）；摘要单独上限
/// （默认 200、可调 0–1000）、最近对话原样透传，均不占三层预算（与分层版同口径）。
pub fn fit_budget(
    relevant: Vec<String>,
    summaries: Vec<String>,
    recent: Vec<String>,
) -> (Vec<String>, Vec<String>, Vec<String>) {
    fit_budget_with_budget(relevant, summaries, recent, TOKEN_BUDGET)
}

pub fn fit_budget_with_budget(
    relevant: Vec<String>,
    summaries: Vec<String>,
    recent: Vec<String>,
    token_budget: usize,
) -> (Vec<String>, Vec<String>, Vec<String>) {
    fit_budget_with_budgets(
        relevant,
        summaries,
        recent,
        token_budget,
        SUMMARY_TOKEN_BUDGET,
    )
}

/// 同 fit_budget_with_budget，摘要上限另行传入（用户可调，钳制 0–1000）。
pub fn fit_budget_with_budgets(
    relevant: Vec<String>,
    summaries: Vec<String>,
    recent: Vec<String>,
    token_budget: usize,
    summary_token_budget: usize,
) -> (Vec<String>, Vec<String>, Vec<String>) {
    let relevant = fit_groups(
        vec![(relevant, RELEVANT_CHAR_CAP, true)],
        clamp_token_budget(token_budget),
    )
    .into_iter()
    .next()
    .unwrap_or_default();
    let summaries = fit_groups(
        vec![(summaries, SUMMARY_CHAR_CAP, false)],
        clamp_summary_token_budget(summary_token_budget),
    )
    .into_iter()
    .next()
    .unwrap_or_default();
    (relevant, summaries, recent)
}

// ---------------------------------------------------------------------------
// Memory：全局单例内部的按角色隔离状态
// ---------------------------------------------------------------------------
pub type Embedder = fn(&str) -> Vec<f32>;

pub struct Memory {
    sessions: RwLock<HashMap<String, SessionMemory>>,
    current: RwLock<String>,
    embedder: RwLock<Option<Embedder>>,
    store: Arc<dyn MemoryStore>,
}

impl Default for Memory {
    fn default() -> Self {
        Self::with_store(InMemoryStore::new())
    }
}

impl Memory {
    pub fn with_store(store: Arc<dyn MemoryStore>) -> Self {
        Self {
            sessions: RwLock::new(HashMap::new()),
            current: RwLock::new("default".to_string()),
            embedder: RwLock::new(None),
            store,
        }
    }

    pub fn set_embedder(&self, embedder: Embedder) {
        *self
            .embedder
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(embedder);
    }

    pub fn embed(&self, text: &str) -> Vec<f32> {
        let guard = self
            .embedder
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(custom) = *guard {
            return custom(text);
        }
        embed(text)
    }

    pub fn current_character(&self) -> String {
        self.current
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    fn with_session_inner<F, R>(&self, id: &str, f: F, _save_index: bool) -> R
    where
        F: FnOnce(&mut SessionMemory, &str) -> R,
    {
        let mut map = self
            .sessions
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        // M5 修复轮 P0-5：加载失败的会话只在临时副本上执行本次操作——
        // 不进缓存（防空会话在内存层长期占位）、不回写存储（防一次读失败把持久记忆清库）。
        if !map.contains_key(id) {
            let (sess, loaded_ok) = self.store.load_session_checked(id);
            if !loaded_ok {
                let mut tmp = sess;
                let result = f(&mut tmp, id);
                sync_layers(&mut tmp);
                return result;
            }
            map.insert(id.to_string(), sess);
        }
        let session = map.entry(id.to_string()).or_default();
        let result = f(session, id);
        sync_layers(session);
        self.store.save_session(id, session);
        result
    }

    /// 检索/梦境/审计路径：索引随结果一起落盘。
    fn with_session<F, R>(&self, id: &str, f: F) -> R
    where
        F: FnOnce(&mut SessionMemory, &str) -> R,
    {
        self.with_session_inner(id, f, true)
    }

    /// 写入路径：索引只更新内存，避免高频写盘。
    fn with_session_write<F, R>(&self, id: &str, f: F) -> R
    where
        F: FnOnce(&mut SessionMemory, &str) -> R,
    {
        self.with_session_inner(id, f, false)
    }

    pub fn mutate_session<F, R>(&self, id: &str, f: F) -> R
    where
        F: FnOnce(&mut SessionMemory) -> R,
    {
        self.with_session(id, |session, _| f(session))
    }

    pub fn set_persona(&self, id: &str, content: &str) {
        self.with_session_write(id, |session, _| session.persona = content.to_string());
    }

    /// 写入本轮摘要方式（local/llm），供 add_text 决定是否跑本地摘要。
    pub fn set_summary_mode(&self, id: &str, mode: &str) {
        self.with_session_write(id, |session, _| {
            session.summary_mode = mode.to_string()
        });
    }

    /// 每轮上下文（人设 + 摘要方式）合并写入：仅变更时才 save。
    /// 旧路径 set_persona + set_summary_mode 每轮各整会话 save 一次；
    /// 人设为空不覆盖既有（同旧 set_persona 调用方口径）。
    pub fn set_turn_context(&self, id: &str, persona: Option<&str>, mode: &str) {
        let mut map = self
            .sessions
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !map.contains_key(id) {
            let (sess, loaded_ok) = self.store.load_session_checked(id);
            if !loaded_ok {
                return;
            }
            map.insert(id.to_string(), sess);
        }
        let session = map.entry(id.to_string()).or_default();
        let persona = persona.filter(|p| !p.trim().is_empty());
        let persona_changed = persona.is_some_and(|p| p != session.persona);
        if !persona_changed && session.summary_mode == mode {
            return;
        }
        if let Some(p) = persona {
            session.persona = p.to_string();
        }
        session.summary_mode = mode.to_string();
        sync_layers(session);
        self.store.save_session(id, session);
    }

    pub fn record(&self, role: &str, content: &str) {
        let id = self.current_character();
        self.with_session_write(&id, |session, sid| add_text(session, sid, role, content));
    }

    pub fn retrieve(&self, query: &str) -> (Vec<Hit>, String) {
        let id = self.current_character();
        let vec_q = self.embed(query);
        self.with_session(&id, |session, sid| {
            let (hits, layer) = retrieve_text(session, sid, query, &vec_q);
            (hits, layer.unwrap_or_else(|| "none".to_string()))
        })
    }

    pub fn context(&self, query: &str) -> MemoryContext {
        self.context_with_budget(query, TOKEN_BUDGET)
    }

    /// 带用户可调三层预算取上下文（settings `memory.token_budget`，钳制 200–2000；
    /// 摘要上限取默认 200）。
    pub fn context_with_budget(&self, query: &str, token_budget: usize) -> MemoryContext {
        self.context_with_budgets(query, token_budget, SUMMARY_TOKEN_BUDGET)
    }

    /// 带用户可调三层预算 + 摘要上限取上下文（摘要 settings
    /// `memory.summary_token_budget`，默认 200、钳制 0–1000，0=不注入摘要）。
    pub fn context_with_budgets(
        &self,
        query: &str,
        token_budget: usize,
        summary_token_budget: usize,
    ) -> MemoryContext {
        let id = self.current_character();
        let recall = should_recall(query);
        let vec_q = self.embed(query);
        self.with_session(&id, |session, sid| {
            let (hits, _layer) = if recall {
                retrieve_text(session, sid, query, &vec_q)
            } else {
                (Vec::new(), None)
            };
            // M5 修复轮 P1-35：召回去重——同一命中/摘要重复注入浪费预算且干扰回答。
            // 去重顺序即保留优先级：锚点先占位，命中/摘要与锚点同文时不再重复注入。
            let mut seen_text: std::collections::HashSet<String> = std::collections::HashSet::new();

            // 1.0.31 B 融入 S2 标题优先注入（600/200/15 口径不变）：
            // 核心锚点注标题卡；检索命中的记忆条目展开全文 1–3 条（L2 按需，
            // raw 原文/摘要命中照旧全文）；其余活跃/临时记忆以标题卡填满
            // 三层预算剩余（活跃在前、临时最后裁）。superseded 旧值永不注入。
            let budget = clamp_token_budget(token_budget);
            let mut anchor_entries: Vec<&Entry> = session
                .mem
                .iter()
                .chain(session.sum.iter())
                .filter(|e| e.tau == TAU_CORE && !e.is_superseded() && !e.c.trim().is_empty())
                .collect();
            anchor_entries.sort_by(|a, b| (b.imp, b.k, b.ts).cmp(&(a.imp, a.k, a.ts)));
            // (全文, 标题卡)；命中展开的锚点去掉其标题卡，只注全文一份。
            let mut anchor_cards: Vec<(String, String)> = Vec::new();
            for e in anchor_entries {
                if seen_text.insert(e.c.clone()) {
                    let title = e.title_card();
                    seen_text.insert(title.clone());
                    anchor_cards.push((e.c.clone(), title));
                }
            }
            let anchor_contents: std::collections::HashSet<String> =
                anchor_cards.iter().map(|(c, _)| c.clone()).collect();

            // 命中展开：记忆条目全文上限 EXPAND_HIT_MAX，超出的命中改走
            // 下方标题卡（不丢覆盖）；raw/摘要命中不占展开名额。
            let mut expanded: Vec<String> = Vec::new();
            let mut mem_expanded = 0usize;
            let mut expanded_anchor_contents: std::collections::HashSet<String> =
                std::collections::HashSet::new();
            for hit in &hits {
                let is_anchor = anchor_contents.contains(&hit.content);
                if is_anchor && hit.content.chars().count() <= TITLE_CARD_CHAR_CAP {
                    continue; // 标题卡已含全部信息，不重复展开
                }
                if !is_anchor && seen_text.contains(&hit.content) {
                    continue;
                }
                if hit.kind == "memory" && mem_expanded >= EXPAND_HIT_MAX {
                    continue;
                }
                let tag = if hit.kind == "raw" { "原文" } else { "压缩" };
                let layer_tag = match hit.tau {
                    TAU_CORE => "核心",
                    TAU_EPHEMERAL => "临时",
                    _ => "活跃",
                };
                let line = format!("[{}·{}{}] {}", tag, layer_tag, hit.k, hit.content);
                if !seen_text.insert(line.clone()) {
                    continue;
                }
                seen_text.insert(hit.content.clone());
                if hit.kind == "memory" {
                    mem_expanded += 1;
                    if is_anchor {
                        expanded_anchor_contents.insert(hit.content.clone());
                    }
                }
                expanded.push(line);
            }
            let anchor_titles: Vec<String> = anchor_cards
                .into_iter()
                .filter(|(c, _)| !expanded_anchor_contents.contains(c))
                .map(|(_, title)| title)
                .collect();

            // 其余非核心记忆标题卡：重要度/召回次数/最近使用排序，
            // 带来源 id 溯源（S4 简版，占用详情与记忆抽屉同源可查）。
            let mut title_entries: Vec<&Entry> = session
                .mem
                .iter()
                .filter(|e| {
                    !e.is_superseded()
                        && e.tau != TAU_CORE
                        && !e.c.trim().is_empty()
                        && !seen_text.contains(&e.c)
                })
                .collect();
            title_entries.sort_by(|a, b| (b.imp, b.k, b.lu, b.ts).cmp(&(a.imp, a.k, a.lu, a.ts)));
            let mut active_titles: Vec<String> = Vec::new();
            let mut ephemeral_titles: Vec<String> = Vec::new();
            for e in title_entries {
                let layer_tag = if e.tau == TAU_EPHEMERAL { "临时" } else { "活跃" };
                let src = e
                    .src_ids
                    .iter()
                    .rev()
                    .find(|id| **id > 0)
                    .map(|id| format!("（源{id}）"))
                    .unwrap_or_default();
                let line = format!("[标题·{layer_tag}] {}{src}", e.title_card());
                if seen_text.insert(line.clone()) {
                    seen_text.insert(e.c.clone());
                    if e.tau == TAU_EPHEMERAL {
                        ephemeral_titles.push(line);
                    } else {
                        active_titles.push(line);
                    }
                }
            }

            let mut ranked: Vec<(f64, String)> = session
                .sum
                .iter()
                .filter(|entry| entry.tau != TAU_CORE && !entry.is_superseded())
                .map(|entry| {
                    (
                        entry.imp as f64 + entry.k as f64 * 0.05,
                        truncate_smart(&entry.c, SUMMARY_CHAR_CAP),
                    )
                })
                .collect();
            ranked.sort_by(|a, b| b.0.total_cmp(&a.0));
            let summaries: Vec<String> = ranked
                .into_iter()
                .map(|(_, text)| text)
                .filter(|s| seen_text.insert(s.clone()))
                .collect();

            let recent: Vec<String> = session
                .raw
                .iter()
                .rev()
                .take(RECENT)
                .map(|message| format!("{}: {}", message.r, message.c))
                .collect();

            // 预算分配：展开全文先占（上限 2/5，防长命中挤光标题覆盖）；
            // 锚点标题卡次之（为标题卡预留 1/5、逐级压缩装下全部锚点）；
            // 活跃标题卡、临时标题卡依次填剩余。总和 ≤ 三层预算硬上限。
            let expand_budget = (budget * 2 / 5).clamp(80, budget);
            let expanded = fit_groups(vec![(expanded, RELEVANT_CHAR_CAP, true)], expand_budget)
                .into_iter()
                .next()
                .unwrap_or_default();
            let expanded_used: usize = expanded.iter().map(|l| est_tokens(l)).sum();
            let remaining = budget.saturating_sub(expanded_used);
            let has_titles = !active_titles.is_empty() || !ephemeral_titles.is_empty();
            let reserve = if has_titles {
                (remaining / ANCHOR_ACTIVE_RESERVE_DIV).clamp(0, 120)
            } else {
                0
            };
            let anchor_budget = remaining.saturating_sub(reserve);
            let anchors = {
                let dedup = |items: Vec<String>| -> Vec<String> {
                    let mut seen = std::collections::HashSet::new();
                    items.into_iter().filter(|s| seen.insert(s.clone())).collect()
                };
                let mut chosen: Vec<String> = Vec::new();
                for cap in [TITLE_CARD_CHAR_CAP, 16, 12, 10, 8] {
                    chosen = dedup(
                        anchor_titles
                            .iter()
                            .map(|a| compress_anchor_text(a, cap))
                            .collect(),
                    );
                    let total: usize = chosen.iter().map(|a| est_tokens(a)).sum();
                    if total <= anchor_budget {
                        break;
                    }
                }
                fit_groups(vec![(chosen, 0, true)], anchor_budget)
                    .into_iter()
                    .next()
                    .unwrap_or_default()
            };
            let anchors_used: usize = anchors.iter().map(|a| est_tokens(a)).sum();
            let mut title_groups = fit_groups(
                vec![(active_titles, 0, false), (ephemeral_titles, 0, false)],
                budget.saturating_sub(expanded_used + anchors_used),
            )
            .into_iter();
            let mut relevant = expanded;
            relevant.extend(title_groups.next().unwrap_or_default());
            relevant.extend(title_groups.next().unwrap_or_default());
            let summaries = fit_groups(
                vec![(summaries, SUMMARY_CHAR_CAP, false)],
                clamp_summary_token_budget(summary_token_budget),
            )
            .into_iter()
            .next()
            .unwrap_or_default();
            MemoryContext {
                core_anchors: anchors,
                relevant_memories: relevant,
                summaries,
                recent_messages: recent,
            }
        })
    }

    pub fn flush(&self) {
        let mut map = self
            .sessions
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for (id, session) in map.iter_mut() {
            sync_layers(session);
            self.store.save_session(id, session);
        }
    }

    /// M5 修复轮 P0-6：外部直写库（删朋友/清库/桌面导入）后淘汰该朋友的内存缓存，
    /// 否则下一次读取会把旧记忆「复活」回库（sessions 缓存永不淘汰的病灶）。
    pub fn invalidate_session(&self, id: &str) {
        self.sessions
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(id);
    }

    /// M5 修复轮 P0-6：批量失效（清库/导入等全局直写后）。
    pub fn invalidate_all(&self) {
        self.sessions
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
    }

    pub fn raw_len(&self, id: &str) -> usize {
        self.with_session(id, |session, _| session.raw.len())
    }

    pub fn summaries(&self, id: &str) -> Vec<Entry> {
        self.with_session(id, |session, _| session.sum.clone())
    }

    pub fn memories(&self, id: &str) -> Vec<Entry> {
        self.with_session(id, |session, _| session.mem.clone())
    }

    pub fn original(&self, id: &str, src_id: i64) -> Option<RawMessage> {
        self.with_session(id, |session, _| get_original(session, src_id).cloned())
    }

    pub fn locate_compressed(&self, id: &str, src_id: i64) -> Option<(usize, Entry)> {
        self.with_session(id, |session, _| {
            locate_compressed(session, src_id).map(|(index, entry)| (index, entry.clone()))
        })
    }

    pub fn compressed_ids(&self, id: &str) -> BTreeMap<i64, (usize, i64, i64)> {
        self.with_session(id, |session, _| list_compressed_ids(session))
    }

    pub fn candidates(&self, id: &str, query_terms: &BTreeSet<String>) -> HashSet<String> {
        self.with_session(id, |session, sid| idx_candidates(session, sid, query_terms))
    }

    pub fn dream_report(&self, id: &str) -> DreamReport {
        self.with_session(id, |session, sid| dream(session, sid))
    }
}

// 移植注：桌面端此处为 MemoryStub trait 接线层；移动端不移植桩层，
// chat_engine 直接调用固有方法（set_character / add_message / get_context / save）。
impl Memory {
    pub fn set_character(&self, id: &str) {
        *self
            .current
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = id.to_string();
        // 预加载该角色会话，确保存储与索引在首条消息前就绪。
        self.with_session(id, |_, _| ());
    }

    pub fn add_message(&self, role: &str, content: &str) {
        self.record(role, content);
    }

    pub fn get_context(&self, query: &str) -> MemoryContext {
        self.context(query)
    }

    pub fn get_context_with_budget(&self, query: &str, token_budget: usize) -> MemoryContext {
        self.context_with_budget(query, token_budget)
    }

    pub fn get_context_with_budgets(
        &self,
        query: &str,
        token_budget: usize,
        summary_token_budget: usize,
    ) -> MemoryContext {
        self.context_with_budgets(query, token_budget, summary_token_budget)
    }

    pub fn save(&self) {
        self.flush();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// M5 修复轮 P0-5 回归：加载失败的会话不缓存、不回写——
    /// 一次读失败不得把持久记忆清库；后续加载成功后恢复正常读写。
    #[test]
    fn load_failure_never_writes_back_or_caches() {
        struct FlakyStore {
            loads: AtomicUsize,
            saves: Arc<AtomicUsize>,
        }
        impl MemoryStore for FlakyStore {
            fn load_session(&self, _: &str) -> SessionMemory {
                SessionMemory::default()
            }
            fn load_session_checked(&self, _: &str) -> (SessionMemory, bool) {
                let n = self.loads.fetch_add(1, Ordering::SeqCst);
                if n == 0 {
                    // 第一次加载失败。
                    (SessionMemory::default(), false)
                } else {
                    let mut s = SessionMemory::default();
                    s.persona = "持久人设".to_string();
                    (s, true)
                }
            }
            fn save_session(&self, _: &str, _: &SessionMemory) {
                self.saves.fetch_add(1, Ordering::SeqCst);
            }
        }
        let saves = Arc::new(AtomicUsize::new(0));
        let store = Arc::new(FlakyStore {
            loads: AtomicUsize::new(0),
            saves: saves.clone(),
        });
        let mem = Memory::with_store(store);

        // 第一次操作：加载失败 → 只读临时副本，禁止回写（否则持久记忆被空会话清库）。
        mem.mutate_session("f1", |s| s.persona = "临时写入".to_string());
        assert_eq!(saves.load(Ordering::SeqCst), 0, "加载失败不得回写存储");

        // 第二次操作：加载成功 → 正常进缓存并回写。
        mem.mutate_session("f1", |s| s.persona = "新写入".to_string());
        assert_eq!(saves.load(Ordering::SeqCst), 1, "加载成功后应正常回写");
    }

    /// M5 修复轮 P0-6 回归：invalidate 后旧缓存必须被淘汰（重新加载），
    /// 不得把删除前的旧记忆「复活」回库。
    #[test]
    fn invalidate_evicts_stale_session_cache() {
        struct CountingStore {
            loads: AtomicUsize,
        }
        impl MemoryStore for CountingStore {
            fn load_session(&self, _: &str) -> SessionMemory {
                self.loads.fetch_add(1, Ordering::SeqCst);
                let mut s = SessionMemory::default();
                s.persona = "库内人设".to_string();
                s
            }
            fn load_session_checked(&self, friend_id: &str) -> (SessionMemory, bool) {
                (self.load_session(friend_id), true)
            }
            fn save_session(&self, _: &str, _: &SessionMemory) {}
        }
        let store = Arc::new(CountingStore {
            loads: AtomicUsize::new(0),
        });
        let loads_ref = Arc::clone(&store);
        let mem = Memory::with_store(store);

        mem.mutate_session("f1", |_| {});
        mem.mutate_session("f1", |_| {});
        assert_eq!(
            loads_ref.loads.load(Ordering::SeqCst),
            1,
            "缓存命中不应重复加载"
        );

        // 外部直写库（删朋友/导入）后失效缓存 → 下次操作必须重新加载。
        mem.invalidate_session("f1");
        mem.mutate_session("f1", |_| {});
        assert_eq!(
            loads_ref.loads.load(Ordering::SeqCst),
            2,
            "invalidate 后必须重新加载"
        );

        mem.invalidate_all();
        mem.mutate_session("f1", |_| {});
        assert_eq!(
            loads_ref.loads.load(Ordering::SeqCst),
            3,
            "invalidate_all 后必须重新加载"
        );
    }
    // ---- M2 审计⑤ + 1.0.20：三层预算（默认600可调）硬上限 + 中文估算口径（回归） ----

    #[test]
    fn fit_budget_hard_cap_under_600_with_many_hits() {
        let relevant: Vec<String> = (0..30)
            .map(|i| {
                format!(
                    "命中条目{}：这是一段很长的中文记忆内容，用于测试预算裁剪是否生效。",
                    i
                )
            })
            .collect();
        let kept = fit_budget(
            relevant,
            vec!["摘要一".to_string()],
            vec!["最近一条".to_string()],
        );
        // 1.0.20 口径：600 只算记忆层（相关命中），摘要独立 200 上限，
        // 最近对话不占预算原样透传。
        let relevant_total: usize = kept.0.iter().map(|line| est_tokens(line)).sum();
        let summary_total: usize = kept.1.iter().map(|line| est_tokens(line)).sum();
        assert!(
            relevant_total <= TOKEN_BUDGET,
            "记忆层 {relevant_total} 突破 600 硬上限"
        );
        assert!(
            summary_total <= SUMMARY_TOKEN_BUDGET,
            "摘要 {summary_total} 突破独立 200 上限"
        );
        assert_eq!(
            kept.2,
            vec!["最近一条".to_string()],
            "最近对话不占预算、原样透传"
        );
    }

    #[test]
    fn layered_budget_trims_ephemeral_then_active_anchor_last() {
        // 锚点 100 + 活跃 10×100 + 临时 10×100：600 上限内锚点全留，
        // 活跃留到预算耗尽，临时全裁（裁剪顺序：临时→活跃→锚点最后）。
        let anchors = vec!["锚".repeat(100)];
        let active: Vec<String> = (0..10).map(|_| "活".repeat(100)).collect();
        let ephemeral: Vec<String> = (0..10).map(|_| "临".repeat(100)).collect();
        let (kept_anchors, kept_relevant, kept_summaries, kept_recent) =
            fit_budget_layered(anchors, active, ephemeral, vec![], vec![]);
        assert_eq!(kept_anchors.len(), 1, "锚点必须最后裁、全量保留");
        assert_eq!(kept_anchors[0].chars().count(), 100);
        assert!(
            kept_relevant.iter().all(|l| l.starts_with('活')),
            "临时条目应先于活跃被裁光: {:?}",
            kept_relevant
                .iter()
                .map(|l| l.chars().next())
                .collect::<Vec<_>>()
        );
        assert!(kept_summaries.is_empty() && kept_recent.is_empty());
        let total: usize = kept_anchors
            .iter()
            .chain(kept_relevant.iter())
            .map(|l| est_tokens(l))
            .sum();
        assert!(total <= TOKEN_BUDGET, "总量 {total} 突破 600 上限");
        assert!(
            total > TOKEN_BUDGET - 100,
            "预算应被活跃条目填满而非浪费: {total}"
        );
    }

    #[test]
    fn layered_budget_anchors_alone_over_budget_truncated_within_cap() {
        // 锚点自身超 600：按顺序保留、末条截短，总量仍 ≤600（强制注入≠突破上限）。
        let anchors: Vec<String> = (0..10)
            .map(|i| {
                format!("锚点{i}")
                    .chars()
                    .chain("锚".repeat(118).chars())
                    .collect()
            })
            .collect();
        let (kept, relevant, _, _) = fit_budget_layered(
            anchors,
            vec!["活跃条目".to_string()],
            vec![],
            vec![],
            vec![],
        );
        let total: usize = kept.iter().map(|l| est_tokens(l)).sum();
        assert!(total <= TOKEN_BUDGET, "锚点总量 {total} 突破 600");
        // 1.0.22：长锚点注入压缩短式，10 条全留而非按序丢尾；
        // 活跃层有预留保底，不再被锚点饿死全裁。
        assert_eq!(kept.len(), 10, "长锚点应压缩后全留: {}", kept.len());
        assert!(
            relevant.iter().any(|l| l.contains("活跃条目")),
            "活跃层预留保底不得被锚点吃掉: {relevant:?}"
        );
    }

    #[test]
    fn core_anchor_force_injected_without_recall_trigger() {
        // 无召回触发词的普通消息：旧实现锚点永不注入，现必须强制注入。
        let memory = mem();
        memory.set_character("anchor-friend");
        memory.mutate_session("anchor-friend", |session| {
            let mut anchor = Entry::new_memory("anchor", "用户生日是三月五日", 10, 0);
            anchor.tau = TAU_CORE;
            session.mem.push(anchor);
            let mut ephemeral = Entry::new_memory("state", "用户今天有点累", 5, 0);
            ephemeral.tau = TAU_EPHEMERAL;
            session.mem.push(ephemeral);
        });
        let ctx = memory.get_context("今天天气不错呀");
        assert_eq!(
            ctx.core_anchors,
            vec!["用户生日是三月五日".to_string()],
            "锚点必须每轮强制注入（不依赖召回触发/关键词命中）"
        );
        // 锚点不得同时出现在相关记忆/摘要里重复注入。
        assert!(
            !ctx.relevant_memories.iter().any(|l| l.contains("三月五日")),
            "锚点重复注入: {:?}",
            ctx.relevant_memories
        );
        assert!(!ctx.summaries.iter().any(|l| l.contains("三月五日")));
    }

    #[test]
    fn est_tokens_counts_cjk_one_token_per_char() {
        // 中文约 1 字 1 token，不得按字符/2 低估（原口径会算成 2）。
        assert_eq!(est_tokens("你好世界"), 4);
        assert!(est_tokens(&"汉".repeat(120)) >= 120);
        assert_eq!(est_tokens("abcd"), 1);
    }

    fn mem() -> Memory {
        Memory::with_store(InMemoryStore::new())
    }

    #[test]
    fn three_layer_decay_numbers() {
        assert!((decay(TAU_CORE, 0, 0, 10_000) - 1.0).abs() < 1e-12);
        assert!((decay(TAU_ACTIVE, 0, 0, 139) - 0.5).abs() < 0.01);
        assert!((decay(TAU_EPHEMERAL, 0, 0, 1) - 0.5).abs() < 0.01);
        let fresh = decay(TAU_ACTIVE, 0, 0, 139);
        let reinforced = decay(TAU_ACTIVE, 10, 0, 139);
        assert!(reinforced > fresh, "k=10 时衰减应显著变慢");
        assert!(decay(TAU_ACTIVE, 0, 20, 10) - 1.0 < 1e-12);
    }

    #[test]
    fn ltp_hit_resets_weight_increments_k_and_clock() {
        let mut entry = Entry::new_memory("关系", "测试记忆", 5, 0);
        entry.w = 0.3;
        entry.k = 2;
        entry.lr = 0;
        ltp(&mut entry, 7);
        assert_eq!(entry.w, 1.0);
        assert_eq!(entry.k, 3);
        assert_eq!(entry.lr, 7);
    }

    #[test]
    fn k_ten_promotes_active_to_core() {
        let memory = mem();
        memory.set_character("promo");
        for i in 0..20 {
            memory.record("user", &format!("第{}轮对话", i));
        }
        memory.mutate_session("promo", |session| {
            let mut entry = Entry::new_summary("海边日出约定", 1, 2, vec![1, 2], 1, 0);
            entry.k = K_PROMOTE;
            entry.imp = PROMOTE_MIN_IMPORTANCE; // 压测 B9：晋升须高重要度
            session.sum.push(entry);
        });
        let (tau, weight) = memory.mutate_session("promo", |session| {
            let (promoted, _) = consolidate(session, "promo");
            assert_eq!(promoted, 1);
            (session.sum[0].tau, session.sum[0].w)
        });
        assert_eq!(tau, TAU_CORE);
        assert_eq!(weight, 1.0);
    }

    #[test]
    fn compression_keeps_original_and_src_ids_traceable() {
        let memory = mem();
        memory.set_character("trace-character");
        // 无可即时抽取事实的句子：验 raw 召回≥3 次压缩链（约定句现即时进锚点，
        // 检索会先命中压缩层，不再走 raw 计数）。
        memory.record("user", "海边日出的照片拍得真好看");
        for _ in 0..3 {
            let (hits, layer) = memory.retrieve("还记得海边日出照片吗");
            assert!(!hits.is_empty());
            assert_eq!(layer, "raw");
        }
        let summaries = memory.summaries("trace-character");
        assert!(!summaries.is_empty(), "use>=3 后应生成压缩条目");
        assert!(summaries[0].src_ids.contains(&1));
        assert_eq!(memory.raw_len("trace-character"), 1, "压缩后原文必须保留");
        let original = memory.original("trace-character", 1).unwrap();
        assert!(original.c.contains("海边"));
        let (index, _) = memory.locate_compressed("trace-character", 1).unwrap();
        assert_eq!(index, 0);
        assert!(memory.compressed_ids("trace-character").contains_key(&1));
    }

    #[test]
    fn inverted_index_matches_single_chinese_character() {
        let memory = mem();
        memory.set_character("index-char");
        memory.record("user", "我们约定去海边看日出");
        let indexed = index_terms("海边日出");
        assert!(indexed.contains("海"));
        assert!(indexed.contains("边"));
        assert!(indexed.contains("日出"));
        let candidates = memory.candidates("index-char", &terms("海"));
        assert!(candidates.contains("raw:1"));
    }

    #[test]
    fn turn_clock_is_monotonic_across_rotation() {
        let memory = mem();
        memory.set_character("clock");
        let mut last = 0;
        for i in 0..(RAW_MAX * 3) {
            memory.record("user", &format!("单调时钟消息 {}", i));
            let guard = memory.sessions.read().unwrap();
            let cur = current_turn(guard.get("clock").unwrap());
            drop(guard);
            assert!(cur >= last, "轮次时钟倒退: {} -> {}", last, cur);
            last = cur;
        }
        assert!(
            last >= (RAW_MAX * 3) as i64 - 1,
            "轮次未随消息累积: {}",
            last
        );
    }

    #[test]
    fn raw_rotation_never_exceeds_raw_max() {
        let memory = mem();
        memory.set_character("rotation");
        for i in 0..(RAW_MAX + 25) {
            memory.record("user", &format!("第{}条普通消息", i));
        }
        assert!(memory.raw_len("rotation") <= RAW_MAX);
        assert!(memory.raw_len("rotation") > RAW_MAX / 2);
    }

    #[test]
    fn semantic_dedup_threshold_merges_and_triggers_ltp() {
        let mut session = SessionMemory::default();
        store_memory(
            &mut session,
            "dedup",
            "关系",
            "我们约定去海边看日出",
            5,
            "add",
            None,
            0,
        );
        store_memory(
            &mut session,
            "dedup",
            "关系",
            "我们约定去海边看日出",
            9,
            "add",
            None,
            4,
        );
        assert_eq!(session.mem.len(), 1);
        assert_eq!(session.mem[0].k, 1);
        assert_eq!(session.mem[0].w, 1.0);
        assert_eq!(session.mem[0].lr, 4);
        assert_eq!(session.mem[0].imp, 9);
    }

    #[test]
    fn token_budget_trims_variable_parts_only() {
        let fixed = vec!["[原文·活跃0] 海边日出".to_string()];
        let summaries = vec![
            "这是一条很长很长的摘要内容，包含许多主题信息".repeat(20);
            30
        ];
        let recent = vec!["user: 这是一条很长很长的历史对话消息".repeat(20); 30];
        let (relevant, kept_summaries, kept_recent) =
            fit_budget(fixed.clone(), summaries, recent.clone());
        assert_eq!(relevant, fixed);
        // 1.0.20 口径：摘要独立 200 上限（不占三层 600），最近对话原样透传不挤三层。
        let summary_total: usize = kept_summaries.iter().map(|l| est_tokens(l)).sum();
        assert!(
            summary_total <= SUMMARY_TOKEN_BUDGET,
            "摘要 {summary_total} 突破独立 200 上限"
        );
        assert!(!kept_summaries.is_empty());
        assert_eq!(kept_recent, recent, "最近对话不占三层预算、原样透传");
    }

    /// 移植改造回归（M1-D）：raw 环形 + uses/lr 计数经存储层往返后语义不变。
    #[test]
    fn store_roundtrip_keeps_raw_ring_and_counters() {
        let store = InMemoryStore::new();
        {
            let memory = Memory::with_store(store.clone());
            memory.set_character("rt");
            memory.record("user", "海边日出的照片拍得真好看");
            for _ in 0..3 {
                let _ = memory.retrieve("还记得海边日出照片吗");
            }
        }
        let reopened = Memory::with_store(store);
        assert_eq!(reopened.raw_len("rt"), 1);
        let summaries = reopened.summaries("rt");
        assert!(!summaries.is_empty(), "往返后压缩条目应保留");
        assert!(summaries[0].src_ids.contains(&1));
        let original = reopened.original("rt", 1).unwrap();
        assert!(original.c.contains("海边"));
    }

    /// 验收 4：两个朋友的记忆互不串。
    #[test]
    fn friends_are_isolated() {
        let memory = mem();
        memory.set_character("friend-a");
        memory.record("user", "我最喜欢的颜色是蓝色");
        memory.set_character("friend-b");
        memory.record("user", "我们约定下周去爬山");
        let ctx_a = {
            memory.set_character("friend-a");
            memory.get_context("最喜欢的颜色")
        };
        let ctx_b = {
            memory.set_character("friend-b");
            memory.get_context("去爬山的约定")
        };
        let joined_a = ctx_a
            .relevant_memories
            .iter()
            .chain(ctx_a.summaries.iter())
            .chain(ctx_a.recent_messages.iter())
            .cloned()
            .collect::<Vec<_>>()
            .join("\n");
        let joined_b = ctx_b
            .relevant_memories
            .iter()
            .chain(ctx_b.summaries.iter())
            .chain(ctx_b.recent_messages.iter())
            .cloned()
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            joined_a.contains("蓝色"),
            "A 的召回应含自己的内容：{}",
            joined_a
        );
        assert!(
            !joined_a.contains("爬山"),
            "A 不应召回 B 的内容：{}",
            joined_a
        );
        assert!(
            joined_b.contains("爬山"),
            "B 的召回应含自己的内容：{}",
            joined_b
        );
        assert!(
            !joined_b.contains("蓝色"),
            "B 不应召回 A 的内容：{}",
            joined_b
        );
    }

    #[test]
    fn fast_path_intercepts_small_talk_and_recall_words() {
        assert!(!should_recall("你好"));
        assert!(!should_recall("嗯"));
        assert!(!should_recall("好的"));
        assert!(should_recall("还记得去海边的约定吗"));
    }

    #[test]
    fn dream_merges_overlapping_summaries() {
        let mut session = SessionMemory::default();
        for i in 1..=20 {
            session.raw.push(RawMessage {
                id: i,
                r: "user".to_string(),
                c: format!("第{}轮", i),
                ts: now(),
                uses: 0,
                lr: 0,
            });
        }
        session.sum.push(Entry::new_summary(
            "海边日出计划",
            1,
            5,
            vec![1, 2, 3],
            1,
            0,
        ));
        session.sum.push(Entry::new_summary(
            "海边日出细节",
            4,
            9,
            vec![3, 4, 5],
            2,
            0,
        ));
        let report = dream(&mut session, "dream");
        assert_eq!(report.summaries_before, 2);
        assert_eq!(report.summaries_after, 1);
        assert_eq!(report.merged, 1);
        assert!(session.sum[0].src_ids.contains(&3));
    }

    #[test]
    fn summary_extraction_uses_eight_categories() {
        let texts = vec![
            "我叫小雨，我们是最好的朋友".to_string(),
            "答应明天去海边，我很喜欢日出".to_string(),
        ];
        let extracted = local_extract(&texts);
        let categories: BTreeSet<String> = extracted
            .iter()
            .map(|(category, _, _)| category.clone())
            .collect();
        assert!(categories.contains("设定"));
        assert!(categories.contains("承诺"));
        assert!(categories.contains("喜好"));
        assert!(categories.contains("时间"));
    }

    /// 回归用例：分词碎片「的颜色」「的，对吧。」不得进压缩记忆桶；
    /// 正常短捕获（如「日出」）必须保留。
    #[test]
    fn extraction_drops_tokenization_fragments() {
        let texts = vec![
            "她很开心的颜色。".to_string(),
            "别生气的，对吧。".to_string(),
        ];
        let extracted = local_extract(&texts);
        for (category, content, _) in &extracted {
            assert!(
                !content.contains("的颜色") && !content.contains("对吧"),
                "碎片混入 {} 桶：{}",
                category,
                content
            );
        }
        assert!(
            extracted
                .iter()
                .all(|(_, content, _)| content != "的颜色" && content != "的，对吧。"),
            "碎片原文不得直接入库：{:?}",
            extracted
        );

        let keep = local_extract(&["我很喜欢日出".to_string()]);
        assert!(
            keep.iter()
                .any(|(category, content, _)| category == "喜好" && content == "日出"),
            "正常短捕获应保留：{:?}",
            keep
        );
    }

    /// M5 修复轮 P1-11 回归：local 摘要允许新建（sum 为空时旧实现直接 return 永不新建）；
    /// 摘要按「距水位差值 ≥ INTERVAL×2 消息」触发（旧消息条数取模频率翻倍且失败过号不补），
    /// 水位推进后不重复触发。
    #[test]
    fn local_summary_created_and_watermark_gates_retrigger() {
        let mut sess = SessionMemory::default();
        let sid = "s-sum";
        // 前 50 条消息（< INTERVAL×2=100）不应触发摘要。
        for i in 0..50 {
            add_text(
                &mut sess,
                sid,
                "user",
                &format!("消息{}：今天在写絮语安卓版的测试。", i),
            );
        }
        assert!(sess.sum.is_empty(), "水位未到不应触发摘要");
        // 补到 100+ 条达到 INTERVAL×2：触发，且 sum 为空时应新建摘要。
        for i in 50..110 {
            add_text(
                &mut sess,
                sid,
                "user",
                &format!("消息{}：继续写絮语的回归测试用例。", i),
            );
        }
        assert!(!sess.sum.is_empty(), "local 摘要应新建");
        let to1 = sess.sum.iter().map(|s| s.to).max().unwrap();
        // 再来少量消息（水位差 < INTERVAL×2）不应再次触发。
        let n = sess.sum.len();
        for i in 0..20 {
            add_text(
                &mut sess,
                sid,
                "user",
                &format!("补充{}：聊点别的，天气不错。", i),
            );
        }
        assert_eq!(sess.sum.len(), n, "水位差不足不应重复触发");
        // 再补足差值应再次触发并推进水位。
        for i in 0..110 {
            add_text(
                &mut sess,
                sid,
                "user",
                &format!("长聊{}：絮语记忆系统的水位推进测试。", i),
            );
        }
        assert!(
            sess.sum.iter().map(|s| s.to).max().unwrap() > to1,
            "再次触发后摘要水位应推进"
        );
    }

    /// 1.0.20 记忆修复①回归：用户消息入记忆即时本地抽取——生日/喜好进锚点
    /// （tau 0）、普通事实进活跃层、重复说不重复存、不喜欢不抽成喜欢。
    /// 1.0.22：助手自述也抽，但标 AI· 主体与用户事实隔离（不再整条丢弃）。
    #[test]
    fn immediate_fact_extraction_anchor_active_and_dedup() {
        let memory = mem();
        memory.set_character("fact-friend");
        memory.record("user", "我生日是3月7日，我最喜欢的颜色是蓝色");
        memory.record("user", "我生日是3月7日，我最喜欢的颜色是蓝色");
        memory.record("assistant", "我生日是1月1日");
        memory.record("user", "今天去了海边");
        memory.record("user", "我不喜欢吃香菜");
        let mems = memory.memories("fact-friend");
        let birthdays: Vec<&Entry> = mems.iter().filter(|e| e.c.contains("3月7日")).collect();
        assert_eq!(
            birthdays.len(),
            1,
            "重复说生日不得重复存: {:?}",
            mems.iter().map(|e| &e.c).collect::<Vec<_>>()
        );
        assert_eq!(birthdays[0].tau, TAU_CORE, "生日必须进核心锚点");
        let ai_birthday: Vec<&Entry> = mems.iter().filter(|e| e.c.contains("1月1日")).collect();
        assert_eq!(
            ai_birthday.len(),
            1,
            "AI 自述生日应进记忆: {:?}",
            mems.iter().map(|e| &e.c).collect::<Vec<_>>()
        );
        assert!(
            ai_birthday[0].c.starts_with("AI·") && ai_birthday[0].cat == "AI自述",
            "助手的话必须标 AI 主体、不得抽成用户事实: {}",
            ai_birthday[0].c
        );
        assert_eq!(
            ai_birthday[0].src_ids,
            vec![3],
            "AI 自述须溯源 assistant raw id"
        );
        assert!(
            mems.iter()
                .any(|e| e.tau == TAU_CORE && e.c.contains("蓝色")),
            "喜好必须进锚点: {:?}",
            mems.iter().map(|e| &e.c).collect::<Vec<_>>()
        );
        assert!(
            mems.iter()
                .any(|e| e.c.starts_with("不喜欢") && e.c.contains("香菜")),
            "不喜欢必须单独标注、不得抽成喜欢: {:?}",
            mems.iter().map(|e| &e.c).collect::<Vec<_>>()
        );
        assert!(
            mems.iter()
                .any(|e| e.tau == TAU_ACTIVE && e.c.contains("海边")),
            "普通事实进活跃层: {:?}",
            mems.iter().map(|e| &e.c).collect::<Vec<_>>()
        );
        // 锚点每轮强制注入：无召回触发词也带生日。
        let ctx = memory.get_context("今天天气不错呀");
        assert!(
            ctx.core_anchors.iter().any(|a| a.contains("3月7日")),
            "生日锚点应强制注入: {:?}",
            ctx.core_anchors
        );
    }

    /// 1.0.20 记忆修复②回归：全部摘要满 120 字后本地摘要新建一条（旧实现停产），
    /// 同文不重复建。
    #[test]
    fn local_summary_new_entry_when_all_full() {
        let mut sess = SessionMemory::default();
        let sid = "s-full";
        sess.sum.push(Entry::new_summary(
            &"旧话题".repeat(40),
            1,
            10,
            vec![],
            0,
            10,
        ));
        assert_eq!(sess.sum[0].c.chars().count(), LOCAL_SUMMARY_MAX_CHARS);
        for i in 101..=115 {
            sess.raw.push(RawMessage {
                id: i,
                r: "user".to_string(),
                c: "新话题聊聊登山装备和露营计划".to_string(),
                ts: now(),
                uses: 0,
                lr: 0,
            });
        }
        update_summaries(&mut sess, sid, 115);
        assert_eq!(sess.sum.len(), 2, "全部满 120 字后必须新建摘要");
        assert!(
            sess.sum[1].c.contains("登山") || sess.sum[1].c.contains("露营"),
            "新摘要应含后段话题: {}",
            sess.sum[1].c
        );
        assert_eq!(sess.sum[1].to, 115, "新摘要水位推进到 cur");
        update_summaries(&mut sess, sid, 115);
        assert_eq!(sess.sum.len(), 2, "同文摘要不得重复新建");
    }

    /// 1.0.20 记忆修复③+预算可调回归：预算只算三层，摘要独立 200 上限，
    /// 最近对话不占预算；settings 值默认 600、钳制 200–2000。
    #[test]
    fn budget_only_three_layers_summary_recent_separate_and_clamp() {
        let anchors = vec!["锚".repeat(100)];
        let active: Vec<String> = (0..10).map(|_| "活".repeat(100)).collect();
        let ephemeral: Vec<String> = (0..10).map(|_| "临".repeat(100)).collect();
        let summaries: Vec<String> = (0..10).map(|_| "摘".repeat(100)).collect();
        let recent: Vec<String> = (0..5).map(|_| "近".repeat(100)).collect();
        let (kept_anchors, kept_relevant, kept_summaries, kept_recent) = fit_budget_layered(
            anchors.clone(),
            active.clone(),
            ephemeral.clone(),
            summaries.clone(),
            recent.clone(),
        );
        let layers_total: usize = kept_anchors
            .iter()
            .chain(kept_relevant.iter())
            .map(|l| est_tokens(l))
            .sum();
        assert!(layers_total <= TOKEN_BUDGET, "三层 {layers_total} 突破 600");
        assert!(
            kept_relevant.iter().all(|l| l.starts_with('活')),
            "临时层应先于活跃层被裁"
        );
        let summary_total: usize = kept_summaries.iter().map(|l| est_tokens(l)).sum();
        assert!(
            summary_total <= SUMMARY_TOKEN_BUDGET && !kept_summaries.is_empty(),
            "摘要独立 200 上限: {summary_total}"
        );
        assert_eq!(kept_recent, recent, "最近对话不占三层预算、原样透传");

        // 可调：200 下限档三层 ≤200；超上限值钳到 2000，三层可超 600 但摘要仍 ≤200。
        let (a2, r2, _, _) = fit_budget_layered_with_budget(
            anchors.clone(),
            active.clone(),
            ephemeral.clone(),
            vec![],
            vec![],
            200,
        );
        let total2: usize = a2.iter().chain(r2.iter()).map(|l| est_tokens(l)).sum();
        assert!(total2 <= 200, "预算 200 时三层 {total2} 越限");
        let (a3, r3, s3, _) =
            fit_budget_layered_with_budget(anchors, active, ephemeral, summaries, vec![], 99_999);
        let total3: usize = a3.iter().chain(r3.iter()).map(|l| est_tokens(l)).sum();
        assert!(
            total3 > TOKEN_BUDGET && total3 <= TOKEN_BUDGET_MAX,
            "预算钳到 2000 后三层应可超 600: {total3}"
        );
        assert!(
            s3.iter().map(|l| est_tokens(l)).sum::<usize>() <= SUMMARY_TOKEN_BUDGET,
            "预算调大摘要仍独立 200 上限"
        );

        assert_eq!(parse_token_budget(None), 600);
        assert_eq!(parse_token_budget(Some("800")), 800);
        assert_eq!(parse_token_budget(Some("100")), 200);
        assert_eq!(parse_token_budget(Some("5000")), 2000);
        assert_eq!(parse_token_budget(Some("abc")), 600);
    }

    /// 压测 B1/B9/B10 回归：锚点永不降层、垃圾碎片不晋升、锚点上限、
    /// 抽取条目带 src_ids 溯源。
    #[test]
    fn stress_b1_anchor_never_demoted_garbage_not_promoted_src_ids() {
        let mut sess = SessionMemory::default();
        // raw 时钟推到 1000（cur%10==0 触发 consolidate）。
        sess.raw.push(RawMessage {
            id: 1000,
            r: "user".to_string(),
            c: "占位".to_string(),
            ts: now(),
            uses: 0,
            lr: 0,
        });
        let mut anchor = Entry::new_memory("生日", "生日：3月7日", 10, 0);
        anchor.tau = TAU_CORE;
        anchor.lr = 0; // 久未召回：旧实现在此被批量降层
        sess.mem.push(anchor);
        let mut garbage = Entry::new_memory("地点", "地点：了湖", 5, 0);
        garbage.k = 99;
        sess.mem.push(garbage);
        let mut low_imp = Entry::new_memory("喜好", "喜好：蓝色天空", 5, 0);
        low_imp.k = 99;
        sess.mem.push(low_imp);
        let (promoted, demoted) = consolidate(&mut sess, "s-b1");
        assert_eq!(demoted, 0, "锚点永不降层");
        assert_eq!(promoted, 0, "imp=5 碎片/低重要度不得晋升: {promoted}");
        assert_eq!(sess.mem[0].tau, TAU_CORE, "生日锚点不得被降层");
        assert_eq!(sess.mem[1].tau, TAU_ACTIVE);
        assert_eq!(sess.mem[2].tau, TAU_ACTIVE);
        // dream 同门槛。
        let report = dream(&mut sess, "s-b1");
        assert_eq!(report.promoted, 0, "梦境不得晋升垃圾碎片");
        assert_eq!(sess.mem[0].tau, TAU_CORE);

        // 锚点上限：满 48 后 imp=8 喜好落活跃，imp=10 生日仍进核心。
        let mut sess2 = SessionMemory::default();
        for i in 0..CORE_ANCHOR_CAP {
            let mut e = Entry::new_memory("喜好", &format!("喜好：事物{i}号"), 8, 0);
            e.tau = TAU_CORE;
            sess2.mem.push(e);
        }
        store_memory_layered(
            &mut sess2,
            "s-cap",
            "喜好",
            "喜好：新事物甲",
            8,
            TAU_CORE,
            1,
            Some(1),
        );
        store_memory_layered(
            &mut sess2,
            "s-cap",
            "生日",
            "生日：3月7日",
            10,
            TAU_CORE,
            2,
            Some(2),
        );
        let new_like = sess2.mem.iter().find(|e| e.c.contains("新事物甲")).unwrap();
        assert_eq!(new_like.tau, TAU_ACTIVE, "锚点满额后喜好落活跃层");
        let birthday = sess2.mem.iter().find(|e| e.c.contains("3月7日")).unwrap();
        assert_eq!(birthday.tau, TAU_CORE, "生日不受锚点上限限制");
        assert_eq!(birthday.src_ids, vec![2], "抽取条目必须带来源 raw id");

        // 全链：record 抽取 → src_ids 非空且可定位原文；重复提及补溯源不重复存。
        let memory = mem();
        memory.set_character("src-friend");
        memory.record("user", "我生日是3月7日");
        memory.record("user", "我生日是3月7日");
        let mems = memory.memories("src-friend");
        let b: Vec<&Entry> = mems.iter().filter(|e| e.c.contains("3月7日")).collect();
        assert_eq!(b.len(), 1);
        assert_eq!(
            b[0].src_ids,
            vec![1, 2],
            "src_ids 应含两次来源: {:?}",
            b[0].src_ids
        );
        assert!(
            memory.original("src-friend", b[0].src_ids[0]).is_some(),
            "src_id 应可定位 raw 原文"
        );
    }

    /// 1.0.21 子任务D：摘要上限（默认 200、0–1000）与最近轮数（默认 15、5–100）
    /// 用户可调——解析钳制 + 摘要上限真参与裁剪（调大可超 200、0 不注入）。
    #[test]
    fn summary_budget_and_recent_rounds_adjustable() {
        assert_eq!(parse_summary_token_budget(None), 200);
        assert_eq!(parse_summary_token_budget(Some("500")), 500);
        assert_eq!(parse_summary_token_budget(Some("0")), 0);
        assert_eq!(parse_summary_token_budget(Some("-5")), 0);
        assert_eq!(parse_summary_token_budget(Some("9999")), 1000);
        assert_eq!(parse_summary_token_budget(Some("abc")), 200);
        assert_eq!(parse_recent_rounds(None), 15);
        assert_eq!(parse_recent_rounds(Some("30")), 30);
        assert_eq!(parse_recent_rounds(Some("1")), 5);
        assert_eq!(parse_recent_rounds(Some("500")), 100);
        assert_eq!(parse_recent_rounds(Some("abc")), 15);

        let summaries: Vec<String> = (0..10).map(|_| "摘".repeat(100)).collect();
        let (_, _, big, _) = fit_budget_layered_with_budgets(
            vec![],
            vec![],
            vec![],
            summaries.clone(),
            vec![],
            TOKEN_BUDGET,
            500,
        );
        let big_total: usize = big.iter().map(|l| est_tokens(l)).sum();
        assert!(
            big_total > SUMMARY_TOKEN_BUDGET && big_total <= 500,
            "摘要上限调到 500 应可超默认 200 且不越 500: {big_total}"
        );
        let (_, _, none, _) = fit_budget_layered_with_budgets(
            vec![],
            vec![],
            vec![],
            summaries,
            vec![],
            TOKEN_BUDGET,
            0,
        );
        assert!(none.is_empty(), "摘要上限 0 = 不注入摘要");
    }

    /// 1.0.21 本地摘要质量：事实句压过长闲聊/语气句/疑问句，近重复只留一句，
    /// 选后恢复时序，整句装入预算不截词中间，角色前缀不进摘要。
    #[test]
    fn local_summary_extracts_facts_over_filler_in_order() {
        let texts: Vec<String> = [
            "哈哈哈真的吗",
            "嗯嗯好的好的",
            "我下周三要去上海出差，记得带合同",
            "你觉得呢？",
            "今天天气真不错啊出去走走吧随便逛逛也挺好的反正没什么事干就当散散心了",
            "我下周三要去上海出差记得带合同哦",
            "妈妈生日是5月1日，我准备买个蛋糕",
            "哦哦这样啊",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let summary = local_summary(&texts);
        assert!(summary.contains("上海出差"), "事实句应入选: {summary}");
        assert!(summary.contains("妈妈生日"), "生日句应入选: {summary}");
        assert!(!summary.contains("哈哈"), "语气句不得凑数: {summary}");
        assert!(!summary.contains("你觉得"), "疑问句不得入选: {summary}");
        assert_eq!(
            summary.matches("上海出差").count(),
            1,
            "近重复句只留一句: {summary}"
        );
        assert!(
            summary.find("上海出差").unwrap() < summary.find("妈妈生日").unwrap(),
            "选后须恢复原文时序: {summary}"
        );
        assert!(summary.chars().count() <= LOCAL_SUMMARY_MAX_CHARS);

        // 压缩路径的角色前缀与 URL 不进摘要。
        let prefixed = local_summary(&[
            "user: 我决定下个月搬到成都生活 https://example.com/a".to_string(),
            "assistant: 好的好的".to_string(),
        ]);
        assert!(prefixed.contains("搬到成都"), "{prefixed}");
        assert!(
            !prefixed.contains("user") && !prefixed.contains("http"),
            "角色前缀/URL 不得进摘要: {prefixed}"
        );

        // 单句超预算：按分句边界裁剪，末尾是完整分句而非半个词。
        let long = format!(
            "下周三去上海出差，{}，最后记得把合同和发票都带上",
            "路上要经过很多地方看看风景聊聊近况吃点好吃的再慢慢走".repeat(4)
        );
        let trimmed = local_summary(&[long]);
        assert!(
            trimmed.chars().count() <= LOCAL_SUMMARY_MAX_CHARS,
            "{trimmed}"
        );
        assert!(trimmed.starts_with("下周三去上海出差"), "{trimmed}");
        assert!(!trimmed.ends_with('，'), "不得以分句标点收尾: {trimmed}");
    }

    /// 1.0.21 隐含事实：关系人名字/状态、过敏忌口、习惯、现状、宠物进锚点或活跃层。
    #[test]
    fn implicit_facts_relation_health_habit_identity() {
        let has = |facts: &[ExtractedFact], needle: &str| {
            facts.iter().any(|(_, c, _, _)| c.contains(needle))
        };
        let core_has = |facts: &[ExtractedFact], needle: &str| {
            facts
                .iter()
                .any(|(_, c, _, tau)| *tau == TAU_CORE && c.contains(needle))
        };

        let facts = extract_facts("我妈妈叫王芳，我有个妹妹，她叫小敏");
        assert!(core_has(&facts, "关系：妈妈叫王芳"), "{facts:?}");
        assert!(
            core_has(&facts, "关系：妹妹叫小敏"),
            "指代消解失败: {facts:?}"
        );

        let facts = extract_facts("我对花生过敏，不能吃辣，我从不喝酒");
        assert!(core_has(&facts, "健康：对花生过敏"), "{facts:?}");
        assert!(core_has(&facts, "忌口：辣"), "{facts:?}");
        assert!(core_has(&facts, "习惯：从不喝酒"), "{facts:?}");

        let facts = extract_facts("我去年结婚了，我们在一起三年了");
        assert!(core_has(&facts, "关系：已结婚"), "{facts:?}");
        assert!(core_has(&facts, "关系：在一起三年"), "{facts:?}");

        let facts = extract_facts("我搬到成都了，老家在四川，我做设计的");
        assert!(core_has(&facts, "现状：住在成都"), "{facts:?}");
        assert!(core_has(&facts, "设定：老家四川"), "{facts:?}");
        assert!(core_has(&facts, "工作：做设计"), "{facts:?}");

        let facts = extract_facts("我养了一只猫叫团团，我每天早上跑步，我今年28岁，我属龙");
        assert!(core_has(&facts, "宠物：猫叫团团"), "{facts:?}");
        assert!(has(&facts, "习惯：早上跑步"), "{facts:?}");
        assert!(core_has(&facts, "设定：今年28岁"), "{facts:?}");
        assert!(core_has(&facts, "设定：属龙"), "{facts:?}");

        // 职业误抽守卫：做饭不是工作，朋友是医生不是名字。
        let facts = extract_facts("我做饭很好吃，我朋友是医生");
        assert!(!has(&facts, "工作：做饭"), "{facts:?}");
        assert!(!has(&facts, "叫医生"), "{facts:?}");
    }

    /// 1.0.21 主语守卫与偏好否定：他人的生日/喜好不冒充用户，弱否定/不再喜欢
    /// 单独标注，过去时偏好降级，省略对象靠上文消解。
    #[test]
    fn fact_subject_guard_and_preference_negation() {
        let texts = |facts: &[ExtractedFact]| {
            facts
                .iter()
                .map(|(_, c, _, _)| c.clone())
                .collect::<Vec<_>>()
        };

        let facts = extract_facts("我妈生日是5月1日");
        assert!(
            texts(&facts).iter().any(|c| c.contains("妈生日5月1日")),
            "{facts:?}"
        );
        assert!(
            !texts(&facts).iter().any(|c| c.starts_with("生日：")),
            "妈妈生日不得冒充用户生日锚点: {facts:?}"
        );

        let facts = extract_facts("我朋友喜欢打篮球，她也喜欢游泳");
        assert!(
            !texts(&facts).iter().any(|c| c.starts_with("喜好：")),
            "他人喜好不得冒充用户偏好: {facts:?}"
        );
        assert!(
            texts(&facts).iter().any(|c| c.contains("朋友喜欢打篮球")),
            "{facts:?}"
        );

        let facts = extract_facts("我不太喜欢吃辣，我不爱吃香菜");
        assert!(
            texts(&facts).iter().any(|c| c == "不太喜欢：吃辣"),
            "{facts:?}"
        );
        assert!(
            texts(&facts).iter().any(|c| c.contains("不喜欢：吃香菜")),
            "{facts:?}"
        );
        assert!(
            !texts(&facts).iter().any(|c| c.starts_with("喜好：")),
            "弱否定不得抽成喜欢: {facts:?}"
        );

        let facts = extract_facts("我以前喜欢熬夜，现在不喜欢了");
        assert!(
            facts
                .iter()
                .any(|(_, c, _, tau)| c == "曾经喜欢：熬夜" && *tau == TAU_ACTIVE),
            "过去时偏好须降活跃层: {facts:?}"
        );
        assert!(
            texts(&facts).iter().any(|c| c == "不再喜欢：熬夜"),
            "省略对象须靠上文消解: {facts:?}"
        );

        // 时间性拒绝不是偏好；习惯性不吃才是。
        let facts = extract_facts("我今天不吃晚饭了");
        assert!(
            !texts(&facts).iter().any(|c| c.contains("不喜欢")),
            "{facts:?}"
        );
        let facts = extract_facts("我不吃香菜");
        assert!(
            texts(&facts).iter().any(|c| c == "不喜欢：吃香菜"),
            "{facts:?}"
        );
    }

    /// 1.0.22 AI 自述抽取：主体隔离（用户/AI 同生日不互吞）、转述用户
    /// 不抽、人设优先（冲突/重复不入库）、去重、溯源 src id。
    #[test]
    fn assistant_self_facts_subject_persona_dedup_src() {
        let memory = mem();
        memory.set_character("ai-friend");
        memory.set_persona("ai-friend", "她叫小雨，生日是3月7日，喜欢蓝色。");
        memory.record("user", "我生日是3月7日");
        // AI 自述与人设冲突的生日（人设 3月7日）不得入库；喜好与人设重复不入库。
        memory.record("assistant", "我生日是1月1日，我最喜欢蓝色");
        // AI 转述用户事实、疑问、假设均不抽。
        memory.record("assistant", "你生日是3月7日，你喜欢蓝色对吗？");
        memory.record("assistant", "如果我是猫，我喜欢晒太阳");
        // AI 稳定自述进锚点（AI· 主体），重复说去重并合并溯源。
        memory.record("assistant", "我不喜欢吃香菜，我答应你周六去海边");
        memory.record("assistant", "我不喜欢吃香菜");
        let mems = memory.memories("ai-friend");
        let texts: Vec<&str> = mems.iter().map(|e| e.c.as_str()).collect();
        assert!(texts.contains(&"生日：3月7日"), "用户生日保留: {texts:?}");
        assert!(
            !texts.iter().any(|c| c.contains("1月1日")),
            "与人设冲突的 AI 生日不得入库: {texts:?}"
        );
        assert!(
            !texts.iter().any(|c| c.starts_with("AI·喜好")),
            "与人设重复的 AI 喜好不得重复占锚点: {texts:?}"
        );
        assert!(
            !texts.iter().any(|c| c.contains("晒太阳")),
            "假设句不得抽成自述: {texts:?}"
        );
        let dislike: Vec<&Entry> = mems.iter().filter(|e| e.c.contains("香菜")).collect();
        assert_eq!(dislike.len(), 1, "AI 自述重复说只存一条: {texts:?}");
        assert!(
            dislike[0].c.starts_with("AI·"),
            "AI 主体标注: {}",
            dislike[0].c
        );
        assert_eq!(dislike[0].tau, TAU_CORE);
        assert_eq!(
            dislike[0].src_ids.len(),
            2,
            "两次自述溯源合并: {:?}",
            dislike[0].src_ids
        );
        assert!(
            texts.iter().any(|c| c.starts_with("AI·约定")),
            "AI 承诺应进记忆: {texts:?}"
        );

        // 同生日不同主体不互吞：无 persona 时用户与 AI 各存一条。
        let memory2 = mem();
        memory2.set_character("both");
        memory2.record("user", "我生日是3月7日");
        memory2.record("assistant", "我生日也是3月7日");
        let mems2 = memory2.memories("both");
        assert!(
            mems2.iter().any(|e| e.c == "生日：3月7日"),
            "用户生日: {:?}",
            mems2.iter().map(|e| &e.c).collect::<Vec<_>>()
        );
        assert!(
            mems2.iter().any(|e| e.c == "AI·生日：3月7日"),
            "AI 生日不得被用户生日去重吞掉: {:?}",
            mems2.iter().map(|e| &e.c).collect::<Vec<_>>()
        );

        // 反向：用户指派 AI 事实不记成用户事实；疑问不抽。
        let facts = extract_facts("你生日是1月1日，你叫小雪");
        assert!(
            facts.iter().any(|(_, c, _, _)| c == "AI·生日：1月1日"),
            "{facts:?}"
        );
        assert!(
            facts.iter().any(|(_, c, _, _)| c == "AI·设定：小雪"),
            "{facts:?}"
        );
        assert!(
            !facts.iter().any(|(_, c, _, _)| c.starts_with("生日：")),
            "用户指派的 AI 生日不得记成用户生日: {facts:?}"
        );
        let facts = extract_facts("你喜欢蓝色吗");
        assert!(facts.is_empty(), "疑问句不得抽成事实: {facts:?}");
    }

    /// 记忆验收：冲突替换——同主体单值槽新值替换旧值（用户/AI 分开）、
    /// 偏好极性翻转、多值共存、旧 src 重抽取不翻回、溯源合并。
    #[test]
    fn conflict_replacement_same_subject_new_value_wins() {
        let memory = mem();
        memory.set_character("conflict-friend");
        memory.record("user", "我生日是3月7日");
        memory.record("user", "我生日是4月1日");
        memory.record("user", "我现在住在上海");
        memory.record("user", "我搬到北京了");
        memory.record("user", "我喜欢蓝色");
        memory.record("user", "我喜欢红色");
        memory.record("user", "我现在不喜欢蓝色了");
        memory.record("user", "我对花生过敏");
        memory.record("user", "我对牛奶过敏");
        // AI 自述同槽位独立替换，不动用户事实。
        memory.record("assistant", "我生日是1月1日");
        memory.record("assistant", "我生日是2月2日");
        let mems = memory.memories("conflict-friend");
        // 1.0.31 S3：旧值标 superseded 保留可查，活跃面只留新值。
        assert!(
            mems.iter()
                .filter(|e| e.c.contains("3月7日") || e.c.contains("1月1日"))
                .all(|e| e.is_superseded()),
            "旧值须标 superseded"
        );
        let texts: Vec<&str> = mems
            .iter()
            .filter(|e| !e.is_superseded())
            .map(|e| e.c.as_str())
            .collect();
        assert_eq!(
            texts.iter().filter(|c| c.starts_with("生日：")).count(),
            1,
            "用户生日只留新值: {texts:?}"
        );
        assert!(texts.contains(&"生日：4月1日"), "{texts:?}");
        assert!(texts.contains(&"AI·生日：2月2日"), "{texts:?}");
        assert!(!texts.iter().any(|c| c.contains("3月7日") || c.contains("1月1日")));
        assert!(texts.contains(&"现状：住在北京"), "{texts:?}");
        assert!(!texts.iter().any(|c| c.contains("住在上海")), "{texts:?}");
        assert!(texts.contains(&"不再喜欢：蓝色"), "{texts:?}");
        assert!(!texts.contains(&"喜好：蓝色"), "极性翻转旧值应被替换: {texts:?}");
        // 多值共存：红色喜好、两种过敏都不被冲突替换误杀。
        assert!(texts.contains(&"喜好：红色"), "{texts:?}");
        assert!(texts.contains(&"健康：对花生过敏"), "{texts:?}");
        assert!(texts.contains(&"健康：对牛奶过敏"), "{texts:?}");
        // 溯源：生日条目含更正前后两次来源。
        let bday = mems.iter().find(|e| e.c == "生日：4月1日").unwrap();
        assert_eq!(bday.src_ids, vec![1, 2], "替换须合并溯源: {:?}", bday.src_ids);
        assert_eq!(bday.tau, TAU_CORE);
        // 注入面：锚点只含新值。
        let anchors = memory.context("我生日是什么时候").core_anchors.join("；");
        assert!(anchors.contains("4月1日") && !anchors.contains("3月7日"), "{anchors}");

        // 时间序守卫：旧 src 重抽取不得翻回旧值。
        let mut sess = SessionMemory::default();
        store_memory_layered(&mut sess, "s-stale", "生日", "生日：3月7日", 10, TAU_CORE, 1, Some(1));
        store_memory_layered(&mut sess, "s-stale", "生日", "生日：5月5日", 10, TAU_CORE, 9, Some(9));
        store_memory_layered(&mut sess, "s-stale", "生日", "生日：3月7日", 10, TAU_CORE, 10, Some(1));
        let active: Vec<&Entry> = sess.mem.iter().filter(|e| !e.is_superseded()).collect();
        assert_eq!(active.len(), 1, "同槽位活跃只留一条: {:?}", sess.mem.iter().map(|e| &e.c).collect::<Vec<_>>());
        assert_eq!(active[0].c, "生日：5月5日");
        assert_eq!(active[0].src_ids, vec![1, 9]);
    }

    /// 记忆验收：摘要双档互斥——llm 档本地摘要不推进水位（旧实现
    /// maybe_llm_summary 水位差恒 0、永不触发）；切回 local 恢复。
    #[test]
    fn llm_summary_mode_does_not_advance_local_watermark() {
        let memory = mem();
        memory.set_character("sum-llm");
        memory.set_summary_mode("sum-llm", "llm");
        for _ in 0..105 {
            memory.record("user", "今天天气不错");
        }
        assert!(
            memory.summaries("sum-llm").is_empty(),
            "llm 档不得产生本地摘要/推进水位"
        );
        memory.set_summary_mode("sum-llm", "local");
        memory.record("user", "今天天气不错");
        assert!(
            !memory.summaries("sum-llm").is_empty(),
            "切回 local 后本地摘要应恢复触发"
        );
    }

    /// 再优化 P0/P1 槽位修正：怀孕不顶结婚、朋友多值、称谓同义、订婚、
    /// 泛现状共存、临时住宿降层、设定特质词不顶名/imp 不对称、国籍籍贯
    /// 共存、过敏压偏好、副业分槽、存量双条收敛、无 src 不翻回、
    /// 手动锚点保护、摘要旧值清理。
    #[test]
    fn p0_slot_corrections_no_false_kill_no_missed_replace() {
        fn store(sess: &mut SessionMemory, cat: &str, text: &str, imp: i32, src: i64) {
            store_memory_layered(sess, "s-p0", cat, text, imp, TAU_CORE, src, Some(src));
        }
        fn texts(sess: &SessionMemory) -> Vec<&str> {
            // 1.0.31 S3：活跃面（superseded 旧值保留可查、不算活跃条目）。
            sess.mem
                .iter()
                .filter(|e| !e.is_superseded())
                .map(|e| e.c.as_str())
                .collect()
        }
        fn anchors(sess: &SessionMemory) -> Vec<&str> {
            sess.mem
                .iter()
                .filter(|e| e.tau == TAU_CORE && !e.is_superseded())
                .map(|e| e.c.as_str())
                .collect()
        }

        // S1 现状多维 + 临时住宿
        let mut sess = SessionMemory::default();
        store(&mut sess, "现状", "现状：备考中", 7, 1);
        store(&mut sess, "现状", "现状：住在北京", 9, 3);
        store(&mut sess, "现状", "现状：住在酒店出差", 7, 5);
        assert!(anchors(&sess).contains(&"现状：备考中"), "{:?}", texts(&sess));
        assert!(anchors(&sess).contains(&"现状：住在北京"), "{:?}", texts(&sess));
        assert!(!anchors(&sess).iter().any(|c| c.contains("酒店")), "临时住宿不得进锚点: {:?}", anchors(&sess));
        assert_eq!(
            sess.mem.iter().find(|e| e.c.contains("酒店")).unwrap().tau,
            TAU_EPHEMERAL
        );

        // S2 设定 imp 不对称 + 特质词 + 国籍/籍贯共存
        let mut sess = SessionMemory::default();
        store(&mut sess, "设定", "设定：小明", 5, 1);
        store(&mut sess, "设定", "设定：小华", 9, 3);
        store(&mut sess, "设定", "设定：素食主义者", 8, 5);
        store(&mut sess, "设定", "设定：中国人", 8, 7);
        store(&mut sess, "设定", "设定：北京人", 8, 9);
        let t = texts(&sess);
        assert!(t.contains(&"设定：小华") && !t.contains(&"设定：小明"), "{t:?}");
        assert!(t.contains(&"设定：素食主义者"), "{t:?}");
        assert!(t.contains(&"设定：中国人") && t.contains(&"设定：北京人"), "{t:?}");

        // S3a 怀孕/朋友多值/称谓同义 + S3b 订婚
        let mut sess = SessionMemory::default();
        store(&mut sess, "关系", "关系：已结婚", 9, 1);
        store(&mut sess, "关系", "关系：已怀孕", 9, 3);
        store(&mut sess, "关系", "关系：朋友叫阿强", 7, 5);
        store(&mut sess, "关系", "关系：朋友叫阿珍", 7, 7);
        store(&mut sess, "关系", "关系：母亲叫王芳", 8, 9);
        store(&mut sess, "关系", "关系：妈妈叫李娜", 8, 11);
        let t = texts(&sess);
        assert!(t.contains(&"关系：已结婚") && t.contains(&"关系：已怀孕"), "{t:?}");
        assert!(t.contains(&"关系：朋友叫阿强") && t.contains(&"关系：朋友叫阿珍"), "{t:?}");
        assert!(t.contains(&"关系：妈妈叫李娜") && !t.iter().any(|c| c.contains("王芳")), "{t:?}");
        let mut sess = SessionMemory::default();
        store(&mut sess, "关系", "关系：单身", 8, 1);
        store(&mut sess, "关系", "关系：已订婚", 9, 3);
        assert_eq!(texts(&sess), vec!["关系：已订婚"]);

        // S4 过敏压偏好（同义/标点归一）+ 过敏后喜好拒入
        let mut sess = SessionMemory::default();
        store(&mut sess, "喜好", "喜好：花生", 8, 1);
        store(&mut sess, "健康", "健康：对花生过敏", 10, 3);
        store(&mut sess, "喜好", "喜好：芫荽", 8, 5);
        store(&mut sess, "不喜欢", "不喜欢：香菜", 8, 7);
        store(&mut sess, "喜好", "喜好：蓝色。", 8, 9);
        store(&mut sess, "不再喜欢", "不再喜欢：蓝色", 8, 11);
        let t = texts(&sess);
        assert!(t.contains(&"健康：对花生过敏") && !t.contains(&"喜好：花生"), "{t:?}");
        assert!(t.contains(&"不喜欢：香菜") && !t.iter().any(|c| c.contains("芫荽")), "{t:?}");
        assert!(t.contains(&"不再喜欢：蓝色") && !t.iter().any(|c| c.starts_with("喜好：蓝色")), "{t:?}");
        let mut sess = SessionMemory::default();
        store(&mut sess, "健康", "健康：对牛奶过敏", 10, 1);
        store(&mut sess, "喜好", "喜好：牛奶", 8, 3);
        assert_eq!(texts(&sess), vec!["健康：对牛奶过敏"]);

        // S5 工作副业分槽
        let mut sess = SessionMemory::default();
        store(&mut sess, "工作", "工作：做设计", 8, 1);
        store(&mut sess, "工作", "工作：兼职摄影", 7, 3);
        store(&mut sess, "工作", "工作：已辞职", 9, 5);
        let t = texts(&sess);
        assert!(t.contains(&"工作：已辞职") && t.contains(&"工作：兼职摄影"), "{t:?}");
        assert!(!t.contains(&"工作：做设计"), "{t:?}");

        // 存量双条收敛 + 无 src 抽取不翻回 + 手动来源可更正 + 摘要旧值清理
        let mut sess = SessionMemory::default();
        store(&mut sess, "生日", "生日：3月7日", 10, 1);
        let mut legacy = Entry::new_memory("生日", "生日：4月1日", 10, 50);
        legacy.tau = TAU_CORE;
        legacy.src_ids = vec![101];
        sess.mem.push(legacy);
        sess.sum.push(Entry::new_summary(
            "生日是3月7日；去年住在上海时养了猫；约定周六去海边",
            0,
            100,
            vec![],
            1,
            50,
        ));
        store(&mut sess, "生日", "生日：4月1日", 10, 201);
        assert_eq!(texts(&sess).len(), 1, "存量双条活跃须收敛: {:?}", texts(&sess));
        assert_eq!(
            sess.mem.iter().find(|e| !e.is_superseded()).unwrap().src_ids,
            vec![1, 101, 201]
        );
        store_memory_layered(&mut sess, "s-p0", "生日", "生日：3月7日", 10, TAU_CORE, 60, None);
        assert_eq!(texts(&sess), vec!["生日：4月1日"], "无 src 抽取不得翻回");
        store_memory(&mut sess, "s-p0", "生日", "生日：5月5日", 10, "add", None, 61);
        assert_eq!(texts(&sess), vec!["生日：5月5日"], "手动来源可更正");
        assert!(sess.sum[0].c.contains("生日是5月5日"), "摘要旧值须替换: {}", sess.sum[0].c);
        assert!(!sess.sum[0].c.contains("3月7日"), "{}", sess.sum[0].c);
        assert!(sess.sum[0].c.contains("去年住在上海"), "历史叙述段保留: {}", sess.sum[0].c);

        // 手动锚点（标签格式）保护：抽取不得顶掉、不另存矛盾条
        let mut sess = SessionMemory::default();
        let mut anchor = Entry::new_memory("anchor", "生日：3月7日", 10, 0);
        anchor.tau = TAU_CORE;
        sess.mem.push(anchor);
        store(&mut sess, "生日", "生日：4月1日", 10, 301);
        assert_eq!(texts(&sess), vec!["生日：3月7日"]);
    }

    /// 再优化 P0/P1：llm 摘要退避/密钥扫描/全窗口输入 + 预算跳过续装。
    #[test]
    fn llm_summary_backoff_secret_window_and_budget_skip() {
        assert_eq!(llm_summary_retry_delay(1), Some(10));
        assert_eq!(llm_summary_retry_delay(2), Some(30));
        assert_eq!(llm_summary_retry_delay(3), None);
        assert!(summary_has_secret_shape("摘要 sk-abcdef1234567890"));
        assert!(summary_has_secret_shape("Bearer abcdefgh"));
        assert!(!summary_has_secret_shape("用户生日是4月1日，约定周六去海边"));

        // 全窗口输入：事实在窗口前半（旧实现只喂最近 50 条必漏）。
        let mut sess = SessionMemory::default();
        for i in 1..=100i64 {
            sess.raw.push(RawMessage {
                id: i,
                r: "user".to_string(),
                c: if i == 1 {
                    "我生日是4月1日，约定周六去海边".to_string()
                } else {
                    "今天天气不错，我们随便聊聊日常".to_string()
                },
                ts: 0,
                uses: 0,
                lr: 0,
            });
        }
        let input = llm_summary_input(&sess, 0);
        assert!(input.contains("4月1日"), "窗口前半事实须进 llm 输入: {input}");
        assert!(input.chars().count() <= 2400);

        // 预算跳过续装：超长临时行不得堵死后面短行。
        let kept = fit_groups(
            vec![(
                vec![
                    "长".repeat(500),
                    "短行一：约定周六".to_string(),
                    "短行二：猫叫团团".to_string(),
                ],
                0,
                false,
            )],
            100,
        )
        .into_iter()
        .next()
        .unwrap();
        assert_eq!(kept.len(), 2, "{kept:?}");
    }

    /// 1.0.22 长句锚点压缩：48 条长锚点装进 600 预算且活跃层不饿死；
    /// 入库短式封顶 40 字。
    #[test]
    fn forty_eight_long_anchors_fit_600_with_active_reserve() {
        let anchors: Vec<String> = (0..CORE_ANCHOR_CAP)
            .map(|i| {
                format!("约定{i}：这个周六早上一起去海边看日出，记得带上相机和野餐垫，还有防晒霜")
            })
            .collect();
        let active: Vec<String> = (0..5)
            .map(|i| format!("活跃记忆{i}：最近在聊登山装备和露营计划的细节安排"))
            .collect();
        let (kept_anchors, relevant, _, _) =
            fit_budget_layered(anchors, active, vec![], vec![], vec![]);
        assert_eq!(
            kept_anchors.len(),
            CORE_ANCHOR_CAP,
            "48 条锚点应压缩后全量注入: {}",
            kept_anchors.len()
        );
        let anchor_tokens: usize = kept_anchors.iter().map(|a| est_tokens(a)).sum();
        let relevant_tokens: usize = relevant.iter().map(|a| est_tokens(a)).sum();
        assert!(
            anchor_tokens + relevant_tokens <= TOKEN_BUDGET,
            "三层总量 {} 突破 600",
            anchor_tokens + relevant_tokens
        );
        assert!(
            relevant_tokens >= 60,
            "活跃层保底预留不得饿死: relevant={relevant_tokens} {relevant:?}"
        );
        assert!(
            kept_anchors.iter().all(|a| a.contains("海边")),
            "压缩须保留事项关键词而非盲截: {:?}",
            &kept_anchors[..2]
        );

        // 入库短式：长句进核心层封顶 ANCHOR_STORE_CHAR_CAP。
        let mut sess = SessionMemory::default();
        store_memory_layered(
            &mut sess,
            "s-short",
            "约定",
            "约定：这个周六早上一起去海边看日出，记得带上相机和野餐垫，还有防晒霜和帐篷",
            9,
            TAU_CORE,
            1,
            Some(7),
        );
        assert_eq!(sess.mem.len(), 1);
        assert!(
            sess.mem[0].c.chars().count() <= ANCHOR_STORE_CHAR_CAP,
            "锚点存短式: {}",
            sess.mem[0].c
        );
        assert!(
            sess.mem[0].c.contains("海边"),
            "短式保留关键词: {}",
            sess.mem[0].c
        );
        assert_eq!(sess.mem[0].src_ids, vec![7]);
    }

    /// 1.0.31 B 融入 S1：标题卡本地规则生成（零 Token）、≤24 字、
    /// 标签+值骨架保留；自由文本补类别前缀；旧数据懒生成。
    #[test]
    fn title_card_local_rule_and_lazy() {
        let title = make_title_card(
            "约定",
            "约定：这个周六早上一起去海边看日出，记得带上相机和野餐垫，还有防晒霜和帐篷",
        );
        assert!(title.chars().count() <= TITLE_CARD_CHAR_CAP, "{title}");
        assert!(est_tokens(&title) <= 25, "{title}");
        assert!(title.contains("海边"), "标题卡保留关键事实: {title}");
        let free = make_title_card("事件", "上周去了大理古城住了三天还拍了很多照片回来");
        assert!(free.starts_with("事件·"), "{free}");
        assert!(free.chars().count() <= TITLE_CARD_CHAR_CAP, "{free}");
        let mut old = Entry::new_memory("生日", "生日：3月7日", 9, 1);
        old.title = String::new();
        assert_eq!(old.title_card(), "生日：3月7日");
    }

    /// 1.0.31 B 融入 S3：冲突算子 supersede——旧值保留可查、不注入；
    /// 翻回旧值复活同文条目不产生同文双条。
    #[test]
    fn supersede_retains_old_not_injected_and_revive() {
        let memory = mem();
        memory.set_character("sup-friend");
        memory.record("user", "我生日是3月7日");
        memory.record("user", "我生日是4月1日");
        let mems = memory.memories("sup-friend");
        let old: Vec<&Entry> = mems.iter().filter(|e| e.c.contains("3月7日")).collect();
        assert_eq!(old.len(), 1, "旧值保留可查: {:?}", mems.iter().map(|e| &e.c).collect::<Vec<_>>());
        assert!(old[0].is_superseded(), "旧值标 superseded");
        let ctx = memory.context("还记得我生日是什么时候吗");
        let injected = format!("{:?}{:?}", ctx.core_anchors, ctx.relevant_memories);
        assert!(injected.contains("4月1日"), "{injected}");
        assert!(!injected.contains("3月7日"), "旧值不得注入: {injected}");
        // 翻回旧值：复活同文条目，4月1日转 superseded，无同文双条。
        memory.record("user", "我生日是3月7日");
        let mems = memory.memories("sup-friend");
        let march: Vec<&Entry> = mems.iter().filter(|e| e.c.contains("3月7日")).collect();
        assert_eq!(march.len(), 1, "翻回不产生同文双条");
        assert!(!march[0].is_superseded(), "翻回旧值复活");
        assert!(
            mems.iter().filter(|e| e.c.contains("4月1日")).all(|e| e.is_superseded()),
            "被翻回替代的值标 superseded"
        );
    }

    /// 1.0.31 B 融入 S2：600 预算标题优先——长条目以标题卡装入远多于
    /// 全文装入；命中展开全文 ≤3 条；总量不破 600。
    #[test]
    fn title_priority_density_and_expand_cap() {
        let memory = mem();
        memory.set_character("dense-friend");
        memory.mutate_session("dense-friend", |sess| {
            for i in 0..40 {
                let mut e = Entry::new_memory(
                    "事件",
                    &format!(
                        "事件：第{i}次去海边旅行时在沙滩上捡到了形状特别的贝壳，还拍了日落照片存进相册里慢慢看"
                    ),
                    5,
                    1,
                );
                e.tau = TAU_ACTIVE;
                e.layer = layer_name(TAU_ACTIVE).to_string();
                e.src_ids = vec![100 + i as i64];
                sess.mem.push(e);
            }
        });
        // 无召回轮：标题卡填预算，覆盖条数远超全文装入（40 条长文全文约 8 条）。
        let ctx = memory.context("你好");
        let title_lines: Vec<&String> = ctx
            .relevant_memories
            .iter()
            .filter(|l| l.starts_with("[标题·"))
            .collect();
        assert!(
            title_lines.len() >= 15,
            "标题卡覆盖应 ≥15 条，实际 {}: {:?}",
            title_lines.len(),
            ctx.relevant_memories
        );
        assert!(
            title_lines.iter().all(|l| l.contains("（源")),
            "标题卡带来源溯源: {title_lines:?}"
        );
        let total: usize = ctx
            .core_anchors
            .iter()
            .chain(ctx.relevant_memories.iter())
            .map(|l| est_tokens(l))
            .sum();
        assert!(total <= TOKEN_BUDGET, "三层总量 {total} 突破 600");
        // 召回轮：命中展开全文 ≤3 条，其余命中走标题卡。
        let ctx = memory.context("还记得之前去海边旅行的事吗");
        let expanded = ctx
            .relevant_memories
            .iter()
            .filter(|l| l.starts_with("[压缩·") || l.starts_with("[原文·"))
            .count();
        assert!(expanded <= EXPAND_HIT_MAX, "展开全文 {expanded} 超上限");
        let total: usize = ctx
            .core_anchors
            .iter()
            .chain(ctx.relevant_memories.iter())
            .map(|l| est_tokens(l))
            .sum();
        assert!(total <= TOKEN_BUDGET, "召回轮三层总量 {total} 突破 600");
    }

    /// 1.0.31 B 融入：标题卡注入按角色隔离不串；AI 自述冲突同样 supersede。
    #[test]
    fn title_isolation_and_ai_supersede() {
        let memory = mem();
        memory.set_character("friend-a");
        memory.record("user", "我生日是3月7日");
        memory.record("assistant", "我生日是1月1日");
        memory.record("assistant", "我生日是2月2日");
        memory.set_character("friend-b");
        memory.record("user", "我生日是9月9日");
        let ctx_b = memory.context("还记得我生日吗");
        let injected_b = format!("{:?}{:?}", ctx_b.core_anchors, ctx_b.relevant_memories);
        assert!(injected_b.contains("9月9日"), "{injected_b}");
        assert!(
            !injected_b.contains("3月7日") && !injected_b.contains("2月2日"),
            "标题卡不得跨角色串: {injected_b}"
        );
        memory.set_character("friend-a");
        let mems = memory.memories("friend-a");
        assert!(
            mems.iter()
                .filter(|e| e.c.contains("1月1日"))
                .all(|e| e.is_superseded()),
            "AI 自述旧生日标 superseded: {:?}",
            mems.iter().map(|e| (&e.c, &e.state)).collect::<Vec<_>>()
        );
        let ctx_a = memory.context("还记得你生日吗");
        let injected_a = format!("{:?}{:?}", ctx_a.core_anchors, ctx_a.relevant_memories);
        assert!(injected_a.contains("2月2日"), "{injected_a}");
        assert!(!injected_a.contains("1月1日"), "AI 旧自述不注入: {injected_a}");
        assert!(!injected_a.contains("9月9日"), "不串 B: {injected_a}");
    }
}
