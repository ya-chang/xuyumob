// ModelRouter.ts → router.rs
// OpenAI 兼容 SSE 流式解析：reqwest 流式读取 → 按 data: 行切分 → [DONE] 结束。
// 2.2.13：去掉「失败/空响应静默换兜底台词」语义——失败就是失败，返回 Err 由前端说人话。

use futures_util::StreamExt;
use reqwest::Client;
use serde::Serialize;
use serde_json::{json, Value};
use tokio::sync::mpsc::UnboundedSender;
use tokio::time::Duration;

use crate::engine::sampling::SamplingParams;

#[derive(Debug, Clone)]
pub struct ChatRequest {
    pub messages: Vec<Value>,
    pub provider: String,
    pub model: String,
    pub temperature: f64,
    /// None = 不传 max_tokens（未设上限）；Some(n) 原样传，不钳制。
    pub max_tokens: Option<u64>,
    pub api_key: Option<String>,
    pub base_url: Option<String>,
    /// 私网 http 是否经用户显式勾选（壳层从 provider meta 传入；引擎不再
    /// 按 host 私网与否自作主张放行——旧实现是同义反复，等于没复检）。
    pub allow_private_http: bool,
    pub sampling: SamplingParams,
}

fn round2(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

// normalize_base_url 复用 providers.rs 同一份实现（兼容完整端点粘贴），勿再复制。
use crate::providers::normalize_base_url_allow;
#[cfg(test)]
use crate::providers::normalize_base_url;

fn endpoint(request: &ChatRequest) -> Result<(String, String), String> {
    // 移植注：桌面端此处按 provider 名回查全局 provider 表（store::models）。
    // 移动端 Key 只在 Rust/Keystore、配置在 providers 表，均由壳层解析好后
    // 显式传入 base_url/api_key，引擎不持有任何全局密钥表。
    let base = request
        .base_url
        .clone()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "缺少服务商 baseUrl（请先在模型服务页完成绑定）".to_string())?;
    // 引擎层复检地址安全：公网 http 一律拒绝（Key 不得明文上路）；
    // 私网 http 仅当壳层传入用户显式勾选（allow_private_http）才放行。
    let schemed = crate::providers::ensure_scheme(&base, request.allow_private_http);
    crate::providers::check_base_url(&schemed, request.allow_private_http)
        .map_err(|e| format!("服务商地址不安全：{}", e.detail()))?;
    let api_key = request.api_key.clone().filter(|value| !value.is_empty()).unwrap_or_default();
    Ok((
        format!(
            "{}/chat/completions",
            normalize_base_url_allow(&base, request.allow_private_http)
        ),
        api_key,
    ))
}

fn request_body(request: &ChatRequest, stream: bool) -> Value {
    let mut body = json!({
        "model": request.model,
        "messages": request.messages,
        "temperature": request.sampling.temperature,
        "top_p": round2(request.sampling.top_p),
        "max_tokens": request.max_tokens,
        "frequency_penalty": request.sampling.frequency_penalty,
        "presence_penalty": request.sampling.presence_penalty,
        "stream": stream
    });
    if request.max_tokens.is_none() {
        // 未设单轮上限：不传 max_tokens，避免服务商按小默认值截断长回复。
        if let Some(obj) = body.as_object_mut() {
            obj.remove("max_tokens");
        }
    }
    if stream {
        // M2 审计③：流式必须显式请求 usage，否则大多数服务商流里不回传用量。
        body["stream_options"] = json!({ "include_usage": true });
    }
    body
}

/// 不带 stream_options 的降级请求体（个别中转/Ollama 网关不认该参数）。
fn request_body_no_stream_options(request: &ChatRequest, stream: bool) -> Value {
    let mut body = request_body(request, stream);
    body.as_object_mut().map(|map| map.remove("stream_options"));
    body
}

fn client(url: &str) -> Result<Client, String> {
    // 统一走 providers::http_client（预配置 rustls 根证书；reqwest 默认
    // platform-verifier 在 Android 未初始化会 panic，见 providers 注释）。
    // 重定向策略与探测同口径：禁 https→http 降级、禁跳私网（旧默认策略
    // 同 host 降级保留 Authorization，Key 会明文发出）。
    crate::providers::http_client(
        Duration::from_secs(300),
        Some(crate::providers::same_host_redirect_policy(url)),
    )
}

/// 错误响应体封顶读取 + 截断回显（整份 text() 既耗内存又把服务商回显原样落库）。
async fn error_body(resp: reqwest::Response, api_key: &str) -> String {
    let bytes = crate::providers::read_body_capped(resp, 8192)
        .await
        .unwrap_or_default();
    let text = String::from_utf8_lossy(&bytes).into_owned();
    // 服务商可能在错误体里回显 Key：先按本请求 Key 精确替换，再走通用脱敏。
    let text = if api_key.len() >= 4 {
        text.replace(api_key, "***")
    } else {
        text
    };
    crate::providers::redact_secrets(&text).chars().take(500).collect()
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
    /// M5 修复轮 P1-14：解析服务商返回的缓存命中量（prompt_tokens_details.cached_tokens），
    /// 真实解析、服务商未返回则 None（不估算冒充）。
    pub cached_tokens: Option<u64>,
}

