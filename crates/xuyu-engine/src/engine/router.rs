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
#[derive(Debug, Clone, PartialEq)]
pub enum ModelDelta {
    Content(String),
    Reasoning(String),
    /// M5 修复轮 P1-12：usage 一解析到即透传（空正文报错/用户停止时已计费不丢）。
    Usage(TokenUsage),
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

/// 流式调用：每解析出一个增量就通过 tx 推送（正文与思考过程分开），
/// 返回完整正文与 token 用量。
/// 用量只认服务商在流里真实回传的 usage（M2 审计③：请求带 stream_options.include_usage，
/// 不认该参数的服务商以 4xx 拒绝时自动降级重试一次）；服务商不返回时为 None，
/// 由 UI 明示「服务商未返回用量」，不做任何本地估算（T5B）。
/// 降级重试不重复计费：第一次请求在参数校验阶段被拒，未产生模型输出，不构成计费调用。
pub async fn chat_stream(
    request: &ChatRequest,
    tx: UnboundedSender<ModelDelta>,
) -> Result<(String, Option<TokenUsage>), String> {
    let (url, api_key) = endpoint(request)?;
    // 本地中转站（custom）常免密，只填 baseUrl 不填 key；此时不发 Authorization，
    // 避免个别严格网关对 "Bearer " 空头直接拒绝。这里与 provider_models/probe 保持一致。
    let send_once = |body: Value| {
        let mut builder = client(&url)?
            .post(url.clone())
            .header("Content-Type", "application/json");
        if !api_key.is_empty() {
            builder = builder.header("Authorization", format!("Bearer {}", api_key.clone()));
        }
        Ok::<_, String>(builder.json(&body).send())
    };

    let mut response = send_once(request_body(request, true))?
        .await
        .map_err(|error| format!("API 调用失败: {}", error))?;

    if !response.status().is_success() {
        let status = response.status();
        let text = error_body(response, &api_key).await;
        // 降级重试一次（M3 审计⑫收窄）：只对参数类 400（如不认 stream_options）降级；
        // 401 鉴权 / 429 限流 / 上下文过长一律不重试，避免放大错误与重复请求。
        let lower = text.to_ascii_lowercase();
        let context_too_long = lower.contains("context_length")
            || lower.contains("context length")
            || lower.contains("too many tokens");
        if status.as_u16() == 400 && !context_too_long {
            response = send_once(request_body_no_stream_options(request, true))?
                .await
                .map_err(|error| format!("API 调用失败: {}", error))?;
            if !response.status().is_success() {
                let status = response.status();
                let text = error_body(response, &api_key).await;
                return Err(format!("API 调用失败: {} {}", status, text));
            }
        } else {
            return Err(format!("API 调用失败: {} {}", status, text));
        }
    }

    let mut stream = response.bytes_stream();
    // 按字节缓冲、整行解码：旧实现逐 chunk from_utf8_lossy，多字节字符被
    // chunk 边界切开即变替换字符（中文回复随机乱码）。
    let mut buffer: Vec<u8> = Vec::new();
    let mut full_content = String::new();
    let mut think_splitter = ThinkSplitter::default();
    let mut usage: Option<TokenUsage> = None;
    let mut done = false;

    while !done {
        let item = match stream.next().await {
            Some(item) => item.map_err(|error| format!("流式读取失败: {}", error))?,
            None => break,
        };
        buffer.extend_from_slice(&item);
        if buffer.len() > 1024 * 1024 {
            return Err("模型流式响应单行过大，已中止".to_string());
        }
        if full_content.len() > 4 * 1024 * 1024 {
            return Err("模型回复过长（超过 4MB），已中止".to_string());
        }

        while let Some(index) = buffer.iter().position(|b| *b == b'\n') {
            let line = String::from_utf8_lossy(&buffer[..index]).to_string();
            buffer.drain(..=index);
            let (delta, reasoning, finished, line_usage) = parse_sse_line(&line);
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
        return Err("模型返回为空（可能触发内容审核、额度不足，或该模型不支持当前接口）".to_string());
    }
    Ok((full_content, usage))
}

/// 非流式调用：失败/空正文一律返回 Err（不再用随机兜底回复掩盖故障）。
/// 返回 (正文, 真实用量)；用量取响应体 usage，服务商未返回时为 None（不估算）。
pub async fn chat(request: &ChatRequest) -> Result<(String, Option<TokenUsage>), String> {
    let (url, api_key) = endpoint(request)?;
    let mut builder = client(&url)?
        .post(url)
        .header("Content-Type", "application/json");
    if !api_key.is_empty() {
        builder = builder.header("Authorization", format!("Bearer {}", api_key));
    }
    let response = builder
        .json(&request_body(request, false))
        .send()
        .await
        .map_err(|error| format!("API 调用失败: {}", error))?;

    if !response.status().is_success() {
        let status = response.status();
        let text = error_body(response, &api_key).await;
        return Err(format!("API 调用失败: {} {}", status, text));
    }
    let raw = crate::providers::read_body_capped(response, 8 * 1024 * 1024)
        .await
        .map_err(|e| format!("响应读取失败: {e}"))?;
    let body: Value = serde_json::from_slice(&raw)
        .map_err(|error| format!("响应解析失败: {}", error))?;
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
    // 非流式 chat() 仅供摘要生成调用（chat_engine 摘要路径）：思考不进摘要，剥离丢弃是预期行为；
    // 聊天主路径走 chat_stream，reasoning 真透传落库。
    let content = strip_think(&content);
    if content.is_empty() {
        return Err("模型返回为空（可能触发内容审核、额度不足，或该模型不支持当前接口）".to_string());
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
}
