//! 聊天桥（M1-D/M1-E）：发送/停止/重试、SSE 流式转发（Tauri 事件）、
//! usage 落库、拆条写行、切后台不丢（Rust 持有请求、结果落库、回前台补显示）。
//!
//! 事件：
//! - `chat://stream`：{friendId, chunkId, content, isLast, replace?, usage?, reasoning?, firstToken?}
//! - `chat://finished`：{friendId, status: done|stopped|failed, errorKind?, errorDetail?}
//!
//! 纪律：Key 只经 Keystore key_ref 取用（provider:{id}），任何 payload/log 不带明文。

use chrono::Timelike;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, State};

use xuyu_engine::db::chat_ops::{
    delete_reply_group, ensure_conversation, get_chat_message, insert_chat_message,
    list_chat_messages, list_reply_group, soft_delete_chat_message, usage_summary, ChatMessageRow,
    NewChatMessage, UsageSummary,
};
use xuyu_engine::db::ops::{
    get_friend_full, get_provider, get_setting, list_lorebook, set_setting,
};
use xuyu_engine::engine::chat_engine::{
    build_lorebook_context, stream_channel, LorebookEntryLite, SendParams,
};
use xuyu_engine::engine::humanizer::split_message;
use xuyu_engine::time::{new_id, now_ms};

use crate::state::{AppState, ChatJob};

const TRIGGER_HISTORY: usize = 5;

/// 历史消息窗口（条）：朋友级 persona.sampling.carryTurns（一问一答=1 轮，
/// 钳制 1–100）显式设置时优先；未设则用全局 settings `chat.recent_rounds`
/// （默认 15 轮、钳制 5–100，设置页滑杆）。轮数换算消息窗口 ×2。
/// 发送组装与上下文占用估算共用此口径，两处窗口不得分叉。
fn history_message_limit(conn: &rusqlite::Connection, persona: &PersonaParsed) -> u32 {
    if let Some(turns) = persona
        .sampling
        .as_ref()
        .and_then(|s| s.get("carryTurns"))
        .and_then(Value::as_i64)
    {
        return (turns.clamp(1, 100) as u32).saturating_mul(2);
    }
    let rounds = xuyu_engine::engine::memory::parse_recent_rounds(
        get_setting(conn, "chat.recent_rounds")
            .ok()
            .flatten()
            .as_deref(),
    );
    (rounds as u32).saturating_mul(2)
}

/// 历史消息 Token 硬上限（压测 B7）：轮数窗口只限条数不限 Token——
/// carryTurns=100 + 长消息可组装十万级 Token（超模型窗口/爆费），且仅在
/// 绑定声明 context_window 时才有裁剪。现无论有无 context_window，历史
/// 估算（与占用条同口径 est_tokens+4/条）封顶 8000：典型 15 轮约 400、
/// 100 轮典型约 5.5k 不受影响，只截病理长消息；从最旧丢起、保最近。
/// 发送组装与上下文占用估算共用本函数，两处口径不分叉。
pub(crate) const HISTORY_TOKEN_BUDGET: i64 = 8_000;

fn trim_history_to_token_budget(rows: Vec<ChatMessageRow>) -> Vec<ChatMessageRow> {
    // rows 为倒序（新→旧，list_chat_messages 口径）。
    let mut kept: Vec<ChatMessageRow> = Vec::with_capacity(rows.len());
    let mut used: i64 = 0;
    let mut kept_eligible = 0usize;
    for mut row in rows {
        let eligible = !(row.role == "assistant" && row.status != "done");
        let text = xuyu_engine::engine::chat_engine::sanitize_prompt_text(&row.content);
        if eligible && !text.trim().is_empty() {
            let cost = est_tokens(&text) + 4;
            if used + cost > HISTORY_TOKEN_BUDGET {
                if kept_eligible == 0 {
                    // 最近一条本身超上限：截断其内容保上下文不断裂，
                    // 更旧历史全丢。
                    row.content = text
                        .chars()
                        .take(HISTORY_TOKEN_BUDGET as usize)
                        .collect();
                    kept.push(row);
                }
                break;
            }
            used += cost;
            kept_eligible += 1;
        }
        kept.push(row);
    }
    kept
}

/// 作息（schedule JSON {"start":"HH:mm","end":"HH:mm"}）解析；缺省 08:00/22:00。
fn schedule_start(schedule_json: &str) -> String {
    serde_json::from_str::<serde_json::Value>(schedule_json)
        .ok()
        .and_then(|v| v.get("start").and_then(|s| s.as_str()).map(String::from))
        .unwrap_or_else(|| "08:00".to_string())
}

fn schedule_end(schedule_json: &str) -> String {
    serde_json::from_str::<serde_json::Value>(schedule_json)
        .ok()
        .and_then(|v| v.get("end").and_then(|s| s.as_str()).map(String::from))
        .unwrap_or_else(|| "22:00".to_string())
}

// ---------------------------------------------------------------------------
// M9②：作息总开关 / 休息时回复 / 拍一拍后缀（朋友在 friends.schedule JSON；
// 自己在 settings["me.schedule"]，同一形状；settings/friends 均在备份表内）。
// ---------------------------------------------------------------------------

/// 作息配置（旧数据缺省：enabled=true、restReply="normal"、patSuffix=""）。
struct ScheduleCfg {
    enabled: bool,
    rest_reply: String,
    pat_suffix: String,
}

fn parse_schedule_cfg(schedule_json: &str) -> ScheduleCfg {
    let v = serde_json::from_str::<serde_json::Value>(schedule_json).ok();
    let pick = |key: &str| -> String {
        v.as_ref()
            .and_then(|v| v.get(key))
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string()
    };
    let rest_reply = pick("restReply");
    ScheduleCfg {
        // 旧 JSON 无 enabled 字段 = 开（兼容存量数据）。
        enabled: v
            .as_ref()
            .and_then(|v| v.get("enabled"))
            .and_then(|b| b.as_bool())
            .unwrap_or(true),
        rest_reply: if matches!(rest_reply.as_str(), "sleepy" | "offline") {
            rest_reply
        } else {
            "normal".to_string()
        },
        pat_suffix: pick("patSuffix"),
    }
}

/// 当前是否处于休息时段（作息开启且不在清醒时段；关作息 = 恒在线恒 false）。
/// now 由调用方注入（本地时区），跨夜时段语义与前端 presence.ts 一致。
fn is_resting_now(
    cfg: &ScheduleCfg,
    schedule_json: &str,
    now: chrono::DateTime<chrono::Local>,
) -> bool {
    if !cfg.enabled {
        return false; // 关作息 = 恒在线
    }
    let cur = now.hour() as i32 * 60 + now.minute() as i32;
    let to_min = |s: &str, fallback: i32| -> i32 {
        // 坏作息值（导入的 "99999999:99" 等）钳到合法时分，与前端 presence
        // 同口径；旧实现 parts[0]*60 直接溢出 panic（debug）/回绕（release）。
        let parts: Vec<i32> = s.split(':').filter_map(|p| p.trim().parse().ok()).collect();
        if parts.len() >= 2 {
            parts[0].clamp(0, 23) * 60 + parts[1].clamp(0, 59)
        } else {
            fallback
        }
    };
    let start = to_min(&schedule_start(schedule_json), 8 * 60);
    let end = to_min(&schedule_end(schedule_json), 22 * 60);
    let awake = if start <= end {
        cur >= start && cur < end
    } else {
        cur >= start || cur < end
    };
    !awake
}

// ---------------------------------------------------------------------------
// 会话准备：绑定/Key/设置/人设/世界书
// ---------------------------------------------------------------------------

struct PersonaParsed {
    persona_prompt: String,
    system_prompt_override: Option<String>,
    sampling: Option<Value>,
    greeting: Option<String>,
    /// M5 修复轮 P1-16：单朋友提示词包顺序（persona.promptPacks，可改可排序）。
    prompt_packs: Vec<String>,
}

fn parse_persona(raw: &str) -> PersonaParsed {
    let empty = PersonaParsed {
        persona_prompt: String::new(),
        system_prompt_override: None,
        sampling: None,
        greeting: None,
        prompt_packs: Vec::new(),
    };
    let Ok(value) = serde_json::from_str::<Value>(raw) else {
        return empty;
    };
    let mode = value.get("mode").and_then(Value::as_str).unwrap_or("text");
    let mut persona_prompt = if mode == "structured" {
        let f = value.get("fields");
        let pick = |key: &str| {
            f.and_then(|v| v.get(key))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string()
        };
        let mut parts: Vec<String> = Vec::new();
        let mapping = [
            ("personality", "性格"),
            ("background", "背景"),
            ("speaking", "说话方式"),
            ("relation", "与用户的关系"),
            ("bottomLine", "底线"),
        ];
        for (key, label) in mapping {
            let text = pick(key);
            if !text.is_empty() {
                parts.push(format!("{}：{}", label, text));
            }
        }
        parts.join("\n")
    } else {
        value
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string()
    };
    // M5 修复轮 P1-31：示例对话注入（旧 examples 只存不注入，模型口吻无参照）。
    let examples = value
        .get("examples")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if !examples.is_empty() {
        if !persona_prompt.is_empty() {
            persona_prompt.push('\n');
        }
        persona_prompt.push_str(&format!("示例对话（语气与口吻请参照）：\n{}", examples));
    }
    PersonaParsed {
        persona_prompt,
        system_prompt_override: value
            .get("systemPromptOverride")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.to_string()),
        sampling: value.get("sampling").cloned(),
        greeting: value
            .get("greeting")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.to_string()),
        prompt_packs: value
            .get("promptPacks")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(|s| s.to_string())
                    .collect()
            })
            .unwrap_or_default(),
    }
}

/// prompt 预算估算（P1-9 同口径）：CJK 记 1 token，ASCII 约 4 字符 1 token。
fn est_tokens(s: &str) -> i64 {
    let mut cjk = 0i64;
    let mut other = 0i64;
    for ch in s.chars() {
        if ch.is_whitespace() {
            continue;
        }
        if (ch as u32) >= 0x2e80 {
            cjk += 1;
        } else {
            other += 1;
        }
    }
    cjk + (other + 3) / 4
}

/// M5 修复轮 P1-16（提示词包混合版·用户拍板口径）：启用=自动注入——
/// 按生效范围（global=所有朋友 / friend:<id>=仅本朋友）收集启用包并按序注入；
/// 单朋友顺序以 persona.promptPacks 为准（可改可排序），未列出的按安装序；
/// 返回 (注入文本, 估算 token)。chips 保持手动一次性插入（前端）。
fn prompt_pack_block(
    conn: &rusqlite::Connection,
    root: &std::path::Path,
    friend_id: &str,
    order: &[String],
) -> Option<(String, i64)> {
    let packs = xuyu_engine::plugin::list_installed(conn, root).unwrap_or_default();
    // 生效范围以 settings 覆盖为准（plugin.scope.<id>，用户在插件页切换后
    // 后端注入必须跟随；旧实现只认 manifest.scope，改「仅某朋友」后仍串注入）。
    // manifest 声明签名但落盘校验失败 = 内容被篡改，不注入；未签名包保留
    // 用户主动安装的既有行为。
    let scope_ok = |p: &xuyu_engine::plugin::InstalledPlugin| -> bool {
        p.enabled
            && (p.manifest.signature.is_empty() || p.verified)
            && xuyu_engine::plugin::plugin_scope_allows(conn, &p.id, &p.manifest.scope, friend_id)
    };
    let mut picked: Vec<(String, String)> = Vec::new();
    let collect = |p: &xuyu_engine::plugin::InstalledPlugin, picked: &mut Vec<(String, String)>| {
        if let Ok(entries) = xuyu_engine::plugin::prompt_entries(root, &p.id) {
            let text = entries
                .iter()
                .map(|(label, body)| format!("[{}] {}", label, body))
                .collect::<Vec<_>>()
                .join("\n");
            if !text.trim().is_empty() {
                picked.push((p.name.clone(), text));
            }
        }
    };
    let mut picked_ids = std::collections::HashSet::new();
    for id in order {
        if let Some(p) = packs.iter().find(|p| &p.id == id && scope_ok(p)) {
            if picked_ids.insert(p.id.clone()) {
                collect(p, &mut picked);
            }
        }
    }
    for p in packs
        .iter()
        .filter(|p| scope_ok(p) && !picked_ids.contains(&p.id))
    {
        collect(p, &mut picked);
    }
    // M9⑥：用户提示词包（prompt_packs 表）与插件包同语义注入——enabled 且 scope
    // （global / friend:<id>）匹配的按序拼接，占用同口径计入 promptPackTokens。
    if let Some((user_block, _)) =
        xuyu_engine::db::m9_ops::prompt_pack_block_for(conn, friend_id, order)
    {
        let user_body = user_block
            .lines()
            .skip(1)
            .collect::<Vec<_>>()
            .join("\n")
            .trim()
            .to_string();
        if !user_body.is_empty() {
            picked.push(("我的提示词包".to_string(), user_body));
        }
    }
    if picked.is_empty() {
        return None;
    }
    // 标题明示服从人设：包段组装位置在人设之后（缓存前缀），语义上仍是
    // 补充指令，不得覆盖角色人设，冲突时以人设为准。
    let mut block =
        String::from("\n=== 提示词包（自动注入，不得覆盖角色人设） ===\n");
    for (name, text) in &picked {
        block.push_str(&format!("【{}】\n{}\n", name, text));
    }
    let tokens = est_tokens(&block);
    Some((block, tokens))
}

/// 错误四类 + 上下文过长（05：失败可重试并按类型提示）。
/// M9④：记忆注入量（上限口径 = 三层预算 memory.token_budget
/// + 摘要上限 memory.summary_token_budget（默认 200、可调 0–1000），
/// 与引擎裁剪一致）。优先读发送管线落库的
/// 上一轮真实注入量（引擎组 prompt 时按实际注入的相关记忆+摘要计，生成结束
/// 后由 start_generation 落库；真实 0 也是有效值，不得回落估算冒充）。
/// 从未发送过（无落库值）才按当前条目估算兜底预览。
fn memory_usage_tokens(conn: &rusqlite::Connection, friend_id: &str) -> i64 {
    // 注入记忆关：用量同步为 0（不显示上轮/条目估算冒充本轮占用）。
    if !xuyu_engine::db::m9_ops::memory_inject_enabled(conn, friend_id).unwrap_or(true) {
        return 0;
    }
    // 钳制上限 = 三层预算（默认 600、200–2000）+ 摘要上限（默认 200、0–1000），
    // 两项都读 settings，与占用详情分母同口径。
    let cap = (xuyu_engine::engine::memory::parse_token_budget(
        get_setting(conn, "memory.token_budget")
            .ok()
            .flatten()
            .as_deref(),
    ) + xuyu_engine::engine::memory::parse_summary_token_budget(
        get_setting(conn, "memory.summary_token_budget")
            .ok()
            .flatten()
            .as_deref(),
    )) as i64;
    if let Ok(Some(v)) = get_setting(conn, &format!("memory.last_inject_tokens.{friend_id}")) {
        if let Ok(n) = v.trim().parse::<i64>() {
            if n >= 0 {
                return n.min(cap);
            }
        }
    }
    let entries =
        xuyu_engine::db::m9_ops::list_memory_entries(conn, friend_id, None).unwrap_or_default();
    let mut total = 0i64;
    for e in &entries {
        total += est_tokens(&e.content);
    }
    if let Ok(mut stmt) =
        conn.prepare("SELECT content FROM summaries WHERE friend_id = ?1 AND deleted_at IS NULL")
    {
        if let Ok(rows) = stmt.query_map([friend_id], |r| r.get::<_, String>(0)) {
            for c in rows.flatten() {
                total += est_tokens(&c);
            }
        }
    }
    total.min(cap)
}