fn parse_usage(value: &Value) -> Option<TokenUsage> {
    let usage = value.get("usage")?;
    // 服务商回传值不可信：钳制量级防 prompt+completion 溢出、落库 as i64 变负。
    let clamp = |n: u64| n.min(1_000_000_000_000);
    let prompt = clamp(
        usage
            .get("prompt_tokens")
            .or_else(|| usage.get("input_tokens"))
            .and_then(Value::as_u64)
            .unwrap_or(0),
    );
    let completion = clamp(
        usage
            .get("completion_tokens")
            .or_else(|| usage.get("output_tokens"))
            .and_then(Value::as_u64)
            .unwrap_or(0),
    );
    let total = clamp(
        usage
            .get("total_tokens")
            .and_then(Value::as_u64)
            .unwrap_or_else(|| prompt.saturating_add(completion)),
    );
    if prompt == 0 && completion == 0 && total == 0 {
        return None;
    }
    // M5 修复轮 P1-14：缓存命中量真实解析（OpenAI 系 prompt_tokens_details.cached_tokens），
    // 服务商未返回则 None（不估算冒充）。
    let cached = usage
        .get("prompt_tokens_details")
        .or_else(|| usage.get("input_tokens_details"))
        .and_then(|d| d.get("cached_tokens"))
        .and_then(Value::as_u64)
        .map(clamp);
    Some(TokenUsage {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: total,
        cached_tokens: cached,
    })
}

/// 一个模型流增量：正文 或 思考过程。
/// 豆包/火山方舟、DeepSeek-R1 等思考模型会先吐 `reasoning_content`（工作痕迹），
/// 正文才走 `content`；两者必须分开透传，否则思考过程会被拼进正文或整段丢弃。
/// 退避重试提示（前端显示「连接不稳，正在重试」）：attempt 为即将进行的
/// 第几次重试（1 起），delay_ms 为本次等待时长，reason 为人话原因
/// （限流/服务繁忙/网络波动），不带服务商原文防泄露细节。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryNotice {
    pub attempt: u32,
    pub max_attempts: u32,
    pub delay_ms: u64,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ModelDelta {
    Content(String),
    Reasoning(String),
    /// M5 修复轮 P1-12：usage 一解析到即透传（空正文报错/用户停止时已计费不丢）。
    Usage(TokenUsage),
    /// 429/5xx/网络错误退避重试前发出（此前重试全程静默，用户只看到转圈）。
    Retry(RetryNotice),
}

/// 解析一行 SSE 文本；返回 (正文增量, 思考增量, 是否收到 [DONE], token 用量)。
/// 商家之间格式有差异：有的带 `data:` 前缀，有的在末尾补 `\r`，一律容忍。
fn parse_sse_line(line: &str) -> (Option<String>, Option<String>, bool, Option<TokenUsage>) {
    let Some(data) = line.trim().strip_prefix("data:") else {
        return (None, None, false, None);
    };
    let data = data.trim();
    if data.is_empty() {
        return (None, None, false, None);
    }
    if data == "[DONE]" {
        return (None, None, true, None);
    }
    let Ok(parsed) = serde_json::from_str::<Value>(data) else {
        return (None, None, false, None);
    };
    let usage = parse_usage(&parsed);
    let delta = parsed
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first())
        .and_then(|choice| choice.get("delta"));
    let content = delta
        .and_then(|delta| delta.get("content"))
        .and_then(Value::as_str)
        .filter(|delta| !delta.is_empty())
        .map(|delta| delta.to_string());
    // 思考过程：豆包/火山方舟用 reasoning_content，个别商家用 reasoning
    let reasoning = delta
        .and_then(|delta| {
            delta
                .get("reasoning_content")
                .or_else(|| delta.get("reasoning"))
        })
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(|text| text.to_string());
    (content, reasoning, false, usage)
}


/// 1.0.3：部分中转站把思考以 <think>…</think> 内联进 content（无 reasoning_content），
/// 必须剥离进 Reasoning 通道，绝不混排进朋友正文。流式跨 chunk 用状态机。
#[derive(Default)]
struct ThinkSplitter {
    in_think: bool,
    pending: String,
}
impl ThinkSplitter {
    fn feed(&mut self, text: &str) -> (String, String) {
        self.pending.push_str(text);
        let mut content = String::new();
        let mut reasoning = String::new();
        loop {
            if self.in_think {
                if let Some(i) = self.pending.find("</think>") {
                    reasoning.push_str(&self.pending[..i]);
                    self.pending.drain(..i + 8);
                    self.in_think = false;
                } else {
                    let keep = self.pending.len().saturating_sub(7);
                    let cut = (0..=keep).rev().find(|&i| self.pending.is_char_boundary(i)).unwrap_or(0);
                    reasoning.push_str(&self.pending[..cut]);
                    self.pending.drain(..cut);
                    break;
                }
            } else if let Some(i) = self.pending.find("<think>") {
                content.push_str(&self.pending[..i]);
                self.pending.drain(..i + 7);
                self.in_think = true;
            } else {
                let keep = self.pending.len().saturating_sub(6);
                let cut = (0..=keep).rev().find(|&i| self.pending.is_char_boundary(i)).unwrap_or(0);
                content.push_str(&self.pending[..cut]);
                self.pending.drain(..cut);
                break;
            }
        }
        (content, reasoning)
    }
    fn finish(&mut self) -> (String, String) {
        let rest = std::mem::take(&mut self.pending);
        if self.in_think { (String::new(), rest) } else { (rest, String::new()) }
    }
}

fn strip_think(text: &str) -> String {
    let mut sp = ThinkSplitter::default();
    let (a, _) = sp.feed(text);
    let (b, _) = sp.finish();
    format!("{a}{b}").trim().to_string()
}

// ---- 1.0.20 限流/瞬时故障退避重试（记忆数据审计第 9 项） ----
// 429 / 5xx / 网络错误指数退避重试至多 MAX_RETRIES 次，尊重 Retry-After
// （封顶 30s，且不低于指数退避下限防 Retry-After: 0 打爆中转）；401、
// 上下文过长、额度耗尽等永久错误不重试；流式已收到任何增量（正文/思考/
// usage）后不重试，防重复内容与重复计费。决策抽成纯函数 retry_delay
// 以便单测，调用方只负责按返回时长 sleep 后重发同一请求。

const MAX_RETRIES: u32 = 3;
const RETRY_BASE_MS: u64 = 500;
const RETRY_AFTER_CAP: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RetryFailure {
    Http {
        status: u16,
        /// 错误体表明永久失败（上下文过长/额度耗尽），同状态码也不重试。
        permanent: bool,
        retry_after: Option<Duration>,
    },
    /// 发送阶段或出字前流中断的网络错误。
    Network,
}

