//! 模型服务商（P12）：URL 安全策略、API 错误四分类、OpenAI 兼容 `/models` 探测。
//!
//! 规则（S2 2L / 05 一.1）：
//! - 非私网地址强制 https；私网 http 仅在用户显式勾选（allow_private_http）时放行；
//! - 测试连接错误分四类：鉴权失败 / 限流 / 超时 / 地址错误，给可操作文案；
//! - 上下文窗口只在服务商标注时填入，禁止猜测（T5B 同源纪律）。

use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

/// API 调用错误四类（+ 兜底 Unknown）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ApiErrorKind {
    /// 鉴权失败（401/403）
    Auth,
    /// 限流（429）
    RateLimited,
    /// 超时
    Timeout,
    /// 地址错误（连接失败 / DNS / 非法 URL / 非 https 的公网地址）
    Address,
    /// 其他（服务端 5xx、响应解析失败等）
    Unknown,
}

impl ApiErrorKind {
    /// 用户可读文案（含可操作提示）。
    pub fn message(&self) -> &'static str {
        match self {
            ApiErrorKind::Auth => "鉴权失败：API Key 无效或已过期，请检查 Key 是否复制完整",
            ApiErrorKind::RateLimited => "限流：请求过于频繁或额度用尽，请稍后重试或检查服务商额度",
            ApiErrorKind::Timeout => "超时：服务商响应超时，请检查网络后重试",
            ApiErrorKind::Address => "地址错误：无法连接服务商，请检查 baseUrl 与网络（公网地址必须 https）",
            ApiErrorKind::Unknown => "连接异常：服务商返回了未预期的响应，请稍后重试",
        }
    }
}

/// 单个可选模型（id + 服务商标注的上下文窗口；未标注为 None，禁止猜测）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub id: String,
    pub context_window: Option<i64>,
}

/// 探测结果：延迟与可用模型（测试连接与拉模型列表共用一次请求）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelProbe {
    pub latency_ms: u64,
    pub models: Vec<ModelInfo>,
}

#[derive(Debug, thiserror::Error)]
pub enum ProviderApiError {
    #[error("{kind:?}: {detail}")]
    Api {
        kind: ApiErrorKind,
        detail: String,
    },
}

impl ProviderApiError {
    pub fn kind(&self) -> ApiErrorKind {
        match self {
            ProviderApiError::Api { kind, .. } => *kind,
        }
    }
}

fn api_err(kind: ApiErrorKind, detail: impl Into<String>) -> ProviderApiError {
    ProviderApiError::Api {
        kind,
        detail: detail.into(),
    }
}

/// 私网 / 回环 / 链路本地主机判定（保守按主机名字面判断，不做 DNS 解析）。
pub fn is_private_host(host: &str) -> bool {
    let h = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if h.is_empty() {
        return true;
    }
    if h == "localhost" || h.ends_with(".local") || h.ends_with(".lan") || h.ends_with(".internal") {
        return true;
    }
    // M5 修复轮 P1-26：IPv6 ULA/链路本地/回环仅对 IPv6 字面量判定——
    // 旧实现对域名 starts_with("fc"/"fd") 误判（fcdomain.com 被当私网放行明文）。
    let is_ipv6_literal = h.contains(':') || h.starts_with('[');
    if is_ipv6_literal {
        let core = h.trim_start_matches('[').trim_end_matches(']');
        if core == "::1" || core.starts_with("fe80:") || core.starts_with("fc") || core.starts_with("fd") {
            return true;
        }
    }
    // IPv4 字面量（含 0.0.0.0 / CGNAT 100.64/10 / 基准测试段 198.18/15）
    if let Ok(ip) = h.parse::<std::net::Ipv4Addr>() {
        let o = ip.octets();
        return o[0] == 0
            || o[0] == 127
            || o[0] == 10
            || (o[0] == 100 && (64..=127).contains(&o[1]))
            || (o[0] == 172 && (16..=31).contains(&o[1]))
            || (o[0] == 192 && o[1] == 168)
            || (o[0] == 169 && o[1] == 254)
            || (o[0] == 198 && (18..=19).contains(&o[1]));
    }
    false
}

