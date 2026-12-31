//! v0.5.0：Windows 本地语音输入、120 分钟长录音与离线语音转文字（SenseVoice-Small INT8 + Silero VAD）。
//!
//! 架构要点（对齐 docs/StellaJot-v0.5-roadmap-design.md §3）：
//! - **流式低内存采集**：使用 Win32 `waveIn*`（16 kHz / 16-bit / 单声道 PCM）4 缓冲轮转直接流式写盘至
//!   `<data_dir>/.voice-tmp/`，全程内存恒定（< 64 KiB），支持最长 120 分钟（7,200,000 ms）长录音；
//! - **128 MiB 体积保证**：60 分钟以内保留原声 16 kHz PCM WAV（浏览器 `<audio>` 100% 原生回放）；
//!   超过 60 分钟自动降采样归档为 8 kHz 单声道 WAV（120 分钟 ≈ 115 MiB < 128 MiB），兼顾 ASR 16 kHz 精度与存储上限；
//! - **纯离线 ASR + MSIX 政策 10.2.1 合规**：`sherpa-onnx-c-api.dll` 推理库随包提供，仅将纯数据模型文件
//!   （`model.int8.onnx`、`tokens.txt`、`silero_vad.onnx`）作为按需增强包存放在 `<data_dir>/voice-pack/`；
//! - **私密空间红线**：私密录音强制纯离线，绝不回退云端；锁定/退出瞬间中止采集并清理临时文件。

use std::collections::VecDeque;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, MutexGuard, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

pub mod loopback;
pub use loopback::VoiceInputSource;

use serde::{Deserialize, Serialize};

use crate::error::{ApiError, Result};
use crate::storage::attachments::{
    is_audio_extension, MAX_AUDIO_ATTACHMENT_BYTES, MAX_AUDIO_DURATION_MS,
};
use crate::storage::models::Attachment;