/// 纯决策：retries_done 为已完成的重试次数；返回下一次重试前的等待时长，
/// None = 不重试（永久错误 / 已出字 / 次数用尽）。
fn retry_delay(retries_done: u32, failure: &RetryFailure, emitted: bool) -> Option<Duration> {
    if emitted || retries_done >= MAX_RETRIES {
        return None;
    }
    let retry_after = match *failure {
        RetryFailure::Network => None,
        RetryFailure::Http {
            status,
            permanent,
            retry_after,
        } => {
            if permanent || !(status == 429 || (500..=599).contains(&status)) {
                return None;
            }
            retry_after
        }
    };
    let backoff = Duration::from_millis(RETRY_BASE_MS << retries_done); // 0.5s / 1s / 2s
    Some(match retry_after {
        Some(after) => backoff.max(after.min(RETRY_AFTER_CAP)),
        None => backoff,
    })
}

/// 重试原因人话化：只给类别不给服务商原文（错误体可能含账号/额度细节）。
fn retry_reason(failure: &RetryFailure) -> &'static str {
    match failure {
        RetryFailure::Network => "网络波动",
        RetryFailure::Http { status: 429, .. } => "请求太频繁（限流）",
        RetryFailure::Http { .. } => "服务繁忙",
    }
}

/// Retry-After 两种形态：delta-seconds 与 HTTP-date（RFC 2822 兼容解析）。
fn parse_retry_after(value: &str, now: chrono::DateTime<chrono::Utc>) -> Option<Duration> {
    let value = value.trim();
    if let Ok(secs) = value.parse::<u64>() {
        return Some(Duration::from_secs(secs));
    }
    let when = chrono::DateTime::parse_from_rfc2822(value).ok()?;
    let diff = when.with_timezone(&chrono::Utc) - now;
    Some(diff.to_std().unwrap_or(Duration::ZERO))
}

fn retry_after_of(response: &reqwest::Response) -> Option<Duration> {
    response
        .headers()
        .get(reqwest::header::RETRY_AFTER)?
        .to_str()
        .ok()
        .and_then(|value| parse_retry_after(value, chrono::Utc::now()))
}

/// 错误体永久失败判定：上下文过长重试只会再超限；额度耗尽重试不会自愈。
/// 只认明确短语——裸 "quota" 可能是可恢复的速率配额，不在此列。
fn is_permanent_error_body(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    [
        "context_length",
        "context length",
        "maximum context",
        "too many tokens",
        "prompt is too long",
        "insufficient_quota",
        "billing hard limit",
    ]
    .iter()
    .any(|phrase| lower.contains(phrase))
        || text.contains("上下文过长")
        || text.contains("余额不足")
        || text.contains("额度不足")
}

/// 发送阶段网络错误是否值得重试：连接失败/发送中断属瞬时故障；超时已等满
/// 时限、builder 配置错误、重定向策略拒绝重试也不会变好，均不重试。
fn is_retryable_send_error(error: &reqwest::Error) -> bool {
    (error.is_connect() || error.is_request()) && !error.is_timeout()
}

/// 单次尝试的失败形态：Downgrade = 400 参数类拒绝，去掉 stream_options
/// 立即重发（不占退避重试次数）；Failed 带退避决策所需信息，failure 为
/// None 表示不可重试的致命错误。
enum AttemptError {
    Downgrade,
    Failed {
        failure: Option<RetryFailure>,
        emitted: bool,
        message: String,
    },
}

impl AttemptError {
    fn fatal(message: String) -> Self {
        AttemptError::Failed {
            failure: None,
            emitted: false,
            message,
        }
    }
}

/// 流式调用：每解析出一个增量就通过 tx 推送（正文与思考过程分开），
/// 返回完整正文与 token 用量。
/// 用量只认服务商在流里真实回传的 usage（M2 审计③：请求带 stream_options.include_usage，
/// 不认该参数的服务商以 4xx 拒绝时自动降级重试一次）；服务商不返回时为 None，
/// 由 UI 明示「服务商未返回用量」，不做任何本地估算（T5B）。
/// 降级重试不重复计费：第一次请求在参数校验阶段被拒，未产生模型输出，不构成计费调用。
/// 1.0.20：429/5xx/网络错误在未出字前指数退避重试（见 retry_delay）；
/// 已收到任何增量后失败直接返回，绝不重发造成重复内容/重复计费。
pub async fn chat_stream(
    request: &ChatRequest,
    tx: UnboundedSender<ModelDelta>,
) -> Result<(String, Option<TokenUsage>), String> {
    let (url, api_key) = endpoint(request)?;
    let mut retries_done = 0;
    let mut downgraded = false;
    loop {
        match chat_stream_attempt(request, &url, &api_key, &tx, downgraded).await {
            Ok(result) => return Ok(result),
            Err(AttemptError::Downgrade) if !downgraded => downgraded = true,
            Err(AttemptError::Failed {
                failure,
                emitted,
                message,
            }) => {
                let delay = failure
                    .as_ref()
                    .and_then(|failure| retry_delay(retries_done, failure, emitted));
                match delay {
                    Some(delay) => {
                        retries_done += 1;
                        // 重试提示事件：sleep 前先发，前端 typing 区即时显示，
                        // 不再让用户对着转圈猜是卡死还是在重试。
                        if let Some(failure) = failure.as_ref() {
                            let _ = tx.send(ModelDelta::Retry(RetryNotice {
                                attempt: retries_done,
                                max_attempts: MAX_RETRIES,
                                delay_ms: delay.as_millis() as u64,
                                reason: retry_reason(failure).to_string(),
                            }));
                        }
                        tokio::time::sleep(delay).await;
                    }
                    None => return Err(message),
                }
            }
            Err(AttemptError::Downgrade) => {
                return Err("API 调用失败: 400 参数被拒绝（降级后仍失败）".to_string())
            }
        }
    }
}

