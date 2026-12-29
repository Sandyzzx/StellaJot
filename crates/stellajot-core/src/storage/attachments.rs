use chrono::Utc;
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use crate::error::{ApiError, Result};
use crate::storage::models::{Attachment, AttachmentOwnerInput, AttachmentPreview, DRAFT_COLS};
use crate::storage::Database;
use crate::util::{base64_decode, base64_encode, now_ms, sha256_hex};

/// 前端粘贴/拖拽上传的单图片/通用附件大小上限（解码后 64 MiB）。
pub const MAX_ATTACHMENT_BYTES: usize = 64 * 1024 * 1024;
/// 音频附件专属大小上限（128 MiB，支持最长 120 分钟压缩录音及长语音文件导入）。
pub const MAX_AUDIO_ATTACHMENT_BYTES: usize = 128 * 1024 * 1024;
/// 长录音时长硬上限（120 分钟 = 7,200,000 ms）。
pub const MAX_AUDIO_DURATION_MS: i64 = 120 * 60 * 1000;
/// 截图标注合成图大小上限（解码后 32 MiB）与操作栈上限（§2.3）。
pub const MAX_ANNOTATION_PNG_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_ANNOTATION_JSON_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_ANNOTATION_OPS: usize = 5000;
const PNG_MAGIC: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

/// 按扩展名返回单附件字节上限：音频 128 MiB，图片/其他 64 MiB。
pub fn max_bytes_for_extension(ext: &str) -> usize {
    if is_audio_extension(ext) {
        MAX_AUDIO_ATTACHMENT_BYTES
    } else {
        MAX_ATTACHMENT_BYTES
    }
}

/// 判断扩展名（不含前导点）是否为受支持的本地音频格式。
pub fn is_audio_extension(ext: &str) -> bool {
    matches!(
        ext.trim().trim_start_matches('.').to_ascii_lowercase().as_str(),
        "wav" | "m4a" | "mp3" | "ogg" | "aac" | "webm" | "flac" | "wma" | "amr"
    )
}

pub struct AttachmentStore {
    root: PathBuf,
}

