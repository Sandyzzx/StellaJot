//! v0.2.2：GitHub Releases 便携版自动更新（路线一）。
//!
//! - 清单与签名仅通过 WinHTTP 获取（不走 GitHub API，避免限流），支持 HTTPS 重定向并拒绝协议降级；
//! - `latest.json.sig` 为 64 字节 Ed25519 签名的 128 位小写十六进制文本，使用内置公钥严格验签；
//! - 本地 OCR / 记忆增强清单哈希与远端一致且存在 `core` 包时选增量主程序包，否则选完整包；
//! - 下载后校验字节数与 SHA-256，再以受限 ZIP 读取器安全解压到 `<data_dir>/.updater/staging-<version>/`；
//! - 替换由独立 PowerShell 脚本完成：备份到 `.updater/rollback-<version>/`，异常自动回滚并重启旧版，
//!   全程不触碰用户 `data/` 目录内容。

use std::collections::HashSet;
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use ed25519_dalek::{Signature, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::app_version;
use crate::error::{ApiError, Result};
use crate::storage::zip_archive::ZipReader;

pub const UPDATER_AUTO_CHECK_KEY: &str = "updater.auto_check";
pub const UPDATER_MIRROR_PREFIX_KEY: &str = "updater.mirror_prefix";
pub const UPDATER_SOURCE_KEY: &str = "updater.source";
pub const RELEASE_PAGE_URL: &str = "https://github.com/Sandyzzx/StellaJot/releases/latest";
pub const MANIFEST_URL: &str =
    "https://github.com/Sandyzzx/StellaJot/releases/latest/download/latest.json";
pub const SIGNATURE_URL: &str =
    "https://github.com/Sandyzzx/StellaJot/releases/latest/download/latest.json.sig";
/// AtomGit 国内镜像公开仓地址（与 GitHub 共享同一内置 Ed25519 公钥严格验签；使用匿名可达的 raw.atomgit.com 直链）。
pub const ATOMGIT_RELEASE_PAGE_URL: &str = "https://atomgit.com/sandyzzx/StellaJot/releases";
pub const ATOMGIT_MANIFEST_URL: &str =
    "https://raw.atomgit.com/sandyzzx/StellaJot/raw/updater-mirror/latest-cn.json";
pub const ATOMGIT_SIGNATURE_URL: &str =
    "https://raw.atomgit.com/sandyzzx/StellaJot/raw/updater-mirror/latest-cn.json.sig";
/// 内置 Ed25519 公钥（32 字节 raw hex），仅用于校验更新清单签名。
pub const UPDATER_PUBLIC_KEY_HEX: &str =
    "4e31b228fce788d8058c4dfa75182925cf275183ed01aedecc6834a8291e1be1";

const MAX_MANIFEST_BYTES: usize = 1024 * 1024;
const MAX_SIGNATURE_BYTES: u64 = 4096;
const MAX_DOWNLOAD_BYTES: u64 = 512 * 1024 * 1024;
const MAX_REDIRECTS: usize = 10;
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(100);

// ---------------------------------------------------------------- 清单与状态类型

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAsset {
    pub url: String,
    pub sha256: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateManifest {
    pub version: String,
    pub published_at: String,
    pub notes: String,
    pub ocr_manifest_sha256: String,
    pub memory_manifest_sha256: String,
    pub full: UpdateAsset,
    pub core: Option<UpdateAsset>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterStatus {
    /// idle | checking | up_to_date | available | downloading | ready | error | applying
    pub phase: String,
    pub current_version: String,
    pub available: bool,
    pub version: Option<String>,
    pub published_at: Option<String>,
    pub notes: Option<String>,
    /// core | full
    pub package_kind: Option<String>,
    pub package_bytes: Option<u64>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub ready: bool,
    pub dev_build: bool,
    pub install_dir_writable: bool,
    pub can_apply: bool,
    pub message: Option<String>,
    pub release_url: String,
    /// 本次检查实际命中的更新源（`atomgit` | `github` | `custom`）。
    #[serde(default)]
    pub active_source: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateSource {
    /// 自动：国内优先（AtomGit → GitHub 回退；若用户配置了自定义镜像前缀则最先尝试自定义）。
    Auto,
    AtomGit,
    GitHub,
    Custom,
}

impl UpdateSource {
    pub fn as_str(self) -> &'static str {
        match self {
            UpdateSource::Auto => "auto",
            UpdateSource::AtomGit => "atomgit",
            UpdateSource::GitHub => "github",
            UpdateSource::Custom => "custom",
        }
    }
}

pub fn parse_update_source(raw: Option<&str>) -> UpdateSource {
    match raw.map(str::trim).unwrap_or_default().to_ascii_lowercase().as_str() {
        "atomgit" => UpdateSource::AtomGit,
        "github" => UpdateSource::GitHub,
        "custom" => UpdateSource::Custom,
        _ => UpdateSource::Auto,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestEndpoint {
    pub source_id: &'static str,
    pub manifest_url: String,
    pub signature_url: String,
    pub release_page_url: &'static str,
    pub use_mirror_for_asset: bool,
}

/// 根据用户选择的更新源与可选自定义前缀，生成有序的候选清单端点列表。
pub fn resolve_check_candidates(
    source: UpdateSource,
    mirror_prefix: Option<&str>,
) -> Result<Vec<ManifestEndpoint>> {
    let custom_prefix = match mirror_prefix {
        Some(raw) => validate_mirror_prefix(raw)?,
        None => None,
    };
    let atomgit_ep = ManifestEndpoint {
        source_id: "atomgit",
        manifest_url: ATOMGIT_MANIFEST_URL.to_string(),
        signature_url: ATOMGIT_SIGNATURE_URL.to_string(),
        release_page_url: ATOMGIT_RELEASE_PAGE_URL,
        use_mirror_for_asset: false,
    };
    let github_ep = ManifestEndpoint {
        source_id: "github",
        manifest_url: MANIFEST_URL.to_string(),
        signature_url: SIGNATURE_URL.to_string(),
        release_page_url: RELEASE_PAGE_URL,
        use_mirror_for_asset: false,
    };
    match source {
        UpdateSource::AtomGit => Ok(vec![atomgit_ep]),
        UpdateSource::GitHub => Ok(vec![github_ep]),
        UpdateSource::Custom => {
            if let Some(prefix) = custom_prefix.as_deref() {
                Ok(vec![ManifestEndpoint {
                    source_id: "custom",
                    manifest_url: apply_mirror(Some(prefix), MANIFEST_URL)?,
                    signature_url: apply_mirror(Some(prefix), SIGNATURE_URL)?,
                    release_page_url: RELEASE_PAGE_URL,
                    use_mirror_for_asset: true,
                }])
            } else {
                Ok(vec![github_ep])
            }
        }
        UpdateSource::Auto => {
            let mut list = Vec::with_capacity(3);
            if let Some(prefix) = custom_prefix.as_deref() {
                list.push(ManifestEndpoint {
                    source_id: "custom",
                    manifest_url: apply_mirror(Some(prefix), MANIFEST_URL)?,
                    signature_url: apply_mirror(Some(prefix), SIGNATURE_URL)?,
                    release_page_url: RELEASE_PAGE_URL,
                    use_mirror_for_asset: true,
                });
            }
            list.push(atomgit_ep);
            list.push(github_ep);
            Ok(list)
        }
    }
}

/// 决定下载更新包的最终 HTTPS 地址：仅当清单来自自定义镜像前缀源时才拼接自定义前缀，
/// 避免把 GitHub 反代前缀错误拼接到 AtomGit 国内直链上。
pub fn resolve_download_url(
    active_source: Option<&str>,
    mirror_prefix: Option<&str>,
    asset_url: &str,
) -> Result<String> {
    if active_source == Some("custom") {
        apply_mirror(mirror_prefix, asset_url)
    } else {
        apply_mirror(None, asset_url)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PackageKind {
    Core,
    Full,
}

impl PackageKind {
    pub fn as_str(self) -> &'static str {
        match self {
            PackageKind::Core => "core",
            PackageKind::Full => "full",
        }
    }
}

struct UpdaterInner {
    status: UpdaterStatus,
    manifest: Option<UpdateManifest>,
    selected_kind: Option<PackageKind>,
    selected_asset: Option<UpdateAsset>,
    active_use_mirror: bool,
    staging_dir: Option<PathBuf>,
    download_in_progress: bool,
}

/// 已通过检查与验签的待安装替换方案（供替换脚本生成与测试使用）。
#[derive(Debug, Clone)]
pub struct ApplyPlan {
    pub version: String,
    pub kind: PackageKind,
    pub staging_dir: PathBuf,
    pub install_dir: PathBuf,
    pub data_dir: PathBuf,
    pub exe_path: PathBuf,
}

pub struct UpdaterService {
    data_dir: PathBuf,
    inner: Mutex<UpdaterInner>,
    cancel: Arc<AtomicBool>,
}

// ---------------------------------------------------------------- 版本与清单校验

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct SemVer {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
}

pub fn parse_semver(raw: &str) -> Option<SemVer> {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        return None;
    }
    let mut parts = raw.split('.');
    let major = parts.next()?;
    let minor = parts.next()?;
    let patch = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    if major.is_empty() || minor.is_empty() || patch.is_empty() {
        return None;
    }
    // 严格 X.Y.Z：不允许前导零（0 除外）与符号/后缀。
    for part in [major, minor, patch] {
        if part.len() > 1 && part.starts_with('0') {
            return None;
        }
    }
    Some(SemVer {
        major: major.parse().ok()?,
        minor: minor.parse().ok()?,
        patch: patch.parse().ok()?,
    })
}

pub fn is_newer_version(latest: &str, current: &str) -> Result<bool> {
    let latest_ver = parse_semver(latest)
        .ok_or_else(|| ApiError::new("UPDATER_MANIFEST_INVALID", format!("最新版本号格式无效：{latest}")))?;
    let current_ver = parse_semver(current)
        .ok_or_else(|| ApiError::internal(format!("当前版本号格式无效：{current}")))?;
    Ok(latest_ver > current_ver)
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn validate_asset(asset: &UpdateAsset, field: &str) -> Result<()> {
    if !asset.url.starts_with("https://") || asset.url.len() > 4096 {
        return Err(ApiError::new(
            "UPDATER_MANIFEST_INVALID",
            format!("更新清单的 {field} 下载地址必须为 HTTPS"),
        ));
    }
    if !is_sha256_hex(&asset.sha256) {
        return Err(ApiError::new(
            "UPDATER_MANIFEST_INVALID",
            format!("更新清单的 {field} SHA-256 格式无效"),
        ));
    }
    if asset.bytes == 0 || asset.bytes > MAX_DOWNLOAD_BYTES {
        return Err(ApiError::new(
            "UPDATER_MANIFEST_INVALID",
            format!("更新清单的 {field} 大小超出允许范围"),
        ));
    }
    Ok(())
}

pub fn validate_manifest(manifest: &UpdateManifest) -> Result<()> {
    if parse_semver(&manifest.version).is_none() {
        return Err(ApiError::new(
            "UPDATER_MANIFEST_INVALID",
            format!("更新清单版本号格式无效：{}", manifest.version),
        ));
    }
    if !is_sha256_hex(&manifest.ocr_manifest_sha256)
        || !is_sha256_hex(&manifest.memory_manifest_sha256)
    {
        return Err(ApiError::new(
            "UPDATER_MANIFEST_INVALID",
            "更新清单的本地清单哈希格式无效",
        ));
    }
    validate_asset(&manifest.full, "full")?;
    if let Some(core) = &manifest.core {
        validate_asset(core, "core")?;
    }
    Ok(())
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

fn hex_decode_exact<const N: usize>(hex: &str) -> Option<[u8; N]> {
    if hex.len() != N * 2 {
        return None;
    }
    let bytes = hex.as_bytes();
    let mut out = [0u8; N];
    for (index, chunk) in bytes.chunks_exact(2).enumerate() {
        let high = (chunk[0] as char).to_digit(16)?;
        let low = (chunk[1] as char).to_digit(16)?;
        out[index] = ((high << 4) | low) as u8;
    }
    Some(out)
}

fn signature_invalid_error() -> ApiError {
    ApiError::new(
        "UPDATER_SIGNATURE_INVALID",
        "更新清单签名校验失败，已拒绝本次更新",
    )
}

/// 使用指定公钥验证 `latest.json` 原始字节的 Ed25519 严格签名。
pub fn verify_manifest_signature_with_key(
    public_key_hex: &str,
    manifest_bytes: &[u8],
    signature_text: &str,
) -> Result<()> {
    let key_bytes = hex_decode_exact::<32>(public_key_hex).ok_or_else(signature_invalid_error)?;
    let verifying_key =
        VerifyingKey::from_bytes(&key_bytes).map_err(|_| signature_invalid_error())?;
    let trimmed = signature_text.trim();
    // 仅接受 128 位小写十六进制文本。
    if trimmed.len() != 128
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(signature_invalid_error());
    }
    let sig_bytes =
        hex_decode_exact::<64>(trimmed).ok_or_else(signature_invalid_error)?;
    let signature = Signature::from_bytes(&sig_bytes);
    verifying_key
        .verify_strict(manifest_bytes, &signature)
        .map_err(|_| signature_invalid_error())
}

/// 使用内置公钥验证更新清单签名。
pub fn verify_manifest_signature(manifest_bytes: &[u8], signature_text: &str) -> Result<()> {
    verify_manifest_signature_with_key(UPDATER_PUBLIC_KEY_HEX, manifest_bytes, signature_text)
}

// ---------------------------------------------------------------- 镜像前缀与本地清单哈希

/// 校验并规范化可选的下载加速镜像前缀：仅允许 `https://`，禁止协议降级与空白字符。
pub fn validate_mirror_prefix(raw: &str) -> Result<Option<String>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if !trimmed.starts_with("https://")
        || trimmed.len() > 512
        || trimmed
            .bytes()
            .any(|b| b.is_ascii_whitespace() || b.is_ascii_control())
    {
        return Err(ApiError::validation(
            "下载加速镜像必须以 https:// 开头，且不能包含空白或控制字符",
        ));
    }
    let rest = &trimmed["https://".len()..];
    let host = rest
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    if host.is_empty() {
        return Err(ApiError::validation("下载加速镜像缺少有效主机名"));
    }
    Ok(Some(trimmed.to_string()))
}

/// 将镜像前缀拼在 HTTPS 资源地址前；空前缀保持官方地址。
pub fn apply_mirror(prefix: Option<&str>, url: &str) -> Result<String> {
    if !url.starts_with("https://") {
        return Err(ApiError::validation("更新资源地址必须为 HTTPS"));
    }
    if let Some(raw) = prefix {
        if let Some(validated) = validate_mirror_prefix(raw)? {
            return Ok(format!("{validated}{url}"));
        }
    }
    Ok(url.to_string())
}

fn script_manifest_sha256(path: &Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    if bytes.is_empty() {
        return None;
    }
    Some(hex_encode(&Sha256::digest(&bytes)))
}

fn find_memory_pack_meta(install_dir: &Path) -> Option<PathBuf> {
    let root = install_dir.join("memory-pack");
    let direct = root.join("bge-small-zh-v1.5").join("pack_meta.json");
    if direct.is_file() {
        return Some(direct);
    }
    let flat = root.join("pack_meta.json");
    if flat.is_file() {
        return Some(flat);
    }
    // 兼容同级目录结构：memory-pack/<任意单级目录>/pack_meta.json（如随包资源版本变化）。
    let entries = std::fs::read_dir(&root).ok()?;
    let mut candidates: Vec<PathBuf> = entries
        .flatten()
        .filter(|entry| {
            entry
                .file_type()
                .map(|kind| kind.is_dir())
                .unwrap_or(false)
        })
        .map(|entry| entry.path().join("pack_meta.json"))
        .filter(|path| path.is_file())
        .collect();
    candidates.sort();
    candidates.into_iter().next()
}

/// 计算本地程序目录中的 OCR 清单与记忆增强清单 SHA-256（与 `generate-updater-manifest.mjs` 同口径）。
pub fn local_manifest_hashes(install_dir: &Path) -> (Option<String>, Option<String>) {
    let ocr = install_dir
        .join("ocr")
        .join("models")
        .join("manifest.json");
    let ocr_hash = script_manifest_sha256(&ocr);
    let memory_hash = find_memory_pack_meta(install_dir)
        .and_then(|path| script_manifest_sha256(&path));
    (ocr_hash, memory_hash)
}

/// 仅当两个本地清单哈希均非空且与清单完全一致，并且清单包含 `core` 包时选增量包，否则选完整包。
pub fn select_package_kind(
    local_ocr_sha256: Option<&str>,
    local_memory_sha256: Option<&str>,
    manifest: &UpdateManifest,
) -> PackageKind {
    let both_match = matches!(
        (local_ocr_sha256, local_memory_sha256),
        (Some(ocr), Some(memory))
            if !ocr.trim().is_empty()
                && !memory.trim().is_empty()
                && ocr.trim().eq_ignore_ascii_case(manifest.ocr_manifest_sha256.trim())
                && memory.trim().eq_ignore_ascii_case(manifest.memory_manifest_sha256.trim())
    );
    if both_match && manifest.core.is_some() {
        PackageKind::Core
    } else {
        PackageKind::Full
    }
}

// ---------------------------------------------------------------- 环境守卫与启动清理

fn current_exe_dir() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(Path::to_path_buf))
}

pub fn is_dev_build() -> bool {
    cfg!(debug_assertions) || app_version::current().dirty
}

/// 在程序目录创建并删除临时探针文件以确认可写（不触发 UAC）。
pub fn probe_writable(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    let probe = dir.join(format!(
        ".stellajot-write-probe-{}",
        uuid::Uuid::new_v4()
    ));
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(mut file) => {
            let write_ok = file.write_all(b"ok").is_ok();
            drop(file);
            let _ = std::fs::remove_file(&probe);
            write_ok
        }
        Err(_) => false,
    }
}

pub fn ensure_apply_environment(dev_build: bool, install_dir_writable: bool) -> Result<()> {
    if dev_build {
        return Err(ApiError::new(
            "UPDATER_ENV_BLOCKED",
            "当前为开发版或工作区不干净，无法自动替换；请前往 GitHub Releases 页面手动下载并覆盖。",
        ));
    }
    if !install_dir_writable {
        return Err(ApiError::new(
            "UPDATER_ENV_BLOCKED",
            "程序目录不可写，无法自动替换；请前往 GitHub Releases 页面手动下载并覆盖。",
        ));
    }
    Ok(())
}

/// 应用正常启动时静默清理 `.updater/` 下的历史残留 staging-* / rollback-* / download-*。
pub fn cleanup_stale_workdirs(data_dir: &Path) -> usize {
    let updater_dir = data_dir.join(".updater");
    let Ok(entries) = std::fs::read_dir(&updater_dir) else {
        return 0;
    };
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let name = file_name.to_string_lossy();
        if !(name.starts_with("staging-")
            || name.starts_with("rollback-")
            || name.starts_with("download-"))
        {
            continue;
        }
        let path = entry.path();
        let is_dir = entry
            .file_type()
            .map(|kind| kind.is_dir())
            .unwrap_or(false);
        let result = if is_dir {
            std::fs::remove_dir_all(&path)
        } else {
            std::fs::remove_file(&path)
        };
        if result.is_ok() {
            removed += 1;
        }
    }
    removed
}

// ---------------------------------------------------------------- 下载校验与安全解压

fn updater_extract_error(message: impl Into<String>) -> ApiError {
    ApiError::new("UPDATER_EXTRACT_ERROR", message)
}

fn validate_update_entry_name(name: &str) -> Result<()> {
    if name.is_empty()
        || name.len() > 1024
        || name.contains('\\')
        || name.contains('\0')
        || name.starts_with('/')
    {
        return Err(updater_extract_error(format!("更新包包含非法路径：{name}")));
    }
    if name.len() >= 2 && name.as_bytes()[1] == b':' {
        return Err(updater_extract_error(format!("更新包包含盘符路径：{name}")));
    }
    let mut first = true;
    for segment in name.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(updater_extract_error(format!("更新包包含越界路径：{name}")));
        }
        if segment.contains(':') || segment.chars().any(|ch| ch.is_control()) {
            return Err(updater_extract_error(format!("更新包包含非法路径：{name}")));
        }
        if first && segment.eq_ignore_ascii_case("data") {
            return Err(updater_extract_error("更新包不得包含 data 目录内容，已拒绝安装"));
        }
        first = false;
    }
    Ok(())
}

