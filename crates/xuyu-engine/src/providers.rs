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

    /// 细节（HTTP 状态码 / 传输错误原文等），回显给用户定位问题，不含 Key。
    pub fn detail(&self) -> &str {
        match self {
            ProviderApiError::Api { detail, .. } => detail,
        }
    }
}

fn api_err(kind: ApiErrorKind, detail: impl Into<String>) -> ProviderApiError {
    ProviderApiError::Api {
        kind,
        detail: detail.into(),
    }
}

/// 文本脱敏（日志/错误回显共用）：覆盖 api_key/apiKey/x-api-key 赋值形态、
/// Authorization Bearer/Basic、sk- 前缀 Key。服务商错误体回显 Key 时在此拦截，
/// 不让密钥进消息 meta、前端与日志。
pub fn redact_secrets(text: &str) -> String {
    use std::sync::OnceLock;
    static PATTERNS: OnceLock<Vec<(regex::Regex, &'static str)>> = OnceLock::new();
    let patterns = PATTERNS.get_or_init(|| {
        [
            (r#"(?i)\b(api[_-]?key|apikey|x-api-key|access[_-]?token|auth[_-]?token|secret|password|passwd)\b(\s*[:=]\s*"?)([^\s",}\]]+)"#, "$1$2***"),
            (r#"(?i)\b(authorization\s*[:=]\s*)(bearer|basic)\s+[^\s",}]+"#, "$1$2 ***"),
            (r#"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}"#, "$1 ***"),
            (r"\bsk-[A-Za-z0-9._-]{8,}", "sk-***"),
        ]
        .iter()
        .filter_map(|(pat, rep)| regex::Regex::new(pat).ok().map(|re| (re, *rep)))
        .collect()
    });
    let mut out = text.to_string();
    for (re, rep) in patterns {
        out = re.replace_all(&out, *rep).into_owned();
    }
    out
}

/// 私网 / 回环 / 链路本地主机判定（保守按主机名字面判断，不做 DNS 解析）。
pub fn is_private_host(host: &str) -> bool {
    let h = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if h.is_empty() {
        return true;
    }
    if h == "localhost"
        || h.ends_with(".localhost")
        || h.ends_with(".local")
        || h.ends_with(".lan")
        || h.ends_with(".internal")
    {
        return true;
    }
    // IPv6 字面量按地址段判定（旧实现只认 fe80: 前缀，漏 fe80::/10 其余地址
    // 与 ::ffff:127.0.0.1 这类 IPv4-mapped 写法；域名 fc/fd 前缀不误判）。
    let core = h.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = core.parse::<std::net::Ipv6Addr>() {
        if let Some(v4) = ip.to_ipv4_mapped() {
            return is_private_ipv4(v4);
        }
        let seg = ip.segments();
        return ip.is_loopback()
            || ip.is_unspecified()
            || ip.is_multicast()
            || (seg[0] & 0xfe00) == 0xfc00 // ULA fc00::/7
            || (seg[0] & 0xffc0) == 0xfe80 // link-local fe80::/10
            || (seg[0] == 0x2001 && seg[1] == 0x0db8); // 文档段
    }
    if let Ok(ip) = h.parse::<std::net::Ipv4Addr>() {
        return is_private_ipv4(ip);
    }
    false
}

fn is_private_ipv4(ip: std::net::Ipv4Addr) -> bool {
    let o = ip.octets();
    ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_multicast()
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip.is_unspecified()
        || o[0] == 0
        || o[0] >= 240
        || (o[0] == 100 && (64..=127).contains(&o[1])) // CGNAT 100.64/10
        || (o[0] == 198 && (18..=19).contains(&o[1])) // 基准测试 198.18/15
        || (o[0] == 192 && o[1] == 0 && o[2] == 0) // 192.0.0.0/24 特殊用途
}

/// URL 安全策略：非私网地址强制 https；私网 http 需用户显式勾选。
pub fn check_base_url(base_url: &str, allow_private_http: bool) -> Result<(), ProviderApiError> {
    let trimmed = base_url.trim();
    if trimmed.len() > 2048 || trimmed.chars().any(|c| c.is_control()) {
        return Err(api_err(ApiErrorKind::Address, "baseUrl 过长或含控制字符"));
    }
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

/// 重定向策略（M5 修复轮 P1-29 + 中转站兼容）：禁止降级 http、禁止跳私网 host
/// （防 302 SSRF/劫持）；同 host 或 https 公网 host 放行——中转站常把
/// `https://x/models` 302 到 `https://www.x/v1/models`，旧「仅同 host」会停在
/// 3xx 被误报连接异常。
pub fn same_host_redirect_policy(first_url: &str) -> reqwest::redirect::Policy {
    let parsed = url::Url::parse(first_url).ok();
    let host = parsed
        .as_ref()
        .and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase()))
        .unwrap_or_default();
    let first_https = parsed.as_ref().map(|u| u.scheme() == "https").unwrap_or(true);
    let first_port = parsed.as_ref().and_then(|u| u.port_or_known_default());
    reqwest::redirect::Policy::custom(move |attempt| {
        // 自定义策略必须自己封顶次数：不查 previous 时重定向循环可耗满总超时。
        if attempt.previous().len() >= 10 {
            return attempt.stop();
        }
        let url = attempt.url();
        if !url.username().is_empty() || url.password().is_some() {
            return attempt.stop();
        }
        let target_host = url.host_str().unwrap_or("");
        let same_host = target_host.eq_ignore_ascii_case(&host);
        // 同 host 异端口 = 同一机器上的另一个服务，Key/正文不得被转过去。
        if same_host && url.port_or_known_default() != first_port {
            return attempt.stop();
        }
        let https_public = url.scheme() == "https" && !is_private_host(target_host);
        // 禁止 https→http 降级（同 host 也不行：reqwest 同 host 重定向保留
        // Authorization，降级即 Key 明文上路）。首跳本就是私网 http 时同 host 放行。
        let same_host_ok = same_host && (url.scheme() == "https" || !first_https);
        if https_public || same_host_ok {
            attempt.follow()
        } else {
            attempt.stop()
        }
    })
}

/// 流式封顶读响应体：边读边累计，超限立即停。旧实现先 `bytes()/text()/json()`
/// 整份进内存再查大小，无 Content-Length 的 chunked 大响应可耗尽内存。
pub async fn read_body_capped(resp: reqwest::Response, max: usize) -> Result<Vec<u8>, String> {
    if resp.content_length().map(|l| l as usize > max).unwrap_or(false) {
        return Err("响应超出大小上限".to_string());
    }
    let mut resp = resp;
    let mut buf: Vec<u8> = Vec::with_capacity(
        resp.content_length().map(|l| (l as usize).min(max)).unwrap_or(0),
    );
    while let Some(chunk) = resp.chunk().await.map_err(|e| e.to_string())? {
        if buf.len() + chunk.len() > max {
            return Err("响应超出大小上限".to_string());
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

/// 用户没写协议时补齐：中转站地址常被粘成 `api.xxx.com/v1`。
/// 私网 host 且用户已勾选允许明文时补 http（Ollama），其余一律 https。
pub fn ensure_scheme(base: &str, allow_private_http: bool) -> String {
    let trimmed = base.trim();
    if trimmed.contains("://") {
        return trimmed.to_string();
    }
    let rest = trimmed.trim_start_matches('/');
    let host_port = rest.split('/').next().unwrap_or("");
    let host = host_port
        .rsplit('@')
        .next()
        .unwrap_or(host_port)
        .split(':')
        .next()
        .unwrap_or("");
    if allow_private_http && is_private_host(host) {
        format!("http://{rest}")
    } else {
        format!("https://{rest}")
    }
}

/// 兼容用户把完整端点粘进来的情况：去掉尾斜杠与 `/chat/completions`、`/models`
/// 后缀（可叠加），没写协议时补 https。返回可直接拼 `/models`、`/chat/completions`
/// 的 base。
pub fn normalize_base_url(base: &str) -> String {
    normalize_base_url_allow(base, false)
}

/// 同 normalize_base_url，但无协议私网地址在用户已勾选时补 http 而非 https
/// （旧实现检查按 http 通过、拼接却补 https，Ollama 无协议地址必连不上）。
pub fn normalize_base_url_allow(base: &str, allow_private_http: bool) -> String {
    let mut s = ensure_scheme(base, allow_private_http);
    loop {
        let t = s.trim_end_matches('/').to_string();
        let stripped = t
            .strip_suffix("/chat/completions")
            .or_else(|| t.strip_suffix("/models"))
            .map(|x| x.to_string());
        match stripped {
            Some(x) if x != s => s = x,
            _ => {
                s = t;
                break;
            }
        }
    }
    s
}

/// `/models` 候选地址：先按用户填的 base 拼；base 不以 `/v1` 结尾时再备一个
/// `/v1/models`（很多中转站只给域名、接口在 /v1 下）。首选 404/405 时才试备选。
pub fn models_candidates(base: &str) -> Vec<String> {
    models_candidates_allow(base, false)
}

pub fn models_candidates_allow(base: &str, allow_private_http: bool) -> Vec<String> {
    let base = normalize_base_url_allow(base, allow_private_http);
    let mut out = vec![format!("{base}/models")];
    if !base.ends_with("/v1") {
        out.push(format!("{base}/v1/models"));
    }
    out
}

/// 全仓统一 HTTP 客户端构建（探测 / 聊天 / 插件市场 / 更新共用）。
///
/// 根因修复：reqwest 0.13 的 `rustls` feature 走 rustls-platform-verifier，
/// Android 上必须先用 JNI 初始化并打包其 Kotlin 组件；本工程两者都没做，
/// 首次 https 请求在 TLS 验签时 panic（expect
/// "Expect rustls-platform-verifier to be initialized"），async Tauri command
/// 任务死掉、invoke 永不返回，前端「测试连接/更新可用模型」一直转圈。
/// 这里给 reqwest 预配置 rustls ClientConfig（内置 Mozilla 根证书
/// webpki-root-certs），不再依赖平台 verifier，Android/桌面行为一致。
pub fn http_client(
    timeout: Duration,
    redirect: Option<reqwest::redirect::Policy>,
) -> Result<reqwest::Client, String> {
    use std::sync::OnceLock;
    static TLS: OnceLock<Result<rustls::ClientConfig, String>> = OnceLock::new();
    let tls = TLS
        .get_or_init(|| {
            let mut roots = rustls::RootCertStore::empty();
            roots.add_parsable_certificates(webpki_root_certs::TLS_SERVER_ROOT_CERTS.iter().cloned());
            let mut config = rustls::ClientConfig::builder_with_provider(std::sync::Arc::new(
                rustls::crypto::aws_lc_rs::default_provider(),
            ))
            .with_safe_default_protocol_versions()
            .map_err(|e| format!("TLS 初始化失败：{e}"))?
            .with_root_certificates(roots)
            .with_no_client_auth();
            config.alpn_protocols = vec![b"http/1.1".to_vec()];
            Ok(config)
        })
        .clone()?;
    let mut builder = reqwest::Client::builder()
        .timeout(timeout)
        .connect_timeout(timeout.min(Duration::from_secs(15)))
        .tls_backend_preconfigured(tls);
    if let Some(policy) = redirect {
        builder = builder.redirect(policy);
    }
    builder.build().map_err(|e| e.to_string())
}

/// HTTP 状态码 → 错误分类。
pub fn classify_status(status: u16) -> ApiErrorKind {
    match status {
        401 | 403 => ApiErrorKind::Auth,
        429 => ApiErrorKind::RateLimited,
        // 路径不存在：多半是 baseUrl 拼错（缺 /v1 或多了路径），归地址错误给可操作提示
        404 | 405 => ApiErrorKind::Address,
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
            if n > 0 && n <= 100_000_000 {
                return Some(n);
            }
        }
    }
    None
}

/// 带 Key 探测 `{base}/models`：返回延迟与模型列表（测试连接与拉模型共用）。
/// 总时限 15s 硬封顶（含候选地址重试）：任何路径都必须在 15s 内返回结果或
/// 中文错误，绝不让前端无限转圈。
pub async fn probe_models(
    base_url: &str,
    api_key: Option<&str>,
    allow_private_http: bool,
) -> Result<ModelProbe, ProviderApiError> {
    probe_models_with_timeout(base_url, api_key, allow_private_http, PROBE_TIMEOUT).await
}

async fn probe_models_with_timeout(
    base_url: &str,
    api_key: Option<&str>,
    allow_private_http: bool,
    budget: Duration,
) -> Result<ModelProbe, ProviderApiError> {
    let fut = probe_models_inner(base_url, api_key, allow_private_http, budget);
    match tokio::time::timeout(budget, fut).await {
        Ok(r) => r,
        Err(_) => Err(api_err(
            ApiErrorKind::Timeout,
            format!("{} 秒内无响应", budget.as_secs()),
        )),
    }
}

async fn probe_models_inner(
    base_url: &str,
    api_key: Option<&str>,
    allow_private_http: bool,
    budget: Duration,
) -> Result<ModelProbe, ProviderApiError> {
    let schemed = ensure_scheme(base_url, allow_private_http);
    check_base_url(&schemed, allow_private_http)?;
    let candidates = models_candidates_allow(&schemed, allow_private_http);
    let client = http_client(budget, Some(same_host_redirect_policy(&candidates[0])))
        .map_err(|e| api_err(ApiErrorKind::Address, format!("HTTP 客户端初始化失败：{e}")))?;

    let started = Instant::now();
    let mut last_not_found: Option<String> = None;
    let mut resp = None;
    for (i, url) in candidates.iter().enumerate() {
        let mut req = client.get(url);
        if let Some(key) = api_key.filter(|k| !k.trim().is_empty()) {
            req = req.bearer_auth(key.trim());
        }
        let r = req.send().await.map_err(|e| {
            if e.is_timeout() {
                api_err(
                    ApiErrorKind::Timeout,
                    format!("请求超时：{} 秒内无响应（{url}）", budget.as_secs().max(1)),
                )
            } else {
                api_err(classify_transport(&e), format!("请求 {url} 失败：{e}"))
            }
        })?;
        let code = r.status().as_u16();
        // base 没带 /v1 时首选常 404：试备选 /v1/models；其余状态立即定性返回
        if (code == 404 || code == 405) && i + 1 < candidates.len() {
            last_not_found = Some(format!("HTTP {code}（{url}）"));
            continue;
        }
        resp = Some(r);
        break;
    }
    let resp = resp.ok_or_else(|| api_err(ApiErrorKind::Address, "无可用候选地址"))?;
    let latency_ms = started.elapsed().as_millis() as u64;
    let status = resp.status();
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err(api_err(ApiErrorKind::RateLimited, "HTTP 429"));
    }
    if status.as_u16() == 401 || status.as_u16() == 403 {
        return Err(api_err(ApiErrorKind::Auth, format!("HTTP {status}")));
    }
    if !status.is_success() {
        let hint = match (status.as_u16(), &last_not_found) {
            (404 | 405, Some(prev)) => format!(
                "HTTP {status}，且 {prev} 也不存在：请检查 baseUrl（中转站通常形如 https://域名/v1）"
            ),
            (404 | 405, None) => {
                format!("HTTP {status}：接口路径不存在，请检查 baseUrl（通常形如 https://域名/v1）")
            }
            _ => format!("HTTP {status}"),
        };
        return Err(api_err(classify_status(status.as_u16()), hint));
    }

    // M5 修复轮 P1-29：响应限流——models 清单 4MB 封顶，防超大响应耗尽内存。
    const MAX_MODELS_BYTES: usize = 4 * 1024 * 1024;
    let raw = read_body_capped(resp, MAX_MODELS_BYTES)
        .await
        .map_err(|e| api_err(ApiErrorKind::Unknown, format!("响应读取失败：{e}")))?;
    let body: serde_json::Value = serde_json::from_slice(&raw)
        .map_err(|e| api_err(ApiErrorKind::Unknown, format!("响应解析失败：{e}")))?;

    let list = body
        .get("data")
        .and_then(|d| d.as_array())
        .ok_or_else(|| api_err(ApiErrorKind::Unknown, "响应格式异常：缺少 data 模型数组（非 OpenAI 兼容 /models 响应）"))?;
    let mut models: Vec<ModelInfo> = Vec::with_capacity(list.len().min(10_000));
    for item in list.iter().take(10_000) {
        let id = match item.get("id").and_then(|x| x.as_str()) {
            Some(s) if !s.is_empty() && s.len() <= 256 => s.to_string(),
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

    /// 中转站 baseUrl 各种粘法都必须拼对 /models。
    #[test]
    fn normalize_and_candidates_cover_relay_paste_forms() {
        // 带 /v1、尾斜杠：只拼一个候选
        assert_eq!(models_candidates("https://x.com/v1"), ["https://x.com/v1/models"]);
        assert_eq!(models_candidates("https://x.com/v1/"), ["https://x.com/v1/models"]);
        // 不带 /v1：先 /models，404 再 /v1/models
        assert_eq!(
            models_candidates("https://x.com"),
            ["https://x.com/models", "https://x.com/v1/models"]
        );
        assert_eq!(
            models_candidates("https://x.com/"),
            ["https://x.com/models", "https://x.com/v1/models"]
        );
        // 没写协议
        assert_eq!(models_candidates("api.x.com/v1"), ["https://api.x.com/v1/models"]);
        assert_eq!(ensure_scheme("192.168.1.5:11434/v1", true), "http://192.168.1.5:11434/v1");
        assert_eq!(ensure_scheme("192.168.1.5:11434/v1", false), "https://192.168.1.5:11434/v1");
        // 粘了完整端点
        assert_eq!(normalize_base_url("https://x.com/v1/models"), "https://x.com/v1");
        assert_eq!(normalize_base_url("https://x.com/v1/models/"), "https://x.com/v1");
        assert_eq!(normalize_base_url(" https://x.com/v1/chat/completions/ "), "https://x.com/v1");
        // 404 归地址错误（可操作），不是「连接异常」
        assert_eq!(classify_status(404), ApiErrorKind::Address);
    }

    /// TLS 预配置客户端必须能构建（旧默认构建在 Android 未初始化
    /// platform-verifier 时 panic；这里构建路径与平台无关）。
    #[test]
    fn http_client_builds_with_preconfigured_tls() {
        assert!(http_client(Duration::from_secs(15), None).is_ok());
    }

    /// 本地 mock HTTP 服务：按路径表回响应，记录请求行与 Authorization。
    fn mock_server(
        routes: Vec<(&'static str, u16, &'static str)>,
    ) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen2 = seen.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let routes = routes.clone();
                let seen = seen2.clone();
                std::thread::spawn(move || {
                    let mut buf = [0u8; 4096];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let path = req.split_whitespace().nth(1).unwrap_or("").to_string();
                    seen.lock().unwrap().push(req);
                    if path.contains("hang") {
                        std::thread::sleep(Duration::from_secs(30));
                        return;
                    }
                    let (code, body) = routes
                        .iter()
                        .find(|(p, _, _)| *p == path)
                        .map(|(_, c, b)| (*c, *b))
                        .unwrap_or((404, "{\"error\":\"not found\"}"));
                    let resp = format!(
                        "HTTP/1.1 {code} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes());
                });
            }
        });
        (format!("http://{addr}"), seen)
    }

    const MODELS_JSON: &str = r#"{"data":[{"id":"m-b"},{"id":"m-a","context_length":131072}]}"#;

    #[tokio::test]
    async fn probe_ok_with_v1_and_bearer() {
        let (base, seen) = mock_server(vec![("/v1/models", 200, MODELS_JSON)]);
        let probe = probe_models(&format!("{base}/v1/"), Some("sk-test"), true)
            .await
            .unwrap();
        assert_eq!(probe.models.len(), 2);
        assert_eq!(probe.models[0].id, "m-a");
        assert_eq!(probe.models[0].context_window, Some(131072));
        let reqs = seen.lock().unwrap();
        assert!(reqs[0].starts_with("GET /v1/models"), "实际请求行: {}", reqs[0]);
        assert!(reqs[0].to_lowercase().contains("authorization: bearer sk-test"));
    }

    #[tokio::test]
    async fn probe_retries_v1_when_base_has_no_v1() {
        let (base, seen) = mock_server(vec![("/v1/models", 200, MODELS_JSON)]);
        // base 不带 /v1：/models 404 后自动试 /v1/models
        let probe = probe_models(&base, Some("sk-test"), true).await.unwrap();
        assert_eq!(probe.models.len(), 2);
        let paths: Vec<String> = seen
            .lock()
            .unwrap()
            .iter()
            .map(|r| r.split_whitespace().nth(1).unwrap_or("").to_string())
            .collect();
        assert_eq!(paths, ["/models", "/v1/models"]);
    }

    #[tokio::test]
    async fn probe_401_is_auth_and_404_is_address() {
        let (base, _) = mock_server(vec![("/v1/models", 401, "{}")]);
        let err = probe_models(&format!("{base}/v1"), Some("bad"), true)
            .await
            .unwrap_err();
        assert_eq!(err.kind(), ApiErrorKind::Auth);
        assert!(err.detail().contains("401"));

        let (base, _) = mock_server(vec![]);
        let err = probe_models(&base, Some("k"), true).await.unwrap_err();
        assert_eq!(err.kind(), ApiErrorKind::Address);
        assert!(err.detail().contains("404"), "detail: {}", err.detail());
    }

    #[tokio::test]
    async fn probe_hanging_server_times_out_with_chinese_error() {
        // 首选候选 /hang/models 命中 mock 的 hang 分支（30s 不响应），
        // 预算 800ms 必须封顶返回 Timeout，而不是无限等待。
        let (base, _) = mock_server(vec![]);
        let started = Instant::now();
        let err = probe_models_with_timeout(
            &format!("{base}/hang"),
            None,
            true,
            Duration::from_millis(800),
        )
        .await
        .unwrap_err();
        assert_eq!(err.kind(), ApiErrorKind::Timeout);
        assert!(err.detail().contains("无响应"), "detail: {}", err.detail());
        assert!(started.elapsed() < Duration::from_secs(5), "耗时 {:?}", started.elapsed());
    }
}
