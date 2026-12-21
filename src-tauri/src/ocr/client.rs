use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// 与 `ocr-worker/PROTOCOL.md` 对齐的协议版本。
pub const OCR_PROTOCOL_VERSION: i64 = 1;
pub const DEFAULT_OCR_TIMEOUT_MS: i64 = 15_000;
/// 宿主等待子进程响应的余量：协议要求按 `timeout_ms + 余量` 设置读超时。
pub const HOST_TIMEOUT_MARGIN_MS: i64 = 5_000;

#[derive(Debug, Clone)]
pub struct OcrConfig {
    pub exe_path: PathBuf,
    pub models_dir: Option<PathBuf>,
    pub attachments_root: PathBuf,
    pub idle_timeout_sec: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct OcrRequestOptions {
    #[serde(default)]
    pub long_image_split: Option<bool>,
    #[serde(default)]
    pub max_pixels: Option<i64>,
    #[serde(default)]
    pub timeout_ms: Option<i64>,
}

/// `health` 响应。字段名与 `src/ipc/types.ts::OcrHealth` 一致。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OcrHealth {
    pub protocol_version: i64,
    pub engine: String,
    pub engine_version: String,
    pub model_set: String,
    pub model_version: String,
    pub loaded: bool,
    pub models_ok: bool,
    pub model_status: String,
    pub model_errors: Vec<String>,
    pub idle_timeout_sec: i64,
    pub elapsed_ms: Option<i64>,
}

/// 单行识别结果。`box` 为原图坐标系 4 个角点（左上起顺时针）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct OcrLine {
    pub text: String,
    pub score: f64,
    #[serde(rename = "box")]
    pub bbox: Vec<[i64; 2]>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct OcrResult {
    /// `done` 或 `empty`。
    pub status: String,
    pub text: String,
    pub lines: Vec<OcrLine>,
    pub model_version: String,
    pub elapsed_ms: i64,
}

/// 宿主侧 OCR 调用错误。`code` 使用前端契约中的 ErrorCode（OCR_*）。
#[derive(Debug, Clone, PartialEq)]
pub struct OcrCallError {
    pub code: String,
    pub sidecar_code: Option<String>,
    pub message: String,
    /// 传输层失败（可重建进程重试）或子进程 INTERNAL_ERROR（可重试一次）。
    pub retryable: bool,
}

impl OcrCallError {
    fn unavailable(message: impl Into<String>) -> Self {
        Self {
            code: "OCR_UNAVAILABLE".to_string(),
            sidecar_code: None,
            message: message.into(),
            retryable: false,
        }
    }

    fn transport(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            sidecar_code: None,
            message: message.into(),
            retryable: true,
        }
    }

    fn protocol(message: impl Into<String>) -> Self {
        Self {
            code: "OCR_PROTOCOL_ERROR".to_string(),
            sidecar_code: None,
            message: message.into(),
            retryable: true,
        }
    }

    fn from_sidecar(code: &str, message: &str) -> Self {
        let host_code = match code {
            "OCR_TIMEOUT" => "OCR_TIMEOUT",
            "MODEL_MISSING" => "OCR_UNAVAILABLE",
            _ => "OCR_FAILED",
        };
        Self {
            code: host_code.to_string(),
            sidecar_code: Some(code.to_string()),
            message: message.to_string(),
            retryable: code == "INTERNAL_ERROR",
        }
    }

    pub fn host_code(&self) -> &str {
        &self.code
    }

    pub fn detail_message(&self) -> String {
        match &self.sidecar_code {
            Some(sidecar) if sidecar != &self.code => {
                format!("[{}] {}", self.code, self.message)
                    .replace("[OCR_FAILED]", &format!("[OCR_FAILED/{sidecar}]"))
                    .replace("[OCR_UNAVAILABLE]", &format!("[OCR_UNAVAILABLE/{sidecar}]"))
            }
            Some(_) => format!("[{}] {}", self.code, self.message),
            None => format!("[{}] {}", self.code, self.message),
        }
    }

    pub fn into_api_error(self) -> crate::error::ApiError {
        let mut details = serde_json::Map::new();
        if let Some(sidecar) = &self.sidecar_code {
            details.insert("sidecarCode".to_string(), Value::String(sidecar.clone()));
        }
        let message = match self.sidecar_code.as_deref() {
            Some("MODEL_MISSING") => format!(
                "本机 OCR 模型组件缺失或校验失败：{}（不会联网下载，请检查安装包中的 models 目录）",
                self.message
            ),
            Some("INVALID_IMAGE") => format!("图片无法识别（格式不支持或已损坏）：{}", self.message),
            Some("IMAGE_TOO_LARGE") => format!("图片超出识别大小限制：{}", self.message),
            Some("OCR_TIMEOUT") => format!("本机 OCR 识别超时：{}", self.message),
            _ => format!("[{}] {}", self.code, self.message),
        };
        let mut error = crate::error::ApiError::new(self.code, message);
        if !details.is_empty() {
            error = error.with_details(Value::Object(details));
        }
        error
    }
}