fn safe_staging_dest(staging: &Path, name: &str) -> Result<PathBuf> {
    validate_update_entry_name(name)?;
    let mut dest = staging.to_path_buf();
    for segment in name.split('/') {
        dest.push(segment);
    }
    if !dest.starts_with(staging) {
        return Err(updater_extract_error(format!("更新包路径越界：{name}")));
    }
    Ok(dest)
}

/// 使用受限 `ZipReader` 解压更新包到暂存目录，并校验必需文件存在。
pub fn extract_update_zip(zip_path: &Path, staging: &Path, kind: PackageKind) -> Result<()> {
    let file = File::open(zip_path)
        .map_err(|error| updater_extract_error(format!("无法打开更新包：{error}")))?;
    let mut zip = ZipReader::open_compat_separators(file)
        .map_err(|error| updater_extract_error(format!("更新包 ZIP 校验失败：{}", error.message)))?;
    let names: Vec<String> = zip.entry_names().to_vec();
    if names.is_empty() {
        return Err(updater_extract_error("更新包为空，已拒绝安装"));
    }
    let mut seen = HashSet::new();
    for name in &names {
        validate_update_entry_name(name)?;
        if !seen.insert(name.clone()) {
            return Err(updater_extract_error(format!("更新包存在重复条目：{name}")));
        }
        let dest = safe_staging_dest(staging, name)?;
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|error| updater_extract_error(format!("创建暂存目录失败：{error}")))?;
        }
        zip.extract_entry_to(name, &dest).map_err(|error| {
            updater_extract_error(format!("解压更新包条目失败：{name}（{}）", error.message))
        })?;
    }
    let required: &[&str] = match kind {
        PackageKind::Core => &["stellajot.exe", "version.json"],
        PackageKind::Full => &[
            "stellajot.exe",
            "version.json",
            "ocr/stellajot-ocr.exe",
        ],
    };
    for relative in required {
        if !staging.join(relative).is_file() {
            return Err(updater_extract_error(format!(
                "更新包缺少必要文件：{relative}"
            )));
        }
    }
    Ok(())
}

fn file_size_and_sha256(path: &Path) -> std::io::Result<(u64, String)> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    let mut total: u64 = 0;
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        total = total
            .checked_add(read as u64)
            .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidData, "文件体积溢出"))?;
        hasher.update(&buffer[..read]);
    }
    Ok((total, hex_encode(&hasher.finalize())))
}

