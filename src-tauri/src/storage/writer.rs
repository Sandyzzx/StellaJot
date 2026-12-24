use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Transaction};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

use crate::error::{ApiError, Result};
use crate::storage::models::*;
use crate::storage::policy;
use crate::storage::{
    next_version, read_setting_bool, record_history, Database,
};
use crate::util::{
    add_days, bool_int, local_date, local_ms, normalize_text, now_ms, parse_date, parse_tz,
};

fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn validate_day(day: &Option<String>) -> Result<()> {
    if let Some(value) = day {
        parse_date(value)?;
    }
    Ok(())
}

fn validate_item_shape(item: &Item) -> Result<()> {
    validate_day(&item.plan_day)?;
    validate_day(&item.original_day)?;
    validate_day(&item.due_day)?;
    if item.due_day.is_some() && item.due_at.is_some() {
        return Err(ApiError::validation("dueDay 与 dueAt 只能二选一"));
    }
    if item.kind == ItemKind::Event && item.starts_at.is_none() {
        return Err(ApiError::validation("固定事件必须有 startsAt"));
    }
    if let Some(ends) = item.ends_at {
        match item.starts_at {
            Some(starts) if ends >= starts => {}
            _ => return Err(ApiError::validation("endsAt 必须不早于 startsAt")),
        }
    }
    if let Some(offset) = item.remind_offset_min {
        if !(-10_080..=0).contains(&offset) {
            return Err(ApiError::validation("提醒相对偏移必须在 -10080..=0 分钟之间"));
        }
    }
    parse_tz(&item.tz)?;
    Ok(())
}

pub(crate) fn fetch_note(conn: &Connection, id: &str) -> Result<Option<Note>> {
    let sql = format!("SELECT {NOTE_COLS} FROM notes WHERE id = ?1");
    Ok(conn
        .query_row(&sql, params![id], note_from_row)
        .optional()?)
}

pub(crate) fn fetch_item(conn: &Connection, id: &str) -> Result<Option<Item>> {
    let sql = format!("SELECT {ITEM_COLS} FROM items WHERE id = ?1");
    Ok(conn
        .query_row(&sql, params![id], item_from_row)
        .optional()?)
}

pub(crate) fn fetch_draft(conn: &Connection, id: &str) -> Result<Option<Draft>> {
    let sql = format!("SELECT {DRAFT_COLS} FROM drafts WHERE id = ?1");
    Ok(conn
        .query_row(&sql, params![id], draft_from_row)
        .optional()?)
}

pub(crate) fn fetch_attachment(conn: &Connection, id: &str) -> Result<Option<Attachment>> {
    let sql = format!("SELECT {ATTACHMENT_COLS} FROM attachments WHERE id = ?1");
    Ok(conn
        .query_row(&sql, params![id], attachment_from_row)
        .optional()?)
}

pub(crate) fn fetch_job(conn: &Connection, id: &str) -> Result<Option<Job>> {
    let sql = format!("SELECT {JOB_COLS} FROM jobs WHERE id = ?1");
    Ok(conn
        .query_row(&sql, params![id], job_from_row)
        .optional()?)
}

pub(crate) fn fetch_proposal(conn: &Connection, id: &str) -> Result<Option<Proposal>> {
    let sql = format!("SELECT {PROPOSAL_COLS} FROM proposals WHERE id = ?1");
    Ok(conn
        .query_row(&sql, params![id], proposal_from_row)
        .optional()?)
}

fn note_value(note: &Note) -> Value {
    serde_json::to_value(note).unwrap_or(Value::Null)
}

fn item_value(item: &Item) -> Value {
    serde_json::to_value(item).unwrap_or(Value::Null)
}

pub(crate) fn attachment_value(attachment: &Attachment) -> Value {
    serde_json::to_value(attachment).unwrap_or(Value::Null)
}

fn draft_value(draft: &Draft) -> Value {
    serde_json::to_value(draft).unwrap_or(Value::Null)
}

fn proposal_value(proposal: &Proposal) -> Value {
    serde_json::to_value(proposal).unwrap_or(Value::Null)
}

fn job_value(job: &Job) -> Value {
    serde_json::to_value(job).unwrap_or(Value::Null)
}

pub(crate) fn delete_search_doc(tx: &Transaction<'_>, kind: &str, id: &str) -> Result<()> {
    tx.execute(
        "DELETE FROM search_docs WHERE source_kind=?1 AND source_id=?2",
        params![kind, id],
    )?;
    // 可重建派生向量：记录被删除、标为不可搜索或正文清空时立即失效，绝不等待后台清理。
    tx.execute(
        "DELETE FROM memory_vectors WHERE source_kind=?1 AND source_id=?2",
        params![kind, id],
    )?;
    tx.execute(
        "DELETE FROM memory_vector_chunks WHERE source_kind=?1 AND source_id=?2",
        params![kind, id],
    )?;
    Ok(())
}