/// URL 安全策略：非私网地址强制 https；私网 http 需用户显式勾选。
pub fn check_base_url(base_url: &str, allow_private_http: bool) -> Result<(), ProviderApiError> {
    let trimmed = base_url.trim();
    if trimmed.is_empty() {
        return Err(api_err(ApiErrorKind::Address, "baseUrl 不能为空"));
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|e| api_err(ApiErrorKind::Address, format!("baseUrl 非法：{e}")))?;
    let scheme = parsed.scheme();
    let host = parsed.host_str().unwrap_or("");
    if host.is_empty() {
        return Err(api_err(ApiErrorKind::Address, "baseUrl 缺少主机名"));
    }
    // M5 修复轮 P1-26：拒绝内嵌认证/密钥形态——user:pass@、?api_key=、# 片段。
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(api_err(
            ApiErrorKind::Address,
            "baseUrl 不允许携带 user:pass@ 认证串（防凭据劫持）",
        ));
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(api_err(
            ApiErrorKind::Address,
            "baseUrl 不允许携带查询参数或片段（防内嵌 api_key）",
        ));
    }
    match scheme {
        "https" => Ok(()),
        "http" => {
            if is_private_host(host) {
                if allow_private_http {
                    Ok(())
                } else {
                    Err(api_err(
                        ApiErrorKind::Address,
                        "私网 http 地址需要在「允许局域网明文连接」中显式勾选并确认风险",
                    ))
                }
            } else {
                Err(api_err(
                    ApiErrorKind::Address,
                    "公网地址必须使用 https",
                ))
            }
        }
        other => Err(api_err(
            ApiErrorKind::Address,
            format!("不支持的协议 {other}，只支持 https（私网可 http）"),
        )),
    }
}

/// M5 修复轮 P1-29：重定向仅允许 https 且与初始 host 相同（防 302 重定向 SSRF/劫持）。
pub fn same_host_redirect_policy(first_url: &str) -> reqwest::redirect::Policy {
    let host = url::Url::parse(first_url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase()))
        .unwrap_or_default();
    reqwest::redirect::Policy::custom(move |attempt| {
        let prev_same = attempt
            .url()
            .host_str()
            .map(|h| h.eq_ignore_ascii_case(&host))
            .unwrap_or(false);
        if attempt.url().scheme() == "https" && prev_same {
            attempt.follow()
        } else {
            attempt.stop()
        }
    })
}

/// 兼容用户把完整端点粘进来的情况（移植自桌面 engine/router.rs）。
pub fn normalize_base_url(base: &str) -> String {
    let trimmed = base.trim().trim_end_matches('/');
    let stripped = trimmed
        .strip_suffix("/chat/completions")
        .unwrap_or(trimmed);
    stripped.trim_end_matches('/').to_string()
}

/// HTTP 状态码 → 错误分类。
pub fn classify_status(status: u16) -> ApiErrorKind {
    match status {
        401 | 403 => ApiErrorKind::Auth,
        429 => ApiErrorKind::RateLimited,
        _ => ApiErrorKind::Unknown,
    }
}

/// reqwest 传输层错误 → 错误分类。
pub fn classify_transport(err: &reqwest::Error) -> ApiErrorKind {
    if err.is_timeout() {
        ApiErrorKind::Timeout
    } else if err.is_connect() || err.is_request() || err.is_builder() {
        ApiErrorKind::Address
    } else {
        ApiErrorKind::Unknown
    }
}

const PROBE_TIMEOUT: Duration = Duration::from_secs(15);

/// 从模型对象提取服务商标注的上下文窗口；未标注返回 None（禁止猜测）。
fn extract_context_window(v: &serde_json::Value) -> Option<i64> {
    for key in [
        "context_length",
        "max_context_length",
        "context_window",
        "max_context_len",
    ] {
        if let Some(n) = v.get(key).and_then(|x| x.as_i64()) {
            if n > 0 {
                return Some(n);
            }
        }
    }
    None
}