async fn chat_stream_attempt(
    request: &ChatRequest,
    url: &str,
    api_key: &str,
    tx: &UnboundedSender<ModelDelta>,
    downgraded: bool,
) -> Result<(String, Option<TokenUsage>), AttemptError> {
    // 本地中转站（custom）常免密，只填 baseUrl 不填 key；此时不发 Authorization，
    // 避免个别严格网关对 "Bearer " 空头直接拒绝。这里与 provider_models/probe 保持一致。
    let mut builder = client(url)
        .map_err(AttemptError::fatal)?
        .post(url.to_string())
        .header("Content-Type", "application/json");
    if !api_key.is_empty() {
        builder = builder.header("Authorization", format!("Bearer {api_key}"));
    }
    let body = if downgraded {
        request_body_no_stream_options(request, true)
    } else {
        request_body(request, true)
    };
    let response = builder.json(&body).send().await.map_err(|error| {
        let failure = is_retryable_send_error(&error).then_some(RetryFailure::Network);
        AttemptError::Failed {
            failure,
            emitted: false,
            message: format!("API 调用失败: {error}"),
        }
    })?;

    if !response.status().is_success() {
        let status = response.status();
        // Retry-After 必须在消费响应体前从头里取。
        let retry_after = retry_after_of(&response);
        let text = error_body(response, api_key).await;
        let permanent = is_permanent_error_body(&text);
        // 降级重试一次（M3 审计⑫收窄）：只对参数类 400（如不认 stream_options）降级；
        // 401 鉴权 / 上下文过长等永久错误不降级也不退避（见 retry_delay）。
        if status.as_u16() == 400 && !permanent && !downgraded {
            return Err(AttemptError::Downgrade);
        }
        return Err(AttemptError::Failed {
            failure: Some(RetryFailure::Http {
                status: status.as_u16(),
                permanent,
                retry_after,
            }),
            emitted: false,
            message: format!("API 调用失败: {status} {text}"),
        });
    }

    let mut stream = response.bytes_stream();
    // 按字节缓冲、整行解码：旧实现逐 chunk from_utf8_lossy，多字节字符被
    // chunk 边界切开即变替换字符（中文回复随机乱码）。
    let mut buffer: Vec<u8> = Vec::new();
    let mut full_content = String::new();
    let mut think_splitter = ThinkSplitter::default();
    let mut usage: Option<TokenUsage> = None;
    let mut done = false;
    // 已收到任何增量（含被 ThinkSplitter 暂扣未发出的）即视为已出字：
    // 此后流中断不重试，防重复内容与重复计费。
    let mut emitted = false;

    while !done {
        let item = match stream.next().await {
            Some(Ok(item)) => item,
            Some(Err(error)) => {
                return Err(AttemptError::Failed {
                    failure: Some(RetryFailure::Network),
                    emitted,
                    message: format!("流式读取失败: {error}"),
                })
            }
            None => break,
        };
        buffer.extend_from_slice(&item);
        if buffer.len() > 1024 * 1024 {
            return Err(AttemptError::fatal(
                "模型流式响应单行过大，已中止".to_string(),
            ));
        }
        if full_content.len() > 4 * 1024 * 1024 {
            return Err(AttemptError::fatal(
                "模型回复过长（超过 4MB），已中止".to_string(),
            ));
        }

        while let Some(index) = buffer.iter().position(|b| *b == b'\n') {
            let line = String::from_utf8_lossy(&buffer[..index]).to_string();
            buffer.drain(..=index);
            let (delta, reasoning, finished, line_usage) = parse_sse_line(&line);
            if delta.is_some() || reasoning.is_some() || line_usage.is_some() {
                emitted = true;
            }
            if let Some(line_usage) = line_usage {
                usage = Some(line_usage.clone());
                // M5 修复轮 P1-12：usage 一解析到就立刻随事件带出——
                // 空正文报错或用户中途停止时已计费用量不再丢失（旧实现只在 Ok 返回值携带）。
                let _ = tx.send(ModelDelta::Usage(line_usage));
            }
            if finished {
                done = true;
                break;
            }
            if let Some(reasoning) = reasoning {
                let _ = tx.send(ModelDelta::Reasoning(reasoning));
            }
            if let Some(delta) = delta {
                let (content, reasoning) = think_splitter.feed(&delta);
                if !reasoning.is_empty() { let _ = tx.send(ModelDelta::Reasoning(reasoning)); }
                if !content.is_empty() {
                    full_content.push_str(&content);
                    let _ = tx.send(ModelDelta::Content(content));
                }
            }
        }
    }

    // 审计修复：流的最后一行常常没有结尾换行（有的商家连 [DONE] 都不带 \n），
    // 原实现直接丢掉残留 buffer，最后一段正文会整段丢失。
    let tail = String::from_utf8_lossy(&buffer).to_string();
    if !done && !tail.trim().is_empty() {
        let (delta, reasoning, _, line_usage) = parse_sse_line(&tail);
        if let Some(line_usage) = line_usage {
            usage = Some(line_usage);
        }
        if let Some(reasoning) = reasoning {
            let _ = tx.send(ModelDelta::Reasoning(reasoning));
        }
        if let Some(delta) = delta {
            let (content, reasoning) = think_splitter.feed(&delta);
            if !reasoning.is_empty() { let _ = tx.send(ModelDelta::Reasoning(reasoning)); }
            if !content.is_empty() {
                full_content.push_str(&content);
                let _ = tx.send(ModelDelta::Content(content));
            }
        }
    }

    {
        let (content, reasoning) = think_splitter.finish();
        if !reasoning.is_empty() { let _ = tx.send(ModelDelta::Reasoning(reasoning)); }
        if !content.is_empty() {
            full_content.push_str(&content);
            let _ = tx.send(ModelDelta::Content(content));
        }
    }
    // 2.2.13：模型返回空正文不再静默替换为随机兜底——直接报错让前端提示
    // 「可能触发内容审核 / 额度不足」，用户能知道发生了什么并重试。
    if full_content.is_empty() {
        return Err(AttemptError::fatal(
            "模型返回为空（可能触发内容审核、额度不足，或该模型不支持当前接口）".to_string(),
        ));
    }
    Ok((full_content, usage))
}

