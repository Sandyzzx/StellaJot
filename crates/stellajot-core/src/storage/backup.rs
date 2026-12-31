use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap};
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use crate::error::{ApiError, Result};
use crate::storage::migrations::LATEST_SCHEMA_VERSION;
use crate::storage::models::{
    attachment_from_row, item_from_row, note_from_row, BackupEntry, BackupInspection, BackupReport,
    ExportReport, InPlaceRestoreReport, RestoreReport, ATTACHMENT_COLS, ITEM_COLS, NOTE_COLS,
};
use crate::storage::zip_archive::{
    should_compress_archive_name, validate_archive_name, ZipReader, ZipWriter,
};
use crate::storage::{integrity_check, read_setting_i64, resolve_safe_rel_path, Database};
use crate::util::{now_ms, sha256_hex};

/// 备份归档格式版本（独立于数据库 Schema 版本；v1 为旧目录备份，v2 为单文件 ZIP）。
pub const BACKUP_FORMAT_VERSION: i64 = 2;
const MANAGED_ZIP_PREFIX: &str = "星便签备份-";
const PENDING_RESTORE_FILE: &str = ".pending-restore.json";
const MAX_MANIFEST_BYTES: usize = 16 * 1024 * 1024;

/// 备份、恢复（以及后续私密空间重置）进程内互斥锁（§3.3）。
pub fn backup_restore_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManifestAttachment {
    rel_path: String,
    sha256: String,
    bytes: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupManifest {
    #[serde(default = "default_format_version")]
    format_version: i64,
    schema_version: i64,
    created_at: i64,
    app_version: String,
    db_file: String,
    #[serde(default)]
    db_sha256: Option<String>,
    #[serde(default)]
    db_bytes: Option<i64>,
    note_count: i64,
    item_count: i64,
    policy_version: i64,
    attachments: Vec<ManifestAttachment>,
    /// P4 §3.2：私密空间加密附件仅以无语义相对路径（`private_attachments/<uuid>.enc`）参与完整性校验；
    /// 清单绝不记录私密便签条数或任何明文元数据。
    #[serde(default)]
    private_files: Vec<ManifestAttachment>,
    #[serde(default)]
    missing_attachments: Vec<String>,
}

fn default_format_version() -> i64 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingRestoreMarker {
    restored_from: String,
    staged_dir: String,
    schema_version: i64,
    attachment_count: i64,
    format: String,
    created_at: i64,
}

fn is_managed_zip_name(name: &str) -> bool {
    name.starts_with(MANAGED_ZIP_PREFIX) && name.to_ascii_lowercase().ends_with(".zip")
}

fn sanitize_snapshot_db(conn: &Connection) -> Result<()> {
    // 剔除运行队列、可重建派生索引与活动 MCP 访问凭据，并在快照中关闭 MCP 开关（§3.2, §3.4）。
    let _ = conn.execute("DELETE FROM jobs WHERE state IN ('queued','running')", []);
    let _ = conn.execute("DELETE FROM memory_vectors", []);
    let _ = conn.execute("DELETE FROM memory_vector_chunks", []);
    let _ = conn.execute("DELETE FROM mcp_clients", []);
    for key in ["mcp.enabled", "mcp.read_enabled", "mcp.write_enabled"] {
        let _ = conn.execute(
            "INSERT INTO settings(key, value_json) VALUES(?1, 'false')
             ON CONFLICT(key) DO UPDATE SET value_json = 'false'",
            params![key],
        );
    }
    Ok(())
}

/// 从同一份数据库快照枚举所有需要随包保存的附件相对路径（原图 + 标注成图 + 撤销历史成图）。
/// 返回 `(required_paths, optional_history_paths)`。
fn collect_snapshot_attachment_paths(conn: &Connection) -> Result<(BTreeSet<String>, BTreeSet<String>)> {
    let mut required = BTreeSet::new();
    {
        let mut stmt = conn.prepare("SELECT rel_path, annotated_rel_path FROM attachments")?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })?;
        for row in rows {
            let (rel_path, annotated) = row?;
            if !rel_path.trim().is_empty() {
                required.insert(rel_path);
            }
            if let Some(ann) = annotated.filter(|v| !v.trim().is_empty()) {
                required.insert(ann);
            }
        }
    }
    let mut optional = BTreeSet::new();
    {
        let mut stmt =
            conn.prepare("SELECT delta_json FROM history WHERE target_kind = 'attachment'")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        for row in rows {
            let raw = row?;
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                for side in ["before", "after"] {
                    if let Some(p) = val
                        .get(side)
                        .and_then(|s| s.get("annotatedRelPath"))
                        .and_then(|v| v.as_str())
                        .filter(|v| !v.trim().is_empty())
                    {
                        if !required.contains(p) {
                            optional.insert(p.to_string());
                        }
                    }
                }
            }
        }
    }
    Ok((required, optional))
}

/// 从同一份数据库快照枚举所有需要随包保存的私密加密附件相对路径（含原图与标注成图密文，仅无语义文件 ID，§3.2）。
fn collect_snapshot_private_attachment_paths(conn: &Connection) -> Result<Vec<(String, String, i64)>> {
    let has_table: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='private_attachments'",
        [],
        |r| r.get(0),
    )?;
    if has_table == 0 {
        return Ok(Vec::new());
    }
    let mut cols = Vec::new();
    {
        let mut cstmt = conn.prepare("PRAGMA table_info(private_attachments)")?;
        let crows = cstmt.query_map([], |r| r.get::<_, String>(1))?;
        for r in crows {
            cols.push(r?);
        }
    }
    let has_ann = cols.iter().any(|c| c == "annotated_rel_path");
    let mut out = Vec::new();
    if has_ann {
        let mut stmt = conn.prepare(
            "SELECT rel_path, ciphertext_sha256, ciphertext_bytes,
                    annotated_rel_path, annotated_ciphertext_sha256, annotated_ciphertext_bytes
             FROM private_attachments ORDER BY rel_path",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, Option<i64>>(5)?,
            ))
        })?;
        for row in rows {
            let (rel, sha, bytes, ann_rel, ann_sha, ann_bytes) = row?;
            out.push((rel, sha, bytes));
            if let (Some(ar), Some(as_), Some(ab)) = (ann_rel, ann_sha, ann_bytes) {
                if !ar.trim().is_empty() {
                    out.push((ar, as_, ab));
                }
            }
        }
    } else {
        let mut stmt = conn.prepare(
            "SELECT rel_path, ciphertext_sha256, ciphertext_bytes FROM private_attachments ORDER BY rel_path",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        for row in rows {
            out.push(row?);
        }
    }
    Ok(out)
}