impl From<OcrCallError> for crate::error::ApiError {
    fn from(value: OcrCallError) -> Self {
        value.into_api_error()
    }
}

#[derive(Debug, Deserialize)]
struct RawResponse {
    #[serde(default)]
    v: Option<i64>,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    ok: bool,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    error_code: Option<String>,
    #[serde(default)]
    message: Option<String>,
    #[serde(default)]
    elapsed_ms: Option<i64>,
    // ocr
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    lines: Option<Vec<OcrLine>>,
    #[serde(default)]
    model_version: Option<String>,
    // health
    #[serde(default)]
    protocol_version: Option<i64>,
    #[serde(default)]
    engine: Option<String>,
    #[serde(default)]
    engine_version: Option<String>,
    #[serde(default)]
    model_set: Option<String>,
    #[serde(default)]
    loaded: Option<bool>,
    #[serde(default)]
    models_ok: Option<bool>,
    #[serde(default)]
    model_status: Option<String>,
    #[serde(default)]
    model_errors: Option<Vec<String>>,
    #[serde(default)]
    idle_timeout_sec: Option<i64>,
    // unload
    #[serde(default)]
    unloaded: Option<bool>,
}

struct ChildProcess {
    child: Child,
    stdin: Option<ChildStdin>,
    rx: Receiver<String>,
    reader: Option<JoinHandle<()>>,
}

/// 行定界 JSON 的 OCR 子进程客户端：串行请求、独立 stdout 读线程 + `recv_timeout`、
/// stderr 排空线程、传输失败自动重建进程并重试一次。
pub struct OcrClient {
    config: OcrConfig,
    process: Option<ChildProcess>,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
    request_seq: u64,
}

impl OcrClient {
    pub fn new(config: OcrConfig) -> Self {
        Self {
            config,
            process: None,
            stderr_tail: Arc::new(Mutex::new(VecDeque::new())),
            request_seq: 0,
        }
    }

    pub fn config(&self) -> &OcrConfig {
        &self.config
    }

    pub fn stderr_tail(&self) -> Vec<String> {
        self.stderr_tail
            .lock()
            .map(|guard| guard.iter().cloned().collect())
            .unwrap_or_default()
    }

    fn next_id(&mut self, op: &str) -> String {
        self.request_seq += 1;
        let short = uuid::Uuid::new_v4().simple().to_string();
        format!("{op}-{}-{}", self.request_seq, &short[..8])
    }