/// M9⑤：上下文分层用量——人设/记忆/历史三项计入 total（与发送真实输入对账）；
/// thinkingTokens 是历史 meta 思考、发送时不进 prompt，单列仅供参考、不计 total；
/// promptPackTokens 单列提示词包自动注入块占用，是 personaTokens 的子集（已含在内，
/// 不重复加进 total）。
/// 跨界收口：优先用引擎上一轮真实组装的上下文估算（take_last_context_estimate，
/// 含系统规则/时间/世界书/情绪/引用等全部段）映射三层；take 后落库 settings，
/// 复开占用明细读落库值不跳数；从未发送过才走下方静态估算兜底。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextUsageView {
    /// 人设（含角色名/作息头 + 提示词包自动注入块 + 系统覆盖）
    pub persona_tokens: i64,
    /// 记忆（三层条目 + 摘要，上限口径 = 三层预算 + 摘要上限，默认 600+200）
    pub memory_tokens: i64,
    /// 历史消息（与发送同窗口，净化 data URL 后估算）
    pub history_tokens: i64,
    /// 提示词包自动注入块（persona_tokens 的子集，单列明示，不重复计入 total）
    pub prompt_pack_tokens: i64,
    /// 思考过程（历史消息 meta.thinking 合计；发送不进 prompt，仅供参考）
    pub thinking_tokens: i64,
    /// 人设 + 记忆 + 历史（thinking 不计，与真实输入对账）
    pub total_tokens: i64,
    /// 上下文窗口（绑定/服务商 context_window，未知为 None）
    pub context_window: Option<i64>,
    /// true = 上一轮真实组装估算（引擎口径）；false = 静态估算兜底
    pub from_last_round: bool,
}

/// 引擎 ContextEstimate 分段 → 三层映射：系统侧各段（系统规则/人设/约束/时间/
/// 名字/引用/世界书/情绪）归人设层；锚点+相关记忆归记忆层（三层预算口径）；
/// 历史+本条+滚动摘要归历史层。返回 (人设, 记忆, 历史, 合计)。
fn estimate_layers(get: impl Fn(&str) -> i64) -> (i64, i64, i64, i64) {
    let persona = get("systemRulesTokens")
        + get("personaTokens")
        + get("personaConstraintTokens")
        + get("timeTokens")
        + get("userNameTokens")
        + get("quoteTokens")
        + get("lorebookTokens")
        + get("emotionTokens");
    let memory = get("anchorTokens") + get("memoryTokens");
    let history = get("historyTokens") + get("currentTokens") + get("summaryTokens");
    (persona, memory, history, persona + memory + history)
}

/// M9⑤：分层用量视图（聊天页上下文占用条「后端返回」数据源）。
pub fn context_usage_view(
    state: &AppState,
    conn: &rusqlite::Connection,
    friend_id: &str,
) -> Result<ContextUsageView, String> {
    let friend = get_friend_full(conn, friend_id)
        .map_err(|e| format!("读取朋友失败: {e}"))?
        .ok_or_else(|| "朋友不存在".to_string())?;
    let binding = xuyu_engine::db::ops::parse_model_binding(friend.model_binding.as_deref());
    let context_window = binding.as_ref().and_then(|b| b.context_window).or_else(|| {
        binding
            .as_ref()
            .and_then(|b| get_provider(conn, &b.provider_id).ok().flatten())
            .and_then(|p| p.context_window)
    });
    let persona = parse_persona(&friend.persona);

    // 人设层：与 prepare 同口径（作息/名字头 + 人设 + 提示词包块 + 系统覆盖）。
    let plugin_root = crate::plugin_bridge::root_of(state);
    let pack_block = prompt_pack_block(conn, &plugin_root, friend_id, &persona.prompt_packs);
    let mut persona_tokens = est_tokens(&persona.persona_prompt);
    if let Some(o) = &persona.system_prompt_override {
        persona_tokens += est_tokens(o);
    }
    // 提示词包块计入人设层（与发送组装一致），同时单列 prompt_pack_tokens 明示子集。
    let prompt_pack_tokens = pack_block.as_ref().map(|(_, t)| *t).unwrap_or(0);
    persona_tokens += prompt_pack_tokens;
    // 作息/名字头（与 prepare 的 persona_base 头同估算口径）。
    persona_tokens += est_tokens(&friend.name) + 32;

    // 历史层 + thinking 层（同窗口，与发送管线一致：朋友级 carryTurns 优先，
    // 未设用全局 chat.recent_rounds，默认 15 轮）。
    let history_limit: u32 = history_message_limit(conn, &persona);
    let rows = trim_history_to_token_budget(
        list_chat_messages(conn, friend_id, history_limit, None, None)
            .map_err(|e| format!("读取历史失败: {e}"))?,
    );
    let mut history_tokens = 0i64;
    let mut thinking_tokens = 0i64;
    for r in &rows {
        if r.role == "assistant" && r.status != "done" {
            continue;
        }
        let text = xuyu_engine::engine::chat_engine::sanitize_prompt_text(&r.content);
        if !text.trim().is_empty() {
            history_tokens += est_tokens(&text) + 4;
        }
        if let Some(meta) = r.meta.as_deref() {
            if let Ok(v) = serde_json::from_str::<Value>(meta) {
                if let Some(th) = v.get("thinking").and_then(Value::as_str) {
                    thinking_tokens += est_tokens(th);
                }
            }
        }
    }

    let memory_tokens = memory_usage_tokens(conn, friend_id);

    // 上一轮真实组装估算优先：先 take 引擎本轮记录并落库（复开读落库值，
    // 数字不因 take 清除而跳回静态口径）；无新记录时读上次落库值。
    let estimate_key = format!("context.last_estimate.{friend_id}");
    let last_round = match state.engine.take_last_context_estimate(friend_id) {
        Some(est) => {
            if let Ok(json) = serde_json::to_string(&est) {
                let _ = set_setting(conn, &estimate_key, &json, now_ms());
            }
            Some(estimate_layers(|k| match k {
                "systemRulesTokens" => est.system_rules_tokens as i64,
                "personaTokens" => est.persona_tokens as i64,
                "personaConstraintTokens" => est.persona_constraint_tokens as i64,
                "timeTokens" => est.time_tokens as i64,
                "userNameTokens" => est.user_name_tokens as i64,
                "quoteTokens" => est.quote_tokens as i64,
                "lorebookTokens" => est.lorebook_tokens as i64,
                "emotionTokens" => est.emotion_tokens as i64,
                "anchorTokens" => est.anchor_tokens as i64,
                "memoryTokens" => est.memory_tokens as i64,
                "historyTokens" => est.history_tokens as i64,
                "currentTokens" => est.current_tokens as i64,
                "summaryTokens" => est.summary_tokens as i64,
                _ => 0,
            }))
        }
        None => get_setting(conn, &estimate_key)
            .ok()
            .flatten()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .map(|v| estimate_layers(|k| v.get(k).and_then(Value::as_i64).unwrap_or(0).max(0)))
            .filter(|(_, _, _, total)| *total > 0),
    };
    if let Some((persona_tokens, memory_tokens, history_tokens, total_tokens)) = last_round {
        return Ok(ContextUsageView {
            persona_tokens,
            memory_tokens,
            history_tokens,
            // 提示词包块占用计入引擎人设层（组装位置在稳定段之后）；静态包占用作子集明示，钳到人设层内。
            prompt_pack_tokens: prompt_pack_tokens.min(persona_tokens),
            thinking_tokens,
            total_tokens,
            context_window,
            from_last_round: true,
        });
    }

    Ok(ContextUsageView {
        persona_tokens,
        memory_tokens,
        history_tokens,
        prompt_pack_tokens,
        thinking_tokens,
        // thinking 发送时不进 prompt，不计 total（单列仅供参考）。
        total_tokens: persona_tokens + memory_tokens + history_tokens,
        context_window,
        from_last_round: false,
    })
}
fn classify_error(err: &str) -> &'static str {
    let lower = err.to_lowercase();
    if lower.contains("401")
        || lower.contains("403")
        || lower.contains("auth")
        || lower.contains("unauthorized")
    {
        "auth"
    } else if lower.contains("insufficient")
        || lower.contains("quota")
        || lower.contains("额度")
        || lower.contains("余额")
    {
        // 前端 describeError 已有 quota 文案，旧分类从不产出（断网/额度一律 unknown）。
        "quota"
    } else if lower.contains("429")
        || lower.contains("rate limit")
        || lower.contains("rate_limit")
        || lower.contains("too many requests")
    {
        // 旧实现裸 contains("rate") 会把 "generated/separate" 等误判限流。
        "rateLimited"
    } else if lower.contains("timeout") || lower.contains("timed out") || lower.contains("超时") {
        "timeout"
    } else if lower.contains("context") || lower.contains("too long") || lower.contains("maximum") {
        "contextTooLong"
    } else if lower.contains("地址") || lower.contains("baseurl") {
        "address"
    } else if lower.contains("connect")
        || lower.contains("dns")
        || lower.contains("network")
        || lower.contains("broken pipe")
        || lower.contains("connection reset")
        || lower.contains("连接")
        || lower.contains("网络")
    {
        // 前端已有 network 文案（网络中断，请重试），旧分类从不产出。
        "network"
    } else {
        "unknown"
    }
}

struct Prepared {
    params: SendParams,
    conversation_id: String,
    model_name: String,
    provider_id: String,
}