impl AttachmentStore {
    pub fn new(data_dir: impl AsRef<Path>) -> Result<Self> {
        let root = data_dir.as_ref().join("attachments");
        std::fs::create_dir_all(root.join(".tmp"))?;
        Ok(Self { root })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn absolute(&self, rel_path: &str) -> PathBuf {
        self.root
            .join(rel_path.replace('/', std::path::MAIN_SEPARATOR_STR))
    }

    /// 先写临时文件 -> SHA-256 -> 非空校验 -> 原子改名 -> 事务写 attachments。
    pub fn add_from_bytes(
        &self,
        db: &Database,
        operation_id: &str,
        owner: AttachmentOwnerInput,
        bytes: &[u8],
        extension: &str,
    ) -> Result<Attachment> {
        if bytes.is_empty() {
            return Err(ApiError::validation("附件为空，已拒绝保存"));
        }
        let digest = sha256_hex(bytes);
        let extension = sanitize_extension(extension);
        let now = Utc::now();
        let relative_dir = format!("{}/{:02}", now.format("%Y"), now.format("%m"));
        let target_dir = self.root.join(relative_dir.replace('/', std::path::MAIN_SEPARATOR_STR));
        std::fs::create_dir_all(&target_dir)?;
        let file_name = format!("{}.{}", uuid::Uuid::new_v4(), extension);
        let rel_path = format!("{relative_dir}/{file_name}");
        let target = target_dir.join(&file_name);
        let tmp = self
            .root
            .join(".tmp")
            .join(format!("{}.part", uuid::Uuid::new_v4()));

        std::fs::write(&tmp, bytes)?;
        let written = std::fs::metadata(&tmp)?.len();
        if written == 0 || written != bytes.len() as u64 {
            let _ = std::fs::remove_file(&tmp);
            return Err(ApiError::new(
                "STORAGE_ERROR",
                "附件写入不完整，已放弃本次保存",
            ));
        }
        if let Err(error) = std::fs::rename(&tmp, &target) {
            let _ = std::fs::remove_file(&tmp);
            return Err(ApiError::storage(error));
        }

        match db.add_attachment_record(operation_id, owner, &rel_path, &digest) {
            Ok(attachment) => {
                // 幂等重放返回既有附件时不留下本次重复写入的孤立文件。
                if attachment.rel_path != rel_path {
                    let _ = std::fs::remove_file(&target);
                }
                Ok(attachment)
            }
            Err(error) => {
                let _ = std::fs::remove_file(&target);
                Err(error)
            }
        }
    }

    /// 前端 `Ctrl+V` / 拖拽传入的 base64 图片或 data URL：校验非空与 64 MiB 上限后
    /// 复用 `add_from_bytes` 的原子落盘 + 事务登记 + OCR 入队路径。
    pub fn add_from_base64(
        &self,
        db: &Database,
        operation_id: &str,
        owner: AttachmentOwnerInput,
        file_name: &str,
        base64_data: &str,
    ) -> Result<Attachment> {
        let (bytes, extension) = decode_base64_upload(file_name, base64_data)?;
        self.add_from_bytes(db, operation_id, owner, &bytes, &extension)
    }

    /// 64 KiB 流式从本地路径导入附件（支持图片 ≤ 64 MiB、音频 ≤ 128 MiB），
    /// 全程边读边算 SHA-256 并原子改名落盘，彻底避免大音频全量读入内存导致 OOM。
    pub fn add_from_path(
        &self,
        db: &Database,
        operation_id: &str,
        owner: AttachmentOwnerInput,
        source: impl AsRef<Path>,
    ) -> Result<Attachment> {
        let source = source.as_ref();
        if !source.is_file() {
            return Err(ApiError::validation(format!(
                "源文件不存在：{}",
                source.display()
            )));
        }
        let extension = sanitize_extension(
            source
                .extension()
                .and_then(|value| value.to_str())
                .unwrap_or("bin"),
        );
        let limit_bytes = max_bytes_for_extension(&extension);
        let limit_mib = limit_bytes / (1024 * 1024);
        let meta_len = std::fs::metadata(source)?.len();
        if meta_len == 0 {
            return Err(ApiError::validation("附件为空，已拒绝保存"));
        }
        if meta_len > limit_bytes as u64 {
            return Err(ApiError::validation(format!(
                "附件超过 {limit_mib} MiB 上限，已拒绝保存"
            )));
        }

        let now = Utc::now();
        let relative_dir = format!("{}/{:02}", now.format("%Y"), now.format("%m"));
        let target_dir = self
            .root
            .join(relative_dir.replace('/', std::path::MAIN_SEPARATOR_STR));
        std::fs::create_dir_all(&target_dir)?;
        let file_name = format!("{}.{}", uuid::Uuid::new_v4(), extension);
        let rel_path = format!("{relative_dir}/{file_name}");
        let target = target_dir.join(&file_name);
        let tmp = self
            .root
            .join(".tmp")
            .join(format!("{}.part", uuid::Uuid::new_v4()));

        let copy_outcome = (|| -> Result<String> {
            let mut reader = std::fs::File::open(source)?;
            let mut writer = std::fs::File::create(&tmp)?;
            let mut hasher = Sha256::new();
            let mut buf = [0u8; 64 * 1024];
            let mut total: u64 = 0;
            loop {
                let n = reader.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                total = total.saturating_add(n as u64);
                if total > limit_bytes as u64 {
                    return Err(ApiError::validation(format!(
                        "附件超过 {limit_mib} MiB 上限，已拒绝保存"
                    )));
                }
                hasher.update(&buf[..n]);
                writer.write_all(&buf[..n])?;
            }
            writer.flush()?;
            if total == 0 {
                return Err(ApiError::validation("附件为空，已拒绝保存"));
            }
            let digest_bytes = hasher.finalize();
            let mut digest = String::with_capacity(64);
            for b in digest_bytes {
                use std::fmt::Write as _;
                let _ = write!(&mut digest, "{b:02x}");
            }
            Ok(digest)
        })();

        let digest = match copy_outcome {
            Ok(d) => d,
            Err(error) => {
                let _ = std::fs::remove_file(&tmp);
                return Err(error);
            }
        };

        if let Err(error) = std::fs::rename(&tmp, &target) {
            let _ = std::fs::remove_file(&tmp);
            return Err(ApiError::storage(error));
        }

        match db.add_attachment_record(operation_id, owner, &rel_path, &digest) {
            Ok(attachment) => {
                if attachment.rel_path != rel_path {
                    let _ = std::fs::remove_file(&target);
                }
                Ok(attachment)
            }
            Err(error) => {
                let _ = std::fs::remove_file(&target);
                Err(error)
            }
        }
    }

    /// 流式导入音频文件并写入时长与可选离线转写文本（自动同步全文与语义索引）。
    pub fn add_from_path_with_audio_meta(
        &self,
        db: &Database,
        operation_id: &str,
        owner: AttachmentOwnerInput,
        source: impl AsRef<Path>,
        duration_ms: Option<i64>,
        transcript_raw: Option<&str>,
    ) -> Result<Attachment> {
        let attachment = self.add_from_path(db, operation_id, owner, source)?;
        if is_audio_extension(
            attachment
                .rel_path
                .rsplit_once('.')
                .map(|(_, ext)| ext)
                .unwrap_or(""),
        ) {
            let clamped_duration = duration_ms.map(|ms| ms.clamp(0, MAX_AUDIO_DURATION_MS));
            db.set_attachment_audio_meta(&attachment.id, clamped_duration, transcript_raw)
        } else {
            Ok(attachment)
        }
    }

    pub fn copy_to(&self, rel_path: &str, destination: impl AsRef<Path>) -> Result<u64> {
        let source = self.absolute(rel_path);
        if !source.is_file() {
            return Err(ApiError::not_found(format!(
                "附件文件不存在：{rel_path}"
            )));
        }
        let destination = destination.as_ref();
        if let Some(parent) = destination.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::copy(&source, destination)?;
        Ok(std::fs::metadata(destination)?.len())
    }

    pub fn remove(&self, rel_path: &str) -> Result<bool> {
        let path = self.absolute(rel_path);
        if !path.starts_with(&self.root) {
            return Err(ApiError::validation("附件路径越界"));
        }
        if path.is_file() {
            std::fs::remove_file(path)?;
            Ok(true)
        } else {
            Ok(false)
        }
    }

    pub fn file_size(&self, rel_path: &str) -> Result<u64> {
        Ok(std::fs::metadata(self.absolute(rel_path))?.len())
    }

    pub fn digest_of(&self, rel_path: &str) -> Result<String> {
        let bytes = std::fs::read(self.absolute(rel_path))?;
        Ok(sha256_hex(&bytes))
    }

    pub fn created_at_hint(&self) -> i64 {
        now_ms()
    }
}

/// 解析标准 base64 或 `data:<mime>;base64,<payload>`，返回解码字节与安全扩展名。
pub fn decode_base64_upload(file_name: &str, base64_data: &str) -> Result<(Vec<u8>, String)> {
    let trimmed = base64_data.trim();
    if trimmed.is_empty() {
        return Err(ApiError::validation("附件内容为空，已拒绝保存"));
    }
    let (mime_hint, payload) = if let Some(rest) = trimmed.strip_prefix("data:") {
        let (meta, data) = rest
            .split_once(',')
            .ok_or_else(|| ApiError::validation("data URL 缺少逗号分隔的 base64 数据"))?;
        let lower_meta = meta.to_ascii_lowercase();
        if !lower_meta.split(';').any(|part| part.trim() == "base64") {
            return Err(ApiError::validation("仅支持 base64 编码的 data URL"));
        }
        let mime = lower_meta
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_string();
        (Some(mime), data)
    } else {
        (None, trimmed)
    };
    // 预检查：避免在明显超限时把巨量 base64 解码进内存。
    let max_base64_len = ((MAX_ATTACHMENT_BYTES as u64 + 2) / 3) * 4 + 16;
    if payload.len() as u64 > max_base64_len {
        return Err(ApiError::validation("附件超过 64 MiB 上限，已拒绝保存"));
    }
    let bytes = base64_decode(payload).map_err(ApiError::validation)?;
    if bytes.is_empty() {
        return Err(ApiError::validation("附件内容为空，已拒绝保存"));
    }
    if bytes.len() > MAX_ATTACHMENT_BYTES {
        return Err(ApiError::validation("附件超过 64 MiB 上限，已拒绝保存"));
    }
    let extension = extension_for_upload(file_name, mime_hint.as_deref());
    Ok((bytes, extension))
}

fn extension_for_upload(file_name: &str, mime_hint: Option<&str>) -> String {
    let base_name = file_name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(file_name)
        .trim();
    if let Some((_, ext)) = base_name.rsplit_once('.') {
        let cleaned: String = ext
            .chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .take(12)
            .collect::<String>()
            .to_lowercase();
        if !cleaned.is_empty() && cleaned.len() == ext.chars().count() {
            return cleaned;
        }
    }
    let mime = mime_hint.unwrap_or("").split(';').next().unwrap_or("").trim();
    let mapped = match mime {
        "image/png" => "png",
        "image/jpeg" | "image/jpg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/bmp" => "bmp",
        "image/tiff" => "tiff",
        "audio/wav" | "audio/x-wav" => "wav",
        "audio/mp4" | "audio/m4a" | "audio/x-m4a" => "m4a",
        "audio/mpeg" => "mp3",
        "audio/ogg" => "ogg",
        "audio/aac" => "aac",
        "audio/webm" => "webm",
        "audio/flac" | "audio/x-flac" => "flac",
        "audio/x-ms-wma" => "wma",
        "audio/amr" => "amr",
        _ => "bin",
    };
    mapped.to_string()
}

/// 根据附件相对路径判断媒体类型（`image` | `audio`）。
pub fn media_kind_for_rel_path(rel_path: &str) -> &'static str {
    let ext = rel_path
        .rsplit_once('.')
        .map(|(_, value)| value.to_ascii_lowercase())
        .unwrap_or_default();
    if is_audio_extension(&ext) {
        "audio"
    } else {
        "image"
    }
}

