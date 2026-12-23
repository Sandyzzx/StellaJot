use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::error::{ApiError, Result};
use crate::storage::migrations::LATEST_SCHEMA_VERSION;
use crate::storage::models::{
    attachment_from_row, item_from_row, note_from_row, BackupEntry, BackupReport, ExportReport,
    RestoreReport, ATTACHMENT_COLS, ITEM_COLS, NOTE_COLS,
};
use crate::storage::{integrity_check, read_setting_i64, Database};
use crate::util::{now_ms, sha256_hex};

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
    schema_version: i64,
    created_at: i64,
    app_version: String,
    db_file: String,
    note_count: i64,
    item_count: i64,
    policy_version: i64,
    attachments: Vec<ManifestAttachment>,
    missing_attachments: Vec<String>,
}

impl Database {
    /// 使用 SQLite Online Backup API 生成一致性副本；附件按 SHA-256 清单复制。
    /// 备份不含运行中队列，保留最近 7 份成功备份。
    pub fn create_backup(&self, backup_root: Option<&Path>) -> Result<BackupReport> {
        let backup_root = backup_root
            .map(Path::to_path_buf)
            .unwrap_or_else(|| self.data_dir.join("backups"));
        std::fs::create_dir_all(&backup_root)?;
        // 读取 `data.backup_keep`（合法范围 1..=30，缺省 7）。
        let keep = {
            let conn = self.conn();
            read_setting_i64(&conn, "data.backup_keep", 7)?.clamp(1, 30) as usize
        };
        let stamp = chrono::Utc::now().format("%Y%m%d-%H%M%S").to_string();
        let short = uuid::Uuid::new_v4().to_string();
        let backup_dir = backup_root.join(format!("backup-{stamp}-{}", &short[..8]));
        std::fs::create_dir_all(&backup_dir)?;

        let db_file = backup_dir.join("stellajot.db");
        {
            let source = self.conn();
            let mut destination = Connection::open(&db_file)?;
            let backup = rusqlite::backup::Backup::new(&source, &mut destination)?;
            backup.run_to_completion(128, Duration::from_millis(5), None)?;
            drop(backup);
            destination.pragma_update(None, "journal_mode", "DELETE")?;
        }

        // 运行中/排队中的作业不进入备份；可重建的向量索引同样剔除，
        // 保证备份轻量、换机恢复不依赖模型，恢复后由后台按需重建。
        // 用户明确选择（memory_feedback）与主题改名/隐藏（memory_topic_overrides）
        // 属于用户数据，完整保留；API Key 从未写入 settings，只保存引用。
        {
            let destination = Connection::open(&db_file)?;
            destination.execute(
                "DELETE FROM jobs WHERE state IN ('queued','running')",
                [],
            )?;
            destination.execute("DELETE FROM memory_vectors", [])?;
            let _ = destination.execute("DELETE FROM memory_vector_chunks", []);
        }

        // 回收站中的附件也一并纳入清单，保证“还原备份→从回收站恢复”后原图仍在（R01）。
        let attachments: Vec<(String, Option<i64>)> = {
            let conn = self.conn();
            let mut stmt = conn.prepare(
                "SELECT rel_path, deleted_at FROM attachments ORDER BY rel_path",
            )?;
            let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };

        let mut manifest_attachments = Vec::new();
        let mut missing = Vec::new();
        let mut total_bytes = std::fs::metadata(&db_file)?.len() as i64;
        for (rel_path, _) in attachments {
            let source = self.attachment_absolute_path(&rel_path);
            if !source.is_file() {
                missing.push(rel_path);
                continue;
            }
            let destination = backup_dir
                .join("attachments")
                .join(rel_path.replace('/', std::path::MAIN_SEPARATOR_STR));
            if let Some(parent) = destination.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::copy(&source, &destination)?;
            let bytes = std::fs::read(&destination)?;
            let digest = sha256_hex(&bytes);
            total_bytes += bytes.len() as i64;
            manifest_attachments.push(ManifestAttachment {
                rel_path,
                sha256: digest,
                bytes: bytes.len() as i64,
            });
        }

        let (note_count, item_count, policy_version) = {
            let conn = self.conn();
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
            (note_count, item_count, policy_version)
        };

        let created_at = now_ms();
        let manifest = BackupManifest {
            schema_version: LATEST_SCHEMA_VERSION,
            created_at,
            app_version: env!("CARGO_PKG_VERSION").to_string(),
            db_file: "stellajot.db".to_string(),
            note_count,
            item_count,
            policy_version,
            attachments: manifest_attachments,
            missing_attachments: missing,
        };
        std::fs::write(
            backup_dir.join("backup_manifest.json"),
            serde_json::to_vec_pretty(&manifest)?,
        )?;

        let retained = prune_backups(&backup_root, keep)?;
        Ok(BackupReport {
            backup_dir: backup_dir.to_string_lossy().to_string(),
            created_at,
            schema_version: LATEST_SCHEMA_VERSION,
            attachment_count: manifest.attachments.len() as i64,
            total_bytes,
            retained,
        })
    }