fn prepare(
    state: &AppState,
    friend_id: &str,
    content: &str,
    quote_content: Option<&str>,
    quote_id: Option<&str>,
    quote_author: Option<&str>,
    insert_user_row: bool,
    exclude_message_id: Option<&str>,
) -> Result<Prepared, String> {
    let db = crate::state::lock_recover(&state.db);
    let conn = db.conn();

    let friend = get_friend_full(conn, friend_id)
        .map_err(|e| format!("读取朋友失败: {e}"))?
        .ok_or_else(|| "朋友不存在".to_string())?;
    let binding = xuyu_engine::db::ops::parse_model_binding(friend.model_binding.as_deref())
        .ok_or_else(|| "该朋友尚未绑定模型服务，请先在资料页绑定".to_string())?;
    let provider = get_provider(conn, &binding.provider_id)
        .map_err(|e| format!("读取服务商失败: {e}"))?
        .ok_or_else(|| "绑定的服务商已删除，请重新绑定".to_string())?;
    let model = binding
        .model
        .clone()
        .or_else(|| provider.model.clone())
        .filter(|m| !m.trim().is_empty())
        .ok_or_else(|| "尚未选择模型，请先在资料页选择".to_string())?;

    // M2 审计②：聊天发送路径复检 base_url——存量/导入的公网 http 配置不得带 Key 明文发出；
    // 私网 http 仅在用户显式勾选 allowPrivateHttp 时放行（局域网 Ollama）。
    let allow_private_http = serde_json::from_str::<serde_json::Value>(&provider.meta)
        .ok()
        .and_then(|v| v.get("allowPrivateHttp").and_then(|b| b.as_bool()))
        .unwrap_or(false);
    xuyu_engine::providers::check_base_url(&provider.base_url, allow_private_http).map_err(
        |e| {
            format!(
                "服务商地址不安全：{}（请到「模型服务」改用 https，或确认局域网例外）",
                e
            )
        },
    )?;

    let persona = parse_persona(&friend.persona);

    // M9②：休息时回复=不回 → 后端拦截（在写入用户行之前，消息不落库、不生成）。
    // 关作息恒在线、normal/sleepy 不拦截（sleepy 的困倦指令在下方单独传引擎尾段）。
    {
        let sched = parse_schedule_cfg(&friend.schedule);
        if sched.rest_reply == "offline"
            && is_resting_now(&sched, &friend.schedule, chrono::Local::now())
        {
            return Err("对方作息休息中（休息时回复=不回），等在线后再发".to_string());
        }
    }

    // M5 修复轮 P1-16（混合版·用户拍板口径）：启用=自动注入——按生效范围收集启用包，
    // 单朋友顺序以 persona.promptPacks 为准（可改可排序）；注入计入全局注入预算。
    let plugin_root = crate::plugin_bridge::root_of(state);
    let pack_block = prompt_pack_block(conn, &plugin_root, friend_id, &persona.prompt_packs);
    // M9④ 本轮记忆注入量不在此落库：prepare 时引擎尚未组 prompt，旧实现读回
    // 上轮落库值再写回（循环自证、永不更新）。真实值由引擎组 prompt 时记录，
    // start_generation 在生成结束后 take 落库。

    // 历史（走消息数组层；不含即将写入的本条；
    // M5 修复轮 P0-3：重试场景排除原用户消息，避免引擎侧重复注入）
    // M9⑪ + 1.0.21：最近轮数——朋友级采样「携带对话轮数」
    // （persona.sampling.carryTurns，一问一答=1 轮）显式设置时优先，
    // 未设用全局 settings chat.recent_rounds（默认 15 轮、钳制 5–100）；
    // 轮数换算消息窗口（×2）。调大每轮输入更贵，设置页文案已明示。
    let history_limit: u32 = history_message_limit(conn, &persona);
    // 压测 B7：先过 Token 硬上限（无 context_window 绑定时同样生效），
    // 下方 context_window 预算裁剪在此基础上再收紧。
    let rows = trim_history_to_token_budget(
        list_chat_messages(conn, friend_id, history_limit, None, None)
            .map_err(|e| format!("读取历史失败: {e}"))?,
    );
    let mut history: Vec<Value> = rows
        .iter()
        .rev()
        .filter(|r| Some(r.id.as_str()) != exclude_message_id)
        // M5 修复轮 P1-13：失败/停止的半截回复不进上下文；
        // 表情/图片 data URL（base64 整串）替换为占位——旧实现整串进 prompt，Token 爆炸并污染历史。
        .filter(|r| {
            if r.role == "assistant" && r.status != "done" {
                return false;
            }
            !xuyu_engine::engine::chat_engine::sanitize_prompt_text(&r.content).trim().is_empty()
        })
        .map(|r| {
            json!({ "role": r.role, "content": xuyu_engine::engine::chat_engine::sanitize_prompt_text(&r.content) })
        })
        .collect();

    // M5 修复轮 P1-9：全局注入预算——按绑定/服务商的 context_window 裁剪历史，
    // 保「系统与人设 + 最近轮次 + 本条 + 输出预留」，从最旧历史丢起，超限不爆上下文。
    if let Some(window) = binding.context_window.filter(|w| *w > 0) {
        const OUTPUT_RESERVE: i64 = 1024;
        // 小窗口下输出预留按比例收缩（最小 64），避免窗口本身小于预留导致历史全丢。
        let reserve = OUTPUT_RESERVE.min(window / 4).max(64);
        let est = |s: &str| -> i64 {
            let mut cjk = 0i64;
            let mut other = 0i64;
            for ch in s.chars() {
                if ch.is_whitespace() {
                    continue;
                }
                if (ch as u32) >= 0x2e80 {
                    cjk += 1;
                } else {
                    other += 1;
                }
            }
            cjk + (other + 3) / 4
        };
        // M5 修复轮 P1-15：Token 预算接线——compress_pct（上下文占用压缩阈值，默认 90%）
        // 参与裁剪预算（旧实现设置只存不用，形同虚设）。
        let compress_pct = get_setting(conn, "token.budget.compress_pct")
            .ok()
            .flatten()
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(90)
            .clamp(10, 100);
        // 坏 binding 的 contextWindow 可为 i64::MAX：乘法须饱和，防溢出 panic。
        let eff_window = window.saturating_mul(compress_pct) / 100;
        let mut budget = eff_window - reserve;
        budget -= est(content) as i64;
        budget -= est(&persona.persona_prompt) as i64;
        // M5 修复轮 P1-16：提示词包注入计入全局预算（占用条明示由 chat_init 返回）。
        if let Some((_, pack_tokens)) = &pack_block {
            budget -= pack_tokens;
        }
        if let Some(o) = &persona.system_prompt_override {
            budget -= est(o) as i64;
        }
        if let Some(q) = quote_content {
            budget -= est(q) as i64;
        }
        let mut kept: Vec<Value> = Vec::new();
        for m in history.iter().rev() {
            let cost = est(m.get("content").and_then(|c| c.as_str()).unwrap_or("")) + 4;
            if budget - cost < 0 {
                break; // 超限：丢掉更旧的，最近轮次与人设保留
            }
            budget -= cost;
            kept.push(m.clone());
        }
        // 保底：至少保留最近一条，对话不被裁成无上下文。
        if kept.is_empty() {
            if let Some(last) = history.last() {
                kept.push(last.clone());
            }
        }
        kept.reverse();
        history = kept;
    }

    // 世界书触发文本：本条 + 引用 + 最近几条
    let mut trigger_text = content.to_string();
    if let Some(q) = quote_content {
        trigger_text.push_str(q);
    }
    // M5 修复轮 P1-13：取最近几条作触发文本（rows 为倒序，旧实现 rev 后 take 取到的是最旧几条）；
    // 同口径净化 data URL。
    for row in rows.iter().take(TRIGGER_HISTORY) {
        trigger_text.push_str(&xuyu_engine::engine::chat_engine::sanitize_prompt_text(
            &row.content,
        ));
    }
    let lore_entries: Vec<LorebookEntryLite> = list_lorebook(conn, friend_id)
        .map_err(|e| format!("读取世界书失败: {e}"))?
        .into_iter()
        .filter(|e| e.enabled)
        .map(|e| LorebookEntryLite {
            constant: e.is_constant,
            priority: e.priority,
            keywords: e.keywords,
            content: e.content,
        })
        .collect();
    let lorebook_context = build_lorebook_context(&lore_entries, &trigger_text);

    let conversation_id = ensure_conversation(conn, friend_id).map_err(|e| e.to_string())?;

    let user_message_id = new_id();
    if insert_user_row {
        insert_chat_message(
            conn,
            &NewChatMessage {
                id: &user_message_id,
                friend_id,
                conversation_id: &conversation_id,
                role: "user",
                content,
                status: "done",
                reply_group_id: None,
                usage_input: None,
                usage_output: None,
                usage_total: None,
                usage_source: None,
                model: None,
                // M5 修复轮 P0-3：引用随 meta.quote 落库，重试可恢复。
                // M9③：引用持久化升级——quoteId（原消息 id）/quoteRole（作者）随 meta 落库，
                // 前端跳转精确匹配；原消息被删后由 chat_messages 补 quoteDeleted 删除标记。
                // 旧格式 meta.quote 为纯字符串，读取处两者兼容。
                meta: quote_content
                    .filter(|q| !q.trim().is_empty())
                    .map(|q| {
                        let mut obj = serde_json::Map::new();
                        obj.insert("quote".into(), json!(q));
                        if let Some(id) = quote_id.filter(|s| !s.trim().is_empty()) {
                            obj.insert("quoteId".into(), json!(id));
                        }
                        if let Some(a) = quote_author.filter(|s| !s.trim().is_empty()) {
                            obj.insert("quoteRole".into(), json!(a));
                        }
                        serde_json::Value::Object(obj).to_string()
                    })
                    .as_deref(),
                created_at: now_ms(),
            },
        )
        .map_err(|e| format!("写入消息失败: {e}"))?;
        // P01：用户消息更新会话摘要并清空草稿（发送成功即草稿归零）。
        let preview: String = content.chars().take(30).collect();
        let _ = xuyu_engine::db::social_ops::conversation_touch(
            conn,
            friend_id,
            "user",
            &preview,
            "done",
            now_ms(),
            false,
        );
        let _ = xuyu_engine::db::social_ops::conversation_set_draft(conn, friend_id, None, None);
    }

    // 单轮回复上限取消限制：用户设多少是多少，后端不钳制、不兜底默认值。
    // 优先级：朋友级 sampling.maxReplyTokens > 全局 token.budget.max_output_tokens；
    // 两处都未设（或设 0=不限制）→ None，请求体不传 max_tokens，由服务商决定。
    let friend_max = persona
        .sampling
        .as_ref()
        .and_then(|s| s.get("maxReplyTokens"))
        .and_then(|v| v.as_u64())
        .filter(|n| *n > 0);
    let max_tokens = friend_max.or_else(|| {
        get_setting(conn, "token.budget.max_output_tokens")
            .ok()
            .flatten()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|n| *n > 0)
    });
    // 注入记忆开关（per-friend，默认开）：关则引擎组装不注入三层+摘要，注入量记 0。
    let memory_inject =
        xuyu_engine::db::m9_ops::memory_inject_enabled(conn, friend_id).unwrap_or(true);
    // 记忆三层注入预算（settings memory.token_budget，默认 600、钳制 200–2000；
    // 只算锚点/活跃/临时）+ 摘要独立上限（settings memory.summary_token_budget，
    // 默认 200、钳制 0–1000，0=不注入摘要）。前端设置页写这两键即可生效。
    let memory_token_budget = xuyu_engine::engine::memory::parse_token_budget(
        get_setting(conn, "memory.token_budget")
            .ok()
            .flatten()
            .as_deref(),
    );
    let summary_token_budget = xuyu_engine::engine::memory::parse_summary_token_budget(
        get_setting(conn, "memory.summary_token_budget")
            .ok()
            .flatten()
            .as_deref(),
    );
    let summary_mode = get_setting(conn, "chat.summary_mode")
        .ok()
        .flatten()
        .unwrap_or_else(|| "local".to_string());
    // M5 修复轮 P1-34：人味改写显式开关（默认关=不改写正文）。
    let humanize = get_setting(conn, "chat.humanizer")
        .ok()
        .flatten()
        .map(|v| v.trim() == "1")
        .unwrap_or(false);

    // M5 修复轮 P1-31：角色名与作息注入（旧：两者均不进 prompt，模型不知自称与活跃时段）。
    // M9②：休息时回复真改模型行为——sleepy 在休息时段注入困倦简短指令；
    //       offline 由 chat_send 后端拦截（此处不再调用）；normal 不加料。
    // 缓存前缀：人设头只留稳定项（角色名/作息时段）；困倦指令随时刻出现/
    // 消失，单独走 resting_hint 由引擎排入易变尾段——旧拼在人设头，作息
    // 一到点整段人设前缀失效。
    let mut persona_base = persona.persona_prompt.clone();
    let mut resting_hint: Option<String> = None;
    {
        let sched = parse_schedule_cfg(&friend.schedule);
        let mut head = String::new();
        if !friend.name.trim().is_empty() {
            head.push_str(&format!(
                "角色名字：{}（始终以这个名字自称，不要自称 AI 或其他名字）\n",
                friend.name.trim()
            ));
        }
        if sched.enabled {
            head.push_str(&format!(
                "作息：通常 {} 到 {} 活跃，其余时间处于休息感（对话氛围可随实际时间略有变化）\n",
                schedule_start(&friend.schedule),
                schedule_end(&friend.schedule)
            ));
            if sched.rest_reply == "sleepy"
                && is_resting_now(&sched, &friend.schedule, chrono::Local::now())
            {
                resting_hint = Some(
                    "现在是你的休息时间，你困倦想睡：回复要简短、慵懒、带着睡意，不要长篇大论。"
                        .to_string(),
                );
            }
        } else {
            head.push_str("作息：你没有固定作息，随时在线，状态如常。\n");
        }
        if persona_base.is_empty() {
            persona_base = head.trim_end().to_string();
        } else {
            persona_base = format!("{}{}", head, persona_base);
        }
    }

    // M5 修复轮 P1-16：提示词包自动注入（按生效范围/顺序，见 prompt_pack_block）。
    // 缓存前缀：包块不再拼进人设正文，单独走 prompt_pack_block 由引擎排在
    // 稳定段（系统规则/人设/昵称/锚点）之后——包开关/排序/改内容只失效
    // 其后易变段，不冲掉人设前缀，也不与人设同段混读。
    let params = SendParams {
        content: content.to_string(),
        friend_id: friend_id.to_string(),
        message_id: user_message_id.clone(),
        history,
        persona: if persona_base.is_empty() {
            None
        } else {
            Some(persona_base)
        },
        prompt_pack_block: pack_block.map(|(block, _)| block),
        resting_hint,
        system_prompt_override: persona.system_prompt_override,
        lorebook_context: if lorebook_context.is_empty() {
            None
        } else {
            Some(lorebook_context)
        },
        provider: Some(provider.name.clone()),
        model: Some(model.clone()),
        api_key: None, // 下面在锁外取 Key 后补
        base_url: Some(provider.base_url.clone()),
        allow_private_http: serde_json::from_str::<Value>(&provider.meta)
            .ok()
            .and_then(|m| m.get("allowPrivateHttp").and_then(Value::as_bool))
            .unwrap_or(false),
        quote_content: quote_content.map(|s| s.to_string()),
        // 1.0.18 昵称注入：只读 me.profile 的昵称字段（隔离原则——不带签名/
        // 头像/其他朋友数据）；清洗换行与控制字符并限长，防昵称夹带指令；
        // 未设昵称不注入（不回退「我」冒充昵称）。人设身份优先见引擎组装。
        user_name: get_setting(conn, "me.profile")
            .ok()
            .flatten()
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
            .and_then(|v| {
                v.get("name")
                    .and_then(|n| n.as_str())
                    .map(|n| {
                        n.chars()
                            .filter(|c| !c.is_control())
                            .collect::<String>()
                            .trim()
                            .chars()
                            .take(40)
                            .collect::<String>()
                    })
                    .filter(|n| !n.is_empty())
            }),
        max_tokens,
        summary_mode,
        humanize,
        memory_inject,
        memory_token_budget,
        summary_token_budget,
        // M9⑪：六条采样参数按朋友保存后真生效（旧实现恒 None，保存即摆设）。
        sampling_overrides: persona.sampling.as_ref().map(|s| {
            let f = |k: &str| s.get(k).and_then(Value::as_f64);
            xuyu_engine::engine::sampling::SamplingOverrides {
                temperature: f("temperature"),
                top_p: f("topP"),
                frequency_penalty: f("frequencyPenalty"),
                presence_penalty: f("presencePenalty"),
            }
        }),
    };

    Ok(Prepared {
        params,
        conversation_id,
        model_name: model,
        provider_id: provider.id.clone(),
    })
}

/// 在锁外取 Key（Keystore），补进 params.api_key。
fn fill_api_key(_state: &AppState, provider_id: &str, params: &mut SendParams) {
    let key_ref = format!("provider:{provider_id}");
    let backend = match crate::keystore_bridge::backend() {
        Ok(b) => b,
        Err(_) => return,
    };
    if let Ok(Some(secret)) = backend.get(&key_ref) {
        params.api_key = Some(secret);
    }
}