    fn spawn(&mut self) -> Result<(), OcrCallError> {
        if !self.config.exe_path.is_file() {
            return Err(OcrCallError::unavailable(format!(
                "未找到 OCR 子进程可执行文件：{}",
                self.config.exe_path.display()
            )));
        }
        std::fs::create_dir_all(&self.config.attachments_root).map_err(|e| {
            OcrCallError::unavailable(format!("无法创建附件根目录：{e}"))
        })?;

        let mut command = Command::new(&self.config.exe_path);
        command
            .arg("--attachments-root")
            .arg(&self.config.attachments_root)
            .arg("--idle-timeout-sec")
            .arg(self.config.idle_timeout_sec.to_string());
        if let Some(models_dir) = &self.config.models_dir {
            command.arg("--models-dir").arg(models_dir);
        }
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // CREATE_NO_WINDOW：GUI 进程拉起子进程时不弹出控制台窗口。
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = command.spawn().map_err(|e| {
            OcrCallError::unavailable(format!(
                "无法启动 OCR 子进程 {}：{e}",
                self.config.exe_path.display()
            ))
        })?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().ok_or_else(|| {
            OcrCallError::unavailable("OCR 子进程缺少 stdout 管道")
        })?;
        let stderr = child.stderr.take();

        // stdout 专用读线程：逐行读取并以 channel 交给请求线程，读取本身不设阻塞超时。
        let (tx, rx) = mpsc::channel::<String>();
        let reader = std::thread::Builder::new()
            .name("stellajot-ocr-stdout".to_string())
            .spawn(move || {
                let reader = BufReader::new(stdout);
                for line in reader.lines() {
                    match line {
                        Ok(text) => {
                            let cleaned = text.trim_start_matches('\u{feff}').to_string();
                            if cleaned.trim().is_empty() {
                                continue;
                            }
                            if tx.send(cleaned).is_err() {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
                // 线程结束 → tx 丢弃 → 接收端得到 Disconnected，即 EOF。
            })
            .map_err(|e| OcrCallError::unavailable(format!("无法创建 stdout 读线程：{e}")))?;

        // stderr 排空线程：保留最近若干行用于诊断，不参与协议解析。
        if let Some(stderr) = stderr {
            let tail = Arc::clone(&self.stderr_tail);
            let _ = std::thread::Builder::new()
                .name("stellajot-ocr-stderr".to_string())
                .spawn(move || {
                    let reader = BufReader::new(stderr);
                    for line in reader.lines() {
                        let Ok(line) = line else { break };
                        if let Ok(mut guard) = tail.lock() {
                            if guard.len() >= 40 {
                                guard.pop_front();
                            }
                            guard.push_back(line);
                        }
                    }
                });
        }

        self.process = Some(ChildProcess {
            child,
            stdin,
            rx,
            reader: Some(reader),
        });
        Ok(())
    }

    fn kill_process(&mut self) {
        if let Some(mut process) = self.process.take() {
            process.stdin.take();
            let _ = process.child.kill();
            let _ = process.child.wait();
            if let Some(reader) = process.reader.take() {
                let _ = reader.join();
            }
        }
    }

    fn ensure_process(&mut self) -> Result<(), OcrCallError> {
        if let Some(process) = self.process.as_mut() {
            match process.child.try_wait() {
                Ok(None) => return Ok(()),
                Ok(Some(status)) => {
                    let _ = status;
                    self.kill_process();
                }
                Err(_) => {
                    self.kill_process();
                }
            }
        }
        self.spawn()
    }

    /// 发送单条请求等待响应。`allow_retry` 时传输失败会重建进程重试一次；
    /// 子进程返回 INTERNAL_ERROR 时也会原地重发一次。
    fn request(
        &mut self,
        op: &str,
        extra: Value,
        timeout_ms: i64,
        allow_retry: bool,
    ) -> Result<RawResponse, OcrCallError> {
        let attempts = if allow_retry { 2 } else { 1 };
        let mut last_error: Option<OcrCallError> = None;
        for attempt in 0..attempts {
            let id = self.next_id(op);
            match self.send_and_wait(&id, op, &extra, timeout_ms) {
                Ok((response, _elapsed)) => {
                    let transport_bad_id = response.id.as_deref() != Some(id.as_str());
                    let version_bad = response.v != Some(OCR_PROTOCOL_VERSION);
                    if transport_bad_id || version_bad {
                        self.kill_process();
                        last_error = Some(OcrCallError::protocol(format!(
                            "OCR 子进程响应信封不匹配（期望 id={id}, v={OCR_PROTOCOL_VERSION}；实际 id={:?}, v={:?}）",
                            response.id, response.v
                        )));
                        continue;
                    }
                    if !response.ok {
                        let sidecar_code = response
                            .error_code
                            .clone()
                            .unwrap_or_else(|| "INTERNAL_ERROR".to_string());
                        let message = response
                            .message
                            .clone()
                            .unwrap_or_else(|| "子进程返回失败但未附带说明".to_string());
                        let error = OcrCallError::from_sidecar(&sidecar_code, &message);
                        if error.retryable && attempt + 1 < attempts {
                            last_error = Some(error);
                            continue;
                        }
                        return Err(error);
                    }
                    return Ok(response);
                }
                Err(error) => {
                    // 传输层错误时 send_and_wait 已终止异常进程；重试会重新 spawn。
                    if error.retryable && attempt + 1 < attempts {
                        last_error = Some(error);
                        continue;
                    }
                    return Err(error);
                }
            }
        }
        Err(last_error.unwrap_or_else(|| OcrCallError::protocol("OCR 请求重试后仍失败")))
    }

    fn send_and_wait(
        &mut self,
        id: &str,
        op: &str,
        extra: &Value,
        timeout_ms: i64,
    ) -> Result<(RawResponse, i64), OcrCallError> {
        self.ensure_process()?;
        let mut payload = json!({
            "v": OCR_PROTOCOL_VERSION,
            "id": id,
            "op": op,
        });
        if let (Some(target), Some(extra_map)) = (payload.as_object_mut(), extra.as_object()) {
            for (key, value) in extra_map {
                target.insert(key.clone(), value.clone());
            }
        }
        let line = serde_json::to_string(&payload)
            .map_err(|e| OcrCallError::protocol(format!("请求序列化失败：{e}")))?;

        let started = Instant::now();
        let write_result = {
            let Some(process) = self.process.as_mut() else {
                return Err(OcrCallError::transport("OCR_UNAVAILABLE", "OCR 子进程未运行"));
            };
            let Some(stdin) = process.stdin.as_mut() else {
                return Err(OcrCallError::transport("OCR_UNAVAILABLE", "OCR 子进程 stdin 已关闭"));
            };
            stdin
                .write_all(line.as_bytes())
                .and_then(|_| stdin.write_all(b"\n"))
                .and_then(|_| stdin.flush())
        };
        if let Err(error) = write_result {
            self.kill_process();
            return Err(OcrCallError::transport(
                "OCR_UNAVAILABLE",
                format!("写入 OCR 子进程失败：{error}"),
            ));
        }

        let wait = Duration::from_millis(timeout_ms.max(1) as u64);
        let received = {
            let Some(process) = self.process.as_mut() else {
                return Err(OcrCallError::transport("OCR_UNAVAILABLE", "OCR 子进程未运行"));
            };
            process.rx.recv_timeout(wait)
        };
        let elapsed_ms = started.elapsed().as_millis() as i64;

        match received {
            Ok(line) => {
                let response: RawResponse = serde_json::from_str(&line).map_err(|e| {
                    self.kill_process();
                    OcrCallError::protocol(format!(
                        "OCR 子进程输出不是合法协议 JSON：{e}；原始行：{}",
                        truncate_for_log(&line)
                    ))
                })?;
                Ok((response, elapsed_ms))
            }
            Err(RecvTimeoutError::Timeout) => {
                self.kill_process();
                Err(OcrCallError::transport(
                    "OCR_TIMEOUT",
                    format!(
                        "等待 OCR 子进程响应超时（{} ms，op={op}）；已重启子进程，原图保留",
                        timeout_ms
                    ),
                ))
            }
            Err(RecvTimeoutError::Disconnected) => {
                self.kill_process();
                let tail = self
                    .stderr_tail()
                    .into_iter()
                    .rev()
                    .take(3)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect::<Vec<_>>()
                    .join(" | ");
                Err(OcrCallError::transport(
                    "OCR_PROTOCOL_ERROR",
                    if tail.is_empty() {
                        format!("OCR 子进程提前退出（op={op}），未返回响应")
                    } else {
                        format!("OCR 子进程提前退出（op={op}），未返回响应；stderr: {}", truncate_for_log(&tail))
                    },
                ))
            }
        }
    }

    /// `health`：探测进程、协议版本与模型文件完整性（不加载模型）。
    pub fn health(&mut self) -> Result<OcrHealth, OcrCallError> {
        let response = self.request("health", json!({}), 15_000, true)?;
        let protocol_version = response.protocol_version.unwrap_or(0);
        if protocol_version != OCR_PROTOCOL_VERSION {
            return Err(OcrCallError {
                code: "OCR_PROTOCOL_ERROR".to_string(),
                sidecar_code: None,
                message: format!(
                    "OCR 子进程协议版本 {protocol_version} 与宿主支持的 {OCR_PROTOCOL_VERSION} 不一致"
                ),
                retryable: false,
            });
        }
        Ok(OcrHealth {
            protocol_version,
            engine: response.engine.unwrap_or_default(),
            engine_version: response.engine_version.unwrap_or_default(),
            model_set: response.model_set.unwrap_or_default(),
            model_version: response
                .model_version
                .unwrap_or_else(|| "unknown".to_string()),
            loaded: response.loaded.unwrap_or(false),
            models_ok: response.models_ok.unwrap_or(false),
            model_status: response.model_status.unwrap_or_default(),
            model_errors: response.model_errors.unwrap_or_default(),
            idle_timeout_sec: response.idle_timeout_sec.unwrap_or(0),
            elapsed_ms: response.elapsed_ms,
        })
    }

    /// `ocr`：识别受控附件根目录内的一张图片，超时按 `timeout_ms + 余量`。
    pub fn ocr(
        &mut self,
        rel_path: &str,
        options: &OcrRequestOptions,
    ) -> Result<OcrResult, OcrCallError> {
        if rel_path.is_empty() || rel_path.contains("..") || rel_path.contains(':') {
            return Err(OcrCallError {
                code: "OCR_FAILED".to_string(),
                sidecar_code: Some("PATH_OUT_OF_BOUNDS".to_string()),
                message: "rel_path 必须是附件根目录内的相对路径".to_string(),
                retryable: false,
            });
        }
        let requested_timeout = options
            .timeout_ms
            .unwrap_or(DEFAULT_OCR_TIMEOUT_MS)
            .clamp(1, 120_000);
        let mut option_map = serde_json::Map::new();
        if let Some(value) = options.long_image_split {
            option_map.insert("long_image_split".to_string(), Value::Bool(value));
        }
        if let Some(value) = options.max_pixels {
            option_map.insert("max_pixels".to_string(), Value::from(value));
        }
        if let Some(value) = options.timeout_ms {
            option_map.insert("timeout_ms".to_string(), Value::from(value));
        }
        let extra = json!({
            "rel_path": rel_path,
            "options": Value::Object(option_map),
        });
        let host_timeout = requested_timeout + HOST_TIMEOUT_MARGIN_MS;
        let response = self.request("ocr", extra, host_timeout, true)?;
        let status = response.status.unwrap_or_else(|| "done".to_string());
        Ok(OcrResult {
            status: if status == "empty" {
                "empty".to_string()
            } else {
                "done".to_string()
            },
            text: response.text.unwrap_or_default(),
            lines: response.lines.unwrap_or_default(),
            model_version: response
                .model_version
                .unwrap_or_else(|| "unknown".to_string()),
            elapsed_ms: response
                .elapsed_ms
                .unwrap_or(0),
        })
    }

    /// `unload`：释放已加载的模型会话，进程保持存活。未加载时返回 false。
    pub fn unload(&mut self) -> Result<bool, OcrCallError> {
        // 从未启动（或已 shutdown）时不拉起子进程，直接视为未加载。
        if self.process.is_none() {
            return Ok(false);
        }
        let response = self.request("unload", json!({}), 15_000, true)?;
        Ok(response.unloaded.unwrap_or(false))
    }

    /// 发送 `shutdown` 并最多等待 3 秒，超时强制结束；随后回收读线程。
    pub fn shutdown(&mut self) {
        if self.process.is_none() {
            return;
        }
        let id = self.next_id("shutdown");
        let _ = self.send_and_wait(&id, "shutdown", &json!({}), 2_000);
        if let Some(process) = self.process.as_mut() {
            process.stdin.take();
            let deadline = Instant::now() + Duration::from_secs(3);
            loop {
                match process.child.try_wait() {
                    Ok(Some(_)) => break,
                    _ => {
                        if Instant::now() >= deadline {
                            let _ = process.child.kill();
                            let _ = process.child.wait();
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(25));
                    }
                }
            }
        }
        if let Some(mut process) = self.process.take() {
            if let Some(reader) = process.reader.take() {
                let _ = reader.join();
            }
        }
    }
}

impl Drop for OcrClient {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn truncate_for_log(text: &str) -> String {
    let max = 240;
    if text.chars().count() <= max {
        return text.to_string();
    }
    let truncated: String = text.chars().take(max).collect();
    format!("{truncated}…")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sidecar_error_maps_to_host_codes() {
        let timeout = OcrCallError::from_sidecar("OCR_TIMEOUT", "OCR exceeded the 1 ms timeout.");
        assert_eq!(timeout.code, "OCR_TIMEOUT");
        assert!(!timeout.retryable);
        let missing = OcrCallError::from_sidecar("MODEL_MISSING", "manifest_missing");
        assert_eq!(missing.code, "OCR_UNAVAILABLE");
        assert_eq!(missing.sidecar_code.as_deref(), Some("MODEL_MISSING"));
        let invalid = OcrCallError::from_sidecar("INVALID_IMAGE", "bad png");
        assert_eq!(invalid.code, "OCR_FAILED");
        assert_eq!(invalid.sidecar_code.as_deref(), Some("INVALID_IMAGE"));
        let internal = OcrCallError::from_sidecar("INTERNAL_ERROR", "boom");
        assert!(internal.retryable);
    }

    #[test]
    fn missing_exe_is_unavailable() {
        let dir = tempfile::tempdir().unwrap();
        let mut client = OcrClient::new(OcrConfig {
            exe_path: dir.path().join("nope.exe"),
            models_dir: None,
            attachments_root: dir.path().join("attachments"),
            idle_timeout_sec: 90,
        });
        let error = client.health().unwrap_err();
        assert_eq!(error.code, "OCR_UNAVAILABLE");
        assert!(!error.retryable);
    }

    #[test]
    fn ocr_line_serializes_box_as_wire_name() {
        let line = OcrLine {
            text: "张伟".into(),
            score: 0.8387,
            bbox: vec![[40, 24], [120, 24], [120, 64], [40, 64]],
        };
        let value = serde_json::to_value(&line).unwrap();
        assert_eq!(value["text"], "张伟");
        assert_eq!(value["box"][0][0], 40);
        assert!(value.get("bbox").is_none());
    }
}
