// moli-upstream EmotionFSM.ts + 豆包情感系统 → moli-min Rust 移植。
// 内容 A：11 维情感状态机（衰减 / 沉默思念 / 关键词 / mood / 事件环形 /
//        吵架和好 / conversationStreak / per-character JSON 持久化）。
// 内容 B：recognizer.rs 的本地识别层（中文词典 + 三态机 + 共情生成）。
// 不触碰 memory / knowledge / learning 及其余 13 个系统。

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};

use crate::engine::EmotionalState;

/// 把角色 id 规整成安全文件名（移植自桌面 store::paths::safe_id 语义）。
pub fn safe_id(id: &str) -> String {
    id.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

pub use crate::engine::recognizer::{analyze_user_emotion, sanitize_reply, DoubaoState, EmotionSignal, ResponseHint};

// ---------------------------------------------------------------------------
// 常量（对照 EmotionFSM.ts）
// ---------------------------------------------------------------------------
const DECAY_RATE: f64 = 0.01; // 每小时衰减 1%
const LOVE_WORDS: [&str; 5] = ["爱你", "喜欢你", "想你", "爱", "喜欢"];
const SILENCE_MINUTES: f64 = 120.0;
const RECONCILE_MINUTES: f64 = 30.0;
const MAX_EVENTS: usize = 50;
const DEFAULT_CHARACTER: &str = "default";

fn iso(t: DateTime<Utc>) -> String {
    t.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn default_interaction() -> String {
    "1970-01-01T00:00:00.000Z".to_string()
}

fn parse_iso(s: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|dt| dt.with_timezone(&Utc))
}

/// 原子写：临时文件 + rename，避免进程崩溃时留下半截 JSON 导致状态静默丢失。
fn write_json_atomic<T: Serialize>(path: &Path, value: &T) {
    let Ok(bytes) = serde_json::to_vec_pretty(value) else {
        return;
    };
    if let Some(parent) = path.parent() {
        if fs::create_dir_all(parent).is_err() {
            return;
        }
    }
    // 临时名带纳秒戳 + create_new：可预测 tmp 被预置 symlink 时不跟随写出。
    let tmp = PathBuf::from(format!(
        "{}.tmp.{}-{}",
        path.to_string_lossy(),
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    {
        use std::io::Write;
        let Ok(mut f) = fs::OpenOptions::new().write(true).create_new(true).open(&tmp) else {
            return;
        };
        if f.write_all(&bytes).is_err() {
            let _ = fs::remove_file(&tmp);
            return;
        }
    }
    // rename 直接覆盖（不先删目标：删-改之间崩溃会丢状态，目标 symlink 也只换链接本身）。
    if fs::rename(&tmp, path).is_err() {
        let _ = fs::remove_file(&tmp);
    }
}

// ---------------------------------------------------------------------------
// 持久化结构：与上游 data/app/emotions/<id>.json 同形，可直接迁移旧数据。
// 新增顶层 conversationStreak 便于交叉核对，旧文件缺失时用 state 内的值。
// ---------------------------------------------------------------------------
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmotionalEvent {
    pub event: String,
    pub impact: f64,
    pub timestamp: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconciliationState {
    pub is_fighting: bool,
    #[serde(default)]
    pub last_fight_time: Option<String>,
    #[serde(default)]
    pub last_reconciliation_time: Option<String>,
}

impl Default for ReconciliationState {
    fn default() -> Self {
        Self {
            is_fighting: false,
            last_fight_time: None,
            last_reconciliation_time: None,
        }
    }
}

/// 上游 state 对象：11 维 + lastInteraction + conversationStreak。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedState {
    pub happiness: f64,
    pub sadness: f64,
    pub anger: f64,
    pub anxiety: f64,
    pub affection: f64,
    pub intimacy: f64,
    pub trust: f64,
    pub energy: f64,
    pub miss_level: f64,
    pub patience: f64,
    pub current_mood: String,
    #[serde(default = "default_interaction")]
    pub last_interaction: String,
    #[serde(default)]
    pub conversation_streak: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmotionFile {
    pub state: PersistedState,
    #[serde(default)]
    pub emotional_memory: Vec<EmotionalEvent>,
    #[serde(default)]
    pub reconciliation: ReconciliationState,
    #[serde(default)]
    pub conversation_streak: i64,
    /// 豆包三态机跨轮状态（LISTEN→LABEL→SUPPORT）。旧文件缺失时按默认 LISTEN。
    #[serde(default)]
    pub doubao: DoubaoState,
    /// 本轮共情话术快照，供 chat_engine 下一个回合读取。
    #[serde(default)]
    pub response_hint: String,
}

// ---------------------------------------------------------------------------
// 内存态
// ---------------------------------------------------------------------------
#[derive(Debug, Clone)]
pub struct CharacterEmotion {
    /// 11 维状态（与 stubs::EmotionalState 同构，直接供 chat_engine 消费）
    pub state: EmotionalState,
    pub last_interaction: DateTime<Utc>,
    pub emotional_memory: Vec<EmotionalEvent>,
    pub reconciliation: ReconciliationState,
    pub conversation_streak: i64,
    pub doubao: DoubaoState,
    pub response_hint: String,
}

impl CharacterEmotion {
    fn fresh() -> Self {
        Self {
            state: EmotionalState::default(),
            last_interaction: Utc::now(),
            emotional_memory: Vec::new(),
            reconciliation: ReconciliationState::default(),
            conversation_streak: 0,
            doubao: DoubaoState::default(),
            response_hint: String::new(),
        }
    }
}

struct EmotionInner {
    characters: HashMap<String, CharacterEmotion>,
    current: String,
}

/// ChatEngine 是全局单例，trait 无 character_id —— 内部按角色分片，
/// set_character() 只切换当前角色，状态互不串。
pub struct Emotion {
    inner: Mutex<EmotionInner>,
    base: PathBuf,
}

impl Default for Emotion {
    fn default() -> Self {
        // 移植注：桌面端在此读 store::paths 的数据目录；移动端由壳层显式
        // with_base(应用私有目录/emotions) 构造，默认实现仅退到系统临时目录。
        let base = std::env::temp_dir().join("xuyu-emotions");
        Self::with_base(base)
    }
}

impl Emotion {
    pub fn with_base(base: PathBuf) -> Self {
        Self {
            inner: Mutex::new(EmotionInner {
                characters: HashMap::new(),
                current: DEFAULT_CHARACTER.to_string(),
            }),
            base,
        }
    }

    fn lock(&self) -> MutexGuard<'_, EmotionInner> {
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn ensure<'a>(&self, guard: &'a mut EmotionInner, id: &str) -> &'a mut CharacterEmotion {
        if !guard.characters.contains_key(id) {
            let loaded = self.load_character(id);
            guard.characters.insert(id.to_string(), loaded);
        }
        guard.characters.entry(id.to_string()).or_insert_with(CharacterEmotion::fresh)
    }

    pub fn current_character(&self) -> String {
        self.lock().current.clone()
    }

    /// 绑定当前角色（chat_engine.rs send 流程开头调用，早于 process_message）。
    pub fn set_character(&self, id: &str) {
        let mut guard = self.lock();
        guard.current = id.to_string();
        if !guard.characters.contains_key(id) {
            let loaded = self.load_character(id);
            guard.characters.insert(id.to_string(), loaded);
        }
    }

    /// 外部直写/删除情绪文件后淘汰内存缓存（清空/导入/删朋友），
    /// 否则旧状态会在下一次保存时写回文件「复活」。
    pub fn invalidate_session(&self, id: &str) {
        self.lock().characters.remove(id);
    }

    pub fn invalidate_all(&self) {
        self.lock().characters.clear();
    }

    // ---- 入口 -------------------------------------------------------------
    /// 本地入口（不遮蔽 trait 的 process_message 两参数签名）。
    pub fn process_message_local(&self, content: &str) -> EmotionalState {
        self.process_message_at(content, Utc::now())
    }

    /// 识别层在本地运行；learning 桩返回的 _emotion 由 trait impl 忽略。
    /// 关键词规则（爱意）与识别层映射的 userEmotion 规则叠加，不互相覆盖。
    pub fn process_message_at(&self, content: &str, now: DateTime<Utc>) -> EmotionalState {
        let signal = analyze_user_emotion(content);
        let user_emotion = signal.user_emotion();
        let id = self.current_character();

        let mut guard = self.lock();
        let ce = self.ensure(&mut guard, &id);

        // 1. 距上次交互的小时数 → 衰减
        let hours = (now - ce.last_interaction).num_milliseconds() as f64 / 3_600_000.0;
        if hours > 0.0 {
            apply_decay(&mut ce.state, hours);
        }
        let minutes_since = hours * 60.0;

        // 2. 沉默 >120 分钟：miss_level +10，sadness +2
        if minutes_since > SILENCE_MINUTES {
            ce.state.miss_level = (ce.state.miss_level + 10.0).min(100.0);
            ce.state.sadness = (ce.state.sadness + 2.0).min(100.0);
        }

        // 3. 内容 A 关键词：爱意表达
        if LOVE_WORDS.iter().any(|word| content.contains(word)) {
            ce.state.happiness = (ce.state.happiness + 20.0).min(100.0);
            ce.state.affection = (ce.state.affection + 5.0).min(100.0);
            ce.state.intimacy = (ce.state.intimacy + 3.0).min(100.0);
            add_event(ce, "收到爱意表达", 20.0, now);
        }

        // 4. 内容 B 映射的 userEmotion（与 3 叠加）
        match user_emotion {
            Some("angry") => {
                ce.state.happiness = (ce.state.happiness - 15.0).max(0.0);
                ce.state.sadness = (ce.state.sadness + 10.0).min(100.0);
                ce.state.energy = (ce.state.energy - 5.0).max(0.0);
                ce.state.anger = (ce.state.anger + 10.0).min(100.0);
                add_event(ce, "用户生气", -15.0, now);
            }
            Some("sad") => {
                ce.state.sadness = (ce.state.sadness + 5.0).min(100.0);
                ce.state.affection = (ce.state.affection + 2.0).min(100.0);
            }
            Some("happy") | Some("excited") => {
                ce.state.happiness = (ce.state.happiness + 5.0).min(100.0);
            }
            _ => {}
        }

        // 5. 更新时间 / streak / mood
        ce.last_interaction = now;
        ce.conversation_streak += 1;
        ce.state.current_mood = calculate_mood(&ce.state);

        // 6. 豆包三态机推进 + 共情生成提示
        let hint_text = ce.doubao.step(content, &signal);
        ce.response_hint = hint_text;

        let snapshot = ce.clone();
        drop(guard);
        self.save_character(&id, &snapshot);
        snapshot.state
    }

    pub fn get_state(&self) -> EmotionalState {
        let id = self.current_character();
        let mut guard = self.lock();
        self.ensure(&mut guard, &id).state.clone()
    }

    /// 通过 trait 暴露给 chat_engine 的生成层提示（可在下一轮 prompt 使用）。
    pub fn get_response_hint(&self) -> String {
        let id = self.current_character();
        let guard = self.lock();
        guard
            .characters
            .get(&id)
            .map(|ce| ce.response_hint.clone())
            .unwrap_or_default()
    }

    pub fn doubao_state(&self) -> DoubaoState {
        let id = self.current_character();
        let guard = self.lock();
        guard
            .characters
            .get(&id)
            .map(|ce| ce.doubao.clone())
            .unwrap_or_default()
    }

    // ---- 吵架 / 和好 -------------------------------------------------------
    pub fn start_fighting(&self) {
        self.start_fighting_at(Utc::now());
    }

    pub fn start_fighting_at(&self, now: DateTime<Utc>) {
        let id = self.current_character();
        let mut guard = self.lock();
        let ce = self.ensure(&mut guard, &id);
        ce.reconciliation.is_fighting = true;
        ce.reconciliation.last_fight_time = Some(iso(now));
        ce.state.anger = (ce.state.anger + 30.0).min(100.0);
        let snapshot = ce.clone();
        drop(guard);
        self.save_character(&id, &snapshot);
    }

    pub fn should_reconcile(&self) -> bool {
        self.should_reconcile_at(Utc::now())
    }

    pub fn should_reconcile_at(&self, now: DateTime<Utc>) -> bool {
        let id = self.current_character();
        let mut guard = self.lock();
        let ce = self.ensure(&mut guard, &id);
        if !ce.reconciliation.is_fighting || ce.state.anger <= 60.0 {
            return false;
        }
        let last = match ce.reconciliation.last_fight_time.as_deref().and_then(parse_iso) {
            Some(value) => value,
            None => return false,
        };
        let minutes = (now - last).num_milliseconds() as f64 / 60_000.0;
        minutes > RECONCILE_MINUTES
    }

    pub fn reconcile(&self) {
        self.reconcile_at(Utc::now());
    }

    pub fn reconcile_at(&self, now: DateTime<Utc>) {
        let id = self.current_character();
        let mut guard = self.lock();
        let ce = self.ensure(&mut guard, &id);
        ce.reconciliation.is_fighting = false;
        ce.reconciliation.last_reconciliation_time = Some(iso(now));
        ce.state.anger = (ce.state.anger - 40.0).max(0.0);
        ce.state.happiness = (ce.state.happiness + 10.0).min(100.0);
        let snapshot = ce.clone();
        drop(guard);
        self.save_character(&id, &snapshot);
    }

    // ---- 持久化 -----------------------------------------------------------
    fn load_character(&self, id: &str) -> CharacterEmotion {
        let mut ce = CharacterEmotion::fresh();
        let path = self.base.join(format!("{}.json", safe_id(id)));
        // 封顶读：损坏/篡改的超大情绪文件不整份进内存。
        match fs::symlink_metadata(&path) {
            Ok(m) if m.is_file() && !m.file_type().is_symlink() && m.len() <= 1024 * 1024 => {}
            _ => return ce,
        }
        let Ok(text) = fs::read_to_string(&path) else {
            return ce;
        };
        let Ok(file) = serde_json::from_str::<EmotionFile>(&text) else {
            return ce; // 损坏文件按默认状态，不 panic
        };
        ce.state = state_from_persisted(&file.state);
        ce.last_interaction = parse_iso(&file.state.last_interaction).unwrap_or(ce.last_interaction);
        ce.emotional_memory = file.emotional_memory.into_iter().take(MAX_EVENTS).collect();
        ce.reconciliation = file.reconciliation;
        // 新格式顶层优先；旧格式只有 state.conversationStreak。
        ce.conversation_streak = if file.conversation_streak != 0 {
            file.conversation_streak
        } else {
            file.state.conversation_streak
        };
        // 三态机跨轮状态：旧文件缺失 DoubaoState 时 serde(default) 给出 LISTEN 初值。
        ce.doubao = file.doubao;
        ce.response_hint = file.response_hint.chars().take(500).collect();
        ce
    }

    fn save_character(&self, id: &str, ce: &CharacterEmotion) {
        let _ = fs::create_dir_all(&self.base);
        let file = EmotionFile {
            state: to_persisted(ce),
            emotional_memory: ce.emotional_memory.clone(),
            reconciliation: ce.reconciliation.clone(),
            conversation_streak: ce.conversation_streak,
            doubao: ce.doubao.clone(),
            response_hint: ce.response_hint.clone(),
        };
        write_json_atomic(&self.base.join(format!("{}.json", safe_id(id))), &file);
    }
}

// ---------------------------------------------------------------------------
// 纯函数逻辑
// ---------------------------------------------------------------------------
/// emotion = baseline + (emotion - baseline) * max(0, 1 - hours * 0.01)
fn apply_decay(state: &mut EmotionalState, hours: f64) {
    let factor = (1.0 - hours * DECAY_RATE).max(0.0);
    state.happiness = 70.0 + (state.happiness - 70.0) * factor;
    state.affection = 50.0 + (state.affection - 50.0) * factor;
    state.intimacy = 30.0 + (state.intimacy - 30.0) * factor;
    state.anger = 0.0 + (state.anger - 0.0) * factor;
    state.sadness = 10.0 + (state.sadness - 10.0) * factor;
    // 思念上升（虚拟伴侣核心体验）
    if hours > 2.0 {
        state.miss_level = (state.miss_level + hours * 2.0).min(100.0);
    }
}

fn calculate_mood(state: &EmotionalState) -> String {
    if state.anger > 60.0 {
        "angry"
    } else if state.sadness > 60.0 {
        "sad"
    } else if state.anxiety > 60.0 {
        "anxious"
    } else if state.happiness > 70.0 {
        "happy"
    } else if state.happiness > 40.0 {
        "neutral"
    } else {
        "low"
    }
    .to_string()
}

fn add_event(ce: &mut CharacterEmotion, event: &str, impact: f64, now: DateTime<Utc>) {
    ce.emotional_memory.push(EmotionalEvent {
        event: event.to_string(),
        impact,
        timestamp: iso(now),
    });
    if ce.emotional_memory.len() > MAX_EVENTS {
        ce.emotional_memory.remove(0);
    }
}

fn to_persisted(ce: &CharacterEmotion) -> PersistedState {
    let s = &ce.state;
    PersistedState {
        happiness: s.happiness,
        sadness: s.sadness,
        anger: s.anger,
        anxiety: s.anxiety,
        affection: s.affection,
        intimacy: s.intimacy,
        trust: s.trust,
        energy: s.energy,
        miss_level: s.miss_level,
        patience: s.patience,
        current_mood: s.current_mood.clone(),
        last_interaction: iso(ce.last_interaction),
        conversation_streak: ce.conversation_streak,
    }
}

fn state_from_persisted(p: &PersistedState) -> EmotionalState {
    EmotionalState {
        happiness: p.happiness,
        sadness: p.sadness,
        anger: p.anger,
        anxiety: p.anxiety,
        affection: p.affection,
        intimacy: p.intimacy,
        trust: p.trust,
        energy: p.energy,
        miss_level: p.miss_level,
        patience: p.patience,
        current_mood: p.current_mood.clone(),
    }
}

// 移植注：桌面端此处为 EmotionStub trait 接线层（learning 桩）；移动端不移植桩层，
// chat_engine 直接调用上方固有方法（set_character / process_message_local /
// get_state / get_response_hint / should_reconcile / reconcile）。