// ---------------------------------------------------------------------------
// 生成任务：SSE 流转发 + 落库 + 停止/失败分流
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSendInput {
    pub friend_id: String,
    pub content: String,
    pub quote_content: Option<String>,
    /// M9③：引用原消息 id/作者，随 meta.quote 落库供精确跳转。
    pub quote_id: Option<String>,
    pub quote_author: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatUsageView {
    pub session: UsageSummary,
    pub last_7_days: UsageSummary,
    pub last_30_days: UsageSummary,
    /// M5 修复轮 P1-15：今日已消耗与日提醒阈值（token.budget.daily_warn_tokens，旧只存不用）。
    pub today_tokens: i64,
    pub daily_warn_tokens: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatInitView {
    pub friend_id: String,
    pub name: String,
    /// M9①：备注（聊天顶栏显示名备注优先）。
    pub remark: Option<String>,
    /// 头像 data URL（P05 顶栏）
    pub avatar: Option<String>,
    /// 作息（清醒时段，P05 顶栏状态点）
    pub wake_start: String,
    pub wake_end: String,
    /// M9②：作息总开关（false = 无作息恒在线）。
    pub schedule_enabled: bool,
    /// M9②：休息时回复："normal" | "sleepy" | "offline"。
    pub rest_reply: String,
    /// M9②：拍一拍后缀（空 = 只显示名字）。
    pub pat_suffix: String,
    pub bound: bool,
    pub model: Option<String>,
    pub context_window: Option<i64>,
    /// M5 修复轮 P1-16：当前提示词包自动注入占用（估算 token，上下文占用条明示）。
    pub prompt_pack_tokens: i64,
    pub max_output_tokens: u64,
    pub summary_mode: String,
    pub show_token_usage: bool,
    pub show_thinking: bool,
    pub greeting: Option<String>,
    pub generating: bool,
    pub usage: ChatUsageView,
}

#[tauri::command]
pub fn chat_init(state: State<'_, AppState>, friend_id: String) -> Result<ChatInitView, String> {
    let db = crate::state::lock_recover(&state.db);
    let conn = db.conn();
    let friend = get_friend_full(conn, &friend_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "朋友不存在".to_string())?;
    let binding = xuyu_engine::db::ops::parse_model_binding(friend.model_binding.as_deref());
    let provider = binding
        .as_ref()
        .and_then(|b| get_provider(conn, &b.provider_id).ok().flatten());
    let model = binding
        .as_ref()
        .and_then(|b| b.model.clone())
        .or_else(|| provider.as_ref().and_then(|p| p.model.clone()));
    let context_window = binding
        .as_ref()
        .and_then(|b| b.context_window)
        .or_else(|| provider.as_ref().and_then(|p| p.context_window));
    let persona = parse_persona(&friend.persona);
    let setting = |key: &str, default: &str| -> String {
        get_setting(conn, key)
            .ok()
            .flatten()
            .unwrap_or_else(|| default.to_string())
    };
    let setting_u64 = |key: &str, default: u64| -> u64 {
        setting(key, "")
            .trim()
            .parse::<u64>()
            .ok()
            .unwrap_or(default)
    };

    let now = now_ms();
    let day = 24 * 60 * 60 * 1000;
    // M5 修复轮 P1-15：今日消耗按本地日界统计；daily_warn_tokens（日提醒阈值）旧只存不用，
    // 现接线随用量返回，前端据此提示（阈值参与呈现决策）。
    let today_start = chrono::Local::now()
        .date_naive()
        .and_hms_opt(0, 0, 0)
        .map(|d| {
            d.and_local_timezone(chrono::Local)
                .single()
                .map(|t| t.timestamp_millis())
        })
        .flatten()
        .unwrap_or(now - (now % day));
    let today_tokens = usage_summary(conn, &friend_id, Some(today_start))
        .map(|s| s.total_tokens)
        .unwrap_or(0);
    let daily_warn_tokens = get_setting(conn, "token.budget.daily_warn_tokens")
        .ok()
        .flatten()
        .and_then(|v| v.trim().parse::<i64>().ok())
        .unwrap_or(200_000);
    let usage = ChatUsageView {
        session: usage_summary(conn, &friend_id, None).unwrap_or_default(),
        last_7_days: usage_summary(conn, &friend_id, Some(now - 7 * day)).unwrap_or_default(),
        last_30_days: usage_summary(conn, &friend_id, Some(now - 30 * day)).unwrap_or_default(),
        today_tokens,
        daily_warn_tokens,
    };
    let generating = crate::state::lock_recover(&state.jobs).contains_key(&friend_id);

    // M5 修复轮 P1-16：提示词包注入占用（估算，明示到上下文占用条）。
    let prompt_pack_tokens = prompt_pack_block(
        conn,
        &crate::plugin_bridge::root_of(state.inner()),
        &friend_id,
        &persona.prompt_packs,
    )
    .map(|(_, t)| t)
    .unwrap_or(0);

    Ok(ChatInitView {
        friend_id,
        name: friend.name,
        remark: friend.remark.clone(),
        avatar: friend.avatar_path.clone(),
        wake_start: schedule_start(&friend.schedule),
        wake_end: schedule_end(&friend.schedule),
        schedule_enabled: parse_schedule_cfg(&friend.schedule).enabled,
        rest_reply: parse_schedule_cfg(&friend.schedule).rest_reply,
        pat_suffix: parse_schedule_cfg(&friend.schedule).pat_suffix,
        // bound 须服务商真实存在：绑定指向已删服务商时报未绑定，走绑定引导，
        // 不让前端以为已绑定、发送时才报「服务商已删除」。
        bound: binding.is_some() && provider.is_some(),
        model,
        context_window,
        prompt_pack_tokens,
        max_output_tokens: setting_u64("token.budget.max_output_tokens", 0),
        summary_mode: setting("chat.summary_mode", "local"),
        // M5 修复轮 P1-15：布尔设置统一口径——写入端写 "1"/"0"，旧判 == "true" 永假
        // （显示用量/思考开关形同虚设）。兼容 "1" 与 "true" 两种历史写法。
        // 1.0.14 开关默认总表（前后端/文案/consumer 四处一致，勿单改一处）：
        // chat.show_token_usage 默认开 "1"；chat.show_thinking 默认关 "0"（本文件权威）；
        // notify.sound（提示音总开关）默认关、notify.enabled/notify.vibrate 默认开——
        // 后三者后端不消费、无种子行，前端 SettingsPage/ChatPage 以同口径默认值读取，
        // settings 表无该键即按此默认，落库后以落库值为准。
        show_token_usage: matches!(setting("chat.show_token_usage", "1").as_str(), "1" | "true"),
        show_thinking: matches!(setting("chat.show_thinking", "0").as_str(), "1" | "true"),
        greeting: persona.greeting,
        generating,
        usage,
    })
}

#[tauri::command]
pub fn chat_messages(
    state: State<'_, AppState>,
    friend_id: String,
    limit: Option<u32>,
    before_ms: Option<i64>,
    before_rowid: Option<i64>,
) -> Result<Vec<ChatMessageRow>, String> {
    let db = crate::state::lock_recover(&state.db);
    let conn = db.conn();
    // M5 修复轮 P1-34：复合游标 (created_at, rowid)——同毫秒消息翻页不跳过。
    let mut rows = list_chat_messages(
        conn,
        &friend_id,
        limit.unwrap_or(200),
        before_ms,
        before_rowid,
    )
    .map_err(|e| e.to_string())?;
    // M9③：引用删除标记——meta.quoteId 指向的消息已删/不存在时补 quoteDeleted，
    // 前端引用块据此渲染墓碑样式；跳转按 quoteId 精确匹配。
    // quote 存在性一次 IN 查询取齐（旧实现逐行查，200 行 = 200 次查询）。
    let mut quote_ids: Vec<String> = Vec::new();
    for row in rows.iter() {
        if let Some(meta_str) = row.meta.as_deref() {
            if let Ok(meta) = serde_json::from_str::<serde_json::Value>(meta_str) {
                if let Some(qid) = meta.get("quoteId").and_then(|v| v.as_str()) {
                    if !quote_ids.iter().any(|q| q == qid) {
                        quote_ids.push(qid.to_string());
                    }
                }
            }
        }
    }
    let mut existing_quotes = std::collections::HashSet::new();
    if !quote_ids.is_empty() {
        let placeholders = (2..2 + quote_ids.len())
            .map(|i| format!("?{i}"))
            .collect::<Vec<_>>()
            .join(", ");
        let mut args: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(friend_id.clone())];
        for qid in &quote_ids {
            args.push(Box::new(qid.clone()));
        }
        let params_ref: Vec<&dyn rusqlite::ToSql> = args.iter().map(|b| b.as_ref()).collect();
        if let Ok(mut stmt) = conn.prepare(&format!(
            "SELECT id FROM messages WHERE friend_id = ?1 AND deleted_at IS NULL AND id IN ({placeholders})"
        )) {
            if let Ok(found) = stmt.query_map(params_ref.as_slice(), |r| r.get::<_, String>(0)) {
                for id in found.flatten() {
                    existing_quotes.insert(id);
                }
            }
        }
    }
    for row in rows.iter_mut() {
        let Some(meta_str) = row.meta.as_deref() else {
            continue;
        };
        let Ok(mut meta) = serde_json::from_str::<serde_json::Value>(meta_str) else {
            continue;
        };
        let Some(quote_id) = meta
            .get("quoteId")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
        else {
            continue;
        };
        if !existing_quotes.contains(&quote_id) {
            if let Some(obj) = meta.as_object_mut() {
                obj.insert("quoteDeleted".into(), json!(true));
                row.meta = Some(meta.to_string());
            }
        }
    }
    // 1.0.12：list_chat_messages 为 DESC 分页序（新→旧），出桥前翻转为时间正序，
    // 前端按数组序渲染时新回复恒在底部（真机实锤：新回复出现在列表最上方）。
    rows.reverse();
    Ok(rows)
}

#[tauri::command]
pub fn chat_delete_message(
    state: State<'_, AppState>,
    friend_id: String,
    id: String,
) -> Result<bool, String> {
    let db = crate::state::lock_recover(&state.db);
    soft_delete_chat_message(db.conn(), &friend_id, &id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn chat_send(
    app: AppHandle,
    state: State<'_, AppState>,
    input: ChatSendInput,
) -> Result<(), String> {
    let friend_id = input.friend_id.clone();
    // M5 修复轮 P0-4：同锁原子占位（前端另有 busy 守卫，双守卫）。
    if !reserve_slot(state.inner(), &friend_id) {
        return Err("该朋友正在生成中，请先停止或等待完成".to_string());
    }
    let content = input.content.trim().to_string();
    if content.is_empty() {
        release_slot(state.inner(), &friend_id);
        return Err("消息内容为空".to_string());
    }
    // 后端兜底上限（前端单条 2000 字）：防异常调用把 MB 级正文写库/进 prompt。
    if content.chars().count() > 10_000 {
        release_slot(state.inner(), &friend_id);
        return Err("单条消息过长（上限 10000 字）".to_string());
    }

    let prepared = match prepare(
        state.inner(),
        &friend_id,
        &content,
        input.quote_content.as_deref(),
        input.quote_id.as_deref(),
        input.quote_author.as_deref(),
        true,
        None,
    ) {
        Ok(p) => p,
        Err(e) => {
            release_slot(state.inner(), &friend_id);
            return Err(e);
        }
    };
    let mut prepared = prepared;
    fill_api_key(state.inner(), &prepared.provider_id, &mut prepared.params);

    let group_id = new_id();
    start_generation(app, state.inner(), prepared, group_id);
    Ok(())
}

#[tauri::command]
pub fn chat_stop(state: State<'_, AppState>, friend_id: String) -> Result<(), String> {
    let job = {
        let jobs = crate::state::lock_recover(&state.jobs);
        jobs.get(&friend_id)
            .map(|j| (j.cancelled.clone(), j.inner.abort()))
    };
    if let Some((cancelled, ())) = job {
        cancelled.store(true, Ordering::SeqCst);
        Ok(())
    } else {
        Err("当前没有进行中的生成".to_string())
    }
}

#[tauri::command]
pub fn chat_retry(
    app: AppHandle,
    state: State<'_, AppState>,
    friend_id: String,
    reply_group_id: String,
) -> Result<(), String> {
    // M5 修复轮 P0-4：同锁原子占位（前端另有 busy 守卫，双守卫）。
    if !reserve_slot(state.inner(), &friend_id) {
        return Err("该朋友正在生成中，请先停止或等待完成".to_string());
    }
    // 先取组内最早的失败回复时间，据此找它对应的用户消息，再清理组。
    // M5 修复轮 P0-3：list_chat_messages 返回按时间倒序（新→旧），直接取第一条 user
    // 即「该回复之前最近的用户消息」；旧实现 .rev() 后取到窗口最旧的 user。
    // D 组边界审计：占位后所有失败路径必须释放槽位——旧实现下方三处 `?`
    // 直接返回，幽灵占位让该朋友此后永远发不出消息（直到重启）。整段收进
    // 闭包统一处理 Err，杜绝漏放。
    let retry_target = (|| -> Result<_, String> {
        let db = crate::state::lock_recover(&state.db);
        let conn = db.conn();
        let group =
            list_reply_group(conn, &friend_id, &reply_group_id).map_err(|e| e.to_string())?;
        if group.is_empty() {
            return Err("回复已不存在".to_string());
        }
        let first_ts = group[0].created_at;
        // 复合游标：同毫秒用户消息不被 created_at < first_ts 漏掉。
        let user = list_chat_messages(conn, &friend_id, 30, Some(first_ts), Some(group[0].row_id))
            .map_err(|e| e.to_string())?
            .into_iter()
            .find(|r| r.role == "user")
            .ok_or_else(|| "找不到对应的消息，无法重试".to_string())?;
        // M5 修复轮 P0-3：引用随原消息 meta.quote 落库，重试时恢复（旧实现丢引用）。
        // M9③：兼容旧纯字符串格式与新 {quote,quoteId,quoteRole} 结构。
        let meta_val = user
            .meta
            .as_deref()
            .and_then(|m| serde_json::from_str::<serde_json::Value>(m).ok());
        let quote = meta_val.as_ref().and_then(|v| {
            v.get("quote")
                .and_then(|q| q.as_str())
                .map(|s| s.to_string())
        });
        let quote_id = meta_val.as_ref().and_then(|v| {
            v.get("quoteId")
                .and_then(|q| q.as_str())
                .map(|s| s.to_string())
        });
        let quote_author = meta_val.as_ref().and_then(|v| {
            v.get("quoteRole")
                .and_then(|q| q.as_str())
                .map(|s| s.to_string())
        });
        delete_reply_group(conn, &friend_id, &reply_group_id).map_err(|e| e.to_string())?;
        Ok((user.id, user.content, quote, quote_id, quote_author))
    })();
    let (user_message_id, content, quote, quote_id, quote_author) = match retry_target {
        Ok(v) => v,
        Err(e) => {
            release_slot(state.inner(), &friend_id);
            return Err(e);
        }
    };

    let mut prepared = match prepare(
        state.inner(),
        &friend_id,
        &content,
        quote.as_deref(),
        quote_id.as_deref(),
        quote_author.as_deref(),
        false,
        Some(&user_message_id),
    ) {
        Ok(p) => p,
        Err(e) => {
            release_slot(state.inner(), &friend_id);
            return Err(e);
        }
    };
    // M5 修复轮 P0-3：history 已含本条用户消息（未删），引擎侧会再 push 一次本条正文，
    // 这里从 history 移除最后一条同文 user 行，避免重复注入。
    if let Some(pos) = prepared.params.history.iter().rposition(|m| {
        m.get("role").and_then(|r| r.as_str()) == Some("user")
            && m.get("content").and_then(|c| c.as_str()) == Some(content.as_str())
    }) {
        prepared.params.history.remove(pos);
    }
    fill_api_key(state.inner(), &prepared.provider_id, &mut prepared.params);

    let group_id = reply_group_id;
    start_generation(app, state.inner(), prepared, group_id);
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompressResult {
    pub merged: i64,
    pub pruned: i64,
    pub promoted: i64,
    pub summaries_before: i64,
    pub summaries_after: i64,
}

/// V3A-1 立即压缩：触发 NMAFC 梦境整理（区间合并/语义合并/晋升/清理），
/// 减少注入的摘要与记忆条目；不删任何消息原文。
/// M3 审计⑫：与生成同持全局生成锁，避免与流式生成并发触碰共享 Memory 状态。
#[tauri::command]
pub async fn chat_compress(
    state: State<'_, AppState>,
    friend_id: String,
) -> Result<CompressResult, String> {
    let _gen_guard = state.gen_lock.lock().await;
    let report = state.engine.memory.dream_report(&friend_id);
    Ok(CompressResult {
        merged: report.merged,
        pruned: report.pruned,
        promoted: report.promoted,
        summaries_before: report.summaries_before,
        summaries_after: report.summaries_after,
    })
}

/// 启动生成：内层任务跑引擎管线，外层任务转发流事件、落库分条消息、发 finished。
/// M5 修复轮 P0-4：单朋友单生成的原子占位——check 与登记在同一把锁内完成，
/// 杜绝「检查通过后、登记前」的竞态窗口（旧实现两段锁之间可双发）。
/// 返回 false 表示该朋友已在生成中。start_generation 随后会覆盖占位为真实任务。
fn reserve_slot(state: &AppState, friend_id: &str) -> bool {
    let mut jobs = crate::state::lock_recover(&state.jobs);
    if jobs.contains_key(friend_id) {
        return false;
    }
    jobs.insert(
        friend_id.to_string(),
        ChatJob {
            inner: tauri::async_runtime::spawn(async {}),
            cancelled: Arc::new(AtomicBool::new(false)),
        },
    );
    true
}

/// M5 修复轮 P0-4：预备失败时释放占位，避免幽灵占用挡住后续发送。
fn release_slot(state: &AppState, friend_id: &str) {
    crate::state::lock_recover(&state.jobs).remove(friend_id);
}

/// 取消全部在途生成（清空/导入前调用）：标记 cancelled + abort 引擎任务。
/// 调用方随后应等待 gen_lock，确保引擎管线真正停下再动数据。
pub(crate) fn cancel_all_jobs(state: &AppState) {
    let jobs = crate::state::lock_recover(&state.jobs);
    for job in jobs.values() {
        job.cancelled.store(true, Ordering::SeqCst);
        job.inner.abort();
    }
}

/// 取消单个朋友的在途生成（删朋友前调用）。
pub(crate) fn cancel_job(state: &AppState, friend_id: &str) {
    let jobs = crate::state::lock_recover(&state.jobs);
    if let Some(job) = jobs.get(friend_id) {
        job.cancelled.store(true, Ordering::SeqCst);
        job.inner.abort();
    }
}

fn start_generation(app: AppHandle, state: &AppState, prepared: Prepared, group_id: String) {
    let friend_id = prepared.params.friend_id.clone();
    let model_name = prepared.model_name.clone();
    let conversation_id = prepared.conversation_id.clone();

    let (tx, mut rx) = stream_channel();
    let cancelled = Arc::new(AtomicBool::new(false));
    let partial: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
    let result_slot: Arc<Mutex<Option<Result<String, String>>>> = Arc::new(Mutex::new(None));

    let engine = state.engine.clone();
    let params = prepared.params;
    let result_slot_inner = result_slot.clone();
    // M2 审计④：全局生成锁——引擎的 Memory/Emotion「当前角色」是共享状态，
    // 两个朋友同时生成会串话；持锁把生成管线串行化（记忆/情感互不串联）。
    let gen_lock = state.gen_lock.clone();
    let inner = tauri::async_runtime::spawn(async move {
        let _gen_guard = gen_lock.lock().await;
        let result = engine.send_stream(params, tx).await;
        *crate::state::lock_recover(&result_slot_inner) = Some(result);
    });

    crate::state::lock_recover(&state.jobs).insert(
        friend_id.clone(),
        ChatJob {
            inner,
            cancelled: cancelled.clone(),
        },
    );

    let db = state.db.clone();
    let epoch_at_start = state.data_epoch.load(Ordering::SeqCst);
    let data_epoch = state.data_epoch.clone();
    let engine2 = state.engine.clone();
    let jobs = state.jobs.clone();
    let app2 = app.clone();
    let friend2 = friend_id.clone();
    let group2 = group_id.clone();
    let cancelled2 = cancelled.clone();
    let partial2 = partial.clone();
    let result_slot2 = result_slot.clone();

    tauri::async_runtime::spawn(async move {
        let mut accumulated = String::new();
        // M5 修复轮 P0-2：分条回复逐片收集（replace=true 的每一片都保留）。
        let reply_parts2: std::sync::Arc<std::sync::Mutex<Vec<String>>> =
            std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let mut usage: Option<xuyu_engine::engine::router::TokenUsage> = None;
        // M2 审计⑥：LLM 摘要调用回执（用量计入汇总；未返回用量也要记账明示）。
        let mut summary_called = false;
        let mut summary_usage: Option<xuyu_engine::engine::router::TokenUsage> = None;
        // 思考过程累积（M2 审计⑩：落库供回看）。
        let mut reasoning_acc = String::new();
        let mut reasoning_truncated = false;

        while let Some(event) = rx.recv().await {
            if let Some(summary_call) = event.summary_call {
                summary_called = true;
                summary_usage = summary_call.usage;
            }
            if let Some(reasoning) = event.reasoning.as_deref() {
                if reasoning_acc.len() < 512 * 1024 {
                    reasoning_acc.push_str(reasoning);
                } else {
                    reasoning_truncated = true;
                }
            }
            // 维护本地累积（停止时留下的部分）
            if !event.content.is_empty() && event.replace != Some(true) {
                accumulated.push_str(&event.content);
                crate::state::lock_recover(&partial2).push_str(&event.content);
            }
            // M5 修复轮 P0-2：分条回复逐片 replace=true——全部片收集后落库，
            // 不得只留最后一片；单片 replace 视为整段修正（parts 仅一项）。
            if event.replace == Some(true) && !event.content.is_empty() {
                crate::state::lock_recover(&reply_parts2).push(event.content.clone());
            }
            if event.usage.is_some() {
                usage = event.usage.clone();
            }
            let payload = json!({
                "friendId": friend2,
                "chunkId": event.chunk_id,
                "content": event.content,
                "index": event.index,
                "total": event.total,
                "isLast": event.is_last,
                "replace": event.replace,
                "usage": event.usage,
                "reasoning": event.reasoning,
                "firstToken": event.first_token,
                "retry": event.retry,
            });
            let _ = app2.emit("chat://stream", payload);
        }

        // 数据纪元已变（清空/导入）或朋友已被删除：放弃落库，防旧回复复活已删数据。
        let stale = data_epoch.load(Ordering::SeqCst) != epoch_at_start || {
            let db_guard = crate::state::lock_recover(&db);
            db_guard
                .conn()
                .query_row(
                    "SELECT count(*) FROM friends WHERE id = ?1 AND deleted_at IS NULL",
                    [&friend2],
                    |r| r.get::<_, i64>(0),
                )
                .unwrap_or(0)
                == 0
        };
        if stale {
            let payload = json!({
                "friendId": friend2,
                "status": "stopped",
                "errorKind": null,
                "errorDetail": null,
                "rows": [],
            });
            let _ = app2.emit("chat://finished", payload);
            crate::state::lock_recover(&jobs).remove(&friend_id);
            return;
        }
        // 引擎已收尾（或被中止）：取结果并落库分条消息。
        let result = crate::state::lock_recover(&result_slot2).take();
        // M9④：本轮真实记忆注入量落库——引擎组 prompt 时按实际注入计，
        // take 后清除防旧值冒充；本轮未组 prompt（模板/跳过/早期中止）记真实 0。
        {
            // 不在此写死钳制：record_inject_tokens 按三层预算+摘要上限（默认 600+200）口径钳。
            let injected = engine2
                .take_last_inject_tokens(&friend2)
                .map(|n| n as i64)
                .unwrap_or(0);
            {
                let db_guard = crate::state::lock_recover(&db);
                let _ = xuyu_engine::db::m9_ops::record_inject_tokens(
                    db_guard.conn(),
                    &friend2,
                    injected,
                );
            }
        }
        let was_cancelled = cancelled2.load(Ordering::SeqCst);
        // M5 修复轮 P0-2：优先落库全部分片（分条回复逐片保留，引擎已按 split_message 切好），
        // 其次对整段累积文本按同口径切分。
        let (text, bubbles): (String, Vec<String>) = {
            let parts = crate::state::lock_recover(&reply_parts2).clone();
            if !parts.is_empty() {
                (parts.join("\n"), parts)
            } else {
                let partial_text = crate::state::lock_recover(&partial2).clone();
                let t = if partial_text.is_empty() {
                    accumulated.clone()
                } else {
                    partial_text
                };
                let b = if t.trim().is_empty() {
                    Vec::new()
                } else {
                    split_message(&t)
                };
                (t, b)
            }
        };

        let (status, error_kind, error_detail): (&str, Option<String>, Option<String>) =
            match &result {
                Some(Ok(_)) if was_cancelled => ("stopped", None, None),
                Some(Ok(_)) => ("done", None, None),
                Some(Err(_)) if was_cancelled => ("stopped", None, None),
                Some(Err(err)) => (
                    "failed",
                    Some(classify_error(err).to_string()),
                    Some(err.clone()),
                ),
                None if was_cancelled => ("stopped", None, None),
                None => (
                    "failed",
                    Some("unknown".to_string()),
                    Some("生成任务异常结束".to_string()),
                ),
            };

        let (rows_written, write_error) = write_reply_rows(
            &db,
            &friend2,
            &conversation_id,
            &group2,
            &bubbles,
            status,
            usage.as_ref(),
            &model_name,
            error_kind.as_deref(),
            error_detail.as_deref(),
        );
        // 全部写行失败时不得报 done（旧实现静默吞插入失败仍报成功）。
        let (status, error_kind, error_detail) = if rows_written.is_empty() && status == "done" {
            (
                "failed",
                Some("storage".to_string()),
                Some(write_error.unwrap_or_else(|| "回复保存失败".to_string())),
            )
        } else {
            (status, error_kind, error_detail)
        };

        // M2 审计⑩：思考过程落库回看——写入组末行 meta.thinking。
        if reasoning_truncated {
            reasoning_acc.push_str("\n\n（思考过程过长，已截断保存）");
        }
        if !reasoning_acc.is_empty() {
            if let Some(last) = rows_written.last() {
                let last_id = last.id.clone();
                let db_guard = crate::state::lock_recover(&db);
                let _ = db_guard.conn().execute(
                    "UPDATE messages SET meta = json_set(COALESCE(meta, '{}'), '$.thinking', ?2) WHERE id = ?1",
                    rusqlite::params![last_id, reasoning_acc],
                );
            }
        }

        // P01 会话摘要与未读：回复写行后更新会话列表摘要；完成的回复未读 +1
        // （打开会话即由前端 mark_read 清零）。
        if !rows_written.is_empty() {
            let preview: String = text.chars().take(30).collect();
            let db_guard = crate::state::lock_recover(&db);
            let _ = xuyu_engine::db::social_ops::conversation_touch(
                db_guard.conn(),
                &friend2,
                "assistant",
                &preview,
                status,
                now_ms(),
                status == "done",
            );
        }

        // M2 审计⑥：LLM 摘要调用记账行（role='system' + meta.kind=summary，不进聊天列表、
        // 只进用量汇总；messages 表 role CHECK 只允许 user/assistant/system）。
        // 朋友在收尾期间被删时不写记账行防复活（与 write_reply_rows 复检同口径）。
        let friend_alive = {
            let db_guard = crate::state::lock_recover(&db);
            db_guard
                .conn()
                .query_row(
                    "SELECT count(*) FROM friends WHERE id = ?1 AND deleted_at IS NULL",
                    [&friend2],
                    |r| r.get::<_, i64>(0),
                )
                .unwrap_or(0)
                > 0
        };
        if summary_called && friend_alive {
            let sid = new_id();
            let (u_in, u_out, u_total, u_src) = match &summary_usage {
                Some(u) => (
                    Some(u.prompt_tokens as i64),
                    Some(u.completion_tokens as i64),
                    Some(u.total_tokens as i64),
                    Some("api"),
                ),
                None => (None, None, None, None),
            };
            let row = NewChatMessage {
                id: &sid,
                friend_id: &friend2,
                conversation_id: &conversation_id,
                role: "system",
                content: "LLM 摘要调用",
                status: "done",
                reply_group_id: None,
                usage_input: u_in,
                usage_output: u_out,
                usage_total: u_total,
                usage_source: u_src,
                model: Some(&model_name),
                meta: Some("{\"kind\":\"summary\"}"),
                created_at: now_ms(),
            };
            let db_guard = crate::state::lock_recover(&db);
            let _ = insert_chat_message(db_guard.conn(), &row);
        }

        let payload = json!({
            "friendId": friend2,
            "status": status,
            "errorKind": error_kind,
            "errorDetail": error_detail,
            "rows": rows_written,
        });
        let _ = app2.emit("chat://finished", payload);

        // 清理任务登记，允许下一轮发送。
        crate::state::lock_recover(&jobs).remove(&friend_id);
    });
}

/// 分条写行（humanizer::split_message 每 1-2 句一条）；usage 挂组内最后一条。
#[allow(clippy::too_many_arguments)]
fn write_reply_rows(
    db: &Arc<Mutex<xuyu_engine::db::Database>>,
    friend_id: &str,
    conversation_id: &str,
    group_id: &str,
    bubbles_in: &[String],
    status: &str,
    usage: Option<&xuyu_engine::engine::router::TokenUsage>,
    model: &str,
    error_kind: Option<&str>,
    error_detail: Option<&str>,
) -> (Vec<ChatMessageRow>, Option<String>) {
    // M5 修复轮 P0-2：气泡由调用方预切（引擎分条逐片直传，不再二次切分）。
    let mut bubbles: Vec<String> = bubbles_in
        .iter()
        .filter(|b| !b.trim().is_empty())
        .cloned()
        .collect();
    if bubbles.is_empty() && status == "failed" {
        bubbles.push(String::new());
    }

    let db = crate::state::lock_recover(&db);
    let conn = db.conn();
    // 整组同事务：中途失败整体回滚，不留半组气泡。
    if let Err(e) = conn.execute("BEGIN IMMEDIATE", []) {
        return (Vec::new(), Some(e.to_string()));
    }
    // D 组并发审计：外层 stale 检查与此处落库之间朋友可能刚被删除，
    // 事务内复检，防回复写回已删朋友（复活消息/会话摘要）。
    let friend_alive: i64 = conn
        .query_row(
            "SELECT count(*) FROM friends WHERE id = ?1 AND deleted_at IS NULL",
            [friend_id],
            |r| r.get(0),
        )
        .unwrap_or(0);
    if friend_alive == 0 {
        let _ = conn.execute("ROLLBACK", []);
        return (Vec::new(), Some("朋友已删除，回复未落库".to_string()));
    }
    let now = now_ms();
    let mut written = Vec::new();
    let mut write_error: Option<String> = None;
    let total = bubbles.len();
    for (index, bubble) in bubbles.iter().enumerate() {
        let is_last = index + 1 == total;
        // M5 修复轮 P1-14：缓存命中量随 meta 落库（真实解析值，服务商未返回不写）。
        let mut meta_obj = serde_json::Map::new();
        if is_last && error_kind.is_some() {
            meta_obj.insert("errorKind".into(), json!(error_kind));
            meta_obj.insert("errorDetail".into(), json!(error_detail));
        }
        if is_last {
            if let Some(cached) = usage.and_then(|u| u.cached_tokens) {
                meta_obj.insert("cachedTokens".into(), json!(cached));
            }
        }
        let meta = if meta_obj.is_empty() {
            None
        } else {
            Some(serde_json::Value::Object(meta_obj).to_string())
        };
        // usage 只挂组内最后一条；服务商未返回 → 落空（不估算）。
        let (usage_input, usage_output, usage_total, usage_source) = if is_last {
            match usage {
                Some(u) => (
                    Some(u.prompt_tokens as i64),
                    Some(u.completion_tokens as i64),
                    Some(u.total_tokens as i64),
                    Some("api"),
                ),
                None => (None, None, None, None),
            }
        } else {
            (None, None, None, None)
        };
        let id = new_id();
        let row = NewChatMessage {
            id: &id,
            friend_id,
            conversation_id,
            role: "assistant",
            content: bubble,
            status,
            reply_group_id: Some(group_id),
            usage_input,
            usage_output,
            usage_total,
            usage_source,
            model: if is_last { Some(model) } else { None },
            meta: meta.as_deref(),
            created_at: now + index as i64,
        };
        match insert_chat_message(conn, &row) {
            Ok(()) => match get_chat_message(conn, friend_id, &id) {
                Ok(Some(saved)) => written.push(saved),
                Ok(None) => {
                    write_error = Some("回复写入后读取失败".to_string());
                    break;
                }
                Err(e) => {
                    write_error = Some(e.to_string());
                    break;
                }
            },
            Err(e) => {
                write_error = Some(e.to_string());
                break;
            }
        }
    }
    if write_error.is_some() {
        let _ = conn.execute("ROLLBACK", []);
        return (Vec::new(), write_error);
    }
    if let Err(e) = conn.execute("COMMIT", []) {
        let _ = conn.execute("ROLLBACK", []);
        return (Vec::new(), Some(e.to_string()));
    }
    (written, None)
}

// ---------------------------------------------------------------------------
// 测试（M1-F 验收②：usage 真实落库 / 服务商未返回用量落空；本地 mock 服务商）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    /// M9④ 回归：注入量落库值逐轮更新（旧循环自证永不更新）、真实 0 不回落估算。
    #[test]
    fn memory_usage_tokens_tracks_recorded_value_including_zero() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = xuyu_engine::db::Database::open_in_memory().unwrap();
        db.migrate(dir.path()).unwrap();
        let conn = db.conn();
        conn.execute(
            "INSERT INTO friends (id, name, persona, schedule, tags, created_at, updated_at)
             VALUES ('f1', '小明', '{}', '{}', '[]', 1, 1)",
            [],
        )
        .unwrap();
        // 有锚点条目时兜底估算 >0；落库后必须以落库真实值为准。
        xuyu_engine::db::m9_ops::add_anchor(conn, "f1", "生日是三月五日喜欢雨天").unwrap();
        assert!(
            super::memory_usage_tokens(conn, "f1") > 0,
            "未发送过走条目估算兜底"
        );
        xuyu_engine::db::m9_ops::record_inject_tokens(conn, "f1", 420).unwrap();
        assert_eq!(super::memory_usage_tokens(conn, "f1"), 420);
        xuyu_engine::db::m9_ops::record_inject_tokens(conn, "f1", 37).unwrap();
        assert_eq!(
            super::memory_usage_tokens(conn, "f1"),
            37,
            "新一轮真实值必须覆盖旧值"
        );
        xuyu_engine::db::m9_ops::record_inject_tokens(conn, "f1", 0).unwrap();
        assert_eq!(
            super::memory_usage_tokens(conn, "f1"),
            0,
            "真实 0 不得回落条目估算"
        );
        // 注入记忆关：即使有上轮落库值，用量同步为 0；再开恢复落库值。
        xuyu_engine::db::m9_ops::record_inject_tokens(conn, "f1", 420).unwrap();
        xuyu_engine::db::ops::set_setting(conn, "memory.inject.f1", "0", 1).unwrap();
        assert_eq!(
            super::memory_usage_tokens(conn, "f1"),
            0,
            "关注入用量必须为 0"
        );
        xuyu_engine::db::ops::set_setting(conn, "memory.inject.f1", "1", 1).unwrap();
        assert_eq!(super::memory_usage_tokens(conn, "f1"), 420);
    }

    /// 1.0.21 子任务D：最近轮数全局可调（chat.recent_rounds 默认 15 轮=30 条，
    /// 朋友级 carryTurns 优先）；摘要上限可调进注入量钳制分母
    /// （memory.summary_token_budget 默认 200，调大分母随之变大）。
    #[test]
    fn recent_rounds_global_and_summary_cap_adjustable() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = xuyu_engine::db::Database::open_in_memory().unwrap();
        db.migrate(dir.path()).unwrap();
        let conn = db.conn();
        let plain = super::parse_persona("{}");
        assert_eq!(super::history_message_limit(conn, &plain), 30, "默认 15 轮×2");
        xuyu_engine::db::ops::set_setting(conn, "chat.recent_rounds", "10", 1).unwrap();
        assert_eq!(super::history_message_limit(conn, &plain), 20, "全局 10 轮×2");
        xuyu_engine::db::ops::set_setting(conn, "chat.recent_rounds", "999", 1).unwrap();
        assert_eq!(super::history_message_limit(conn, &plain), 200, "全局钳制 100 轮×2");
        let friend = super::parse_persona(r#"{"sampling":{"carryTurns":5}}"#);
        assert_eq!(
            super::history_message_limit(conn, &friend),
            10,
            "朋友级 carryTurns 优先于全局"
        );

        conn.execute(
            "INSERT INTO friends (id, name, persona, schedule, tags, created_at, updated_at)
             VALUES ('f1', '小明', '{}', '{}', '[]', 1, 1)",
            [],
        )
        .unwrap();
        // 默认分母 600+200=800：落库 9999 被钳到 800。
        xuyu_engine::db::m9_ops::record_inject_tokens(conn, "f1", 9999).unwrap();
        assert_eq!(super::memory_usage_tokens(conn, "f1"), 800);
        // 摘要上限调到 500：分母 600+500=1100，钳制随之放宽。
        xuyu_engine::db::ops::set_setting(conn, "memory.summary_token_budget", "500", 1).unwrap();
        xuyu_engine::db::m9_ops::record_inject_tokens(conn, "f1", 9999).unwrap();
        assert_eq!(super::memory_usage_tokens(conn, "f1"), 1100);
        // 摘要上限 0（不注入摘要）：分母只剩三层 600。
        xuyu_engine::db::ops::set_setting(conn, "memory.summary_token_budget", "0", 1).unwrap();
        xuyu_engine::db::m9_ops::record_inject_tokens(conn, "f1", 9999).unwrap();
        assert_eq!(super::memory_usage_tokens(conn, "f1"), 600);
    }

    /// 压测 B7 回归：历史 Token 硬上限——200 条 600 字长消息只留最近
    /// 约 8000 Token，单条超长截断保底。
    #[test]
    fn history_token_budget_caps_long_history() {
        fn row(i: i64, chars: usize) -> super::ChatMessageRow {
            super::ChatMessageRow {
                id: format!("m{i}"),
                friend_id: "f1".into(),
                conversation_id: "c1".into(),
                role: "user".into(),
                content: "长".repeat(chars),
                content_type: "text".into(),
                status: "done".into(),
                reply_group_id: None,
                usage_input: None,
                usage_output: None,
                usage_total: None,
                usage_source: None,
                model: None,
                meta: None,
                created_at: i,
                row_id: i,
            }
        }
        // 倒序 200 条 × 600 字：旧实现全量组装约 12 万 Token。
        let rows: Vec<_> = (0..200).rev().map(|i| row(i, 600)).collect();
        let kept = super::trim_history_to_token_budget(rows);
        let total: i64 = kept
            .iter()
            .map(|r| super::est_tokens(&r.content) + 4)
            .sum();
        assert!(total <= super::HISTORY_TOKEN_BUDGET, "历史 {total} 超硬上限");
        assert_eq!(kept[0].id, "m199", "保留最近一条");
        assert!(kept.len() < 20, "长历史应被截断: {}", kept.len());
        // 典型短历史不受影响。
        let rows: Vec<_> = (0..30).rev().map(|i| row(i, 30)).collect();
        assert_eq!(super::trim_history_to_token_budget(rows).len(), 30);
        // 单条超长：截断到上限内且不丢。
        let kept = super::trim_history_to_token_budget(vec![row(1, 20_000)]);
        assert_eq!(kept.len(), 1);
        assert!(kept[0].content.chars().count() <= super::HISTORY_TOKEN_BUDGET as usize);
    }

    // ---- M2 审计②：聊天发送路径复检 base_url（回归）----
    #[test]
    fn prepare_rejects_public_http_base_url() {
        let temp = tempfile::tempdir().expect("tempdir");
        let state = seed_with_persona(
            temp.path(),
            "http://api.openai.com/v1",
            r#"{"mode":"structured","fields":{"description":"测试人设"}}"#,
        );
        let err = prepare(&state, FRIEND, "你好", None, None, None, true, None)
            .err()
            .expect("公网 http 必须拒绝，防止 Key 明文发出");
        assert!(
            err.contains("不安全") || err.contains("https"),
            "错误文案应说明原因: {err}"
        );
    }

    #[test]
    fn prepare_rejects_private_http_without_opt_in() {
        let temp = tempfile::tempdir().expect("tempdir");
        let state = seed_with_persona(
            temp.path(),
            "http://192.168.1.5:11434/v1",
            r#"{"mode":"structured","fields":{"description":"测试人设"}}"#,
        );
        // seed 默认已勾选 allowPrivateHttp；把 meta 改回未勾选验证拦截。
        {
            let db = crate::state::lock_recover(&state.db);
            let conn = db.conn();
            let mut provider = xuyu_engine::db::ops::get_provider(conn, PROVIDER)
                .expect("get provider")
                .expect("provider exists");
            provider.meta = "{}".to_string();
            xuyu_engine::db::ops::update_provider(conn, &provider).expect("update meta");
        }
        let err = prepare(&state, FRIEND, "你好", None, None, None, true, None)
            .err()
            .expect("私网 http 未勾选必须拒绝");
        assert!(
            err.contains("局域网") || err.contains("明文"),
            "错误文案应说明原因: {err}"
        );
    }

    // ---- M2 审计④：并发生成不串话（全局生成锁，回归）----
    #[test]
    fn concurrent_generations_do_not_cross_memory() {
        use xuyu_engine::engine::chat_engine::stream_channel;

        const FRIEND_A: &str = "friend-a";
        const FRIEND_B: &str = "friend-b";

        let temp = tempfile::tempdir().expect("tempdir");
        let rt = tokio::runtime::Runtime::new().expect("tokio rt");

        // 两位朋友各配一个 mock 服务商（不同回复文本），交错生成。
        let state = {
            let listener_a = rt
                .block_on(tokio::net::TcpListener::bind("127.0.0.1:0"))
                .expect("bind a");
            let listener_b = rt
                .block_on(tokio::net::TcpListener::bind("127.0.0.1:0"))
                .expect("bind b");
            let addr_a = listener_a.local_addr().expect("addr a");
            let addr_b = listener_b.local_addr().expect("addr b");
            for (listener, reply) in [
                (listener_a, "这是A的回复内容"),
                (listener_b, "这是B的回复内容"),
            ] {
                rt.spawn(async move {
                    use tokio::io::{AsyncReadExt, AsyncWriteExt};
                    loop {
                        let Ok((mut socket, _)) = listener.accept().await else {
                            break;
                        };
                        let mut request = vec![0u8; 16384];
                        let _ = socket.read(&mut request).await;
                        let body = format!(
                            "data: {{\"choices\":[{{\"delta\":{{\"content\":\"{reply}\"}}}}]}}\n\ndata: [DONE]\n\n"
                        );
                        let response = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = socket.write_all(response.as_bytes()).await;
                    }
                });
            }

            let state = seed_with_persona(
                temp.path(),
                &format!("http://{addr_a}/v1"),
                r#"{"mode":"structured","fields":{"description":"A的人设"}}"#,
            );
            {
                let db = crate::state::lock_recover(&state.db);
                let conn = db.conn();
                let now = now_ms();
                insert_provider(
                    conn,
                    &Provider {
                        id: "prov-2".to_string(),
                        name: "Mock 服务商 B".to_string(),
                        preset_id: None,
                        base_url: format!("http://{addr_b}/v1"),
                        key_ref: None,
                        model: Some("mock-model".to_string()),
                        context_window: Some(128000),
                        enabled: true,
                        sort_order: 1,
                        meta: "{\"allowPrivateHttp\": true}".to_string(),
                        created_at: now,
                        updated_at: now,
                    },
                )
                .expect("insert provider b");
                for (fid, provider_id, persona_text) in [
                    (FRIEND_A, PROVIDER, "A的人设"),
                    (FRIEND_B, "prov-2", "B的人设"),
                ] {
                    insert_friend_full(
                        conn,
                        &FriendFull {
                            id: fid.to_string(),
                            name: format!("朋友{fid}"),
                            remark: None,
                            avatar_path: None,
                            cover_path: None,
                            signature: None,
                            gender: None,
                            age: None,
                            birthday: None,
                            region: None,
                            tags: "[]".to_string(),
                            group_name: None,
                            persona: format!(
                                r#"{{"mode":"structured","fields":{{"description":"{persona_text}"}}}}"#
                            ),
                            schedule: "{}".to_string(),
                            model_binding: Some(
                                serde_json::json!({ "providerId": provider_id, "model": "mock-model", "contextWindow": 128000 })
                                    .to_string(),
                            ),
                            is_pinned: false,
                            is_muted: false,
                            sort_order: 0,
                            created_at: now,
                            updated_at: now,
                        },
                    )
                    .expect("insert friend");
                }
            }
            state
        };

        rt.block_on(async {
            let params_for = |friend_id: &str, base_url: &str, content: &str, message_id: &str| {
                xuyu_engine::engine::chat_engine::SendParams {
                    content: content.to_string(),
                    friend_id: friend_id.to_string(),
                    message_id: message_id.to_string(),
                    history: vec![],
                    persona: Some("人设约束".to_string()),
                    prompt_pack_block: None,
                    resting_hint: None,
                    system_prompt_override: None,
                    lorebook_context: None,
                    provider: Some("mock".to_string()),
                    model: Some("mock-model".to_string()),
                    api_key: None,
                    base_url: Some(base_url.to_string()),
                    allow_private_http: true,
                    quote_content: None,
                    user_name: None,
                    max_tokens: Some(256),
                    summary_mode: "local".to_string(),
                    humanize: false,
                    memory_inject: true,
                    memory_token_budget: 600,
                    summary_token_budget: 200,
                    sampling_overrides: None,
                }
            };
            let base_of = |pid: &str| -> String {
                let db = crate::state::lock_recover(&state.db);
                let row = xuyu_engine::db::ops::get_provider(db.conn(), pid)
                    .expect("get provider")
                    .expect("provider exists");
                row.base_url
            };
            let listener_a_url = base_of(PROVIDER);
            let listener_b_url = base_of("prov-2");

            let params_a = params_for(FRIEND_A, &listener_a_url, "我是A的消息", "m-a");
            let params_b = params_for(FRIEND_B, &listener_b_url, "我是B的消息", "m-b");

            // 交错起跑：两路生成同时排队（gen_lock 串行执行），断言记忆/情感互不串联。
            let (lock_a, engine_a) = (state.gen_lock.clone(), state.engine.clone());
            let task_a = tokio::spawn(async move {
                let _guard = lock_a.lock().await;
                let (tx, _rx) = stream_channel();
                engine_a.send_stream(params_a, tx).await
            });
            let (lock_b, engine_b) = (state.gen_lock.clone(), state.engine.clone());
            let task_b = tokio::spawn(async move {
                let _guard = lock_b.lock().await;
                let (tx, _rx) = stream_channel();
                engine_b.send_stream(params_b, tx).await
            });
            task_a.await.expect("join a").expect("gen a ok");
            task_b.await.expect("join b").expect("gen b ok");
        });

        let (raw_a, raw_b) = {
            let memory = &state.engine.memory;
            let a: Vec<String> =
                memory.mutate_session(FRIEND_A, |s| s.raw.iter().map(|m| m.c.clone()).collect());
            let b: Vec<String> =
                memory.mutate_session(FRIEND_B, |s| s.raw.iter().map(|m| m.c.clone()).collect());
            (a, b)
        };
        assert!(
            raw_a.iter().any(|t| t.contains("A")),
            "A 记忆应有自己的消息: {raw_a:?}"
        );
        assert!(
            raw_a.iter().all(|t| !t.contains('B') && !t.contains("B的")),
            "A 的记忆混入了 B 的内容: {raw_a:?}"
        );
        assert!(
            raw_b.iter().any(|t| t.contains("B")),
            "B 记忆应有自己的消息: {raw_b:?}"
        );
        assert!(
            raw_b.iter().all(|t| !t.contains('A') && !t.contains("A的")),
            "B 的记忆混入了 A 的内容: {raw_b:?}"
        );
    }

    // ---- M2 审计⑥：LLM 摘要用量计入汇总（回归）----
    #[test]
    fn summary_usage_counts_into_usage_summary() {
        let temp = tempfile::tempdir().expect("tempdir");
        let state = seed(temp.path(), "http://127.0.0.1:9");
        let db = crate::state::lock_recover(&state.db);
        let conn = db.conn();
        let conversation_id = ensure_conversation(conn, FRIEND).expect("conversation");
        // 主回复一轮（真实 usage 150）。
        insert_chat_message(
            conn,
            &NewChatMessage {
                id: "msg-1",
                friend_id: FRIEND,
                conversation_id: &conversation_id,
                role: "assistant",
                content: "回复",
                status: "done",
                reply_group_id: Some("g1"),
                usage_input: Some(100),
                usage_output: Some(50),
                usage_total: Some(150),
                usage_source: Some("api"),
                model: Some("mock-model"),
                meta: None,
                created_at: now_ms(),
            },
        )
        .expect("insert msg");
        // 摘要记账行（role='summary'，不进聊天列表）。
        insert_chat_message(
            conn,
            &NewChatMessage {
                id: "msg-sum",
                friend_id: FRIEND,
                conversation_id: &conversation_id,
                role: "system",
                content: "LLM 摘要调用",
                status: "done",
                reply_group_id: None,
                usage_input: Some(80),
                usage_output: Some(20),
                usage_total: Some(100),
                usage_source: Some("api"),
                model: Some("mock-model"),
                meta: Some("{\"kind\":\"summary\"}"),
                created_at: now_ms(),
            },
        )
        .expect("insert summary row");

        let summary = usage_summary(conn, FRIEND, None).expect("summary");
        assert_eq!(summary.total_tokens, 250, "摘要用量必须计入月汇总");
        assert_eq!(summary.input_tokens, 180);
        assert_eq!(summary.turns, 1, "摘要调用不计入回复轮数");

        let history = list_chat_messages(conn, FRIEND, 10, None, None).expect("history");
        assert!(
            history
                .iter()
                .all(|r| !r.meta.as_deref().unwrap_or("").contains("summary")),
            "摘要记账行不得出现在聊天列表"
        );
    }

    use super::*;
    use crate::state::init_state;
    use xuyu_engine::db::ops::{
        insert_friend_full, insert_provider, FriendFull, ModelBinding, Provider,
    };
    use xuyu_engine::engine::router::TokenUsage;

    const FRIEND: &str = "friend-1";
    const PROVIDER: &str = "prov-1";

    fn seed(temp: &std::path::Path, base_url: &str) -> AppState {
        seed_with_persona(
            temp,
            base_url,
            r#"{"mode":"structured","fields":{"description":"测试人设"}}"#,
        )
    }

    fn seed_with_persona(temp: &std::path::Path, base_url: &str, persona: &str) -> AppState {
        let state = init_state(temp).expect("init state");
        let now = now_ms();
        {
            let db = crate::state::lock_recover(&state.db);
            let conn = db.conn();
            insert_provider(
                conn,
                &Provider {
                    id: PROVIDER.to_string(),
                    name: "Mock 服务商".to_string(),
                    preset_id: None,
                    base_url: base_url.to_string(),
                    key_ref: None,
                    model: Some("mock-model".to_string()),
                    context_window: Some(128000),
                    enabled: true,
                    sort_order: 0,
                    // 测试 mock 服务商跑在 127.0.0.1（私网），按审计②口径显式勾选局域网明文。
                    meta: "{\"allowPrivateHttp\": true}".to_string(),
                    created_at: now,
                    updated_at: now,
                },
            )
            .expect("insert provider");
            let binding = ModelBinding {
                provider_id: PROVIDER.to_string(),
                model: Some("mock-model".to_string()),
                context_window: Some(128000),
            };
            insert_friend_full(
                conn,
                &FriendFull {
                    id: FRIEND.to_string(),
                    name: "小测".to_string(),
                    remark: None,
                    avatar_path: None,
                    cover_path: None,
                    signature: None,
                    gender: None,
                    age: None,
                    birthday: None,
                    region: None,
                    tags: "[]".to_string(),
                    group_name: None,
                    persona: persona.to_string(),
                    schedule: "{}".to_string(),
                    model_binding: Some(binding.to_json()),
                    is_pinned: false,
                    is_muted: false,
                    sort_order: 0,
                    created_at: now,
                    updated_at: now,
                },
            )
            .expect("insert friend");
        }
        state
    }

    /// 验收②前半：usage 挂组内最后一条且 usage_source='api'；未返回用量 → 全 NULL（不估算）。
    #[test]
    fn write_reply_rows_persists_usage_on_last_bubble_and_null_when_missing() {
        let temp = tempfile::tempdir().expect("tempdir");
        let state = seed(temp.path(), "http://127.0.0.1:0");
        let conversation_id;
        {
            let db = crate::state::lock_recover(&state.db);
            conversation_id = ensure_conversation(db.conn(), FRIEND).expect("conversation");
        }

        let usage = TokenUsage {
            prompt_tokens: 120,
            completion_tokens: 30,
            total_tokens: 150,
            cached_tokens: Some(60),
        };
        let (rows, _write_err) = write_reply_rows(
            &state.db,
            FRIEND,
            &conversation_id,
            "group-1",
            &split_message(
                "第一条分句。第二条分句！第三条分句。第四条分句？第五条分句。第六条分句！",
            ),
            "done",
            Some(&usage),
            "mock-model",
            None,
            None,
        );
        assert!(rows.len() >= 2, "humanizer 应拆成多条，实际 {}", rows.len());
        let last = rows.last().expect("rows not empty");
        assert_eq!(last.usage_input, Some(120));
        assert_eq!(last.usage_output, Some(30));
        assert_eq!(last.usage_total, Some(150));
        assert_eq!(last.usage_source.as_deref(), Some("api"));
        // M5 修复轮 P1-14：缓存命中量随 meta 落库（真实解析值）。
        let meta_text = last.meta.clone().unwrap_or_default();
        assert!(
            meta_text.contains("cachedTokens") && meta_text.contains("60"),
            "末条 meta 应含 cachedTokens=60，实际 {meta_text}"
        );
        for row in &rows[..rows.len() - 1] {
            assert!(row.usage_total.is_none(), "非末条不应带 usage");
        }

        // 服务商未返回用量 → 全 NULL
        let (rows2, _write_err) = write_reply_rows(
            &state.db,
            FRIEND,
            &conversation_id,
            "group-2",
            &split_message("没有用量的回复。"),
            "done",
            None,
            "mock-model",
            None,
            None,
        );
        assert!(!rows2.is_empty());
        for row in &rows2 {
            assert!(
                row.usage_input.is_none()
                    && row.usage_output.is_none()
                    && row.usage_total.is_none()
            );
            assert!(row.usage_source.is_none());
        }

        // usage_summary 只统计 usage_source='api'
        {
            let db = crate::state::lock_recover(&state.db);
            let summary = usage_summary(db.conn(), FRIEND, None).expect("summary");
            assert_eq!(summary.turns, 1);
            assert_eq!(summary.total_tokens, 150);
        }
    }

    /// M5 修复轮 P0-2：分条回复逐片 replace=true 全部落库，不得只剩最后一片。
    #[test]
    fn write_reply_rows_keeps_all_split_parts() {
        let temp = tempfile::tempdir().expect("tempdir");
        let state = seed(temp.path(), "http://127.0.0.1:0");
        let conversation_id;
        {
            let db = crate::state::lock_recover(&state.db);
            conversation_id = ensure_conversation(db.conn(), FRIEND).expect("conversation");
        }
        let parts = vec![
            "第一片回复。".to_string(),
            "第二片回复！".to_string(),
            "第三片回复？".to_string(),
        ];
        let (rows, _write_err) = write_reply_rows(
            &state.db,
            FRIEND,
            &conversation_id,
            "group-p02",
            &parts,
            "done",
            None,
            "mock-model",
            None,
            None,
        );
        assert_eq!(rows.len(), 3, "三片必须全部落库");
        assert_eq!(rows[0].content, "第一片回复。");
        assert_eq!(rows[1].content, "第二片回复！");
        assert_eq!(rows[2].content, "第三片回复？");
    }

    /// M5 修复轮 P0-3 回归：重试取目标=回复组前最近 user（非窗口最旧）、引用从 meta 恢复、
    /// 重试 history 排除原 user 消息（引擎不再重复注入）。
    #[test]
    fn retry_targets_latest_user_and_history_excludes_it() {
        let temp = tempfile::tempdir().expect("tempdir");
        let state = seed(temp.path(), "https://api.example.com");
        let conversation_id =
            ensure_conversation(crate::state::lock_recover(&state.db).conn(), FRIEND)
                .expect("conversation");

        let mk = |id: &str,
                  role: &str,
                  content: &str,
                  meta: Option<String>,
                  gid: Option<&str>,
                  ts: i64| {
            let db = crate::state::lock_recover(&state.db);
            insert_chat_message(
                db.conn(),
                &NewChatMessage {
                    id,
                    friend_id: FRIEND,
                    conversation_id: &conversation_id,
                    role,
                    content,
                    status: "done",
                    reply_group_id: gid,
                    usage_input: None,
                    usage_output: None,
                    usage_total: None,
                    usage_source: None,
                    model: None,
                    meta: meta.as_deref(),
                    created_at: ts,
                },
            )
            .expect("insert")
        };
        mk("u-old", "user", "旧消息", None, None, 1_000);
        mk(
            "u-target",
            "user",
            "重试目标",
            Some(r#"{"quote":"被引用的话"}"#.into()),
            None,
            2_000,
        );
        mk("r-g1", "assistant", "失败一", None, Some("g-p03"), 3_000);
        mk("r-g2", "assistant", "失败二", None, Some("g-p03"), 3_001);

        // ① 目标=组前最近 user（u-target），不是窗口最旧（u-old）。
        let db = crate::state::lock_recover(&state.db);
        let first_ts = 3_000i64;
        let picked = list_chat_messages(db.conn(), FRIEND, 30, Some(first_ts), None)
            .expect("list")
            .into_iter()
            .find(|r| r.role == "user")
            .expect("user");
        assert_eq!(picked.id, "u-target", "重试必须取回复组前最近的用户消息");
        // ② 引用从 meta.quote 恢复（M9③：新结构 {quote,quoteId,quoteRole}）。
        let meta_val = picked
            .meta
            .as_deref()
            .and_then(|m| serde_json::from_str::<serde_json::Value>(m).ok());
        let quote = meta_val.as_ref().and_then(|v| {
            v.get("quote")
                .and_then(|q| q.as_str())
                .map(|s| s.to_string())
        });
        let quote_id = meta_val.as_ref().and_then(|v| {
            v.get("quoteId")
                .and_then(|q| q.as_str())
                .map(|s| s.to_string())
        });
        let quote_author = meta_val.as_ref().and_then(|v| {
            v.get("quoteRole")
                .and_then(|q| q.as_str())
                .map(|s| s.to_string())
        });
        assert_eq!(
            quote.as_deref(),
            Some("被引用的话"),
            "引用必须随 meta.quote 恢复"
        );
        drop(db);

        // ③ prepare(exclude=u-target) 的 history 不含 u-target 本条（防重复注入）。
        let prepared = prepare(
            &state,
            FRIEND,
            "重试目标",
            quote.as_deref(),
            quote_id.as_deref(),
            quote_author.as_deref(),
            false,
            Some("u-target"),
        )
        .expect("prepare");
        let has_target = prepared.params.history.iter().any(|m| {
            m.get("role").and_then(|r| r.as_str()) == Some("user")
                && m.get("content").and_then(|c| c.as_str()) == Some("重试目标")
        });
        assert!(!has_target, "重试 history 不得重复注入原用户消息");
        let has_old = prepared
            .params
            .history
            .iter()
            .any(|m| m.get("content").and_then(|c| c.as_str()) == Some("旧消息"));
        assert!(has_old, "其余历史消息仍应保留");
    }

    /// M5 修复轮 P0-4 回归：单朋友单生成原子占位——并发 reserve 只允许一个赢家；
    /// release 后可重新占位。
    #[test]
    fn reserve_slot_is_atomic_single_winner() {
        let temp = tempfile::tempdir().expect("tempdir");
        let state = std::sync::Arc::new(seed(temp.path(), "https://api.example.com"));

        let mut handles = Vec::new();
        for _ in 0..8 {
            let s = state.clone();
            handles.push(std::thread::spawn(move || reserve_slot(&s, FRIEND)));
        }
        let wins: usize = handles
            .into_iter()
            .map(|h| h.join().unwrap())
            .filter(|w| *w)
            .count();
        assert_eq!(wins, 1, "并发 reserve 必须只有一个赢家（单朋友单生成）");

        release_slot(&state, FRIEND);
        assert!(reserve_slot(&state, FRIEND), "release 后可重新占位");
    }

    /// M5 修复轮 P1-9 回归：按 context_window 裁剪历史——保人设与最近轮次，超限丢最旧。
    #[test]
    fn history_trims_to_context_window() {
        let temp = tempfile::tempdir().expect("tempdir");
        let state = seed(temp.path(), "https://api.example.com");
        {
            let db = crate::state::lock_recover(&state.db);
            let conn = db.conn();
            let binding_json = format!(
                r#"{{"providerId":"{}","model":"mock-model","contextWindow":300}}"#,
                PROVIDER
            );
            xuyu_engine::db::ops::set_friend_model_binding(
                conn,
                FRIEND,
                Some(&binding_json),
                now_ms(),
            )
            .expect("binding");
            let conversation_id = ensure_conversation(conn, FRIEND).expect("conv");
            for i in 0..10 {
                let content = format!("第{i}条历史内容：") + &"甲".repeat(80);
                insert_chat_message(
                    conn,
                    &NewChatMessage {
                        id: &format!("h{i}"),
                        friend_id: FRIEND,
                        conversation_id: &conversation_id,
                        role: if i % 2 == 0 { "user" } else { "assistant" },
                        content: &content,
                        status: "done",
                        reply_group_id: None,
                        usage_input: None,
                        usage_output: None,
                        usage_total: None,
                        usage_source: None,
                        model: None,
                        meta: None,
                        created_at: 1_000 + i as i64,
                    },
                )
                .expect("insert");
            }
        }
        let prepared =
            prepare(&state, FRIEND, "新消息", None, None, None, true, None).expect("prepare");
        assert!(
            prepared.params.history.len() < 10,
            "超窗历史必须裁剪，实际保留 {}",
            prepared.params.history.len()
        );
        assert!(prepared.params.history.len() >= 1, "至少保留最近轮次");
        let last = prepared.params.history.last().unwrap()["content"]
            .as_str()
            .unwrap();
        assert!(
            last.contains('9'),
            "必须优先保留最近消息，实际最后一条: {last}"
        );
    }

    /// 验收②后半：本地 mock 服务商（SSE 返回 usage）→ 引擎流式 → 落库数值与服务商返回一致。
    #[test]
    fn mock_provider_roundtrip_usage_matches_provider_response() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let temp = tempfile::tempdir().expect("tempdir");
        let rt = tokio::runtime::Runtime::new().expect("tokio rt");

        let base_url = rt.block_on(async {
            let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
            let address = listener.local_addr().expect("addr");
            tokio::spawn(async move {
                let Ok((mut socket, _)) = listener.accept().await else { return };
                let mut request = vec![0u8; 8192];
                let _ = socket.read(&mut request).await;
                let body = concat!(
                    "data: {\"choices\":[{\"delta\":{\"content\":\"你好\"}}],\"usage\":{\"prompt_tokens\":300,\"completion_tokens\":40,\"total_tokens\":340}}\n\n",
                    "data: [DONE]\n\n",
                );
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = socket.write_all(response.as_bytes()).await;
            });
            format!("http://{address}")
        });

        let state = seed(temp.path(), &base_url);

        let prepared = {
            let result = prepare(&state, FRIEND, "在吗", None, None, None, true, None);
            result.expect("prepare")
        };
        // 未设单轮上限 → 不传 max_tokens（取消默认 1024 钳制）；首轮无历史
        assert_eq!(prepared.params.max_tokens, None);
        assert!(prepared.params.history.is_empty());

        let (tx, mut rx) = stream_channel();
        let send_result =
            rt.block_on(async { state.engine.send_stream(prepared.params, tx).await });

        let mut usage: Option<TokenUsage> = None;
        let mut full = String::new();
        rt.block_on(async {
            while let Some(event) = rx.recv().await {
                if event.replace == Some(true) {
                    full = event.content.clone();
                } else {
                    full.push_str(&event.content);
                }
                if event.usage.is_some() {
                    usage = event.usage.clone();
                }
            }
        });
        assert!(send_result.is_ok(), "send_stream 应成功: {send_result:?}");
        assert_eq!(full, "你好");
        let usage = usage.expect("mock 返回 usage 应被解析");
        assert_eq!(usage.prompt_tokens, 300);
        assert_eq!(usage.completion_tokens, 40);
        assert_eq!(usage.total_tokens, 340);

        let (rows, _write_err) = write_reply_rows(
            &state.db,
            FRIEND,
            &prepared.conversation_id,
            "group-mock",
            &split_message(&full),
            "done",
            Some(&usage),
            &prepared.model_name,
            None,
            None,
        );
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].usage_total, Some(340));
        assert_eq!(rows[0].usage_source.as_deref(), Some("api"));

        // 用户消息行已落库
        {
            let db = crate::state::lock_recover(&state.db);
            let history = list_chat_messages(db.conn(), FRIEND, 10, None, None).expect("history");
            assert!(history
                .iter()
                .any(|m| m.role == "user" && m.content == "在吗"));
        }
    }

    /// 验收②补充：mock 服务商不返回 usage → 落库 NULL（前端显示「服务商未返回用量」）。
    #[test]
    fn mock_provider_without_usage_lands_null() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let temp = tempfile::tempdir().expect("tempdir");
        let rt = tokio::runtime::Runtime::new().expect("tokio rt");
        let base_url = rt.block_on(async {
            let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
            let address = listener.local_addr().expect("addr");
            tokio::spawn(async move {
                let Ok((mut socket, _)) = listener.accept().await else { return };
                let mut request = vec![0u8; 8192];
                let _ = socket.read(&mut request).await;
                let body = "data: {\"choices\":[{\"delta\":{\"content\":\"嗯\"}}]}\n\ndata: [DONE]\n\n";
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = socket.write_all(response.as_bytes()).await;
            });
            format!("http://{address}")
        });

        let state = seed(temp.path(), &base_url);
        let prepared =
            prepare(&state, FRIEND, "你好", None, None, None, true, None).expect("prepare");
        let (tx, mut rx) = stream_channel();
        let send_result =
            rt.block_on(async { state.engine.send_stream(prepared.params, tx).await });
        let mut usage: Option<TokenUsage> = None;
        rt.block_on(async {
            while let Some(event) = rx.recv().await {
                if event.usage.is_some() {
                    usage = event.usage.clone();
                }
            }
        });
        assert!(send_result.is_ok());
        assert!(usage.is_none(), "mock 未返回 usage 时不应有值");

        let (rows, _write_err) = write_reply_rows(
            &state.db,
            FRIEND,
            &prepared.conversation_id,
            "group-nousage",
            &split_message("嗯"),
            "done",
            usage.as_ref(),
            &prepared.model_name,
            None,
            None,
        );
        assert_eq!(rows.len(), 1);
        assert!(rows[0].usage_total.is_none());
        assert!(rows[0].usage_source.is_none());
    }

    /// 验收⑤ Token 基准（构造场景）：人设约 500 字 + 3 轮对话，mock 服务商按
    /// rough_tokens（CJK≈1、其他≈0.25，与 chara::rough_tokens 同口径）回显 usage，
    /// 记录单轮输入/输出 Token 趋势（写入 MOBILE-BASELINE.md）。
    #[test]
    fn token_baseline_three_turn_scenario() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;
        use xuyu_engine::chara::rough_tokens;

        let persona_long = "你是一位温柔细致的陪伴者，说话简短自然。".repeat(28); // 约 500+ 字
        assert!(
            rough_tokens(&persona_long) > 400,
            "人设长度应达到基准场景量级"
        );

        let temp = tempfile::tempdir().expect("tempdir");
        let rt = tokio::runtime::Runtime::new().expect("tokio rt");

        // mock：接受 3 次连接；usage=请求体估算（口径披露：非真实 tokenizer）
        let base_url = rt.block_on(async {
            let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
            let address = listener.local_addr().expect("addr");
            tokio::spawn(async move {
                for _ in 0..3 {
                    let Ok((mut socket, _)) = listener.accept().await else { return };
                    let mut buf = vec![0u8; 65536];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    let raw = String::from_utf8_lossy(&buf[..n]).into_owned();
                    let body = raw.split("\r\n\r\n").nth(1).unwrap_or("").to_string();
                    let prompt_tokens = rough_tokens(&body) + 64; // +64 近似模板开销
                    let reply = "记得的，我一直都在。";
                    let completion_tokens = rough_tokens(reply);
                    let sse = format!(
                        "data: {{\"choices\":[{{\"delta\":{{\"content\":\"{reply}\"}}}}],\"usage\":{{\"prompt_tokens\":{prompt_tokens},\"completion_tokens\":{completion_tokens},\"total_tokens\":{}}}}}\n\ndata: [DONE]\n\n",
                        prompt_tokens + completion_tokens
                    );
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
                        sse.len(),
                        sse
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                }
            });
            format!("http://{address}")
        });

        let state = seed_with_persona(
            temp.path(),
            &base_url,
            &serde_json::json!({"mode": "text", "text": persona_long}).to_string(),
        );

        let turns = ["今天过得怎么样？", "有点累。", "谢谢你陪着我。"];
        let mut per_turn = Vec::new();
        for (i, text) in turns.iter().enumerate() {
            let prepared =
                prepare(&state, FRIEND, text, None, None, None, true, None).expect("prepare");
            assert_eq!(
                prepared.params.history.len(),
                i * 2,
                "第 {} 轮历史应为前几轮 user+assistant",
                i + 1
            );
            let (tx, mut rx) = stream_channel();
            let send_result =
                rt.block_on(async { state.engine.send_stream(prepared.params, tx).await });
            assert!(
                send_result.is_ok(),
                "第 {} 轮 send_stream: {:?}",
                i + 1,
                send_result
            );
            let mut usage: Option<TokenUsage> = None;
            let mut full = String::new();
            rt.block_on(async {
                while let Some(event) = rx.recv().await {
                    if event.replace == Some(true) {
                        full = event.content.clone();
                    } else {
                        full.push_str(&event.content);
                    }
                    if event.usage.is_some() {
                        usage = event.usage.clone();
                    }
                }
            });
            let usage = usage.expect("usage 回显");
            per_turn.push((usage.prompt_tokens, usage.completion_tokens));
            let (rows, _write_err) = write_reply_rows(
                &state.db,
                FRIEND,
                &prepared.conversation_id,
                &format!("group-baseline-{i}"),
                &split_message(&full),
                "done",
                Some(&usage),
                &prepared.model_name,
                None,
                None,
            );
            assert!(!rows.is_empty());
        }

        // 趋势断言：历史累积后输入 Token 逐轮不降
        assert!(
            per_turn[1].0 >= per_turn[0].0,
            "第二轮输入应 ≥ 第一轮: {per_turn:?}"
        );
        assert!(
            per_turn[2].0 >= per_turn[1].0,
            "第三轮输入应 ≥ 第二轮: {per_turn:?}"
        );
        // 打印基准数字（MOBILE-BASELINE.md 抄录口径）
        let avg_in = per_turn.iter().map(|p| p.0).sum::<u64>() / 3;
        let avg_out = per_turn.iter().map(|p| p.1).sum::<u64>() / 3;
        println!(
            "[MOBILE-BASELINE] 场景=人设约500字+3轮 | 逐轮(prompt,completion)={per_turn:?} | 平均输入={avg_in} 平均输出={avg_out}"
        );
    }
}