/// 非流式调用：失败/空正文一律返回 Err（不再用随机兜底回复掩盖故障）。
/// 返回 (正文, 真实用量)；用量取响应体 usage，服务商未返回时为 None（不估算）。
/// 1.0.20：与流式同口径退避重试（摘要 llm 调用撞 429 不再静默失败一轮）；
/// 非流式无「已出字」问题，emitted 恒 false，永久错误仍不重试。
pub async fn chat(request: &ChatRequest) -> Result<(String, Option<TokenUsage>), String> {
    let (url, api_key) = endpoint(request)?;
    let mut retries_done = 0;
    loop {
        match chat_attempt(request, &url, &api_key).await {
            Ok(result) => return Ok(result),
            Err(AttemptError::Failed {
                failure,
                emitted,
                message,
            }) => {
                let delay = failure
                    .as_ref()
                    .and_then(|failure| retry_delay(retries_done, failure, emitted));
                match delay {
                    Some(delay) => {
                        retries_done += 1;
                        tokio::time::sleep(delay).await;
                    }
                    None => return Err(message),
                }
            }
            // 非流式无 stream_options 可降级，attempt 不会产出此分支。
            Err(AttemptError::Downgrade) => {
                return Err("API 调用失败: 400 参数被拒绝".to_string())
            }
        }
    }
}

