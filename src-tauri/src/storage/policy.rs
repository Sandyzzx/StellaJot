use rusqlite::{params, Connection, OptionalExtension, Transaction};

use crate::error::{ApiError, Result};
use crate::storage::{
    read_setting_i64, read_setting_string, Database,
};

pub fn current_policy_version(conn: &Connection) -> Result<i64> {
    Ok(read_setting_i64(conn, "policy_version", 1)?.max(1))
}

/// 全量策略升级：模式降级时作废所有未发 agent 任务与 pending 提案。
pub(crate) fn bump_policy_version(
    tx: &Transaction<'_>,
    reason: &str,
    now: i64,
) -> Result<i64> {
    bump_scoped(tx, reason, now, None)
}

/// 定向策略升级：来源标为 local_only / 软删除时只影响相关目标。
pub(crate) fn bump_policy_version_for_targets(
    tx: &Transaction<'_>,
    reason: &str,
    now: i64,
    targets: &[(String, String)],
) -> Result<i64> {
    bump_scoped(tx, reason, now, Some(targets))
}

fn bump_scoped(
    tx: &Transaction<'_>,
    reason: &str,
    now: i64,
    targets: Option<&[(String, String)]>,
) -> Result<i64> {
    let current = current_policy_version(tx)?;
    let next = current.saturating_add(1);
    tx.execute(
        "INSERT INTO settings(key, value_json) VALUES('policy_version', ?1)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
        params![serde_json::to_string(&next)?],
    )?;

    match targets {
        None => {
            tx.execute(
                "UPDATE jobs SET state='invalidated', error_code='POLICY_CHANGED', updated_at=?1
                 WHERE kind='agent' AND state='queued'",
                params![now],
            )?;
            tx.execute(
                "UPDATE proposals SET status='invalidated' WHERE status='pending'",
                [],
            )?;
        }
        Some(items) => {
            for (kind, id) in items {
                tx.execute(
                    "UPDATE proposals SET status='invalidated'
                     WHERE status='pending' AND target_kind=?1 AND target_id=?2",
                    params![kind, id],
                )?;
                let needle = format!("%\"{id}\"%");
                // 来源被删除/收紧时，所有以它为来源的待处理提案一并失效（删源即失效）。
                tx.execute(
                    "UPDATE proposals SET status='invalidated'
                     WHERE status='pending' AND sources_json LIKE ?1",
                    params![needle],
                )?;
                tx.execute(
                    "UPDATE jobs SET state='invalidated', error_code='POLICY_CHANGED', updated_at=?1
                     WHERE kind='agent' AND state='queued'
                       AND (scope_json LIKE ?2 OR dedup_key LIKE ?2)",
                    params![now, needle],
                )?;
            }
        }
    }

    // 只记录一条轻量诊断历史，便于排查策略版本变化；不绑定具体 operationId。
    let operation_id = format!("policy-bump-{next}");
    let delta = serde_json::json!({
        "reason": reason,
        "from": current,
        "to": next,
    });
    tx.execute(
        "INSERT OR IGNORE INTO history(operation_id,batch_id,actor,target_kind,target_id,before_version,after_version,delta_json,created_at)
         VALUES(?1,?1,'system','policy','policy_version',?2,?3,?4,?5)",
        params![
            operation_id,
            current,
            next,
            serde_json::to_string(&delta)?,
            now
        ],
    )?;

    Ok(next)
}

pub(crate) fn invalidate_pending_proposals_for_target(
    tx: &Transaction<'_>,
    target_kind: &str,
    target_id: &str,
) -> Result<()> {
    tx.execute(
        "UPDATE proposals SET status='invalidated'
         WHERE status='pending' AND target_kind=?1 AND target_id=?2",
        params![target_kind, target_id],
    )?;
    Ok(())
}

pub(crate) fn invalidate_pending_agent_jobs_for_target(
    tx: &Transaction<'_>,
    target_id: &str,
    now: i64,
) -> Result<()> {
    let needle = format!("%\"{target_id}\"%");
    tx.execute(
        "UPDATE jobs SET state='invalidated', error_code='POLICY_CHANGED', updated_at=?1
         WHERE kind='agent' AND state='queued'
           AND (scope_json LIKE ?2 OR dedup_key LIKE ?2)",
        params![now, needle],
    )?;
    Ok(())
}

