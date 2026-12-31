//! v0.5.0 离线引擎包统一管理（OCR / BGE 本地记忆 / SenseVoice 离线语音）。
//!
//! - 完整便携包随包内置全部 3 个模块（`ocr/`、`memory-pack/`、`voice-pack/`）；
//! - 精简主程序包或按需裁剪环境下，用户可在「设置 → 高级 → 离线引擎包」分别选择
//!   **更新站点（AtomGit / GitHub）**、**镜像站点（hf-mirror / ModelScope）** 或
//!   **源分发站点（HuggingFace / GitHub 上游）** 手动下载，并实时上报字节进度与支持取消；
//! - 三个模块均支持手动选择本地目录导入并自动校验关键文件。

use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::error::{ApiError, Result};
use crate::memory::MemoryService;
use crate::ocr::OcrService;
use crate::platform_win;
use crate::storage::zip_archive::{validate_archive_name, ZipReader};
use crate::storage::{resolve_safe_rel_path, Database};
use crate::updater::download_https_to_file_with_progress;
use crate::voice::{VoiceService, VOICE_PACK_MODEL_ID};

static PACK_DOWNLOAD_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

/// 启动时清理上次异常退出遗留的 `.pack-tmp` 临时下载目录。
pub fn cleanup_pack_tmp(data_dir: &Path) {
    let tmp = data_dir.join(".pack-tmp");
    if tmp.is_dir() {
        let _ = fs::remove_dir_all(&tmp);
    }
}

/// 构造指向系统目录的 `tar.exe` 命令并附加 `CREATE_NO_WINDOW`，防止 PATH 劫持与黑框闪烁。
fn system_tar_command() -> Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let sys_root = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
        let candidate = sys_root.join("System32").join("tar.exe");
        let mut cmd = if candidate.is_file() {
            Command::new(candidate)
        } else {
            Command::new("tar.exe")
        };
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd
    }
    #[cfg(not(windows))]
    {
        Command::new("tar")
    }
}

#[derive(Deserialize)]
struct OcrManifestDoc {
    files: Vec<OcrManifestFileEntry>,
}

#[derive(Deserialize)]
struct OcrManifestFileEntry {
    path: String,
    bytes: Option<u64>,
    sha256: String,
}

fn verify_ocr_manifest_files(ocr_dir: &Path) -> Result<()> {
    let models_dir = ocr_dir.join("models");
    let manifest_path = models_dir.join("manifest.json");
    let raw = fs::read_to_string(&manifest_path)
        .map_err(|_| ApiError::new("PACK_INVALID", "OCR 包缺少或无法读取 models/manifest.json"))?;
    let doc: OcrManifestDoc = serde_json::from_str(&raw)
        .map_err(|e| ApiError::new("PACK_INVALID", format!("OCR models/manifest.json 格式无效：{e}")))?;
    if doc.files.is_empty() {
        return Err(ApiError::new("PACK_INVALID", "OCR models/manifest.json 未声明任何模型文件"));
    }
    for entry in &doc.files {
        let rel = entry.path.replace('\\', "/");
        let file_path = resolve_safe_rel_path(&models_dir, &rel)?;
        if !file_path.is_file() {
            return Err(ApiError::new(
                "PACK_INVALID",
                format!("OCR 包缺少模型文件：models/{rel}"),
            ));
        }
        if let Some(expected_bytes) = entry.bytes {
            let actual = fs::metadata(&file_path)?.len();
            if actual != expected_bytes {
                return Err(ApiError::new(
                    "PACK_CHECKSUM_MISMATCH",
                    format!("OCR 模型大小不匹配：{rel}（期望 {expected_bytes} 字节，实际 {actual}）"),
                ));
            }
        }
        let expected_sha = entry.sha256.trim();
        if expected_sha.len() != 64 || !expected_sha.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(ApiError::new(
                "PACK_INVALID",
                format!("OCR 清单缺少有效 SHA-256：{rel}"),
            ));
        }
        verify_sha256(&file_path, expected_sha, &format!("OCR 模型 {rel}"))?;
    }
    Ok(())
}

const MAX_PACK_DOWNLOAD_BYTES: u64 = 512 * 1024 * 1024;
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(120);

pub const PACK_OCR_ZIP: &str = "stellajot-pack-ocr-win-x64.zip";
pub const PACK_MEMORY_ZIP: &str = "stellajot-pack-memory-bge-small-zh-v1.5.zip";
pub const PACK_VOICE_ZIP: &str = "stellajot-pack-voice-sensevoice-win-x64.zip";

const ATOMGIT_LATEST_BASE: &str = "https://atomgit.com/sandyzzx/StellaJot/releases/download";
const GITHUB_LATEST_BASE: &str = "https://github.com/Sandyzzx/StellaJot/releases/latest/download";

const MEMORY_HF_ORIGIN_BASE: &str =
    "https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/main";
const MEMORY_HF_MIRROR_BASE: &str =
    "https://hf-mirror.com/Xenova/bge-small-zh-v1.5/resolve/main";
const MEMORY_MODEL_SHA256: &str =
    "15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc";
const MEMORY_VOCAB_SHA256: &str =
    "45bbac6b341c319adc98a532532882e91a9cefc0329aa57bac9ae761c27b291c";