pub const VOICE_PACK_MODEL_ID: &str = "sensevoice-small-int8";
pub const VOICE_QUICK_MAX_MS: i64 = 60 * 1000;
pub const VOICE_TEST_MAX_MS: i64 = 10 * 1000;
pub const VOICE_LONG_MAX_MS: i64 = MAX_AUDIO_DURATION_MS; // 120 分钟
pub const VOICE_SAMPLE_RATE: u32 = 16_000;
/// 超过 60 分钟的长录音归档时降采样为 8 kHz WAV，确保 120 分钟归档严格 < 128 MiB。
const WAV_16K_MAX_BYTES_BEFORE_DOWNSAMPLE: u64 = 115 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceStatus {
    pub supported: bool,
    pub pack_installed: bool,
    pub runtime_available: bool,
    pub model_id: String,
    pub pack_dir: Option<String>,
    pub recording: bool,
    pub paused: bool,
    pub mode: Option<String>,
    pub input_source: String,
    pub is_private: bool,
    pub duration_ms: i64,
    pub max_duration_ms: i64,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceLevelEvent {
    pub level: f32,
    pub duration_ms: i64,
    pub max_duration_ms: i64,
    pub paused: bool,
    pub mode: String,
    pub is_private: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceStopResult {
    pub duration_ms: i64,
    pub transcript: String,
    pub offline_engine_used: bool,
    pub saved_audio: bool,
    pub attachment: Option<Attachment>,
    pub temp_file_path: Option<String>,
    pub message: Option<String>,
}

/// 麦克风/录音来源测试结果（纯内存临时回放，不写入数据库或附件库）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceTestResult {
    pub duration_ms: i64,
    pub peak_level: f32,
    pub has_signal: bool,
    pub input_source: String,
    pub data_url: Option<String>,
    pub message: String,
}

struct ActiveRecording {
    mode: String,
    input_source: VoiceInputSource,
    is_private: bool,
    max_duration_ms: i64,
    temp_wav_path: PathBuf,
    stop_flag: Arc<AtomicBool>,
    pause_flag: Arc<AtomicBool>,
    duration_ms: Arc<Mutex<i64>>,
    join: Option<JoinHandle<Result<i64>>>,
}

struct VoiceInner {
    active: Option<ActiveRecording>,
    last_message: Option<String>,
}

pub struct VoiceService {
    data_dir: PathBuf,
    bundled_pack_dir: Option<PathBuf>,
    inner: Mutex<VoiceInner>,
}

/// 生成随包内置语音引擎包（`voice-pack/`）的候选目录（与 `ocr/`、`memory-pack/` 布局保持一致）。
pub fn resolve_bundled_voice_pack_dir(resource_dir: Option<&Path>) -> Option<PathBuf> {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    let cwd = std::env::current_dir().ok();
    let mut candidates = Vec::new();
    if let Some(dir) = resource_dir {
        candidates.push(dir.join("voice-pack"));
        candidates.push(dir.join("resources").join("voice-pack"));
    }
    if let Some(dir) = exe_dir.as_deref() {
        candidates.push(dir.join("voice-pack"));
        candidates.push(dir.join("resources").join("voice-pack"));
        candidates.push(dir.join("..").join("..").join("resources").join("voice-pack"));
    }
    if let Some(dir) = cwd.as_deref() {
        candidates.push(dir.join("voice-pack"));
        candidates.push(dir.join("resources").join("voice-pack"));
        candidates.push(dir.join("src-tauri").join("resources").join("voice-pack"));
    }
    candidates.into_iter().find(|dir| {
        dir.join(VOICE_PACK_MODEL_ID).join("model.int8.onnx").is_file()
            || dir.join("runtime").join("sherpa-onnx-c-api.dll").is_file()
    })
}

impl VoiceService {
    pub fn new(data_dir: PathBuf) -> Self {
        Self::with_bundled_pack(data_dir, None)
    }

    pub fn with_bundled_pack(data_dir: PathBuf, bundled_pack_dir: Option<PathBuf>) -> Self {
        let tmp_dir = data_dir.join(".voice-tmp");
        if tmp_dir.is_dir() {
            // 启动时静默清理上次异常中断残留的录音临时文件。
            let _ = fs::remove_dir_all(&tmp_dir);
        }
        Self {
            data_dir,
            bundled_pack_dir,
            inner: Mutex::new(VoiceInner {
                active: None,
                last_message: None,
            }),
        }
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn bundled_pack_dir(&self) -> Option<&Path> {
        self.bundled_pack_dir.as_deref()
    }

    fn lock_inner(&self) -> MutexGuard<'_, VoiceInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn pack_root(&self) -> PathBuf {
        self.data_dir
            .join("voice-pack")
            .join(VOICE_PACK_MODEL_ID)
    }

    /// 按优先级定位已就绪的 SenseVoice 模型目录（用户数据目录 → 随包内置 `voice-pack/`）。
    pub fn resolve_model_dir(&self) -> Option<PathBuf> {
        let mut candidates = vec![self.pack_root()];
        if let Some(bundled) = &self.bundled_pack_dir {
            candidates.push(bundled.join(VOICE_PACK_MODEL_ID));
        }
        candidates
            .into_iter()
            .find(|dir| dir.join("model.int8.onnx").is_file() && dir.join("tokens.txt").is_file())
    }

    pub fn is_pack_installed(&self) -> bool {
        self.resolve_model_dir().is_some()
    }

    pub fn is_bundled_pack(&self) -> bool {
        let Some(found) = self.resolve_model_dir() else {
            return false;
        };
        found != self.pack_root()
    }

    pub fn find_sherpa_runtime_dll(&self) -> Option<PathBuf> {
        let mut candidates: Vec<PathBuf> = Vec::new();
        // 优先加载随应用安装的受信任目录（防数据目录 DLL 劫持）。
        if let Some(bundled) = &self.bundled_pack_dir {
            candidates.push(bundled.join("runtime").join("sherpa-onnx-c-api.dll"));
            candidates.push(bundled.join("sherpa-onnx-c-api.dll"));
        }
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                candidates.push(dir.join("voice-pack").join("runtime").join("sherpa-onnx-c-api.dll"));
                candidates.push(dir.join("voice").join("sherpa-onnx-c-api.dll"));
                candidates.push(dir.join("asr").join("sherpa-onnx-c-api.dll"));
                candidates.push(dir.join("sherpa-onnx-c-api.dll"));
                candidates.push(dir.join("ocr").join("sherpa-onnx-c-api.dll"));
            }
        }
        // 非 MSIX 便携版回退：仅当随包未提供时使用经 SHA-256 校验下载的 runtime。
        if !crate::platform_win::is_msix_packaged() {
            candidates.push(
                self.data_dir
                    .join("voice-pack")
                    .join("runtime")
                    .join("sherpa-onnx-c-api.dll"),
            );
        }
        candidates.into_iter().find(|p| p.is_file())
    }

    pub fn status(&self) -> VoiceStatus {
        self.status_with_default_source(VoiceInputSource::Mic)
    }

    pub fn status_with_default_source(&self, default_source: VoiceInputSource) -> VoiceStatus {
        let inner = self.lock_inner();
        let resolved_model = self.resolve_model_dir();
        let pack_installed = resolved_model.is_some();
        let runtime_available = self.find_sherpa_runtime_dll().is_some();
        let pack_dir = resolved_model.map(|p| p.to_string_lossy().to_string());
        if let Some(active) = &inner.active {
            let dur = *active
                .duration_ms
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            VoiceStatus {
                supported: cfg!(windows),
                pack_installed,
                runtime_available,
                model_id: VOICE_PACK_MODEL_ID.to_string(),
                pack_dir,
                recording: true,
                paused: active.pause_flag.load(Ordering::SeqCst),
                mode: Some(active.mode.clone()),
                input_source: active.input_source.as_str().to_string(),
                is_private: active.is_private,
                duration_ms: dur,
                max_duration_ms: active.max_duration_ms,
                message: inner.last_message.clone(),
            }
        } else {
            VoiceStatus {
                supported: cfg!(windows),
                pack_installed,
                runtime_available,
                model_id: VOICE_PACK_MODEL_ID.to_string(),
                pack_dir,
                recording: false,
                paused: false,
                mode: None,
                input_source: default_source.as_str().to_string(),
                is_private: false,
                duration_ms: 0,
                max_duration_ms: VOICE_LONG_MAX_MS,
                message: inner.last_message.clone(),
            }
        }
    }

    /// 离线导入本地已下载的 SenseVoice-Small INT8 模型目录（含 `model.int8.onnx` 与 `tokens.txt`）。
    pub fn import_pack_dir(&self, source_dir: &Path) -> Result<VoiceStatus> {
        if !source_dir.is_dir() {
            return Err(ApiError::validation("请选择有效的离线语音模型目录"));
        }
        let src_model = source_dir.join("model.int8.onnx");
        let src_tokens = source_dir.join("tokens.txt");
        if !src_model.is_file() || !src_tokens.is_file() {
            return Err(ApiError::validation(
                "所选目录缺少 SenseVoice 模型文件（需包含 model.int8.onnx 与 tokens.txt）",
            ));
        }
        let dest = self.pack_root();
        fs::create_dir_all(&dest)?;
        fs::copy(&src_model, dest.join("model.int8.onnx"))?;
        fs::copy(&src_tokens, dest.join("tokens.txt"))?;
        let src_vad = source_dir.join("silero_vad.onnx");
        if src_vad.is_file() {
            fs::copy(&src_vad, dest.join("silero_vad.onnx"))?;
        }
        {
            let mut inner = self.lock_inner();
            inner.last_message = Some("已导入离线语音模型包（SenseVoice-Small INT8）".to_string());
        }
        Ok(self.status())
    }

    /// 卸载本地离线语音模型包并释放磁盘空间。
    pub fn uninstall_pack(&self) -> Result<VoiceStatus> {
        let pack_parent = self.data_dir.join("voice-pack");
        if pack_parent.exists() {
            fs::remove_dir_all(&pack_parent)?;
        }
        {
            let mut inner = self.lock_inner();
            inner.last_message = Some("已卸载离线语音模型包".to_string());
        }
        Ok(self.status())
    }

    /// 启动本地录音（流式写盘，支持 `quick` 60 秒 / `long` 120 分钟，以及麦克风/系统声音来源切换）。
    pub fn start_recording(
        &self,
        mode: &str,
        is_private: bool,
        input_source: VoiceInputSource,
        on_level: Arc<dyn Fn(VoiceLevelEvent) + Send + Sync>,
    ) -> Result<VoiceStatus> {
        let normalized_mode = if mode.eq_ignore_ascii_case("test") {
            "test".to_string()
        } else if mode.eq_ignore_ascii_case("quick") {
            "quick".to_string()
        } else {
            "long".to_string()
        };
        let max_duration_ms = if normalized_mode == "test" {
            VOICE_TEST_MAX_MS
        } else if normalized_mode == "quick" {
            VOICE_QUICK_MAX_MS
        } else {
            VOICE_LONG_MAX_MS
        };

        {
            let inner = self.lock_inner();
            if inner.active.is_some() {
                return Err(ApiError::validation("已有进行中的录音，请先停止或取消"));
            }
        }

        let tmp_dir = self.data_dir.join(".voice-tmp");
        fs::create_dir_all(&tmp_dir)?;
        let temp_wav_path = tmp_dir.join(format!("rec-{}.wav", uuid::Uuid::new_v4()));

        let stop_flag = Arc::new(AtomicBool::new(false));
        let pause_flag = Arc::new(AtomicBool::new(false));
        let duration_ms = Arc::new(Mutex::new(0i64));
        let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<()>>(1);

        let t_stop = stop_flag.clone();
        let t_pause = pause_flag.clone();
        let t_dur = duration_ms.clone();
        let t_path = temp_wav_path.clone();
        let t_mode = normalized_mode.clone();

        let join = thread::Builder::new()
            .name("stellajot-voice-rec".to_string())
            .spawn(move || {
                record_loop_platform(
                    &t_path,
                    max_duration_ms,
                    &t_mode,
                    is_private,
                    input_source,
                    t_stop,
                    t_pause,
                    t_dur,
                    on_level,
                    ready_tx,
                )
            })
            .map_err(|e| ApiError::internal(format!("启动录音线程失败：{e}")))?;

        match ready_rx.recv_timeout(Duration::from_secs(4)) {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                let _ = join.join();
                let _ = fs::remove_file(&temp_wav_path);
                return Err(err);
            }
            Err(_) => {
                stop_flag.store(true, Ordering::SeqCst);
                let _ = join.join();
                let _ = fs::remove_file(&temp_wav_path);
                return Err(ApiError::validation("音频采集设备启动超时，请检查录音或播放设备状态"));
            }
        }

        let mut inner = self.lock_inner();
        if inner.active.is_some() {
            stop_flag.store(true, Ordering::SeqCst);
            let _ = join.join();
            let _ = fs::remove_file(&temp_wav_path);
            return Err(ApiError::validation("已有进行中的录音，请先停止或取消"));
        }
        inner.last_message = None;
        inner.active = Some(ActiveRecording {
            mode: normalized_mode,
            input_source,
            is_private,
            max_duration_ms,
            temp_wav_path,
            stop_flag,
            pause_flag,
            duration_ms,
            join: Some(join),
        });
        drop(inner);
        Ok(self.status_with_default_source(input_source))
    }

    pub fn set_paused(&self, paused: bool) -> Result<VoiceStatus> {
        {
            let inner = self.lock_inner();
            let active = inner
                .active
                .as_ref()
                .ok_or_else(|| ApiError::validation("当前没有进行中的录音"))?;
            active.pause_flag.store(paused, Ordering::SeqCst);
        }
        Ok(self.status())
    }

    /// 立即中止并删除当前录音（私密锁定时也会调用本方法清屏销毁临时文件）。
    pub fn cancel_recording(&self) -> VoiceStatus {
        let active = {
            let mut inner = self.lock_inner();
            inner.last_message = Some("已取消录音".to_string());
            inner.active.take()
        };
        if let Some(mut rec) = active {
            rec.stop_flag.store(true, Ordering::SeqCst);
            if let Some(join) = rec.join.take() {
                let _ = join.join();
            }
            let _ = fs::remove_file(&rec.temp_wav_path);
        }
        self.status()
    }

    /// 仅在存在私密录音时立即中止并销毁（响应 `vault:locked` 隐私硬红线）。
    pub fn abort_if_private(&self) {
        let should_abort = {
            let inner = self.lock_inner();
            inner.active.as_ref().map(|a| a.is_private).unwrap_or(false)
        };
        if should_abort {
            let _ = self.cancel_recording();
        }
    }

    /// 结束设置页临时麦克风/录音来源测试：计算峰值电平、返回临时 WAV 回放 URL 并立即删除磁盘临时文件。
    pub fn finish_test_recording(&self) -> Result<VoiceTestResult> {
        let mut rec = {
            let mut inner = self.lock_inner();
            let is_test = inner
                .active
                .as_ref()
                .map(|a| a.mode == "test")
                .unwrap_or(false);
            if !is_test {
                return Err(ApiError::validation("当前没有进行中的麦克风测试"));
            }
            inner
                .active
                .take()
                .ok_or_else(|| ApiError::validation("当前没有进行中的麦克风测试"))?
        };
        rec.stop_flag.store(true, Ordering::SeqCst);
        let joined_dur = match rec.join.take() {
            Some(handle) => handle
                .join()
                .map_err(|_| ApiError::internal("测试录音线程异常退出"))??,
            None => 0,
        };

        let result = (|| -> Result<VoiceTestResult> {
            if !rec.temp_wav_path.is_file() {
                return Err(ApiError::validation("未采集到测试音频，请检查麦克风或播放设备"));
            }
            let samples = read_wav_as_16k_mono_f32(&rec.temp_wav_path)?;
            let peak_level = samples
                .iter()
                .fold(0.0f32, |acc, &s| acc.max(s.abs()))
                .clamp(0.0, 1.0);
            let has_signal = !samples.is_empty() && !loopback::is_silence_f32(&samples);
            let wav_bytes = fs::read(&rec.temp_wav_path)?;
            let data_url = if wav_bytes.len() > 44 {
                Some(format!("data:audio/wav;base64,{}", encode_base64(&wav_bytes)))
            } else {
                None
            };
            let message = if has_signal {
                "已检测到有效声音，点击下方即可试听回放".to_string()
            } else if rec.input_source == VoiceInputSource::System {
                "未检测到系统声音，请确认此时有音频正在播放".to_string()
            } else {
                "未检测到声音，请检查 Windows 麦克风权限或默认输入设备".to_string()
            };
            Ok(VoiceTestResult {
                duration_ms: joined_dur.clamp(0, VOICE_TEST_MAX_MS),
                peak_level,
                has_signal,
                input_source: rec.input_source.as_str().to_string(),
                data_url,
                message,
            })
        })();

        let _ = fs::remove_file(&rec.temp_wav_path);
        result
    }

    /// 结束当前录音：返回临时 WAV 路径（已修复 WAV 头并保证 < 128 MiB）、录音时长与离线转写结果。
    pub fn finish_recording(&self) -> Result<(PathBuf, i64, bool, String, bool, Option<String>)> {
        let mut rec = {
            let mut inner = self.lock_inner();
            inner
                .active
                .take()
                .ok_or_else(|| ApiError::validation("当前没有进行中的录音"))?
        };
        rec.stop_flag.store(true, Ordering::SeqCst);
        let joined_dur = match rec.join.take() {
            Some(handle) => handle
                .join()
                .map_err(|_| ApiError::internal("录音线程异常退出"))??,
            None => 0,
        };
        if !rec.temp_wav_path.is_file() {
            return Err(ApiError::validation("未采集到有效音频数据，请检查麦克风设备"));
        }

        // 先在 16 kHz 原声上做离线转写，再按需降采样归档以保证 120 分钟严控在 128 MiB 以内。
        let (transcript, offline_used, note) = self.transcribe_wav_file(&rec.temp_wav_path)?;
        let archived_path = ensure_wav_under_archive_limit(&rec.temp_wav_path)?;
        Ok((
            archived_path,
            joined_dur.clamp(0, VOICE_LONG_MAX_MS),
            rec.is_private,
            transcript,
            offline_used,
            note,
        ))
    }

    /// 对本地音频文件执行离线转写（支持 WAV 原生解码，其余格式提示或借助本机转码）。
    pub fn transcribe_audio_file(&self, path: &Path) -> Result<(String, bool, Option<String>)> {
        if !path.is_file() {
            return Err(ApiError::not_found(format!(
                "音频文件不存在：{}",
                path.display()
            )));
        }
        let ext = path
            .extension()
            .and_then(|v| v.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        if !is_audio_extension(&ext) {
            return Err(ApiError::validation(format!("不支持的音频格式：.{ext}")));
        }
        if ext == "wav" {
            return self.transcribe_wav_file(path);
        }
        if !self.is_pack_installed() {
            return Ok((
                String::new(),
                false,
                Some("已保存音频附件；在「设置 → 高级 → 离线语音转文字」导入模型包后即可离线转写".to_string()),
            ));
        }
        if self.find_sherpa_runtime_dll().is_none() {
            return Ok((
                String::new(),
                false,
                Some("已保存音频附件；当前环境未内置 sherpa-onnx 推理库，暂跳过自动转写".to_string()),
            ));
        }
        Ok((
            String::new(),
            false,
            Some(format!("已保存 .{ext} 音频附件，待离线解码器完成转码后转写")),
        ))
    }

    fn transcribe_wav_file(&self, wav_path: &Path) -> Result<(String, bool, Option<String>)> {
        let Some(model_dir) = self.resolve_model_dir() else {
            return Ok((
                String::new(),
                false,
                Some("已保存录音；在「设置 → 高级 → 离线引擎包」一键下载 SenseVoice 语音包即可离线转文字".to_string()),
            ));
        };
        let Some(dll_path) = self.find_sherpa_runtime_dll() else {
            return Ok((
                String::new(),
                false,
                Some("已安装语音模型包，但缺少 sherpa-onnx-c-api.dll 推理库".to_string()),
            ));
        };
        let (text, has_voice) =
            run_sherpa_sensevoice_offline_streaming(&dll_path, &model_dir, wav_path)?;
        if !has_voice {
            return Ok((
                String::new(),
                true,
                Some("未检测到有效语音（录音为静音），请确认播放或麦克风设备正常".to_string()),
            ));
        }
        Ok((text, true, None))
    }
}