/// M5 修复轮 P1-31：examples（示例对话）注入 persona_prompt（旧只存不注入）。
#[test]
fn persona_injects_examples_into_prompt() {
    let raw = r#"{"mode":"text","text":"她喜欢雨天","examples":"示例：晚安呀，明天见。"}"#;
    let p = parse_persona(raw);
    assert!(
        p.persona_prompt.contains("示例对话"),
        "{}",
        p.persona_prompt
    );
    assert!(p.persona_prompt.contains("晚安呀"), "{}", p.persona_prompt);
    let s = parse_persona(
        r#"{"mode":"structured","fields":{"personality":"温柔"},"examples":"示例：好呀"}"#,
    );
    // 1.0.3 证据链：结构化五字段全部进 persona_prompt（最终进 system 人设段）
    let full = parse_persona(
        r#"{"mode":"structured","fields":{"personality":"毒舌","background":"退役剑客","speaking":"短句","relation":"损友","bottomLine":"不提往事"}}"#,
    );
    for kw in ["毒舌", "退役剑客", "短句", "损友", "不提往事"] {
        assert!(
            full.persona_prompt.contains(kw),
            "人设字段 {kw} 必须进 prompt: {}",
            full.persona_prompt
        );
    }
    assert!(s.persona_prompt.contains("示例对话") && s.persona_prompt.contains("好呀"));
}

