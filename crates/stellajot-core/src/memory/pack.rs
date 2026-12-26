use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{ApiError, Result};
#[cfg(feature = "ort-backend")]
use crate::memory::embedder::{OnnxBgeEmbedder, TextEmbedder};
use crate::memory::embedder::{BGE_DIM, BGE_MODEL_ID};
use crate::util::{now_ms, sha256_hex};

pub const PACK_MODEL_FILE: &str = "model_quantized.onnx";
pub const PACK_VOCAB_FILE: &str = "vocab.txt";
pub const PACK_META_FILE: &str = "pack_meta.json";
pub const PACK_MODEL_NAME: &str = "BGE-small-zh-v1.5 INT8";
pub const HF_MIRROR_BASE: &str = "https://hf-mirror.com/Xenova/bge-small-zh-v1.5/resolve/main/";
pub const HUGGINGFACE_BASE: &str =
    "https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/main/";
#[cfg(all(windows, feature = "win-http"))]
const MAX_DOWNLOAD_BYTES: u64 = 128 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PackFile {
    pub name: String,
    pub bytes: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PackMeta {
    pub model_id: String,
    pub model_name: String,
    pub dim: usize,
    pub total_bytes: u64,
    pub files: Vec<PackFile>,
    pub installed_at: i64,
    pub source: String,
}

#[derive(Debug, Clone)]
pub struct PackInfo {
    pub dir: PathBuf,
    pub model_path: PathBuf,
    pub vocab_path: PathBuf,
    pub meta: PackMeta,
}

pub const PACK_SUBDIR: &str = "bge-small-zh-v1.5";
pub const PACK_SOURCE_BUNDLED: &str = "bundled";

/// 增强包目录：默认 `<data_dir>/memory-pack/bge-small-zh-v1.5/`，
/// 可通过 `STELLAJOT_MEMORY_PACK_DIR` 覆盖。
pub fn pack_root(data_dir: &Path) -> PathBuf {
    if let Ok(custom) = std::env::var("STELLAJOT_MEMORY_PACK_DIR") {
        let custom = custom.trim();
        if !custom.is_empty() {
            return PathBuf::from(custom);
        }
    }
    data_dir.join("memory-pack").join(PACK_SUBDIR)
}

pub fn default_pack_parent(data_dir: &Path) -> PathBuf {
    data_dir.join("memory-pack")
}

/// 生成随包内置本地记忆模型的候选目录（与 `ocr/` 布局保持一致）。
pub fn bundled_pack_candidates(
    resource_dir: Option<&Path>,
    exe_dir: Option<&Path>,
    cwd: Option<&Path>,
) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(dir) = resource_dir {
        candidates.push(dir.join("memory-pack").join(PACK_SUBDIR));
        candidates.push(dir.join("resources").join("memory-pack").join(PACK_SUBDIR));
    }
    if let Some(dir) = exe_dir {
        candidates.push(dir.join("memory-pack").join(PACK_SUBDIR));
        candidates.push(dir.join("resources").join("memory-pack").join(PACK_SUBDIR));
        candidates.push(
            dir.join("..")
                .join("..")
                .join("resources")
                .join("memory-pack")
                .join(PACK_SUBDIR),
        );
    }
    if let Some(dir) = cwd {
        candidates.push(dir.join("memory-pack").join(PACK_SUBDIR));
        candidates.push(dir.join("resources").join("memory-pack").join(PACK_SUBDIR));
        candidates.push(
            dir.join("src-tauri")
                .join("resources")
                .join("memory-pack")
                .join(PACK_SUBDIR),
        );
    }
    candidates
}

pub fn resolve_bundled_pack_dir(resource_dir: Option<&Path>) -> Option<PathBuf> {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|current| current.parent().map(Path::to_path_buf));
    let cwd = std::env::current_dir().ok();
    bundled_pack_candidates(resource_dir, exe_dir.as_deref(), cwd.as_deref())
        .into_iter()
        .find(|dir| dir.join(PACK_MODEL_FILE).is_file() && dir.join(PACK_VOCAB_FILE).is_file())
}