fn next_unique_zip_path(backup_root: &Path) -> PathBuf {
    static LAST_STAMP: OnceLock<Mutex<(String, u32)>> = OnceLock::new();
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S").to_string();
    let base = format!("{MANAGED_ZIP_PREFIX}{stamp}");

    let state = LAST_STAMP.get_or_init(|| Mutex::new((String::new(), 0)));
    let mut guard = state.lock().unwrap_or_else(|p| p.into_inner());
    let start_idx = if guard.0 == stamp {
        guard.1.saturating_add(1)
    } else {
        0
    };

    for idx in start_idx..10_000 {
        let candidate = if idx == 0 {
            backup_root.join(format!("{base}.zip"))
        } else {
            backup_root.join(format!("{base}-{idx}.zip"))
        };
        if !candidate.exists() {
            *guard = (stamp, idx);
            return candidate;
        }
    }
    backup_root.join(format!("{base}-{}.zip", &uuid::Uuid::new_v4().to_string()[..8]))
}

fn next_unique_snapshot_dir(target_data_dir: &Path) -> PathBuf {
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S").to_string();
    let base = format!("pre-restore-{stamp}");
    let first = target_data_dir.join(&base);
    if !first.exists() {
        return first;
    }
    for idx in 1..10_000 {
        let candidate = target_data_dir.join(format!("{base}-{idx}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    target_data_dir.join(format!("{base}-{}", &uuid::Uuid::new_v4().to_string()[..8]))
}

impl Database {
    /// 统一单文件 ZIP 备份（§3）：
    /// 1. 同一份 SQLite Online Backup 快照，剔除运行队列、可重建索引与 MCP 凭据；
    /// 2. 从该快照枚举全部原图、标注成图与撤销历史附件，缺失必需文件立即报错；
    /// 3. 流式写入临时 ZIP -> 重新打开完整校验 -> 原子改名为 `星便签备份-YYYYMMDD-HHMMSS.zip`（绝不覆盖）；
    /// 4. 仅轮换受管目录内验证通过的 `星便签备份-*.zip`，不删旧版目录或其他文件。
    pub fn create_backup(&self, backup_root: Option<&Path>) -> Result<BackupReport> {
        let _guard = backup_restore_lock()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        let backup_root = backup_root
            .map(Path::to_path_buf)
            .unwrap_or_else(|| self.data_dir.join("backups"));
        std::fs::create_dir_all(&backup_root)?;
        let keep = {
            let conn = self.conn();
            read_setting_i64(&conn, "data.backup_keep", 7)?.clamp(1, 30) as usize
        };

        let tmp_id = uuid::Uuid::new_v4().to_string();
        let tmp_dir = backup_root.join(format!(".backup-tmp-{tmp_id}"));
        let tmp_zip = backup_root.join(format!(".backup-tmp-{tmp_id}.zip.tmp"));
        std::fs::create_dir_all(&tmp_dir)?;

        let result = (|| -> Result<BackupReport> {
            let snapshot_db = tmp_dir.join("stellajot.db");
            {
                // 文件库优先使用独立只读 WAL 连接做在线快照，避免备份期间阻塞主写入互斥锁与 UI 读写。
                let mut destination = Connection::open(&snapshot_db)?;
                if !self.path.as_os_str().is_empty() && self.path.is_file() {
                    let ro_source = Connection::open_with_flags(
                        &self.path,
                        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
                    )?;
                    ro_source.busy_timeout(Duration::from_millis(5000))?;
                    let backup = rusqlite::backup::Backup::new(&ro_source, &mut destination)?;
                    backup.run_to_completion(256, Duration::from_millis(2), None)?;
                } else {
                    let source = self.conn();
                    let backup = rusqlite::backup::Backup::new(&source, &mut destination)?;
                    backup.run_to_completion(256, Duration::from_millis(2), None)?;
                }
                destination.pragma_update(None, "journal_mode", "DELETE")?;
            }

            let (
                required_paths,
                optional_paths,
                private_attachment_rows,
                note_count,
                item_count,
                policy_version,
            ) = {
                let conn = Connection::open(&snapshot_db)?;
                sanitize_snapshot_db(&conn)?;
                let (required, optional) = collect_snapshot_attachment_paths(&conn)?;
                let private_rows = collect_snapshot_private_attachment_paths(&conn)?;
                let note_count: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM notes WHERE deleted_at IS NULL",
                    [],
                    |row| row.get(0),
                )?;
                let item_count: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM items WHERE deleted_at IS NULL",
                    [],
                    |row| row.get(0),
                )?;
                let policy_version = crate::storage::policy::current_policy_version(&conn)?;
                (
                    required,
                    optional,
                    private_rows,
                    note_count,
                    item_count,
                    policy_version,
                )
            };

            // 校验必需附件与私密密文附件均存在于磁盘，并核对路径安全（§3.3）。
            let mut files_to_pack: Vec<(String, PathBuf)> = Vec::new();
            for rel_path in &required_paths {
                let archive_path = format!("attachments/{rel_path}");
                validate_archive_name(&archive_path)?;
                let abs = self.attachment_absolute_path(rel_path);
                if !abs.is_file() {
                    return Err(ApiError::new(
                        "BACKUP_ERROR",
                        format!("备份中止：缺少必需附件文件 {rel_path}"),
                    ));
                }
                files_to_pack.push((rel_path.clone(), abs));
            }
            for rel_path in &optional_paths {
                let archive_path = format!("attachments/{rel_path}");
                if validate_archive_name(&archive_path).is_err() {
                    continue;
                }
                let abs = self.attachment_absolute_path(rel_path);
                if abs.is_file() {
                    files_to_pack.push((rel_path.clone(), abs));
                }
            }
            let mut private_to_pack: Vec<(String, PathBuf, String, i64)> = Vec::new();
            for (rel_path, expected_sha, expected_bytes) in &private_attachment_rows {
                validate_archive_name(rel_path)?;
                let abs = self
                    .data_dir
                    .join(rel_path.replace('/', std::path::MAIN_SEPARATOR_STR));
                if !abs.is_file() {
                    return Err(ApiError::new(
                        "BACKUP_ERROR",
                        format!("备份中止：缺少私密附件密文文件 {rel_path}"),
                    ));
                }
                private_to_pack.push((
                    rel_path.clone(),
                    abs,
                    expected_sha.clone(),
                    *expected_bytes,
                ));
            }

            let created_at = now_ms();
            let mut manifest_attachments = Vec::with_capacity(files_to_pack.len());
            let mut manifest_private_files = Vec::with_capacity(private_to_pack.len());
            let (db_bytes, db_sha256) = {
                let zip_file = File::create(&tmp_zip)?;
                let mut writer = ZipWriter::new(zip_file);
                let (db_bytes, db_sha256) = writer.add_file("stellajot.db", &snapshot_db, true)?;
                for (rel_path, abs_path) in &files_to_pack {
                    let archive_name = format!("attachments/{rel_path}");
                    let compress = should_compress_archive_name(&archive_name);
                    let (bytes, sha256) = writer.add_file(&archive_name, abs_path, compress)?;
                    manifest_attachments.push(ManifestAttachment {
                        rel_path: rel_path.clone(),
                        sha256,
                        bytes: bytes as i64,
                    });
                }
                for (rel_path, abs_path, expected_sha, expected_bytes) in &private_to_pack {
                    // 密文已近似随机不可压缩，直接 STORE 流式写入，原样保留字节。
                    let (bytes, sha256) = writer.add_file(rel_path, abs_path, false)?;
                    if bytes as i64 != *expected_bytes || sha256 != *expected_sha {
                        return Err(ApiError::new(
                            "BACKUP_ERROR",
                            format!("备份中止：私密附件密文校验不一致 {rel_path}"),
                        ));
                    }
                    manifest_private_files.push(ManifestAttachment {
                        rel_path: rel_path.clone(),
                        sha256,
                        bytes: bytes as i64,
                    });
                }
                let manifest = BackupManifest {
                    format_version: BACKUP_FORMAT_VERSION,
                    schema_version: LATEST_SCHEMA_VERSION,
                    created_at,
                    app_version: env!("CARGO_PKG_VERSION").to_string(),
                    db_file: "stellajot.db".to_string(),
                    db_sha256: Some(db_sha256.clone()),
                    db_bytes: Some(db_bytes as i64),
                    note_count,
                    item_count,
                    policy_version,
                    attachments: manifest_attachments.clone(),
                    private_files: manifest_private_files,
                    missing_attachments: Vec::new(),
                };
                let manifest_bytes = serde_json::to_vec_pretty(&manifest)?;
                writer.add_bytes("backup_manifest.json", &manifest_bytes, true)?;
                writer.finish()?;
                (db_bytes, db_sha256)
            };

            // 写完后立即重新打开临时 ZIP，核对清单、数据库与全部附件校验值（§3.3）。
            let verify_dir = tmp_dir.join("verify");
            std::fs::create_dir_all(&verify_dir)?;
            let verified_manifest = verify_zip_archive_integrity(&tmp_zip, &verify_dir)?;
            if verified_manifest.db_sha256.as_deref() != Some(db_sha256.as_str())
                || verified_manifest.db_bytes != Some(db_bytes as i64)
            {
                return Err(ApiError::new("BACKUP_ERROR", "备份 ZIP 数据库校验不通过"));
            }

            let final_zip = next_unique_zip_path(&backup_root);
            std::fs::rename(&tmp_zip, &final_zip)?;
            let total_bytes = std::fs::metadata(&final_zip)?.len() as i64;
            let file_name = final_zip
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("星便签备份.zip")
                .to_string();

            let retained = prune_managed_zip_backups(&backup_root, keep)?;
            Ok(BackupReport {
                backup_dir: final_zip.to_string_lossy().to_string(),
                created_at,
                schema_version: LATEST_SCHEMA_VERSION,
                attachment_count: manifest_attachments.len() as i64,
                total_bytes,
                retained,
                format: "zip".to_string(),
                file_name,
            })
        })();

        let _ = std::fs::remove_file(&tmp_zip);
        let _ = std::fs::remove_dir_all(&tmp_dir);
        result
    }

    /// 列出受管目录中的单文件 ZIP 备份与旧版 `backup-*` 目录备份，按创建时间倒序。
    pub fn list_backups(&self, backup_root: Option<&Path>) -> Result<Vec<BackupEntry>> {
        let root = backup_root
            .map(Path::to_path_buf)
            .unwrap_or_else(|| self.data_dir.join("backups"));
        let mut entries = Vec::new();
        if !root.is_dir() {
            return Ok(entries);
        }
        for entry in std::fs::read_dir(&root)? {
            let entry = entry?;
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()).map(str::to_string) else {
                continue;
            };
            if path.is_file() && is_managed_zip_name(&name) {
                if let Ok(manifest) = read_zip_manifest(&path) {
                    let total_bytes = std::fs::metadata(&path)
                        .map(|m| m.len() as i64)
                        .unwrap_or(0);
                    entries.push(BackupEntry {
                        backup_dir: path.to_string_lossy().to_string(),
                        created_at: manifest.created_at,
                        schema_version: manifest.schema_version,
                        attachment_count: manifest.attachments.len() as i64,
                        note_count: manifest.note_count,
                        item_count: manifest.item_count,
                        total_bytes,
                        format: "zip".to_string(),
                        file_name: name,
                    });
                }
            } else if path.is_dir() && name.starts_with("backup-") {
                let manifest_path = path.join("backup_manifest.json");
                let Ok(bytes) = std::fs::read(&manifest_path) else {
                    continue;
                };
                let Ok(manifest) = serde_json::from_slice::<BackupManifest>(&bytes) else {
                    continue;
                };
                let db_bytes = std::fs::metadata(path.join(&manifest.db_file))
                    .map(|meta| meta.len() as i64)
                    .unwrap_or(0);
                let attachment_bytes: i64 =
                    manifest.attachments.iter().map(|item| item.bytes).sum();
                entries.push(BackupEntry {
                    backup_dir: path.to_string_lossy().to_string(),
                    created_at: manifest.created_at,
                    schema_version: manifest.schema_version,
                    attachment_count: manifest.attachments.len() as i64,
                    note_count: manifest.note_count,
                    item_count: manifest.item_count,
                    total_bytes: db_bytes + attachment_bytes,
                    format: "directory".to_string(),
                    file_name: name,
                });
            }
        }
        entries.sort_by(|a, b| {
            b.created_at
                .cmp(&a.created_at)
                .then_with(|| b.backup_dir.cmp(&a.backup_dir))
        });
        Ok(entries)
    }

    /// 预检单个 ZIP 备份或旧版备份目录的元信息（不修改任何文件）。
    pub fn inspect_backup(source: impl AsRef<Path>) -> Result<BackupInspection> {
        let source = source.as_ref();
        if source.is_file() {
            let manifest = read_zip_manifest(source)?;
            validate_manifest_versions(&manifest)?;
            let total_bytes = std::fs::metadata(source)?.len() as i64;
            Ok(BackupInspection {
                path: source.to_string_lossy().to_string(),
                format: "zip".to_string(),
                created_at: manifest.created_at,
                app_version: manifest.app_version,
                schema_version: manifest.schema_version,
                note_count: manifest.note_count,
                item_count: manifest.item_count,
                attachment_count: manifest.attachments.len() as i64,
                total_bytes,
            })
        } else if source.is_dir() {
            let manifest_path = source.join("backup_manifest.json");
            let raw = std::fs::read(&manifest_path)
                .map_err(|_| ApiError::new("RESTORE_ERROR", "所选目录缺少 backup_manifest.json"))?;
            let manifest: BackupManifest = serde_json::from_slice(&raw)
                .map_err(|e| ApiError::new("RESTORE_ERROR", format!("备份清单损坏：{e}")))?;
            validate_manifest_versions(&manifest)?;
            let db_bytes = std::fs::metadata(source.join(&manifest.db_file))
                .map(|m| m.len() as i64)
                .unwrap_or(0);
            let att_bytes: i64 = manifest.attachments.iter().map(|a| a.bytes).sum();
            Ok(BackupInspection {
                path: source.to_string_lossy().to_string(),
                format: "directory".to_string(),
                created_at: manifest.created_at,
                app_version: manifest.app_version,
                schema_version: manifest.schema_version,
                note_count: manifest.note_count,
                item_count: manifest.item_count,
                attachment_count: manifest.attachments.len() as i64,
                total_bytes: db_bytes + att_bytes,
            })
        } else {
            Err(ApiError::new(
                "RESTORE_ERROR",
                format!("备份文件或目录不存在：{}", source.display()),
            ))
        }
    }

    /// 恢复备份到独立目标目录（透明支持单文件 ZIP 与旧版 `backup-*` 目录）：
    /// 先在隔离暂存区完整校验数据库完整性与每个附件 SHA-256，
    /// 全部通过后才保全原目标快照并原子切换。
    pub fn restore_backup(
        backup_source: impl AsRef<Path>,
        target_data_dir: impl AsRef<Path>,
    ) -> Result<RestoreReport> {
        let _guard = backup_restore_lock()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        let backup_source = backup_source.as_ref();
        let target_data_dir = target_data_dir.as_ref();
        let staging = target_data_dir.join(format!(".restore-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&staging)?;

        let manifest = match stage_and_verify_source(backup_source, &staging) {
            Ok((manifest, _format)) => manifest,
            Err(error) => {
                let _ = std::fs::remove_dir_all(&staging);
                return Err(error);
            }
        };

        let snapshot = match swap_staged_into_target(&staging, target_data_dir) {
            Ok(snapshot) => snapshot,
            Err(error) => {
                let _ = std::fs::remove_dir_all(&staging);
                return Err(error);
            }
        };
        let _ = std::fs::remove_dir_all(&staging);

        Ok(RestoreReport {
            restored_from: backup_source.to_string_lossy().to_string(),
            target_data_dir: target_data_dir.to_string_lossy().to_string(),
            snapshot_dir: snapshot.to_string_lossy().to_string(),
            schema_version: manifest.schema_version,
            attachment_count: manifest.attachments.len() as i64,
        })
    }

    /// Windows 运行态原地恢复第一阶段（§3.4）：
    /// 在隔离暂存目录验证整个 ZIP 或旧目录备份、关闭恢复库中的 MCP 开关，
    /// 写 `.pending-restore.json` 交接标记；应用重启后在打开数据库前执行原子切换。
    pub fn stage_in_place_restore(
        backup_source: impl AsRef<Path>,
        active_data_dir: impl AsRef<Path>,
    ) -> Result<InPlaceRestoreReport> {
        let _guard = backup_restore_lock()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        let backup_source = backup_source.as_ref();
        let active_data_dir = active_data_dir.as_ref();
        ensure_source_outside_replaced_targets(backup_source, active_data_dir)?;

        std::fs::create_dir_all(active_data_dir)?;
        let staging = active_data_dir.join(format!(".restore-pending-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&staging)?;

        let (manifest, format) = match stage_and_verify_source(backup_source, &staging) {
            Ok(pair) => pair,
            Err(error) => {
                let _ = std::fs::remove_dir_all(&staging);
                return Err(error);
            }
        };

        let marker = PendingRestoreMarker {
            restored_from: backup_source.to_string_lossy().to_string(),
            staged_dir: staging.to_string_lossy().to_string(),
            schema_version: manifest.schema_version,
            attachment_count: manifest.attachments.len() as i64,
            format: format.clone(),
            created_at: now_ms(),
        };
        let marker_path = active_data_dir.join(PENDING_RESTORE_FILE);
        let marker_tmp = active_data_dir.join(format!("{PENDING_RESTORE_FILE}.tmp"));
        if let Err(error) = std::fs::write(&marker_tmp, serde_json::to_vec_pretty(&marker)?)
            .and_then(|_| std::fs::rename(&marker_tmp, &marker_path))
        {
            let _ = std::fs::remove_file(&marker_tmp);
            let _ = std::fs::remove_dir_all(&staging);
            return Err(ApiError::storage(error));
        }

        Ok(InPlaceRestoreReport {
            restored_from: marker.restored_from,
            staged_dir: marker.staged_dir,
            schema_version: marker.schema_version,
            attachment_count: marker.attachment_count,
            format,
            restart_required: true,
        })
    }

    /// Windows 启动早期恢复交接（在 `Database::open` 之前调用，§3.4）：
    /// 检测到 `.pending-restore.json` 时，复核暂存库完整性、保全当前库与附件到 `pre-restore-*`、
    /// 完成原子替换并清理标记；若暂存损坏则仅清理标记，绝不损伤现有数据。
    pub fn apply_pending_restore_if_present(data_dir: &Path) -> Result<Option<RestoreReport>> {
        let marker_path = data_dir.join(PENDING_RESTORE_FILE);
        if !marker_path.is_file() {
            return Ok(None);
        }
        let raw = std::fs::read(&marker_path)?;
        let marker: PendingRestoreMarker = match serde_json::from_slice(&raw) {
            Ok(m) => m,
            Err(_) => {
                let _ = std::fs::remove_file(&marker_path);
                return Ok(None);
            }
        };
        let staging = PathBuf::from(&marker.staged_dir);
        let safe_staging = staging
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|name| name.starts_with(".restore-pending-"))
            .and_then(|name| resolve_safe_rel_path(data_dir, name).ok());
        let Some(staging) = safe_staging else {
            let _ = std::fs::remove_file(&marker_path);
            return Ok(None);
        };
        let staged_db = staging.join("stellajot.db");
        if !staged_db.is_file() {
            let _ = std::fs::remove_file(&marker_path);
            let _ = std::fs::remove_dir_all(&staging);
            return Ok(None);
        }
        // 启动前再次确认暂存库完整有效。
        let integrity_ok = Connection::open(&staged_db)
            .ok()
            .and_then(|conn| integrity_check(&conn).ok())
            .map(|status| status == "ok")
            .unwrap_or(false);
        if !integrity_ok {
            let _ = std::fs::remove_file(&marker_path);
            let _ = std::fs::remove_dir_all(&staging);
            return Err(ApiError::new(
                "RESTORE_ERROR",
                "待切换的恢复暂存数据库已损坏，已取消替换并保留原数据",
            ));
        }

        let snapshot = swap_staged_into_target(&staging, data_dir)?;
        let _ = std::fs::remove_file(&marker_path);
        let _ = std::fs::remove_dir_all(&staging);

        Ok(Some(RestoreReport {
            restored_from: marker.restored_from,
            target_data_dir: data_dir.to_string_lossy().to_string(),
            snapshot_dir: snapshot.to_string_lossy().to_string(),
            schema_version: marker.schema_version,
            attachment_count: marker.attachment_count,
        }))
    }

    /// 纯 Markdown + 相对路径附件导出：合并写入单个 `星便签.md` 文件（不创建嵌套 `notes/` 子目录）；
    /// 默认排除 local_only=1。已标注截图仅导出扁平成图；受保护成图缺失时标出 `[受保护截图缺失]`，绝不回退原图（§2.2）。
    pub fn export_markdown(
        &self,
        export_dir: impl AsRef<Path>,
        include_local_only: bool,
    ) -> Result<ExportReport> {
        let export_dir = export_dir.as_ref();
        std::fs::create_dir_all(export_dir)?;

        let notes = {
            let conn = self.conn();
            let sql = format!(
                "SELECT {NOTE_COLS} FROM notes
                 WHERE deleted_at IS NULL AND (?1=1 OR local_only=0)
                 ORDER BY COALESCE(day,'9999-99-99'), created_at"
            );
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map(params![include_local_only as i64], note_from_row)?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };

        let mut note_count = 0i64;
        let mut attachment_count = 0i64;
        let mut markdown = String::new();
        markdown.push_str("---\n");
        markdown.push_str(&format!("exportedAt: {}\n", now_ms()));
        markdown.push_str(&format!("notes: {}\n", notes.len()));
        markdown.push_str(&format!("includedLocalOnly: {}\n", include_local_only));
        markdown.push_str("---\n\n");
        markdown.push_str("# 星便签导出\n\n");

        if notes.is_empty() {
            markdown.push_str("（暂无可导出的便签记录）\n");
        }

        // 批量预加载所有关联项与附件（2 次查询替代 2N 次循环查询，避免 O(N^2) 扫描）。
        let (items_by_note, attachments_by_note) = {
            let conn = self.conn();
            let mut items_map: HashMap<String, Vec<crate::storage::models::Item>> = HashMap::new();
            let item_sql = format!(
                "SELECT {ITEM_COLS} FROM items
                 WHERE note_id IS NOT NULL AND deleted_at IS NULL
                 ORDER BY COALESCE(plan_day,'9999-99-99'), id"
            );
            let mut istmt = conn.prepare(&item_sql)?;
            let irows = istmt.query_map([], item_from_row)?;
            for row in irows {
                let item = row?;
                if let Some(nid) = item.note_id.clone() {
                    items_map.entry(nid).or_default().push(item);
                }
            }
            let mut att_map: HashMap<String, Vec<crate::storage::models::Attachment>> = HashMap::new();
            let att_sql = format!(
                "SELECT {ATTACHMENT_COLS} FROM attachments
                 WHERE note_id IS NOT NULL AND deleted_at IS NULL
                 ORDER BY created_at, id"
            );
            let mut astmt = conn.prepare(&att_sql)?;
            let arows = astmt.query_map([], attachment_from_row)?;
            for row in arows {
                let att = row?;
                if let Some(nid) = att.note_id.clone() {
                    att_map.entry(nid).or_default().push(att);
                }
            }
            (items_map, att_map)
        };
        let empty_items: Vec<crate::storage::models::Item> = Vec::new();
        let empty_atts: Vec<crate::storage::models::Attachment> = Vec::new();

        let mut current_day: Option<String> = None;
        for note in &notes {
            let day_label = note
                .day
                .as_deref()
                .filter(|d| !d.trim().is_empty())
                .unwrap_or("未指定日期")
                .to_string();
            if current_day.as_deref() != Some(day_label.as_str()) {
                markdown.push_str(&format!("## {day_label}\n\n"));
                current_day = Some(day_label);
            }

            let heading = if !note.title.trim().is_empty() {
                note.title.trim().to_string()
            } else {
                let first_line = note.body.lines().next().unwrap_or("").trim();
                if first_line.is_empty() {
                    format!("便签 {}", &note.id[..8.min(note.id.len())])
                } else {
                    first_line.chars().take(40).collect()
                }
            };
            markdown.push_str(&format!("### {heading}\n\n"));
            markdown.push_str(&format!(
                "- id: {}\n- title: {}\n- day: {}\n- createdAt: {}\n- localOnly: {}\n- version: {}\n\n",
                note.id,
                note.title,
                note.day.clone().unwrap_or_default(),
                note.created_at,
                note.local_only,
                note.version
            ));
            if !note.body.is_empty() {
                markdown.push_str(&note.body);
                markdown.push_str("\n\n");
            }

            let items = items_by_note.get(&note.id).unwrap_or(&empty_items);
            if !items.is_empty() {
                markdown.push_str("#### 提醒与事件\n\n");
                for item in items {
                    let mark = if item.status == crate::storage::models::ItemStatus::Done {
                        "x"
                    } else {
                        " "
                    };
                    let date = item
                        .due_day
                        .clone()
                        .or_else(|| item.plan_day.clone())
                        .unwrap_or_default();
                    let repeat_note = item
                        .repeat_rule
                        .as_ref()
                        .map(|r| format!("（{}）", r.markdown_note()))
                        .unwrap_or_default();
                    markdown.push_str(&format!(
                        "- [{}] {}{} {} {}\n",
                        mark,
                        item.title,
                        repeat_note,
                        if date.is_empty() {
                            String::new()
                        } else {
                            format!("({date})")
                        },
                        if item.kind == crate::storage::models::ItemKind::Event {
                            "· 固定事件"
                        } else {
                            ""
                        }
                    ));
                }
                markdown.push('\n');
            }

            let attachments = attachments_by_note.get(&note.id).unwrap_or(&empty_atts);
            if !attachments.is_empty() {
                markdown.push_str("#### 附件\n\n");
                let att_root = self.data_dir.join("attachments");
                let export_att_root = export_dir.join("attachments");
                for attachment in attachments {
                    let chosen_rel = if let Some(annotated_rel) = attachment
                        .annotated_rel_path
                        .as_deref()
                        .filter(|v| !v.trim().is_empty())
                    {
                        let ann_source = resolve_safe_rel_path(&att_root, annotated_rel).ok();
                        if ann_source.as_ref().is_some_and(|p| p.is_file()) {
                            Some(annotated_rel)
                        } else if attachment.ocr_external_blocked {
                            // §2.2：受保护成图缺失时必须跳过并标明缺失，绝不回退未遮挡原图。
                            markdown.push_str("[受保护截图缺失]\n\n");
                            None
                        } else {
                            Some(attachment.rel_path.as_str())
                        }
                    } else {
                        Some(attachment.rel_path.as_str())
                    };

                    if let Some(export_rel) = chosen_rel {
                        if let (Ok(source), Ok(destination)) = (
                            resolve_safe_rel_path(&att_root, export_rel),
                            resolve_safe_rel_path(&export_att_root, export_rel),
                        ) {
                            if source.is_file() {
                                if let Some(parent) = destination.parent() {
                                    std::fs::create_dir_all(parent)?;
                                }
                                std::fs::copy(&source, &destination)?;
                                if let Ok(meta) = std::fs::metadata(&destination) {
                                    let mut perms = meta.permissions();
                                    if perms.readonly() {
                                        #[allow(clippy::permissions_set_readonly_false)]
                                        perms.set_readonly(false);
                                        let _ = std::fs::set_permissions(&destination, perms);
                                    }
                                }
                                attachment_count += 1;
                                markdown.push_str(&format!(
                                    "![{}](attachments/{})\n\n",
                                    export_rel, export_rel
                                ));
                            }
                        }
                    }
                }
            }

            markdown.push_str("---\n\n");
            note_count += 1;
        }

        let single_file = export_dir.join("星便签.md");
        std::fs::write(&single_file, markdown)?;
        if let Ok(meta) = std::fs::metadata(&single_file) {
            let mut perms = meta.permissions();
            if perms.readonly() {
                #[allow(clippy::permissions_set_readonly_false)]
                perms.set_readonly(false);
                let _ = std::fs::set_permissions(&single_file, perms);
            }
        }

        Ok(ExportReport {
            export_dir: export_dir.to_string_lossy().to_string(),
            notes: note_count,
            attachments: attachment_count,
            files: 1,
            included_local_only: include_local_only,
        })
    }
}

fn validate_manifest_versions(manifest: &BackupManifest) -> Result<()> {
    if !(1..=BACKUP_FORMAT_VERSION).contains(&manifest.format_version) {
        return Err(ApiError::new(
            "RESTORE_ERROR",
            format!(
                "备份格式版本 {} 高于当前应用支持的 {}，请升级星便签后再恢复",
                manifest.format_version, BACKUP_FORMAT_VERSION
            ),
        ));
    }
    if !(1..=LATEST_SCHEMA_VERSION).contains(&manifest.schema_version) {
        return Err(ApiError::new(
            "RESTORE_ERROR",
            format!(
                "备份 schema 版本 {} 与当前支持的 {} 不一致",
                manifest.schema_version, LATEST_SCHEMA_VERSION
            ),
        ));
    }
    Ok(())
}

fn read_zip_manifest(zip_path: &Path) -> Result<BackupManifest> {
    let file = File::open(zip_path).map_err(|e| {
        ApiError::new("RESTORE_ERROR", format!("无法打开备份 ZIP：{e}"))
    })?;
    let mut reader = ZipReader::open(file)?;
    let bytes = reader.read_entry_bytes("backup_manifest.json", MAX_MANIFEST_BYTES)?;
    serde_json::from_slice::<BackupManifest>(&bytes)
        .map_err(|e| ApiError::new("RESTORE_ERROR", format!("备份清单损坏：{e}")))
}

fn verify_zip_archive_integrity(zip_path: &Path, scratch_dir: &Path) -> Result<BackupManifest> {
    let (manifest, _) = stage_zip_for_restore(zip_path, scratch_dir)?;
    Ok(manifest)
}

fn stage_and_verify_source(source: &Path, staging: &Path) -> Result<(BackupManifest, String)> {
    if source.is_file() {
        stage_zip_for_restore(source, staging)
    } else if source.is_dir() {
        stage_dir_for_restore(source, staging)
    } else {
        Err(ApiError::new(
            "RESTORE_ERROR",
            format!("备份文件或目录不存在：{}", source.display()),
        ))
    }
}

fn stage_zip_for_restore(zip_path: &Path, staging: &Path) -> Result<(BackupManifest, String)> {
    let file = File::open(zip_path).map_err(|e| {
        ApiError::new("RESTORE_ERROR", format!("无法打开备份 ZIP：{e}"))
    })?;
    let mut reader = ZipReader::open(file)?;
    let manifest_bytes = reader.read_entry_bytes("backup_manifest.json", MAX_MANIFEST_BYTES)?;
    let manifest: BackupManifest = serde_json::from_slice(&manifest_bytes)
        .map_err(|e| ApiError::new("RESTORE_ERROR", format!("备份清单损坏：{e}")))?;
    validate_manifest_versions(&manifest)?;
    validate_archive_name(&manifest.db_file)?;

    let staged_db = staging.join("stellajot.db");
    let (db_bytes, db_sha256) = reader.extract_entry_to(&manifest.db_file, &staged_db)?;
    if let Some(expected_bytes) = manifest.db_bytes {
        if db_bytes as i64 != expected_bytes {
            return Err(ApiError::new("RESTORE_ERROR", "备份数据库长度与清单不一致"));
        }
    }
    if let Some(expected_sha) = manifest.db_sha256.as_deref() {
        if db_sha256 != expected_sha {
            return Err(ApiError::new("RESTORE_ERROR", "备份数据库 SHA-256 校验失败"));
        }
    }

    verify_staged_db_and_sanitize(&staged_db, &manifest)?;

    for entry in &manifest.attachments {
        let archive_name = format!("attachments/{}", entry.rel_path);
        validate_archive_name(&archive_name)?;
        if reader.get_entry(&archive_name).is_none() {
            return Err(ApiError::new(
                "RESTORE_ERROR",
                format!("备份附件缺失：{}", entry.rel_path),
            ));
        }
        let destination = staging
            .join("attachments")
            .join(entry.rel_path.replace('/', std::path::MAIN_SEPARATOR_STR));
        let (written, sha256) = reader.extract_entry_to(&archive_name, &destination)?;
        if written as i64 != entry.bytes || sha256 != entry.sha256 {
            return Err(ApiError::new(
                "RESTORE_ERROR",
                format!("备份附件校验失败：{}", entry.rel_path),
            ));
        }
    }

    for entry in &manifest.private_files {
        validate_archive_name(&entry.rel_path)?;
        if !entry.rel_path.starts_with("private_attachments/") {
            return Err(ApiError::new(
                "RESTORE_ERROR",
                format!("备份私密附件路径越界：{}", entry.rel_path),
            ));
        }
        if reader.get_entry(&entry.rel_path).is_none() {
            return Err(ApiError::new(
                "RESTORE_ERROR",
                format!("备份私密附件缺失：{}", entry.rel_path),
            ));
        }
        let destination = staging.join(entry.rel_path.replace('/', std::path::MAIN_SEPARATOR_STR));
        let (written, sha256) = reader.extract_entry_to(&entry.rel_path, &destination)?;
        if written as i64 != entry.bytes || sha256 != entry.sha256 {
            return Err(ApiError::new(
                "RESTORE_ERROR",
                format!("备份私密附件校验失败：{}", entry.rel_path),
            ));
        }
    }

    verify_staged_db_references(&staged_db, staging, manifest.format_version)?;
    Ok((manifest, "zip".to_string()))
}

fn stage_dir_for_restore(backup_dir: &Path, staging: &Path) -> Result<(BackupManifest, String)> {
    let manifest_path = backup_dir.join("backup_manifest.json");
    let manifest: BackupManifest = serde_json::from_slice(&std::fs::read(&manifest_path)?)
        .map_err(|e| ApiError::new("RESTORE_ERROR", format!("备份清单损坏：{e}")))?;
    validate_manifest_versions(&manifest)?;
    validate_archive_name(&manifest.db_file)?;

    let staged_db = staging.join("stellajot.db");
    std::fs::copy(backup_dir.join(&manifest.db_file), &staged_db)?;
    verify_staged_db_and_sanitize(&staged_db, &manifest)?;

    for entry in &manifest.attachments {
        let archive_name = format!("attachments/{}", entry.rel_path);
        validate_archive_name(&archive_name)?;
        let source = backup_dir
            .join("attachments")
            .join(entry.rel_path.replace('/', std::path::MAIN_SEPARATOR_STR));
        let bytes = std::fs::read(&source).map_err(|e| {
            ApiError::new(
                "RESTORE_ERROR",
                format!("备份附件缺失 {}：{e}", entry.rel_path),
            )
        })?;
        if bytes.len() as i64 != entry.bytes || sha256_hex(&bytes) != entry.sha256 {
            return Err(ApiError::new(
                "RESTORE_ERROR",
                format!("备份附件校验失败：{}", entry.rel_path),
            ));
        }
        let destination = staging
            .join("attachments")
            .join(entry.rel_path.replace('/', std::path::MAIN_SEPARATOR_STR));
        if let Some(parent) = destination.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::copy(&source, &destination)?;
    }

    verify_staged_db_references(&staged_db, staging, manifest.format_version)?;
    Ok((manifest, "directory".to_string()))
}

fn verify_staged_db_and_sanitize(staged_db: &Path, manifest: &BackupManifest) -> Result<()> {
    let conn = Connection::open(staged_db)?;
    let integrity = integrity_check(&conn)?;
    if integrity != "ok" {
        return Err(ApiError::new(
            "RESTORE_ERROR",
            format!("备份数据库完整性检查失败：{integrity}"),
        ));
    }
    let version: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(version),0) FROM schema_migrations",
            [],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or(0);
    if version != manifest.schema_version {
        return Err(ApiError::new(
            "RESTORE_ERROR",
            format!("备份 schema_migrations={version} 与清单不一致"),
        ));
    }
    // §3.4：恢复后 MCP 保持关闭、旧令牌不恢复授权、可重建索引清零。
    sanitize_snapshot_db(&conn)?;
    Ok(())
}

fn verify_staged_db_references(
    staged_db: &Path,
    staging: &Path,
    format_version: i64,
) -> Result<()> {
    let conn = Connection::open(staged_db)?;
    let att_root = staging.join("attachments");
    let mut stmt = conn.prepare("PRAGMA table_info(attachments)")?;
    let cols: Vec<String> = stmt
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let has_annotated = cols.iter().any(|c| c == "annotated_rel_path");
    if has_annotated {
        let mut q = conn.prepare("SELECT rel_path, annotated_rel_path FROM attachments")?;
        let rows = q.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })?;
        for row in rows {
            let (rel, ann) = row?;
            validate_archive_name(&rel)?;
            let orig_path = resolve_safe_rel_path(&att_root, &rel)
                .map_err(|_| ApiError::new("RESTORE_ERROR", format!("数据库包含非法附件路径：{rel}")))?;
            if format_version >= 2 && !orig_path.is_file() {
                return Err(ApiError::new(
                    "RESTORE_ERROR",
                    format!("恢复包缺少数据库引用的原图：{rel}"),
                ));
            }
            if let Some(ann_rel) = ann.filter(|v| !v.trim().is_empty()) {
                validate_archive_name(&ann_rel)?;
                let ann_path = resolve_safe_rel_path(&att_root, &ann_rel).map_err(|_| {
                    ApiError::new("RESTORE_ERROR", format!("数据库包含非法标注路径：{ann_rel}"))
                })?;
                if format_version >= 2 && !ann_path.is_file() {
                    return Err(ApiError::new(
                        "RESTORE_ERROR",
                        format!("恢复包缺少数据库引用的标注成图：{ann_rel}"),
                    ));
                }
            }
        }
    } else if !cols.is_empty() {
        let mut q = conn.prepare("SELECT rel_path FROM attachments")?;
        let rows = q.query_map([], |row| row.get::<_, String>(0))?;
        for row in rows {
            let rel = row?;
            validate_archive_name(&rel)?;
            let _ = resolve_safe_rel_path(&att_root, &rel)
                .map_err(|_| ApiError::new("RESTORE_ERROR", format!("数据库包含非法附件路径：{rel}")))?;
        }
    }
    // 同时核对私密附件表引用的密文文件（含标注成图密文）路径安全且 SHA-256 与数据库记录一致（§3.4, E5）。
    let private_rows = collect_snapshot_private_attachment_paths(&conn)?;
    let priv_root = staging.join("private_attachments");
    for (rel, expected_sha, expected_bytes) in private_rows {
        validate_archive_name(&rel)?;
        let suffix = rel.strip_prefix("private_attachments/").ok_or_else(|| {
            ApiError::new("RESTORE_ERROR", format!("数据库包含非法私密附件路径：{rel}"))
        })?;
        let path = resolve_safe_rel_path(&priv_root, suffix).map_err(|_| {
            ApiError::new("RESTORE_ERROR", format!("数据库包含越界私密附件路径：{rel}"))
        })?;
        if format_version >= 2 {
            if !path.is_file() {
                return Err(ApiError::new(
                    "RESTORE_ERROR",
                    format!("恢复包缺少数据库引用的私密附件：{rel}"),
                ));
            }
            let bytes = std::fs::read(&path)?;
            if bytes.len() as i64 != expected_bytes || sha256_hex(&bytes) != expected_sha {
                return Err(ApiError::new(
                    "RESTORE_ERROR",
                    format!("恢复包私密附件密文校验失败：{rel}"),
                ));
            }
        }
    }
    Ok(())
}