/// D 组边界审计：断网/额度错误分类产出前端已有文案类别；rate 子串不误判。
#[test]
fn classify_error_network_quota_and_no_rate_substring_false_positive() {
    assert_eq!(
        classify_error("API 调用失败: error sending request: dns error"),
        "network"
    );
    assert_eq!(classify_error("connection reset by peer"), "network");
    assert_eq!(classify_error("insufficient_quota: 额度不足"), "quota");
    assert_eq!(classify_error("429 rate limit exceeded"), "rateLimited");
    assert_eq!(classify_error("generated separate content"), "unknown");
    assert_eq!(classify_error("request timed out"), "timeout");
}

/// D 组边界审计：坏作息值不溢出 panic，钳制后判定稳定。
#[test]
fn resting_now_clamps_corrupt_schedule() {
    let cfg = ScheduleCfg {
        enabled: true,
        rest_reply: "normal".into(),
        pat_suffix: String::new(),
    };
    let now = chrono::Local::now();
    // 99999999:99 钳为 23:59，-5:-9 钳为 00:00：清醒段 23:59→00:00 跨夜，
    // 任意时刻判定不 panic 即可（结果随当前时间，不作具体断言）。
    let _ = is_resting_now(&cfg, r#"{"start":"99999999:99","end":"-5:-9"}"#, now);
    let _ = is_resting_now(&cfg, "坏 JSON", now);
    let _ = is_resting_now(&cfg, "{}", now);
}