const VOICE_HF_ORIGIN_BASE: &str =
    "https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main";
const VOICE_HF_MIRROR_BASE: &str =
    "https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main";
const VOICE_MODEL_ARCHIVE_GITHUB: &str =
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2";
const VOICE_RUNTIME_ARCHIVE_GITHUB: &str =
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.13.8/sherpa-onnx-v1.13.8-win-x64-shared-MT-MinSizeRel-no-tts-lib.tar.bz2";

const VOICE_MODEL_SHA256: &str =
    "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51";
const VOICE_RUNTIME_ARCHIVE_SHA256: &str =
    "088b23596740a9dc7ce1a002978a8662408194b05d393d73d6947c1afb815796";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PackId {
    Ocr,
    Memory,
    Voice,
}

impl PackId {
    pub fn parse(raw: &str) -> Result<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "ocr" => Ok(Self::Ocr),
            "memory" | "bge" => Ok(Self::Memory),
            "voice" | "asr" | "sensevoice" => Ok(Self::Voice),
            other => Err(ApiError::validation(format!(
                "未知离线引擎包：{other}（可选 ocr / memory / voice）"
            ))),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ocr => "ocr",
            Self::Memory => "memory",
            Self::Voice => "voice",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PackDownloadSource {
    UpdateSite,
    MirrorSite,
    OriginSite,
}

impl PackDownloadSource {
    pub fn parse(raw: &str) -> Result<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "update_site" | "update" | "atomgit" => Ok(Self::UpdateSite),
            "mirror_site" | "mirror" | "hf-mirror" | "modelscope" => Ok(Self::MirrorSite),
            "origin_site" | "origin" | "huggingface" | "github" => Ok(Self::OriginSite),
            other => Err(ApiError::validation(format!(
                "未知下载源：{other}（可选 update_site / mirror_site / origin_site）"
            ))),
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::UpdateSite => "更新站点",
            Self::MirrorSite => "镜像站点",
            Self::OriginSite => "源分发站点",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfflinePackStatus {
    pub id: String,
    pub name: String,
    pub description: String,
    pub installed: bool,
    pub enabled: bool,
    pub bundled: bool,
    pub runtime_ready: bool,
    pub model_ready: bool,
    pub approx_size_label: String,
    pub installed_bytes: u64,
    pub install_dir: Option<String>,
    pub source: Option<String>,
    pub can_remove: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackDownloadProgressEvent {
    pub pack_id: String,
    /// downloading | verifying | extracting | done | cancelled | error
    pub phase: String,
    pub file_name: Option<String>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub percent: u8,
    pub message: Option<String>,
}

struct ProgressEmitter<'a> {
    pack_id: &'static str,
    emit: &'a mut dyn FnMut(PackDownloadProgressEvent),
    last_emit: Option<Instant>,
}

impl<'a> ProgressEmitter<'a> {
    fn new(pack_id: &'static str, emit: &'a mut dyn FnMut(PackDownloadProgressEvent)) -> Self {
        Self {
            pack_id,
            emit,
            last_emit: None,
        }
    }

    fn emit_stage(&mut self, phase: &str, file_name: Option<&str>, message: &str, percent: u8) {
        self.last_emit = Some(Instant::now());
        (self.emit)(PackDownloadProgressEvent {
            pack_id: self.pack_id.to_string(),
            phase: phase.to_string(),
            file_name: file_name.map(str::to_string),
            downloaded_bytes: 0,
            total_bytes: None,
            percent,
            message: Some(message.to_string()),
        });
    }