pub fn read_pack_from_dir(dir: &Path, fallback_source: &str) -> Option<PackInfo> {
    let model_path = dir.join(PACK_MODEL_FILE);
    let vocab_path = dir.join(PACK_VOCAB_FILE);
    if !model_path.is_file() || !vocab_path.is_file() {
        return None;
    }
    if let Ok(meta_bytes) = std::fs::read(dir.join(PACK_META_FILE)) {
        if let Ok(mut meta) = serde_json::from_slice::<PackMeta>(&meta_bytes) {
            if !meta.model_id.trim().is_empty() && meta.dim > 0 {
                if meta.source.trim().is_empty() {
                    meta.source = fallback_source.to_string();
                }
                return Some(PackInfo {
                    dir: dir.to_path_buf(),
                    model_path,
                    vocab_path,
                    meta,
                });
            }
        }
    }
    let model_bytes = std::fs::metadata(&model_path).ok()?.len();
    let vocab_bytes = std::fs::metadata(&vocab_path).ok()?.len();
    let meta = PackMeta {
        model_id: BGE_MODEL_ID.to_string(),
        model_name: PACK_MODEL_NAME.to_string(),
        dim: BGE_DIM,
        total_bytes: model_bytes + vocab_bytes,
        files: vec![
            PackFile {
                name: PACK_MODEL_FILE.to_string(),
                bytes: model_bytes,
                sha256: String::new(),
            },
            PackFile {
                name: PACK_VOCAB_FILE.to_string(),
                bytes: vocab_bytes,
                sha256: String::new(),
            },
        ],
        installed_at: 0,
        source: fallback_source.to_string(),
    };
    Some(PackInfo {
        dir: dir.to_path_buf(),
        model_path,
        vocab_path,
        meta,
    })
}

pub fn read_pack_info(data_dir: &Path) -> Option<PackInfo> {
    let dir = pack_root(data_dir);
    let model_path = dir.join(PACK_MODEL_FILE);
    let vocab_path = dir.join(PACK_VOCAB_FILE);
    if !model_path.is_file() || !vocab_path.is_file() {
        return None;
    }
    let meta_bytes = std::fs::read(dir.join(PACK_META_FILE)).ok()?;
    let meta: PackMeta = serde_json::from_slice(&meta_bytes).ok()?;
    if meta.model_id.trim().is_empty() || meta.dim == 0 {
        return None;
    }
    Some(PackInfo {
        dir,
        model_path,
        vocab_path,
        meta,
    })
}

/// 优先读取显式环境变量或用户数据目录中的增强包，若无则自动使用随包内置的 `memory-pack/`。
pub fn read_pack_info_with_bundled(
    data_dir: &Path,
    bundled_dir: Option<&Path>,
) -> Option<PackInfo> {
    let has_env_override = std::env::var("STELLAJOT_MEMORY_PACK_DIR")
        .ok()
        .map(|value| !value.trim().is_empty())
        .unwrap_or(false);
    if has_env_override {
        return read_pack_info(data_dir);
    }
    if let Some(info) = read_pack_info(data_dir) {
        return Some(info);
    }
    bundled_dir.and_then(|dir| read_pack_from_dir(dir, PACK_SOURCE_BUNDLED))
}

pub fn pack_installed(data_dir: &Path) -> bool {
    read_pack_info(data_dir).is_some()
}

fn resolve_source(source_path: &Path) -> Result<(PathBuf, PathBuf)> {
    if source_path.is_file() {
        if source_path
            .file_name()
            .and_then(|name| name.to_str())
            .map(|name| name.eq_ignore_ascii_case(PACK_MODEL_FILE))
            .unwrap_or(false)
        {
            let parent = source_path.parent().ok_or_else(|| {
                ApiError::validation("模型文件路径缺少所在目录")
            })?;
            let vocab = parent.join(PACK_VOCAB_FILE);
            if !vocab.is_file() {
                return Err(ApiError::validation(format!(
                    "模型文件同级目录缺少 {PACK_VOCAB_FILE}：{}",
                    parent.display()
                )));
            }
            return Ok((source_path.to_path_buf(), vocab));
        }
        return Err(ApiError::validation(format!(
            "离线导入需指向包含 {PACK_MODEL_FILE} 与 {PACK_VOCAB_FILE} 的目录，或直接指向 {PACK_MODEL_FILE}"
        )));
    }
    if source_path.is_dir() {
        let model = source_path.join(PACK_MODEL_FILE);
        let vocab = source_path.join(PACK_VOCAB_FILE);
        if !model.is_file() {
            return Err(ApiError::validation(format!(
                "模型目录缺少 {PACK_MODEL_FILE}：{}",
                source_path.display()
            )));
        }
        if !vocab.is_file() {
            return Err(ApiError::validation(format!(
                "模型目录缺少 {PACK_VOCAB_FILE}：{}",
                source_path.display()
            )));
        }
        return Ok((model, vocab));
    }
    Err(ApiError::validation(format!(
        "离线模型路径不存在：{}",
        source_path.display()
    )))
}

