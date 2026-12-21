//! DeepSeek 兼容 HTTP 客户端（WP-04 §1.3）。
//!
//! - `reqwest::blocking` + `rustls` + `json`，不依赖 OpenSSL。
//! - 调用 `<base_url>/v1/chat/completions`（兼容已带 `/v1` 或完整 `/chat/completions` 的配置）。
//! - 支持超时、非流式与 SSE 流式取消（检查取消标志），并给出清晰的错误分类。
//! - 诊断信息绝不包含 API Key、便签正文或完整请求体；所有错误信息均为固定文案或状态码。

use std::io::{BufRead, BufReader};
use std::time::Duration;

use reqwest::blocking::Client;
use reqwest::redirect::Policy;
use serde::Serialize;
use serde_json::{json, Value};

use super::gate::ActiveRequest;

pub const DEFAULT_TIMEOUT_MS: u64 = 20_000;
pub const VERIFY_TIMEOUT_MS: u64 = 15_000;

#[derive(Debug, Clone)]
pub struct ClientConfig {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

impl ChatMessage {
    pub fn system(content: impl Into<String>) -> Self {
        Self {
            role: "system".to_string(),
            content: content.into(),
        }
    }

    pub fn user(content: impl Into<String>) -> Self {
        Self {
            role: "user".to_string(),
            content: content.into(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct ChatRequest {
    pub messages: Vec<ChatMessage>,
    pub json_mode: bool,
    pub max_tokens: Option<u32>,
    pub temperature: Option<f32>,
    pub timeout_ms: Option<u64>,
    pub stream: bool,
}

impl ChatRequest {
    pub fn new(messages: Vec<ChatMessage>) -> Self {
        Self {
            messages,
            json_mode: true,
            max_tokens: None,
            temperature: Some(0.2),
            timeout_ms: None,
            stream: false,
        }
    }
}

#[derive(Debug, Clone)]
pub struct ChatCompletion {
    pub content: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClientErrorKind {
    Timeout,
    Auth,
    Quota,
    RateLimit,
    Network,
    Server,
    BadResponse,
    InvalidResponse,
    Cancelled,
    Config,
}

#[derive(Debug, Clone)]
pub struct ClientError {
    pub kind: ClientErrorKind,
    pub message: String,
    pub status: Option<u16>,
}

impl ClientError {
    pub fn new(kind: ClientErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
            status: None,
        }
    }

    pub fn with_status(mut self, status: u16) -> Self {
        self.status = Some(status);
        self
    }

    /// 前端与测试使用的稳定错误码。
    pub fn code(&self) -> &'static str {
        match self.kind {
            ClientErrorKind::Timeout => "AGENT_TIMEOUT",
            ClientErrorKind::Auth => "AGENT_AUTH",
            ClientErrorKind::Quota => "AGENT_QUOTA",
            ClientErrorKind::RateLimit => "AGENT_RATE_LIMIT",
            ClientErrorKind::Network => "AGENT_NETWORK",
            ClientErrorKind::Server => "AGENT_SERVER",
            ClientErrorKind::BadResponse => "AGENT_BAD_RESPONSE",
            ClientErrorKind::InvalidResponse => "AGENT_INVALID_RESPONSE",
            ClientErrorKind::Cancelled => "REQUEST_CANCELLED",
            ClientErrorKind::Config => "AGENT_CONFIG",
        }
    }

    pub fn into_api_error(self) -> crate::error::ApiError {
        let mut error = crate::error::ApiError::new(self.code(), self.message);
        if let Some(status) = self.status {
            error = error.with_details(json!({ "status": status }));
        }
        error
    }
}

/// 校验并规范化 Base URL 文本（非空、去除尾部斜杠）。
fn normalize_base_url(base_url: &str) -> Result<String, ClientError> {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err(ClientError::new(ClientErrorKind::Config, "模型服务 Base URL 未配置"));
    }
    Ok(trimmed.to_string())
}

fn validate_endpoint_url(candidate: String) -> Result<String, ClientError> {
    let parsed = reqwest::Url::parse(&candidate)
        .map_err(|_| ClientError::new(ClientErrorKind::Config, "模型服务地址不是合法的 URL"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(ClientError::new(
            ClientErrorKind::Config,
            "模型服务地址仅支持 http 或 https",
        ));
    }
    Ok(candidate)
}

/// 解析聊天补全端点：
/// - `<base>` 以 `/chat/completions` 结尾 → 原样；
/// - 以 `/models` 结尾 → 替换为 `/chat/completions`；
/// - 以 `/v1` 结尾（含 OpenCode Go `https://opencode.ai/zen/go/v1`、DeepSeek `/v1`）→ `<base>/chat/completions`；
/// - 其余（`https://api.deepseek.com`、`https://opencode.ai/zen/go`、`.../inference/go` 等）→ `<base>/v1/chat/completions`。
pub fn resolve_chat_endpoint(base_url: &str) -> Result<String, ClientError> {
    let trimmed = normalize_base_url(base_url)?;
    let candidate = if trimmed.ends_with("/chat/completions") {
        trimmed
    } else if let Some(root) = trimmed.strip_suffix("/models") {
        format!("{root}/chat/completions")
    } else if trimmed.ends_with("/v1") {
        format!("{trimmed}/chat/completions")
    } else {
        format!("{trimmed}/v1/chat/completions")
    };
    validate_endpoint_url(candidate)
}

/// 解析模型列表端点（`GET`，无任何便签数据）：
/// - 以 `/chat/completions` 结尾 → 替换为 `/models`；
/// - 以 `/models` 结尾 → 原样；
/// - 以 `/v1` 结尾 → `<base>/models`；
/// - 其余 → `<base>/v1/models`。
pub fn resolve_models_endpoint(base_url: &str) -> Result<String, ClientError> {
    let trimmed = normalize_base_url(base_url)?;
    let candidate = if let Some(root) = trimmed.strip_suffix("/chat/completions") {
        format!("{root}/models")
    } else if trimmed.ends_with("/models") {
        trimmed
    } else if trimmed.ends_with("/v1") {
        format!("{trimmed}/models")
    } else {
        format!("{trimmed}/v1/models")
    };
    validate_endpoint_url(candidate)
}

/// 当目标 host 为 `opencode.ai`（含子域）时返回 `x-opencode-session` 请求头；值不含任何敏感信息。
pub fn opencode_session_header(endpoint: &str) -> Option<(&'static str, String)> {
    let parsed = reqwest::Url::parse(endpoint).ok()?;
    let host = parsed.host_str()?.to_ascii_lowercase();
    if host == "opencode.ai" || host.ends_with(".opencode.ai") {
        Some((
            "x-opencode-session",
            format!("stellajot-{}", uuid::Uuid::new_v4()),
        ))
    } else {
        None
    }
}

fn apply_auth_and_session_headers(
    mut builder: reqwest::blocking::RequestBuilder,
    endpoint: &str,
    api_key: &str,
    accept: Option<&str>,
) -> reqwest::blocking::RequestBuilder {
    builder = builder.header("Authorization", format!("Bearer {api_key}"));
    if let Some((name, value)) = opencode_session_header(endpoint) {
        builder = builder.header(name, value);
    }
    if let Some(accept) = accept {
        builder = builder.header("Accept", accept);
    }
    builder
}

pub struct DeepSeekClient {
    /// 仅测试使用：把指定域名解析到本机 Mock 端口（生产始终为 None）。
    test_resolve: Option<(String, std::net::SocketAddr)>,
}

impl DeepSeekClient {
    pub fn new() -> Self {
        Self { test_resolve: None }
    }

    #[cfg(test)]
    fn with_resolve(host: &str, addr: std::net::SocketAddr) -> Self {
        Self {
            test_resolve: Some((host.to_string(), addr)),
        }
    }

    fn build_http_client(&self, timeout_ms: u64) -> Result<Client, ClientError> {
        let timeout_ms = timeout_ms.clamp(200, 120_000);
        let mut builder = Client::builder()
            .redirect(Policy::none())
            .connect_timeout(Duration::from_millis(timeout_ms.min(10_000)))
            .timeout(Duration::from_millis(timeout_ms));
        if let Some((host, addr)) = &self.test_resolve {
            builder = builder.resolve(host, *addr);
        }
        builder.build().map_err(|error| {
            ClientError::new(
                ClientErrorKind::Config,
                format!("HTTP 客户端初始化失败（{}）", error.without_url()),
            )
        })
    }

    /// 发起一次聊天补全调用。`cancel` 为非阻塞原子标志，流式读取每行、非流式读取前后均检查。
    pub fn complete(
        &self,
        config: &ClientConfig,
        request: &ChatRequest,
        cancel: Option<&ActiveRequest>,
    ) -> Result<ChatCompletion, ClientError> {
        let cancelled = |cancel: Option<&ActiveRequest>| {
            cancel.map(|active| active.is_cancelled()).unwrap_or(false)
        };
        if cancelled(cancel) {
            return Err(ClientError::new(ClientErrorKind::Cancelled, "请求已取消"));
        }
        let endpoint = resolve_chat_endpoint(&config.base_url)?;
        let timeout_ms = request
            .timeout_ms
            .unwrap_or(DEFAULT_TIMEOUT_MS)
            .clamp(200, 120_000);
        let client = self.build_http_client(timeout_ms)?;

        let mut payload = serde_json::Map::new();
        payload.insert("model".to_string(), json!(config.model));
        payload.insert("messages".to_string(), json!(request.messages));
        payload.insert("stream".to_string(), json!(request.stream));
        if let Some(temperature) = request.temperature {
            payload.insert("temperature".to_string(), json!(temperature));
        }
        if let Some(max_tokens) = request.max_tokens {
            payload.insert("max_tokens".to_string(), json!(max_tokens));
        }
        if request.json_mode {
            payload.insert(
                "response_format".to_string(),
                json!({ "type": "json_object" }),
            );
        }
        let body = Value::Object(payload).to_string();

        let accept = if request.stream {
            "text/event-stream"
        } else {
            "application/json"
        };
        let builder = client
            .post(&endpoint)
            .header("Content-Type", "application/json");
        let builder = apply_auth_and_session_headers(builder, &endpoint, &config.api_key, Some(accept));
        let response = builder
            .body(body)
            .send()
            .map_err(|error| map_transport_error(&error))?;

        if cancelled(cancel) {
            return Err(ClientError::new(ClientErrorKind::Cancelled, "请求已取消"));
        }
        let status = response.status();
        if !status.is_success() {
            let body_text = response.text().unwrap_or_default();
            return Err(map_status_error(
                status.as_u16(),
                &body_text,
                Some(&config.api_key),
            ));
        }
        if request.stream {
            self.read_stream(response, cancel)
        } else {
            let text = response.text().map_err(|error| map_transport_error(&error))?;
            if cancelled(cancel) {
                return Err(ClientError::new(ClientErrorKind::Cancelled, "请求已取消"));
            }
            let value: Value = serde_json::from_str(&text).map_err(|_| {
                ClientError::new(
                    ClientErrorKind::InvalidResponse,
                    "模型返回内容不是合法 JSON，已丢弃且未写入任何数据",
                )
            })?;
            let message = value
                .get("choices")
                .and_then(Value::as_array)
                .and_then(|choices| choices.first())
                .and_then(|choice| choice.get("message"))
                .ok_or_else(|| {
                    ClientError::new(
                        ClientErrorKind::InvalidResponse,
                        "模型返回 JSON 缺少 choices[0].message",
                    )
                })?;
            let content = message.get("content").and_then(Value::as_str).unwrap_or("");
            let reasoning = message
                .get("reasoning_content")
                .and_then(Value::as_str)
                .unwrap_or("");
            // 兼容推理型模型：content 为空但 reasoning_content 非空同样视为有效响应。
            let chosen = if !content.trim().is_empty() {
                content
            } else {
                reasoning
            };
            if chosen.trim().is_empty() {
                return Err(ClientError::new(
                    ClientErrorKind::InvalidResponse,
                    "模型返回 JSON 缺少 choices[0].message.content（或 reasoning_content 为空）",
                ));
            }
            Ok(ChatCompletion {
                content: chosen.to_string(),
            })
        }
    }

    /// 拉取模型列表（`GET <models_endpoint>`，仅携带 Authorization，不携带任何便签/待办/历史数据）。
    pub fn list_models(
        &self,
        base_url: &str,
        api_key: &str,
    ) -> Result<Vec<String>, ClientError> {
        let endpoint = resolve_models_endpoint(base_url)?;
        let client = self.build_http_client(VERIFY_TIMEOUT_MS)?;
        let builder = client.get(&endpoint);
        let builder = apply_auth_and_session_headers(builder, &endpoint, api_key, Some("application/json"));
        let response = builder
            .send()
            .map_err(|error| map_transport_error(&error))?;
        let status = response.status();
        let text = response.text().map_err(|error| map_transport_error(&error))?;
        if !status.is_success() {
            return Err(map_status_error(status.as_u16(), &text, Some(api_key)));
        }
        parse_model_ids(&text).ok_or_else(|| {
            ClientError::new(
                ClientErrorKind::InvalidResponse,
                "模型列表返回不是合法 JSON 或缺少模型条目",
            )
        })
    }

    fn read_stream(
        &self,
        response: reqwest::blocking::Response,
        cancel: Option<&ActiveRequest>,
    ) -> Result<ChatCompletion, ClientError> {
        let mut reader = BufReader::new(response);
        let mut line = String::new();
        let mut content = String::new();
        let mut reasoning = String::new();
        loop {
            if cancel.map(|active| active.is_cancelled()).unwrap_or(false) {
                return Err(ClientError::new(ClientErrorKind::Cancelled, "请求已取消"));
            }
            line.clear();
            let read = reader.read_line(&mut line).map_err(|error| {
                if error.kind() == std::io::ErrorKind::TimedOut
                    || error.kind() == std::io::ErrorKind::WouldBlock
                {
                    ClientError::new(ClientErrorKind::Timeout, "模型服务响应超时，已停止等待并保留原文")
                } else {
                    ClientError::new(ClientErrorKind::Network, "读取模型流式响应失败（连接中断）")
                }
            })?;
            if read == 0 {
                break;
            }
            let trimmed = line.trim();
            let Some(data) = trimmed.strip_prefix("data:") else {
                continue;
            };
            let data = data.trim();
            if data.is_empty() || data == "[DONE]" {
                continue;
            }
            let Ok(value) = serde_json::from_str::<Value>(data) else {
                continue;
            };
            if let Some(delta) = value
                .get("choices")
                .and_then(Value::as_array)
                .and_then(|choices| choices.first())
                .and_then(|choice| choice.get("delta"))
            {
                if let Some(piece) = delta.get("content").and_then(Value::as_str) {
                    content.push_str(piece);
                }
                if let Some(piece) = delta.get("reasoning_content").and_then(Value::as_str) {
                    reasoning.push_str(piece);
                }
            }
        }
        if cancel.map(|active| active.is_cancelled()).unwrap_or(false) {
            return Err(ClientError::new(ClientErrorKind::Cancelled, "请求已取消"));
        }
        let chosen = if !content.trim().is_empty() {
            content
        } else {
            reasoning
        };
        if chosen.trim().is_empty() {
            return Err(ClientError::new(
                ClientErrorKind::InvalidResponse,
                "模型流式响应为空或无法解析",
            ));
        }
        Ok(ChatCompletion { content: chosen })
    }
}

impl Default for DeepSeekClient {
    fn default() -> Self {
        Self::new()
    }
}

fn map_transport_error(error: &reqwest::Error) -> ClientError {
    if error.is_timeout() {
        ClientError::new(ClientErrorKind::Timeout, "模型服务响应超时，已停止等待并保留原文")
    } else if error.is_connect() {
        ClientError::new(
            ClientErrorKind::Network,
            "无法连接模型服务，请检查网络或服务地址",
        )
    } else {
        ClientError::new(ClientErrorKind::Network, "模型服务请求失败（网络异常或连接中断）")
    }
}

/// 提取上游 JSON 错误摘要（`error.message` / `error` 字符串 / `message` / `detail`）。
pub fn extract_upstream_error_message(body: &str) -> Option<String> {
    let parsed: Value = serde_json::from_str(body.trim()).ok()?;
    let candidate = parsed
        .pointer("/error/message")
        .and_then(Value::as_str)
        .or_else(|| parsed.get("error").and_then(Value::as_str))
        .or_else(|| parsed.get("message").and_then(Value::as_str))
        .or_else(|| parsed.get("detail").and_then(Value::as_str))
        .or_else(|| parsed.pointer("/error/code").and_then(Value::as_str))?;
    let trimmed = candidate.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// 把任何形如 `sk-xxxx` 的令牌片段替换为 `[已脱敏]`。
fn redact_sk_tokens(input: &str) -> String {
    let chars: Vec<char> = input.chars().collect();
    let mut out = String::with_capacity(input.len());
    let mut index = 0;
    while index < chars.len() {
        let is_start = chars[index] == 's'
            && index + 2 < chars.len()
            && chars[index + 1] == 'k'
            && chars[index + 2] == '-';
        if is_start {
            let mut end = index + 3;
            while end < chars.len()
                && (chars[end].is_ascii_alphanumeric() || chars[end] == '_' || chars[end] == '-')
            {
                end += 1;
            }
            if end - index >= 9 {
                out.push_str("[已脱敏]");
                index = end;
                continue;
            }
        }
        out.push(chars[index]);
        index += 1;
    }
    out
}

/// 清理错误摘要：压缩换行、脱敏 Key（精确匹配本次 Key + 兜底 sk- token）、截断前 160 字。
pub fn sanitize_error_detail(detail: &str, api_key: Option<&str>) -> String {
    let compact = detail.replace(|c: char| matches!(c, '\r' | '\n' | '\t'), " ");
    let mut cleaned = compact.trim().to_string();
    if let Some(key) = api_key.map(str::trim).filter(|key| key.len() >= 4) {
        cleaned = cleaned.replace(key, "[已脱敏]");
    }
    let cleaned = redact_sk_tokens(&cleaned);
    let mut truncated: String = cleaned.chars().take(160).collect();
    if cleaned.chars().count() > 160 {
        truncated.push('…');
    }
    truncated
}

fn map_status_error(status: u16, body: &str, api_key: Option<&str>) -> ClientError {
    let (kind, base_message) = match status {
        401 | 403 => (
            ClientErrorKind::Auth,
            format!("模型服务鉴权失败（HTTP {status}），请检查 API Key"),
        ),
        402 => (
            ClientErrorKind::Quota,
            "模型服务余额不足或额度受限（HTTP 402）".to_string(),
        ),
        429 => (
            ClientErrorKind::RateLimit,
            "模型服务请求过于频繁或已达限额（HTTP 429），请稍后再试".to_string(),
        ),
        500..=599 => (
            ClientErrorKind::Server,
            format!("模型服务暂时不可用（HTTP {status}）"),
        ),
        _ => (
            ClientErrorKind::BadResponse,
            format!("模型服务返回异常状态（HTTP {status}）"),
        ),
    };
    let message = match extract_upstream_error_message(body) {
        Some(detail) => {
            let detail = sanitize_error_detail(&detail, api_key);
            if detail.is_empty() {
                base_message
            } else {
                format!("{base_message}：{detail}")
            }
        }
        None => base_message,
    };
    ClientError::new(kind, message).with_status(status)
}

/// 解析模型列表响应：兼容 OpenAI `{ "data": [{ "id": ... }] }`、`{ "models": [...] }` 与顶层数组；
/// 去重并按字典序排序。
pub fn parse_model_ids(body: &str) -> Option<Vec<String>> {
    let value: Value = serde_json::from_str(body.trim()).ok()?;
    let entries: Vec<&Value> = if let Some(array) = value.as_array() {
        array.iter().collect()
    } else if let Some(array) = value.get("data").and_then(Value::as_array) {
        array.iter().collect()
    } else if let Some(array) = value.get("models").and_then(Value::as_array) {
        array.iter().collect()
    } else {
        return None;
    };
    let mut ids = std::collections::BTreeSet::new();
    for entry in entries {
        let id = match entry {
            Value::String(text) => Some(text.trim()),
            Value::Object(map) => map
                .get("id")
                .and_then(Value::as_str)
                .or_else(|| map.get("name").and_then(Value::as_str))
                .or_else(|| map.get("model").and_then(Value::as_str))
                .map(str::trim),
            _ => None,
        };
        if let Some(id) = id.filter(|id| !id.is_empty()) {
            ids.insert(id.to_string());
        }
    }
    Some(ids.into_iter().collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_resolution_supports_v1_and_full_path() {
        assert_eq!(
            resolve_chat_endpoint("https://api.deepseek.com").unwrap(),
            "https://api.deepseek.com/v1/chat/completions"
        );
        assert_eq!(
            resolve_chat_endpoint("https://api.deepseek.com/").unwrap(),
            "https://api.deepseek.com/v1/chat/completions"
        );
        assert_eq!(
            resolve_chat_endpoint("https://api.deepseek.com/v1").unwrap(),
            "https://api.deepseek.com/v1/chat/completions"
        );
        assert_eq!(
            resolve_chat_endpoint("https://proxy.example.com/chat/completions").unwrap(),
            "https://proxy.example.com/chat/completions"
        );
        assert_eq!(
            resolve_chat_endpoint("http://127.0.0.1:9999").unwrap(),
            "http://127.0.0.1:9999/v1/chat/completions"
        );
        assert!(resolve_chat_endpoint("").is_err());
        assert!(resolve_chat_endpoint("file:///c:/x").is_err());
    }

    #[test]
    fn opencode_go_and_models_endpoints_resolve_consistently() {
        for (base, chat, models) in [
            (
                "https://opencode.ai/zen/go/v1",
                "https://opencode.ai/zen/go/v1/chat/completions",
                "https://opencode.ai/zen/go/v1/models",
            ),
            (
                "https://opencode.ai/zen/go/v1/",
                "https://opencode.ai/zen/go/v1/chat/completions",
                "https://opencode.ai/zen/go/v1/models",
            ),
            (
                "https://opencode.ai/zen/go",
                "https://opencode.ai/zen/go/v1/chat/completions",
                "https://opencode.ai/zen/go/v1/models",
            ),
            (
                "https://opencode.ai/inference/go/openai/v1",
                "https://opencode.ai/inference/go/openai/v1/chat/completions",
                "https://opencode.ai/inference/go/openai/v1/models",
            ),
            (
                "https://opencode.ai/inference/go",
                "https://opencode.ai/inference/go/v1/chat/completions",
                "https://opencode.ai/inference/go/v1/models",
            ),
            (
                "https://api.deepseek.com",
                "https://api.deepseek.com/v1/chat/completions",
                "https://api.deepseek.com/v1/models",
            ),
            (
                "https://proxy.example.com/v1",
                "https://proxy.example.com/v1/chat/completions",
                "https://proxy.example.com/v1/models",
            ),
            (
                "https://proxy.example.com/chat/completions",
                "https://proxy.example.com/chat/completions",
                "https://proxy.example.com/models",
            ),
            (
                "https://proxy.example.com/models",
                "https://proxy.example.com/chat/completions",
                "https://proxy.example.com/models",
            ),
        ] {
            assert_eq!(resolve_chat_endpoint(base).unwrap(), chat, "chat {base}");
            assert_eq!(resolve_models_endpoint(base).unwrap(), models, "models {base}");
        }
        assert!(resolve_models_endpoint("").is_err());
        assert!(resolve_models_endpoint("file:///c:/x").is_err());
    }

    #[test]
    fn opencode_session_header_only_attached_for_opencode_hosts() {
        let (name, value) =
            opencode_session_header("https://opencode.ai/zen/go/v1/chat/completions").unwrap();
        assert_eq!(name, "x-opencode-session");
        assert!(value.starts_with("stellajot-"));
        assert!(value.len() > "stellajot-".len());
        assert!(opencode_session_header("https://api.opencode.ai/v1/models").is_some());
        assert!(opencode_session_header("https://api.deepseek.com/v1/chat/completions").is_none());
        assert!(opencode_session_header("http://127.0.0.1:8080/zen/go/v1/models").is_none());
    }

    #[test]
    fn status_error_mapping_extracts_redacts_and_truncates_upstream_detail() {
        assert_eq!(map_status_error(401, "", None).code(), "AGENT_AUTH");
        assert_eq!(map_status_error(402, "", None).code(), "AGENT_QUOTA");
        assert_eq!(map_status_error(429, "", None).code(), "AGENT_RATE_LIMIT");
        assert_eq!(map_status_error(500, "", None).code(), "AGENT_SERVER");
        assert_eq!(map_status_error(503, "", None).code(), "AGENT_SERVER");
        assert_eq!(map_status_error(400, "", None).code(), "AGENT_BAD_RESPONSE");

        let secret = "sk-live-super-secret-987654321";
        let model_missing = map_status_error(
            400,
            r#"{"error":{"message":"Model not found: opencode-go-typo","type":"invalid_request_error"}}"#,
            Some(secret),
        );
        assert!(model_missing.message.contains("HTTP 400"));
        assert!(model_missing.message.contains("Model not found: opencode-go-typo"));
        assert_eq!(model_missing.status, Some(400));

        let auth = map_status_error(
            401,
            &format!(r#"{{"error":{{"message":"invalid key provided: {secret}"}}}}"#),
            Some(secret),
        );
        assert_eq!(auth.code(), "AGENT_AUTH");
        assert!(auth.message.contains("invalid key provided"));
        assert!(!auth.message.contains(secret), "错误信息不得包含明文 Key");
        assert!(auth.message.contains("[已脱敏]"));

        // 未传入本次 Key 时兜底脱敏 sk- 令牌。
        let leaked = map_status_error(
            401,
            r#"{"error":"bad token sk-another-leaked-token-12345"}"#,
            None,
        );
        assert!(!leaked.message.contains("sk-another-leaked-token-12345"));

        // 超长上游错误截断到前 160 字（加省略号）。
        let long = "x".repeat(300);
        let truncated = map_status_error(
            500,
            &format!(r#"{{"error":{{"message":"{long}"}}}}"#),
            None,
        );
        let detail = truncated.message.split('：').nth(1).unwrap_or("");
        assert_eq!(detail.chars().filter(|c| *c == 'x').count(), 160);
        assert!(detail.ends_with('…'));

        // 非 JSON 响应不臆造摘要，仅保留固定状态码文案。
        let plain = map_status_error(502, "<html>bad gateway</html>", None);
        assert!(!plain.message.contains("html"));
        assert_eq!(plain.code(), "AGENT_SERVER");
    }

    #[test]
    fn parse_model_ids_supports_openai_models_and_array_shapes() {
        let openai = r#"{"object":"list","data":[{"id":"zeta"},{"id":"alpha"},{"id":"zeta"}]}"#;
        assert_eq!(
            parse_model_ids(openai).unwrap(),
            vec!["alpha".to_string(), "zeta".to_string()]
        );
        let models = r#"{"models":[{"name":"m2"},{"id":"m1"},"m0"]}"#;
        assert_eq!(
            parse_model_ids(models).unwrap(),
            vec!["m0".to_string(), "m1".to_string(), "m2".to_string()]
        );
        let array = r#"["b","a","a"]"#;
        assert_eq!(
            parse_model_ids(array).unwrap(),
            vec!["a".to_string(), "b".to_string()]
        );
        assert!(parse_model_ids("not json").is_none());
        assert!(parse_model_ids(r#"{"unexpected":true}"#).is_none());
    }

    #[test]
    fn opencode_host_requests_attach_session_header_over_mock_http() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::sync::{Arc, Mutex};
        use std::time::Duration;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let captured: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let captured_thread = captured.clone();
        let handle = std::thread::spawn(move || {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_millis(800)))
                    .unwrap();
                let mut buf = Vec::new();
                let mut chunk = [0u8; 2048];
                loop {
                    match stream.read(&mut chunk) {
                        Ok(0) => break,
                        Ok(n) => {
                            buf.extend_from_slice(&chunk[..n]);
                            let text = String::from_utf8_lossy(&buf);
                            if let Some(pos) = text.find("\r\n\r\n") {
                                let headers = &text[..pos];
                                let content_len = headers
                                    .lines()
                                    .find_map(|line| {
                                        let lower = line.to_ascii_lowercase();
                                        lower
                                            .strip_prefix("content-length:")
                                            .map(|value| value.trim().parse::<usize>().unwrap_or(0))
                                    })
                                    .unwrap_or(0);
                                if buf.len() >= pos + 4 + content_len {
                                    break;
                                }
                            }
                        }
                        Err(_) => break,
                    }
                }
                let request = String::from_utf8_lossy(&buf).to_string();
                let is_models = request.starts_with("GET /zen/go/v1/models ");
                captured_thread.lock().unwrap().push(request);
                let body = if is_models {
                    r#"{"object":"list","data":[{"id":"model-b"},{"id":"model-a"}]}"#
                } else {
                    r#"{"choices":[{"message":{"content":"pong"}}]}"#
                };
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
            }
        });

        let client = DeepSeekClient::with_resolve("opencode.ai", addr);
        let models = client
            .list_models("http://opencode.ai/zen/go/v1", "sk-opencode-key-123456")
            .unwrap();
        assert_eq!(models, vec!["model-a".to_string(), "model-b".to_string()]);

        let config = ClientConfig {
            base_url: "http://opencode.ai/zen/go/v1".to_string(),
            api_key: "sk-opencode-key-123456".to_string(),
            model: "opencode-go-model".to_string(),
        };
        let request = ChatRequest {
            messages: vec![ChatMessage::user("ping")],
            json_mode: false,
            max_tokens: Some(16),
            temperature: Some(0.0),
            timeout_ms: Some(2_000),
            stream: false,
        };
        let completion = client.complete(&config, &request, None).unwrap();
        assert_eq!(completion.content, "pong");
        handle.join().unwrap();

        let requests = captured.lock().unwrap();
        assert_eq!(requests.len(), 2);
        assert!(requests[0].starts_with("GET /zen/go/v1/models HTTP/1.1"));
        assert!(requests[1].starts_with("POST /zen/go/v1/chat/completions HTTP/1.1"));
        for request in requests.iter() {
            let lower = request.to_ascii_lowercase();
            assert!(
                lower.contains("authorization: bearer sk-opencode-key-123456"),
                "必须携带 Bearer Key: {lower}"
            );
            assert!(
                lower.contains("x-opencode-session: stellajot-"),
                "opencode.ai 请求必须携带 x-opencode-session: {lower}"
            );
        }
    }
}