/// 写入标准 44 字节 PCM WAV 文件头（占位长度，结束后调用 `finalize_wav_header` 回填）。
pub fn write_wav_header_placeholder(file: &mut File, sample_rate: u32, channels: u16) -> Result<()> {
    let bits_per_sample: u16 = 16;
    let byte_rate = sample_rate * u32::from(channels) * u32::from(bits_per_sample) / 8;
    let block_align = channels * bits_per_sample / 8;
    let mut header = [0u8; 44];
    header[0..4].copy_from_slice(b"RIFF");
    header[4..8].copy_from_slice(&36u32.to_le_bytes());
    header[8..12].copy_from_slice(b"WAVE");
    header[12..16].copy_from_slice(b"fmt ");
    header[16..20].copy_from_slice(&16u32.to_le_bytes());
    header[20..22].copy_from_slice(&1u16.to_le_bytes()); // PCM
    header[22..24].copy_from_slice(&channels.to_le_bytes());
    header[24..28].copy_from_slice(&sample_rate.to_le_bytes());
    header[28..32].copy_from_slice(&byte_rate.to_le_bytes());
    header[32..34].copy_from_slice(&block_align.to_le_bytes());
    header[34..36].copy_from_slice(&bits_per_sample.to_le_bytes());
    header[36..40].copy_from_slice(b"data");
    header[40..44].copy_from_slice(&0u32.to_le_bytes());
    file.write_all(&header)?;
    Ok(())
}

/// 回填标准 WAV 的 RIFF ChunkSize 与 data Subchunk2Size。
pub fn finalize_wav_header(file: &mut File, pcm_bytes: u32) -> Result<()> {
    let riff_size = pcm_bytes.saturating_add(36);
    file.seek(SeekFrom::Start(4))?;
    file.write_all(&riff_size.to_le_bytes())?;
    file.seek(SeekFrom::Start(40))?;
    file.write_all(&pcm_bytes.to_le_bytes())?;
    file.flush()?;
    Ok(())
}

/// 保证最终归档 WAV 严格小于 128 MiB（> 60 分钟时 2:1 降采样至 8 kHz 单声道 WAV，120 分钟 ≈ 115 MiB）。
pub fn ensure_wav_under_archive_limit(wav_path: &Path) -> Result<PathBuf> {
    let len = fs::metadata(wav_path)?.len();
    if len <= WAV_16K_MAX_BYTES_BEFORE_DOWNSAMPLE && len <= MAX_AUDIO_ATTACHMENT_BYTES as u64 {
        return Ok(wav_path.to_path_buf());
    }
    let out_path = wav_path.with_file_name(format!(
        "{}-8k.wav",
        wav_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("rec")
    ));
    let mut reader = File::open(wav_path)?;
    reader.seek(SeekFrom::Start(44))?;
    let mut writer = File::create(&out_path)?;
    write_wav_header_placeholder(&mut writer, VOICE_SAMPLE_RATE / 2, 1)?;
    let mut buf = [0u8; 64 * 1024];
    let mut out_bytes: u32 = 0;
    let mut out_chunk = Vec::with_capacity(32 * 1024);
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        out_chunk.clear();
        // 每两个 16-bit 采样取均值，流式降采样到 8 kHz（零大内存分配）。
        for pair in buf[..n].chunks_exact(4) {
            let s0 = i16::from_le_bytes([pair[0], pair[1]]) as i32;
            let s1 = i16::from_le_bytes([pair[2], pair[3]]) as i32;
            let avg = ((s0 + s1) / 2) as i16;
            out_chunk.extend_from_slice(&avg.to_le_bytes());
        }
        writer.write_all(&out_chunk)?;
        out_bytes = out_bytes.saturating_add(out_chunk.len() as u32);
    }
    finalize_wav_header(&mut writer, out_bytes)?;
    let _ = fs::remove_file(wav_path);
    Ok(out_path)
}