async fn chat_attempt(
    request: &ChatRequest,
    url: &str,
    api_key: &str,
) -> Result<(String, Option<TokenUsage>), AttemptError> {
    let mut builder = client(url)
        .map_err(AttemptError::fatal)?
        .post(url.to_string())
        .header("Content-Type", "application/json");
    if !api_key.is_empty() {
        builder = builder.header("Authorization", format!("Bearer {api_key}"));
    }
    let response = builder
        .json(&request_body(request, false))
        .send()
        .await
        .map_err(|error| {
            let failure = is_retryable_send_error(&error).then_some(RetryFailure::Network);
            AttemptError::Failed {
                failure,
                emitted: false,
                message: format!("API 调用失败: {error}"),
            }
        })?;

    if !response.status().is_success() {
        let status = response.status();
        let retry_after = retry_after_of(&response);
        let text = error_body(response, api_key).await;
        return Err(AttemptError::Failed {
            failure: Some(RetryFailure::Http {
                status: status.as_u16(),
                permanent: is_permanent_error_body(&text),
                retry_after,
            }),
            emitted: false,
            message: format!("API 调用失败: {status} {text}"),
        });
    }
    // 响应体读取/解析失败不重试：已收到 200，模型大概率已生成并计费，
    // 且 read_body_capped 的错误串无法区分超限与传输中断。
    let raw = crate::providers::read_body_capped(response, 8 * 1024 * 1024)
        .await
        .map_err(|e| AttemptError::fatal(format!("响应读取失败: {e}")))?;
    let body: Value = serde_json::from_slice(&raw)
        .map_err(|error| AttemptError::fatal(format!("响应解析失败: {error}")))?;
    let usage = parse_usage(&body);
    let content = body
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first())
        .and_then(|choice| choice.get("message"))
        .and_then(|message| message.get("content"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let content = strip_think(&content);
    if content.is_empty() {
        return Err(AttemptError::fatal(
            "模型返回为空（可能触发内容审核、额度不足，或该模型不支持当前接口）".to_string(),
        ));
    }
    Ok((content, usage))
}

#[cfg(test)]
mod tests {
    // ---- M2 审计③：stream_options.include_usage + 不认参数时降级重试（回归） ----

    fn sample_request() -> ChatRequest {
        ChatRequest {
            messages: vec![json!({ "role": "user", "content": "hi" })],
            provider: "mock".to_string(),
            model: "mock-model".to_string(),
            temperature: 0.7,
            max_tokens: Some(128),
            api_key: Some("k".to_string()),
            base_url: Some("http://127.0.0.1:9".to_string()),
            allow_private_http: true,
            sampling: SamplingParams {
                temperature: 0.7,
                top_p: 0.9,
                frequency_penalty: 0.0,
                presence_penalty: 0.0,
            },
        }
    }

    #[test]
    fn think_tags_split_from_content_across_chunks() {
        let mut sp = ThinkSplitter::default();
        let (c1, r1) = sp.feed("<thi");
        let (c2, r2) = sp.feed("nk>内部推理</thi");
        let (c3, r3) = sp.feed("nk>你好呀");
        let (c4, r4) = sp.finish();
        assert_eq!(format!("{c1}{c2}{c3}{c4}"), "你好呀");
        assert_eq!(format!("{r1}{r2}{r3}{r4}"), "内部推理");
        assert_eq!(strip_think("<think>想</think>正文"), "正文");
    }

    #[test]
    fn stream_body_includes_include_usage() {
        let request = sample_request();
        let body = request_body(&request, true);
        assert_eq!(body["stream_options"]["include_usage"], json!(true));
        assert!(
            request_body_no_stream_options(&request, true)
                .get("stream_options")
                .is_none()
        );
        // 非流式不需要 stream_options。
        assert!(request_body(&request, false).get("stream_options").is_none());
    }

    #[test]
    fn max_tokens_omitted_when_unset_and_unclamped_when_set() {
        let mut request = sample_request();
        request.max_tokens = None;
        assert!(request_body(&request, true).get("max_tokens").is_none(), "未设上限不传 max_tokens");
        request.max_tokens = Some(1_000_000);
        assert_eq!(request_body(&request, true)["max_tokens"], json!(1_000_000), "设多少传多少，不钳制");
    }

    #[tokio::test]
    async fn stream_retries_without_stream_options_when_server_rejects() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (txb, mut rxb) = tokio::sync::mpsc::unbounded_channel::<String>();
        tokio::spawn(async move {
            for i in 0..2 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = vec![0u8; 16384];
                let n = socket.read(&mut request).await.unwrap();
                let _ = txb.send(String::from_utf8_lossy(&request[..n]).to_string());
                if i == 0 {
                    // 不认 stream_options 的服务商：400 拒绝整个请求。
                    let _ = socket
                        .write_all(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
                        .await;
                } else {
                    let body =
                        "data: {\"choices\":[{\"delta\":{\"content\":\"好\"}}]}\n\ndata: [DONE]\n\n";
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                }
            }
        });

        let mut request = sample_request();
        request.base_url = Some(format!("http://{address}"));
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel::<ModelDelta>();
        let result = chat_stream(&request, tx).await;
        assert!(result.is_ok(), "降级重试后应成功: {:?}", result.err());
        let first = rxb.recv().await.unwrap();
        let second = rxb.recv().await.unwrap();
        assert!(first.contains("stream_options"), "首个请求应带 stream_options");
        assert!(!second.contains("stream_options"), "降级请求不应带 stream_options");
    }

    use super::*;
    use crate::engine::sampling::SamplingParams;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn sse_stream_parses_deltas_and_done() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = vec![0u8; 8192];
            let _ = socket.read(&mut request).await.unwrap();
            let body = "data: {\"choices\":[{\"delta\":{\"content\":\"你\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"好\"}}]}\n\ndata: [DONE]\n\n";
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        });

        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<ModelDelta>();
        let request = ChatRequest {
            messages: vec![json!({ "role": "user", "content": "hi" })],
            provider: "custom".to_string(),
            model: "mock".to_string(),
            temperature: 0.7,
            max_tokens: Some(64),
            api_key: Some("test".to_string()),
            base_url: Some(format!("http://{}", address)),
            allow_private_http: true,
            sampling: SamplingParams {
                temperature: 0.7,
                top_p: 0.9,
                frequency_penalty: 0.0,
                presence_penalty: 0.0,
            },
        };
        let (full, _usage) = chat_stream(&request, tx).await.unwrap();
        let mut deltas = Vec::new();
        while let Ok(delta) = rx.try_recv() {
            deltas.push(delta);
        }
        // ThinkSplitter 会扣住尾部 6 字节防 <think> 跨 chunk 截断，
        // 短增量因此合并在 finish 时一次发出；全文必须完整无损。
        assert_eq!(deltas, vec![ModelDelta::Content("你好".into())]);
        assert_eq!(full, "你好");
    }

    #[test]
    fn base_url_tolerates_full_endpoint() {
        assert_eq!(normalize_base_url("https://a.com/v1"), "https://a.com/v1");
        assert_eq!(normalize_base_url("https://a.com/v1/"), "https://a.com/v1");
        assert_eq!(
            normalize_base_url("https://a.com/v1/chat/completions"),
            "https://a.com/v1"
        );
        assert_eq!(
            normalize_base_url(" https://a.com/v1/chat/completions/ "),
            "https://a.com/v1"
        );
    }

    #[test]
    fn sse_line_parser_tolerates_crlf_and_plain_text() {
        let (delta, reasoning, done, usage) =
            parse_sse_line("data: {\"choices\":[{\"delta\":{\"content\":\"末\"}}]}\r");
        assert_eq!(delta.as_deref(), Some("末"));
        assert!(reasoning.is_none());
        assert!(!done);
        assert!(usage.is_none());

        let (delta, _, done, _) = parse_sse_line("data: [DONE]\r");
        assert!(delta.is_none());
        assert!(done);

        assert_eq!(parse_sse_line(": keep-alive").0, None);
        assert_eq!(parse_sse_line("data: not-json").0, None);
    }

    /// 豆包等思考模型的 reasoning_content 是「工作痕迹」，必须与正文分开透传，
    /// 不能拼进正文（原先被整段丢弃，思考过程在前台完全看不到）。
    #[test]
    fn sse_line_parser_keeps_reasoning_separate_from_content() {
        let (content, reasoning, done, _) = parse_sse_line(
            r#"data: {"choices":[{"delta":{"reasoning_content":"想一想…","content":"你好"}}]}"#,
        );
        assert_eq!(content.as_deref(), Some("你好"));
        assert_eq!(reasoning.as_deref(), Some("想一想…"));
        assert!(!done);

        // 只有思考、正文为空的片段也要能识别
        let (content, reasoning, _, _) =
            parse_sse_line(r#"data: {"choices":[{"delta":{"reasoning_content":"继续想"}}]}"#);
        assert!(content.is_none());
        assert_eq!(reasoning.as_deref(), Some("继续想"));

        // 个别商家用 reasoning 字段名
        let (_, reasoning, _, _) =
            parse_sse_line(r#"data: {"choices":[{"delta":{"reasoning":"另一种叫法"}}]}"#);
        assert_eq!(reasoning.as_deref(), Some("另一种叫法"));
    }

    #[test]
    fn sse_line_parser_reads_usage_chunk() {
        let (delta, _, done, usage) = parse_sse_line(
            r#"data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":30,"total_tokens":150}}"#,
        );
        assert!(delta.is_none());
        assert!(!done);
        let usage = usage.unwrap();
        assert_eq!(usage.prompt_tokens, 120);
        assert_eq!(usage.completion_tokens, 30);
        assert_eq!(usage.total_tokens, 150);
    }

    /// 审计回归：最后一行没有结尾换行时，残留 buffer 必须补解析，
    /// 否则末段正文（有时整条回复）会丢。
    #[tokio::test]
    async fn sse_stream_flushes_trailing_line_without_newline() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = vec![0u8; 8192];
            let _ = socket.read(&mut request).await.unwrap();
            // 结尾故意不带 \n，也没有 [DONE]
            let body = "data: {\"choices\":[{\"delta\":{\"content\":\"前半\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"后半\"}}]}";
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        });

        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<ModelDelta>();
        let request = ChatRequest {
            messages: vec![json!({ "role": "user", "content": "hi" })],
            provider: "custom".to_string(),
            model: "mock".to_string(),
            temperature: 0.7,
            max_tokens: Some(64),
            api_key: Some("test".to_string()),
            base_url: Some(format!("http://{}", address)),
            allow_private_http: true,
            sampling: SamplingParams {
                temperature: 0.7,
                top_p: 0.9,
                frequency_penalty: 0.0,
                presence_penalty: 0.0,
            },
        };
        let (full, _usage) = chat_stream(&request, tx).await.unwrap();
        let mut deltas = Vec::new();
        while let Ok(delta) = rx.try_recv() {
            deltas.push(delta);
        }
        assert_eq!(
            deltas,
            vec![ModelDelta::Content("前半".into()), ModelDelta::Content("后半".into())]
        );
        assert_eq!(full, "前半后半");
    }
    // ---- 1.0.20 限流退避重试（审计第 9 项） ----

    fn http_failure(status: u16) -> RetryFailure {
        RetryFailure::Http {
            status,
            permanent: false,
            retry_after: None,
        }
    }

    #[test]
    fn retry_delay_backs_off_exponentially_and_caps_attempts() {
        for failure in [http_failure(429), http_failure(500), http_failure(503), RetryFailure::Network] {
            assert_eq!(retry_delay(0, &failure, false), Some(Duration::from_millis(500)));
            assert_eq!(retry_delay(1, &failure, false), Some(Duration::from_secs(1)));
            assert_eq!(retry_delay(2, &failure, false), Some(Duration::from_secs(2)));
            assert_eq!(retry_delay(3, &failure, false), None, "重试至多 3 次");
        }
    }

    #[test]
    fn retry_delay_rejects_permanent_and_emitted() {
        // 401 鉴权 / 400 参数 / 403 / 404 不重试。
        for status in [400, 401, 403, 404, 422] {
            assert_eq!(retry_delay(0, &http_failure(status), false), None, "{status} 不应重试");
        }
        // 上下文过长/额度耗尽即使挂在 429/5xx 下也不重试。
        let permanent = RetryFailure::Http {
            status: 429,
            permanent: true,
            retry_after: None,
        };
        assert_eq!(retry_delay(0, &permanent, false), None);
        // 流式已出字后任何失败都不重试。
        assert_eq!(retry_delay(0, &http_failure(429), true), None);
        assert_eq!(retry_delay(0, &RetryFailure::Network, true), None);
    }

    #[test]
    fn retry_delay_respects_retry_after_with_cap_and_floor() {
        let with_after = |secs: u64| RetryFailure::Http {
            status: 429,
            permanent: false,
            retry_after: Some(Duration::from_secs(secs)),
        };
        assert_eq!(retry_delay(0, &with_after(5), false), Some(Duration::from_secs(5)));
        assert_eq!(
            retry_delay(0, &with_after(3600), false),
            Some(Duration::from_secs(30)),
            "Retry-After 封顶 30s"
        );
        assert_eq!(
            retry_delay(0, &with_after(0), false),
            Some(Duration::from_millis(500)),
            "Retry-After: 0 不低于退避下限"
        );
    }

    #[test]
    fn parse_retry_after_seconds_and_http_date() {
        let now = chrono::DateTime::parse_from_rfc2822("Wed, 21 Oct 2015 07:28:00 GMT")
            .unwrap()
            .with_timezone(&chrono::Utc);
        assert_eq!(parse_retry_after("3", now), Some(Duration::from_secs(3)));
        assert_eq!(parse_retry_after(" 0 ", now), Some(Duration::ZERO));
        assert_eq!(
            parse_retry_after("Wed, 21 Oct 2015 07:28:10 GMT", now),
            Some(Duration::from_secs(10))
        );
        assert_eq!(
            parse_retry_after("Wed, 21 Oct 2015 07:27:00 GMT", now),
            Some(Duration::ZERO),
            "过去时刻归零"
        );
        assert_eq!(parse_retry_after("soon", now), None);
        assert_eq!(parse_retry_after("-5", now), None);
    }

    #[test]
    fn permanent_error_body_detection() {
        assert!(is_permanent_error_body(
            r#"{"error":{"code":"context_length_exceeded"}}"#
        ));
        assert!(is_permanent_error_body("prompt is too long: 200000 tokens"));
        assert!(is_permanent_error_body(
            r#"{"error":{"code":"insufficient_quota"}}"#
        ));
        assert!(is_permanent_error_body("账户余额不足"));
        assert!(!is_permanent_error_body("rate_limit_exceeded, retry later"));
        assert!(!is_permanent_error_body("quota will reset in 60s"));
    }

    /// 顺序应答的 mock 服务：每个连接回放一条原始响应并记录请求，
    /// 响应串可故意声明超大 Content-Length 后断开，模拟流中断。
    async fn spawn_mock(
        responses: Vec<String>,
    ) -> (String, tokio::sync::mpsc::UnboundedReceiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (txb, rxb) = tokio::sync::mpsc::unbounded_channel::<String>();
        tokio::spawn(async move {
            for response in responses {
                let Ok((mut socket, _)) = listener.accept().await else {
                    return;
                };
                let mut request = vec![0u8; 16384];
                let n = socket.read(&mut request).await.unwrap_or(0);
                let _ = txb.send(String::from_utf8_lossy(&request[..n]).to_string());
                let _ = socket.write_all(response.as_bytes()).await;
                let _ = socket.shutdown().await;
            }
        });
        (format!("http://{address}"), rxb)
    }

    fn http_response(status_line: &str, extra_headers: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status_line}\r\nConnection: close\r\n{extra_headers}Content-Length: {}\r\n\r\n{body}",
            body.len()
        )
    }

    fn ok_sse() -> String {
        http_response(
            "200 OK",
            "Content-Type: text/event-stream\r\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"好\"}}]}\n\ndata: [DONE]\n\n",
        )
    }

    fn count_requests(rxb: &mut tokio::sync::mpsc::UnboundedReceiver<String>) -> usize {
        let mut count = 0;
        while rxb.try_recv().is_ok() {
            count += 1;
        }
        count
    }

    #[tokio::test]
    async fn stream_retries_on_429_then_succeeds() {
        let (base, mut rxb) = spawn_mock(vec![
            http_response("429 Too Many Requests", "Retry-After: 0\r\n", "rate limited"),
            ok_sse(),
        ])
        .await;
        let mut request = sample_request();
        request.base_url = Some(base);
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel::<ModelDelta>();
        let (full, _) = chat_stream(&request, tx).await.unwrap();
        assert_eq!(full, "好");
        assert_eq!(count_requests(&mut rxb), 2);
    }

    #[tokio::test]
    async fn stream_emits_retry_notice_before_backoff() {
        // 重试提示事件：429 后、重发前先发 Retry，前端据此显示状态行
        let (base, _rxb) = spawn_mock(vec![
            http_response("429 Too Many Requests", "Retry-After: 0\r\n", "rate limited"),
            http_response("503 Service Unavailable", "", "busy"),
            ok_sse(),
        ])
        .await;
        let mut request = sample_request();
        request.base_url = Some(base);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<ModelDelta>();
        let (full, _) = chat_stream(&request, tx).await.unwrap();
        assert_eq!(full, "好");
        let mut notices = Vec::new();
        while let Ok(delta) = rx.try_recv() {
            if let ModelDelta::Retry(n) = delta {
                notices.push(n);
            }
        }
        assert_eq!(notices.len(), 2);
        assert_eq!(notices[0].attempt, 1);
        assert_eq!(notices[0].max_attempts, MAX_RETRIES);
        assert!(notices[0].reason.contains("限流"), "{}", notices[0].reason);
        assert_eq!(notices[1].attempt, 2);
        assert!(notices[1].reason.contains("服务繁忙"), "{}", notices[1].reason);
        assert!(notices[1].delay_ms >= 1000, "第二次退避至少 1s");
    }

    #[tokio::test]
    async fn stream_gives_up_after_max_retries_on_persistent_429() {
        let (base, mut rxb) = spawn_mock(vec![
            http_response("429 Too Many Requests", "Retry-After: 0\r\n", "rate limited");
            6
        ])
        .await;
        let mut request = sample_request();
        request.base_url = Some(base);
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel::<ModelDelta>();
        let error = chat_stream(&request, tx).await.unwrap_err();
        assert!(error.contains("429"), "最终错误保留状态码供前端分类: {error}");
        assert_eq!(count_requests(&mut rxb), 4, "首发 + 3 次重试");
    }

    #[tokio::test]
    async fn stream_does_not_retry_on_401() {
        let (base, mut rxb) =
            spawn_mock(vec![http_response("401 Unauthorized", "", "bad key"); 4]).await;
        let mut request = sample_request();
        request.base_url = Some(base);
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel::<ModelDelta>();
        let error = chat_stream(&request, tx).await.unwrap_err();
        assert!(error.contains("401"));
        assert_eq!(count_requests(&mut rxb), 1, "401 只发一次");
    }

    #[tokio::test]
    async fn stream_retries_when_connection_drops_before_first_delta() {
        // 200 头已到、声明大 body 却直接断开：未出字，网络错误可重试。
        let dropped =
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: 9999\r\n\r\n"
                .to_string();
        let (base, mut rxb) = spawn_mock(vec![dropped, ok_sse()]).await;
        let mut request = sample_request();
        request.base_url = Some(base);
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel::<ModelDelta>();
        let (full, _) = chat_stream(&request, tx).await.unwrap();
        assert_eq!(full, "好");
        assert_eq!(count_requests(&mut rxb), 2);
    }

    #[tokio::test]
    async fn stream_does_not_retry_after_first_delta() {
        // 已吐出正文增量后断流：不重试（第二条应答即使备好也不许被用）。
        let body = "data: {\"choices\":[{\"delta\":{\"content\":\"你好世界呀朋友\"}}]}\n\n";
        let dropped = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: 9999\r\n\r\n{body}"
        );
        let (base, mut rxb) = spawn_mock(vec![dropped, ok_sse()]).await;
        let mut request = sample_request();
        request.base_url = Some(base);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<ModelDelta>();
        let error = chat_stream(&request, tx).await.unwrap_err();
        assert!(error.contains("流式读取失败"), "{error}");
        assert_eq!(count_requests(&mut rxb), 1, "已出字只发一次");
        let mut deltas = Vec::new();
        while let Ok(delta) = rx.try_recv() {
            deltas.push(delta);
        }
        // ThinkSplitter 扣住尾部 6 字节防 <think> 跨 chunk 截断，断流时未 flush：
        // 用户已看到前缀即算已出字，这正是不能重试的原因。
        assert_eq!(deltas, vec![ModelDelta::Content("你好世界呀".into())]);
    }

    #[tokio::test]
    async fn chat_retries_on_503_then_succeeds() {
        let ok = http_response(
            "200 OK",
            "Content-Type: application/json\r\n",
            r#"{"choices":[{"message":{"content":"摘要好"}}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}"#,
        );
        let (base, mut rxb) = spawn_mock(vec![
            http_response("503 Service Unavailable", "", "upstream busy"),
            ok,
        ])
        .await;
        let mut request = sample_request();
        request.base_url = Some(base);
        let (content, usage) = chat(&request).await.unwrap();
        assert_eq!(content, "摘要好");
        assert_eq!(usage.unwrap().total_tokens, 15);
        assert_eq!(count_requests(&mut rxb), 2);
    }

}