pub(crate) fn upsert_search_doc(
    tx: &Transaction<'_>,
    kind: &str,
    id: &str,
    text: &str,
    version: i64,
) -> Result<()> {
    let normalized = normalize_text(text);
    if normalized.is_empty() {
        delete_search_doc(tx, kind, id)?;
        return Ok(());
    }
    let existing: Option<(String, i64)> = tx
        .query_row(
            "SELECT normalized, source_version FROM search_docs WHERE source_kind=?1 AND source_id=?2",
            params![kind, id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let content_changed = match &existing {
        Some((previous, previous_version)) => {
            previous != &normalized || *previous_version != version
        }
        None => true,
    };
    if content_changed {
        // 正文或记录版本变化后旧片段立即失效，由后台增量索引重新生成。
        tx.execute(
            "DELETE FROM memory_vectors WHERE source_kind=?1 AND source_id=?2",
            params![kind, id],
        )?;
        tx.execute(
            "DELETE FROM memory_vector_chunks WHERE source_kind=?1 AND source_id=?2",
            params![kind, id],
        )?;
    }
    tx.execute(
        "INSERT INTO search_docs(source_kind,source_id,normalized,source_version)
         VALUES(?1,?2,?3,?4)
         ON CONFLICT(source_kind,source_id) DO UPDATE SET
           normalized=excluded.normalized,
           source_version=excluded.source_version",
        params![kind, id, normalized, version],
    )?;
    Ok(())
}

pub(crate) fn sync_note_doc(tx: &Transaction<'_>, note: &Note) -> Result<()> {
    if note.deleted_at.is_some() || !note.searchable {
        return delete_search_doc(tx, "note", &note.id);
    }
    let text = format!("{}\n{}", note.title, note.body);
    upsert_search_doc(tx, "note", &note.id, &text, note.version)
}

pub(crate) fn sync_item_doc(tx: &Transaction<'_>, item: &Item) -> Result<()> {
    if item.deleted_at.is_some() || !item.searchable {
        return delete_search_doc(tx, "item", &item.id);
    }
    upsert_search_doc(tx, "item", &item.id, &item.title, item.version)
}

pub(crate) fn sync_attachment_doc(tx: &Transaction<'_>, attachment: &Attachment) -> Result<()> {
    if attachment.deleted_at.is_some() {
        return delete_search_doc(tx, "attachment", &attachment.id);
    }
    let Some(note_id) = attachment.note_id.as_deref() else {
        return delete_search_doc(tx, "attachment", &attachment.id);
    };
    let note = fetch_note(tx, note_id)?;
    let Some(note) = note else {
        return delete_search_doc(tx, "attachment", &attachment.id);
    };
    if note.deleted_at.is_some() || !note.searchable {
        return delete_search_doc(tx, "attachment", &attachment.id);
    }
    let text = attachment
        .ocr_edited
        .as_deref()
        .or(attachment.ocr_raw.as_deref())
        .unwrap_or("");
    upsert_search_doc(tx, "attachment", &attachment.id, text, attachment.version)
}

pub(crate) fn sync_attachment_docs_for_note(
    tx: &Transaction<'_>,
    note_id: &str,
) -> Result<()> {
    let ids: Vec<String> = {
        let mut stmt = tx.prepare("SELECT id FROM attachments WHERE note_id=?1")?;
        let rows = stmt.query_map(params![note_id], |row| row.get(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    for id in ids {
        if let Some(attachment) = fetch_attachment(tx, &id)? {
            sync_attachment_doc(tx, &attachment)?;
        }
    }
    Ok(())
}

fn enqueue_ocr_job(
    tx: &Transaction<'_>,
    attachment: &Attachment,
    trigger_kind: &str,
    force: bool,
    now: i64,
) -> Result<Job> {
    let dedup_key = format!("ocr:{}:{}", attachment.id, attachment.digest);
    let policy_version = policy::current_policy_version(tx)?;
    let scope = json!({
        "attachmentId": attachment.id,
        "relPath": attachment.rel_path,
        "digest": attachment.digest,
    })
    .to_string();

    let existing: Option<Job> = {
        let sql = format!("SELECT {JOB_COLS} FROM jobs WHERE dedup_key=?1");
        tx.query_row(&sql, params![dedup_key], job_from_row)
            .optional()?
    };
    if let Some(mut job) = existing {
        let should_requeue = force || matches!(job.state.as_str(), "failed" | "interrupted" | "invalidated" | "cancelled");
        if should_requeue {
            tx.execute(
                "UPDATE jobs SET state='queued', error_code=NULL, attempts=0,
                   policy_version=?1, scope_json=?2, updated_at=?3
                 WHERE id=?4",
                params![policy_version, scope, now, job.id],
            )?;
            job.state = "queued".to_string();
            job.error_code = None;
            job.attempts = 0;
            job.policy_version = policy_version;
            job.scope_json = scope;
            job.updated_at = now;
        }
        return Ok(job);
    }

    let id = new_id();
    tx.execute(
        "INSERT INTO jobs(id,kind,trigger_kind,scope_json,policy_version,dedup_key,state,attempts,error_code,updated_at)
         VALUES(?1,'ocr',?2,?3,?4,?5,'queued',0,NULL,?6)",
        params![id, trigger_kind, scope, policy_version, dedup_key, now],
    )?;
    fetch_job(tx, &id)?.ok_or_else(|| ApiError::internal("OCR 作业写入后不可见"))
}

impl Database {
    // ---------------------------------------------------------------- 便签

    pub fn create_note(&self, operation_id: &str, input: CreateNoteInput) -> Result<Note> {
        validate_day(&input.day)?;
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            let ts = now_ms();
            let note = Note {
                completed_at: None,
                legacy_resident: false,
                legacy_resident_at: None,
                legacy_title: None,
                cover_id: None,
                id: new_id(),
                title: input.title,
                body: input.body,
                day: input.day,
                color: input.color,
                local_only: input.local_only,
                searchable: input.searchable,
                version: 1,
                created_at: ts,
                updated_at: ts,
                deleted_at: None,
            };
            tx.execute(
                "INSERT INTO notes(id,title,body,day,color,local_only,searchable,version,created_at,updated_at,deleted_at,v13_migrated)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,NULL,1)",
                params![
                    note.id,
                    note.title,
                    note.body,
                    note.day,
                    note.color,
                    bool_int(note.local_only),
                    bool_int(note.searchable),
                    note.version,
                    note.created_at,
                    note.updated_at
                ],
            )?;
            sync_note_doc(tx, &note)?;
            record_history(
                tx,
                op,
                batch,
                "user",
                "note",
                &note.id,
                None,
                Some(note.version),
                None,
                Some(note_value(&note)),
            )?;
            let events = vec![DomainEvent::new(DomainEventName::Note, &note.id, note.version)];
            Ok((note, events))
        })
    }

    pub fn get_note(&self, id: &str) -> Result<Note> {
        self.with_conn(|conn| {
            fetch_note(conn, id)?.ok_or_else(|| ApiError::not_found(format!("便签 {id} 不存在")))
        })
    }

    /// 首页的旧常驻入口不受最近便签的分页限制。
    pub fn list_notes_with_legacy(&self, limit: i64, offset: i64) -> Result<Vec<Note>> {
        self.with_conn(|conn| {
            let sql = format!(
                "SELECT {NOTE_COLS} FROM notes WHERE deleted_at IS NULL AND
                 (legacy_resident=1 OR id IN (SELECT id FROM notes WHERE deleted_at IS NULL
                 ORDER BY updated_at DESC,id LIMIT ?1 OFFSET ?2)) ORDER BY updated_at DESC,id"
            );
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map(params![limit.clamp(1, 500), offset.max(0)], note_from_row)?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    pub fn list_notes(&self, limit: i64, offset: i64) -> Result<Vec<Note>> {
        let limit = limit.clamp(1, 500);
        let offset = offset.max(0);
        self.with_conn(|conn| {
            let sql = format!(
                "SELECT {NOTE_COLS} FROM notes WHERE deleted_at IS NULL ORDER BY updated_at DESC, id LIMIT ?1 OFFSET ?2"
            );
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map(params![limit, offset], note_from_row)?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    pub fn update_note(
        &self,
        operation_id: &str,
        id: &str,
        base_version: i64,
        patch: NotePatch,
    ) -> Result<Note> {
        let id = id.to_string();
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            let before = fetch_note(tx, &id)?
                .ok_or_else(|| ApiError::not_found(format!("便签 {id} 不存在")))?;
            if before.deleted_at.is_some() {
                return Err(ApiError::not_found(format!("便签 {id} 已在回收站")));
            }
            if before.version != base_version {
                return Err(ApiError::conflict(before.version));
            }

            let mut next = before.clone();
            if let Some(done) = patch.done { next.completed_at = done.then(now_ms); }
            if let Some(title) = patch.title {
                next.title = title;
            }
            if let Some(body) = patch.body {
                next.body = body;
            }
            if patch.clear_day {
                next.day = None;
            } else if let Some(day) = patch.day {
                next.day = Some(day);
            }
            if let Some(color) = patch.color {
                next.color = color;
            }
            if let Some(local_only) = patch.local_only {
                next.local_only = local_only;
            }
            if let Some(searchable) = patch.searchable {
                next.searchable = searchable;
            }
            validate_day(&next.day)?;
            next.version = next_version(before.version);
            next.updated_at = now_ms();
            let became_local = !before.local_only && next.local_only;
            let searchable_changed = before.searchable != next.searchable;

            tx.execute(
                "UPDATE notes SET title=?1,body=?2,day=?3,color=?4,local_only=?5,searchable=?6,version=?7,updated_at=?8,completed_at=?10 WHERE id=?9",
                params![
                    next.title,
                    next.body,
                    next.day,
                    next.color,
                    bool_int(next.local_only),
                    bool_int(next.searchable),
                    next.version,
                    next.updated_at,
                    next.id,
                    next.completed_at
                ],
            )?;
            sync_note_doc(tx, &next)?;
            if searchable_changed || next.deleted_at.is_some() {
                sync_attachment_docs_for_note(tx, &next.id)?;
            }
            if became_local {
                policy::propagate_note_local_only(tx, &next.id, next.updated_at)?;
            }
            // 便签内容变化后，基于旧版本生成的待处理提案立即失效，不能静默套用。
            policy::invalidate_pending_proposals_for_target(tx, "note", &next.id)?;
            record_history(
                tx,
                op,
                batch,
                "user",
                "note",
                &next.id,
                Some(before.version),
                Some(next.version),
                Some(note_value(&before)),
                Some(note_value(&next)),
            )?;
            let events = vec![DomainEvent::new(DomainEventName::Note, &next.id, next.version)];
            Ok((next, events))
        })
    }

    pub fn delete_note(&self, operation_id: &str, id: &str, base_version: i64) -> Result<()> {
        let id = id.to_string();
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            let before = fetch_note(tx, &id)?
                .ok_or_else(|| ApiError::not_found(format!("便签 {id} 不存在")))?;
            if before.deleted_at.is_some() {
                return Ok(((), Vec::new()));
            }
            if before.version != base_version {
                return Err(ApiError::conflict(before.version));
            }
            // 保证整条便签的删除时间戳严格晚于此前已单独删除的子待办/附件，避免同毫秒时钟下恢复便签时误复活早期删除项。
            let max_prior_deleted: Option<i64> = tx.query_row(
                "SELECT MAX(deleted_at) FROM (
                   SELECT deleted_at FROM items WHERE note_id=?1 AND deleted_at IS NOT NULL
                   UNION ALL
                   SELECT deleted_at FROM attachments WHERE note_id=?1 AND deleted_at IS NOT NULL
                 )",
                params![id],
                |row| row.get(0),
            )?;
            let now = now_ms();
            let ts = match max_prior_deleted {
                Some(prev) if prev >= now => prev.saturating_add(1),
                _ => now,
            };
            let mut events = Vec::new();
            let mut targets = vec![("note".to_string(), id.clone())];

            let item_ids: Vec<String> = {
                let mut stmt =
                    tx.prepare("SELECT id FROM items WHERE note_id=?1 AND deleted_at IS NULL")?;
                let rows = stmt.query_map(params![id], |row| row.get(0))?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            };
            for item_id in &item_ids {
                let item_before = fetch_item(tx, item_id)?.expect("item 必须存在");
                tx.execute(
                    "UPDATE items SET deleted_at=?1, version=version+1, updated_at=?1 WHERE id=?2",
                    params![ts, item_id],
                )?;
                let item_after = fetch_item(tx, item_id)?.expect("item 必须存在");
                delete_search_doc(tx, "item", item_id)?;
                policy::invalidate_pending_proposals_for_target(tx, "item", item_id)?;
                record_history(
                    tx,
                    op,
                    batch,
                    "user",
                    "item",
                    item_id,
                    Some(item_before.version),
                    Some(item_after.version),
                    Some(item_value(&item_before)),
                    Some(item_value(&item_after)),
                )?;
                events.push(DomainEvent::new(
                    DomainEventName::Item,
                    item_id,
                    item_after.version,
                ));
                targets.push(("item".to_string(), item_id.clone()));
            }

            let attachment_ids: Vec<String> = {
                let mut stmt = tx.prepare(
                    "SELECT id FROM attachments WHERE note_id=?1 AND deleted_at IS NULL",
                )?;
                let rows = stmt.query_map(params![id], |row| row.get(0))?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            };
            for attachment_id in &attachment_ids {
                let before_attachment = fetch_attachment(tx, attachment_id)?.expect("附件必须存在");
                tx.execute(
                    "UPDATE attachments SET deleted_at=?1, version=version+1 WHERE id=?2",
                    params![ts, attachment_id],
                )?;
                let after_attachment = fetch_attachment(tx, attachment_id)?.expect("附件必须存在");
                delete_search_doc(tx, "attachment", attachment_id)?;
                record_history(
                    tx,
                    op,
                    batch,
                    "user",
                    "attachment",
                    attachment_id,
                    Some(before_attachment.version),
                    Some(after_attachment.version),
                    Some(attachment_value(&before_attachment)),
                    Some(attachment_value(&after_attachment)),
                )?;
                targets.push(("attachment".to_string(), attachment_id.clone()));
            }

            tx.execute(
                "UPDATE notes SET deleted_at=?1, version=version+1, updated_at=?1 WHERE id=?2",
                params![ts, id],
            )?;
            let after = fetch_note(tx, &id)?.expect("便签必须存在");
            delete_search_doc(tx, "note", &id)?;
            policy::invalidate_pending_proposals_for_target(tx, "note", &id)?;
            record_history(
                tx,
                op,
                batch,
                "user",
                "note",
                &id,
                Some(before.version),
                Some(after.version),
                Some(note_value(&before)),
                Some(note_value(&after)),
            )?;
            policy::bump_policy_version_for_targets(tx, "便签软删除", ts, &targets)?;
            events.insert(
                0,
                DomainEvent::new(DomainEventName::Note, &id, after.version),
            );
            Ok(((), events))
        })
    }

    // ---------------------------------------------------------------- 待办 / 事件

    pub fn create_item(&self, operation_id: &str, input: CreateItemInput) -> Result<Item> {
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            let ts = now_ms();
            let mut local_only = input.local_only;
            if let Some(note_id) = input.note_id.as_deref() {
                let note = fetch_note(tx, note_id)?
                    .ok_or_else(|| ApiError::not_found(format!("来源便签 {note_id} 不存在")))?;
                if note.deleted_at.is_some() {
                    return Err(ApiError::validation("不能给回收站中的便签新增待办"));
                }
                local_only = local_only || note.local_only;
            }
            let tz = if input.tz.trim().is_empty() {
                "Asia/Shanghai".to_string()
            } else {
                input.tz.clone()
            };
            let plan_day = input.plan_day.clone().or_else(|| {
                input
                    .starts_at
                    .map(|value| local_date(value, parse_tz(&tz).unwrap_or(chrono_tz::Asia::Shanghai)))
            });
            let original_day = input.original_day.clone().or_else(|| plan_day.clone());
            // 相对提醒随截止时间计算（offset 为相对 dueAt 的分钟数，0 表示准时）。
            let remind_offset_min = input.remind_offset_min;
            let remind_at = match (input.due_at, remind_offset_min) {
                (Some(due_at), Some(offset)) => Some(due_at.saturating_add(offset.saturating_mul(60_000))),
                _ => input.remind_at,
            };
            let item = Item {
                id: new_id(),
                note_id: input.note_id,
                kind: input.kind,
                title: input.title,
                original_day,
                plan_day,
                starts_at: input.starts_at,
                ends_at: input.ends_at,
                due_day: input.due_day,
                due_at: input.due_at,
                remind_at,
                remind_offset_min,
                tz,
                status: ItemStatus::Open,
                completed_at: None,
                manual_defers: 0,
                series_id: None,
                occurrence_key: None,
                local_only,
                searchable: input.searchable,
                version: 1,
                created_at: ts,
                updated_at: ts,
                deleted_at: None,
            };
            validate_item_shape(&item)?;
            tx.execute(
                "INSERT INTO items(id,note_id,kind,title,original_day,plan_day,starts_at,ends_at,due_day,due_at,remind_at,remind_offset_min,tz,status,completed_at,manual_defers,series_id,occurrence_key,local_only,searchable,version,created_at,updated_at,deleted_at)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,'open',NULL,0,NULL,NULL,?14,?15,1,?16,?16,NULL)",
                params![
                    item.id,
                    item.note_id,
                    item.kind,
                    item.title,
                    item.original_day,
                    item.plan_day,
                    item.starts_at,
                    item.ends_at,
                    item.due_day,
                    item.due_at,
                    item.remind_at,
                    item.remind_offset_min,
                    item.tz,
                    bool_int(item.local_only),
                    bool_int(item.searchable),
                    item.created_at
                ],
            )?;
            sync_item_doc(tx, &item)?;
            record_history(
                tx,
                op,
                batch,
                "user",
                "item",
                &item.id,
                None,
                Some(1),
                None,
                Some(item_value(&item)),
            )?;
            let events = vec![DomainEvent::new(DomainEventName::Item, &item.id, 1)];
            Ok((item, events))
        })
    }

    pub fn get_item(&self, id: &str) -> Result<Item> {
        self.with_conn(|conn| {
            fetch_item(conn, id)?.ok_or_else(|| ApiError::not_found(format!("待办 {id} 不存在")))
        })
    }

    pub fn list_items(&self, filter: ItemFilter) -> Result<Vec<Item>> {
        let limit = filter.limit.clamp(1, 1000);
        let offset = filter.offset.max(0);
        let mut conditions: Vec<&str> = Vec::new();
        let mut values: Vec<rusqlite::types::Value> = Vec::new();
        if !filter.include_deleted {
            conditions.push("deleted_at IS NULL");
        }
        if let Some(note_id) = filter.note_id {
            conditions.push("note_id = ?");
            values.push(note_id.into());
        }
        if let Some(status) = filter.status {
            conditions.push("status = ?");
            values.push(status.as_str().to_string().into());
        }
        if let Some(kind) = filter.kind {
            conditions.push("kind = ?");
            values.push(kind.as_str().to_string().into());
        }
        if let Some(plan_day) = filter.plan_day {
            conditions.push("plan_day = ?");
            values.push(plan_day.into());
        }
        if let Some(due_day) = filter.due_day {
            conditions.push("due_day = ?");
            values.push(due_day.into());
        }
        let where_clause = if conditions.is_empty() {
            "1=1".to_string()
        } else {
            conditions.join(" AND ")
        };
        let sql = format!(
            "SELECT {ITEM_COLS} FROM items WHERE {where_clause}
             ORDER BY COALESCE(due_at, starts_at, 9223372036854775807), plan_day, id LIMIT ? OFFSET ?"
        );
        values.push(limit.into());
        values.push(offset.into());
        self.with_conn(|conn| {
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map(params_from_iter(values.iter()), item_from_row)?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    pub fn update_item(
        &self,
        operation_id: &str,
        id: &str,
        base_version: i64,
        patch: ItemPatch,
    ) -> Result<Item> {
        let id = id.to_string();
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            let before = fetch_item(tx, &id)?
                .ok_or_else(|| ApiError::not_found(format!("待办 {id} 不存在")))?;
            if before.deleted_at.is_some() {
                return Err(ApiError::not_found(format!("待办 {id} 已在回收站")));
            }
            if before.version != base_version {
                return Err(ApiError::conflict(before.version));
            }
            let mut next = before.clone();
            if let Some(title) = patch.title {
                next.title = title;
            }
            if let Some(plan_day) = patch.plan_day {
                next.plan_day = Some(plan_day);
            }
            if let Some(starts_at) = patch.starts_at {
                next.starts_at = Some(starts_at);
            }
            if let Some(ends_at) = patch.ends_at {
                next.ends_at = Some(ends_at);
            }
            if let Some(due_day) = patch.due_day {
                next.due_day = Some(due_day);
            }
            let due_changed = patch.due_at.is_some();
            if let Some(due_at) = patch.due_at {
                next.due_at = Some(due_at);
            }
            if patch.clear_remind_at {
                next.remind_at = None;
                next.remind_offset_min = None;
            }
            if let Some(remind_at) = patch.remind_at {
                next.remind_at = Some(remind_at);
            }
            if patch.clear_remind_offset {
                next.remind_offset_min = None;
            }
            if let Some(offset) = patch.remind_offset_min {
                next.remind_offset_min = Some(offset);
            }
            // 相对提醒随截止时间移动；自定义绝对提醒保持不变。
            if let Some(offset) = next.remind_offset_min {
                if let Some(due_at) = next.due_at {
                    if due_changed || patch.remind_offset_min.is_some() {
                        next.remind_at = Some(due_at.saturating_add(offset.saturating_mul(60_000)));
                    }
                } else {
                    next.remind_offset_min = None;
                }
            }
            if let Some(status) = patch.status {
                next.status = status;
                match status {
                    ItemStatus::Open => {
                        next.completed_at = None;
                    }
                    ItemStatus::Done => {
                        if next.completed_at.is_none() {
                            next.completed_at = Some(now_ms());
                        }
                    }
                    ItemStatus::Archived => {}
                }
            }
            if let Some(local_only) = patch.local_only {
                next.local_only = local_only;
            }
            if let Some(searchable) = patch.searchable {
                next.searchable = searchable;
            }
            validate_item_shape(&next)?;
            next.version = next_version(before.version);
            next.updated_at = now_ms();
            tx.execute(
                "UPDATE items SET title=?1,plan_day=?2,starts_at=?3,ends_at=?4,due_day=?5,due_at=?6,
                   remind_at=?7,remind_offset_min=?15,status=?8,local_only=?9,searchable=?10,version=?11,updated_at=?12,completed_at=?14 WHERE id=?13",
                params![
                    next.title,
                    next.plan_day,
                    next.starts_at,
                    next.ends_at,
                    next.due_day,
                    next.due_at,
                    next.remind_at,
                    next.status,
                    bool_int(next.local_only),
                    bool_int(next.searchable),
                    next.version,
                    next.updated_at,
                    next.id,
                    next.completed_at,
                    next.remind_offset_min
                ],
            )?;
            sync_item_doc(tx, &next)?;
            if next.status == ItemStatus::Done && before.status != ItemStatus::Done {
                crate::scheduler::resolve_events_for_item_tx(tx, &next.id, "completed")?;
            } else if next.status == ItemStatus::Archived {
                crate::scheduler::resolve_events_for_item_tx(tx, &next.id, "invalidated")?;
            } else if next.remind_at != before.remind_at {
                crate::scheduler::resolve_events_for_item_tx(tx, &next.id, "invalidated")?;
            }
            policy::invalidate_pending_proposals_for_target(tx, "item", &next.id)?;
            record_history(
                tx,
                op,
                batch,
                "user",
                "item",
                &next.id,
                Some(before.version),
                Some(next.version),
                Some(item_value(&before)),
                Some(item_value(&next)),
            )?;
            let events = vec![DomainEvent::new(DomainEventName::Item, &next.id, next.version)];
            Ok((next, events))
        })
    }

    pub fn complete_item(&self, operation_id: &str, id: &str, base_version: i64) -> Result<Item> {
        let id = id.to_string();
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            let before = fetch_item(tx, &id)?
                .ok_or_else(|| ApiError::not_found(format!("待办 {id} 不存在")))?;
            if before.deleted_at.is_some() {
                return Err(ApiError::not_found(format!("待办 {id} 已在回收站")));
            }
            if before.version != base_version {
                return Err(ApiError::conflict(before.version));
            }
            if before.status == ItemStatus::Done {
                return Err(ApiError::validation("待办已完成"));
            }
            let ts = now_ms();
            let version = next_version(before.version);
            tx.execute(
                "UPDATE items SET status='done', completed_at=?1, version=?2, updated_at=?1 WHERE id=?3",
                params![ts, version, id],
            )?;
            let after = fetch_item(tx, &id)?.expect("待办必须存在");
            sync_item_doc(tx, &after)?;
            crate::scheduler::resolve_events_for_item_tx(tx, &id, "completed")?;
            policy::invalidate_pending_proposals_for_target(tx, "item", &id)?;
            record_history(
                tx,
                op,
                batch,
                "user",
                "item",
                &id,
                Some(before.version),
                Some(version),
                Some(item_value(&before)),
                Some(item_value(&after)),
            )?;
            let events = vec![DomainEvent::new(DomainEventName::Item, &id, version)];
            Ok((after, events))
        })
    }

    pub fn defer_item(
        &self,
        operation_id: &str,
        id: &str,
        base_version: i64,
        new_plan_day: &str,
    ) -> Result<Item> {
        let id = id.to_string();
        let new_plan_day = new_plan_day.to_string();
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            parse_date(&new_plan_day)?;
            let before = fetch_item(tx, &id)?
                .ok_or_else(|| ApiError::not_found(format!("待办 {id} 不存在")))?;
            if before.deleted_at.is_some() {
                return Err(ApiError::not_found(format!("待办 {id} 已在回收站")));
            }
            if before.version != base_version {
                return Err(ApiError::conflict(before.version));
            }
            if before.kind == ItemKind::Event {
                return Err(ApiError::validation("固定事件不能按待办改期"));
            }
            let ts = now_ms();
            let version = next_version(before.version);
            // 只改计划日与主动改期次数；截止、提醒、原计划日保持不变。
            tx.execute(
                "UPDATE items SET plan_day=?1, manual_defers=manual_defers+1, version=?2, updated_at=?3 WHERE id=?4",
                params![new_plan_day, version, ts, id],
            )?;
            let after = fetch_item(tx, &id)?.expect("待办必须存在");
            sync_item_doc(tx, &after)?;
            policy::invalidate_pending_proposals_for_target(tx, "item", &id)?;
            record_history(
                tx,
                op,
                batch,
                "user",
                "item",
                &id,
                Some(before.version),
                Some(version),
                Some(item_value(&before)),
                Some(item_value(&after)),
            )?;
            let events = vec![DomainEvent::new(DomainEventName::Item, &id, version)];
            Ok((after, events))
        })
    }

    pub fn delete_item(&self, operation_id: &str, id: &str, base_version: i64) -> Result<()> {
        let id = id.to_string();
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            let before = fetch_item(tx, &id)?
                .ok_or_else(|| ApiError::not_found(format!("待办 {id} 不存在")))?;
            if before.deleted_at.is_some() {
                return Ok(((), Vec::new()));
            }
            if before.version != base_version {
                return Err(ApiError::conflict(before.version));
            }
            let ts = now_ms();
            tx.execute(
                "UPDATE items SET deleted_at=?1, version=version+1, updated_at=?1 WHERE id=?2",
                params![ts, id],
            )?;
            let after = fetch_item(tx, &id)?.expect("待办必须存在");
            delete_search_doc(tx, "item", &id)?;
            crate::scheduler::resolve_events_for_item_tx(tx, &id, "invalidated")?;
            policy::bump_policy_version_for_targets(
                tx,
                "待办软删除",
                ts,
                &[("item".to_string(), id.clone())],
            )?;
            record_history(
                tx,
                op,
                batch,
                "user",
                "item",
                &id,
                Some(before.version),
                Some(after.version),
                Some(item_value(&before)),
                Some(item_value(&after)),
            )?;
            let events = vec![DomainEvent::new(DomainEventName::Item, &id, after.version)];
            Ok(((), events))
        })
    }

    // ---------------------------------------------------------------- 草稿

    pub fn save_draft(&self, operation_id: &str, input: SaveDraftInput) -> Result<Draft> {
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            if input.owner_key.trim().is_empty() {
                return Err(ApiError::validation("ownerKey 不能为空"));
            }
            let existing: Option<Draft> = {
                let sql = format!("SELECT {DRAFT_COLS} FROM drafts WHERE owner_key=?1");
                tx.query_row(&sql, params![input.owner_key], draft_from_row)
                    .optional()?
            };
            let ts = now_ms();
            let draft = match existing {
                Some(before) => {
                    if let Some(base) = input.base_version {
                        if base != before.version {
                            return Err(ApiError::conflict(before.version));
                        }
                    }
                    let version = next_version(before.version);
                    tx.execute(
                        "UPDATE drafts SET body=?1, context_json=?2, local_only=?3, version=?4, updated_at=?5 WHERE id=?6",
                        params![
                            input.body,
                            input.context_json,
                            bool_int(before.local_only || input.local_only),
                            version,
                            ts,
                            before.id
                        ],
                    )?;
                    let after = fetch_draft(tx, &before.id)?.expect("草稿必须存在");
                    record_history(
                        tx,
                        op,
                        batch,
                        "user",
                        "draft",
                        &after.id,
                        Some(before.version),
                        Some(after.version),
                        Some(draft_value(&before)),
                        Some(draft_value(&after)),
                    )?;
                    after
                }
                None => {
                    let draft = Draft {
                        id: new_id(),
                        owner_key: input.owner_key,
                        body: input.body,
                        context_json: input.context_json,
                        local_only: input.local_only,
                        version: 1,
                        updated_at: ts,
                    };
                    tx.execute(
                        "INSERT INTO drafts(id,owner_key,body,context_json,local_only,version,updated_at)
                         VALUES(?1,?2,?3,?4,?5,?6,?7)",
                        params![
                            draft.id,
                            draft.owner_key,
                            draft.body,
                            draft.context_json,
                            bool_int(draft.local_only),
                            draft.version,
                            draft.updated_at
                        ],
                    )?;
                    record_history(
                        tx,
                        op,
                        batch,
                        "user",
                        "draft",
                        &draft.id,
                        None,
                        Some(1),
                        None,
                        Some(draft_value(&draft)),
                    )?;
                    draft
                }
            };
            Ok((draft, Vec::new()))
        })
    }

    pub fn get_draft(&self, owner_key: &str) -> Result<Option<Draft>> {
        self.with_conn(|conn| {
            let sql = format!("SELECT {DRAFT_COLS} FROM drafts WHERE owner_key=?1");
            Ok(conn
                .query_row(&sql, params![owner_key], draft_from_row)
                .optional()?)
        })
    }

    pub fn list_drafts(&self) -> Result<Vec<Draft>> {
        self.with_conn(|conn| {
            let sql = format!(
                "SELECT {DRAFT_COLS} FROM drafts ORDER BY updated_at DESC, id"
            );
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map([], draft_from_row)?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    pub fn delete_draft(&self, operation_id: &str, draft_id: &str, base_version: i64) -> Result<()> {
        let draft_id = draft_id.to_string();
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            let before = fetch_draft(tx, &draft_id)?
                .ok_or_else(|| ApiError::not_found(format!("草稿 {draft_id} 不存在")))?;
            if before.version != base_version {
                return Err(ApiError::conflict(before.version));
            }
            let attachment_ids: Vec<String> = {
                let mut stmt = tx.prepare("SELECT id FROM attachments WHERE draft_id=?1")?;
                let rows = stmt.query_map(params![draft_id], |row| row.get(0))?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            };
            for attachment_id in &attachment_ids {
                let before_attachment = fetch_attachment(tx, attachment_id)?.expect("附件必须存在");
                tx.execute("DELETE FROM attachments WHERE id=?1", params![attachment_id])?;
                delete_search_doc(tx, "attachment", attachment_id)?;
                tx.execute(
                    "UPDATE jobs SET state='cancelled', error_code='DRAFT_DISCARDED', updated_at=?1
                     WHERE kind='ocr' AND state IN ('queued','running') AND scope_json LIKE ?2",
                    params![now_ms(), format!("%\"{attachment_id}\"%")],
                )?;
                record_history(
                    tx,
                    op,
                    batch,
                    "user",
                    "attachment",
                    attachment_id,
                    Some(before_attachment.version),
                    None,
                    Some(attachment_value(&before_attachment)),
                    None,
                )?;
            }
            tx.execute("DELETE FROM drafts WHERE id=?1", params![draft_id])?;
            record_history(
                tx,
                op,
                batch,
                "user",
                "draft",
                &draft_id,
                Some(before.version),
                None,
                Some(draft_value(&before)),
                None,
            )?;
            Ok(((), Vec::new()))
        })
    }

    pub fn commit_draft_to_note(
        &self,
        operation_id: &str,
        draft_id: &str,
        base_version: i64,
        input: CreateNoteInput,
    ) -> Result<Note> {
        let draft_id = draft_id.to_string();
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            let draft = fetch_draft(tx, &draft_id)?
                .ok_or_else(|| ApiError::not_found(format!("草稿 {draft_id} 不存在")))?;
            if draft.version != base_version {
                return Err(ApiError::conflict(draft.version));
            }
            let ts = now_ms();
            let body = if input.body.trim().is_empty() {
                draft.body.clone()
            } else {
                input.body
            };
            let note = Note {
                completed_at: None,
                legacy_resident: false,
                legacy_resident_at: None,
                legacy_title: None,
                cover_id: None,
                id: new_id(),
                title: input.title,
                body,
                day: input.day,
                color: input.color,
                local_only: input.local_only || draft.local_only,
                searchable: input.searchable,
                version: 1,
                created_at: ts,
                updated_at: ts,
                deleted_at: None,
            };
            validate_day(&note.day)?;
            tx.execute(
                "INSERT INTO notes(id,title,body,day,color,local_only,searchable,version,created_at,updated_at,deleted_at,v13_migrated)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,1,?8,?8,NULL,1)",
                params![
                    note.id,
                    note.title,
                    note.body,
                    note.day,
                    note.color,
                    bool_int(note.local_only),
                    bool_int(note.searchable),
                    ts
                ],
            )?;

            let attachment_ids: Vec<String> = {
                let mut stmt = tx.prepare(
                    "SELECT id FROM attachments WHERE draft_id=?1 AND deleted_at IS NULL",
                )?;
                let rows = stmt.query_map(params![draft_id], |row| row.get(0))?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            };
            for attachment_id in &attachment_ids {
                let before_attachment = fetch_attachment(tx, attachment_id)?.expect("附件必须存在");
                // 草稿转存时再次读取 `ocr.auto_enabled`：若入库时关闭了自动识别（skipped）而转存时已开启，
                // 则在此刻补入队；仍为关闭时保持 skipped，不自动入队（之后仍可手动 trigger_ocr）。
                let auto_enabled = read_setting_bool(tx, "ocr.auto_enabled", true)?;
                tx.execute(
                    "UPDATE attachments
                     SET note_id=?1, draft_id=NULL,
                         ocr_status = CASE WHEN ocr_status='skipped' AND ?3=1 THEN 'queued' ELSE ocr_status END,
                         version=version+1
                     WHERE id=?2",
                    params![note.id, attachment_id, bool_int(auto_enabled)],
                )?;
                let after_attachment = fetch_attachment(tx, attachment_id)?.expect("附件必须存在");
                sync_attachment_doc(tx, &after_attachment)?;
                if after_attachment.ocr_status == "queued" {
                    enqueue_ocr_job(tx, &after_attachment, "draft_commit", false, ts)?;
                }
                record_history(
                    tx,
                    op,
                    batch,
                    "user",
                    "attachment",
                    attachment_id,
                    Some(before_attachment.version),
                    Some(after_attachment.version),
                    Some(attachment_value(&before_attachment)),
                    Some(attachment_value(&after_attachment)),
                )?;
            }
            tx.execute(
                "DELETE FROM attachments WHERE draft_id=?1 AND deleted_at IS NOT NULL",
                params![draft_id],
            )?;
            tx.execute("DELETE FROM drafts WHERE id=?1", params![draft_id])?;
            sync_note_doc(tx, &note)?;
            record_history(
                tx,
                op,
                batch,
                "user",
                "note",
                &note.id,
                None,
                Some(1),
                None,
                Some(note_value(&note)),
            )?;
            record_history(
                tx,
                op,
                batch,
                "user",
                "draft",
                &draft.id,
                Some(draft.version),
                None,
                Some(draft_value(&draft)),
                None,
            )?;
            let events = vec![DomainEvent::new(DomainEventName::Note, &note.id, 1)];
            Ok((note, events))
        })
    }

    // ---------------------------------------------------------------- 附件与作业

    pub fn add_attachment_record(
        &self,
        operation_id: &str,
        owner: AttachmentOwnerInput,
        rel_path: &str,
        digest: &str,
    ) -> Result<Attachment> {
        let rel_path = rel_path.replace('\\', "/");
        let digest = digest.to_string();
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            if rel_path.is_empty()
                || rel_path.starts_with('/')
                || rel_path.contains(':')
                || rel_path.split('/').any(|part| part == ".." || part.is_empty())
            {
                return Err(ApiError::validation("附件相对路径非法"));
            }
            if digest.len() != 64 || !digest.chars().all(|c| c.is_ascii_hexdigit()) {
                return Err(ApiError::validation("附件 SHA-256 摘要非法"));
            }
            match (owner.draft_id.as_deref(), owner.note_id.as_deref()) {
                (Some(_), Some(_)) | (None, None) => {
                    return Err(ApiError::validation("附件必须且只能属于一个草稿或便签"))
                }
                (Some(draft_id), None) => {
                    let draft = fetch_draft(tx, draft_id)?
                        .ok_or_else(|| ApiError::not_found(format!("草稿 {draft_id} 不存在")))?;
                    if draft.id.is_empty() {
                        return Err(ApiError::not_found("草稿不存在"));
                    }
                }
                (None, Some(note_id)) => {
                    let note = fetch_note(tx, note_id)?
                        .ok_or_else(|| ApiError::not_found(format!("便签 {note_id} 不存在")))?;
                    if note.deleted_at.is_some() {
                        return Err(ApiError::validation("不能给回收站中的便签添加附件"));
                    }
                }
            }
            let ts = now_ms();
            // 读取 `ocr.auto_enabled`：关闭时新附件标记为 skipped、不自动入队；仍可手动 trigger_ocr。
            let auto_enabled = read_setting_bool(tx, "ocr.auto_enabled", true)?;
            let ocr_status = if auto_enabled { "queued" } else { "skipped" };
            let attachment = Attachment {
                id: new_id(),
                note_id: owner.note_id,
                draft_id: owner.draft_id,
                rel_path,
                digest,
                ocr_status: ocr_status.to_string(),
                ocr_raw: None,
                ocr_edited: None,
                lines_json: None,
                model_version: None,
                version: 1,
                created_at: ts,
                deleted_at: None,
                annotated_rel_path: None,
                annotations_json: None,
                annotation_digest: None,
                ocr_external_blocked: false,
            };
            tx.execute(
                "INSERT INTO attachments(id,note_id,draft_id,rel_path,digest,ocr_status,ocr_raw,ocr_edited,lines_json,model_version,version,created_at,deleted_at)
                 VALUES(?1,?2,?3,?4,?5,?6,NULL,NULL,NULL,NULL,1,?7,NULL)",
                params![
                    attachment.id,
                    attachment.note_id,
                    attachment.draft_id,
                    attachment.rel_path,
                    attachment.digest,
                    ocr_status,
                    attachment.created_at
                ],
            )?;
            sync_attachment_doc(tx, &attachment)?;
            if auto_enabled {
                enqueue_ocr_job(tx, &attachment, "attachment_added", false, ts)?;
            }
            record_history(
                tx,
                op,
                batch,
                "user",
                "attachment",
                &attachment.id,
                None,
                Some(1),
                None,
                Some(attachment_value(&attachment)),
            )?;
            Ok((attachment, Vec::new()))
        })
    }

    pub fn list_attachments(
        &self,
        note_id: Option<&str>,
        draft_id: Option<&str>,
    ) -> Result<Vec<Attachment>> {
        self.with_conn(|conn| {
            let sql = format!(
                "SELECT {ATTACHMENT_COLS} FROM attachments
                 WHERE deleted_at IS NULL AND (?1 IS NULL OR note_id=?1) AND (?2 IS NULL OR draft_id=?2)
                 ORDER BY created_at, id"
            );
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map(params![note_id, draft_id], attachment_from_row)?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    pub fn get_attachment(&self, id: &str) -> Result<Attachment> {
        self.with_conn(|conn| {
            fetch_attachment(conn, id)?
                .ok_or_else(|| ApiError::not_found(format!("附件 {id} 不存在")))
        })
    }

    pub fn trigger_ocr(&self, operation_id: &str, attachment_id: &str) -> Result<Job> {
        let attachment_id = attachment_id.to_string();
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            let attachment = fetch_attachment(tx, &attachment_id)?
                .ok_or_else(|| ApiError::not_found(format!("附件 {attachment_id} 不存在")))?;
            if attachment.deleted_at.is_some() {
                return Err(ApiError::not_found("附件已在回收站，不能触发 OCR"));
            }
            let ts = now_ms();
            let job = enqueue_ocr_job(tx, &attachment, "manual", true, ts)?;
            tx.execute(
                "UPDATE attachments SET ocr_status='queued' WHERE id=?1 AND ocr_edited IS NULL",
                params![attachment_id],
            )?;
            record_history(
                tx,
                op,
                batch,
                "user",
                "job",
                &job.id,
                None,
                None,
                None,
                Some(job_value(&job)),
            )?;
            Ok((job, Vec::new()))
        })
    }

    /// 删除单个附件（草稿或已保存便签）。软删除并取消排队/运行中的 OCR 作业；
    /// 迟到的 OCR 写回会因 deleted_at/版本不匹配被丢弃。
    pub fn delete_attachment(
        &self,
        operation_id: &str,
        attachment_id: &str,
        base_version: i64,
    ) -> Result<()> {
        let attachment_id = attachment_id.to_string();
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            let before = fetch_attachment(tx, &attachment_id)?
                .ok_or_else(|| ApiError::not_found(format!("附件 {attachment_id} 不存在")))?;
            if before.deleted_at.is_some() {
                return Ok(((), Vec::new()));
            }
            if before.version != base_version {
                return Err(ApiError::conflict(before.version));
            }
            let ts = now_ms();
            let version = next_version(before.version);
            tx.execute(
                "UPDATE attachments SET deleted_at=?1, version=?2 WHERE id=?3",
                params![ts, version, attachment_id],
            )?;
            let after = fetch_attachment(tx, &attachment_id)?.expect("附件必须存在");
            delete_search_doc(tx, "attachment", &attachment_id)?;
            tx.execute(
                "UPDATE jobs SET state='cancelled', error_code='ATTACHMENT_DELETED', updated_at=?1
                 WHERE kind='ocr' AND state IN ('queued','running') AND scope_json LIKE ?2",
                params![ts, format!("%\"{attachment_id}\"%")],
            )?;
            tx.execute(
                "UPDATE proposals SET status='invalidated'
                 WHERE status='pending' AND (sources_json LIKE ?1 OR (target_kind='attachment' AND target_id=?2))",
                params![format!("%\"{attachment_id}\"%"), attachment_id],
            )?;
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
            let events = vec![DomainEvent::new(
                DomainEventName::Ocr,
                &attachment_id,
                version,
            )];
            Ok(((), events))
        })
    }

    /// 原位编辑提交：把编辑草稿（正文/颜色/日期/新增附件）原子合并到已有便签并删除草稿。
    /// 批次历史包含 note + attachments + draft，撤销时整体回退且受版本校验保护。
    pub fn commit_draft_to_note_update(
        &self,
        operation_id: &str,
        draft_id: &str,
        draft_base_version: i64,
        note_id: &str,
        note_base_version: i64,
        patch: NotePatch,
    ) -> Result<Note> {
        let draft_id = draft_id.to_string();
        let note_id = note_id.to_string();
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            let draft = fetch_draft(tx, &draft_id)?
                .ok_or_else(|| ApiError::not_found(format!("草稿 {draft_id} 不存在")))?;
            if draft.version != draft_base_version {
                return Err(ApiError::conflict(draft.version));
            }
            let before = fetch_note(tx, &note_id)?
                .ok_or_else(|| ApiError::not_found(format!("便签 {note_id} 不存在")))?;
            if before.deleted_at.is_some() {
                return Err(ApiError::not_found(format!("便签 {note_id} 已在回收站")));
            }
            if before.version != note_base_version {
                return Err(ApiError::conflict(before.version));
            }
            let ts = now_ms();
            let mut next = before.clone();
            if let Some(done) = patch.done {
                next.completed_at = done.then_some(ts);
            }
            if let Some(title) = patch.title {
                next.title = title;
            }
            if let Some(body) = patch.body {
                next.body = body;
            }
            if patch.clear_day {
                next.day = None;
            } else if let Some(day) = patch.day {
                next.day = Some(day);
            }
            if let Some(color) = patch.color {
                next.color = color;
            }
            if let Some(local_only) = patch.local_only {
                next.local_only = local_only;
            }
            if let Some(searchable) = patch.searchable {
                next.searchable = searchable;
            }
            next.local_only |= draft.local_only;
            validate_day(&next.day)?;
            next.version = next_version(before.version);
            next.updated_at = ts;
            let became_local = !before.local_only && next.local_only;
            let searchable_changed = before.searchable != next.searchable;
            tx.execute(
                "UPDATE notes SET title=?1,body=?2,day=?3,color=?4,local_only=?5,searchable=?6,version=?7,updated_at=?8,completed_at=?10 WHERE id=?9",
                params![
                    next.title,
                    next.body,
                    next.day,
                    next.color,
                    bool_int(next.local_only),
                    bool_int(next.searchable),
                    next.version,
                    next.updated_at,
                    next.id,
                    next.completed_at
                ],
            )?;
            sync_note_doc(tx, &next)?;
            if became_local {
                policy::propagate_note_local_only(tx, &next.id, next.updated_at)?;
            }
            policy::invalidate_pending_proposals_for_target(tx, "note", &next.id)?;
            record_history(
                tx,
                op,
                batch,
                "user",
                "note",
                &next.id,
                Some(before.version),
                Some(next.version),
                Some(note_value(&before)),
                Some(note_value(&next)),
            )?;

            let attachment_ids: Vec<String> = {
                let mut stmt = tx.prepare(
                    "SELECT id FROM attachments WHERE draft_id=?1 AND deleted_at IS NULL ORDER BY created_at, id",
                )?;
                let rows = stmt.query_map(params![draft_id], |row| row.get(0))?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            };
            for attachment_id in &attachment_ids {
                let attach_before = fetch_attachment(tx, attachment_id)?.expect("附件必须存在");
                let auto_enabled = read_setting_bool(tx, "ocr.auto_enabled", true)?;
                tx.execute(
                    "UPDATE attachments
                     SET note_id=?1, draft_id=NULL,
                         ocr_status = CASE WHEN ocr_status='skipped' AND ?3=1 THEN 'queued' ELSE ocr_status END,
                         version=version+1
                     WHERE id=?2",
                    params![next.id, attachment_id, bool_int(auto_enabled)],
                )?;
                let attach_after = fetch_attachment(tx, attachment_id)?.expect("附件必须存在");
                sync_attachment_doc(tx, &attach_after)?;
                if attach_after.ocr_status == "queued" {
                    enqueue_ocr_job(tx, &attach_after, "draft_commit", false, ts)?;
                }
                record_history(
                    tx,
                    op,
                    batch,
                    "user",
                    "attachment",
                    attachment_id,
                    Some(attach_before.version),
                    Some(attach_after.version),
                    Some(attachment_value(&attach_before)),
                    Some(attachment_value(&attach_after)),
                )?;
            }
            if searchable_changed {
                sync_attachment_docs_for_note(tx, &next.id)?;
            }
            // 草稿中已删除的附件记录随草稿一起清理，避免外键阻塞。
            tx.execute(
                "DELETE FROM attachments WHERE draft_id=?1 AND deleted_at IS NOT NULL",
                params![draft_id],
            )?;
            tx.execute("DELETE FROM drafts WHERE id=?1", params![draft_id])?;
            record_history(
                tx,
                op,
                batch,
                "user",
                "draft",
                &draft.id,
                Some(draft.version),
                None,
                Some(draft_value(&draft)),
                None,
            )?;
            let events = vec![DomainEvent::new(
                DomainEventName::Note,
                &next.id,
                next.version,
            )];
            Ok((next, events))
        })
    }

    pub fn enqueue_agent_job(
        &self,
        operation_id: &str,
        trigger_kind: &str,
        scope_json: &str,
        dedup_key: &str,
    ) -> Result<Job> {
        let trigger_kind = trigger_kind.to_string();
        let scope_json = scope_json.to_string();
        let dedup_key = dedup_key.to_string();
        self.execute_idempotent(operation_id, "system", move |tx, op, batch| {
            if dedup_key.trim().is_empty() {
                return Err(ApiError::validation("dedupKey 不能为空"));
            }
            let existing: Option<Job> = {
                let sql = format!("SELECT {JOB_COLS} FROM jobs WHERE dedup_key=?1");
                tx.query_row(&sql, params![dedup_key], job_from_row)
                    .optional()?
            };
            if let Some(job) = existing {
                return Ok((job, Vec::new()));
            }
            let policy_version = policy::current_policy_version(tx)?;
            let job = Job {
                id: new_id(),
                kind: "agent".to_string(),
                trigger_kind,
                scope_json,
                policy_version,
                dedup_key,
                state: "queued".to_string(),
                attempts: 0,
                error_code: None,
                updated_at: now_ms(),
            };
            tx.execute(
                "INSERT INTO jobs(id,kind,trigger_kind,scope_json,policy_version,dedup_key,state,attempts,error_code,updated_at)
                 VALUES(?1,'agent',?2,?3,?4,?5,'queued',0,NULL,?6)",
                params![
                    job.id,
                    job.trigger_kind,
                    job.scope_json,
                    job.policy_version,
                    job.dedup_key,
                    job.updated_at
                ],
            )?;
            record_history(
                tx,
                op,
                batch,
                "system",
                "job",
                &job.id,
                None,
                None,
                None,
                Some(job_value(&job)),
            )?;
            Ok((job, Vec::new()))
        })
    }

    pub fn list_jobs(&self, kind: Option<&str>, state: Option<&str>, limit: i64) -> Result<Vec<Job>> {
        self.with_conn(|conn| {
            let sql = format!(
                "SELECT {JOB_COLS} FROM jobs
                 WHERE (?1 IS NULL OR kind=?1) AND (?2 IS NULL OR state=?2)
                 ORDER BY updated_at, id LIMIT ?3"
            );
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map(params![kind, state, limit.clamp(1, 500)], job_from_row)?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    pub fn list_pending_ocr_jobs(&self, limit: i64) -> Result<Vec<Job>> {
        self.list_jobs(Some("ocr"), Some("queued"), limit)
    }

    pub fn claim_ocr_job(&self, job_id: &str) -> Result<Option<Job>> {
        self.with_tx(|tx| {
            let changed = tx.execute(
                "UPDATE jobs SET state='running', attempts=attempts+1, updated_at=?1
                 WHERE id=?2 AND state='queued' AND kind='ocr'",
                params![now_ms(), job_id],
            )?;
            if changed == 0 {
                return Ok(None);
            }
            fetch_job(tx, job_id)
        })
    }

    pub fn fail_ocr_job(&self, job_id: &str, error_code: &str, message: &str) -> Result<()> {
        self.with_tx(|tx| {
            let job = fetch_job(tx, job_id)?
                .ok_or_else(|| ApiError::not_found(format!("作业 {job_id} 不存在")))?;
            tx.execute(
                "UPDATE jobs SET state='failed', error_code=?1, updated_at=?2 WHERE id=?3",
                params![error_code, now_ms(), job_id],
            )?;
            if let Ok(scope) = serde_json::from_str::<Value>(&job.scope_json) {
                if let Some(attachment_id) = scope.get("attachmentId").and_then(Value::as_str) {
                    let attachment = fetch_attachment(tx, attachment_id)?;
                    if let Some(attachment) = attachment {
                        if attachment.deleted_at.is_none() {
                            tx.execute(
                                "UPDATE attachments SET ocr_status='failed' WHERE id=?1 AND ocr_status='queued'",
                                params![attachment_id],
                            )?;
                        }
                    }
                }
            }
            let _ = message;
            Ok(())
        })
    }

    // ---------------------------------------------------------------- OCR 结果

    /// OCR may finish after a draft was promoted to a note. Only rebase the
    /// exact ownership transition, still checking digest and version in SQL.
    pub(crate) fn apply_captured_ocr(
        &self, operation_id:&str, captured:&Attachment, payload:OcrPayload,
    )->Result<OcrApplyOutcome>{
        self.apply_ocr_checked(operation_id, &captured.id, captured.version, &captured.digest, payload, Some(captured))
    }

    pub fn apply_ocr_result(
        &self, operation_id:&str, attachment_id:&str, expected_version:i64,
        expected_digest:&str, payload:OcrPayload,
    )->Result<OcrApplyOutcome>{
        self.apply_ocr_checked(operation_id, attachment_id, expected_version, expected_digest, payload, None)
    }

    fn apply_ocr_checked(
        &self, operation_id:&str, attachment_id:&str, expected_version:i64,
        expected_digest:&str, payload:OcrPayload, captured:Option<&Attachment>,
    )->Result<OcrApplyOutcome>{
        let attachment_id = attachment_id.to_string();
        let expected_digest = expected_digest.to_string();
        self.execute_idempotent(operation_id, "ocr", move |tx, op, batch| {
            let Some(before) = fetch_attachment(tx, &attachment_id)? else {
                return Ok((
                    OcrApplyOutcome {
                        applied: false,
                        reason: Some("attachment_missing".to_string()),
                        attachment: None,
                    },
                    Vec::new(),
                ));
            };
            if before.deleted_at.is_some() {
                return Ok((
                    OcrApplyOutcome {
                        applied: false,
                        reason: Some("attachment_deleted".to_string()),
                        attachment: None,
                    },
                    Vec::new(),
                ));
            }
            let promoted = captured.is_some_and(|old|
                old.draft_id.is_some() && old.note_id.is_none() && before.draft_id.is_none()
                && before.note_id.is_some() && before.version == expected_version + 1
                && before.ocr_status == "queued" && before.ocr_edited == old.ocr_edited
            );
            if before.version != expected_version && !promoted {
                return Ok((
                    OcrApplyOutcome {
                        applied: false,
                        reason: Some(format!(
                            "version_mismatch: expected {expected_version}, current {}",
                            before.version
                        )),
                        attachment: None,
                    },
                    Vec::new(),
                ));
            }
            if before.digest != expected_digest {
                return Ok((
                    OcrApplyOutcome {
                        applied: false,
                        reason: Some("digest_mismatch".to_string()),
                        attachment: None,
                    },
                    Vec::new(),
                ));
            }
            if let Some(note_id) = before.note_id.as_deref() {
                if let Some(note) = fetch_note(tx, note_id)? {
                    if note.deleted_at.is_some() {
                        return Ok((
                            OcrApplyOutcome {
                                applied: false,
                                reason: Some("note_deleted".to_string()),
                                attachment: None,
                            },
                            Vec::new(),
                        ));
                    }
                }
            }
            let ts = now_ms();
            let version = next_version(before.version);
            // 重识别只更新原始识别与元数据，绝不覆盖人工修订 ocr_edited。
            tx.execute(
                "UPDATE attachments SET ocr_raw=?1, lines_json=?2, model_version=?3,
                   ocr_status=?4, version=?5 WHERE id=?6",
                params![
                    payload.text,
                    payload.lines_json,
                    payload.model_version,
                    payload.status,
                    version,
                    attachment_id
                ],
            )?;
            let after = fetch_attachment(tx, &attachment_id)?.expect("附件必须存在");
            sync_attachment_doc(tx, &after)?;
            let dedup_key = format!("ocr:{}:{}", after.id, after.digest);
            tx.execute(
                "UPDATE jobs SET state='done', error_code=NULL, updated_at=?1
                 WHERE kind='ocr' AND dedup_key=?2",
                params![ts, dedup_key],
            )?;
            record_history(
                tx,
                op,
                batch,
                "ocr",
                "attachment",
                &attachment_id,
                Some(before.version),
                Some(version),
                Some(attachment_value(&before)),
                Some(attachment_value(&after)),
            )?;
            let events = vec![DomainEvent::new(
                DomainEventName::Ocr,
                &attachment_id,
                version,
            )];
            Ok((
                OcrApplyOutcome {
                    applied: true,
                    reason: None,
                    attachment: Some(after),
                },
                events,
            ))
        })
    }

    pub fn update_ocr_text(
        &self,
        operation_id: &str,
        attachment_id: &str,
        base_version: i64,
        edited: &str,
    ) -> Result<OcrApplyOutcome> {
        let attachment_id = attachment_id.to_string();
        let edited = edited.to_string();
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            let before = fetch_attachment(tx, &attachment_id)?
                .ok_or_else(|| ApiError::not_found(format!("附件 {attachment_id} 不存在")))?;
            if before.deleted_at.is_some() {
                return Err(ApiError::not_found("附件已在回收站"));
            }
            if before.version != base_version {
                return Err(ApiError::conflict(before.version));
            }
            let version = next_version(before.version);
            let value = if edited.trim().is_empty() {
                None
            } else {
                Some(edited)
            };
            tx.execute(
                "UPDATE attachments SET ocr_edited=?1, version=?2 WHERE id=?3",
                params![value, version, attachment_id],
            )?;
            let after = fetch_attachment(tx, &attachment_id)?.expect("附件必须存在");
            sync_attachment_doc(tx, &after)?;
            // OCR 文本修订后，引用旧版识别文字的待处理提案立即失效。
            let needle = format!("%\"{attachment_id}\"%");
            tx.execute(
                "UPDATE proposals SET status='invalidated'
                 WHERE status='pending' AND (sources_json LIKE ?1 OR (target_kind='attachment' AND target_id=?2))",
                params![needle, attachment_id],
            )?;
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
            let events = vec![DomainEvent::new(
                DomainEventName::Ocr,
                &attachment_id,
                version,
            )];
            Ok((
                OcrApplyOutcome {
                    applied: true,
                    reason: None,
                    attachment: Some(after),
                },
                events,
            ))
        })
    }

    // ---------------------------------------------------------------- 提案

    pub fn create_proposal(
        &self,
        operation_id: &str,
        input: CreateProposalInput,
    ) -> Result<Proposal> {
        self.execute_idempotent(operation_id, "agent", move |tx, op, batch| {
            if !matches!(
                input.target_kind.as_str(),
                "note" | "item" | "selection" | "request"
            ) {
                return Err(ApiError::validation("未知提案目标类型"));
            }
            match input.target_kind.as_str() {
                "note" => {
                    let note = fetch_note(tx, &input.target_id)?
                        .ok_or_else(|| ApiError::not_found("提案目标便签不存在"))?;
                    if note.deleted_at.is_some() {
                        return Err(ApiError::validation("提案目标便签已删除"));
                    }
                    if note.version != input.base_version {
                        return Err(ApiError::conflict(note.version));
                    }
                }
                "item" => {
                    let item = fetch_item(tx, &input.target_id)?
                        .ok_or_else(|| ApiError::not_found("提案目标待办不存在"))?;
                    if item.deleted_at.is_some() {
                        return Err(ApiError::validation("提案目标待办已删除"));
                    }
                    if item.version != input.base_version {
                        return Err(ApiError::conflict(item.version));
                    }
                }
                _ => {}
            }
            serde_json::from_str::<Value>(&input.patch_json)
                .map_err(|e| ApiError::validation(format!("patchJson 必须是合法 JSON：{e}")))?;
            let ts = now_ms();
            tx.execute(
                "UPDATE proposals SET status='invalidated'
                 WHERE status='pending' AND target_kind=?1 AND target_id=?2",
                params![input.target_kind, input.target_id],
            )?;
            let proposal = Proposal {
                id: new_id(),
                kind: input.kind,
                target_kind: input.target_kind,
                target_id: input.target_id,
                base_version: input.base_version,
                anchor_json: input.anchor_json,
                sources_json: input.sources_json,
                patch_json: input.patch_json,
                reason: input.reason,
                status: "pending".to_string(),
                created_at: ts,
                expires_at: input.expires_at,
            };
            tx.execute(
                "INSERT INTO proposals(id,kind,target_kind,target_id,base_version,anchor_json,sources_json,patch_json,reason,status,created_at,expires_at)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,'pending',?10,?11)",
                params![
                    proposal.id,
                    proposal.kind,
                    proposal.target_kind,
                    proposal.target_id,
                    proposal.base_version,
                    proposal.anchor_json,
                    proposal.sources_json,
                    proposal.patch_json,
                    proposal.reason,
                    proposal.created_at,
                    proposal.expires_at
                ],
            )?;
            record_history(
                tx,
                op,
                batch,
                "agent",
                "proposal",
                &proposal.id,
                None,
                None,
                None,
                Some(proposal_value(&proposal)),
            )?;
            let events = vec![DomainEvent::new(
                DomainEventName::Proposal,
                &proposal.id,
                0,
            )];
            Ok((proposal, events))
        })
    }

    pub fn list_proposals(
        &self,
        status: Option<&str>,
        target_kind: Option<&str>,
        target_id: Option<&str>,
    ) -> Result<Vec<Proposal>> {
        self.with_conn(|conn| {
            let sql = format!(
                "SELECT {PROPOSAL_COLS} FROM proposals
                 WHERE (?1 IS NULL OR status=?1) AND (?2 IS NULL OR target_kind=?2) AND (?3 IS NULL OR target_id=?3)
                 ORDER BY created_at DESC, id"
            );
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map(params![status, target_kind, target_id], proposal_from_row)?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    pub fn accept_proposal(
        &self,
        operation_id: &str,
        proposal_id: &str,
        base_version: i64,
    ) -> Result<Proposal> {
        let proposal_id = proposal_id.to_string();
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            let proposal = fetch_proposal(tx, &proposal_id)?
                .ok_or_else(|| ApiError::not_found(format!("提案 {proposal_id} 不存在")))?;
            if proposal.status != "pending" {
                return Err(ApiError::validation("提案已处理或已失效"));
            }
            if let Some(expires) = proposal.expires_at {
                if expires < now_ms() {
                    tx.execute(
                        "UPDATE proposals SET status='invalidated' WHERE id=?1",
                        params![proposal_id],
                    )?;
                    return Err(ApiError::validation("提案已过期"));
                }
            }
            if proposal.base_version != base_version {
                return Err(ApiError::conflict(proposal.base_version));
            }
            let patch: Value = serde_json::from_str(&proposal.patch_json)?;
            let mut events = Vec::new();
            let marker_only = matches!(proposal.kind.as_str(), "prep" | "triage");
            if marker_only {
                // 准备建议 / 分拣提案：采纳仅表示确认该建议，不直接改写任何字段；
                // 分拣候选由 adopt_triage_candidates 在用户逐项勾选后创建。
                match proposal.target_kind.as_str() {
                    "note" => {
                        let target = fetch_note(tx, &proposal.target_id)?
                            .ok_or_else(|| ApiError::not_found("提案目标便签不存在"))?;
                        if target.version != proposal.base_version {
                            return Err(ApiError::conflict(target.version));
                        }
                        if target.deleted_at.is_some() {
                            return Err(ApiError::validation("提案目标便签已删除"));
                        }
                    }
                    "item" => {
                        let target = fetch_item(tx, &proposal.target_id)?
                            .ok_or_else(|| ApiError::not_found("提案目标待办不存在"))?;
                        if target.version != proposal.base_version {
                            return Err(ApiError::conflict(target.version));
                        }
                        if target.deleted_at.is_some() {
                            return Err(ApiError::validation("提案目标待办已删除"));
                        }
                    }
                    "request" | "selection" => {}
                    _ => return Err(ApiError::validation("未知提案目标类型")),
                }
            } else {
            match proposal.target_kind.as_str() {
                "note" => {
                    let before = fetch_note(tx, &proposal.target_id)?
                        .ok_or_else(|| ApiError::not_found("提案目标便签不存在"))?;
                    if before.version != proposal.base_version {
                        return Err(ApiError::conflict(before.version));
                    }
                    if before.deleted_at.is_some() {
                        return Err(ApiError::validation("提案目标便签已删除"));
                    }
                    let mut next = before.clone();
                    if let Some(value) = patch.get("title").and_then(Value::as_str) {
                        next.title = value.to_string();
                    }
                    if let Some(value) = patch.get("body").and_then(Value::as_str) {
                        next.body = value.to_string();
                    }
                    if let Some(value) = patch.get("day").and_then(Value::as_str) {
                        next.day = Some(value.to_string());
                    }
                    if let Some(value) = patch.get("localOnly").and_then(Value::as_bool) {
                        next.local_only = value;
                    }
                    if let Some(value) = patch.get("searchable").and_then(Value::as_bool) {
                        next.searchable = value;
                    }
                    validate_day(&next.day)?;
                    let became_local = !before.local_only && next.local_only;
                    next.version = next_version(before.version);
                    next.updated_at = now_ms();
                    tx.execute(
                        "UPDATE notes SET title=?1,body=?2,day=?3,local_only=?4,searchable=?5,version=?6,updated_at=?7 WHERE id=?8",
                        params![
                            next.title,
                            next.body,
                            next.day,
                            bool_int(next.local_only),
                            bool_int(next.searchable),
                            next.version,
                            next.updated_at,
                            next.id
                        ],
                    )?;
                    sync_note_doc(tx, &next)?;
                    if before.searchable != next.searchable {
                        sync_attachment_docs_for_note(tx, &next.id)?;
                    }
                    if became_local {
                        policy::propagate_note_local_only(tx, &next.id, next.updated_at)?;
                    }
                    record_history(
                        tx,
                        op,
                        batch,
                        "user",
                        "note",
                        &next.id,
                        Some(before.version),
                        Some(next.version),
                        Some(note_value(&before)),
                        Some(note_value(&next)),
                    )?;
                    events.push(DomainEvent::new(
                        DomainEventName::Note,
                        &next.id,
                        next.version,
                    ));
                }
                "item" => {
                    let before = fetch_item(tx, &proposal.target_id)?
                        .ok_or_else(|| ApiError::not_found("提案目标待办不存在"))?;
                    if before.version != proposal.base_version {
                        return Err(ApiError::conflict(before.version));
                    }
                    if before.deleted_at.is_some() {
                        return Err(ApiError::validation("提案目标待办已删除"));
                    }
                    let mut next = before.clone();
                    if let Some(value) = patch.get("title").and_then(Value::as_str) {
                        next.title = value.to_string();
                    }
                    if let Some(value) = patch.get("planDay").and_then(Value::as_str) {
                        next.plan_day = Some(value.to_string());
                    }
                    if let Some(value) = patch.get("dueDay").and_then(Value::as_str) {
                        next.due_day = Some(value.to_string());
                    }
                    if let Some(value) = patch.get("dueAt").and_then(Value::as_i64) {
                        next.due_at = Some(value);
                    }
                    if let Some(value) = patch.get("remindAt").and_then(Value::as_i64) {
                        next.remind_at = Some(value);
                    }
                    validate_item_shape(&next)?;
                    next.version = next_version(before.version);
                    next.updated_at = now_ms();
                    tx.execute(
                        "UPDATE items SET title=?1,plan_day=?2,due_day=?3,due_at=?4,remind_at=?5,version=?6,updated_at=?7 WHERE id=?8",
                        params![
                            next.title,
                            next.plan_day,
                            next.due_day,
                            next.due_at,
                            next.remind_at,
                            next.version,
                            next.updated_at,
                            next.id
                        ],
                    )?;
                    sync_item_doc(tx, &next)?;
                    record_history(
                        tx,
                        op,
                        batch,
                        "user",
                        "item",
                        &next.id,
                        Some(before.version),
                        Some(next.version),
                        Some(item_value(&before)),
                        Some(item_value(&next)),
                    )?;
                    events.push(DomainEvent::new(
                        DomainEventName::Item,
                        &next.id,
                        next.version,
                    ));
                }
                _ => {
                    return Err(ApiError::validation(
                        "该提案目标类型暂不支持自动采纳，请由前端显式处理",
                    ))
                }
            }
            }
            tx.execute(
                "UPDATE proposals SET status='accepted' WHERE id=?1",
                params![proposal_id],
            )?;
            crate::storage::policy::record_proposal_accepted(tx, &proposal.kind)?;
            policy::invalidate_pending_proposals_for_target(
                tx,
                &proposal.target_kind,
                &proposal.target_id,
            )?;
            let accepted = fetch_proposal(tx, &proposal_id)?.expect("提案必须存在");
            record_history(
                tx,
                op,
                batch,
                "user",
                "proposal",
                &proposal_id,
                None,
                None,
                Some(proposal_value(&proposal)),
                Some(proposal_value(&accepted)),
            )?;
            events.push(DomainEvent::new(
                DomainEventName::Proposal,
                &proposal_id,
                0,
            ));
            Ok((accepted, events))
        })
    }

    pub fn ignore_proposal(
        &self,
        operation_id: &str,
        proposal_id: &str,
        base_version: i64,
    ) -> Result<Proposal> {
        let proposal_id = proposal_id.to_string();
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            let before = fetch_proposal(tx, &proposal_id)?
                .ok_or_else(|| ApiError::not_found(format!("提案 {proposal_id} 不存在")))?;
            if before.status != "pending" {
                return Err(ApiError::validation("提案已处理或已失效"));
            }
            if before.base_version != base_version {
                return Err(ApiError::conflict(before.base_version));
            }
            tx.execute(
                "UPDATE proposals SET status='ignored' WHERE id=?1",
                params![proposal_id],
            )?;
            // 连续忽略同类主动建议 3 次后本地暂停该类建议 7 天（可由用户手动恢复）。
            crate::storage::policy::record_proposal_ignored(tx, &before.kind, now_ms())?;
            let after = fetch_proposal(tx, &proposal_id)?.expect("提案必须存在");
            record_history(
                tx,
                op,
                batch,
                "user",
                "proposal",
                &proposal_id,
                None,
                None,
                Some(proposal_value(&before)),
                Some(proposal_value(&after)),
            )?;
            let events = vec![DomainEvent::new(
                DomainEventName::Proposal,
                &proposal_id,
                0,
            )];
            Ok((after, events))
        })
    }

    // ---------------------------------------------------------------- 回收站

    pub fn list_trash(&self, limit: i64) -> Result<Vec<TrashEntry>> {
        let retention_days = self
            .get_setting_json("data.trash_retention_days")?
            .and_then(|v| v.as_i64())
            .unwrap_or(30);
        let ttl = retention_days * 24 * 60 * 60 * 1000;
        self.with_conn(|conn| {
            let mut out = Vec::new();
            {
                let mut stmt = conn.prepare(
                    "SELECT id,title,body,deleted_at FROM notes WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT ?1",
                )?;
                let rows = stmt.query_map(params![limit.clamp(1, 1000)], |row| {
                    let title: String = row.get(1)?;
                    let body: String = row.get(2)?;
                    let deleted_at: i64 = row.get(3)?;
                    Ok(TrashEntry {
                        target_kind: "note".to_string(),
                        id: row.get(0)?,
                        title: if title.is_empty() {
                            body.lines().next().unwrap_or("").to_string()
                        } else {
                            title
                        },
                        deleted_at,
                        expires_at: deleted_at + ttl,
                    })
                })?;
                out.extend(rows.collect::<rusqlite::Result<Vec<_>>>()?);
            }
            {
                let mut stmt = conn.prepare(
                    "SELECT id,title,deleted_at FROM items WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT ?1",
                )?;
                let rows = stmt.query_map(params![limit.clamp(1, 1000)], |row| {
                    let deleted_at: i64 = row.get(2)?;
                    Ok(TrashEntry {
                        target_kind: "item".to_string(),
                        id: row.get(0)?,
                        title: row.get(1)?,
                        deleted_at,
                        expires_at: deleted_at + ttl,
                    })
                })?;
                out.extend(rows.collect::<rusqlite::Result<Vec<_>>>()?);
            }
            {
                let mut stmt = conn.prepare(
                    "SELECT id,rel_path,deleted_at FROM attachments WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT ?1",
                )?;
                let rows = stmt.query_map(params![limit.clamp(1, 1000)], |row| {
                    let deleted_at: i64 = row.get(2)?;
                    Ok(TrashEntry {
                        target_kind: "attachment".to_string(),
                        id: row.get(0)?,
                        title: row.get(1)?,
                        deleted_at,
                        expires_at: deleted_at + ttl,
                    })
                })?;
                out.extend(rows.collect::<rusqlite::Result<Vec<_>>>()?);
            }
            out.sort_by(|a, b| b.deleted_at.cmp(&a.deleted_at));
            out.truncate(limit.clamp(1, 1000) as usize);
            Ok(out)
        })
    }

    pub fn restore_from_trash(
        &self,
        operation_id: &str,
        target_kind: &str,
        target_id: &str,
    ) -> Result<()> {
        let target_kind = target_kind.to_string();
        let target_id = target_id.to_string();
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            let ts = now_ms();
            let mut events = Vec::new();
            match target_kind.as_str() {
                "note" => {
                    let before = fetch_note(tx, &target_id)?
                        .ok_or_else(|| ApiError::not_found("便签不存在"))?;
                    let Some(deleted_at) = before.deleted_at else {
                        return Ok(((), Vec::new()));
                    };
                    tx.execute(
                        "UPDATE notes SET deleted_at=NULL, version=version+1, updated_at=?1 WHERE id=?2",
                        params![ts, target_id],
                    )?;
                    let after = fetch_note(tx, &target_id)?.expect("便签必须存在");
                    sync_note_doc(tx, &after)?;
                    // 只恢复同一批次一起删除的派生对象，避免复活后续单独删除的项。
                    let item_ids: Vec<String> = {
                        let mut stmt = tx.prepare(
                            "SELECT id FROM items WHERE note_id=?1 AND deleted_at=?2",
                        )?;
                        let rows = stmt.query_map(params![target_id, deleted_at], |row| row.get(0))?;
                        rows.collect::<rusqlite::Result<Vec<_>>>()?
                    };
                    for item_id in &item_ids {
                        tx.execute(
                            "UPDATE items SET deleted_at=NULL, version=version+1, updated_at=?1 WHERE id=?2",
                            params![ts, item_id],
                        )?;
                        if let Some(item) = fetch_item(tx, item_id)? {
                            sync_item_doc(tx, &item)?;
                            events.push(DomainEvent::new(
                                DomainEventName::Item,
                                item_id,
                                item.version,
                            ));
                        }
                    }
                    let attachment_ids: Vec<String> = {
                        let mut stmt = tx.prepare(
                            "SELECT id FROM attachments WHERE note_id=?1 AND deleted_at=?2",
                        )?;
                        let rows = stmt.query_map(params![target_id, deleted_at], |row| row.get(0))?;
                        rows.collect::<rusqlite::Result<Vec<_>>>()?
                    };
                    for attachment_id in &attachment_ids {
                        tx.execute(
                            "UPDATE attachments SET deleted_at=NULL, version=version+1 WHERE id=?1",
                            params![attachment_id],
                        )?;
                        if let Some(attachment) = fetch_attachment(tx, attachment_id)? {
                            sync_attachment_doc(tx, &attachment)?;
                        }
                    }
                    policy::bump_policy_version_for_targets(
                        tx,
                        "回收站恢复便签",
                        ts,
                        &[("note".to_string(), target_id.clone())],
                    )?;
                    record_history(
                        tx,
                        op,
                        batch,
                        "user",
                        "note",
                        &target_id,
                        Some(before.version),
                        Some(after.version),
                        Some(note_value(&before)),
                        Some(note_value(&after)),
                    )?;
                    events.insert(
                        0,
                        DomainEvent::new(DomainEventName::Note, &target_id, after.version),
                    );
                }
                "item" => {
                    let before = fetch_item(tx, &target_id)?
                        .ok_or_else(|| ApiError::not_found("待办不存在"))?;
                    if before.deleted_at.is_none() {
                        return Ok(((), Vec::new()));
                    }
                    tx.execute(
                        "UPDATE items SET deleted_at=NULL, version=version+1, updated_at=?1 WHERE id=?2",
                        params![ts, target_id],
                    )?;
                    let after = fetch_item(tx, &target_id)?.expect("待办必须存在");
                    sync_item_doc(tx, &after)?;
                    policy::bump_policy_version_for_targets(
                        tx,
                        "回收站恢复待办",
                        ts,
                        &[("item".to_string(), target_id.clone())],
                    )?;
                    record_history(
                        tx,
                        op,
                        batch,
                        "user",
                        "item",
                        &target_id,
                        Some(before.version),
                        Some(after.version),
                        Some(item_value(&before)),
                        Some(item_value(&after)),
                    )?;
                    events.push(DomainEvent::new(
                        DomainEventName::Item,
                        &target_id,
                        after.version,
                    ));
                }
                "attachment" => {
                    let before = fetch_attachment(tx, &target_id)?
                        .ok_or_else(|| ApiError::not_found("附件不存在"))?;
                    if before.deleted_at.is_none() {
                        return Ok(((), Vec::new()));
                    }
                    tx.execute(
                        "UPDATE attachments SET deleted_at=NULL, version=version+1 WHERE id=?1",
                        params![target_id],
                    )?;
                    let after = fetch_attachment(tx, &target_id)?.expect("附件必须存在");
                    sync_attachment_doc(tx, &after)?;
                    record_history(
                        tx,
                        op,
                        batch,
                        "user",
                        "attachment",
                        &target_id,
                        Some(before.version),
                        Some(after.version),
                        Some(attachment_value(&before)),
                        Some(attachment_value(&after)),
                    )?;
                }
                other => {
                    return Err(ApiError::validation(format!("未知回收站类型：{other}")))
                }
            }
            Ok(((), events))
        })
    }

    pub fn purge_trash(&self, operation_id: &str, purge_all: bool) -> Result<PurgeReport> {
        let retention_days = self
            .get_setting_json("data.trash_retention_days")?
            .and_then(|v| v.as_i64())
            .unwrap_or(30);
        let cutoff = now_ms() - retention_days * 24 * 60 * 60 * 1000;
        let mut removed_paths: Vec<String> = Vec::new();
        let mut report = self.execute_idempotent(operation_id, "user", |tx, _op, _batch| {
            let condition = if purge_all {
                "deleted_at IS NOT NULL".to_string()
            } else {
                format!("deleted_at IS NOT NULL AND deleted_at <= {cutoff}")
            };

            let note_ids: Vec<String> = {
                let sql = format!("SELECT id FROM notes WHERE {condition}");
                let mut stmt = tx.prepare(&sql)?;
                let rows = stmt.query_map([], |row| row.get(0))?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            };
            let mut item_ids: Vec<String> = {
                let sql = format!("SELECT id FROM items WHERE {condition}");
                let mut stmt = tx.prepare(&sql)?;
                let rows = stmt.query_map([], |row| row.get(0))?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            };
            let mut attachment_rows: Vec<(String, String, Option<String>)> = {
                let sql = format!(
                    "SELECT id,rel_path,annotated_rel_path FROM attachments WHERE {condition}"
                );
                let mut stmt = tx.prepare(&sql)?;
                let rows =
                    stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            };

            for note_id in &note_ids {
                let extra_items: Vec<String> = {
                    let mut stmt = tx.prepare("SELECT id FROM items WHERE note_id=?1")?;
                    let rows = stmt.query_map(params![note_id], |row| row.get(0))?;
                    rows.collect::<rusqlite::Result<Vec<_>>>()?
                };
                for id in extra_items {
                    if !item_ids.contains(&id) {
                        item_ids.push(id);
                    }
                }
                let extra_attachments: Vec<(String, String, Option<String>)> = {
                    let mut stmt = tx.prepare(
                        "SELECT id,rel_path,annotated_rel_path FROM attachments WHERE note_id=?1",
                    )?;
                    let rows = stmt.query_map(params![note_id], |row| {
                        Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                    })?;
                    rows.collect::<rusqlite::Result<Vec<_>>>()?
                };
                for (id, rel_path, annotated_rel_path) in extra_attachments {
                    if !attachment_rows.iter().any(|(existing, _, _)| existing == &id) {
                        attachment_rows.push((id, rel_path, annotated_rel_path));
                    }
                }
            }

            for (attachment_id, rel_path, annotated_rel_path) in &attachment_rows {
                tx.execute("DELETE FROM attachments WHERE id=?1", params![attachment_id])?;
                delete_search_doc(tx, "attachment", attachment_id)?;
                tx.execute(
                    "DELETE FROM jobs WHERE scope_json LIKE ?1",
                    params![format!("%\"{attachment_id}\"%")],
                )?;
                removed_paths.push(rel_path.clone());
                if let Some(annotated) = annotated_rel_path {
                    removed_paths.push(annotated.clone());
                }
            }
            for item_id in &item_ids {
                tx.execute("DELETE FROM items WHERE id=?1", params![item_id])?;
                delete_search_doc(tx, "item", item_id)?;
                tx.execute(
                    "UPDATE proposals SET status='invalidated'
                     WHERE status='pending' AND target_kind='item' AND target_id=?1",
                    params![item_id],
                )?;
            }
            for note_id in &note_ids {
                tx.execute("DELETE FROM notes WHERE id=?1", params![note_id])?;
                delete_search_doc(tx, "note", note_id)?;
                tx.execute(
                    "UPDATE proposals SET status='invalidated'
                     WHERE status='pending' AND target_kind='note' AND target_id=?1",
                    params![note_id],
                )?;
            }
            // 清掉仍指向已删除目标的 pending 提案
            tx.execute(
                "UPDATE proposals SET status='invalidated'
                 WHERE status='pending' AND (
                   (target_kind='note' AND target_id NOT IN (SELECT id FROM notes)) OR
                   (target_kind='item' AND target_id NOT IN (SELECT id FROM items))
                 )",
                [],
            )?;

            Ok((
                PurgeReport {
                    notes: note_ids.len() as i64,
                    items: item_ids.len() as i64,
                    attachments: attachment_rows.len() as i64,
                    files_removed: 0,
                },
                Vec::new(),
            ))
        })?;

        let root = self.data_dir.join("attachments");
        for rel_path in &removed_paths {
            let absolute = root.join(rel_path.replace('/', std::path::MAIN_SEPARATOR_STR));
            if absolute.starts_with(&root) && absolute.is_file() {
                if std::fs::remove_file(&absolute).is_ok() {
                    report.files_removed += 1;
                }
            }
        }
        report.files_removed += self.cleanup_orphan_files()?;
        Ok(report)
    }

    // ---------------------------------------------------------------- 启动自检与文件清理

    pub fn reconcile_on_startup(&self) -> Result<ReconcileReport> {
        let (ocr_requeued, agent_interrupted) = self.with_tx(|tx| {
            let ts = now_ms();
            let ocr = tx.execute(
                "UPDATE jobs SET state='queued', updated_at=?1 WHERE kind='ocr' AND state='running'",
                params![ts],
            )?;
            let agent = tx.execute(
                "UPDATE jobs SET state='interrupted', error_code='APP_RESTARTED', updated_at=?1
                 WHERE kind='agent' AND state IN ('queued','running')",
                params![ts],
            )?;
            Ok((ocr as i64, agent as i64))
        })?;

        let root = self.data_dir.join("attachments");
        let tmp_dir = root.join(".tmp");
        let mut temp_files_removed = 0i64;
        if tmp_dir.is_dir() {
            for entry in std::fs::read_dir(&tmp_dir)? {
                let entry = entry?;
                if entry.path().is_file() && std::fs::remove_file(entry.path()).is_ok() {
                    temp_files_removed += 1;
                }
            }
        }
        let orphan_removed = self.cleanup_orphan_files()?;
        Ok(ReconcileReport {
            ocr_requeued,
            agent_interrupted,
            temp_files_removed: temp_files_removed + orphan_removed,
        })
    }

    fn cleanup_orphan_files(&self) -> Result<i64> {
        let root = self.data_dir.join("attachments");
        if !root.is_dir() {
            return Ok(0);
        }
        // 保留所有活动/回收站附件的原图与标注成图，以及撤销历史中仍引用的标注成图，
        // 防止「还原原图→撤销」或备份期间所需文件被误删（§2.3）。
        let referenced: HashSet<String> = self.with_conn(|conn| {
            let mut set = HashSet::new();
            {
                let mut stmt = conn.prepare("SELECT rel_path, annotated_rel_path FROM attachments")?;
                let rows = stmt.query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
                })?;
                for row in rows {
                    let (rel_path, annotated) = row?;
                    set.insert(rel_path);
                    if let Some(path) = annotated.filter(|v| !v.trim().is_empty()) {
                        set.insert(path);
                    }
                }
            }
            {
                let mut stmt = conn.prepare(
                    "SELECT delta_json FROM history WHERE target_kind = 'attachment'",
                )?;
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
                                set.insert(p.to_string());
                            }
                        }
                    }
                }
            }
            Ok(set)
        })?;
        let mut removed = 0i64;
        let mut stack = vec![root.clone()];
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(&dir)? {
                let entry = entry?;
                let path = entry.path();
                if path.is_dir() {
                    if path.file_name().and_then(|n| n.to_str()) == Some(".tmp") {
                        continue;
                    }
                    stack.push(path);
                } else if path.is_file() {
                    let rel = path
                        .strip_prefix(&root)
                        .map(|p| p.to_string_lossy().replace('\\', "/"))
                        .unwrap_or_default();
                    if !referenced.contains(&rel) && std::fs::remove_file(&path).is_ok() {
                        removed += 1;
                    }
                }
            }
        }
        Ok(removed)
    }

    pub fn attachment_absolute_path(&self, rel_path: &str) -> PathBuf {
        self.data_dir
            .join("attachments")
            .join(rel_path.replace('/', std::path::MAIN_SEPARATOR_STR))
    }

    pub fn ensure_attachment_path(&self, rel_path: &str) -> Result<PathBuf> {
        let root = self.data_dir.join("attachments");
        let absolute = self.attachment_absolute_path(rel_path);
        let root_canonical = root
            .canonicalize()
            .unwrap_or_else(|_| root.clone());
        let absolute_canonical = absolute
            .canonicalize()
            .unwrap_or_else(|_| absolute.clone());
        if !absolute_canonical.starts_with(&root_canonical) || !absolute.is_file() {
            return Err(ApiError::validation("附件路径越界或文件不存在"));
        }
        Ok(absolute)
    }

    pub fn search_doc_count(&self) -> Result<i64> {
        self.with_conn(|conn| {
            Ok(conn.query_row("SELECT COUNT(*) FROM search_docs", [], |row| row.get(0))?)
        })
    }

    /// 测试与诊断用：返回指定路径是否存在。
    pub fn attachment_exists(&self, rel_path: &str) -> bool {
        self.attachment_absolute_path(rel_path).is_file()
    }

    /// 测试与诊断用：清理指定相对路径（不会删数据库行）。
    pub fn remove_attachment_file(&self, rel_path: &str) -> Result<()> {
        let path = self.ensure_attachment_path(rel_path)?;
        std::fs::remove_file(path)?;
        Ok(())
    }

    pub fn add_days_for_test(&self, day: &str, n: i64) -> Result<String> {
        add_days(day, n)
    }

    pub fn local_ms_for_test(&self, day: &str, time: Option<&str>, tz: &str) -> Result<i64> {
        local_ms(day, time, parse_tz(tz)?)
    }

    pub fn count_all(&self, table: &str) -> Result<i64> {
        let allowed = ["notes", "items", "attachments", "jobs", "proposals", "history", "search_docs"];
        if !allowed.contains(&table) {
            return Err(ApiError::validation("不允许统计该表"));
        }
        self.with_conn(|conn| Ok(conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row.get(0))?))
    }

    pub fn attachment_root(&self) -> PathBuf {
        self.data_dir.join("attachments")
    }

    pub fn database_path(&self) -> &Path {
        &self.path
    }
}