const MAX_WAV_FMT_CHUNK_BYTES: usize = 65_536;

struct WavPcmStream {
    file: File,
    channels: u16,
    sample_rate: u32,
    remaining_data_bytes: u64,
}

impl WavPcmStream {
    fn open(path: &Path) -> Result<Self> {
        let mut file = File::open(path)?;
        let file_len = file.metadata()?.len();
        let mut riff = [0u8; 12];
        file.read_exact(&mut riff)
            .map_err(|_| ApiError::validation("无效的 WAV 音频文件"))?;
        if &riff[0..4] != b"RIFF" || &riff[8..12] != b"WAVE" {
            return Err(ApiError::validation("不是标准的 RIFF/WAVE 音频文件"));
        }
        let mut channels: u16 = 1;
        let mut sample_rate: u32 = VOICE_SAMPLE_RATE;
        let mut bits_per_sample: u16 = 16;
        let mut saw_fmt = false;
        let mut data_bytes: Option<u64> = None;

        let mut chunk_head = [0u8; 8];
        while file.read_exact(&mut chunk_head).is_ok() {
            let id = &chunk_head[0..4];
            let size =
                u32::from_le_bytes([chunk_head[4], chunk_head[5], chunk_head[6], chunk_head[7]])
                    as u64;
            if id == b"fmt " && size >= 16 {
                if size as usize > MAX_WAV_FMT_CHUNK_BYTES {
                    return Err(ApiError::validation("WAV fmt 块过大，拒绝解析"));
                }
                let mut fmt = vec![0u8; size as usize];
                file.read_exact(&mut fmt)?;
                if size % 2 == 1 {
                    let _ = file.seek(SeekFrom::Current(1));
                }
                let audio_fmt = u16::from_le_bytes([fmt[0], fmt[1]]);
                if audio_fmt != 1 {
                    return Err(ApiError::validation("仅支持 PCM 编码的 WAV 文件直接解析"));
                }
                channels = u16::from_le_bytes([fmt[2], fmt[3]]).max(1);
                if channels > 8 {
                    return Err(ApiError::validation(format!("不支持 {channels} 声道 WAV 文件")));
                }
                sample_rate = u32::from_le_bytes([fmt[4], fmt[5], fmt[6], fmt[7]]).max(1);
                bits_per_sample = u16::from_le_bytes([fmt[14], fmt[15]]);
                saw_fmt = true;
            } else if id == b"data" {
                let pos = file.stream_position()?;
                let avail = file_len.saturating_sub(pos);
                // 支持 > 60 分钟或 RIFF 长度截断的大文件：当 data 块为 0 或截断时以实际可读字节为准。
                let effective = if size == 0 || size > avail {
                    avail
                } else {
                    size
                };
                data_bytes = Some(effective);
                break;
            } else {
                let skip = size.saturating_add(size % 2);
                file.seek(SeekFrom::Current(skip.min(i64::MAX as u64) as i64))?;
            }
        }
        if !saw_fmt {
            return Err(ApiError::validation("WAV 文件缺少 fmt 头"));
        }
        if bits_per_sample != 16 {
            return Err(ApiError::validation(format!(
                "暂不支持 {bits_per_sample}-bit WAV，仅支持 16-bit PCM WAV"
            )));
        }
        let remaining_data_bytes =
            data_bytes.ok_or_else(|| ApiError::validation("WAV 文件缺少 data 音轨"))?;
        Ok(Self {
            file,
            channels,
            sample_rate,
            remaining_data_bytes,
        })
    }

    /// 流式读取最多 `chunk_seconds` 秒的音频并转为 16 kHz 单声道 `f32`（峰值内存仅约几 MB，支持 120 分钟以上长录音）。
    fn read_next_16k_chunk(&mut self, chunk_seconds: usize) -> Result<Vec<f32>> {
        if self.remaining_data_bytes == 0 {
            return Ok(Vec::new());
        }
        let frame_bytes = usize::from(self.channels) * 2;
        let max_src_frames = (self.sample_rate as usize).saturating_mul(chunk_seconds.max(1));
        let want_bytes = (max_src_frames.saturating_mul(frame_bytes) as u64)
            .min(self.remaining_data_bytes);
        let aligned_bytes = (want_bytes / frame_bytes as u64) * frame_bytes as u64;
        if aligned_bytes == 0 {
            self.remaining_data_bytes = 0;
            return Ok(Vec::new());
        }
        let mut raw = vec![0u8; aligned_bytes as usize];
        let mut read_total = 0usize;
        while read_total < raw.len() {
            let n = self.file.read(&mut raw[read_total..])?;
            if n == 0 {
                break;
            }
            read_total += n;
        }
        self.remaining_data_bytes = self.remaining_data_bytes.saturating_sub(read_total as u64);
        let usable = (read_total / frame_bytes) * frame_bytes;
        if usable == 0 {
            return Ok(Vec::new());
        }
        let mut mono = Vec::with_capacity(usable / frame_bytes);
        for frame in raw[..usable].chunks_exact(frame_bytes) {
            let mut sum: f32 = 0.0;
            for ch in 0..usize::from(self.channels) {
                let s = i16::from_le_bytes([frame[ch * 2], frame[ch * 2 + 1]]) as f32 / 32768.0;
                sum += s;
            }
            mono.push(sum / f32::from(self.channels));
        }
        if self.sample_rate == VOICE_SAMPLE_RATE || mono.is_empty() {
            return Ok(mono);
        }
        let ratio = self.sample_rate as f64 / VOICE_SAMPLE_RATE as f64;
        let out_len = ((mono.len() as f64) / ratio).round().max(1.0) as usize;
        let mut resampled = Vec::with_capacity(out_len);
        for i in 0..out_len {
            let pos = i as f64 * ratio;
            let idx = (pos.floor() as usize).min(mono.len() - 1);
            let next = (idx + 1).min(mono.len() - 1);
            let frac = (pos - idx as f64) as f32;
            resampled.push(mono[idx] * (1.0 - frac) + mono[next] * frac);
        }
        Ok(resampled)
    }
}