/// 受控预览 MIME：只按扩展名白名单映射，不信任文件内容里的声明。
pub fn mime_type_for_rel_path(rel_path: &str) -> &'static str {
    let ext = rel_path
        .rsplit_once('.')
        .map(|(_, value)| value.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "tif" | "tiff" => "image/tiff",
        "wav" => "audio/wav",
        "m4a" => "audio/mp4",
        "mp3" => "audio/mpeg",
        "ogg" => "audio/ogg",
        "aac" => "audio/aac",
        "webm" => "audio/webm",
        "flac" => "audio/flac",
        "wma" => "audio/x-ms-wma",
        "amr" => "audio/amr",
        "txt" => "text/plain",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}

/// 校验并返回标注成图 PNG 字节（支持纯 base64 或 `data:image/png;base64,...`）。
pub fn decode_annotation_png(png_base64: &str) -> Result<Vec<u8>> {
    let trimmed = png_base64.trim();
    if trimmed.is_empty() {
        return Err(ApiError::validation("标注成图为空，已拒绝保存"));
    }
    let payload = if let Some(rest) = trimmed.strip_prefix("data:") {
        let (meta, data) = rest
            .split_once(',')
            .ok_or_else(|| ApiError::validation("标注成图 data URL 格式无效"))?;
        let lower_meta = meta.to_ascii_lowercase();
        if !lower_meta.starts_with("image/png")
            || !lower_meta.split(';').any(|part| part.trim() == "base64")
        {
            return Err(ApiError::validation("标注成图仅支持 base64 编码的 PNG"));
        }
        data
    } else {
        trimmed
    };
    let max_b64_len = ((MAX_ANNOTATION_PNG_BYTES as u64 + 2) / 3) * 4 + 16;
    if payload.len() as u64 > max_b64_len {
        return Err(ApiError::validation("标注成图超过 32 MiB 上限，已拒绝保存"));
    }
    let bytes = base64_decode(payload).map_err(ApiError::validation)?;
    if bytes.len() < PNG_MAGIC.len() || &bytes[..8] != PNG_MAGIC {
        return Err(ApiError::validation("标注成图不是有效的 PNG 图片"));
    }
    if bytes.len() > MAX_ANNOTATION_PNG_BYTES {
        return Err(ApiError::validation("标注成图超过 32 MiB 上限，已拒绝保存"));
    }
    Ok(bytes)
}

/// 校验标注操作栈 JSON 格式、操作数与坐标数值边界（§2.3）。
pub fn validate_annotations_json(raw: &str) -> Result<String> {
    if raw.len() > MAX_ANNOTATION_JSON_BYTES {
        return Err(ApiError::validation("标注操作数据过大，已拒绝保存"));
    }
    let value: serde_json::Value = serde_json::from_str(raw)
        .map_err(|e| ApiError::validation(format!("标注操作数据不是有效 JSON：{e}")))?;
    let ops = match &value {
        serde_json::Value::Object(map) => map
            .get("ops")
            .and_then(|v| v.as_array())
            .ok_or_else(|| ApiError::validation("标注操作数据缺少 ops 数组"))?,
        serde_json::Value::Array(arr) => arr,
        _ => return Err(ApiError::validation("标注操作数据必须是对象或数组")),
    };
    if ops.len() > MAX_ANNOTATION_OPS {
        return Err(ApiError::validation(format!(
            "标注操作过多（最多 {MAX_ANNOTATION_OPS} 笔）"
        )));
    }
    // 校验数值坐标不含 NaN/Inf 或异常大值（防止破坏画布渲染）。
    fn check_numbers(val: &serde_json::Value) -> Result<()> {
        match val {
            serde_json::Value::Number(num) => {
                if let Some(f) = num.as_f64() {
                    if !f.is_finite() || f.abs() > 100_000.0 {
                        return Err(ApiError::validation("标注坐标超出合法范围"));
                    }
                }
            }
            serde_json::Value::Array(items) => {
                for item in items {
                    check_numbers(item)?;
                }
            }
            serde_json::Value::Object(map) => {
                for v in map.values() {
                    check_numbers(v)?;
                }
            }
            _ => {}
        }
        Ok(())
    }
    check_numbers(&value)?;
    Ok(serde_json::to_string(&value)?)
}

fn ocr_appears_in_note_body(note_body: &str, ocr_text: &str) -> bool {
    let body = note_body.trim();
    if body.is_empty() {
        return false;
    }
    for line in ocr_text.lines() {
        let trimmed = line.trim();
        if trimmed.chars().count() >= 4 && body.contains(trimmed) {
            return true;
        }
    }
    false
}