/// 带 Key 探测 `{base}/models`：返回延迟与模型列表（测试连接与拉模型共用）。
pub async fn probe_models(
    base_url: &str,
    api_key: Option<&str>,
    allow_private_http: bool,
) -> Result<ModelProbe, ProviderApiError> {
    check_base_url(base_url, allow_private_http)?;
    let url = format!("{}/models", normalize_base_url(base_url));
    let client = reqwest::Client::builder()
        .timeout(PROBE_TIMEOUT)
        // M5 修复轮 P1-29：重定向仅同 host https（防 302 重定向 SSRF）+ 响应体限流。
        .redirect(same_host_redirect_policy(&url))
        .build()
        .map_err(|e| api_err(ApiErrorKind::Address, format!("HTTP 客户端初始化失败：{e}")))?;

    let mut req = client.get(&url);
    if let Some(key) = api_key.filter(|k| !k.trim().is_empty()) {
        req = req.bearer_auth(key.trim());
    }

    let started = Instant::now();
    let resp = req
        .send()
        .await
        .map_err(|e| api_err(classify_transport(&e), format!("请求失败：{e}")))?;
    let latency_ms = started.elapsed().as_millis() as u64;
    let status = resp.status();
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err(api_err(ApiErrorKind::RateLimited, "HTTP 429"));
    }
    if status.as_u16() == 401 || status.as_u16() == 403 {
        return Err(api_err(ApiErrorKind::Auth, format!("HTTP {status}")));
    }
    if !status.is_success() {
        return Err(api_err(
            classify_status(status.as_u16()),
            format!("HTTP {status}"),
        ));
    }

    // M5 修复轮 P1-29：响应限流——models 清单 4MB 封顶，防超大响应耗尽内存。
    const MAX_MODELS_BYTES: usize = 4 * 1024 * 1024;
    if resp
        .content_length()
        .map(|l| l as usize > MAX_MODELS_BYTES)
        .unwrap_or(false)
    {
        return Err(api_err(ApiErrorKind::Unknown, "模型清单响应超出大小上限"));
    }
    let raw = resp
        .bytes()
        .await
        .map_err(|e| api_err(ApiErrorKind::Unknown, format!("响应读取失败：{e}")))?;
    if raw.len() > MAX_MODELS_BYTES {
        return Err(api_err(ApiErrorKind::Unknown, "模型清单响应超出大小上限"));
    }
    let body: serde_json::Value = serde_json::from_slice(&raw)
        .map_err(|e| api_err(ApiErrorKind::Unknown, format!("响应解析失败：{e}")))?;

    let list = body
        .get("data")
        .and_then(|d| d.as_array())
        .ok_or_else(|| api_err(ApiErrorKind::Unknown, "响应格式异常：缺少 data 模型数组（非 OpenAI 兼容 /models 响应）"))?;
    let mut models: Vec<ModelInfo> = Vec::with_capacity(list.len());
    for item in list {
        let id = match item.get("id").and_then(|x| x.as_str()) {
            Some(s) if !s.is_empty() => s.to_string(),
            _ => continue,
        };
        models.push(ModelInfo {
            id,
            context_window: extract_context_window(item),
        });
    }
    models.sort_by(|a, b| a.id.cmp(&b.id));
    models.dedup_by(|a, b| a.id == b.id);
    Ok(ModelProbe {
        latency_ms,
        models,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_host_detection() {
        assert!(is_private_host("localhost"));
        assert!(is_private_host("127.0.0.1"));
        assert!(is_private_host("10.0.0.5"));
        assert!(is_private_host("172.16.3.4"));
        assert!(is_private_host("192.168.1.1"));
        assert!(is_private_host("169.254.1.1"));
        assert!(is_private_host("192.168.1.1.")); // 带尾点
        assert!(is_private_host("::1"));
        assert!(is_private_host("nas.local"));
        assert!(is_private_host("box.lan"));
        assert!(!is_private_host("api.deepseek.com"));
        assert!(!is_private_host("172.32.0.1")); // 不在 172.16/12
        assert!(!is_private_host("11.0.0.1"));
    }

    /// M5 修复轮 P1-26：域名 fc/fd 前缀不得误判私网；CGNAT/0.0.0.0/基准段判私网。
    #[test]
    fn private_host_fc_prefix_domain_and_cgnat() {
        assert!(!is_private_host("fcdomain.com"), "域名 fc 前缀不是 IPv6 ULA");
        assert!(!is_private_host("fdcdn.example"), "域名 fd 前缀不是 IPv6 ULA");
        assert!(is_private_host("fd00::1"));
        assert!(is_private_host("fc00::abcd"));
        assert!(is_private_host("0.0.0.0"));
        assert!(is_private_host("100.64.0.1"), "CGNAT 100.64/10 判私网");
        assert!(is_private_host("100.127.255.255"));
        assert!(!is_private_host("100.128.0.1"), "CGNAT 上界之外");
        assert!(is_private_host("198.18.0.1"), "基准测试段 198.18/15 判私网");
    }

    /// M5 修复轮 P1-26：base_url 内嵌 user:pass@、?api_key=、# 片段一律拒绝（防劫持/内嵌 Key）。
    #[test]
    fn check_base_url_rejects_embedded_credential() {
        assert!(check_base_url("https://user:pass@api.deepseek.com/v1", false).is_err());
        assert!(check_base_url("https://user@api.deepseek.com/v1", false).is_err());
        assert!(check_base_url("https://api.deepseek.com/v1?api_key=abc", false).is_err());
        assert!(check_base_url("https://api.deepseek.com/v1#x", false).is_err());
        assert!(check_base_url("https://api.deepseek.com/v1", false).is_ok());
    }

    #[test]
    fn url_policy_forces_https_on_public_hosts() {
        assert!(check_base_url("https://api.deepseek.com/v1", false).is_ok());
        let err = check_base_url("http://api.deepseek.com/v1", false).unwrap_err();
        assert_eq!(err.kind(), ApiErrorKind::Address);
        // 私网 http：默认拒绝，勾选后放行
        assert!(check_base_url("http://192.168.1.5:11434/v1", false).is_err());
        assert!(check_base_url("http://192.168.1.5:11434/v1", true).is_ok());
        assert!(check_base_url("http://localhost:11434/v1", true).is_ok());
        // 非 http(s) 与空值
        assert!(check_base_url("ftp://x/v1", true).is_err());
        assert!(check_base_url("", true).is_err());
        assert!(check_base_url("not a url", true).is_err());
    }

    #[test]
    fn error_kind_messages_are_actionable() {
        for k in [
            ApiErrorKind::Auth,
            ApiErrorKind::RateLimited,
            ApiErrorKind::Timeout,
            ApiErrorKind::Address,
            ApiErrorKind::Unknown,
        ] {
            assert!(k.message().len() > 8);
        }
        assert_eq!(classify_status(401), ApiErrorKind::Auth);
        assert_eq!(classify_status(403), ApiErrorKind::Auth);
        assert_eq!(classify_status(429), ApiErrorKind::RateLimited);
        assert_eq!(classify_status(500), ApiErrorKind::Unknown);
    }

    #[test]
    fn normalize_base_url_handles_full_endpoint() {
        assert_eq!(
            normalize_base_url("https://x.com/v1/chat/completions"),
            "https://x.com/v1"
        );
        assert_eq!(normalize_base_url("https://x.com/v1/"), "https://x.com/v1");
    }

    #[test]
    fn context_window_only_taken_when_declared() {
        let declared = serde_json::json!({"id": "m", "context_length": 131072});
        assert_eq!(extract_context_window(&declared), Some(131072));
        let none = serde_json::json!({"id": "m"});
        assert_eq!(extract_context_window(&none), None, "禁止猜测窗口大小");
        let zero = serde_json::json!({"id": "m", "context_length": 0});
        assert_eq!(extract_context_window(&zero), None);
    }
}