/// 读取短 WAV 文件为 16 kHz 单声道 `f32`（用于测试与小文件校验；离线长音频转写请使用 `WavPcmStream` 流式分段）。
#[allow(dead_code)]
pub fn read_wav_as_16k_mono_f32(path: &Path) -> Result<Vec<f32>> {
    let mut stream = WavPcmStream::open(path)?;
    let mut all = Vec::new();
    loop {
        let chunk = stream.read_next_16k_chunk(30)?;
        if chunk.is_empty() {
            break;
        }
        all.extend_from_slice(&chunk);
    }
    Ok(all)
}

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = if chunk.len() > 1 { u32::from(chunk[1]) } else { 0 };
        let b2 = if chunk.len() > 2 { u32::from(chunk[2]) } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((n >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(n & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn compute_pcm16_rms(bytes: &[u8]) -> f32 {
    if bytes.len() < 2 {
        return 0.0;
    }
    let mut sum_sq: f64 = 0.0;
    let mut count: usize = 0;
    for sample in bytes.chunks_exact(2) {
        let v = i16::from_le_bytes([sample[0], sample[1]]) as f64 / 32768.0;
        sum_sq += v * v;
        count += 1;
    }
    if count == 0 {
        return 0.0;
    }
    let rms = (sum_sq / count as f64).sqrt() as f32;
    (rms * 3.2).clamp(0.0, 1.0)
}

#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
fn record_loop_platform(
    wav_path: &Path,
    max_duration_ms: i64,
    mode: &str,
    is_private: bool,
    input_source: VoiceInputSource,
    stop_flag: Arc<AtomicBool>,
    pause_flag: Arc<AtomicBool>,
    duration_ms: Arc<Mutex<i64>>,
    on_level: Arc<dyn Fn(VoiceLevelEvent) + Send + Sync>,
    ready_tx: mpsc::SyncSender<Result<()>>,
) -> Result<i64> {
    match input_source {
        VoiceInputSource::System => record_loop_windows_system_only(
            wav_path,
            max_duration_ms,
            mode,
            is_private,
            stop_flag,
            pause_flag,
            duration_ms,
            on_level,
            ready_tx,
        ),
        VoiceInputSource::Mic | VoiceInputSource::MicAndSystem => record_loop_windows_mic(
            wav_path,
            max_duration_ms,
            mode,
            is_private,
            input_source == VoiceInputSource::MicAndSystem,
            stop_flag,
            pause_flag,
            duration_ms,
            on_level,
            ready_tx,
        ),
    }
}

#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
fn record_loop_windows_mic(
    wav_path: &Path,
    max_duration_ms: i64,
    mode: &str,
    is_private: bool,
    mix_system_audio: bool,
    stop_flag: Arc<AtomicBool>,
    pause_flag: Arc<AtomicBool>,
    duration_ms: Arc<Mutex<i64>>,
    on_level: Arc<dyn Fn(VoiceLevelEvent) + Send + Sync>,
    ready_tx: mpsc::SyncSender<Result<()>>,
) -> Result<i64> {
    use loopback::{
        le_bytes_to_pcm16, mix_pcm16_in_place, pcm16_to_le_bytes, WasapiLoopbackCapture,
    };
    use windows_sys::Win32::Media::Audio::{
        waveInAddBuffer, waveInClose, waveInOpen, waveInPrepareHeader, waveInReset, waveInStart,
        waveInStop, waveInUnprepareHeader, HWAVEIN, WAVEFORMATEX, WAVEHDR, WAVE_FORMAT_PCM,
        WAVE_MAPPER, WHDR_DONE,
    };

    const NUM_BUFFERS: usize = 4;
    const CHUNK_MS: usize = 100;
    const CHUNK_BYTES: usize = (VOICE_SAMPLE_RATE as usize * 2 * CHUNK_MS) / 1000; // 3200 bytes
    const LOOPBACK_QUEUE_CAP: usize = VOICE_SAMPLE_RATE as usize; // 最多缓存 1 秒防漂移

    let mut file = match File::create(wav_path) {
        Ok(f) => f,
        Err(err) => {
            let api_err = ApiError::from(err);
            let _ = ready_tx.send(Err(api_err.clone()));
            return Err(api_err);
        }
    };
    if let Err(err) = write_wav_header_placeholder(&mut file, VOICE_SAMPLE_RATE, 1) {
        let _ = fs::remove_file(wav_path);
        let _ = ready_tx.send(Err(err.clone()));
        return Err(err);
    }

    // 若启用「麦克风 + 系统声音」，先启动 WASAPI Loopback 辅助线程并校验播放设备可用。
    let loopback_stop = Arc::new(AtomicBool::new(false));
    let loopback_queue: Arc<Mutex<VecDeque<i16>>> =
        Arc::new(Mutex::new(VecDeque::with_capacity(4096)));
    let loopback_join = if mix_system_audio {
        let (lb_ready_tx, lb_ready_rx) = mpsc::sync_channel::<Result<()>>(1);
        let lb_stop = loopback_stop.clone();
        let lb_pause = pause_flag.clone();
        let lb_global_stop = stop_flag.clone();
        let lb_queue = loopback_queue.clone();
        let handle = thread::Builder::new()
            .name("stellajot-voice-loopback".to_string())
            .spawn(move || {
                let mut capture = match WasapiLoopbackCapture::open(VOICE_SAMPLE_RATE) {
                    Ok(c) => {
                        let _ = lb_ready_tx.send(Ok(()));
                        c
                    }
                    Err(err) => {
                        let _ = lb_ready_tx.send(Err(err));
                        return;
                    }
                };
                let mut scratch: Vec<i16> = Vec::with_capacity(2048);
                while !lb_stop.load(Ordering::SeqCst) && !lb_global_stop.load(Ordering::SeqCst) {
                    let paused = lb_pause.load(Ordering::SeqCst);
                    scratch.clear();
                    if capture.drain_16k_mono(&mut scratch, paused).is_err() {
                        break;
                    }
                    if paused {
                        let mut q = lb_queue.lock().unwrap_or_else(|p| p.into_inner());
                        q.clear();
                    } else if !scratch.is_empty() {
                        let mut q = lb_queue.lock().unwrap_or_else(|p| p.into_inner());
                        for &s in &scratch {
                            q.push_back(s);
                        }
                        while q.len() > LOOPBACK_QUEUE_CAP {
                            q.pop_front();
                        }
                    }
                    thread::sleep(Duration::from_millis(20));
                }
            });
        let handle = match handle {
            Ok(h) => h,
            Err(err) => {
                let api_err = ApiError::internal(format!("启动系统声音内录线程失败：{err}"));
                let _ = fs::remove_file(wav_path);
                let _ = ready_tx.send(Err(api_err.clone()));
                return Err(api_err);
            }
        };
        match lb_ready_rx.recv_timeout(Duration::from_secs(3)) {
            Ok(Ok(())) => Some(handle),
            Ok(Err(err)) => {
                loopback_stop.store(true, Ordering::SeqCst);
                let _ = handle.join();
                let _ = fs::remove_file(wav_path);
                let _ = ready_tx.send(Err(err.clone()));
                return Err(err);
            }
            Err(_) => {
                loopback_stop.store(true, Ordering::SeqCst);
                let _ = handle.join();
                let _ = fs::remove_file(wav_path);
                let err = ApiError::validation("初始化系统声音内录超时，请检查默认播放设备");
                let _ = ready_tx.send(Err(err.clone()));
                return Err(err);
            }
        }
    } else {
        None
    };

    let wfx = WAVEFORMATEX {
        wFormatTag: WAVE_FORMAT_PCM as u16,
        nChannels: 1,
        nSamplesPerSec: VOICE_SAMPLE_RATE,
        nAvgBytesPerSec: VOICE_SAMPLE_RATE * 2,
        nBlockAlign: 2,
        wBitsPerSample: 16,
        cbSize: 0,
    };

    let mut hwi: HWAVEIN = std::ptr::null_mut();
    let open_rc = unsafe { waveInOpen(&mut hwi, WAVE_MAPPER, &wfx, 0, 0, 0) };
    if open_rc != 0 || hwi.is_null() {
        loopback_stop.store(true, Ordering::SeqCst);
        if let Some(h) = loopback_join {
            let _ = h.join();
        }
        let _ = fs::remove_file(wav_path);
        let err = ApiError::validation(
            "无法打开系统麦克风，请检查麦克风连接或 Windows 隐私权限设置",
        );
        let _ = ready_tx.send(Err(err.clone()));
        return Err(err);
    }

    // RAII 守卫：无论提前 `?` 返回、写盘报错还是 panic，都保证先 waveInStop/Reset/Unprepare/Close 再释放 buffers/headers，杜绝异步 DMA UAF。
    struct WaveInGuard {
        hwi: HWAVEIN,
        headers: Vec<WAVEHDR>,
        _buffers: Vec<Vec<u8>>,
        loopback_stop: Arc<AtomicBool>,
        loopback_join: Option<JoinHandle<()>>,
    }

    impl Drop for WaveInGuard {
        fn drop(&mut self) {
            self.loopback_stop.store(true, Ordering::SeqCst);
            if !self.hwi.is_null() {
                unsafe {
                    waveInStop(self.hwi);
                    waveInReset(self.hwi);
                    for hdr in &mut self.headers {
                        waveInUnprepareHeader(
                            self.hwi,
                            hdr,
                            std::mem::size_of::<WAVEHDR>() as u32,
                        );
                    }
                    waveInClose(self.hwi);
                }
                self.hwi = std::ptr::null_mut();
            }
            if let Some(h) = self.loopback_join.take() {
                let _ = h.join();
            }
        }
    }

    let mut buffers: Vec<Vec<u8>> = (0..NUM_BUFFERS).map(|_| vec![0u8; CHUNK_BYTES]).collect();
    let mut headers: Vec<WAVEHDR> = Vec::with_capacity(NUM_BUFFERS);
    for buf in &mut buffers {
        let mut hdr: WAVEHDR = unsafe { std::mem::zeroed() };
        hdr.lpData = buf.as_mut_ptr();
        hdr.dwBufferLength = CHUNK_BYTES as u32;
        headers.push(hdr);
    }

    let mut guard = WaveInGuard {
        hwi,
        headers,
        _buffers: buffers,
        loopback_stop,
        loopback_join,
    };

    for hdr in &mut guard.headers {
        let prep_rc = unsafe {
            waveInPrepareHeader(guard.hwi, hdr, std::mem::size_of::<WAVEHDR>() as u32)
        };
        if prep_rc != 0 {
            let err = ApiError::internal(format!("准备录音缓冲失败（MMRESULT={prep_rc}）"));
            let _ = ready_tx.send(Err(err.clone()));
            return Err(err);
        }
        let add_rc = unsafe {
            waveInAddBuffer(guard.hwi, hdr, std::mem::size_of::<WAVEHDR>() as u32)
        };
        if add_rc != 0 {
            let err = ApiError::internal(format!("提交录音缓冲失败（MMRESULT={add_rc}）"));
            let _ = ready_tx.send(Err(err.clone()));
            return Err(err);
        }
    }

    let start_rc = unsafe { waveInStart(guard.hwi) };
    if start_rc != 0 {
        let err = ApiError::internal(format!("启动麦克风采集失败（MMRESULT={start_rc}）"));
        let _ = ready_tx.send(Err(err.clone()));
        return Err(err);
    }
    let _ = ready_tx.send(Ok(()));

    let mut total_pcm_bytes: u64 = 0;
    let mut last_emit = Instant::now() - Duration::from_millis(200);
    let mut mic_pcm: Vec<i16> = Vec::with_capacity(CHUNK_BYTES / 2);
    let mut sys_pcm: Vec<i16> = Vec::with_capacity(CHUNK_BYTES / 2);
    let mut mixed_bytes: Vec<u8> = Vec::with_capacity(CHUNK_BYTES);

    while !stop_flag.load(Ordering::SeqCst) {
        let mut any_done = false;
        let hwi_handle = guard.hwi;
        for hdr in &mut guard.headers {
            std::sync::atomic::fence(Ordering::Acquire);
            let flags = unsafe { std::ptr::addr_of!(hdr.dwFlags).read_unaligned() };
            if (flags & WHDR_DONE) != 0 {
                any_done = true;
                let recorded = (unsafe { std::ptr::addr_of!(hdr.dwBytesRecorded).read_unaligned() }
                    as usize)
                    .min(hdr.dwBufferLength as usize);
                let paused = pause_flag.load(Ordering::SeqCst);
                let mut level = 0.0f32;
                if recorded > 0 && !paused {
                    let slice = unsafe { std::slice::from_raw_parts(hdr.lpData, recorded) };
                    if mix_system_audio {
                        le_bytes_to_pcm16(slice, &mut mic_pcm);
                        sys_pcm.clear();
                        {
                            let mut q = loopback_queue.lock().unwrap_or_else(|p| p.into_inner());
                            let take = q.len().min(mic_pcm.len());
                            for _ in 0..take {
                                if let Some(s) = q.pop_front() {
                                    sys_pcm.push(s);
                                }
                            }
                        }
                        mix_pcm16_in_place(&mut mic_pcm, &sys_pcm);
                        pcm16_to_le_bytes(&mic_pcm, &mut mixed_bytes);
                        file.write_all(&mixed_bytes)?;
                        total_pcm_bytes =
                            total_pcm_bytes.saturating_add(mixed_bytes.len() as u64);
                        level = compute_pcm16_rms(&mixed_bytes);
                    } else {
                        file.write_all(slice)?;
                        total_pcm_bytes = total_pcm_bytes.saturating_add(recorded as u64);
                        level = compute_pcm16_rms(slice);
                    }
                }
                let elapsed_ms = ((total_pcm_bytes / 2) * 1000 / u64::from(VOICE_SAMPLE_RATE)) as i64;
                {
                    let mut d = duration_ms.lock().unwrap_or_else(|p| p.into_inner());
                    *d = elapsed_ms;
                }
                if last_emit.elapsed() >= Duration::from_millis(100) {
                    last_emit = Instant::now();
                    on_level(VoiceLevelEvent {
                        level,
                        duration_ms: elapsed_ms,
                        max_duration_ms,
                        paused,
                        mode: mode.to_string(),
                        is_private,
                    });
                }
                if elapsed_ms >= max_duration_ms {
                    stop_flag.store(true, Ordering::SeqCst);
                    break;
                }
                if !stop_flag.load(Ordering::SeqCst) {
                    hdr.dwBytesRecorded = 0;
                    let rc = unsafe {
                        waveInAddBuffer(hwi_handle, hdr, std::mem::size_of::<WAVEHDR>() as u32)
                    };
                    if rc != 0 {
                        stop_flag.store(true, Ordering::SeqCst);
                        break;
                    }
                }
            }
        }
        if !any_done {
            thread::sleep(Duration::from_millis(25));
        }
    }

    drop(guard);

    let capped_u32 = total_pcm_bytes.min(u32::MAX as u64) as u32;
    finalize_wav_header(&mut file, capped_u32)?;
    let final_ms = ((total_pcm_bytes / 2) * 1000 / u64::from(VOICE_SAMPLE_RATE)) as i64;
    Ok(final_ms)
}

#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
fn record_loop_windows_system_only(
    wav_path: &Path,
    max_duration_ms: i64,
    mode: &str,
    is_private: bool,
    stop_flag: Arc<AtomicBool>,
    pause_flag: Arc<AtomicBool>,
    duration_ms: Arc<Mutex<i64>>,
    on_level: Arc<dyn Fn(VoiceLevelEvent) + Send + Sync>,
    ready_tx: mpsc::SyncSender<Result<()>>,
) -> Result<i64> {
    use loopback::{pcm16_to_le_bytes, WasapiLoopbackCapture};

    let mut file = match File::create(wav_path) {
        Ok(f) => f,
        Err(err) => {
            let api_err = ApiError::from(err);
            let _ = ready_tx.send(Err(api_err.clone()));
            return Err(api_err);
        }
    };
    if let Err(err) = write_wav_header_placeholder(&mut file, VOICE_SAMPLE_RATE, 1) {
        let _ = fs::remove_file(wav_path);
        let _ = ready_tx.send(Err(err.clone()));
        return Err(err);
    }

    let mut capture = match WasapiLoopbackCapture::open(VOICE_SAMPLE_RATE) {
        Ok(c) => c,
        Err(err) => {
            let _ = fs::remove_file(wav_path);
            let _ = ready_tx.send(Err(err.clone()));
            return Err(err);
        }
    };
    let _ = ready_tx.send(Ok(()));

    let mut total_samples: u64 = 0;
    let mut pcm_buf: Vec<i16> = Vec::with_capacity(4096);
    let mut bytes_buf: Vec<u8> = Vec::with_capacity(8192);
    let mut last_emit = Instant::now() - Duration::from_millis(200);
    let mut last_packet_at = Instant::now();
    let mut active_clock = Instant::now();
    let mut active_accum_ms: u64 = 0;
    let mut was_paused = false;

    while !stop_flag.load(Ordering::SeqCst) {
        let paused = pause_flag.load(Ordering::SeqCst);
        if paused && !was_paused {
            active_accum_ms = active_accum_ms.saturating_add(active_clock.elapsed().as_millis() as u64);
            was_paused = true;
        } else if !paused && was_paused {
            active_clock = Instant::now();
            last_packet_at = Instant::now();
            was_paused = false;
        }

        pcm_buf.clear();
        let src_frames = capture.drain_16k_mono(&mut pcm_buf, paused).unwrap_or(0);
        let mut level = 0.0f32;

        if !paused {
            if src_frames > 0 {
                last_packet_at = Instant::now();
            }
            if !pcm_buf.is_empty() {
                pcm16_to_le_bytes(&pcm_buf, &mut bytes_buf);
                file.write_all(&bytes_buf)?;
                total_samples = total_samples.saturating_add(pcm_buf.len() as u64);
                level = compute_pcm16_rms(&bytes_buf);
            } else if last_packet_at.elapsed() >= Duration::from_millis(120) {
                // 系统当前无播放声时 WASAPI Loopback 不发包，按经过时间补写静音帧保持时长连续。
                let wall_ms = active_accum_ms
                    .saturating_add(active_clock.elapsed().as_millis() as u64);
                let target_samples = (wall_ms * u64::from(VOICE_SAMPLE_RATE)) / 1000;
                if target_samples > total_samples {
                    let missing = (target_samples - total_samples)
                        .min(u64::from(VOICE_SAMPLE_RATE) / 4) as usize;
                    if missing > 0 {
                        bytes_buf.clear();
                        bytes_buf.resize(missing * 2, 0u8);
                        file.write_all(&bytes_buf)?;
                        total_samples = total_samples.saturating_add(missing as u64);
                    }
                }
            }
        }

        let elapsed_ms = ((total_samples * 1000) / u64::from(VOICE_SAMPLE_RATE)) as i64;
        {
            let mut d = duration_ms.lock().unwrap_or_else(|p| p.into_inner());
            *d = elapsed_ms;
        }
        if last_emit.elapsed() >= Duration::from_millis(100) {
            last_emit = Instant::now();
            on_level(VoiceLevelEvent {
                level,
                duration_ms: elapsed_ms,
                max_duration_ms,
                paused,
                mode: mode.to_string(),
                is_private,
            });
        }
        if elapsed_ms >= max_duration_ms {
            stop_flag.store(true, Ordering::SeqCst);
            break;
        }
        thread::sleep(Duration::from_millis(30));
    }

    drop(capture);
    let total_pcm_bytes = total_samples.saturating_mul(2);
    let capped_u32 = total_pcm_bytes.min(u32::MAX as u64) as u32;
    finalize_wav_header(&mut file, capped_u32)?;
    let final_ms = ((total_samples * 1000) / u64::from(VOICE_SAMPLE_RATE)) as i64;
    Ok(final_ms)
}

#[cfg(not(windows))]
#[allow(clippy::too_many_arguments)]
fn record_loop_platform(
    _wav_path: &Path,
    _max_duration_ms: i64,
    _mode: &str,
    _is_private: bool,
    _input_source: VoiceInputSource,
    _stop_flag: Arc<AtomicBool>,
    _pause_flag: Arc<AtomicBool>,
    _duration_ms: Arc<Mutex<i64>>,
    _on_level: Arc<dyn Fn(VoiceLevelEvent) + Send + Sync>,
    ready_tx: mpsc::SyncSender<Result<()>>,
) -> Result<i64> {
    let err = ApiError::validation("当前平台请使用系统原生语音引擎");
    let _ = ready_tx.send(Err(err.clone()));
    Err(err)
}

/// 通过 `sherpa-onnx-c-api.dll`（v1.13.x ABI）流式分段执行 SenseVoice-Small INT8 离线识别。
/// 每次仅解码 30 秒音频窗（~1.9 MiB），支持 120 分钟超长录音且峰值内存恒定。
#[cfg(windows)]
fn run_sherpa_sensevoice_offline_streaming(
    dll_path: &Path,
    pack_dir: &Path,
    wav_path: &Path,
) -> Result<(String, bool)> {
    use std::ffi::{CStr, CString};
    use std::os::raw::{c_char, c_float, c_int, c_void};
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{FreeLibrary, HMODULE};
    use windows_sys::Win32::System::LibraryLoader::{
        GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_DEFAULT_DIRS,
        LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR,
    };

    static SHERPA_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    let _serial_guard = SHERPA_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|p| p.into_inner());

    #[repr(C)]
    struct SherpaOnnxOfflineTransducerModelConfig {
        encoder: *const c_char,
        decoder: *const c_char,
        joiner: *const c_char,
    }
    #[repr(C)]
    struct SherpaOnnxOfflineSingleModelConfig {
        model: *const c_char,
    }
    #[repr(C)]
    struct SherpaOnnxOfflineWhisperModelConfig {
        encoder: *const c_char,
        decoder: *const c_char,
        language: *const c_char,
        task: *const c_char,
        tail_paddings: c_int,
        enable_token_timestamps: c_int,
        enable_segment_timestamps: c_int,
    }
    #[repr(C)]
    struct SherpaOnnxOfflineSenseVoiceModelConfig {
        model: *const c_char,
        language: *const c_char,
        use_itn: c_int,
    }
    #[repr(C)]
    struct SherpaOnnxOfflineMoonshineModelConfig {
        preprocessor: *const c_char,
        encoder: *const c_char,
        uncached_decoder: *const c_char,
        cached_decoder: *const c_char,
        merged_decoder: *const c_char,
    }
    #[repr(C)]
    struct SherpaOnnxOfflineFireRedAsrModelConfig {
        encoder: *const c_char,
        decoder: *const c_char,
    }
    #[repr(C)]
    struct SherpaOnnxOfflineCanaryModelConfig {
        encoder: *const c_char,
        decoder: *const c_char,
        src_lang: *const c_char,
        tgt_lang: *const c_char,
        use_pnc: c_int,
    }
    #[repr(C)]
    struct SherpaOnnxOfflineFunASRNanoModelConfig {
        encoder_adaptor: *const c_char,
        llm: *const c_char,
        embedding: *const c_char,
        tokenizer: *const c_char,
        system_prompt: *const c_char,
        user_prompt: *const c_char,
        max_new_tokens: c_int,
        temperature: c_float,
        top_p: c_float,
        seed: c_int,
        language: *const c_char,
        itn: c_int,
        hotwords: *const c_char,
    }
    #[repr(C)]
    struct SherpaOnnxOfflineQwen3ASRModelConfig {
        conv_frontend: *const c_char,
        encoder: *const c_char,
        decoder: *const c_char,
        tokenizer: *const c_char,
        max_total_len: c_int,
        max_new_tokens: c_int,
        temperature: c_float,
        top_p: c_float,
        seed: c_int,
        hotwords: *const c_char,
    }
    #[repr(C)]
    struct SherpaOnnxOfflineCohereTranscribeModelConfig {
        encoder: *const c_char,
        decoder: *const c_char,
        language: *const c_char,
        use_punct: c_int,
        use_itn: c_int,
    }
    #[repr(C)]
    struct SherpaOnnxOfflineModelConfig {
        transducer: SherpaOnnxOfflineTransducerModelConfig,
        paraformer: SherpaOnnxOfflineSingleModelConfig,
        nemo_ctc: SherpaOnnxOfflineSingleModelConfig,
        whisper: SherpaOnnxOfflineWhisperModelConfig,
        tdnn: SherpaOnnxOfflineSingleModelConfig,
        tokens: *const c_char,
        num_threads: c_int,
        debug: c_int,
        provider: *const c_char,
        model_type: *const c_char,
        modeling_unit: *const c_char,
        bpe_vocab: *const c_char,
        telespeech_ctc: *const c_char,
        sense_voice: SherpaOnnxOfflineSenseVoiceModelConfig,
        moonshine: SherpaOnnxOfflineMoonshineModelConfig,
        fire_red_asr: SherpaOnnxOfflineFireRedAsrModelConfig,
        dolphin: SherpaOnnxOfflineSingleModelConfig,
        zipformer_ctc: SherpaOnnxOfflineSingleModelConfig,
        canary: SherpaOnnxOfflineCanaryModelConfig,
        wenet_ctc: SherpaOnnxOfflineSingleModelConfig,
        omnilingual: SherpaOnnxOfflineSingleModelConfig,
        medasr: SherpaOnnxOfflineSingleModelConfig,
        funasr_nano: SherpaOnnxOfflineFunASRNanoModelConfig,
        fire_red_asr_ctc: SherpaOnnxOfflineSingleModelConfig,
        qwen3_asr: SherpaOnnxOfflineQwen3ASRModelConfig,
        cohere_transcribe: SherpaOnnxOfflineCohereTranscribeModelConfig,
    }
    #[repr(C)]
    struct SherpaOnnxFeatureConfig {
        sample_rate: c_int,
        feature_dim: c_int,
    }
    #[repr(C)]
    struct SherpaOnnxOfflineLMConfig {
        model: *const c_char,
        scale: c_float,
    }
    #[repr(C)]
    struct SherpaOnnxHomophoneReplacerConfig {
        dict_dir: *const c_char,
        lexicon: *const c_char,
        rule_fsts: *const c_char,
    }
    #[repr(C)]
    struct SherpaOnnxOfflineRecognizerConfig {
        feat_config: SherpaOnnxFeatureConfig,
        model_config: SherpaOnnxOfflineModelConfig,
        lm_config: SherpaOnnxOfflineLMConfig,
        decoding_method: *const c_char,
        max_active_paths: c_int,
        hotwords_file: *const c_char,
        hotwords_score: c_float,
        rule_fsts: *const c_char,
        rule_fars: *const c_char,
        blank_penalty: c_float,
        hr: SherpaOnnxHomophoneReplacerConfig,
    }
    #[repr(C)]
    struct SherpaOnnxOfflineRecognizerResult {
        text: *const c_char,
    }

    type GetVersionStrFn = unsafe extern "C" fn() -> *const c_char;
    type CreateRecognizerFn =
        unsafe extern "C" fn(*const SherpaOnnxOfflineRecognizerConfig) -> *mut c_void;
    type DestroyRecognizerFn = unsafe extern "C" fn(*mut c_void);
    type CreateStreamFn = unsafe extern "C" fn(*mut c_void) -> *mut c_void;
    type DestroyStreamFn = unsafe extern "C" fn(*mut c_void);
    type AcceptWaveformFn = unsafe extern "C" fn(*mut c_void, c_int, *const c_float, c_int);
    type DecodeStreamFn = unsafe extern "C" fn(*mut c_void, *mut c_void);
    type GetResultFn =
        unsafe extern "C" fn(*mut c_void) -> *const SherpaOnnxOfflineRecognizerResult;
    type DestroyResultFn = unsafe extern "C" fn(*const SherpaOnnxOfflineRecognizerResult);

    struct DllGuard(HMODULE);
    impl Drop for DllGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    FreeLibrary(self.0);
                }
            }
        }
    }

    struct RecGuard {
        rec: *mut c_void,
        destroy: DestroyRecognizerFn,
    }
    impl Drop for RecGuard {
        fn drop(&mut self) {
            if !self.rec.is_null() {
                unsafe {
                    (self.destroy)(self.rec);
                }
            }
        }
    }

    let mut wav_stream = WavPcmStream::open(wav_path)?;

    let wide: Vec<u16> = dll_path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let module = unsafe {
        LoadLibraryExW(
            wide.as_ptr(),
            std::ptr::null_mut(),
            LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS,
        )
    };
    if module.is_null() {
        return Err(ApiError::internal(format!(
            "加载离线语音运行库失败：{}",
            dll_path.display()
        )));
    }
    let _dll_guard = DllGuard(module);

    unsafe {
        let load_sym = |name: &[u8]| -> Result<*const c_void> {
            let p = GetProcAddress(module, name.as_ptr());
            p.map(|f| f as *const c_void).ok_or_else(|| {
                ApiError::internal("sherpa-onnx-c-api.dll 缺少必要导出符号")
            })
        };
        // 运行时 ABI 门控：若外部替换为不兼容版本的 sherpa-onnx DLL，在调用 FFI 前拒绝。
        if let Some(ver_ptr) = GetProcAddress(module, b"SherpaOnnxGetVersionStr\0".as_ptr()) {
            let get_ver: GetVersionStrFn = std::mem::transmute(ver_ptr as *const c_void);
            let raw_ver = get_ver();
            if !raw_ver.is_null() {
                let ver = CStr::from_ptr(raw_ver).to_string_lossy();
                if !ver.starts_with("1.13.") {
                    return Err(ApiError::validation(format!(
                        "离线语音运行库版本不兼容（期望 1.13.x，实际 {ver}），请重新下载官方语音引擎包"
                    )));
                }
            }
        }

        let create_rec: CreateRecognizerFn =
            std::mem::transmute(load_sym(b"SherpaOnnxCreateOfflineRecognizer\0")?);
        let destroy_rec: DestroyRecognizerFn =
            std::mem::transmute(load_sym(b"SherpaOnnxDestroyOfflineRecognizer\0")?);
        let create_stream: CreateStreamFn =
            std::mem::transmute(load_sym(b"SherpaOnnxCreateOfflineStream\0")?);
        let destroy_stream: DestroyStreamFn =
            std::mem::transmute(load_sym(b"SherpaOnnxDestroyOfflineStream\0")?);
        let accept_wave: AcceptWaveformFn =
            std::mem::transmute(load_sym(b"SherpaOnnxAcceptWaveformOffline\0")?);
        let decode_stream: DecodeStreamFn =
            std::mem::transmute(load_sym(b"SherpaOnnxDecodeOfflineStream\0")?);
        let get_result: GetResultFn =
            std::mem::transmute(load_sym(b"SherpaOnnxGetOfflineStreamResult\0")?);
        let destroy_result: DestroyResultFn =
            std::mem::transmute(load_sym(b"SherpaOnnxDestroyOfflineRecognizerResult\0")?);

        let empty = CString::new("").unwrap();
        let model_c = CString::new(pack_dir.join("model.int8.onnx").to_string_lossy().as_ref())
            .map_err(|_| ApiError::validation("模型路径包含非法字符"))?;
        let tokens_c = CString::new(pack_dir.join("tokens.txt").to_string_lossy().as_ref())
            .map_err(|_| ApiError::validation("词表路径包含非法字符"))?;
        let provider_c = CString::new("cpu").unwrap();
        let model_type_c = CString::new("sense_voice").unwrap();
        let decoding_c = CString::new("greedy_search").unwrap();

        let mut cfg: SherpaOnnxOfflineRecognizerConfig = std::mem::zeroed();
        cfg.feat_config.sample_rate = VOICE_SAMPLE_RATE as c_int;
        cfg.feat_config.feature_dim = 80;
        cfg.model_config.tokens = tokens_c.as_ptr();
        cfg.model_config.num_threads = 2;
        cfg.model_config.debug = 0;
        cfg.model_config.provider = provider_c.as_ptr();
        cfg.model_config.model_type = model_type_c.as_ptr();
        cfg.model_config.sense_voice = SherpaOnnxOfflineSenseVoiceModelConfig {
            model: model_c.as_ptr(),
            language: empty.as_ptr(),
            use_itn: 1,
        };
        cfg.decoding_method = decoding_c.as_ptr();
        cfg.max_active_paths = 4;

        let rec = create_rec(&cfg);
        if rec.is_null() {
            return Err(ApiError::internal("初始化 SenseVoice 离线识别器失败"));
        }
        let rec_guard = RecGuard {
            rec,
            destroy: destroy_rec,
        };

        let mut segments = Vec::new();
        let mut has_voice = false;
        loop {
            let chunk = wav_stream.read_next_16k_chunk(30)?;
            if chunk.is_empty() {
                break;
            }
            if loopback::is_silence_f32(&chunk) {
                continue;
            }
            has_voice = true;
            let stream = create_stream(rec_guard.rec);
            if stream.is_null() {
                continue;
            }
            accept_wave(
                stream,
                VOICE_SAMPLE_RATE as c_int,
                chunk.as_ptr(),
                chunk.len() as c_int,
            );
            decode_stream(rec_guard.rec, stream);
            let res = get_result(stream);
            if !res.is_null() {
                if !(*res).text.is_null() {
                    let s = CStr::from_ptr((*res).text)
                        .to_string_lossy()
                        .trim()
                        .to_string();
                    if !s.is_empty() {
                        segments.push(s);
                    }
                }
                destroy_result(res);
            }
            destroy_stream(stream);
        }
        Ok((segments.join(" "), has_voice))
    }
}