impl Database {
    /// 按附件 ID 从数据库与受控附件目录读取缩略图/原图 data URL（默认优先返回标注成图）。
    pub fn read_attachment_preview(&self, attachment_id: &str) -> Result<AttachmentPreview> {
        self.read_attachment_preview_with_options(attachment_id, false)
    }

    /// `prefer_original = false` 时优先返回已保存的标注成图（用于卡片/预览）；
    /// `prefer_original = true` 时强制返回未标注原图（供标注编辑器重绘叠加层）。
    /// 若受保护的标注成图文件缺失，绝不回退泄露原图。
    pub fn read_attachment_preview_with_options(
        &self,
        attachment_id: &str,
        prefer_original: bool,
    ) -> Result<AttachmentPreview> {
        let (attachment, note_body, file_path) =
            self.resolve_attachment_preview(attachment_id, prefer_original)?;
        let bytes = std::fs::read(&file_path).map_err(|_| ApiError::not_found("附件文件不可读取"))?;
        let mime_type = mime_type_for_rel_path(file_path.to_string_lossy().as_ref());
        let data_url = format!("data:{mime_type};base64,{}", base64_encode(&bytes));
        let ocr_text = attachment
            .ocr_edited
            .as_deref()
            .or(attachment.ocr_raw.as_deref())
            .unwrap_or("");
        let has_ocr_text = !ocr_text.trim().is_empty();
        let ocr_inserted_in_note = has_ocr_text
            && note_body
                .as_deref()
                .map(|body| ocr_appears_in_note_body(body, ocr_text))
                .unwrap_or(false);
        Ok(AttachmentPreview {
            mime_type: mime_type.to_string(),
            data_url,
            rel_path: attachment.rel_path,
            version: attachment.version,
            has_annotation: attachment.annotated_rel_path.is_some(),
            annotations_json: attachment.annotations_json,
            ocr_external_blocked: attachment.ocr_external_blocked,
            has_ocr_text,
            note_id: attachment.note_id,
            ocr_inserted_in_note,
            media_kind: attachment.media_kind,
            duration_ms: attachment.duration_ms,
        })
    }

    /// 零 Base64 二进制流读取（供鸿蒙 ArkWeb `WebSchemeHandler /__media/normal/<id>` 使用）。
    pub fn read_attachment_preview_bytes(
        &self,
        attachment_id: &str,
        prefer_original: bool,
    ) -> Result<(String, Vec<u8>)> {
        let (_, _, file_path) = self.resolve_attachment_preview(attachment_id, prefer_original)?;
        let bytes = std::fs::read(&file_path).map_err(|_| ApiError::not_found("附件文件不可读取"))?;
        let mime_type = mime_type_for_rel_path(file_path.to_string_lossy().as_ref()).to_string();
        Ok((mime_type, bytes))
    }

    /// 写入语音附件的时长与离线转写文本（复用 `ocr_raw` 使其自动进入全文/语义索引）。
    pub fn set_attachment_audio_meta(
        &self,
        attachment_id: &str,
        duration_ms: Option<i64>,
        transcript_raw: Option<&str>,
    ) -> Result<Attachment> {
        let transcript = transcript_raw
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let status = if transcript.is_some() { "done" } else { "skipped" };
        self.with_tx(|tx| {
            let changed = tx.execute(
                "UPDATE attachments
                 SET media_kind = 'audio',
                     duration_ms = COALESCE(?1, duration_ms),
                     ocr_raw = COALESCE(?2, ocr_raw),
                     ocr_status = CASE WHEN ?2 IS NOT NULL THEN ?3 ELSE ocr_status END,
                     model_version = CASE WHEN ?2 IS NOT NULL THEN 'core-speech-offline' ELSE model_version END,
                     version = version + 1
                 WHERE id = ?4 AND deleted_at IS NULL",
                rusqlite::params![duration_ms, transcript, status, attachment_id],
            )?;
            if changed == 0 {
                return Err(ApiError::not_found(format!("附件 {attachment_id} 不存在")));
            }
            let sql = format!(
                "SELECT {} FROM attachments WHERE id = ?1",
                crate::storage::models::ATTACHMENT_COLS
            );
            let updated = tx.query_row(
                &sql,
                rusqlite::params![attachment_id],
                crate::storage::models::attachment_from_row,
            )?;
            crate::storage::writer::sync_attachment_doc(tx, &updated)?;
            Ok(updated)
        })
    }

    // The independent viewer reads the pixels itself. Validate ownership and
    // readability here without allocating a second full base64 image.
    pub fn validate_attachment_preview(&self, attachment_id: &str) -> Result<()> {
        let (_, _, path) = self.resolve_attachment_preview(attachment_id, false)?;
        std::fs::File::open(path).map_err(|_| ApiError::not_found("附件文件不可读取"))?;
        Ok(())
    }

    fn resolve_attachment_preview(
        &self,
        attachment_id: &str,
        prefer_original: bool,
    ) -> Result<(Attachment, Option<String>, PathBuf)> {
        let attachment = self
            .with_conn(|conn| {
                use rusqlite::OptionalExtension;
                let sql = format!(
                    "SELECT {} FROM attachments WHERE id = ?1",
                    crate::storage::models::ATTACHMENT_COLS
                );
                let row = conn
                    .query_row(
                        &sql,
                        rusqlite::params![attachment_id],
                        crate::storage::models::attachment_from_row,
                    )
                    .optional()?;
                Ok(row)
            })?
            .ok_or_else(|| ApiError::not_found(format!("附件 {attachment_id} 不存在")))?;
        if attachment.deleted_at.is_some() {
            return Err(ApiError::not_found(format!("附件 {attachment_id} 已在回收站")));
        }
        let mut note_body: Option<String> = None;
        match (&attachment.note_id, &attachment.draft_id) {
            (Some(note_id), None) => {
                let note = self
                    .with_conn(|conn| {
                        use rusqlite::OptionalExtension;
                        let sql = format!(
                            "SELECT {} FROM notes WHERE id = ?1",
                            crate::storage::models::NOTE_COLS
                        );
                        Ok(conn
                            .query_row(
                                &sql,
                                rusqlite::params![note_id],
                                crate::storage::models::note_from_row,
                            )
                            .optional()?)
                    })?
                    .ok_or_else(|| ApiError::not_found("附件所属便签不存在"))?;
                if note.deleted_at.is_some() {
                    return Err(ApiError::not_found("附件所属便签已在回收站"));
                }
                note_body = Some(note.body);
            }
            (None, Some(draft_id)) => {
                let exists = self.with_conn(|conn| {
                    use rusqlite::OptionalExtension;
                    let sql = format!("SELECT {DRAFT_COLS} FROM drafts WHERE id = ?1");
                    Ok(conn
                        .query_row(
                            &sql,
                            rusqlite::params![draft_id],
                            crate::storage::models::draft_from_row,
                        )
                        .optional()?
                        .is_some())
                })?;
                if !exists {
                    return Err(ApiError::not_found("附件所属草稿不存在"));
                }
            }
            _ => return Err(ApiError::not_found("附件归属无效")),
        }
        let store = AttachmentStore::new(self.data_dir())?;
        let root = store.root().canonicalize()?;
        let rel_to_read = if !prefer_original {
            if let Some(annotated_rel) = attachment
                .annotated_rel_path
                .as_deref()
                .filter(|v| !v.trim().is_empty())
            {
                annotated_rel
            } else {
                &attachment.rel_path
            }
        } else {
            &attachment.rel_path
        };
        let file_path = store
            .absolute(rel_to_read)
            .canonicalize()
            .map_err(|_| {
                if !prefer_original && attachment.annotated_rel_path.is_some() {
                    ApiError::not_found("受保护的标注成图文件缺失")
                } else {
                    ApiError::not_found("附件原图文件不存在")
                }
            })?;
        if !file_path.starts_with(&root) {
            return Err(ApiError::not_found("附件原图路径越界"));
        }
        Ok((attachment, note_body, file_path))
    }