fn ensure_source_outside_replaced_targets(source: &Path, target_data_dir: &Path) -> Result<()> {
    let source_canon = source.canonicalize().unwrap_or_else(|_| source.to_path_buf());
    for protected in [
        target_data_dir.join("stellajot.db"),
        target_data_dir.join("attachments"),
        target_data_dir.join("private_attachments"),
    ] {
        let protected_canon = protected.canonicalize().unwrap_or(protected);
        if source_canon.starts_with(&protected_canon) {
            return Err(ApiError::new(
                "RESTORE_ERROR",
                "备份源位于即将被替换的目录内，请先将备份复制到其他位置再恢复",
            ));
        }
    }
    Ok(())
}

fn swap_staged_into_target(staging: &Path, target_data_dir: &Path) -> Result<PathBuf> {
    std::fs::create_dir_all(target_data_dir)?;
    let snapshot = next_unique_snapshot_dir(target_data_dir);
    std::fs::create_dir_all(&snapshot)?;

    let target_db = target_data_dir.join("stellajot.db");
    let target_attachments = target_data_dir.join("attachments");
    let target_private = target_data_dir.join("private_attachments");
    for suffix in ["-wal", "-shm"] {
        let sidecar = target_data_dir.join(format!("stellajot.db{suffix}"));
        if sidecar.exists() {
            let _ = std::fs::remove_file(sidecar);
        }
    }

    let moved_db = if target_db.exists() {
        std::fs::rename(&target_db, snapshot.join("stellajot.db"))?;
        true
    } else {
        false
    };
    let moved_attachments = if target_attachments.exists() {
        if let Err(err) = std::fs::rename(&target_attachments, snapshot.join("attachments")) {
            if moved_db {
                let _ = std::fs::rename(snapshot.join("stellajot.db"), &target_db);
            }
            return Err(ApiError::storage(err));
        }
        true
    } else {
        false
    };
    let moved_private = if target_private.exists() {
        if let Err(err) = std::fs::rename(&target_private, snapshot.join("private_attachments")) {
            if moved_db {
                let _ = std::fs::rename(snapshot.join("stellajot.db"), &target_db);
            }
            if moved_attachments {
                let _ = std::fs::rename(snapshot.join("attachments"), &target_attachments);
            }
            return Err(ApiError::storage(err));
        }
        true
    } else {
        false
    };

    let rollback = || {
        if moved_db {
            let _ = std::fs::rename(snapshot.join("stellajot.db"), &target_db);
        }
        if moved_attachments {
            let _ = std::fs::rename(snapshot.join("attachments"), &target_attachments);
        }
        if moved_private {
            let _ = std::fs::rename(snapshot.join("private_attachments"), &target_private);
        }
    };

    let staged_db = staging.join("stellajot.db");
    if let Err(err) = std::fs::rename(&staged_db, &target_db) {
        rollback();
        return Err(ApiError::storage(err));
    }

    let staged_attachments = staging.join("attachments");
    let attach_result = if staged_attachments.exists() {
        std::fs::rename(&staged_attachments, &target_attachments)
    } else {
        std::fs::create_dir_all(&target_attachments)
    };
    if let Err(err) = attach_result {
        let _ = std::fs::rename(&target_db, &staged_db);
        rollback();
        return Err(ApiError::storage(err));
    }

    let staged_private = staging.join("private_attachments");
    let private_result = if staged_private.exists() {
        std::fs::rename(&staged_private, &target_private)
    } else {
        Ok(())
    };
    if let Err(err) = private_result {
        let _ = std::fs::rename(&target_db, &staged_db);
        if target_attachments.exists() {
            let _ = std::fs::rename(&target_attachments, &staged_attachments);
        }
        rollback();
        return Err(ApiError::storage(err));
    }

    Ok(snapshot)
}

/// 仅轮换受管目录内验证有效的 `星便签备份-*.zip`；绝不删除旧版 `backup-*` 目录或其他外部 ZIP（§3.3）。
fn prune_managed_zip_backups(root: &Path, keep: usize) -> Result<i64> {
    let mut keyed: Vec<(i64, PathBuf)> = Vec::new();
    if root.is_dir() {
        for entry in std::fs::read_dir(root)? {
            let entry = entry?;
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if !is_managed_zip_name(name) {
                continue;
            }
            if let Ok(manifest) = read_zip_manifest(&path) {
                keyed.push((manifest.created_at, path));
            }
        }
    }
    keyed.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let mut paths: Vec<PathBuf> = keyed.into_iter().map(|(_, p)| p).collect();
    while paths.len() > keep {
        let oldest = paths.remove(0);
        std::fs::remove_file(oldest)?;
    }
    Ok(paths.len() as i64)
}
