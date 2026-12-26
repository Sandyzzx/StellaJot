//! Only publish a complete copy. Never rename or mutate the old database.
use crate::error::{ApiError, Result};
use rusqlite::{Connection, OpenFlags};
use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

fn copy_tree(source: &Path, dest: &Path) -> Result<()> {
    if !source.try_exists()? {
        return Ok(());
    }
    if source.symlink_metadata()?.is_symlink() {
        return Err(ApiError::validation("迁移目录不允许符号链接"));
    }
    fs::create_dir_all(dest)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let target = dest.join(entry.file_name());
        let kind = entry.file_type()?;
        if kind.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else if kind.is_file() {
            fs::copy(entry.path(), target)?;
        } else {
            return Err(ApiError::validation("迁移目录包含特殊文件"));
        }
    }
    Ok(())
}

pub fn select(install: &Path, legacy: &Path) -> Result<PathBuf> {
    let data = install.join("data");
    let old = legacy.join("stellajot.db");
    if data.join("stellajot.db").try_exists()? {
        return Ok(data);
    }
    if data.try_exists()? && fs::read_dir(&data)?.next().is_some() {
        return Err(ApiError::validation(
            "data 目录不为空且缺少数据库，请检查后再启动",
        ));
    }
    let stage = install.join(format!(".migrate-{}", uuid::Uuid::new_v4()));
    if let Err(e) = fs::create_dir(&stage) {
        if e.kind() == std::io::ErrorKind::PermissionDenied && !data.exists() {
            return Ok(legacy.to_owned());
        }
        return Err(e.into());
    }
    let result = (|| -> Result<()> {
        if old.try_exists()? {
            let source = Connection::open_with_flags(&old, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            let mut dest = Connection::open(stage.join("stellajot.db"))?;
            {
                let backup = rusqlite::backup::Backup::new(&source, &mut dest)?;
                backup.run_to_completion(256, Duration::from_millis(5), None)?;
            }
            let check: String = dest.query_row("PRAGMA quick_check", [], |r| r.get(0))?;
            if check != "ok" {
                return Err(ApiError::validation("旧库迁移校验失败"));
            }
            for name in ["attachments", "backups"] {
                copy_tree(&legacy.join(name), &stage.join(name))?;
            }
            let mut stmt =
                dest.prepare("SELECT rel_path,digest FROM attachments WHERE deleted_at IS NULL")?;
            let rows =
                stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            for row in rows {
                let (rel, digest) = row?;
                if !Path::new(&rel)
                    .components()
                    .all(|v| matches!(v, std::path::Component::Normal(_)))
                    || crate::util::sha256_hex(&fs::read(stage.join("attachments").join(rel))?)
                        != digest
                {
                    return Err(ApiError::validation("附件迁移校验失败"));
                }
            }
        }
        if data.exists() {
            fs::remove_dir(&data)?;
        }
        fs::rename(&stage, &data)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&stage);
    }
    result?;
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn portable_copy_includes_wal_and_never_replaces_existing_data() {
        let root = tempfile::tempdir().unwrap();
        let old = root.path().join("old");
        let db = crate::storage::Database::open(old.join("stellajot.db"), &old).unwrap();
        db.create_note(
            "migrate",
            crate::storage::models::CreateNoteInput {
                body: "旧库".into(),
                ..Default::default()
            },
        )
        .unwrap();
        let data = select(root.path(), &old).unwrap();
        let new = crate::storage::Database::open(data.join("stellajot.db"), &data).unwrap();
        assert_eq!(new.list_notes(5, 0).unwrap()[0].body, "旧库");
        db.create_note("later", Default::default()).unwrap();
        assert_eq!(select(root.path(), &old).unwrap(), data);
        assert_eq!(new.list_notes(5, 0).unwrap().len(), 1);
        assert_eq!(db.list_notes(5, 0).unwrap().len(), 2);
    }
}
