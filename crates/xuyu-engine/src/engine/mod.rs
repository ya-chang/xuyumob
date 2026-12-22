//! 聊天引擎模块（M1-D：自桌面端 moli-min 引擎移植）。
//!
//! 移植口径（05 提示词 NMAFC / 附录 V 批）：
//! - 纯逻辑模块（sampling / splitter / humanizer / intent / quality / recognizer）
//!   逐行复用桌面实现，仅调整模块路径；
//! - emotion 11 维状态机 + 识别三态机复用，持久化改到应用私有目录；
//! - memory（NMAFC）算法常量与桌面一致，存储层换 SQLite memories/summaries 表；
//! - chat_engine / router 按移动端接线改造（服务商表 + Keystore Key、SSE 经事件通道）。
//!
//! 桌面端 moli-min 零改动：本模块为其独立移植副本。

pub mod chat_engine;
pub mod emotion;
pub mod humanizer;
pub mod intent;
pub mod memory;
pub mod quality;
pub mod recognizer;
pub mod router;
pub mod sampling;
pub mod splitter;

use serde::{Deserialize, Serialize};

/// 情绪状态（上游 EmotionFSM.ts 11 维口径；移植自桌面 engine::stubs::EmotionalState）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EmotionalState {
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
}

impl Default for EmotionalState {
    fn default() -> Self {
        Self {
            happiness: 70.0,
            sadness: 10.0,
            anger: 0.0,
            anxiety: 5.0,
            affection: 50.0,
            intimacy: 30.0,
            trust: 40.0,
            energy: 80.0,
            miss_level: 20.0,
            patience: 80.0,
            current_mood: "happy".to_string(),
        }
    }
}

/// 记忆检索注入上下文（移植自桌面 engine::stubs::MemoryContext）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct MemoryContext {
    /// 核心锚点（layer0/tau_core）：每轮强制注入，600 Token 注入上限内
    /// 裁剪优先级最高（临时→活跃→锚点最后裁）。旧序列化缺字段时默认空。
    #[serde(default)]
    pub core_anchors: Vec<String>,
    pub relevant_memories: Vec<String>,
    pub summaries: Vec<String>,
    pub recent_messages: Vec<String>,
}