fn file_digest(path: &Path) -> Result<(u64, String)> {
    let bytes = std::fs::read(path)?;
    Ok((bytes.len() as u64, sha256_hex(&bytes)))
}

#[cfg(feature = "ort-backend")]
fn validate_embedding(vector: &[f32], dim: usize) -> Result<()> {
    if vector.len() != dim {
        return Err(ApiError::new(
            "MEMORY_PACK_INVALID",
            format!("冒烟验证输出维度 {} 与预期 {dim} 不一致", vector.len()),
        ));
    }
    if vector.iter().any(|value| !value.is_finite()) {
        return Err(ApiError::new(
            "MEMORY_PACK_INVALID",
            "冒烟验证输出包含非有限浮点值",
        ));
    }
    let norm = vector
        .iter()
        .map(|value| value * value)
        .sum::<f32>()
        .sqrt();
    if !norm.is_finite() || (norm - 1.0).abs() > 1e-3 {
        return Err(ApiError::new(
            "MEMORY_PACK_INVALID",
            format!("冒烟验证输出未归一化（范数 {norm}）"),
        ));
    }
    Ok(())
}

/// 对暂存目录执行真实冒烟推理、写入 `pack_meta.json` 并原子切换为目标增强包。
fn finalize_staging(
    data_dir: &Path,
    staging: &Path,
    source_label: &str,
    ocr_exe: Option<&Path>,
) -> Result<PackMeta> {
    let staging_model = staging.join(PACK_MODEL_FILE);
    let staging_vocab = staging.join(PACK_VOCAB_FILE);
    #[cfg(feature = "ort-backend")]
    {
        let embedder = OnnxBgeEmbedder::with_ocr_exe(
            &staging_model,
            &staging_vocab,
            BGE_MODEL_ID,
            ocr_exe.map(Path::to_path_buf),
        )?;
        let passage = embedder.embed_passage("星便签本地记忆增强冒烟验证")?;
        validate_embedding(&passage, BGE_DIM)?;
        let query = embedder.embed_query("找回记录")?;
        validate_embedding(&query, BGE_DIM)?;
        // embedder 在块结束时释放 Session，避免 Windows 文件句柄影响原子切换。
    }
    #[cfg(not(feature = "ort-backend"))]
    {
        let _ = ocr_exe;
        // 非 ORT 平台（如鸿蒙端侧 MindSpore Lite）仍执行词汇表非空与完整性校验。
        let _ = crate::memory::tokenizer::WordPieceTokenizer::from_vocab_file(&staging_vocab)?;
    }
    let (model_bytes, model_sha) = file_digest(&staging_model)?;
    let (vocab_bytes, vocab_sha) = file_digest(&staging_vocab)?;
    let meta = PackMeta {
        model_id: BGE_MODEL_ID.to_string(),
        model_name: PACK_MODEL_NAME.to_string(),
        dim: BGE_DIM,
        total_bytes: model_bytes + vocab_bytes,
        files: vec![
            PackFile {
                name: PACK_MODEL_FILE.to_string(),
                bytes: model_bytes,
                sha256: model_sha,
            },
            PackFile {
                name: PACK_VOCAB_FILE.to_string(),
                bytes: vocab_bytes,
                sha256: vocab_sha,
            },
        ],
        installed_at: now_ms(),
        source: source_label.to_string(),
    };
    std::fs::write(
        staging.join(PACK_META_FILE),
        serde_json::to_vec_pretty(&meta)?,
    )?;

    let target = pack_root(data_dir);
    let parent = target
        .parent()
        .ok_or_else(|| ApiError::internal("增强包目录缺少父目录"))?
        .to_path_buf();
    std::fs::create_dir_all(&parent)?;
    let backup = parent.join(format!(".old-{}", uuid::Uuid::new_v4()));
    let had_existing = target.exists();
    if had_existing {
        std::fs::rename(&target, &backup).map_err(|error| {
            ApiError::new(
                "MEMORY_PACK_INVALID",
                format!("替换现有增强包失败（无法备份旧目录）：{error}"),
            )
        })?;
    }
    if let Err(error) = std::fs::rename(staging, &target) {
        if had_existing {
            let _ = std::fs::rename(&backup, &target);
        }
        return Err(ApiError::new(
            "MEMORY_PACK_INVALID",
            format!("切换增强包目录失败：{error}"),
        ));
    }
    if had_existing {
        let _ = std::fs::remove_dir_all(&backup);
    }
    Ok(meta)
}