#[cfg(not(windows))]
fn run_sherpa_sensevoice_offline_streaming(
    _dll_path: &Path,
    _pack_dir: &Path,
    _wav_path: &Path,
) -> Result<(String, bool)> {
    Ok((String::new(), false))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn wav_header_roundtrip_and_resample_work() {
        let dir = tempdir().unwrap();
        let wav = dir.path().join("sample.wav");
        let mut f = File::create(&wav).unwrap();
        write_wav_header_placeholder(&mut f, 8000, 1).unwrap();
        let mut pcm = Vec::new();
        for i in 0..800 {
            let v: i16 = if i % 2 == 0 { 1000 } else { -1000 };
            pcm.extend_from_slice(&v.to_le_bytes());
        }
        f.write_all(&pcm).unwrap();
        finalize_wav_header(&mut f, pcm.len() as u32).unwrap();

        let samples = read_wav_as_16k_mono_f32(&wav).unwrap();
        assert_eq!(samples.len(), 1600);
        assert!(samples[0].abs() > 0.01);
    }

    #[test]
    fn voice_pack_import_and_uninstall_lifecycle() {
        let dir = tempdir().unwrap();
        let data = dir.path().join("data");
        let src = dir.path().join("pack-src");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("model.int8.onnx"), b"fake-onnx").unwrap();
        fs::write(src.join("tokens.txt"), b"0 <blank>\n").unwrap();

        let svc = VoiceService::new(data);
        assert!(!svc.status().pack_installed);
        assert_eq!(svc.status().max_duration_ms, 120 * 60 * 1000);

        let installed = svc.import_pack_dir(&src).unwrap();
        assert!(installed.pack_installed);
        assert!(installed.pack_dir.is_some());

        let removed = svc.uninstall_pack().unwrap();
        assert!(!removed.pack_installed);
    }
}