    fn emit_download(
        &mut self,
        file_name: &str,
        downloaded: u64,
        total: Option<u64>,
        force: bool,
    ) {
        let now = Instant::now();
        if !force {
            if let Some(prev) = self.last_emit {
                if now.duration_since(prev) < PROGRESS_EMIT_INTERVAL {
                    return;
                }
            }
        }
        self.last_emit = Some(now);
        let percent = total
            .filter(|&t| t > 0)
            .map(|t| ((downloaded.saturating_mul(100)) / t).min(99) as u8)
            .unwrap_or(0);
        (self.emit)(PackDownloadProgressEvent {
            pack_id: self.pack_id.to_string(),
            phase: "downloading".to_string(),
            file_name: Some(file_name.to_string()),
            downloaded_bytes: downloaded,
            total_bytes: total,
            percent,
            message: Some(format!("正在下载 {file_name}…")),
        });
    }
}

fn dir_size(path: &Path) -> u64 {
    let Ok(rd) = fs::read_dir(path) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in rd.flatten() {
        let p = entry.path();
        if p.is_dir() {
            total = total.saturating_add(dir_size(&p));
        } else if let Ok(meta) = entry.metadata() {
            total = total.saturating_add(meta.len());
        }
    }
    total
}

fn file_sha256_lower(path: &Path) -> Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let bytes = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

fn verify_sha256(path: &Path, expected_lower: &str, label: &str) -> Result<()> {
    let actual = file_sha256_lower(path)?;
    if actual != expected_lower.to_ascii_lowercase() {
        return Err(ApiError::new(
            "PACK_VERIFY_FAILED",
            format!("{label} SHA-256 校验失败（预期 {expected_lower}，实际 {actual}）"),
        ));
    }
    Ok(())
}

fn resolve_ocr_dir(data_dir: &Path, ocr: &OcrService) -> (Option<PathBuf>, bool) {
    let user_ocr = data_dir.join("ocr");
    let exe_name = if cfg!(windows) {
        "stellajot-ocr.exe"
    } else {
        "stellajot-ocr"
    };
    if user_ocr.join(exe_name).is_file() {
        return (Some(user_ocr), false);
    }
    let bundled_exe = &ocr.config().exe_path;
    if bundled_exe.is_file() {
        if let Some(dir) = bundled_exe.parent() {
            let is_user = dir.starts_with(data_dir);
            return (Some(dir.to_path_buf()), !is_user);
        }
    }
    (None, false)
}

pub fn get_all_statuses(
    db: &Database,
    ocr: &OcrService,
    memory: &MemoryService,
    voice: &VoiceService,
) -> Result<Vec<OfflinePackStatus>> {
    let data_dir = db.data_dir();

    // 1) OCR 离线识字包
    let (ocr_dir, ocr_bundled) = resolve_ocr_dir(data_dir, ocr);
    let ocr_runtime_ready = ocr_dir.is_some();
    let ocr_model_ready = ocr_dir
        .as_ref()
        .map(|d| d.join("models").join("manifest.json").is_file())
        .unwrap_or(false);
    let ocr_installed = ocr_runtime_ready && ocr_model_ready;
    let ocr_bytes = ocr_dir.as_deref().map(dir_size).unwrap_or(0);
    let ocr_user_exists = data_dir.join("ocr").is_dir();

    // 2) BGE 本地语义记忆包
    let mem_status = memory.status(db)?;
    let mem_bundled = mem_status.pack_source.as_deref() == Some("bundled");
    let mem_user_exists = data_dir.join("memory-pack").is_dir();

    // 3) SenseVoice 离线语音包
    let v_status = voice.status();
    let v_model_dir = voice.resolve_model_dir();
    let v_bundled = voice.is_bundled_pack();
    let v_runtime_path = voice.find_sherpa_runtime_dll();
    let v_bytes = v_model_dir.as_deref().map(dir_size).unwrap_or(0)
        + v_runtime_path
            .as_deref()
            .and_then(Path::parent)
            .map(dir_size)
            .unwrap_or(0);
    let v_user_exists = data_dir.join("voice-pack").is_dir();

    let ocr_enabled = db
        .get_setting_json("ocr.auto_enabled")?
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let voice_enabled = db
        .get_setting_json("voice.enabled")?
        .and_then(|v| v.as_bool())
        .unwrap_or(true);

    Ok(vec![
        OfflinePackStatus {
            id: "ocr".to_string(),
            name: "离线截图 OCR（PP-OCRv6 Tiny）".to_string(),
            description: "本地截图文字识别与搜索建索引，支持中英混排".to_string(),
            installed: ocr_installed,
            enabled: ocr_installed && ocr_enabled,
            bundled: ocr_bundled,
            runtime_ready: ocr_runtime_ready,
            model_ready: ocr_model_ready,
            approx_size_label: "约 38 MB".to_string(),
            installed_bytes: ocr_bytes,
            install_dir: ocr_dir.map(|p| p.to_string_lossy().to_string()),
            source: if ocr_bundled {
                Some("bundled".to_string())
            } else if ocr_installed {
                Some("downloaded".to_string())
            } else {
                None
            },
            can_remove: ocr_user_exists && !ocr_bundled,
        },
        OfflinePackStatus {
            id: "memory".to_string(),
            name: "本地语义记忆（BGE-small-zh INT8）".to_string(),
            description: "离线语义检索、相关记录回捞与智能主题脉络".to_string(),
            installed: mem_status.installed,
            enabled: mem_status.installed && mem_status.enabled,
            bundled: mem_bundled,
            runtime_ready: true,
            model_ready: mem_status.installed,
            approx_size_label: "约 23 MB".to_string(),
            installed_bytes: mem_status.pack_bytes,
            install_dir: mem_status.installed.then_some(mem_status.pack_dir),
            source: mem_status.pack_source,
            can_remove: mem_user_exists && !mem_bundled,
        },
        OfflinePackStatus {
            id: "voice".to_string(),
            name: "离线语音转文字（SenseVoice-Small INT8）".to_string(),
            description: "最长 120 分钟本地录音 · 音频 ≤ 128 MiB 纯离线转写".to_string(),
            installed: v_status.pack_installed && v_status.runtime_available,
            enabled: v_status.pack_installed && v_status.runtime_available && voice_enabled,
            bundled: v_bundled,
            runtime_ready: v_status.runtime_available,
            model_ready: v_status.pack_installed,
            approx_size_label: "约 245 MB".to_string(),
            installed_bytes: v_bytes,
            install_dir: v_status.pack_dir,
            source: if v_bundled {
                Some("bundled".to_string())
            } else if v_status.pack_installed {
                Some("downloaded".to_string())
            } else {
                None
            },
            can_remove: v_user_exists && !v_bundled,
        },
    ])
}

/// 更新站点 ZIP 下载候选列表（AtomGit 国内镜像优先 → GitHub Releases 自动回退）。
pub fn update_site_zip_candidates(pack_zip_name: &str, current_version: &str) -> Vec<String> {
    let mut urls = Vec::new();
    let clean_ver = current_version
        .split('-')
        .next()
        .unwrap_or(current_version)
        .trim();
    if !clean_ver.is_empty() {
        urls.push(format!(
            "{ATOMGIT_LATEST_BASE}/v{clean_ver}/{pack_zip_name}"
        ));
    }
    urls.push(format!("{GITHUB_LATEST_BASE}/{pack_zip_name}"));
    urls
}

fn download_first_reachable(
    urls: &[String],
    dest: &Path,
    label: &str,
    cancel: &AtomicBool,
    emitter: &mut ProgressEmitter<'_>,
) -> Result<String> {
    let mut errors = Vec::new();
    for url in urls {
        if cancel.load(Ordering::SeqCst) {
            return Err(ApiError::new("PACK_CANCELLED", "已取消下载"));
        }
        emitter.emit_download(label, 0, None, true);
        let outcome = download_https_to_file_with_progress(
            url,
            dest,
            MAX_PACK_DOWNLOAD_BYTES,
            Some(cancel),
            &mut |downloaded, total| {
                emitter.emit_download(label, downloaded, total, false);
            },
        );
        match outcome {
            Ok(()) => {
                let final_bytes = fs::metadata(dest).map(|m| m.len()).unwrap_or(0);
                emitter.emit_download(label, final_bytes, Some(final_bytes), true);
                return Ok(url.clone());
            }
            Err(err) => {
                let _ = fs::remove_file(dest);
                if err.code == "UPDATER_CANCELLED" || cancel.load(Ordering::SeqCst) {
                    return Err(ApiError::new("PACK_CANCELLED", "已取消下载"));
                }
                errors.push(format!("{url}: {}", err.message));
            }
        }
    }
    Err(ApiError::new(
        "PACK_DOWNLOAD_FAILED",
        format!("{label} 下载失败：{}", errors.join("；")),
    ))
}

fn extract_zip_safely(zip_path: &Path, dest_dir: &Path, expected_prefix: Option<&str>) -> Result<()> {
    let file = File::open(zip_path)?;
    let mut reader = ZipReader::open_compat_separators(file)?;
    let names = reader.entry_names().to_vec();
    if names.is_empty() {
        return Err(ApiError::new("PACK_INVALID", "下载的扩展包为空"));
    }
    fs::create_dir_all(dest_dir)?;
    for name in names {
        validate_archive_name(&name)?;
        let rel = if let Some(prefix) = expected_prefix {
            name.strip_prefix(prefix).unwrap_or(&name)
        } else {
            name.as_str()
        };
        if rel.is_empty() {
            continue;
        }
        let target = resolve_safe_rel_path(dest_dir, rel)
            .map_err(|_| ApiError::new("PACK_INVALID", format!("扩展包路径越界：{name}")))?;
        reader.extract_entry_to(&name, &target)?;
    }
    Ok(())
}

fn replace_dir_atomically(staging: &Path, target: &Path) -> Result<()> {
    let parent = target
        .parent()
        .ok_or_else(|| ApiError::internal("目标目录缺少父目录"))?;
    fs::create_dir_all(parent)?;
    let backup = parent.join(format!(".old-{}", uuid::Uuid::new_v4()));
    let had_old = target.exists();
    if had_old {
        fs::rename(target, &backup)?;
    }
    if let Err(err) = fs::rename(staging, target) {
        if had_old {
            let _ = fs::rename(&backup, target);
        }
        return Err(ApiError::storage(err));
    }
    if had_old {
        let _ = fs::remove_dir_all(&backup);
    }
    Ok(())
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if from.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else if from.is_file() {
            fs::copy(&from, &to)?;
        }
    }
    Ok(())
}

fn extract_sherpa_runtime_from_tar_bz2(archive: &Path, runtime_dir: &Path) -> Result<()> {
    let tmp_extract = archive
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(format!("extract-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&tmp_extract)?;
    let output = system_tar_command()
        .args(["-xjf"])
        .arg(archive)
        .arg("-C")
        .arg(&tmp_extract)
        .output();
    let result = (|| -> Result<()> {
        let out = output.map_err(|e| {
            ApiError::new("PACK_EXTRACT_FAILED", format!("调用系统 tar.exe 解压运行库失败：{e}"))
        })?;
        if !out.status.success() {
            return Err(ApiError::new(
                "PACK_EXTRACT_FAILED",
                format!(
                    "解压 sherpa-onnx 运行库失败：{}",
                    String::from_utf8_lossy(&out.stderr).trim()
                ),
            ));
        }
        fs::create_dir_all(runtime_dir)?;
        let required = [
            "sherpa-onnx-c-api.dll",
            "onnxruntime.dll",
            "onnxruntime_providers_shared.dll",
        ];
        let mut copied = 0usize;
        for entry in walk_files(&tmp_extract) {
            if let Some(name) = entry.file_name().and_then(|s| s.to_str()) {
                if required.iter().any(|r| r.eq_ignore_ascii_case(name)) {
                    fs::copy(&entry, runtime_dir.join(name))?;
                    copied += 1;
                }
            }
        }
        if copied < required.len() {
            return Err(ApiError::new(
                "PACK_INVALID",
                "sherpa-onnx 运行库归档缺少必要 DLL 文件",
            ));
        }
        Ok(())
    })();
    let _ = fs::remove_dir_all(&tmp_extract);
    result
}

fn walk_files(root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let Ok(rd) = fs::read_dir(root) else {
        return out;
    };
    for entry in rd.flatten() {
        let p = entry.path();
        if p.is_dir() {
            out.extend(walk_files(&p));
        } else if p.is_file() {
            out.push(p);
        }
    }
    out
}

fn download_ocr_pack(
    data_dir: &Path,
    source: PackDownloadSource,
    current_version: &str,
    cancel: &AtomicBool,
    emitter: &mut ProgressEmitter<'_>,
) -> Result<()> {
    if platform_win::is_msix_packaged() {
        return Err(ApiError::validation(
            "Microsoft Store 版本已随包内置离线 OCR 引擎，禁止运行时下载可执行文件",
        ));
    }
    let work = data_dir
        .join(".pack-tmp")
        .join(format!("ocr-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&work)?;
    let res = (|| -> Result<()> {
        let zip_path = work.join(PACK_OCR_ZIP);
        let urls = match source {
            PackDownloadSource::UpdateSite | PackDownloadSource::MirrorSite => {
                update_site_zip_candidates(PACK_OCR_ZIP, current_version)
            }
            PackDownloadSource::OriginSite => {
                vec![format!("{GITHUB_LATEST_BASE}/{PACK_OCR_ZIP}")]
            }
        };
        download_first_reachable(&urls, &zip_path, PACK_OCR_ZIP, cancel, emitter)?;
        emitter.emit_stage("extracting", Some(PACK_OCR_ZIP), "正在解压并校验 OCR 引擎…", 95);
        let staging = work.join("staging");
        extract_zip_safely(&zip_path, &staging, Some("ocr/"))?;
        let exe_name = if cfg!(windows) {
            "stellajot-ocr.exe"
        } else {
            "stellajot-ocr"
        };
        if !staging.join(exe_name).is_file() || !staging.join("models").join("manifest.json").is_file()
        {
            return Err(ApiError::new(
                "PACK_INVALID",
                "下载的 OCR 包缺少 stellajot-ocr.exe 或 models/manifest.json",
            ));
        }
        emitter.emit_stage("verifying", Some("manifest.json"), "正在校验 OCR 模型 SHA-256…", 98);
        verify_ocr_manifest_files(&staging)?;
        replace_dir_atomically(&staging, &data_dir.join("ocr"))
    })();
    let _ = fs::remove_dir_all(&work);
    res
}

fn download_memory_pack(
    db: &Database,
    memory: &MemoryService,
    source: PackDownloadSource,
    current_version: &str,
    cancel: &AtomicBool,
    emitter: &mut ProgressEmitter<'_>,
) -> Result<()> {
    let data_dir = db.data_dir();
    let work = data_dir
        .join(".pack-tmp")
        .join(format!("memory-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&work)?;
    let res = (|| -> Result<()> {
        match source {
            PackDownloadSource::UpdateSite => {
                let zip_path = work.join(PACK_MEMORY_ZIP);
                let urls = update_site_zip_candidates(PACK_MEMORY_ZIP, current_version);
                download_first_reachable(&urls, &zip_path, PACK_MEMORY_ZIP, cancel, emitter)?;
                emitter.emit_stage("extracting", Some(PACK_MEMORY_ZIP), "正在解压并冒烟验证 BGE 模型…", 95);
                let staging = work.join("staging");
                extract_zip_safely(&zip_path, &staging, Some("memory-pack/"))?;
                let model_dir = staging.join("bge-small-zh-v1.5");
                let import_src = if model_dir.is_dir() { &model_dir } else { &staging };
                memory.import_pack(db, &import_src.to_string_lossy())?;
                Ok(())
            }
            PackDownloadSource::MirrorSite | PackDownloadSource::OriginSite => {
                let base = if source == PackDownloadSource::MirrorSite {
                    MEMORY_HF_MIRROR_BASE
                } else {
                    MEMORY_HF_ORIGIN_BASE
                };
                let staging = work.join("staging");
                fs::create_dir_all(&staging)?;
                let model_dest = staging.join("model_quantized.onnx");
                let vocab_dest = staging.join("vocab.txt");
                download_first_reachable(
                    &[format!("{base}/onnx/model_quantized.onnx")],
                    &model_dest,
                    "model_quantized.onnx",
                    cancel,
                    emitter,
                )?;
                download_first_reachable(
                    &[format!("{base}/vocab.txt")],
                    &vocab_dest,
                    "vocab.txt",
                    cancel,
                    emitter,
                )?;
                emitter.emit_stage("verifying", Some("model_quantized.onnx"), "正在校验 SHA-256 与冒烟验证…", 96);
                verify_sha256(&model_dest, MEMORY_MODEL_SHA256, "BGE model_quantized.onnx")?;
                verify_sha256(&vocab_dest, MEMORY_VOCAB_SHA256, "BGE vocab.txt")?;
                memory.import_pack(db, &staging.to_string_lossy())?;
                Ok(())
            }
        }
    })();
    let _ = fs::remove_dir_all(&work);
    res
}

fn download_voice_pack(
    data_dir: &Path,
    voice: &VoiceService,
    source: PackDownloadSource,
    current_version: &str,
    cancel: &AtomicBool,
    emitter: &mut ProgressEmitter<'_>,
) -> Result<()> {
    let is_store = platform_win::is_msix_packaged();
    let work = data_dir
        .join(".pack-tmp")
        .join(format!("voice-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&work)?;
    let res = (|| -> Result<()> {
        match source {
            PackDownloadSource::UpdateSite => {
                if is_store && voice.find_sherpa_runtime_dll().is_none() {
                    return Err(ApiError::validation(
                        "Microsoft Store 版本不允许运行时下载运行库 DLL；请选择镜像站点或源分发站点仅下载纯数据模型",
                    ));
                }
                let zip_path = work.join(PACK_VOICE_ZIP);
                let urls = update_site_zip_candidates(PACK_VOICE_ZIP, current_version);
                download_first_reachable(&urls, &zip_path, PACK_VOICE_ZIP, cancel, emitter)?;
                emitter.emit_stage("extracting", Some(PACK_VOICE_ZIP), "正在解压并校验 SenseVoice 模型…", 95);
                let staging = work.join("staging");
                extract_zip_safely(&zip_path, &staging, Some("voice-pack/"))?;
                let model_dir = staging.join(VOICE_PACK_MODEL_ID);
                if !model_dir.join("model.int8.onnx").is_file()
                    || !model_dir.join("tokens.txt").is_file()
                {
                    return Err(ApiError::new(
                        "PACK_INVALID",
                        "下载的语音包缺少 model.int8.onnx 或 tokens.txt",
                    ));
                }
                emitter.emit_stage("verifying", Some("model.int8.onnx"), "正在校验 SHA-256…", 97);
                verify_sha256(
                    &model_dir.join("model.int8.onnx"),
                    VOICE_MODEL_SHA256,
                    "SenseVoice model.int8.onnx",
                )?;
                if is_store {
                    let _ = fs::remove_dir_all(staging.join("runtime"));
                }
                replace_dir_atomically(&staging, &data_dir.join("voice-pack"))
            }
            PackDownloadSource::MirrorSite | PackDownloadSource::OriginSite => {
                let staging = work.join("staging");
                let model_dir = staging.join(VOICE_PACK_MODEL_ID);
                fs::create_dir_all(&model_dir)?;

                let primary_base = if source == PackDownloadSource::MirrorSite {
                    VOICE_HF_MIRROR_BASE
                } else {
                    VOICE_HF_ORIGIN_BASE
                };
                let model_urls = vec![format!("{primary_base}/model.int8.onnx")];
                let tokens_urls = vec![format!("{primary_base}/tokens.txt")];
                let model_ok = download_first_reachable(
                    &model_urls,
                    &model_dir.join("model.int8.onnx"),
                    "model.int8.onnx",
                    cancel,
                    emitter,
                )
                .and_then(|_| {
                    download_first_reachable(
                        &tokens_urls,
                        &model_dir.join("tokens.txt"),
                        "tokens.txt",
                        cancel,
                        emitter,
                    )
                });
                if let Err(err) = model_ok {
                    if err.code == "PACK_CANCELLED" || cancel.load(Ordering::SeqCst) {
                        return Err(err);
                    }
                    // 若镜像站临时限流（如 429），回退官方 GitHub asr-models 归档。
                    let tar_path = work.join("sensevoice.tar.bz2");
                    download_first_reachable(
                        &[VOICE_MODEL_ARCHIVE_GITHUB.to_string()],
                        &tar_path,
                        "sensevoice.tar.bz2",
                        cancel,
                        emitter,
                    )?;
                    emitter.emit_stage("extracting", Some("sensevoice.tar.bz2"), "正在解压 SenseVoice 模型归档…", 92);
                    let tmp_ext = work.join("sv-ext");
                    fs::create_dir_all(&tmp_ext)?;
                    let out = system_tar_command()
                        .args(["-xjf"])
                        .arg(&tar_path)
                        .arg("-C")
                        .arg(&tmp_ext)
                        .output()
                        .map_err(|e| {
                            ApiError::new("PACK_EXTRACT_FAILED", format!("解压模型归档失败：{e}"))
                        })?;
                    if !out.status.success() {
                        return Err(ApiError::new(
                            "PACK_EXTRACT_FAILED",
                            "解压 SenseVoice 模型归档失败",
                        ));
                    }
                    for entry in walk_files(&tmp_ext) {
                        if let Some(name) = entry.file_name().and_then(|s| s.to_str()) {
                            if name == "model.int8.onnx" || name == "tokens.txt" {
                                fs::copy(&entry, model_dir.join(name))?;
                            }
                        }
                    }
                }
                emitter.emit_stage("verifying", Some("model.int8.onnx"), "正在校验 SenseVoice SHA-256…", 95);
                verify_sha256(
                    &model_dir.join("model.int8.onnx"),
                    VOICE_MODEL_SHA256,
                    "SenseVoice model.int8.onnx",
                )?;

                if voice.find_sherpa_runtime_dll().is_none() && !is_store {
                    let rt_archive = work.join("sherpa-runtime.tar.bz2");
                    download_first_reachable(
                        &[VOICE_RUNTIME_ARCHIVE_GITHUB.to_string()],
                        &rt_archive,
                        "sherpa-onnx 运行库",
                        cancel,
                        emitter,
                    )?;
                    emitter.emit_stage("extracting", Some("sherpa-onnx-c-api.dll"), "正在校验并解压 sherpa-onnx 运行库…", 98);
                    verify_sha256(
                        &rt_archive,
                        VOICE_RUNTIME_ARCHIVE_SHA256,
                        "sherpa-onnx v1.13.8 运行库",
                    )?;
                    extract_sherpa_runtime_from_tar_bz2(&rt_archive, &staging.join("runtime"))?;
                }

                replace_dir_atomically(&staging, &data_dir.join("voice-pack"))
            }
        }
    })();
    let _ = fs::remove_dir_all(&work);
    res
}

pub fn download_pack_with_progress(
    db: &Database,
    ocr: &OcrService,
    memory: &MemoryService,
    voice: &VoiceService,
    pack_id: &str,
    source: &str,
    current_version: &str,
    cancel: &AtomicBool,
    on_progress: &mut dyn FnMut(PackDownloadProgressEvent),
) -> Result<Vec<OfflinePackStatus>> {
    let pack = PackId::parse(pack_id)?;
    let src = PackDownloadSource::parse(source)?;
    let Ok(_dl_guard) = PACK_DOWNLOAD_LOCK
        .get_or_init(|| Mutex::new(()))
        .try_lock()
    else {
        return Err(ApiError::validation("已有离线引擎包正在下载中，请等待当前任务完成或先取消"));
    };
    cancel.store(false, Ordering::SeqCst);
    let mut emitter = ProgressEmitter::new(pack.as_str(), on_progress);
    let outcome = match pack {
        PackId::Ocr => {
            let r = download_ocr_pack(db.data_dir(), src, current_version, cancel, &mut emitter);
            if r.is_ok() {
                ocr.shutdown();
            }
            r
        }
        PackId::Memory => {
            download_memory_pack(db, memory, src, current_version, cancel, &mut emitter)
        }
        PackId::Voice => {
            download_voice_pack(db.data_dir(), voice, src, current_version, cancel, &mut emitter)
        }
    };
    match outcome {
        Ok(()) => {
            emitter.emit_stage("done", None, "已安装就绪", 100);
            get_all_statuses(db, ocr, memory, voice)
        }
        Err(err) => {
            let phase = if err.code == "PACK_CANCELLED" {
                "cancelled"
            } else {
                "error"
            };
            emitter.emit_stage(phase, None, &err.message, 0);
            Err(err)
        }
    }
}

/// 手动选择本地目录导入指定引擎包（OCR / 记忆 BGE / 语音 SenseVoice）。
pub fn select_pack_dir(
    db: &Database,
    ocr: &OcrService,
    memory: &MemoryService,
    voice: &VoiceService,
    pack_id: &str,
    source_dir: Option<&str>,
) -> Result<Vec<OfflinePackStatus>> {
    let pack = PackId::parse(pack_id)?;
    let dialog_title = match pack {
        PackId::Ocr => "选择离线截图 OCR 模型目录",
        PackId::Memory => "选择本地语义记忆模型目录",
        PackId::Voice => "选择离线语音模型目录",
    };
    let chosen = match source_dir.map(str::trim).filter(|s| !s.is_empty()) {
        Some(dir) => dir.to_string(),
        None => match platform_win::pick_directory(dialog_title)? {
            Some(dir) => dir,
            None => return get_all_statuses(db, ocr, memory, voice),
        },
    };
    if chosen.starts_with("\\\\") || chosen.starts_with("//") {
        return Err(ApiError::validation("为确保本地安全与离线可靠，不支持从网络共享路径（UNC）导入引擎包"));
    }
    let src_path = Path::new(&chosen);
    if !src_path.is_dir() {
        return Err(ApiError::validation("所选路径不是有效文件夹"));
    }
    let data_dir = db.data_dir();
    match pack {
        PackId::Ocr => {
            if platform_win::is_msix_packaged() {
                return Err(ApiError::validation(
                    "Microsoft Store 版本已随包内置离线 OCR 引擎，禁止从外部目录导入可执行文件",
                ));
            }
            let exe_name = if cfg!(windows) {
                "stellajot-ocr.exe"
            } else {
                "stellajot-ocr"
            };
            let ocr_root = if src_path.join(exe_name).is_file() {
                src_path.to_path_buf()
            } else if src_path.join("ocr").join(exe_name).is_file() {
                src_path.join("ocr")
            } else {
                return Err(ApiError::validation(
                    "所选目录缺少 stellajot-ocr.exe 与 models/manifest.json",
                ));
            };
            if !ocr_root.join("models").join("manifest.json").is_file() {
                return Err(ApiError::validation("所选 OCR 目录缺少 models/manifest.json"));
            }
            verify_ocr_manifest_files(&ocr_root)?;
            let staging = data_dir
                .join(".pack-tmp")
                .join(format!("ocr-import-{}", uuid::Uuid::new_v4()));
            let copy_res = copy_dir_recursive(&ocr_root, &staging)
                .and_then(|_| replace_dir_atomically(&staging, &data_dir.join("ocr")));
            if copy_res.is_err() {
                let _ = fs::remove_dir_all(&staging);
            }
            copy_res?;
            ocr.shutdown();
        }
        PackId::Memory => {
            let candidate = if src_path.join("model_quantized.onnx").is_file() {
                src_path.to_path_buf()
            } else if src_path
                .join("bge-small-zh-v1.5")
                .join("model_quantized.onnx")
                .is_file()
            {
                src_path.join("bge-small-zh-v1.5")
            } else {
                src_path.to_path_buf()
            };
            memory.import_pack(db, &candidate.to_string_lossy())?;
        }
        PackId::Voice => {
            let model_src = if src_path.join("model.int8.onnx").is_file() {
                src_path.to_path_buf()
            } else if src_path
                .join(VOICE_PACK_MODEL_ID)
                .join("model.int8.onnx")
                .is_file()
            {
                src_path.join(VOICE_PACK_MODEL_ID)
            } else {
                return Err(ApiError::validation(
                    "所选目录缺少 SenseVoice 模型文件（model.int8.onnx 与 tokens.txt）",
                ));
            };
            // 安全收敛：手动导入仅允许纯数据模型文件（model.int8.onnx / tokens.txt），严禁从不可信用户目录复制任意 DLL 到 runtime/。
            voice.import_pack_dir(&model_src)?;
        }
    }
    get_all_statuses(db, ocr, memory, voice)
}

pub fn set_pack_enabled(
    db: &Database,
    ocr: &OcrService,
    memory: &MemoryService,
    voice: &VoiceService,
    pack_id: &str,
    enabled: bool,
) -> Result<Vec<OfflinePackStatus>> {
    let pack = PackId::parse(pack_id)?;
    let op_id = format!("pack-toggle-{}", uuid::Uuid::new_v4());
    let val = if enabled { "true" } else { "false" };
    match pack {
        PackId::Ocr => {
            db.set_setting(&op_id, "ocr.auto_enabled", val)?;
            if !enabled {
                ocr.shutdown();
            }
        }
        PackId::Memory => {
            let _ = memory.set_enabled(db, &op_id, enabled)?;
        }
        PackId::Voice => {
            db.set_setting(&op_id, "voice.enabled", val)?;
            if !enabled {
                let _ = voice.cancel_recording();
            }
        }
    }
    get_all_statuses(db, ocr, memory, voice)
}

pub fn remove_pack(
    db: &Database,
    ocr: &OcrService,
    memory: &MemoryService,
    voice: &VoiceService,
    pack_id: &str,
) -> Result<Vec<OfflinePackStatus>> {
    let pack = PackId::parse(pack_id)?;
    let data_dir = db.data_dir();
    match pack {
        PackId::Ocr => {
            ocr.shutdown();
            let dir = data_dir.join("ocr");
            if dir.exists() {
                fs::remove_dir_all(&dir)?;
            }
        }
        PackId::Memory => {
            let _ = memory.uninstall_pack(db, &format!("pack-remove-{}", uuid::Uuid::new_v4()))?;
        }
        PackId::Voice => {
            let _ = voice.uninstall_pack()?;
        }
    }
    get_all_statuses(db, ocr, memory, voice)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_pack_id_and_sources_cover_all_three_channels() {
        assert_eq!(PackId::parse("ocr").unwrap(), PackId::Ocr);
        assert_eq!(PackId::parse("memory").unwrap(), PackId::Memory);
        assert_eq!(PackId::parse("voice").unwrap(), PackId::Voice);
        assert!(PackId::parse("unknown").is_err());

        assert_eq!(
            PackDownloadSource::parse("update_site").unwrap(),
            PackDownloadSource::UpdateSite
        );
        assert_eq!(
            PackDownloadSource::parse("mirror_site").unwrap(),
            PackDownloadSource::MirrorSite
        );
        assert_eq!(
            PackDownloadSource::parse("origin_site").unwrap(),
            PackDownloadSource::OriginSite
        );
        assert_eq!(PackDownloadSource::UpdateSite.label(), "更新站点");
        assert_eq!(PackDownloadSource::MirrorSite.label(), "镜像站点");
        assert_eq!(PackDownloadSource::OriginSite.label(), "源分发站点");
    }

    #[test]
    fn update_site_candidates_prefer_atomgit_then_github_latest() {
        let urls = update_site_zip_candidates(PACK_VOICE_ZIP, "0.5.0-dev.abc1234");
        assert_eq!(urls.len(), 2);
        assert_eq!(
            urls[0],
            "https://atomgit.com/sandyzzx/StellaJot/releases/download/v0.5.0/stellajot-pack-voice-sensevoice-win-x64.zip"
        );
        assert_eq!(
            urls[1],
            "https://github.com/Sandyzzx/StellaJot/releases/latest/download/stellajot-pack-voice-sensevoice-win-x64.zip"
        );
    }
}