/// 便签标为 local_only 时，派生待办与提案一起收紧；附件通过父便签继承。
pub(crate) fn propagate_note_local_only(
    tx: &Transaction<'_>,
    note_id: &str,
    now: i64,
) -> Result<Vec<String>> {
    let item_ids: Vec<String> = {
        let mut stmt =
            tx.prepare("SELECT id FROM items WHERE note_id=?1 AND deleted_at IS NULL")?;
        let rows = stmt.query_map(params![note_id], |row| row.get(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    for item_id in &item_ids {
        tx.execute(
            "UPDATE items SET local_only=1, version=version+1, updated_at=?1
             WHERE id=?2 AND local_only=0",
            params![now, item_id],
        )?;
    }

    let attachment_ids: Vec<String> = {
        let mut stmt =
            tx.prepare("SELECT id FROM attachments WHERE note_id=?1 AND deleted_at IS NULL")?;
        let rows = stmt.query_map(params![note_id], |row| row.get(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };

    let mut targets: Vec<(String, String)> = Vec::new();
    targets.push(("note".to_string(), note_id.to_string()));
    for item_id in &item_ids {
        targets.push(("item".to_string(), item_id.clone()));
    }
    for attachment_id in &attachment_ids {
        targets.push(("attachment".to_string(), attachment_id.clone()));
    }
    bump_policy_version_for_targets(tx, "来源标为仅本地", now, &targets)?;
    for (kind, id) in &targets {
        invalidate_pending_proposals_for_target(tx, kind, id)?;
        invalidate_pending_agent_jobs_for_target(tx, id, now)?;
    }
    Ok(item_ids)
}

/// 来源是否带 local_only（含父便签/草稿继承）。
pub(crate) fn source_local_only(
    conn: &Connection,
    target_kind: &str,
    target_id: &str,
) -> Result<Option<bool>> {
    match target_kind {
        "note" => {
            let value: Option<(i64, Option<i64>)> = conn
                .query_row(
                    "SELECT local_only, deleted_at FROM notes WHERE id=?1",
                    params![target_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?;
            Ok(value.map(|(local_only, deleted)| local_only != 0 || deleted.is_some()))
        }
        "item" => {
            let value: Option<(i64, Option<i64>, Option<i64>, Option<i64>)> = conn
                .query_row(
                    "SELECT i.local_only, i.deleted_at, n.local_only, n.deleted_at
                     FROM items i LEFT JOIN notes n ON n.id=i.note_id WHERE i.id=?1",
                    params![target_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
                .optional()?;
            Ok(value.map(|(local, deleted, parent_local, parent_deleted)| {
                local != 0
                    || deleted.is_some()
                    || parent_local.unwrap_or(0) != 0
                    || parent_deleted.is_some()
            }))
        }
        "attachment" => {
            // 归属便签的附件（draft_id IS NULL）按便签的 local_only / 删除状态继承；
            // 归属草稿的附件（note_id IS NULL）按草稿的 local_only 继承；父对象缺失一律视为受限。
            let value: Option<(
                Option<i64>,
                Option<String>,
                Option<String>,
                Option<i64>,
                Option<i64>,
                Option<i64>,
            )> = conn
                .query_row(
                    "SELECT a.deleted_at, a.note_id, a.draft_id, n.local_only, n.deleted_at, d.local_only
                     FROM attachments a
                     LEFT JOIN notes n ON n.id=a.note_id
                     LEFT JOIN drafts d ON d.id=a.draft_id
                     WHERE a.id=?1",
                    params![target_id],
                    |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1)?,
                            row.get(2)?,
                            row.get(3)?,
                            row.get(4)?,
                            row.get(5)?,
                        ))
                    },
                )
                .optional()?;
            Ok(value.map(
                |(deleted, note_id, draft_id, note_local, note_deleted, draft_local)| {
                    if deleted.is_some() {
                        return true;
                    }
                    let note_blocked = note_id.is_some()
                        && (note_local.unwrap_or(1) != 0 || note_deleted.is_some());
                    let draft_blocked = draft_id.is_some() && draft_local.unwrap_or(1) != 0;
                    // 两个父引用都为空（异常数据）或任一父对象受限：一律禁止外发。
                    note_id.is_none() && draft_id.is_none() || note_blocked || draft_blocked
                },
            ))
        }
        "draft" => {
            let value: Option<i64> = conn
                .query_row(
                    "SELECT local_only FROM drafts WHERE id=?1",
                    params![target_id],
                    |row| row.get(0),
                )
                .optional()?;
            Ok(value.map(|v| v != 0))
        }
        _ => Ok(None),
    }
}

impl Database {
    /// 模型外发统一检查：纯本地模式、来源缺失、来源仅本地一律拒绝。
    pub fn assert_external_allowed(&self, target_kind: &str, target_id: &str) -> Result<()> {
        self.with_conn(|conn| {
            let mode = read_setting_string(conn, "ai.mode", "local")?;
            if mode == "local" {
                return Err(ApiError::policy_denied(
                    "当前为纯本地模式，禁止任何模型外发请求。",
                ));
            }
            match source_local_only(conn, target_kind, target_id)? {
                None => Err(ApiError::not_found(format!(
                    "外发检查失败：{target_kind} {target_id} 不存在"
                ))),
                Some(true) => Err(ApiError::policy_denied(format!(
                    "{target_kind} {target_id} 被标为仅本地或已删除，禁止进入模型上下文。"
                ))),
                Some(false) => Ok(()),
            }
        })
    }

    pub fn assert_external_allowed_many(&self, sources: &[(String, String)]) -> Result<()> {
        for (kind, id) in sources {
            self.assert_external_allowed(kind, id)?;
        }
        Ok(())
    }

    pub fn is_source_local_only(&self, target_kind: &str, target_id: &str) -> Result<bool> {
        self.with_conn(|conn| Ok(source_local_only(conn, target_kind, target_id)?.unwrap_or(true)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::models::{CreateItemInput, CreateNoteInput, ItemKind};
    use crate::storage::Database;
    use tempfile::tempdir;

    fn setup() -> (tempfile::TempDir, Database) {
        let dir = tempdir().unwrap();
        let db = Database::open(dir.path().join("t.db"), dir.path()).unwrap();
        (dir, db)
    }

    #[test]
    fn local_only_inherits_and_blocks_external() {
        let (_dir, db) = setup();
        let note = db
            .create_note(
                "op-n1",
                CreateNoteInput {
                    body: "仅本地：报价底线".into(),
                    local_only: true,
                    ..Default::default()
                },
            )
            .unwrap();
        let item = db
            .create_item(
                "op-i1",
                CreateItemInput {
                    note_id: Some(note.id.clone()),
                    kind: ItemKind::Todo,
                    title: "确认报价".into(),
                    plan_day: Some("2026-12-21".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        assert!(item.local_only, "派生待办必须继承 local_only");

        // 默认纯本地模式也拒绝
        assert!(db.assert_external_allowed("note", &note.id).is_err());
        db.set_ai_mode("op-mode", "smart").unwrap();
        // 切到智能模式后仍不能解除仅本地
        let err = db.assert_external_allowed("item", &item.id).unwrap_err();
        assert_eq!(err.code, "POLICY_DENIED");
        let err = db.assert_external_allowed("note", &note.id).unwrap_err();
        assert_eq!(err.code, "POLICY_DENIED");

        // 普通便签允许
        let public = db
            .create_note(
                "op-n2",
                CreateNoteInput {
                    body: "可外发".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        db.assert_external_allowed("note", &public.id).unwrap();
    }

    #[test]
    fn downgrade_bumps_policy_and_invalidates_queued_agent_jobs() {
        let (_dir, db) = setup();
        db.set_ai_mode("op-mode-1", "smart").unwrap();
        let note = db
            .create_note(
                "op-n",
                CreateNoteInput {
                    body: "准备评审".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        let job = db
            .enqueue_agent_job(
                "job-op",
                "prep",
                &format!("{{\"noteId\":\"{}\"}}", note.id),
                "agent:prep:1",
            )
            .unwrap();
        assert_eq!(job.state, "queued");
        let before = db.policy_version().unwrap();
        db.set_ai_mode("op-mode-2", "local").unwrap();
        let after = db.policy_version().unwrap();
        assert_eq!(after, before + 1);
        let state: String = db
            .conn()
            .query_row(
                "SELECT state FROM jobs WHERE id=?1",
                params![job.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(state, "invalidated");
    }
}