/// 校验已下载文件字节数与 SHA-256 与清单完全一致。
pub fn verify_downloaded_file(path: &Path, expected_bytes: u64, expected_sha256: &str) -> Result<()> {
    let (actual_bytes, actual_sha256) = file_size_and_sha256(path).map_err(|error| {
        ApiError::new(
            "UPDATER_VERIFY_ERROR",
            format!("读取更新包校验信息失败：{error}"),
        )
    })?;
    if actual_bytes != expected_bytes {
        return Err(ApiError::new(
            "UPDATER_VERIFY_ERROR",
            format!(
                "更新包大小校验失败（预期 {expected_bytes} 字节，实际 {actual_bytes} 字节），已拒绝安装"
            ),
        ));
    }
    if !actual_sha256.eq_ignore_ascii_case(expected_sha256) {
        return Err(ApiError::new(
            "UPDATER_VERIFY_ERROR",
            "更新包 SHA-256 校验失败，已拒绝安装",
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------- 替换脚本

fn ps_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

fn ps_path(path: &Path) -> String {
    ps_quote(&path.to_string_lossy())
}

/// 生成独立替换 PowerShell 脚本（UTF-8 BOM 由写入方负责）。
/// 仅备份/替换 `stellajot.exe`、`version.json` 及 full 模式下的 `ocr/`、`memory-pack/`；
/// 备份目录固定在 `<data_dir>/.updater/rollback-<version>/`，绝不触碰用户 `data/` 内容。
pub fn build_replace_script(plan: &ApplyPlan, old_pid: u32) -> String {
    let full_mode = matches!(plan.kind, PackageKind::Full);
    let staging = ps_path(&plan.staging_dir);
    let install_dir = ps_path(&plan.install_dir);
    let exe = ps_path(&plan.exe_path);
    let rollback_root = ps_path(
        &plan
            .data_dir
            .join(".updater")
            .join(format!("rollback-{}", plan.version)),
    );
    let items = if full_mode {
        "@('stellajot.exe','version.json','ocr','memory-pack')"
    } else {
        "@('stellajot.exe','version.json')"
    };
    let optional_items = if full_mode {
        "@('voice-pack')"
    } else {
        "@()"
    };
    format!(
        r#"$ErrorActionPreference = 'Stop'
$oldPid = {old_pid}
$staging = {staging}
$installDir = {install_dir}
$rollbackRoot = {rollback_root}
$exe = {exe}
$fullMode = ${full_mode}
$scriptPath = $MyInvocation.MyCommand.Path
$items = {items}
$optionalItems = {optional_items}

# Wait for the old process to exit (max 15 seconds).
$deadline = (Get-Date).AddSeconds(15)
while ((Get-Date) -lt $deadline) {{
    if ($null -eq (Get-Process -Id $oldPid -ErrorAction SilentlyContinue)) {{ break }}
    Start-Sleep -Milliseconds 150
}}
if ($null -ne (Get-Process -Id $oldPid -ErrorAction SilentlyContinue)) {{
    if (Test-Path -LiteralPath $scriptPath) {{ Remove-Item -LiteralPath $scriptPath -Force -ErrorAction SilentlyContinue }}
    exit 1
}}
$backupDone = $false

try {{
    if (Test-Path -LiteralPath $rollbackRoot) {{
        Remove-Item -LiteralPath $rollbackRoot -Recurse -Force -ErrorAction Stop
    }}
    New-Item -ItemType Directory -Path $rollbackRoot -Force | Out-Null
    foreach ($name in ($items + $optionalItems)) {{
        $src = Join-Path $installDir $name
        $dst = Join-Path $rollbackRoot $name
        if (Test-Path -LiteralPath $src) {{
            Copy-Item -LiteralPath $src -Destination $dst -Recurse -Force -ErrorAction Stop
        }}
    }}
    $backupDone = $true
    foreach ($name in $items) {{
        $from = Join-Path $staging $name
        if (-not (Test-Path -LiteralPath $from)) {{
            throw ("Missing staged item: " + $name)
        }}
        $to = Join-Path $installDir $name
        if (Test-Path -LiteralPath $to) {{
            Remove-Item -LiteralPath $to -Recurse -Force -ErrorAction Stop
        }}
        Copy-Item -LiteralPath $from -Destination $to -Recurse -Force -ErrorAction Stop
    }}
    foreach ($name in $optionalItems) {{
        $from = Join-Path $staging $name
        if (Test-Path -LiteralPath $from) {{
            $to = Join-Path $installDir $name
            if (Test-Path -LiteralPath $to) {{
                Remove-Item -LiteralPath $to -Recurse -Force -ErrorAction Stop
            }}
            Copy-Item -LiteralPath $from -Destination $to -Recurse -Force -ErrorAction Stop
        }}
    }}
    if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {{
        throw 'New executable missing after install'
    }}
    Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
    Start-Process -FilePath $exe -WorkingDirectory $installDir
}}
catch {{
    try {{
        if ($backupDone) {{
            foreach ($name in $items) {{
                $target = Join-Path $installDir $name
                if (Test-Path -LiteralPath $target) {{
                    Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction SilentlyContinue
                }}
                $bak = Join-Path $rollbackRoot $name
                if (Test-Path -LiteralPath $bak) {{
                    Copy-Item -LiteralPath $bak -Destination $target -Recurse -Force -ErrorAction SilentlyContinue
                }}
            }}
        }}
        if (Test-Path -LiteralPath $exe -PathType Leaf) {{
            Start-Process -FilePath $exe -WorkingDirectory $installDir
        }}
    }} catch {{ }}
    if (Test-Path -LiteralPath $scriptPath) {{ Remove-Item -LiteralPath $scriptPath -Force -ErrorAction SilentlyContinue }}
    exit 1
}}
if (Test-Path -LiteralPath $scriptPath) {{ Remove-Item -LiteralPath $scriptPath -Force -ErrorAction SilentlyContinue }}
"#,
        old_pid = old_pid,
        staging = staging,
        install_dir = install_dir,
        rollback_root = rollback_root,
        exe = exe,
        full_mode = if full_mode { "true" } else { "false" },
        items = items,
    )
}

/// 在 `%TEMP%` 写入 UTF-8 BOM 脚本并以隐藏窗口独立拉起 PowerShell。
pub fn launch_replace_script(plan: &ApplyPlan) -> Result<PathBuf> {
    let script = build_replace_script(plan, std::process::id());
    let script_path = std::env::temp_dir().join(format!(
        "stellajot-updater-{}.ps1",
        uuid::Uuid::new_v4()
    ));
    let mut bytes = Vec::with_capacity(script.len() + 3);
    // Windows PowerShell 5.1 需要 BOM 才能正确解析 UTF-8 中文路径。
    bytes.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    bytes.extend_from_slice(script.as_bytes());
    std::fs::write(&script_path, bytes).map_err(|error| {
        ApiError::internal(format!("写入更新替换脚本失败：{error}"))
    })?;

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        let mut command = Command::new("powershell.exe");
        command
            .arg("-NoProfile")
            .arg("-ExecutionPolicy")
            .arg("Bypass")
            .arg("-WindowStyle")
            .arg("Hidden")
            .arg("-File")
            .arg(&script_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
        if let Err(error) = command.spawn() {
            let _ = std::fs::remove_file(&script_path);
            return Err(ApiError::internal(format!(
                "启动更新替换脚本失败：{error}"
            )));
        }
    }
    #[cfg(not(windows))]
    {
        let _ = std::fs::remove_file(&script_path);
        return Err(ApiError::internal("当前平台不支持自动更新替换"));
    }
    Ok(script_path)
}

// ---------------------------------------------------------------- HTTPS 下载（WinHTTP + 手动重定向）

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UrlParts {
    pub host: String,
    pub port: u16,
    pub path: String,
}

pub fn parse_https_url(url: &str) -> Result<UrlParts> {
    let rest = url.strip_prefix("https://").ok_or_else(|| {
        ApiError::new(
            "UPDATER_DOWNLOAD_ERROR",
            "更新下载仅允许 HTTPS 地址，已拒绝不安全连接",
        )
    })?;
    let without_fragment = rest.split('#').next().unwrap_or(rest);
    let split_at = without_fragment
        .find(['/', '?'])
        .unwrap_or(without_fragment.len());
    let authority = &without_fragment[..split_at];
    let path_part = &without_fragment[split_at..];
    if authority.is_empty()
        || authority.contains('@')
        || authority
            .bytes()
            .any(|b| b.is_ascii_whitespace() || b.is_ascii_control())
    {
        return Err(ApiError::new(
            "UPDATER_DOWNLOAD_ERROR",
            format!("更新下载地址无效：{url}"),
        ));
    }
    let (host, port) = if authority.starts_with('[') {
        let close = authority.find(']').ok_or_else(|| {
            ApiError::new("UPDATER_DOWNLOAD_ERROR", format!("更新下载地址无效：{url}"))
        })?;
        let host = &authority[..=close];
        let tail = &authority[close + 1..];
        let port = if tail.is_empty() {
            443
        } else if let Some(raw_port) = tail.strip_prefix(':') {
            raw_port.parse::<u16>().map_err(|_| {
                ApiError::new("UPDATER_DOWNLOAD_ERROR", format!("更新下载端口无效：{url}"))
            })?
        } else {
            return Err(ApiError::new(
                "UPDATER_DOWNLOAD_ERROR",
                format!("更新下载地址无效：{url}"),
            ));
        };
        (host.to_string(), port)
    } else if let Some((host, raw_port)) = authority.rsplit_once(':') {
        if host.is_empty() || raw_port.is_empty() {
            return Err(ApiError::new(
                "UPDATER_DOWNLOAD_ERROR",
                format!("更新下载地址无效：{url}"),
            ));
        }
        let port = raw_port.parse::<u16>().map_err(|_| {
            ApiError::new("UPDATER_DOWNLOAD_ERROR", format!("更新下载端口无效：{url}"))
        })?;
        (host.to_string(), port)
    } else {
        (authority.to_string(), 443)
    };
    if host.is_empty() || port == 0 {
        return Err(ApiError::new(
            "UPDATER_DOWNLOAD_ERROR",
            format!("更新下载地址无效：{url}"),
        ));
    }
    let path = if path_part.is_empty() {
        "/".to_string()
    } else if path_part.starts_with('/') {
        path_part.to_string()
    } else {
        format!("/{path_part}")
    };
    Ok(UrlParts { host, port, path })
}

pub fn resolve_redirect(base_url: &str, location: &str) -> Result<String> {
    let location = location.trim();
    if location.is_empty() {
        return Err(ApiError::new(
            "UPDATER_DOWNLOAD_ERROR",
            "更新下载重定向缺少 Location 地址",
        ));
    }
    let lower = location.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("http:") {
        return Err(ApiError::new(
            "UPDATER_DOWNLOAD_ERROR",
            "更新下载被重定向到不安全的 HTTP 地址，已拒绝协议降级",
        ));
    }
    if location.starts_with("https://") {
        return Ok(location.to_string());
    }
    if location.contains("://") {
        return Err(ApiError::new(
            "UPDATER_DOWNLOAD_ERROR",
            "更新下载被重定向到不受支持的协议，已拒绝",
        ));
    }
    if location.starts_with("//") {
        return Ok(format!("https:{location}"));
    }
    let base = parse_https_url(base_url)?;
    let authority = if base.port == 443 {
        base.host.clone()
    } else {
        format!("{}:{}", base.host, base.port)
    };
    if location.starts_with('/') {
        return Ok(format!("https://{authority}{location}"));
    }
    let base_path = base.path.split('?').next().unwrap_or("/");
    let directory = match base_path.rfind('/') {
        Some(index) => &base_path[..=index],
        None => "/",
    };
    Ok(format!("https://{authority}{directory}{location}"))
}

fn check_cancel(cancel: Option<&AtomicBool>) -> Result<()> {
    if cancel
        .map(|flag| flag.load(Ordering::SeqCst))
        .unwrap_or(false)
    {
        return Err(ApiError::new("UPDATER_CANCELLED", "已取消下载"));
    }
    Ok(())
}

#[cfg(windows)]
mod winhttp_impl {
    use super::*;
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Networking::WinHttp::{
        WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest,
        WinHttpQueryDataAvailable, WinHttpQueryHeaders, WinHttpReadData, WinHttpReceiveResponse,
        WinHttpSendRequest, WinHttpSetOption, WinHttpSetTimeouts,
        WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
        WINHTTP_FLAG_SECURE, WINHTTP_OPTION_REDIRECT_POLICY, WINHTTP_OPTION_REDIRECT_POLICY_NEVER,
        WINHTTP_QUERY_CONTENT_LENGTH, WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_LOCATION,
        WINHTTP_QUERY_STATUS_CODE,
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

    fn download_error(message: impl Into<String>) -> ApiError {
        ApiError::new("UPDATER_DOWNLOAD_ERROR", message)
    }

    fn query_status_code(request: *mut c_void) -> Result<u32> {
        let mut status: u32 = 0;
        let mut size = std::mem::size_of::<u32>() as u32;
        let ok = unsafe {
            WinHttpQueryHeaders(
                request,
                WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                std::ptr::null(),
                &mut status as *mut u32 as *mut c_void,
                &mut size,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            return Err(download_error(format!(
                "读取更新响应状态失败：{}",
                std::io::Error::last_os_error()
            )));
        }
        Ok(status)
    }

    fn query_location(request: *mut c_void) -> Result<Option<String>> {
        let mut needed: u32 = 0;
        let first = unsafe {
            WinHttpQueryHeaders(
                request,
                WINHTTP_QUERY_LOCATION,
                std::ptr::null(),
                std::ptr::null_mut(),
                &mut needed,
                std::ptr::null_mut(),
            )
        };
        if first == 0 && needed == 0 {
            return Ok(None);
        }
        if needed == 0 {
            return Ok(None);
        }
        let mut buffer = vec![0u16; (needed as usize) / 2 + 1];
        let mut size = (buffer.len() * 2) as u32;
        let ok = unsafe {
            WinHttpQueryHeaders(
                request,
                WINHTTP_QUERY_LOCATION,
                std::ptr::null(),
                buffer.as_mut_ptr() as *mut c_void,
                &mut size,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            return Err(download_error(format!(
                "读取更新重定向地址失败：{}",
                std::io::Error::last_os_error()
            )));
        }
        let units = (size as usize) / 2;
        let text = String::from_utf16_lossy(&buffer[..units.min(buffer.len())])
            .trim_matches('\0')
            .to_string();
        if text.is_empty() {
            Ok(None)
        } else {
            Ok(Some(text))
        }
    }

    fn query_content_length(request: *mut c_void) -> Option<u64> {
        let mut needed: u32 = 0;
        let first = unsafe {
            WinHttpQueryHeaders(
                request,
                WINHTTP_QUERY_CONTENT_LENGTH,
                std::ptr::null(),
                std::ptr::null_mut(),
                &mut needed,
                std::ptr::null_mut(),
            )
        };
        if (first == 0 && needed == 0) || needed == 0 {
            return None;
        }
        let mut buffer = vec![0u16; (needed as usize) / 2 + 1];
        let mut size = (buffer.len() * 2) as u32;
        let ok = unsafe {
            WinHttpQueryHeaders(
                request,
                WINHTTP_QUERY_CONTENT_LENGTH,
                std::ptr::null(),
                buffer.as_mut_ptr() as *mut c_void,
                &mut size,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            return None;
        }
        let units = (size as usize) / 2;
        let text = String::from_utf16_lossy(&buffer[..units.min(buffer.len())])
            .trim_matches('\0')
            .trim()
            .to_string();
        text.parse::<u64>().ok().filter(|&n| n > 0)
    }

    pub(super) fn get(
        initial_url: &str,
        cancel: Option<&AtomicBool>,
        max_bytes: u64,
        progress: &mut dyn FnMut(u64),
        on_chunk: &mut dyn FnMut(&[u8]) -> Result<()>,
    ) -> Result<()> {
        let mut adapter = |downloaded: u64, _total: Option<u64>| progress(downloaded);
        get_with_total(initial_url, cancel, max_bytes, &mut adapter, on_chunk)
    }

    pub(super) fn get_with_total(
        initial_url: &str,
        cancel: Option<&AtomicBool>,
        max_bytes: u64,
        progress: &mut dyn FnMut(u64, Option<u64>),
        on_chunk: &mut dyn FnMut(&[u8]) -> Result<()>,
    ) -> Result<()> {
        let mut current = initial_url.trim().to_string();
        for attempt in 0..=MAX_REDIRECTS {
            check_cancel(cancel)?;
            let parsed = parse_https_url(&current)?;
            let agent = wide("StellaJot-Updater/1.0");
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
                return Err(download_error("无法初始化 Windows WinHTTP 会话"));
            }
            let session = Handle(session_raw);
            unsafe {
                WinHttpSetTimeouts(session.0, 15_000, 15_000, 30_000, 30_000);
            }
            let host_w = wide(&parsed.host);
            let connect_ptr =
                unsafe { WinHttpConnect(session.0, host_w.as_ptr(), parsed.port, 0) };
            if connect_ptr.is_null() {
                return Err(download_error(format!(
                    "无法连接更新服务器：{}",
                    parsed.host
                )));
            }
            let connect = Handle(connect_ptr);
            let verb = wide("GET");
            let path_w = wide(&parsed.path);
            let request_ptr = unsafe {
                WinHttpOpenRequest(
                    connect.0,
                    verb.as_ptr(),
                    path_w.as_ptr(),
                    null_pwstr,
                    null_pwstr,
                    std::ptr::null(),
                    WINHTTP_FLAG_SECURE,
                )
            };
            if request_ptr.is_null() {
                return Err(download_error("无法创建更新下载请求"));
            }
            let request = Handle(request_ptr);
            // 关闭 WinHTTP 自动重定向，手动处理 301/302/307/308 并严格禁止 HTTPS→HTTP 降级。
            let policy: u32 = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
            let policy_ok = unsafe {
                WinHttpSetOption(
                    request.0,
                    WINHTTP_OPTION_REDIRECT_POLICY,
                    &policy as *const u32 as *const c_void,
                    std::mem::size_of::<u32>() as u32,
                )
            };
            if policy_ok == 0 {
                return Err(download_error("无法配置安全重定向策略"));
            }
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
                return Err(download_error(format!(
                    "发送更新下载请求失败：{}",
                    std::io::Error::last_os_error()
                )));
            }
            let received =
                unsafe { WinHttpReceiveResponse(request.0, std::ptr::null_mut()) };
            if received == 0 {
                return Err(download_error(format!(
                    "读取更新响应失败：{}",
                    std::io::Error::last_os_error()
                )));
            }
            let status = query_status_code(request.0)?;
            if matches!(status, 301 | 302 | 303 | 307 | 308) {
                if attempt == MAX_REDIRECTS {
                    return Err(download_error("更新下载重定向次数过多，已中止"));
                }
                let location = query_location(request.0)?.ok_or_else(|| {
                    download_error("更新下载重定向缺少 Location 地址")
                })?;
                current = resolve_redirect(&current, &location)?;
                continue;
            }
            if status != 200 {
                return Err(download_error(format!(
                    "下载更新文件失败：HTTP {status}"
                )));
            }

            let content_length = query_content_length(request.0);
            progress(0, content_length);
            let mut total: u64 = 0;
            let mut buffer = vec![0u8; 64 * 1024];
            loop {
                check_cancel(cancel)?;
                let mut available: u32 = 0;
                if unsafe { WinHttpQueryDataAvailable(request.0, &mut available) } == 0 {
                    return Err(download_error(format!(
                        "读取更新下载数据长度失败：{}",
                        std::io::Error::last_os_error()
                    )));
                }
                if available == 0 {
                    break;
                }
                let to_read = available.min(buffer.len() as u32);
                let mut read: u32 = 0;
                if unsafe {
                    WinHttpReadData(
                        request.0,
                        buffer.as_mut_ptr() as *mut c_void,
                        to_read,
                        &mut read,
                    )
                } == 0
                {
                    return Err(download_error(format!(
                        "读取更新下载数据失败：{}",
                        std::io::Error::last_os_error()
                    )));
                }
                if read == 0 {
                    break;
                }
                total = total
                    .checked_add(read as u64)
                    .ok_or_else(|| download_error("更新下载体积溢出"))?;
                if total > max_bytes {
                    return Err(download_error("下载内容超出大小上限，已中止"));
                }
                on_chunk(&buffer[..read as usize])?;
                progress(total, content_length);
            }
            return Ok(());
        }
        Err(download_error("更新下载重定向次数过多，已中止"))
    }
}

#[cfg(windows)]
fn fetch_https_bytes(
    url: &str,
    cancel: Option<&AtomicBool>,
    max_bytes: u64,
    progress: &mut dyn FnMut(u64),
) -> Result<Vec<u8>> {
    let mut data = Vec::new();
    {
        let mut on_chunk = |chunk: &[u8]| -> Result<()> {
            data.extend_from_slice(chunk);
            Ok(())
        };
        winhttp_impl::get(url, cancel, max_bytes, progress, &mut on_chunk)?;
    }
    Ok(data)
}

#[cfg(windows)]
fn fetch_https_file(
    url: &str,
    dest: &Path,
    cancel: Option<&AtomicBool>,
    max_bytes: u64,
    progress: &mut dyn FnMut(u64),
) -> Result<()> {
    let mut file = File::create(dest).map_err(|error| {
        ApiError::new(
            "UPDATER_DOWNLOAD_ERROR",
            format!("创建更新下载临时文件失败：{error}"),
        )
    })?;
    let result = {
        let mut on_chunk = |chunk: &[u8]| -> Result<()> {
            file.write_all(chunk).map_err(|error| {
                ApiError::new(
                    "UPDATER_DOWNLOAD_ERROR",
                    format!("写入更新下载临时文件失败：{error}"),
                )
            })
        };
        winhttp_impl::get(url, cancel, max_bytes, progress, &mut on_chunk)
    };
    if result.is_ok() {
        file.flush().map_err(|error| {
            ApiError::new(
                "UPDATER_DOWNLOAD_ERROR",
                format!("刷新更新下载临时文件失败：{error}"),
            )
        })?;
    }
    result
}

#[cfg(not(windows))]
fn fetch_https_bytes(
    _url: &str,
    _cancel: Option<&AtomicBool>,
    _max_bytes: u64,
    _progress: &mut dyn FnMut(u64),
) -> Result<Vec<u8>> {
    Err(ApiError::new(
        "UPDATER_DOWNLOAD_ERROR",
        "当前平台暂不支持应用内更新下载",
    ))
}

#[cfg(not(windows))]
fn fetch_https_file(
    _url: &str,
    _dest: &Path,
    _cancel: Option<&AtomicBool>,
    _max_bytes: u64,
    _progress: &mut dyn FnMut(u64),
) -> Result<()> {
    Err(ApiError::new(
        "UPDATER_DOWNLOAD_ERROR",
        "当前平台暂不支持应用内更新下载",
    ))
}

/// 供离线引擎包下载器复用的受限 HTTPS 流式文件下载（拒绝 HTTP 降级、限制重定向、支持取消与真实总字节进度）。
pub(crate) fn download_https_to_file_with_progress(
    url: &str,
    dest: &Path,
    max_bytes: u64,
    cancel: Option<&AtomicBool>,
    progress: &mut dyn FnMut(u64, Option<u64>),
) -> Result<()> {
    #[cfg(windows)]
    {
        let mut file = File::create(dest).map_err(|error| {
            ApiError::new(
                "UPDATER_DOWNLOAD_ERROR",
                format!("创建下载临时文件失败：{error}"),
            )
        })?;
        let result = {
            let mut on_chunk = |chunk: &[u8]| -> Result<()> {
                file.write_all(chunk).map_err(|error| {
                    ApiError::new(
                        "UPDATER_DOWNLOAD_ERROR",
                        format!("写入下载临时文件失败：{error}"),
                    )
                })
            };
            winhttp_impl::get_with_total(url, cancel, max_bytes, progress, &mut on_chunk)
        };
        if result.is_ok() {
            file.flush().map_err(|error| {
                ApiError::new(
                    "UPDATER_DOWNLOAD_ERROR",
                    format!("刷新下载临时文件失败：{error}"),
                )
            })?;
        }
        result
    }
    #[cfg(not(windows))]
    {
        let _ = (url, dest, max_bytes, cancel, progress);
        Err(ApiError::new(
            "UPDATER_DOWNLOAD_ERROR",
            "当前平台暂不支持应用内引擎包下载",
        ))
    }
}

// ---------------------------------------------------------------- 更新服务

fn initial_status() -> UpdaterStatus {
    let version = app_version::current();
    let msix_store = crate::platform_win::is_msix_packaged();
    let dev_build = cfg!(debug_assertions) || version.dirty;
    let install_dir_writable = !msix_store
        && current_exe_dir()
            .map(|dir| probe_writable(&dir))
            .unwrap_or(false);
    UpdaterStatus {
        phase: "idle".to_string(),
        current_version: version.base_version.to_string(),
        available: false,
        version: None,
        published_at: None,
        notes: None,
        package_kind: None,
        package_bytes: None,
        downloaded_bytes: 0,
        total_bytes: None,
        ready: false,
        dev_build,
        install_dir_writable,
        can_apply: !msix_store && !dev_build && install_dir_writable,
        message: msix_store.then(|| "Microsoft Store 版本由应用商店自动管理更新".to_string()),
        release_url: RELEASE_PAGE_URL.to_string(),
        active_source: None,
    }
}

impl UpdaterService {
    pub fn new(data_dir: PathBuf) -> Self {
        let _ = cleanup_stale_workdirs(&data_dir);
        Self {
            data_dir,
            inner: Mutex::new(UpdaterInner {
                status: initial_status(),
                manifest: None,
                selected_kind: None,
                selected_asset: None,
                active_use_mirror: false,
                staging_dir: None,
                download_in_progress: false,
            }),
            cancel: Arc::new(AtomicBool::new(false)),
        }
    }

    fn lock_inner(&self) -> MutexGuard<'_, UpdaterInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn snapshot(&self) -> UpdaterStatus {
        self.lock_inner().status.clone()
    }

    fn emit_error(
        &self,
        error: &ApiError,
        on_status: &(dyn Fn(&UpdaterStatus) + Send + Sync),
    ) {
        let snapshot = {
            let mut inner = self.lock_inner();
            inner.status.phase = "error".to_string();
            inner.status.message = Some(error.message.clone());
            inner.status.ready = false;
            inner.status.downloaded_bytes = 0;
            inner.status.clone()
        };
        on_status(&snapshot);
    }

    /// 检查更新（默认使用自动国内优先策略，兼容旧调用签名）。
    pub fn check(
        &self,
        raw_mirror_prefix: &str,
        on_status: &(dyn Fn(&UpdaterStatus) + Send + Sync),
    ) -> Result<UpdaterStatus> {
        self.check_with_source(UpdateSource::Auto, raw_mirror_prefix, on_status)
    }

    /// 按指定更新源检查更新：拉取并严格验签清单，支持自动模式下 AtomGit → GitHub 静默回退。
    pub fn check_with_source(
        &self,
        source: UpdateSource,
        raw_mirror_prefix: &str,
        on_status: &(dyn Fn(&UpdaterStatus) + Send + Sync),
    ) -> Result<UpdaterStatus> {
        if crate::platform_win::is_msix_packaged() {
            return Err(ApiError::validation(
                "Microsoft Store 版本由应用商店自动更新，无需手动检查",
            ));
        }
        let candidates = match resolve_check_candidates(source, Some(raw_mirror_prefix)) {
            Ok(candidates) => candidates,
            Err(error) => {
                self.emit_error(&error, on_status);
                return Err(error);
            }
        };
        {
            let mut inner = self.lock_inner();
            if inner.download_in_progress {
                return Err(ApiError::validation(
                    "正在下载更新，请先取消或等待下载完成后再检查",
                ));
            }
            let old_staging = inner.staging_dir.take();
            drop(inner);
            if let Some(dir) = old_staging {
                let _ = std::fs::remove_dir_all(dir);
            }
        }
        let checking = {
            let mut inner = self.lock_inner();
            inner.manifest = None;
            inner.selected_kind = None;
            inner.selected_asset = None;
            inner.active_use_mirror = false;
            inner.status.phase = "checking".to_string();
            inner.status.available = false;
            inner.status.version = None;
            inner.status.published_at = None;
            inner.status.notes = None;
            inner.status.package_kind = None;
            inner.status.package_bytes = None;
            inner.status.downloaded_bytes = 0;
            inner.status.total_bytes = None;
            inner.status.ready = false;
            inner.status.message = None;
            inner.status.active_source = None;
            inner.status.clone()
        };
        on_status(&checking);

        match self.perform_check_candidates(&candidates) {
            Ok(()) => {
                let snapshot = self.snapshot();
                on_status(&snapshot);
                Ok(snapshot)
            }
            Err(error) => {
                self.emit_error(&error, on_status);
                Err(error)
            }
        }
    }

    fn fetch_verified_manifest(&self, endpoint: &ManifestEndpoint) -> Result<UpdateManifest> {
        let mut noop_progress = |_downloaded: u64| {};
        let manifest_bytes = fetch_https_bytes(
            &endpoint.manifest_url,
            None,
            MAX_MANIFEST_BYTES as u64,
            &mut noop_progress,
        )
        .map_err(|error| {
            ApiError::new(
                "UPDATER_CHECK_ERROR",
                format!("检查更新失败：{}", error.message),
            )
        })?;
        let signature_bytes = fetch_https_bytes(
            &endpoint.signature_url,
            None,
            MAX_SIGNATURE_BYTES,
            &mut noop_progress,
        )
        .map_err(|error| {
            ApiError::new(
                "UPDATER_CHECK_ERROR",
                format!("读取更新清单签名失败：{}", error.message),
            )
        })?;
        let signature_text = std::str::from_utf8(&signature_bytes).map_err(|_| {
            ApiError::new(
                "UPDATER_SIGNATURE_INVALID",
                "更新清单签名格式无效，已拒绝本次更新",
            )
        })?;
        verify_manifest_signature(&manifest_bytes, signature_text)?;
        let manifest: UpdateManifest = serde_json::from_slice(&manifest_bytes).map_err(|error| {
            ApiError::new(
                "UPDATER_MANIFEST_INVALID",
                format!("更新清单格式无效：{error}"),
            )
        })?;
        validate_manifest(&manifest)?;
        Ok(manifest)
    }

    fn perform_check_candidates(&self, candidates: &[ManifestEndpoint]) -> Result<()> {
        let mut last_error: Option<ApiError> = None;
        let mut resolved: Option<(ManifestEndpoint, UpdateManifest)> = None;
        for endpoint in candidates {
            match self.fetch_verified_manifest(endpoint) {
                Ok(manifest) => {
                    resolved = Some((endpoint.clone(), manifest));
                    break;
                }
                Err(error) => {
                    // 仅网络/不可达错误允许在多候选模式下回退；签名伪造或清单篡改立即中止拒绝。
                    if error.code == "UPDATER_SIGNATURE_INVALID"
                        || error.code == "UPDATER_MANIFEST_INVALID"
                    {
                        return Err(error);
                    }
                    last_error = Some(error);
                }
            }
        }
        let (endpoint, manifest) = match resolved {
            Some(pair) => pair,
            None => {
                return Err(last_error.unwrap_or_else(|| {
                    ApiError::new("UPDATER_CHECK_ERROR", "所有更新源均不可用，请稍后重试")
                }));
            }
        };

        let current = app_version::current().base_version;
        if !is_newer_version(&manifest.version, current)? {
            let mut inner = self.lock_inner();
            inner.active_use_mirror = endpoint.use_mirror_for_asset;
            inner.status.phase = "up_to_date".to_string();
            inner.status.available = false;
            inner.status.version = Some(manifest.version.clone());
            inner.status.published_at = Some(manifest.published_at.clone());
            inner.status.notes = Some(manifest.notes.clone());
            inner.status.package_kind = None;
            inner.status.package_bytes = None;
            inner.status.downloaded_bytes = 0;
            inner.status.total_bytes = None;
            inner.status.ready = false;
            inner.status.release_url = endpoint.release_page_url.to_string();
            inner.status.active_source = Some(endpoint.source_id.to_string());
            inner.status.message = Some(format!("当前已是最新版本（v{current}）"));
            return Ok(());
        }

        let (local_ocr, local_memory) = current_exe_dir()
            .map(|dir| local_manifest_hashes(&dir))
            .unwrap_or((None, None));
        let kind = select_package_kind(local_ocr.as_deref(), local_memory.as_deref(), &manifest);
        let asset = match kind {
            PackageKind::Core => manifest.core.clone(),
            PackageKind::Full => Some(manifest.full.clone()),
        }
        .ok_or_else(|| {
            ApiError::new(
                "UPDATER_MANIFEST_INVALID",
                "更新清单缺少可用的更新包信息",
            )
        })?;
        let mut inner = self.lock_inner();
        inner.manifest = Some(manifest.clone());
        inner.selected_kind = Some(kind);
        inner.selected_asset = Some(asset.clone());
        inner.active_use_mirror = endpoint.use_mirror_for_asset;
        inner.status.phase = "available".to_string();
        inner.status.available = true;
        inner.status.version = Some(manifest.version.clone());
        inner.status.published_at = Some(manifest.published_at.clone());
        inner.status.notes = Some(manifest.notes.clone());
        inner.status.package_kind = Some(kind.as_str().to_string());
        inner.status.package_bytes = Some(asset.bytes);
        inner.status.downloaded_bytes = 0;
        inner.status.total_bytes = Some(asset.bytes);
        inner.status.ready = false;
        inner.status.release_url = endpoint.release_page_url.to_string();
        inner.status.active_source = Some(endpoint.source_id.to_string());
        inner.status.message = None;
        Ok(())
    }

    /// 下载并校验所选更新包，解压至暂存目录；失败或取消时清理本次下载与暂存。
    pub fn download(
        &self,
        raw_mirror_prefix: &str,
        on_status: &(dyn Fn(&UpdaterStatus) + Send + Sync),
    ) -> Result<UpdaterStatus> {
        if crate::platform_win::is_msix_packaged() {
            return Err(ApiError::validation(
                "Microsoft Store 版本由应用商店自动更新",
            ));
        }
        let mirror = match validate_mirror_prefix(raw_mirror_prefix) {
            Ok(mirror) => mirror,
            Err(error) => {
                self.emit_error(&error, on_status);
                return Err(error);
            }
        };
        let (asset, kind, version, active_source, downloading_status) = {
            let mut inner = self.lock_inner();
            if inner.download_in_progress {
                return Err(ApiError::validation(
                    "正在下载更新，请稍候或先取消当前下载",
                ));
            }
            if inner.status.phase == "ready" && inner.staging_dir.is_some() {
                return Ok(inner.status.clone());
            }
            let asset = inner.selected_asset.clone().ok_or_else(|| {
                ApiError::validation("请先检查更新，确认有可用版本后再下载")
            })?;
            let kind = inner
                .selected_kind
                .ok_or_else(|| ApiError::validation("更新包类型尚未确定，请重新检查更新"))?;
            let version = inner
                .manifest
                .as_ref()
                .map(|manifest| manifest.version.clone())
                .ok_or_else(|| ApiError::validation("更新信息尚未就绪，请重新检查更新"))?;
            let active_source = if inner.active_use_mirror {
                Some("custom".to_string())
            } else {
                inner.status.active_source.clone()
            };
            inner.download_in_progress = true;
            self.cancel.store(false, Ordering::SeqCst);
            inner.staging_dir = None;
            inner.status.phase = "downloading".to_string();
            inner.status.available = true;
            inner.status.ready = false;
            inner.status.downloaded_bytes = 0;
            inner.status.total_bytes = Some(asset.bytes);
            inner.status.package_kind = Some(kind.as_str().to_string());
            inner.status.package_bytes = Some(asset.bytes);
            inner.status.message = None;
            let snapshot = inner.status.clone();
            (asset, kind, version, active_source, snapshot)
        };
        on_status(&downloading_status);

        match self.perform_download(
            &asset,
            kind,
            &version,
            active_source.as_deref(),
            mirror.as_deref(),
            on_status,
        ) {
            Ok(staging_dir) => {
                let snapshot = {
                    let mut inner = self.lock_inner();
                    inner.download_in_progress = false;
                    inner.staging_dir = Some(staging_dir);
                    inner.status.phase = "ready".to_string();
                    inner.status.available = true;
                    inner.status.ready = true;
                    inner.status.downloaded_bytes = asset.bytes;
                    inner.status.total_bytes = Some(asset.bytes);
                    inner.status.message = None;
                    inner.status.dev_build = is_dev_build();
                    if let Some(dir) = current_exe_dir() {
                        inner.status.install_dir_writable = probe_writable(&dir);
                    }
                    inner.status.can_apply =
                        !inner.status.dev_build && inner.status.install_dir_writable;
                    inner.status.clone()
                };
                on_status(&snapshot);
                Ok(snapshot)
            }
            Err(error) => {
                let cancelled = error.code == "UPDATER_CANCELLED";
                let snapshot = {
                    let mut inner = self.lock_inner();
                    inner.download_in_progress = false;
                    inner.staging_dir = None;
                    inner.status.ready = false;
                    inner.status.downloaded_bytes = 0;
                    inner.status.available = inner.selected_asset.is_some();
                    if cancelled {
                        inner.status.phase = "available".to_string();
                        inner.status.message = Some("已取消下载".to_string());
                    } else {
                        inner.status.phase = "error".to_string();
                        inner.status.message = Some(error.message.clone());
                    }
                    inner.status.clone()
                };
                on_status(&snapshot);
                if cancelled {
                    Ok(snapshot)
                } else {
                    Err(error)
                }
            }
        }
    }

    fn perform_download(
        &self,
        asset: &UpdateAsset,
        kind: PackageKind,
        version: &str,
        active_source: Option<&str>,
        mirror: Option<&str>,
        on_status: &(dyn Fn(&UpdaterStatus) + Send + Sync),
    ) -> Result<PathBuf> {
        let updater_dir = self.data_dir.join(".updater");
        let staging_dir = updater_dir.join(format!("staging-{version}"));
        let zip_path = updater_dir.join(format!("download-{}.zip", uuid::Uuid::new_v4()));
        let outcome = (|| -> Result<PathBuf> {
            std::fs::create_dir_all(&updater_dir)
                .map_err(|error| ApiError::internal(format!("创建更新暂存目录失败：{error}")))?;
            let download_url = resolve_download_url(active_source, mirror, &asset.url)
                .map_err(|error| ApiError::new("UPDATER_DOWNLOAD_ERROR", error.message))?;
            let cancel = self.cancel.clone();
            let mut last_emit = Instant::now() - PROGRESS_EMIT_INTERVAL;
            let mut progress = |downloaded: u64| {
                let now = Instant::now();
                if now.duration_since(last_emit) < PROGRESS_EMIT_INTERVAL
                    && downloaded < asset.bytes
                {
                    return;
                }
                last_emit = now;
                let snapshot = {
                    let mut inner = self.lock_inner();
                    inner.status.downloaded_bytes = downloaded.min(asset.bytes);
                    inner.status.clone()
                };
                on_status(&snapshot);
            };
            fetch_https_file(
                &download_url,
                &zip_path,
                Some(cancel.as_ref()),
                asset.bytes,
                &mut progress,
            )?;
            verify_downloaded_file(&zip_path, asset.bytes, &asset.sha256)?;
            if staging_dir.exists() {
                std::fs::remove_dir_all(&staging_dir).map_err(|error| {
                    ApiError::internal(format!("清理旧更新暂存目录失败：{error}"))
                })?;
            }
            std::fs::create_dir_all(&staging_dir)
                .map_err(|error| ApiError::internal(format!("创建更新暂存目录失败：{error}")))?;
            extract_update_zip(&zip_path, &staging_dir, kind)?;
            Ok(staging_dir.clone())
        })();
        let _ = std::fs::remove_file(&zip_path);
        match outcome {
            Ok(staging) => Ok(staging),
            Err(error) => {
                let _ = std::fs::remove_dir_all(&staging_dir);
                Err(error)
            }
        }
    }

    /// 取消正在进行的下载；下载循环会在下一个数据块前中止并清理本次临时文件。
    pub fn cancel_download(&self) -> UpdaterStatus {
        self.cancel.store(true, Ordering::SeqCst);
        let mut inner = self.lock_inner();
        if inner.status.phase == "downloading" {
            inner.status.message = Some("正在取消下载…".to_string());
        }
        inner.status.clone()
    }

    /// 校验环境与暂存文件，返回替换方案并将状态切到 applying。
    pub fn begin_apply(
        &self,
        on_status: &(dyn Fn(&UpdaterStatus) + Send + Sync),
    ) -> Result<ApplyPlan> {
        let install_dir = current_exe_dir()
            .ok_or_else(|| ApiError::internal("无法确定当前程序所在目录"))?;
        let dev_build = is_dev_build();
        let writable = probe_writable(&install_dir);
        ensure_apply_environment(dev_build, writable)?;
        let (version, kind, staging_dir) = {
            let inner = self.lock_inner();
            if inner.status.phase != "ready" || !inner.status.ready {
                return Err(ApiError::validation("更新尚未准备就绪，请先检查并下载更新"));
            }
            let version = inner
                .manifest
                .as_ref()
                .map(|manifest| manifest.version.clone())
                .ok_or_else(|| ApiError::validation("更新信息缺失，请重新检查更新"))?;
            let kind = inner
                .selected_kind
                .ok_or_else(|| ApiError::validation("更新包类型缺失，请重新下载更新"))?;
            let staging_dir = inner
                .staging_dir
                .clone()
                .ok_or_else(|| ApiError::validation("更新暂存目录缺失，请重新下载更新"))?;
            (version, kind, staging_dir)
        };
        let required: &[&str] = match kind {
            PackageKind::Core => &["stellajot.exe", "version.json"],
            PackageKind::Full => &[
                "stellajot.exe",
                "version.json",
                "ocr/stellajot-ocr.exe",
            ],
        };
        for relative in required {
            if !staging_dir.join(relative).is_file() {
                return Err(ApiError::validation(
                    "更新暂存文件不完整，请重新下载更新",
                ));
            }
        }
        let exe_path = install_dir.join("stellajot.exe");
        if !exe_path.is_file() {
            return Err(ApiError::internal("未找到当前程序可执行文件，无法替换"));
        }
        let plan = ApplyPlan {
            version,
            kind,
            staging_dir,
            install_dir,
            data_dir: self.data_dir.clone(),
            exe_path,
        };
        let snapshot = {
            let mut inner = self.lock_inner();
            inner.status.phase = "applying".to_string();
            inner.status.message = Some("正在退出并应用更新…".to_string());
            inner.status.clone()
        };
        on_status(&snapshot);
        Ok(plan)
    }
}

// ---------------------------------------------------------------- 单元测试

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::zip_archive::ZipWriter;
    use ed25519_dalek::{Signer, SigningKey};

    fn test_signing_key(seed: u8) -> SigningKey {
        SigningKey::from_bytes(&[seed; 32])
    }

    fn manifest_with(core_present: bool) -> UpdateManifest {
        let asset = UpdateAsset {
            url: "https://github.com/Sandyzzx/StellaJot/releases/download/v9.9.9/StellaJot-v9.9.9-Windows-x64.zip"
                .to_string(),
            sha256: "a".repeat(64),
            bytes: 1024,
        };
        UpdateManifest {
            version: "9.9.9".to_string(),
            published_at: "2026-12-24T00:00:00Z".to_string(),
            notes: "合成更新说明".to_string(),
            ocr_manifest_sha256: "b".repeat(64),
            memory_manifest_sha256: "c".repeat(64),
            full: asset.clone(),
            core: if core_present {
                Some(UpdateAsset {
                    url: "https://github.com/Sandyzzx/StellaJot/releases/download/v9.9.9/stellajot-core-v9.9.9-Windows-x64.zip"
                        .to_string(),
                    sha256: "d".repeat(64),
                    bytes: 512,
                })
            } else {
                None
            },
        }
    }

    fn test_plan(root: &Path, kind: PackageKind) -> ApplyPlan {
        let install = root.join("apps").join("StellaJot");
        let data = install.join("data");
        let staging = data.join(".updater").join("staging-0.2.2");
        ApplyPlan {
            version: "0.2.2".to_string(),
            kind,
            staging_dir: staging,
            install_dir: install.clone(),
            data_dir: data,
            exe_path: install.join("stellajot.exe"),
        }
    }

    /// 手工构造最小 ZIP（STORE）用于测试越界路径拒绝；支持任意恶意名称。
    fn raw_store_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut central = Vec::new();
        for (name, data) in entries {
            let offset = out.len() as u32;
            let crc = crc32fast::hash(data);
            let name_bytes = name.as_bytes();
            // Local file header
            out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
            out.extend_from_slice(&20u16.to_le_bytes());
            out.extend_from_slice(&(1u16 << 11).to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0x0021u16.to_le_bytes());
            out.extend_from_slice(&crc.to_le_bytes());
            out.extend_from_slice(&(data.len() as u32).to_le_bytes());
            out.extend_from_slice(&(data.len() as u32).to_le_bytes());
            out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(name_bytes);
            out.extend_from_slice(data);

            // Central directory header
            central.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
            central.extend_from_slice(&20u16.to_le_bytes());
            central.extend_from_slice(&20u16.to_le_bytes());
            central.extend_from_slice(&(1u16 << 11).to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0x0021u16.to_le_bytes());
            central.extend_from_slice(&crc.to_le_bytes());
            central.extend_from_slice(&(data.len() as u32).to_le_bytes());
            central.extend_from_slice(&(data.len() as u32).to_le_bytes());
            central.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u32.to_le_bytes());
            central.extend_from_slice(&offset.to_le_bytes());
            central.extend_from_slice(name_bytes);
        }
        let cd_offset = out.len() as u32;
        let cd_size = central.len() as u32;
        out.extend_from_slice(&central);
        out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&cd_size.to_le_bytes());
        out.extend_from_slice(&cd_offset.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out
    }

    #[test]
    fn builtin_public_key_is_valid_ed25519_key() {
        let bytes = hex_decode_exact::<32>(UPDATER_PUBLIC_KEY_HEX).unwrap();
        assert!(VerifyingKey::from_bytes(&bytes).is_ok());
    }

    #[test]
    fn ed25519_valid_signature_passes_and_tampered_or_forged_is_rejected() {
        let signing = test_signing_key(7);
        let public_hex = hex_encode(signing.verifying_key().as_bytes());
        let manifest = br#"{"version":"9.9.9","notes":"synthetic"}"#;
        let valid_sig = signing.sign(manifest);
        let valid_hex = hex_encode(&valid_sig.to_bytes());
        assert_eq!(valid_hex.len(), 128);
        verify_manifest_signature_with_key(&public_hex, manifest, &valid_hex).unwrap();

        let tampered = br#"{"version":"9.9.9","notes":"tampered"}"#;
        let error = verify_manifest_signature_with_key(&public_hex, tampered, &valid_hex)
            .unwrap_err();
        assert_eq!(error.code, "UPDATER_SIGNATURE_INVALID");

        let forged = signing.sign(b"other payload");
        let forged_hex = hex_encode(&forged.to_bytes());
        let error = verify_manifest_signature_with_key(&public_hex, manifest, &forged_hex)
            .unwrap_err();
        assert_eq!(error.code, "UPDATER_SIGNATURE_INVALID");

        let wrong_key = test_signing_key(8);
        let wrong_public_hex = hex_encode(wrong_key.verifying_key().as_bytes());
        let error = verify_manifest_signature_with_key(&wrong_public_hex, manifest, &valid_hex)
            .unwrap_err();
        assert_eq!(error.code, "UPDATER_SIGNATURE_INVALID");

        // 大写十六进制与非 128 位签名文本同样拒绝。
        assert!(verify_manifest_signature_with_key(
            &public_hex,
            manifest,
            &valid_hex.to_ascii_uppercase()
        )
        .is_err());
        assert!(verify_manifest_signature_with_key(&public_hex, manifest, "abcd").is_err());
    }

    #[test]
    fn semver_comparison_handles_numeric_ordering_and_rejects_invalid() {
        assert!(is_newer_version("0.2.10", "0.2.2").unwrap());
        assert!(is_newer_version("1.0.0", "0.99.99").unwrap());
        assert!(!is_newer_version("0.2.2", "0.2.2").unwrap());
        assert!(!is_newer_version("0.2.1", "0.2.2").unwrap());
        for invalid in ["0.2", "0.2.2.1", "v0.2.2", "0.2.2-beta", "01.2.3", ""] {
            assert!(parse_semver(invalid).is_none(), "应拒绝：{invalid}");
        }
    }

    #[test]
    fn package_selection_requires_both_matching_manifest_hashes_and_core_asset() {
        let core_manifest = manifest_with(true);
        let ocr = core_manifest.ocr_manifest_sha256.clone();
        let memory = core_manifest.memory_manifest_sha256.clone();
        assert_eq!(
            select_package_kind(Some(&ocr), Some(&memory), &core_manifest),
            PackageKind::Core
        );
        assert_eq!(
            select_package_kind(Some(&ocr), Some(&"0".repeat(64)), &core_manifest),
            PackageKind::Full
        );
        assert_eq!(
            select_package_kind(None, Some(&memory), &core_manifest),
            PackageKind::Full
        );
        assert_eq!(
            select_package_kind(Some(""), Some(&memory), &core_manifest),
            PackageKind::Full
        );
        let full_only = manifest_with(false);
        assert_eq!(
            select_package_kind(
                Some(&full_only.ocr_manifest_sha256),
                Some(&full_only.memory_manifest_sha256),
                &full_only
            ),
            PackageKind::Full
        );
    }

    #[test]
    fn manifest_validation_rejects_http_asset_and_bad_hashes() {
        let mut manifest = manifest_with(true);
        validate_manifest(&manifest).unwrap();
        manifest.full.url = "http://github.com/file.zip".to_string();
        assert_eq!(validate_manifest(&manifest).unwrap_err().code, "UPDATER_MANIFEST_INVALID");
        let mut manifest = manifest_with(true);
        manifest.full.sha256 = "xyz".to_string();
        assert_eq!(validate_manifest(&manifest).unwrap_err().code, "UPDATER_MANIFEST_INVALID");
        let mut manifest = manifest_with(true);
        manifest.version = "0.2".to_string();
        assert_eq!(validate_manifest(&manifest).unwrap_err().code, "UPDATER_MANIFEST_INVALID");
    }

    #[test]
    fn mirror_prefix_requires_https_and_concatenates_before_github_url() {
        assert_eq!(validate_mirror_prefix("").unwrap(), None);
        assert_eq!(
            validate_mirror_prefix("  https://mirror.example/  ").unwrap(),
            Some("https://mirror.example/".to_string())
        );
        assert_eq!(
            apply_mirror(Some("https://mirror.example/"), MANIFEST_URL).unwrap(),
            format!("https://mirror.example/{MANIFEST_URL}")
        );
        assert_eq!(apply_mirror(None, MANIFEST_URL).unwrap(), MANIFEST_URL);
        for invalid in [
            "http://mirror.example/",
            "https://",
            "https://mirror.example/a b",
            "ftp://mirror.example/",
        ] {
            assert!(validate_mirror_prefix(invalid).is_err(), "应拒绝镜像：{invalid}");
        }
    }

    #[test]
    fn redirect_resolution_allows_https_and_relative_but_never_http_downgrade() {
        let base = "https://github.com/Sandyzzx/StellaJot/releases/latest/download/latest.json";
        assert_eq!(
            resolve_redirect(base, "https://release-assets.githubusercontent.com/a/b?sig=1").unwrap(),
            "https://release-assets.githubusercontent.com/a/b?sig=1"
        );
        assert_eq!(
            resolve_redirect(base, "/other/path").unwrap(),
            "https://github.com/other/path"
        );
        assert_eq!(
            resolve_redirect(base, "//cdn.example/x").unwrap(),
            "https://cdn.example/x"
        );
        assert_eq!(
            resolve_redirect(base, "next.json").unwrap(),
            "https://github.com/Sandyzzx/StellaJot/releases/latest/download/next.json"
        );
        for downgrade in ["http://github.com/x", "HTTP://github.com/x", "http:foo"] {
            let error = resolve_redirect(base, downgrade).unwrap_err();
            assert_eq!(error.code, "UPDATER_DOWNLOAD_ERROR");
            assert!(error.message.contains("HTTP"));
        }
        assert!(parse_https_url("http://example.com/").is_err());
        let parts = parse_https_url("https://example.com:8443/path?q=1#frag").unwrap();
        assert_eq!(
            parts,
            UrlParts {
                host: "example.com".to_string(),
                port: 8443,
                path: "/path?q=1".to_string()
            }
        );
        let defaults = parse_https_url("https://github.com").unwrap();
        assert_eq!(defaults.port, 443);
        assert_eq!(defaults.path, "/");
    }

    #[test]
    fn zip_extraction_rejects_path_traversal_and_data_overwrite() {
        let root = tempfile::tempdir().unwrap();
        let staging = root.path().join("staging");
        std::fs::create_dir_all(&staging).unwrap();
        for (name, should_fail) in [
            ("../evil.txt", true),
            ("ocr/../../evil.txt", true),
            ("/abs/evil.txt", true),
            ("C:/evil.txt", true),
            ("data/stellajot.db", true),
            ("DATA/attachments/a.png", true),
            ("ocr\\evil.txt", true),
            ("ocr/stellajot-ocr.exe", false),
        ] {
            let result = validate_update_entry_name(name);
            assert_eq!(result.is_err(), should_fail, "条目 {name} 校验结果不符合预期");
        }

        let traversal_zip = root.path().join("traversal.zip");
        std::fs::write(&traversal_zip, raw_store_zip(&[("../evil.txt", b"bad")])).unwrap();
        let error = extract_update_zip(&traversal_zip, &staging, PackageKind::Core).unwrap_err();
        assert_eq!(error.code, "UPDATER_EXTRACT_ERROR");
        assert!(!root.path().join("evil.txt").exists());

        let data_zip = root.path().join("data.zip");
        std::fs::write(
            &data_zip,
            raw_store_zip(&[
                ("stellajot.exe", b"exe"),
                ("version.json", b"{}"),
                ("data/stellajot.db", b"overwrite"),
            ]),
        )
        .unwrap();
        let error = extract_update_zip(&data_zip, &staging, PackageKind::Core).unwrap_err();
        assert_eq!(error.code, "UPDATER_EXTRACT_ERROR");
        assert!(!staging.join("data").exists());
    }

    #[test]
    fn zip_extraction_requires_expected_files_for_core_and_full() {
        let root = tempfile::tempdir().unwrap();
        let core_zip = root.path().join("core.zip");
        {
            let file = File::create(&core_zip).unwrap();
            let mut writer = ZipWriter::new(file);
            writer.add_bytes("stellajot.exe", b"new-exe", true).unwrap();
            writer.add_bytes("version.json", b"{\"version\":\"9.9.9\"}", true).unwrap();
            writer.finish().unwrap();
        }
        let core_staging = root.path().join("core-staging");
        std::fs::create_dir_all(&core_staging).unwrap();
        extract_update_zip(&core_zip, &core_staging, PackageKind::Core).unwrap();
        assert_eq!(std::fs::read(core_staging.join("stellajot.exe")).unwrap(), b"new-exe");
        assert!(core_staging.join("version.json").is_file());

        let full_staging = root.path().join("full-staging");
        std::fs::create_dir_all(&full_staging).unwrap();
        let error = extract_update_zip(&core_zip, &full_staging, PackageKind::Full).unwrap_err();
        assert_eq!(error.code, "UPDATER_EXTRACT_ERROR");
        assert!(error.message.contains("ocr/stellajot-ocr.exe"));

        let full_zip = root.path().join("full.zip");
        {
            let file = File::create(&full_zip).unwrap();
            let mut writer = ZipWriter::new(file);
            writer.add_bytes("stellajot.exe", b"new-exe", true).unwrap();
            writer.add_bytes("version.json", b"{\"version\":\"9.9.9\"}", true).unwrap();
            writer.add_bytes("ocr/stellajot-ocr.exe", b"ocr", true).unwrap();
            writer.finish().unwrap();
        }
        let full_staging2 = root.path().join("full-staging-2");
        std::fs::create_dir_all(&full_staging2).unwrap();
        extract_update_zip(&full_zip, &full_staging2, PackageKind::Full).unwrap();
        assert!(full_staging2.join("ocr/stellajot-ocr.exe").is_file());
    }

    #[test]
    fn zip_extraction_accepts_windows_backslash_separators_safely() {
        let root = tempfile::tempdir().unwrap();
        let win_full_zip = root.path().join("win-full.zip");
        std::fs::write(
            &win_full_zip,
            raw_store_zip(&[
                ("stellajot.exe", b"exe-bytes"),
                ("version.json", b"{\"version\":\"0.2.4\"}"),
                ("ocr\\stellajot-ocr.exe", b"ocr-bytes"),
                (
                    "memory-pack\\bge-small-zh-v1.5\\model_quantized.onnx",
                    b"onnx-bytes",
                ),
            ]),
        )
        .unwrap();
        let staging = root.path().join("win-staging");
        std::fs::create_dir_all(&staging).unwrap();
        extract_update_zip(&win_full_zip, &staging, PackageKind::Full).unwrap();
        assert_eq!(
            std::fs::read(staging.join("ocr/stellajot-ocr.exe")).unwrap(),
            b"ocr-bytes"
        );
        assert_eq!(
            std::fs::read(
                staging.join("memory-pack/bge-small-zh-v1.5/model_quantized.onnx")
            )
            .unwrap(),
            b"onnx-bytes"
        );

        // 反斜杠形式的越界、盘符、绝对路径、data 目录覆盖与重名冲突仍必须严格拒绝。
        for (bad_name, entries) in [
            ("..\\evil.txt", vec![("..\\evil.txt", b"bad".as_slice())]),
            (
                "ocr\\..\\..\\evil.txt",
                vec![("ocr\\..\\..\\evil.txt", b"bad".as_slice())],
            ),
            ("\\abs\\evil.txt", vec![("\\abs\\evil.txt", b"bad".as_slice())]),
            ("C:\\evil.txt", vec![("C:\\evil.txt", b"bad".as_slice())]),
            (
                "data\\stellajot.db",
                vec![
                    ("stellajot.exe", b"exe".as_slice()),
                    ("version.json", b"{}".as_slice()),
                    ("data\\stellajot.db", b"overwrite".as_slice()),
                ],
            ),
            (
                "dup-sep",
                vec![
                    ("stellajot.exe", b"exe".as_slice()),
                    ("version.json", b"{}".as_slice()),
                    ("ocr/stellajot-ocr.exe", b"a".as_slice()),
                    ("ocr\\stellajot-ocr.exe", b"b".as_slice()),
                ],
            ),
        ] {
            let bad_zip = root.path().join(format!("{}.zip", bad_name.replace(['\\', '/', ':', '.'], "_")));
            std::fs::write(&bad_zip, raw_store_zip(&entries)).unwrap();
            let bad_staging = root.path().join(format!("s-{}", bad_name.replace(['\\', '/', ':', '.'], "_")));
            std::fs::create_dir_all(&bad_staging).unwrap();
            let err = extract_update_zip(&bad_zip, &bad_staging, PackageKind::Core).unwrap_err();
            assert_eq!(err.code, "UPDATER_EXTRACT_ERROR", "非法条目 {bad_name} 必须被拒绝");
        }
    }

    #[test]
    fn downloaded_file_sha256_and_size_mismatch_are_rejected() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("package.zip");
        std::fs::write(&path, b"synthetic-update-package").unwrap();
        let actual_sha = hex_encode(&Sha256::digest(b"synthetic-update-package"));
        verify_downloaded_file(&path, 24, &actual_sha).unwrap();

        let hash_error = verify_downloaded_file(&path, 24, &"0".repeat(64)).unwrap_err();
        assert_eq!(hash_error.code, "UPDATER_VERIFY_ERROR");
        assert!(hash_error.message.contains("SHA-256"));

        let size_error = verify_downloaded_file(&path, 23, &actual_sha).unwrap_err();
        assert_eq!(size_error.code, "UPDATER_VERIFY_ERROR");
        assert!(size_error.message.contains("大小"));
    }

    #[test]
    fn apply_environment_rejects_dev_and_non_writable_directory() {
        let dev_error = ensure_apply_environment(true, true).unwrap_err();
        assert_eq!(dev_error.code, "UPDATER_ENV_BLOCKED");
        assert!(dev_error.message.contains("Releases"));
        let readonly_error = ensure_apply_environment(false, false).unwrap_err();
        assert_eq!(readonly_error.code, "UPDATER_ENV_BLOCKED");
        assert!(readonly_error.message.contains("Releases"));
        ensure_apply_environment(false, true).unwrap();

        let dir = tempfile::tempdir().unwrap();
        assert!(probe_writable(dir.path()));
        assert!(!probe_writable(&dir.path().join("not-a-directory")));
        let file_path = dir.path().join("file.txt");
        std::fs::write(&file_path, b"x").unwrap();
        assert!(!probe_writable(&file_path));
        // 探针文件不残留。
        let leftovers: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".stellajot-write-probe-")
            })
            .collect();
        assert!(leftovers.is_empty());
    }

    #[test]
    fn replace_script_backs_up_to_updater_dir_and_never_touches_user_data() {
        let root = tempfile::tempdir().unwrap();
        let full_script = build_replace_script(&test_plan(root.path(), PackageKind::Full), 4242);
        let core_script = build_replace_script(&test_plan(root.path(), PackageKind::Core), 4242);

        assert!(full_script.contains("$oldPid = 4242"));
        assert!(full_script.contains("AddSeconds(15)"));
        assert!(full_script.contains("Get-Process -Id $oldPid"));
        assert!(full_script.contains(".updater\\rollback-0.2.2"));
        assert!(full_script.contains("@('stellajot.exe','version.json','ocr','memory-pack')"));
        assert!(full_script.contains("Start-Process -FilePath $exe"));
        assert!(full_script.contains("Copy-Item -LiteralPath $bak -Destination $target"));
        assert!(full_script.contains("$backupDone = $true"));
        assert!(full_script.contains("if ($backupDone)"));
        assert!(full_script.contains("$MyInvocation.MyCommand.Path"));
        assert!(full_script.contains("Remove-Item -LiteralPath $scriptPath -Force"));

        assert!(core_script.contains("@('stellajot.exe','version.json')"));
        assert!(!core_script.contains("memory-pack"));
        assert!(!core_script.contains("'ocr'"));

        for script in [&full_script, &core_script] {
            // 绝不将 data 目录作为备份/替换/清理目标，也不触碰数据库或附件。
            assert!(!script.contains("Join-Path $installDir 'data'"));
            assert!(!script.contains("Join-Path $installDir \"data\""));
            assert!(!script.contains("stellajot.db"));
            assert!(!script.contains("attachments"));
            assert!(!script.contains("Join-Path $installDir 'data'"));
        }
        // 单引号路径正确转义。
        let quote_root = root.path().join("O'Brien");
        let quoted = build_replace_script(&test_plan(&quote_root, PackageKind::Core), 1);
        assert!(quoted.contains("O''Brien"));
    }

    #[cfg(windows)]
    #[test]
    fn generated_replace_script_parses_as_powershell() {
        let root = tempfile::tempdir().unwrap();
        let script = build_replace_script(&test_plan(root.path(), PackageKind::Full), 1234);
        let path = root.path().join("replace.ps1");
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend_from_slice(script.as_bytes());
        std::fs::write(&path, bytes).unwrap();
        let escaped = path.to_string_lossy().replace('\'', "''");
        let command = format!(
            "$errors = $null; [System.Management.Automation.Language.Parser]::ParseFile('{escaped}', [ref]$null, [ref]$errors) | Out-Null; if ($errors.Count -gt 0) {{ $errors | ForEach-Object {{ Write-Output $_.Message }}; exit 1 }}"
        );
        let output = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-Command", &command])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "PowerShell parse errors: {}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn startup_cleanup_removes_only_stale_updater_workdirs() {
        let data = tempfile::tempdir().unwrap();
        let updater = data.path().join(".updater");
        std::fs::create_dir_all(updater.join("staging-0.2.2")).unwrap();
        std::fs::write(updater.join("staging-0.2.2").join("stellajot.exe"), b"old").unwrap();
        std::fs::create_dir_all(updater.join("rollback-0.2.2")).unwrap();
        std::fs::write(updater.join("rollback-0.2.2").join("backup.bin"), b"old").unwrap();
        std::fs::write(updater.join("download-abc.zip"), b"partial").unwrap();
        std::fs::write(updater.join("keep.txt"), b"keep").unwrap();
        std::fs::write(data.path().join("stellajot.db"), b"db").unwrap();
        std::fs::create_dir_all(data.path().join("attachments")).unwrap();
        std::fs::write(data.path().join("attachments").join("a.png"), b"img").unwrap();

        let removed = cleanup_stale_workdirs(data.path());
        assert_eq!(removed, 3);
        assert!(!updater.join("staging-0.2.2").exists());
        assert!(!updater.join("rollback-0.2.2").exists());
        assert!(!updater.join("download-abc.zip").exists());
        assert!(updater.join("keep.txt").is_file());
        assert!(data.path().join("stellajot.db").is_file());
        assert!(data.path().join("attachments").join("a.png").is_file());
    }

    #[test]
    fn local_manifest_hashes_cover_ocr_and_memory_manifest_files() {
        let root = tempfile::tempdir().unwrap();
        let install = root.path();
        let ocr_manifest = install.join("ocr").join("models").join("manifest.json");
        std::fs::create_dir_all(ocr_manifest.parent().unwrap()).unwrap();
        std::fs::write(&ocr_manifest, b"{\"files\":[]}").unwrap();
        let memory_meta = install
            .join("memory-pack")
            .join("bge-small-zh-v1.5")
            .join("pack_meta.json");
        std::fs::create_dir_all(memory_meta.parent().unwrap()).unwrap();
        std::fs::write(&memory_meta, b"{\"modelId\":\"bge\"}").unwrap();
        let (ocr_hash, memory_hash) = local_manifest_hashes(install);
        assert_eq!(ocr_hash.unwrap(), hex_encode(&Sha256::digest(b"{\"files\":[]}")));
        assert_eq!(
            memory_hash.unwrap(),
            hex_encode(&Sha256::digest(b"{\"modelId\":\"bge\"}"))
        );
    }

    #[test]
    fn updater_service_starts_idle_and_cancel_is_safe_when_not_downloading() {
        let root = tempfile::tempdir().unwrap();
        let service = UpdaterService::new(root.path().to_path_buf());
        let status = service.snapshot();
        assert_eq!(status.phase, "idle");
        assert_eq!(status.current_version, app_version::current().base_version);
        assert!(!status.available);
        assert_eq!(status.release_url, RELEASE_PAGE_URL);
        let cancelled = service.cancel_download();
        assert_eq!(cancelled.phase, "idle");
    }

    #[test]
    fn update_source_candidates_prioritize_atomgit_in_auto_mode_and_fallback_to_github() {
        assert_eq!(parse_update_source(None), UpdateSource::Auto);
        assert_eq!(parse_update_source(Some("atomgit")), UpdateSource::AtomGit);
        assert_eq!(parse_update_source(Some("GITHUB")), UpdateSource::GitHub);
        assert_eq!(parse_update_source(Some("custom")), UpdateSource::Custom);

        let auto_default = resolve_check_candidates(UpdateSource::Auto, None).unwrap();
        assert_eq!(auto_default.len(), 2);
        assert_eq!(auto_default[0].source_id, "atomgit");
        assert_eq!(auto_default[0].manifest_url, ATOMGIT_MANIFEST_URL);
        assert_eq!(auto_default[1].source_id, "github");
        assert_eq!(auto_default[1].manifest_url, MANIFEST_URL);

        let auto_custom = resolve_check_candidates(
            UpdateSource::Auto,
            Some("https://mirror.example/"),
        )
        .unwrap();
        assert_eq!(auto_custom.len(), 3);
        assert_eq!(auto_custom[0].source_id, "custom");
        assert_eq!(auto_custom[1].source_id, "atomgit");
        assert_eq!(auto_custom[2].source_id, "github");

        let only_atomgit = resolve_check_candidates(UpdateSource::AtomGit, None).unwrap();
        assert_eq!(only_atomgit.len(), 1);
        assert_eq!(only_atomgit[0].source_id, "atomgit");

        let only_github = resolve_check_candidates(UpdateSource::GitHub, None).unwrap();
        assert_eq!(only_github.len(), 1);
        assert_eq!(only_github[0].source_id, "github");
    }

    #[test]
    fn resolve_download_url_applies_custom_mirror_only_for_custom_source() {
        let atomgit_asset = "https://atomgit.com/Sandyzzx/StellaJot/releases/download/v0.5.0/stellajot-core.zip";
        assert_eq!(
            resolve_download_url(Some("atomgit"), Some("https://ghproxy.example/"), atomgit_asset)
                .unwrap(),
            atomgit_asset
        );
        let github_asset = "https://github.com/Sandyzzx/StellaJot/releases/download/v0.5.0/stellajot-core.zip";
        assert_eq!(
            resolve_download_url(Some("custom"), Some("https://ghproxy.example/"), github_asset)
                .unwrap(),
            format!("https://ghproxy.example/{github_asset}")
        );
    }
}