    /// 列出已有备份目录（含时间、大小、附件数、路径），按创建时间倒序。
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
            if !path.is_dir() {
                continue;
            }
            let is_backup_dir = path
                .file_name()
                .and_then(|name| name.to_str())
                .map(|name| name.starts_with("backup-"))
                .unwrap_or(false);
            if !is_backup_dir {
                continue;
            }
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
            let attachment_bytes: i64 = manifest.attachments.iter().map(|item| item.bytes).sum();
            entries.push(BackupEntry {
                backup_dir: path.to_string_lossy().to_string(),
                created_at: manifest.created_at,
                schema_version: manifest.schema_version,
                attachment_count: manifest.attachments.len() as i64,
                note_count: manifest.note_count,
                item_count: manifest.item_count,
                total_bytes: db_bytes + attachment_bytes,
            });
        }
        entries.sort_by(|a, b| {
            b.created_at
                .cmp(&a.created_at)
                .then_with(|| b.backup_dir.cmp(&a.backup_dir))
        });
        Ok(entries)
    }

    /// 先校验数据库完整性与每个附件 SHA-256，全部通过后才切换；
    /// 切换前把现有数据库与附件移动到 pre-restore 快照目录。
    pub fn restore_backup(
        backup_dir: impl AsRef<Path>,
        target_data_dir: impl AsRef<Path>,
    ) -> Result<RestoreReport> {
        let backup_dir = backup_dir.as_ref();
        let target_data_dir = target_data_dir.as_ref();
        let manifest_path = backup_dir.join("backup_manifest.json");
        let manifest: BackupManifest = serde_json::from_slice(&std::fs::read(&manifest_path)?)
            .map_err(|e| ApiError::new("RESTORE_ERROR", format!("备份清单损坏：{e}")))?;
        if !(1..=LATEST_SCHEMA_VERSION).contains(&manifest.schema_version) {
            return Err(ApiError::new(
                "RESTORE_ERROR",
                format!(
                    "备份 schema 版本 {} 与当前支持的 {} 不一致",
                    manifest.schema_version, LATEST_SCHEMA_VERSION
                ),
            ));
        }

        let staging = target_data_dir.join(format!(".restore-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&staging)?;
        // 先在暂存目录完成全部校验与复制；任何失败（含 I/O 错误）都清理暂存目录，绝不触碰目标数据。
        if let Err(error) = stage_backup_for_restore(backup_dir, &manifest, &staging) {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(error);
        }
        let staged_db = staging.join("stellajot.db");

        // 3) 原子切换，保留切换前快照
        std::fs::create_dir_all(target_data_dir)?;
        let snapshot = target_data_dir.join(format!(
            "pre-restore-{}",
            chrono::Utc::now().format("%Y%m%d-%H%M%S")
        ));
        std::fs::create_dir_all(&snapshot)?;
        let target_db = target_data_dir.join("stellajot.db");
        let target_attachments = target_data_dir.join("attachments");
        for suffix in ["-wal", "-shm"] {
            let sidecar = target_data_dir.join(format!("stellajot.db{suffix}"));
            if sidecar.exists() {
                let _ = std::fs::remove_file(sidecar);
            }
        }
        if target_db.exists() {
            std::fs::rename(&target_db, snapshot.join("stellajot.db"))?;
        }
        if target_attachments.exists() {
            std::fs::rename(&target_attachments, snapshot.join("attachments"))?;
        }
        std::fs::rename(&staged_db, &target_db)?;
        if staging.join("attachments").exists() {
            std::fs::rename(staging.join("attachments"), &target_attachments)?;
        } else {
            std::fs::create_dir_all(&target_attachments)?;
        }
        let _ = std::fs::remove_dir_all(&staging);

        Ok(RestoreReport {
            restored_from: backup_dir.to_string_lossy().to_string(),
            target_data_dir: target_data_dir.to_string_lossy().to_string(),
            snapshot_dir: snapshot.to_string_lossy().to_string(),
            schema_version: manifest.schema_version,
            attachment_count: manifest.attachments.len() as i64,
        })
    }

    /// 纯 Markdown + 相对路径附件导出：合并写入单个 `星便签.md` 文件（不创建嵌套 `notes/` 子目录）；
    /// 默认排除 local_only=1。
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

            let items = {
                let conn = self.conn();
                let sql = format!(
                    "SELECT {ITEM_COLS} FROM items WHERE note_id=?1 AND deleted_at IS NULL ORDER BY COALESCE(plan_day,'9999-99-99'), id"
                );
                let mut stmt = conn.prepare(&sql)?;
                let rows = stmt.query_map(params![note.id], item_from_row)?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            };
            if !items.is_empty() {
                markdown.push_str("#### 待办与事件\n\n");
                for item in &items {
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
                    markdown.push_str(&format!(
                        "- [{}] {} {} {}\n",
                        mark,
                        item.title,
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

            let attachments = {
                let conn = self.conn();
                let sql = format!(
                    "SELECT {ATTACHMENT_COLS} FROM attachments WHERE note_id=?1 AND deleted_at IS NULL ORDER BY created_at"
                );
                let mut stmt = conn.prepare(&sql)?;
                let rows = stmt.query_map(params![note.id], attachment_from_row)?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            };
            if !attachments.is_empty() {
                markdown.push_str("#### 附件\n\n");
                for attachment in &attachments {
                    let source = self.attachment_absolute_path(&attachment.rel_path);
                    if source.is_file() {
                        let destination = export_dir
                            .join("attachments")
                            .join(attachment.rel_path.replace('/', std::path::MAIN_SEPARATOR_STR));
                        if let Some(parent) = destination.parent() {
                            std::fs::create_dir_all(parent)?;
                        }
                        std::fs::copy(&source, &destination)?;
                        // 确保导出的附件副本不继承只读位，避免用户在资源管理器中删除困难。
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
                            attachment.rel_path, attachment.rel_path
                        ));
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

/// 把备份数据库与附件复制到暂存目录，并校验数据库完整性与每个附件的长度/SHA-256。
/// 任何错误都由调用方统一清理暂存目录；本函数不触碰目标数据目录。
fn stage_backup_for_restore(
    backup_dir: &Path,
    manifest: &BackupManifest,
    staging: &Path,
) -> Result<()> {
    let staged_db = staging.join("stellajot.db");
    std::fs::copy(backup_dir.join(&manifest.db_file), &staged_db)?;

    // 1) 数据库完整性
    {
        let conn = Connection::open(&staged_db)?;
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
    }

    // 2) 附件摘要
    for entry in &manifest.attachments {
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
    Ok(())
}

fn prune_backups(root: &Path, keep: usize) -> Result<i64> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if root.is_dir() {
        for entry in std::fs::read_dir(root)? {
            let entry = entry?;
            let path = entry.path();
            if path.is_dir()
                && path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .map(|name| name.starts_with("backup-"))
                    .unwrap_or(false)
                && path.join("backup_manifest.json").is_file()
            {
                dirs.push(path);
            }
        }
    }
    // 以清单内的 created_at（毫秒）为准排序，同毫秒再按目录名兜底；
    // 目录名只精确到秒，连续快速创建时不能可靠区分先后。
    let created_at_of = |path: &Path| -> i64 {
        std::fs::read(path.join("backup_manifest.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<BackupManifest>(&bytes).ok())
            .map(|manifest| manifest.created_at)
            .unwrap_or(i64::MAX)
    };
    let mut keyed: Vec<(i64, PathBuf)> = dirs
        .into_iter()
        .map(|path| (created_at_of(&path), path))
        .collect();
    keyed.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let mut dirs: Vec<PathBuf> = keyed.into_iter().map(|(_, path)| path).collect();
    while dirs.len() > keep {
        let oldest = dirs.remove(0);
        std::fs::remove_dir_all(oldest)?;
    }
    Ok(dirs.len() as i64)
}