    /// 保存截图标注：先落盘并校验成图 PNG，再在单事务中更新附件标注引用与遮挡外发限制。
    /// 绝不修改原图 rel_path/digest，也不重跑 OCR（§2.2, §2.3）。
    pub fn save_attachment_annotation(
        &self,
        operation_id: &str,
        attachment_id: &str,
        base_version: i64,
        png_base64: &str,
        annotations_json: &str,
        has_redaction: bool,
    ) -> Result<Attachment> {
        let png_bytes = decode_annotation_png(png_base64)?;
        let normalized_json = validate_annotations_json(annotations_json)?;
        let digest = sha256_hex(&png_bytes);

        let store = AttachmentStore::new(self.data_dir())?;
        let annotated_dir = store.root().join("annotated");
        std::fs::create_dir_all(&annotated_dir)?;
        let file_name = format!("{}.png", uuid::Uuid::new_v4());
        let new_rel_path = format!("annotated/{file_name}");
        let target = annotated_dir.join(&file_name);
        let tmp = store
            .root()
            .join(".tmp")
            .join(format!("{}.ann.part", uuid::Uuid::new_v4()));

        std::fs::write(&tmp, &png_bytes)?;
        let written = std::fs::metadata(&tmp)?.len();
        if written == 0 || written != png_bytes.len() as u64 {
            let _ = std::fs::remove_file(&tmp);
            return Err(ApiError::new(
                "STORAGE_ERROR",
                "标注成图写入不完整，已放弃本次保存",
            ));
        }
        if let Err(error) = std::fs::rename(&tmp, &target) {
            let _ = std::fs::remove_file(&tmp);
            return Err(ApiError::storage(error));
        }

        let attachment_id = attachment_id.to_string();
        let rel_for_tx = new_rel_path.clone();
        let result = self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            use crate::storage::models::{DomainEvent, DomainEventName};
            use crate::storage::writer::{attachment_value, fetch_attachment, fetch_draft, fetch_note};
            use crate::storage::{next_version, record_history};
            use rusqlite::params;

            let before = fetch_attachment(tx, &attachment_id)?
                .ok_or_else(|| ApiError::not_found(format!("附件 {attachment_id} 不存在")))?;
            if before.deleted_at.is_some() {
                return Err(ApiError::not_found("附件已在回收站，不能保存标注"));
            }
            if before.version != base_version {
                return Err(ApiError::conflict(before.version));
            }
            // 校验宿主便签或草稿仍然有效，防止来源已删时写回（§2.3）。
            match (&before.note_id, &before.draft_id) {
                (Some(note_id), None) => {
                    let note = fetch_note(tx, note_id)?
                        .ok_or_else(|| ApiError::not_found("附件所属便签不存在"))?;
                    if note.deleted_at.is_some() {
                        return Err(ApiError::not_found("附件所属便签已在回收站，不能保存标注"));
                    }
                }
                (None, Some(draft_id)) => {
                    if fetch_draft(tx, draft_id)?.is_none() {
                        return Err(ApiError::not_found("附件所属草稿已不存在，不能保存标注"));
                    }
                }
                _ => return Err(ApiError::not_found("附件归属无效")),
            }

            let version = next_version(before.version);
            let next_blocked = before.ocr_external_blocked || has_redaction;
            tx.execute(
                "UPDATE attachments
                 SET annotated_rel_path=?1, annotations_json=?2, annotation_digest=?3,
                     ocr_external_blocked=?4, version=?5
                 WHERE id=?6",
                params![
                    rel_for_tx,
                    normalized_json,
                    digest,
                    next_blocked as i64,
                    version,
                    attachment_id
                ],
            )?;
            let after = fetch_attachment(tx, &attachment_id)?.expect("附件必须存在");
            record_history(
                tx,
                op,
                batch,
                "user",
                "attachment",
                &attachment_id,
                Some(before.version),
                Some(version),
                Some(attachment_value(&before)),
                Some(attachment_value(&after)),
            )?;
            let mut events = vec![DomainEvent::new(DomainEventName::Ocr, &attachment_id, version)];
            if let Some(note_id) = after.note_id.as_deref() {
                events.push(DomainEvent::new(DomainEventName::Note, note_id, version));
            }
            Ok((after, events))
        });

        match result {
            Ok(attachment) => {
                // 幂等重放命中既有记录时清理本次多余的临时成图文件。
                if attachment.annotated_rel_path.as_deref() != Some(new_rel_path.as_str()) {
                    let _ = std::fs::remove_file(&target);
                }
                Ok(attachment)
            }
            Err(error) => {
                let _ = std::fs::remove_file(&target);
                Err(error)
            }
        }
    }

    /// 还原原图：清除当前标注成图与操作栈引用，可撤销；
    /// 按 §2.2 独立保留 `ocr_external_blocked`，绝不因还原原图自动重新放开外部 OCR 读取。
    pub fn clear_attachment_annotation(
        &self,
        operation_id: &str,
        attachment_id: &str,
        base_version: i64,
    ) -> Result<Attachment> {
        let attachment_id = attachment_id.to_string();
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            use crate::storage::models::{DomainEvent, DomainEventName};
            use crate::storage::writer::{attachment_value, fetch_attachment};
            use crate::storage::{next_version, record_history};
            use rusqlite::params;

            let before = fetch_attachment(tx, &attachment_id)?
                .ok_or_else(|| ApiError::not_found(format!("附件 {attachment_id} 不存在")))?;
            if before.deleted_at.is_some() {
                return Err(ApiError::not_found("附件已在回收站"));
            }
            if before.version != base_version {
                return Err(ApiError::conflict(before.version));
            }
            let version = next_version(before.version);
            tx.execute(
                "UPDATE attachments
                 SET annotated_rel_path=NULL, annotations_json=NULL, annotation_digest=NULL, version=?1
                 WHERE id=?2",
                params![version, attachment_id],
            )?;
            let after = fetch_attachment(tx, &attachment_id)?.expect("附件必须存在");
            record_history(
                tx,
                op,
                batch,
                "user",
                "attachment",
                &attachment_id,
                Some(before.version),
                Some(version),
                Some(attachment_value(&before)),
                Some(attachment_value(&after)),
            )?;
            let mut events = vec![DomainEvent::new(DomainEventName::Ocr, &attachment_id, version)];
            if let Some(note_id) = after.note_id.as_deref() {
                events.push(DomainEvent::new(DomainEventName::Note, note_id, version));
            }
            Ok((after, events))
        })
    }

    /// 由用户在附件详情中显式切换该附件的 OCR 外发限制（§2.2）。
    pub fn set_attachment_ocr_external_blocked(
        &self,
        operation_id: &str,
        attachment_id: &str,
        base_version: i64,
        blocked: bool,
    ) -> Result<Attachment> {
        let attachment_id = attachment_id.to_string();
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            use crate::storage::models::{DomainEvent, DomainEventName};
            use crate::storage::writer::{attachment_value, fetch_attachment};
            use crate::storage::{next_version, record_history};
            use rusqlite::params;

            let before = fetch_attachment(tx, &attachment_id)?
                .ok_or_else(|| ApiError::not_found(format!("附件 {attachment_id} 不存在")))?;
            if before.deleted_at.is_some() {
                return Err(ApiError::not_found("附件已在回收站"));
            }
            if before.version != base_version {
                return Err(ApiError::conflict(before.version));
            }
            let version = next_version(before.version);
            tx.execute(
                "UPDATE attachments SET ocr_external_blocked=?1, version=?2 WHERE id=?3",
                params![blocked as i64, version, attachment_id],
            )?;
            let after = fetch_attachment(tx, &attachment_id)?.expect("附件必须存在");
            record_history(
                tx,
                op,
                batch,
                "user",
                "attachment",
                &attachment_id,
                Some(before.version),
                Some(version),
                Some(attachment_value(&before)),
                Some(attachment_value(&after)),
            )?;
            let events = vec![DomainEvent::new(DomainEventName::Ocr, &attachment_id, version)];
            Ok((after, events))
        })
    }
}