/// 离线导入本地模型目录（或直接指向 `model_quantized.onnx`）。
/// 先复制到暂存目录，真实冒烟推理通过后原子切换；任意失败清理暂存且不损伤现有增强包。
pub fn import_pack(
    data_dir: &Path,
    source_path: &Path,
    ocr_exe: Option<&Path>,
) -> Result<PackMeta> {
    let (model_source, vocab_source) = resolve_source(source_path)?;
    let target = pack_root(data_dir);
    let parent = target
        .parent()
        .ok_or_else(|| ApiError::internal("增强包目录缺少父目录"))?
        .to_path_buf();
    std::fs::create_dir_all(&parent)?;
    let staging = parent.join(format!(".staging-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&staging)?;
    let result = (|| -> Result<PackMeta> {
        std::fs::copy(&model_source, staging.join(PACK_MODEL_FILE))?;
        std::fs::copy(&vocab_source, staging.join(PACK_VOCAB_FILE))?;
        let label = format!("import:{}", source_path.display());
        finalize_staging(data_dir, &staging, &label, ocr_exe)
    })();
    if result.is_err() {
        let _ = std::fs::remove_dir_all(&staging);
    }
    result
}

fn mirror_base(mirror: &str) -> Result<(&'static str, &'static str)> {
    match mirror.trim().to_ascii_lowercase().as_str() {
        "" | "hf-mirror" | "hf_mirror" => Ok(("hf-mirror", HF_MIRROR_BASE)),
        "huggingface" | "hugging-face" | "hf" => Ok(("huggingface", HUGGINGFACE_BASE)),
        other => Err(ApiError::validation(format!(
            "未知模型下载镜像：{other}（可选 hf-mirror / huggingface）"
        ))),
    }
}

/// 用户主动触发的按需下载：仅下载模型与词表到暂存目录，不发送任何用户数据；
/// 真实冒烟验证通过后原子落盘。
pub fn download_pack(
    data_dir: &Path,
    mirror: &str,
    ocr_exe: Option<&Path>,
) -> Result<PackMeta> {
    let (mirror_name, base) = mirror_base(mirror)?;
    let target = pack_root(data_dir);
    let parent = target
        .parent()
        .ok_or_else(|| ApiError::internal("增强包目录缺少父目录"))?
        .to_path_buf();
    std::fs::create_dir_all(&parent)?;
    let staging = parent.join(format!(".staging-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&staging)?;
    let result = (|| -> Result<PackMeta> {
        let model_url = format!("{base}onnx/{PACK_MODEL_FILE}");
        let vocab_url = format!("{base}{PACK_VOCAB_FILE}");
        download_url_to_file(&model_url, &staging.join(PACK_MODEL_FILE))?;
        download_url_to_file(&vocab_url, &staging.join(PACK_VOCAB_FILE))?;
        finalize_staging(data_dir, &staging, mirror_name, ocr_exe)
    })();
    if result.is_err() {
        let _ = std::fs::remove_dir_all(&staging);
    }
    result
}

#[cfg(all(windows, feature = "win-http"))]
fn download_url_to_file(url: &str, dest: &Path) -> Result<()> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Networking::WinHttp::{
        WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest, WinHttpQueryDataAvailable,
        WinHttpQueryHeaders, WinHttpReadData, WinHttpReceiveResponse, WinHttpSendRequest,
        WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
        WINHTTP_FLAG_SECURE, WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_STATUS_CODE,
    };

    struct Handle(*mut c_void);
    impl Drop for Handle {
        fn drop(&mut self) {
            unsafe {
                WinHttpCloseHandle(self.0);
            }
        }
    }

    fn wide(value: &str) -> Vec<u16> {
        std::ffi::OsStr::new(value)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    let (secure, rest) = if let Some(rest) = url.strip_prefix("https://") {
        (true, rest)
    } else if let Some(rest) = url.strip_prefix("http://") {
        (false, rest)
    } else {
        return Err(ApiError::new(
            "MEMORY_DOWNLOAD_ERROR",
            format!("不支持的下载地址：{url}"),
        ));
    };
    let (host, path) = rest.split_once('/').ok_or_else(|| {
        ApiError::new("MEMORY_DOWNLOAD_ERROR", format!("下载地址缺少路径：{url}"))
    })?;
    let object = format!("/{path}");
    let agent = wide("StellaJot/0.1");
    let host_w = wide(host);
    let verb = wide("GET");
    let object_w = wide(&object);
    let null_pwstr: *const u16 = std::ptr::null();

    let session_ptr = unsafe {
        WinHttpOpen(
            agent.as_ptr(),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            null_pwstr,
            null_pwstr,
            0,
        )
    };
    let session_raw = if session_ptr.is_null() {
        unsafe {
            WinHttpOpen(
                agent.as_ptr(),
                WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
                null_pwstr,
                null_pwstr,
                0,
            )
        }
    } else {
        session_ptr
    };
    if session_raw.is_null() {
        return Err(ApiError::new(
            "MEMORY_DOWNLOAD_ERROR",
            "无法初始化 Windows WinHTTP 会话",
        ));
    }
    let session = Handle(session_raw);
    let port: u16 = if secure { 443 } else { 80 };
    let connect_ptr = unsafe { WinHttpConnect(session.0, host_w.as_ptr(), port, 0) };
    if connect_ptr.is_null() {
        return Err(ApiError::new(
            "MEMORY_DOWNLOAD_ERROR",
            format!("无法连接下载主机：{host}"),
        ));
    }
    let connect = Handle(connect_ptr);
    let flags = if secure { WINHTTP_FLAG_SECURE } else { 0 };
    let request_ptr = unsafe {
        WinHttpOpenRequest(
            connect.0,
            verb.as_ptr(),
            object_w.as_ptr(),
            null_pwstr,
            null_pwstr,
            std::ptr::null(),
            flags,
        )
    };
    if request_ptr.is_null() {
        return Err(ApiError::new(
            "MEMORY_DOWNLOAD_ERROR",
            format!("无法创建下载请求：{url}"),
        ));
    }
    let request = Handle(request_ptr);
    let sent = unsafe {
        WinHttpSendRequest(
            request.0,
            null_pwstr,
            0,
            std::ptr::null(),
            0,
            0,
            0,
        )
    };
    if sent == 0 {
        return Err(ApiError::new(
            "MEMORY_DOWNLOAD_ERROR",
            format!("发送下载请求失败：{url}"),
        ));
    }
    let received = unsafe { WinHttpReceiveResponse(request.0, std::ptr::null_mut()) };
    if received == 0 {
        return Err(ApiError::new(
            "MEMORY_DOWNLOAD_ERROR",
            format!("读取下载响应失败：{url}"),
        ));
    }
    let mut status: u32 = 0;
    let mut status_size = std::mem::size_of::<u32>() as u32;
    let status_ok = unsafe {
        WinHttpQueryHeaders(
            request.0,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            null_pwstr,
            &mut status as *mut u32 as *mut c_void,
            &mut status_size,
            std::ptr::null_mut(),
        )
    };
    if status_ok == 0 || status != 200 {
        return Err(ApiError::new(
            "MEMORY_DOWNLOAD_ERROR",
            format!("模型下载失败：HTTP {status}（{url}）"),
        ));
    }

    let mut file = std::fs::File::create(dest)?;
    let mut buffer = vec![0u8; 64 * 1024];
    let mut total: u64 = 0;
    loop {
        let mut available: u32 = 0;
        let queried = unsafe { WinHttpQueryDataAvailable(request.0, &mut available) };
        if queried == 0 {
            return Err(ApiError::new(
                "MEMORY_DOWNLOAD_ERROR",
                format!("读取下载数据长度失败：{url}"),
            ));
        }
        if available == 0 {
            break;
        }
        let to_read = available.min(buffer.len() as u32);
        let mut read: u32 = 0;
        let ok = unsafe {
            WinHttpReadData(
                request.0,
                buffer.as_mut_ptr() as *mut c_void,
                to_read,
                &mut read,
            )
        };
        if ok == 0 {
            return Err(ApiError::new(
                "MEMORY_DOWNLOAD_ERROR",
                format!("读取下载数据失败：{url}"),
            ));
        }
        if read == 0 {
            break;
        }
        use std::io::Write;
        file.write_all(&buffer[..read as usize])?;
        total += read as u64;
        if total > MAX_DOWNLOAD_BYTES {
            return Err(ApiError::new(
                "MEMORY_DOWNLOAD_ERROR",
                "下载文件超过大小上限，已中止",
            ));
        }
    }
    use std::io::Write;
    file.flush()?;
    if total == 0 {
        return Err(ApiError::new(
            "MEMORY_DOWNLOAD_ERROR",
            format!("下载内容为空：{url}"),
        ));
    }
    Ok(())
}

#[cfg(not(all(windows, feature = "win-http")))]
fn download_url_to_file(_url: &str, _dest: &Path) -> Result<()> {
    Err(ApiError::new(
        "MEMORY_DOWNLOAD_ERROR",
        "当前平台暂不支持应用内模型下载，请使用离线导入。",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pack_root_uses_data_dir_when_no_override() {
        // 该测试不设置环境变量，避免影响并行测试。
        if std::env::var("STELLAJOT_MEMORY_PACK_DIR").is_ok() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            pack_root(dir.path()),
            dir.path().join("memory-pack").join("bge-small-zh-v1.5")
        );
        assert!(!pack_installed(dir.path()));
        assert!(read_pack_info(dir.path()).is_none());
    }

    #[test]
    fn import_rejects_missing_files_without_touching_existing_pack() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing-pack");
        let error = import_pack(dir.path(), &missing, None).unwrap_err();
        assert_eq!(error.code, "VALIDATION_ERROR");
        assert!(!dir.path().join("memory-pack").join("bge-small-zh-v1.5").exists());
        // 不存在的目录或缺少 vocab 的目录都不产生暂存残留。
        let incomplete = dir.path().join("incomplete");
        std::fs::create_dir_all(&incomplete).unwrap();
        std::fs::write(incomplete.join(PACK_MODEL_FILE), b"not-a-model").unwrap();
        let error = import_pack(dir.path(), &incomplete, None).unwrap_err();
        assert_eq!(error.code, "VALIDATION_ERROR");
        let parent = dir.path().join("memory-pack");
        if parent.is_dir() {
            let leftovers: Vec<_> = std::fs::read_dir(&parent)
                .unwrap()
                .map(|entry| entry.unwrap().file_name())
                .collect();
            assert!(leftovers.is_empty(), "暂存目录应被清理：{leftovers:?}");
        }
    }

    #[test]
    fn download_rejects_unknown_mirror_without_network() {
        let dir = tempfile::tempdir().unwrap();
        let error = download_pack(dir.path(), "unknown-mirror", None).unwrap_err();
        assert_eq!(error.code, "VALIDATION_ERROR");
        assert!(!dir.path().join("memory-pack").join("bge-small-zh-v1.5").exists());
    }

    #[test]
    fn mirror_bases_are_fixed_to_expected_repositories() {
        assert_eq!(mirror_base("hf-mirror").unwrap().1, HF_MIRROR_BASE);
        assert_eq!(mirror_base("huggingface").unwrap().1, HUGGINGFACE_BASE);
        assert_eq!(
            HF_MIRROR_BASE,
            "https://hf-mirror.com/Xenova/bge-small-zh-v1.5/resolve/main/"
        );
        assert_eq!(
            HUGGINGFACE_BASE,
            "https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/main/"
        );
    }
}
