//! P12 模型服务桥：服务商 CRUD、Key 保管（经 Keystore，前端永不见明文回读）、
//! 测试连接（四类错误）、拉取模型列表、Token 预算设置。

use serde::{Deserialize, Serialize};
use tauri::State;
use xuyu_engine::db::ops::{
    friends_using_provider, get_provider, insert_provider, list_providers, set_friend_model_binding,
    set_setting, soft_delete_provider, update_provider, FriendHit, Provider,
};
use xuyu_engine::keystore::{status_of, validate_key_ref, SecretStatus};
#[allow(unused_imports)]
use xuyu_engine::providers::{probe_models, ApiErrorKind, ModelInfo, ProviderApiError};
use xuyu_engine::time::{new_id, now_ms};

use crate::keystore_bridge;
use crate::state::AppState;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LastTest {
    pub ok: bool,
    pub latency_ms: u64,
    pub at_ms: i64,
    pub error_kind: Option<String>,
    pub error_detail: Option<String>,
    pub model_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ProviderMeta {
    #[serde(default)]
    allow_private_http: bool,
    #[serde(default)]
    last_test: Option<LastTest>,
}

fn parse_meta(raw: &str) -> ProviderMeta {
    serde_json::from_str(raw).unwrap_or_default()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderView {
    pub id: String,
    pub name: String,
    pub preset_id: Option<String>,
    pub base_url: String,
    pub key_status: SecretStatus,
    pub model: Option<String>,
    pub context_window: Option<i64>,
    pub enabled: bool,
    pub sort_order: i64,
    pub allow_private_http: bool,
    pub last_test: Option<LastTest>,
    pub created_at: i64,
    pub updated_at: i64,
}

fn to_view(p: &Provider, key_status: SecretStatus) -> ProviderView {
    let meta = parse_meta(&p.meta);
    ProviderView {
        id: p.id.clone(),
        name: p.name.clone(),
        preset_id: p.preset_id.clone(),
        base_url: p.base_url.clone(),
        key_status,
        model: p.model.clone(),
        context_window: p.context_window,
        enabled: p.enabled,
        sort_order: p.sort_order,
        allow_private_http: meta.allow_private_http,
        last_test: meta.last_test,
        created_at: p.created_at,
        updated_at: p.updated_at,
    }
}

fn key_ref_for(id: &str) -> String {
    format!("provider:{id}")
}

fn key_status_of(id: &str) -> Result<SecretStatus, String> {
    let backend = keystore_bridge::backend()?;
    status_of(backend.as_ref(), &key_ref_for(id)).map_err(|e| e.to_string())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInput {
    pub id: Option<String>,
    pub name: String,
    pub preset_id: Option<String>,
    pub base_url: String,
    pub model: Option<String>,
    pub context_window: Option<i64>,
    pub enabled: Option<bool>,
    pub sort_order: Option<i64>,
    pub allow_private_http: Option<bool>,
    /// 一次性写入的 Key 明文（只进 Rust/Keystore，不回读）；Some("") 表示清除 Key；None 不变。
    pub api_key: Option<String>,
}

/// 服务商列表（Key 只给掩码状态）。
#[tauri::command]
pub fn provider_list(state: State<'_, AppState>) -> Result<Vec<ProviderView>, String> {
    let db = crate::state::lock_recover(&state.db);
    let rows = list_providers(db.conn()).map_err(|e| e.to_string())?;
    let mut views = Vec::with_capacity(rows.len());
    for p in &rows {
        views.push(to_view(p, key_status_of(&p.id).map_err(|e| e.to_string())?));
    }
    Ok(views)
}

/// 新建 / 更新服务商。Key 明文只进 Keystore；返回掩码状态。
#[tauri::command]
pub fn provider_save(state: State<'_, AppState>, input: ProviderInput) -> Result<ProviderView, String> {
    // 与探测同口径归一后落库：补协议（api.xxx.com/v1）、去尾斜杠与
    // /chat/completions、/models 后缀，避免「测试能过、保存被拒/聊天拼错」。
    let base_url = xuyu_engine::providers::normalize_base_url(&xuyu_engine::providers::ensure_scheme(
        &input.base_url,
        input.allow_private_http.unwrap_or(false),
    ));
    xuyu_engine::providers::check_base_url(&base_url, input.allow_private_http.unwrap_or(false))
        .map_err(|e| format!("{}（{}）", e.kind().message(), e.detail()))?;
    if input.name.trim().is_empty() || input.name.chars().count() > 80 {
        return Err("服务商名称须为 1-80 字".to_string());
    }
    if input.model.as_deref().map(|m| m.chars().count()).unwrap_or(0) > 256 {
        return Err("模型名过长".to_string());
    }
    if let Some(cw) = input.context_window {
        if cw <= 0 || cw > 100_000_000 {
            return Err("上下文窗口须为正数".to_string());
        }
    }
    if input.api_key.as_deref().map(|k| k.len()).unwrap_or(0) > 8192 {
        return Err("API Key 过长".to_string());
    }
    let now = now_ms();
    let id = input.id.clone().filter(|s| !s.is_empty()).unwrap_or_else(new_id);
    // id 进 key_ref（provider:{id}）：字符白名单与长度校验，防非法 ref 落库。
    if id.len() > 128
        || !id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err("服务商 id 含非法字符".to_string());
    }
    validate_key_ref(&key_ref_for(&id)).map_err(|e| e.to_string())?;

    let meta = serde_json::to_string(&ProviderMeta {
        allow_private_http: input.allow_private_http.unwrap_or(false),
        last_test: None,
    })
    .map_err(|e| e.to_string())?;

    let db = crate::state::lock_recover(&state.db);
    let existing = get_provider(db.conn(), &id).map_err(|e| e.to_string())?;
    let row = Provider {
        id: id.clone(),
        name: input.name.trim().to_string(),
        preset_id: input.preset_id,
        base_url,
        key_ref: Some(key_ref_for(&id)),
        model: input.model,
        context_window: input.context_window,
        enabled: input.enabled.unwrap_or(true),
        sort_order: input.sort_order.unwrap_or(0),
        meta,
        created_at: existing.as_ref().map(|p| p.created_at).unwrap_or(now),
        updated_at: now,
    };
    if existing.is_some() {
        // 保留既有 lastTest（改名/换地址后状态仍显示，测试连接会刷新）
        let mut meta_keep = parse_meta(&row.meta);
        if let Some(prev) = &existing {
            meta_keep.last_test = parse_meta(&prev.meta).last_test;
        }
        let row = Provider {
            meta: serde_json::to_string(&meta_keep).map_err(|e| e.to_string())?,
            ..row
        };
        update_provider(db.conn(), &row).map_err(|e| e.to_string())?;
    } else {
        insert_provider(db.conn(), &row).map_err(|e| e.to_string())?;
    }
    drop(db);
    // 先落 DB 再写 Key：旧顺序 DB 失败会留下已变更/孤儿 Key；
    // 现在 Key 写失败明确报错（服务商已保存、Key 未保存），不静默。
    if let Some(key) = &input.api_key {
        let backend = keystore_bridge::backend()
            .map_err(|e| format!("服务商已保存，但密钥保管不可用：{e}"))?;
        let kref = key_ref_for(&id);
        let key_result = if key.is_empty() {
            backend.delete(&kref).map(|_| ())
        } else {
            backend.put(&kref, key)
        };
        key_result.map_err(|e| format!("服务商已保存，但 API Key 保存失败：{e}"))?;
    }
    let db = crate::state::lock_recover(&state.db);
    let saved = get_provider(db.conn(), &id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "保存后读取失败".to_string())?;
    let status = key_status_of(&id).map_err(|e| e.to_string())?;
    state.log("INFO", &format!("provider save id={} name={} key={}", id, saved.name, if status.exists { "set" } else { "none" }));
    Ok(to_view(&saved, status))
}

/// 删除提示：哪些朋友在用该服务商。
#[tauri::command]
pub fn provider_usage(state: State<'_, AppState>, id: String) -> Result<Vec<FriendHit>, String> {
    let db = crate::state::lock_recover(&state.db);
    friends_using_provider(db.conn(), &id).map_err(|e| e.to_string())
}

/// 删除服务商（软删除并清除 Keystore 中的 Key）。
#[tauri::command]
pub fn provider_delete(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let db = crate::state::lock_recover(&state.db);
    let n = soft_delete_provider(db.conn(), &id, now_ms()).map_err(|e| e.to_string())?;
    drop(db);
    if n == 0 {
        return Err("服务商不存在或已删除".to_string());
    }
    // Key 删除失败必须明示（旧实现静默吞，Key 残留保管库却报删除成功）。
    let backend = keystore_bridge::backend()
        .map_err(|e| format!("服务商已删除，但密钥保管不可用，Key 可能残留：{e}"))?;
    backend
        .delete(&key_ref_for(&id))
        .map_err(|e| format!("服务商已删除，但 API Key 清除失败：{e}"))?;
    state.log("INFO", &format!("provider delete id={id}"));
    Ok(())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub error_kind: Option<String>,
    pub error_detail: Option<String>,
    pub models: Vec<ModelInfo>,
}

fn classify_msg(e: &ProviderApiError) -> (String, String) {
    let k = e.kind();
    let kind = serde_json::to_value(k)
        .ok()
        .and_then(|v| v.as_str().map(|s| s.to_string()))
        .unwrap_or_else(|| "unknown".into());
    // 细节（HTTP 状态码/请求地址/传输错误原文）必须回显，否则用户只看到
    // 「连接异常」无从排查；detail 不含 Key（Key 只在 Authorization 头）。
    let detail = e.detail().trim();
    let msg = if detail.is_empty() || k.message().contains(detail) {
        k.message().to_string()
    } else {
        format!("{}（{}）", k.message(), detail)
    };
    (kind, msg)
}

/// 防御层：probe 包一层 tokio::spawn，内部 panic 转成 Err 回包。
/// Tauri async command 回包路径无 catch_unwind，任务 panic 时 invoke 永不
/// 返回、前端无限转圈（1.0.1 转圈根因的放大器）；spawn 后 panic 只死子任务，
/// JoinHandle 以 JoinError 返回，这里转中文错误保证必回包。
async fn probe_guarded(
    base_url: String,
    api_key: Option<String>,
    allow_private_http: bool,
) -> Result<xuyu_engine::providers::ModelProbe, ProviderApiError> {
    match tokio::spawn(async move {
        probe_models(&base_url, api_key.as_deref(), allow_private_http).await
    })
    .await
    {
        Ok(r) => r,
        Err(join_err) => Err(ProviderApiError::Api {
            kind: ApiErrorKind::Unknown,
            detail: format!("探测任务异常终止（panic 已拦截）：{join_err}"),
        }),
    }
}

async fn probe_for_provider(state: &State<'_, AppState>, id: &str) -> Result<TestResult, String> {
    let (base_url, allow_private_http, key) = {
        let db = crate::state::lock_recover(&state.db);
        let p = get_provider(db.conn(), id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "服务商不存在".to_string())?;
        let meta = parse_meta(&p.meta);
        let key = match &p.key_ref {
            Some(kref) => {
                let backend = keystore_bridge::backend()?;
                backend.get(kref).map_err(|e| e.to_string())?
            }
            None => None,
        };
        (p.base_url, meta.allow_private_http, key)
    };

    match probe_guarded(base_url.clone(), key.clone(), allow_private_http).await {
        Ok(probe) => Ok(TestResult {
            ok: true,
            latency_ms: probe.latency_ms,
            error_kind: None,
            error_detail: None,
            models: probe.models,
        }),
        Err(e) => {
            let (kind, msg) = classify_msg(&e);
            Ok(TestResult {
                ok: false,
                latency_ms: 0,
                error_kind: Some(kind),
                error_detail: Some(msg),
                models: Vec::new(),
            })
        }
    }
}

/// 测试连接（用户主动触发；打开页面不自动请求，零 Token）。
/// 成功时同时返回 /models 模型列表供选择。
#[tauri::command]
pub async fn provider_test(state: State<'_, AppState>, id: String) -> Result<TestResult, String> {
    let result = probe_for_provider(&state, &id).await?;
    // 落 meta.lastTest（连接状态 / 延迟 / 上次结果，N7A）
    let now = now_ms();
    {
        let db = crate::state::lock_recover(&state.db);
        let p = get_provider(db.conn(), &id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "服务商不存在".to_string())?;
        let mut meta = parse_meta(&p.meta);
        meta.last_test = Some(LastTest {
            ok: result.ok,
            latency_ms: result.latency_ms,
            at_ms: now,
            error_kind: result.error_kind.clone(),
            error_detail: result.error_detail.clone(),
            model_count: result.models.len(),
        });
        let row = Provider {
            meta: serde_json::to_string(&meta).map_err(|e| e.to_string())?,
            updated_at: now,
            ..p
        };
        update_provider(db.conn(), &row).map_err(|e| e.to_string())?;
    }
    state.log(
        "INFO",
        &format!(
            "provider test id={id} ok={} latency={}ms models={} err={}",
            result.ok,
            result.latency_ms,
            result.models.len(),
            result.error_kind.as_deref().unwrap_or("-")
        ),
    );
    if let Some(detail) = &result.error_detail {
        if !result.ok {
            state.log("WARN", &format!("provider test id={id} detail={detail}"));
        }
    }
    Ok(result)
}

/// 拉取模型列表（复用测试连接通道；也可在编辑页单独刷新）。
#[tauri::command]
pub async fn provider_models(state: State<'_, AppState>, id: String) -> Result<Vec<ModelInfo>, String> {
    let result = probe_for_provider(&state, &id).await?;
    if result.ok {
        Ok(result.models)
    } else {
        Err(result.error_detail.unwrap_or_else(|| "拉取模型失败".to_string()))
    }
}

/// 拉取服务商模型列表（真调 OpenAI 兼容 `GET {base}/models`，Bearer Key）。
///
/// 入参（前端 invoke 参数名，camelCase）二选一：
/// - 已保存服务商：`{ id: string }`——baseUrl/allowPrivateHttp 从 providers 表读，
///   Key 从 Keystore（key_ref=provider:{id}）取，不经前端、不落明文日志；
/// - 未保存表单：`{ baseUrl: string, apiKey?: string|null, allowPrivateHttp?: boolean }`
///   ——Key 只进 Rust 本次请求，不落库不回读（同 provider_probe）。
/// 返回：`Array<{ id: string, contextWindow: number|null }>`（按 id 排序、去重；
/// contextWindow 仅服务商标注时有值，不猜测）。
/// 失败：Err(中文文案)，含分类前缀语义——401/403 鉴权失败、429 限流、
/// 超时（15s）、地址错误（连接/DNS/公网 http）、响应格式异常（非 JSON/缺 data 数组）。
#[tauri::command]
pub async fn provider_fetch_models(
    state: State<'_, AppState>,
    id: Option<String>,
    base_url: Option<String>,
    api_key: Option<String>,
    allow_private_http: Option<bool>,
) -> Result<Vec<ModelInfo>, String> {
    let (base, allow_private, key) = match id.filter(|s| !s.trim().is_empty()) {
        Some(pid) => {
            let (base, allow_private, kref) = {
                let db = crate::state::lock_recover(&state.db);
                let p = get_provider(db.conn(), &pid)
                    .map_err(|e| e.to_string())?
                    .ok_or_else(|| "服务商不存在".to_string())?;
                (p.base_url, parse_meta(&p.meta).allow_private_http, p.key_ref)
            };
            let key = match &kref {
                Some(kref) => keystore_bridge::backend()?
                    .get(kref)
                    .map_err(|e| e.to_string())?,
                None => None,
            };
            (base, allow_private, key)
        }
        None => {
            let base = base_url
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "缺少服务商 id 或 baseUrl".to_string())?;
            (base, allow_private_http.unwrap_or(false), api_key)
        }
    };
    match probe_guarded(base.clone(), key.clone(), allow_private).await {
        Ok(probe) => {
            state.log(
                "INFO",
                &format!("provider fetch_models ok latency={}ms models={}", probe.latency_ms, probe.models.len()),
            );
            Ok(probe.models)
        }
        Err(e) => {
            let (kind, msg) = classify_msg(&e);
            state.log("WARN", &format!("provider fetch_models failed kind={kind} detail={}", e.detail()));
            Err(msg)
        }
    }
}

/// 编辑页「测试连接」：对未保存的表单配置直接探测（Key 只进 Rust，不落库不回读）。
#[tauri::command]
pub async fn provider_probe(
    state: State<'_, AppState>,
    base_url: String,
    api_key: Option<String>,
    allow_private_http: bool,
) -> Result<TestResult, String> {
    match probe_guarded(base_url.clone(), api_key.clone(), allow_private_http).await {
        Ok(probe) => Ok(TestResult {
            ok: true,
            latency_ms: probe.latency_ms,
            error_kind: None,
            error_detail: None,
            models: probe.models,
        }),
        Err(e) => {
            let (kind, msg) = classify_msg(&e);
            state.log(
                "WARN",
                &format!("provider probe failed kind={kind} detail={}", e.detail()),
            );
            Ok(TestResult {
                ok: false,
                latency_ms: 0,
                error_kind: Some(kind),
                error_detail: Some(msg),
                models: Vec::new(),
            })
        }
    }
}

/// 解绑/绑定朋友的模型（P07/P06 用；binding_json 为 null 解绑）。
/// M5 修复轮 P0-1：绑定前校验 JSON 口径（camelCase，兼容旧 snake_case）与朋友存在，
/// 统一按 camelCase 规范化落库；失败明确报错，不静默写坏数据。
#[tauri::command]
pub fn friend_bind_model(
    state: State<'_, AppState>,
    friend_id: String,
    binding_json: Option<String>,
) -> Result<(), String> {
    // 校验并规范化绑定 JSON（None=解绑）
    let normalized = match binding_json.as_deref() {
        None => None,
        Some(raw) => {
            let binding = xuyu_engine::db::ops::parse_model_binding(Some(raw))
                .ok_or_else(|| "绑定数据格式不合法（需含 providerId）".to_string())?;
            if binding.provider_id.trim().is_empty() {
                return Err("绑定数据格式不合法（providerId 为空）".to_string());
            }
            Some(binding.to_json())
        }
    };
    let db = crate::state::lock_recover(&state.db);
    if let Some(raw) = binding_json.as_deref() {
        if let Some(binding) = xuyu_engine::db::ops::parse_model_binding(Some(raw)) {
            let exists = get_provider(db.conn(), &binding.provider_id)
                .map_err(|e| e.to_string())?
                .is_some();
            if !exists {
                return Err("绑定的服务商不存在".to_string());
            }
            if let Some(cw) = binding.context_window {
                if cw <= 0 {
                    return Err("上下文窗口须为正数".to_string());
                }
            }
        }
    }
    let n = set_friend_model_binding(db.conn(), &friend_id, normalized.as_deref(), now_ms())
        .map_err(|e| e.to_string())?;
    if n == 0 {
        return Err("朋友不存在或已删除，绑定未保存".to_string());
    }
    Ok(())
}

/// 未绑定模型的朋友列表（P12 顶部提示区）。
#[tauri::command]
pub fn friends_unbound(state: State<'_, AppState>) -> Result<Vec<FriendHit>, String> {
    let db = crate::state::lock_recover(&state.db);
    xuyu_engine::db::ops::friends_missing_model(db.conn()).map_err(|e| e.to_string())
}

// ---- Token 预算 / 摘要设置（settings 表） ------------------------------------

#[tauri::command]
pub fn setting_get(state: State<'_, AppState>, key: String) -> Result<Option<String>, String> {
    if key.is_empty() || key.len() > 200 {
        return Err("设置键非法".to_string());
    }
    let db = crate::state::lock_recover(&state.db);
    xuyu_engine::db::ops::get_setting(db.conn(), &key).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn setting_set(state: State<'_, AppState>, key: String, value: String) -> Result<(), String> {
    if key.is_empty() || key.len() > 200 {
        return Err("设置键非法".to_string());
    }
    if value.len() > 4 * 1024 * 1024 {
        return Err("设置值过大".to_string());
    }
    if key.starts_with("plugin.scope.")
        && !xuyu_engine::plugin::valid_plugin_scope(&value)
    {
        return Err("插件范围格式非法".to_string());
    }
    let db = crate::state::lock_recover(&state.db);
    set_setting(db.conn(), &key, &value, now_ms()).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_ref_format_is_stable_and_valid() {
        let kref = key_ref_for("abc-123");
        assert_eq!(kref, "provider:abc-123");
        validate_key_ref(&kref).unwrap();
    }

    #[test]
    fn test_result_never_leaks_key() {
        // TestResult 序列化后不含 Key 字段（结构上就只有状态与模型 id）
        let r = TestResult {
            ok: false,
            latency_ms: 0,
            error_kind: Some("auth".into()),
            error_detail: Some(ApiErrorKind::Auth.message().into()),
            models: vec![ModelInfo { id: "m".into(), context_window: None }],
        };
        let s = serde_json::to_string(&r).unwrap();
        assert!(!s.contains("key"));
        assert!(s.contains("鉴权失败"));
    }
}