fn sanitize_extension(extension: &str) -> String {
    let cleaned: String = extension
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(12)
        .collect::<String>()
        .to_lowercase();
    if cleaned.is_empty() {
        "bin".to_string()
    } else {
        cleaned
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::models::{CreateNoteInput, OcrPayload, SaveDraftInput};
    use crate::storage::Database;
    use tempfile::tempdir;

    fn setup() -> (tempfile::TempDir, Database, AttachmentStore) {
        let dir = tempdir().unwrap();
        let db = Database::open(dir.path().join("t.db"), dir.path()).unwrap();
        let store = AttachmentStore::new(dir.path()).unwrap();
        (dir, db, store)
    }

    #[test]
    fn draft_attachment_moves_to_note_atomically() {
        let (_dir, db, store) = setup();
        let draft = db
            .save_draft(
                "op-draft",
                SaveDraftInput {
                    owner_key: "quickbar".into(),
                    body: "截图里的报价".into(),
                    context_json: "{}".into(),
                    local_only: false,
                    base_version: None,
                },
            )
            .unwrap();
        let attachment = store
            .add_from_bytes(
                &db,
                "op-attach",
                AttachmentOwnerInput {
                    draft_id: Some(draft.id.clone()),
                    note_id: None,
                },
                b"fake-png-bytes",
                "png",
            )
            .unwrap();
        assert!(store.absolute(&attachment.rel_path).is_file());
        assert_eq!(store.digest_of(&attachment.rel_path).unwrap(), attachment.digest);
        assert_eq!(attachment.draft_id.as_deref(), Some(draft.id.as_str()));

        let job = db.list_pending_ocr_jobs(1).unwrap().pop().unwrap();
        db.claim_ocr_job(&job.id).unwrap().unwrap();
        let note = db
            .commit_draft_to_note(
                "op-commit",
                &draft.id,
                draft.version,
                CreateNoteInput {
                    title: "聊天截图".into(),
                    body: String::new(),
                    ..Default::default()
                },
            )
            .unwrap();
        let attachments = db.list_attachments(Some(&note.id), None).unwrap();
        assert_eq!(attachments.len(), 1);
        assert_eq!(attachments[0].note_id.as_deref(), Some(note.id.as_str()));
        assert_eq!(db.get_note(&note.id).unwrap().cover_id.as_deref(), Some(attachment.id.as_str()));
        assert!(attachments[0].draft_id.is_none());
        assert!(db.get_draft("quickbar").unwrap().is_none());
        let payload=OcrPayload{text:"报价".into(),lines_json:"[]".into(),model_version:"test".into(),status:"done".into()};
        let stale=db.apply_ocr_result("old", &attachment.id,attachment.version,&attachment.digest,payload.clone()).unwrap();
        assert!(!stale.applied);
        assert!(db.apply_captured_ocr("promoted", &attachment,payload).unwrap().applied);
        assert_eq!(db.get_attachment(&attachment.id).unwrap().ocr_status,"done");
        assert_eq!(db.count_all("jobs").unwrap(), 1);
        assert_eq!(note.body, "截图里的报价");
    }

    #[test]
    fn late_ocr_after_delete_is_discarded_without_index() {
        let (_dir, db, store) = setup();
        let note = db
            .create_note(
                "op-note",
                CreateNoteInput {
                    body: "待删图".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        let attachment = store
            .add_from_bytes(
                &db,
                "op-a",
                AttachmentOwnerInput {
                    draft_id: None,
                    note_id: Some(note.id.clone()),
                },
                b"image-bytes",
                "png",
            )
            .unwrap();
        db.delete_note("op-del", &note.id, note.version).unwrap();
        let outcome = db
            .apply_ocr_result(
                "op-ocr-late",
                &attachment.id,
                attachment.version,
                &attachment.digest,
                OcrPayload {
                    text: "周五前请老王确认报价单".into(),
                    lines_json: "[]".into(),
                    model_version: "pp-ocrv6-tiny".into(),
                    status: "done".into(),
                },
            )
            .unwrap();
        assert!(!outcome.applied);
        assert_eq!(outcome.reason.as_deref(), Some("attachment_deleted"));
        assert_eq!(db.search_docs_for_source("attachment", &attachment.id).unwrap(), None);
        let hits = db
            .search(&crate::storage::models::SearchQuery {
                text: "老王".into(),
                ..Default::default()
            })
            .unwrap();
        assert!(hits.hits.is_empty());
    }

    #[test]
    fn reocr_does_not_overwrite_manual_edit() {
        let (_dir, db, store) = setup();
        let note = db
            .create_note(
                "op-note",
                CreateNoteInput {
                    body: "截图".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        let attachment = store
            .add_from_bytes(
                &db,
                "op-a",
                AttachmentOwnerInput {
                    draft_id: None,
                    note_id: Some(note.id.clone()),
                },
                b"image-bytes",
                "png",
            )
            .unwrap();
        db.apply_ocr_result(
            "op-ocr-1",
            &attachment.id,
            attachment.version,
            &attachment.digest,
            OcrPayload {
                text: "原始识别 老王 报价".into(),
                lines_json: "[]".into(),
                model_version: "pp-ocrv6-tiny".into(),
                status: "done".into(),
            },
        )
        .unwrap();
        let after_first = db.get_attachment(&attachment.id).unwrap();
        db.update_ocr_text(
            "op-edit",
            &attachment.id,
            after_first.version,
            "人工修订：老王确认报价单",
        )
        .unwrap();
        let after_edit = db.get_attachment(&attachment.id).unwrap();
        db.apply_ocr_result(
            "op-ocr-2",
            &attachment.id,
            after_edit.version,
            &after_edit.digest,
            OcrPayload {
                text: "第二次原始识别 完全不同".into(),
                lines_json: "[]".into(),
                model_version: "pp-ocrv6-tiny".into(),
                status: "done".into(),
            },
        )
        .unwrap();
        let final_attachment = db.get_attachment(&attachment.id).unwrap();
        assert_eq!(
            final_attachment.ocr_edited.as_deref(),
            Some("人工修订：老王确认报价单")
        );
        assert!(final_attachment
            .ocr_raw
            .as_deref()
            .unwrap()
            .contains("第二次原始识别"));
        let hits = db
            .search(&crate::storage::models::SearchQuery {
                text: "人工修订".into(),
                ..Default::default()
            })
            .unwrap();
        assert!(hits.hits.iter().any(|hit| hit.source_id == attachment.id));
    }

    #[test]
    fn edit_draft_commit_updates_note_atomically_and_undo_restores_both_sides() {
        let (_dir, db, store) = setup();
        let note = db
            .create_note(
                "op-create",
                CreateNoteInput {
                    body: "原正文".into(),
                    day: Some("2026-12-21".into()),
                    color: "ivory".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        let draft = db
            .save_draft(
                "op-edit-draft",
                SaveDraftInput {
                    owner_key: format!("edit:{}", note.id),
                    body: "修改后的正文".into(),
                    context_json: r#"{"color":"coral","day":"2026-12-21"}"#.into(),
                    local_only: false,
                    base_version: None,
                },
            )
            .unwrap();
        let attachment = store
            .add_from_bytes(
                &db,
                "op-edit-attach",
                AttachmentOwnerInput {
                    draft_id: Some(draft.id.clone()),
                    note_id: None,
                },
                b"edit-image",
                "png",
            )
            .unwrap();
        let updated = db
            .commit_draft_to_note_update(
                "op-commit-update",
                &draft.id,
                draft.version,
                &note.id,
                note.version,
                crate::storage::models::NotePatch {
                    body: Some("修改后的正文".into()),
                    color: Some("coral".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(updated.body, "修改后的正文");
        assert_eq!(updated.color, "coral");
        assert_eq!(updated.version, note.version + 1);
        assert!(db.get_draft(&format!("edit:{}", note.id)).unwrap().is_none());
        let moved = db.get_attachment(&attachment.id).unwrap();
        assert_eq!(moved.note_id.as_deref(), Some(note.id.as_str()));
        assert!(moved.draft_id.is_none());

        // 撤销本次编辑提交：便签回退，草稿与草稿附件归属一并恢复。
        let batch = db
            .batch_id_for_operation("op-commit-update")
            .unwrap()
            .expect("批次存在");
        db.undo_batch(&batch).unwrap();
        let restored_note = db.get_note(&note.id).unwrap();
        assert_eq!(restored_note.body, "原正文");
        assert_eq!(restored_note.color, "ivory");
        let restored_draft = db
            .get_draft(&format!("edit:{}", note.id))
            .unwrap()
            .expect("编辑草稿已恢复");
        assert_eq!(restored_draft.body, "修改后的正文");
        let restored_attach = db.get_attachment(&attachment.id).unwrap();
        assert_eq!(restored_attach.draft_id.as_deref(), Some(restored_draft.id.as_str()));
        assert!(restored_attach.note_id.is_none());

        // 后续版本存在时禁止覆盖式撤销。
        let again = db.get_note(&note.id).unwrap();
        let touched = db
            .update_note(
                "op-later-edit",
                &note.id,
                again.version,
                crate::storage::models::NotePatch {
                    body: Some("后续新版本".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(touched.body, "后续新版本");
        let second_draft = db
            .save_draft(
                "op-edit-draft-2",
                SaveDraftInput {
                    owner_key: format!("edit:{}", note.id),
                    body: "再改一次".into(),
                    context_json: "{}".into(),
                    local_only: false,
                    base_version: None,
                },
            )
            .unwrap();
        let second_commit = db
            .commit_draft_to_note_update(
                "op-commit-update-2",
                &second_draft.id,
                second_draft.version,
                &note.id,
                touched.version,
                crate::storage::models::NotePatch {
                    body: Some("再改一次".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(second_commit.version, touched.version + 1);
        db.update_note(
            "op-newer",
            &note.id,
            second_commit.version,
            crate::storage::models::NotePatch {
                body: Some("编辑提交后又被修改".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let batch2 = db
            .batch_id_for_operation("op-commit-update-2")
            .unwrap()
            .unwrap();
        let conflict = db.undo_batch(&batch2).unwrap_err();
        assert_eq!(conflict.code, "UNDO_CONFLICT");
        assert_eq!(db.get_note(&note.id).unwrap().body, "编辑提交后又被修改");
    }

    #[test]
    fn deleting_attachment_cancels_ocr_and_discards_late_result() {
        let (_dir, db, store) = setup();
        let draft = db
            .save_draft(
                "op-draft",
                SaveDraftInput {
                    owner_key: "new:quick:2026-12-21".into(),
                    body: "截图待删".into(),
                    context_json: "{}".into(),
                    local_only: false,
                    base_version: None,
                },
            )
            .unwrap();
        let attachment = store
            .add_from_bytes(
                &db,
                "op-attach",
                AttachmentOwnerInput {
                    draft_id: Some(draft.id.clone()),
                    note_id: None,
                },
                b"delete-image",
                "png",
            )
            .unwrap();
        db.delete_attachment("op-delete-attach", &attachment.id, attachment.version)
            .unwrap();
        let after = db.get_attachment(&attachment.id).unwrap();
        assert!(after.deleted_at.is_some());
        assert_eq!(after.version, attachment.version + 1);
        assert!(db.list_attachments(None, Some(&draft.id)).unwrap().is_empty());
        let pending = db.list_pending_ocr_jobs(10).unwrap();
        assert!(pending.is_empty());
        let late = db
            .apply_ocr_result(
                "op-late",
                &attachment.id,
                after.version,
                &after.digest,
                OcrPayload {
                    text: "迟到识别文本".into(),
                    lines_json: "[]".into(),
                    model_version: "test".into(),
                    status: "done".into(),
                },
            )
            .unwrap();
        assert!(!late.applied);
        assert_eq!(late.reason.as_deref(), Some("attachment_deleted"));
        assert_eq!(db.search_docs_for_source("attachment", &attachment.id).unwrap(), None);
    }

    #[test]
    fn undo_new_note_restores_draft_and_renames_when_owner_key_has_new_input() {
        let (_dir, db, _store) = setup();
        let draft = db
            .save_draft(
                "op-draft-old",
                SaveDraftInput {
                    owner_key: "new:dock:2026-12-21".into(),
                    body: "原稿文字".into(),
                    context_json: r#"{"color":"coral","day":"2026-12-21"}"#.into(),
                    local_only: false,
                    base_version: None,
                },
            )
            .unwrap();
        let note = db
            .commit_draft_to_note(
                "op-commit-new",
                &draft.id,
                draft.version,
                CreateNoteInput {
                    body: "原稿文字".into(),
                    day: Some("2026-12-21".into()),
                    color: "coral".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        let current = db
            .save_draft(
                "op-draft-new",
                SaveDraftInput {
                    owner_key: "new:dock:2026-12-21".into(),
                    body: "新输入文字".into(),
                    context_json: "{}".into(),
                    local_only: false,
                    base_version: None,
                },
            )
            .unwrap();
        let batch = db.batch_id_for_operation("op-commit-new").unwrap().unwrap();
        db.undo_batch(&batch).unwrap();
        let deleted = db.get_note(&note.id).unwrap();
        assert!(deleted.deleted_at.is_some());
        // 当前新草稿保持不变；原始草稿改名为 recovered:* 退回草稿箱。
        let kept = db.get_draft("new:dock:2026-12-21").unwrap().unwrap();
        assert_eq!(kept.id, current.id);
        assert_eq!(kept.body, "新输入文字");
        let drafts = db.list_drafts().unwrap();
        assert_eq!(drafts.len(), 2);
        let recovered = drafts
            .iter()
            .find(|item| item.owner_key.starts_with("recovered:new:dock:2026-12-21:"))
            .expect("被占用 owner_key 的原稿应改名退回草稿箱");
        assert_eq!(recovered.body, "原稿文字");
        assert!(recovered.context_json.contains("coral"));
    }

    #[test]
    fn streaming_audio_import_supports_extended_formats_and_audio_meta() {
        let (dir, db, store) = setup();
        assert_eq!(MAX_AUDIO_ATTACHMENT_BYTES, 128 * 1024 * 1024);
        assert_eq!(MAX_AUDIO_DURATION_MS, 120 * 60 * 1000);
        for ext in ["wav", "m4a", "mp3", "aac", "ogg", "webm", "flac", "wma", "amr"] {
            assert!(is_audio_extension(ext), "{ext} 应识别为音频扩展名");
            assert_eq!(max_bytes_for_extension(ext), MAX_AUDIO_ATTACHMENT_BYTES);
        }
        assert_eq!(max_bytes_for_extension("png"), MAX_ATTACHMENT_BYTES);

        let note = db
            .create_note(
                "op-audio-note",
                CreateNoteInput {
                    body: "会议录音".into(),
                    day: Some("2026-12-29".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        let src = dir.path().join("meeting.flac");
        std::fs::write(&src, b"fLaC\x00\x00\x00\x22synthetic-audio-stream").unwrap();
        let att = store
            .add_from_path_with_audio_meta(
                &db,
                "op-audio-import",
                AttachmentOwnerInput {
                    note_id: Some(note.id.clone()),
                    draft_id: None,
                },
                &src,
                Some(95_000),
                Some("明天上午十点同步评审"),
            )
            .unwrap();
        assert_eq!(att.media_kind, "audio");
        assert_eq!(att.duration_ms, Some(95_000));
        assert_eq!(att.ocr_status, "done");
        assert_eq!(att.ocr_raw.as_deref(), Some("明天上午十点同步评审"));
        assert!(att.rel_path.ends_with(".flac"));
    }
}
