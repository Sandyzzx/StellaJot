use std::collections::HashMap;

use rusqlite::{params, Connection, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::Result;
use crate::storage::{read_setting, read_setting_i64};

const IGNORE_PAUSE_THRESHOLD: i64 = 3;
const IGNORE_PAUSE_MS: i64 = 7 * 24 * 60 * 60 * 1000;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SuggestionPauseState {
    #[serde(default)]
    pub streak: i64,
    #[serde(default)]
    pub paused_until: Option<i64>,
}

fn bucket_for_proposal_kind(proposal_kind: &str) -> Option<&'static str> {
    match proposal_kind {
        "triage" => Some("triage"),
        "prep" => Some("prep"),
        _ => None,
    }
}

fn read_ignore_state(conn: &Connection) -> Result<HashMap<String, SuggestionPauseState>> {
    let value = read_setting(conn, "assistant.ignore_state")?;
    Ok(match value {
        Some(Value::String(raw)) => {
            serde_json::from_str::<HashMap<String, SuggestionPauseState>>(&raw).unwrap_or_default()
        }
        Some(Value::Object(_)) => {
            serde_json::from_value::<HashMap<String, SuggestionPauseState>>(value.unwrap())
                .unwrap_or_default()
        }
        _ => HashMap::new(),
    })
}

fn write_ignore_state(
    conn: &Connection,
    state: &HashMap<String, SuggestionPauseState>,
) -> Result<()> {
    let value = serde_json::to_value(state)?;
    conn.execute(
        "INSERT INTO settings(key, value_json) VALUES(?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
        params!["assistant.ignore_state", serde_json::to_string(&value)?],
    )?;
    Ok(())
}

/// 旧助手提案被忽略时记录连续忽略次数（纯本地历史元数据，不发起任何请求）。
pub(crate) fn record_proposal_ignored(
    conn: &Connection,
    proposal_kind: &str,
    now_ms: i64,
) -> Result<()> {
    let Some(bucket) = bucket_for_proposal_kind(proposal_kind) else {
        return Ok(());
    };
    let mut state = read_ignore_state(conn)?;
    let entry = state.entry(bucket.to_string()).or_default();
    if let Some(until) = entry.paused_until {
        if until <= now_ms {
            entry.paused_until = None;
            entry.streak = 0;
        }
    }
    if entry.paused_until.is_none() {
        entry.streak = entry.streak.saturating_add(1);
        if entry.streak >= IGNORE_PAUSE_THRESHOLD {
            entry.streak = 0;
            entry.paused_until = Some(now_ms.saturating_add(IGNORE_PAUSE_MS));
        }
    }
    write_ignore_state(conn, &state)
}

/// 旧助手提案被明确采纳时清零连续忽略计数（暂停仍由用户手动恢复）。
pub(crate) fn record_proposal_accepted(conn: &Connection, proposal_kind: &str) -> Result<()> {
    let Some(bucket) = bucket_for_proposal_kind(proposal_kind) else {
        return Ok(());
    };
    let mut state = read_ignore_state(conn)?;
    if let Some(entry) = state.get_mut(bucket) {
        entry.streak = 0;
        write_ignore_state(conn, &state)?;
    }
    Ok(())
}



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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::models::CreateNoteInput;
    use crate::storage::Database;

    fn setup() -> (tempfile::TempDir, Database) {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(dir.path().join("t.db"), dir.path()).unwrap();
        (dir, db)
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
