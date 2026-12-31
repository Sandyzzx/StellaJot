use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Transaction};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

use crate::error::{ApiError, Result};
use crate::schedule::repeat::{
    derive_occurrence_dates, next_occurrence_after, occurrence_key_for,
    scheduled_ms_from_occurrence_key, RepeatRule,
};
use crate::storage::models::*;
use crate::storage::policy;
use crate::storage::{
    next_version, read_setting_bool, record_history, record_history_with_meta, Database,
};
use crate::util::{
    add_days, bool_int, days_between, local_date, local_ms, normalize_text, now_ms, parse_date,
    parse_tz, sha256_hex,
};

fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// 单次「整理为笔记」允许合并的来源便签上限（超限时显式报错，绝不静默截断）。
pub const MAX_DRAFT_SOURCE_NOTES: usize = 50;

fn copy_attachment_blob_if_exists(data_dir: &Path, rel_path: &str) -> Result<String> {
    let root = data_dir.join("attachments");
    let src_abs = root.join(rel_path.replace('/', std::path::MAIN_SEPARATOR_STR));
    if !src_abs.is_file() {
        return Ok(rel_path.to_string());
    }
    let ext = rel_path
        .rsplit_once('.')
        .map(|(_, e)| e)
        .filter(|e| !e.is_empty() && e.chars().all(|c| c.is_ascii_alphanumeric()))
        .unwrap_or("bin");
    let now = chrono::Utc::now();
    let rel_dir = format!("{}/{:02}", now.format("%Y"), now.format("%m"));
    let target_dir = root.join(rel_dir.replace('/', std::path::MAIN_SEPARATOR_STR));
    std::fs::create_dir_all(&target_dir)?;
    let tmp_dir = root.join(".tmp");
    std::fs::create_dir_all(&tmp_dir)?;
    let file_name = format!("{}.{}", uuid::Uuid::new_v4(), ext);
    let new_rel = format!("{rel_dir}/{file_name}");
    let target = target_dir.join(&file_name);
    let tmp = tmp_dir.join(format!("{}.part", uuid::Uuid::new_v4()));
    std::fs::copy(&src_abs, &tmp)?;
    if let Err(err) = std::fs::rename(&tmp, &target) {
        let _ = std::fs::remove_file(&tmp);
        return Err(ApiError::storage(err));
    }
    Ok(new_rel)
}

fn next_top_sort_order(
    tx: &Transaction<'_>,
    pinned_to_library: bool,
    day: Option<&str>,
) -> Result<Option<f64>> {
    let min_order: Option<f64> = if pinned_to_library {
        tx.query_row(
            "SELECT MIN(sort_order) FROM notes
             WHERE deleted_at IS NULL AND pinned_to_library = 1 AND sort_order IS NOT NULL",
            [],
            |row| row.get(0),
        )?
    } else if let Some(d) = day {
        tx.query_row(
            "SELECT MIN(sort_order) FROM notes
             WHERE deleted_at IS NULL AND pinned_to_library = 0 AND day = ?1 AND sort_order IS NOT NULL",
            params![d],
            |row| row.get(0),
        )?
    } else {
        None
    };
    Ok(min_order.map(|min| min - 1000.0))
}

fn first_preview_line(title: &str, body: &str, fallback: &str) -> String {
    let t = title.trim();
    if !t.is_empty() {
        return t.chars().take(60).collect();
    }
    for line in body.lines() {
        let trimmed = line.trim().trim_start_matches('#').trim();
        if !trimmed.is_empty() {
            return trimmed.chars().take(80).collect();
        }
    }
    fallback.to_string()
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
    if let Some(rule) = &item.repeat_rule {
        rule.validate_and_normalize()?;
        if item.kind != ItemKind::Todo {
            return Err(ApiError::validation("固定事件暂不支持重复提醒"));
        }
        if item.status == ItemStatus::Open && item.deleted_at.is_none() && item.remind_at.is_none() {
            return Err(ApiError::validation("重复待办必须设置提醒时间"));
        }
    }
    parse_tz(&item.tz)?;
    Ok(())
}

fn has_other_active_open_in_series(
    tx: &Transaction<'_>,
    series_id: &str,
    exclude_item_id: &str,
) -> Result<bool> {
    Ok(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM items WHERE series_id=?1 AND status='open' AND deleted_at IS NULL AND id!=?2)",
        params![series_id, exclude_item_id],
        |r| r.get(0),
    )?)
}

fn serialize_repeat_rule(rule: &Option<RepeatRule>) -> Result<Option<String>> {
    match rule {
        Some(r) => Ok(Some(serde_json::to_string(r)?)),
        None => Ok(None),
    }
}

/// 在同一事务内为刚完成或「只删本次」的重复待办生成下一期未完成实例。
/// - 严格晚于 `max(本期原定发生时刻, now_ms)`；
/// - 若该 occurrence_key 已被同系列历史/回收站占用则继续推到下一个空闲期次；
/// - 写入 `history` 时附带 `"autoRecurringSuccessor": true`，供 `undo_batch` 精确校验并物理撤回。
fn spawn_recurring_successor_tx(
    tx: &Transaction<'_>,
    op: &str,
    batch: &str,
    source: &Item,
    now_ms: i64,
) -> Result<Option<(Item, DomainEvent)>> {
    let (Some(rule), Some(series_id)) = (source.repeat_rule.as_ref(), source.series_id.as_deref())
    else {
        return Ok(None);
    };
    if source.kind != ItemKind::Todo {
        return Ok(None);
    }
    if has_other_active_open_in_series(tx, series_id, &source.id)? {
        return Ok(None);
    }
    let norm = rule.validate_and_normalize()?;
    let current_occ_ms = source
        .occurrence_key
        .as_deref()
        .and_then(|k| scheduled_ms_from_occurrence_key(k, &norm.tz))
        .or(source.remind_at)
        .unwrap_or(now_ms);
    let mut anchor = if norm.basis.as_deref() == Some("completion") && source.status == ItemStatus::Done {
        source.completed_at.unwrap_or(now_ms)
    } else {
        current_occ_ms.max(now_ms)
    };
    let mut next_occ = next_occurrence_after(&norm, anchor)?;
    for _ in 0..16 {
        let occupied: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM items WHERE series_id=?1 AND occurrence_key=?2)",
            params![series_id, next_occ.occurrence_key],
            |r| r.get(0),
        )?;
        if !occupied {
            break;
        }
        anchor = next_occ.remind_at;
        next_occ = next_occurrence_after(&norm, anchor)?;
    }
    let (plan_day, due_day, due_at) = derive_occurrence_dates(&norm, &next_occ)?;
    let successor = Item {
        id: new_id(),
        note_id: source.note_id.clone(),
        kind: ItemKind::Todo,
        title: source.title.clone(),
        original_day: plan_day.clone(),
        plan_day,
        starts_at: None,
        ends_at: None,
        due_day,
        due_at,
        remind_at: Some(next_occ.remind_at),
        remind_offset_min: None,
        tz: norm.tz.clone(),
        status: ItemStatus::Open,
        completed_at: None,
        manual_defers: 0,
        series_id: Some(series_id.to_string()),
        occurrence_key: Some(next_occ.occurrence_key),
        repeat_rule: Some(norm),
        previous_missed: false,
        urgent: source.urgent,
        local_only: source.local_only,
        searchable: source.searchable,
        version: 1,
        created_at: now_ms,
        updated_at: now_ms,
        deleted_at: None,
    };
    validate_item_shape(&successor)?;
    let repeat_rule_json = serialize_repeat_rule(&successor.repeat_rule)?;
    tx.execute(
        "INSERT INTO items(id,note_id,kind,title,original_day,plan_day,starts_at,ends_at,due_day,due_at,remind_at,remind_offset_min,tz,status,completed_at,manual_defers,series_id,occurrence_key,repeat_rule,previous_missed,urgent,local_only,searchable,version,created_at,updated_at,deleted_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,'open',NULL,0,?14,?15,?16,0,?20,?17,?18,1,?19,?19,NULL)",
        params![
            successor.id,
            successor.note_id,
            successor.kind,
            successor.title,
            successor.original_day,
            successor.plan_day,
            successor.starts_at,
            successor.ends_at,
            successor.due_day,
            successor.due_at,
            successor.remind_at,
            successor.remind_offset_min,
            successor.tz,
            successor.series_id,
            successor.occurrence_key,
            repeat_rule_json,
            bool_int(successor.local_only),
            bool_int(successor.searchable),
            successor.created_at,
            bool_int(successor.urgent)
        ],
    )?;
    sync_item_doc(tx, &successor)?;
    record_history_with_meta(
        tx,
        op,
        batch,
        "user",
        "item",
        &successor.id,
        None,
        Some(1),
        None,
        Some(item_value(&successor)),
        Some(("autoRecurringSuccessor", Value::Bool(true))),
    )?;
    let event = DomainEvent::new(DomainEventName::Item, &successor.id, 1);
    Ok(Some((successor, event)))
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

pub(crate) fn sync_note_tags(tx: &Transaction<'_>, note_id: &str, tags: &[String], deleted: bool) -> Result<()> {
    tx.execute("DELETE FROM note_tags WHERE note_id=?1", params![note_id])?;
    if !deleted {
        for tag in tags {
            tx.execute(
                "INSERT OR IGNORE INTO note_tags(note_id, tag) VALUES(?1, ?2)",
                params![note_id, tag],
            )?;
        }
    }
    Ok(())
}

pub(crate) fn sync_note_doc(tx: &Transaction<'_>, note: &Note) -> Result<()> {
    if note.deleted_at.is_some() || !note.searchable {
        return delete_search_doc(tx, "note", &note.id);
    }
    let tags_line = note.tags.join(" ");
    let text = if tags_line.is_empty() {
        format!("{}\n{}", note.title, note.body)
    } else {
        format!("{}\n{}\n{}", note.title, tags_line, note.body)
    };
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
            let normalized_tags = crate::storage::models::normalize_tags(&input.tags);
            let tags_json = serde_json::to_string(&normalized_tags)?;
            let sort_order = next_top_sort_order(tx, input.pinned_to_library, input.day.as_deref())?;
            let note = Note {
                completed_at: None,
                legacy_resident: false,
                legacy_resident_at: None,
                legacy_title: None,
                cover_id: None,
                pinned_to_library: input.pinned_to_library,
                tags: normalized_tags,
                sort_order,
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
                "INSERT INTO notes(id,title,body,day,color,local_only,searchable,version,created_at,updated_at,deleted_at,v13_migrated,pinned_to_library,tags_json,sort_order)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,NULL,1,?11,?12,?13)",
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
                    note.updated_at,
                    bool_int(note.pinned_to_library),
                    tags_json,
                    note.sort_order
                ],
            )?;
            sync_note_tags(tx, &note.id, &note.tags, false)?;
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

    /// v0.4.0：按「常驻笔记库」与「结构化标签专题」查询便签/笔记流（兼容旧调用方）。
    pub fn list_library_notes(
        &self,
        tag: Option<&str>,
        only_pinned: bool,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<Note>> {
        let kind = if only_pinned { Some("note") } else { Some("all") };
        self.list_library_notes_by_kind(tag, kind, limit, offset)
    }

    /// v0.4.3：按记录身份（`note` / `sticky` / `all`）与可选 `#标签` 精准分页查询。
    /// 取消正文长度/标题过滤阈值，确保无标签短便签同样可完整出现在「全部」素材流中。
    pub fn list_library_notes_by_kind(
        &self,
        tag: Option<&str>,
        kind: Option<&str>,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<Note>> {
        self.list_library_notes_filtered(tag, kind, false, limit, offset)
    }

    pub fn list_library_notes_filtered(
        &self,
        tag: Option<&str>,
        kind: Option<&str>,
        tagged_only: bool,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<Note>> {
        let limit = limit.clamp(1, 500);
        let offset = offset.max(0);
        let tag_clean = tag
            .map(|t| t.trim().trim_start_matches('#').trim().to_string())
            .filter(|t| !t.is_empty());
        let resolved_kind = match kind.map(str::trim) {
            Some("note") => "note",
            Some("sticky") => "sticky",
            _ => "all",
        };
        let kind_clause = match resolved_kind {
            "note" => " AND notes.pinned_to_library = 1",
            "sticky" => " AND notes.pinned_to_library = 0",
            _ => "",
        };
        let tagged_clause = if tagged_only {
            " AND EXISTS (SELECT 1 FROM note_tags nt WHERE nt.note_id = notes.id)"
        } else {
            ""
        };
        self.with_conn(|conn| {
            let library_manual = resolved_kind == "note"
                && conn
                    .query_row(
                        "SELECT value_json FROM settings WHERE key='notes.library_sort'",
                        [],
                        |row| row.get::<_, String>(0),
                    )
                    .optional()?
                    .map(|raw| raw.trim().trim_matches('"') == "manual")
                    .unwrap_or(false);
            let order_clause = match resolved_kind {
                "note" if library_manual => {
                    "ORDER BY CASE WHEN notes.sort_order IS NULL THEN 1 ELSE 0 END ASC, notes.sort_order ASC, notes.updated_at DESC, notes.id"
                }
                "note" => "ORDER BY notes.updated_at DESC, notes.id",
                "sticky" => "ORDER BY COALESCE(notes.day, '') DESC, notes.updated_at DESC, notes.id",
                _ => "ORDER BY notes.pinned_to_library DESC, notes.updated_at DESC, notes.id",
            };
            let mut out = Vec::new();
            if let Some(t) = tag_clean.as_deref() {
                let sql = format!(
                    "SELECT {NOTE_COLS} FROM notes
                     JOIN note_tags nt ON nt.note_id = notes.id
                     WHERE notes.deleted_at IS NULL{kind_clause} AND lower(nt.tag) = lower(?1)
                     {order_clause} LIMIT ?2 OFFSET ?3"
                );
                let mut stmt = conn.prepare(&sql)?;
                for row in stmt.query_map(params![t, limit, offset], note_from_row)? {
                    out.push(row?);
                }
            } else {
                let sql = format!(
                    "SELECT {NOTE_COLS} FROM notes
                     WHERE notes.deleted_at IS NULL{kind_clause}{tagged_clause}
                     {order_clause} LIMIT ?1 OFFSET ?2"
                );
                let mut stmt = conn.prepare(&sql)?;
                for row in stmt.query_map(params![limit, offset], note_from_row)? {
                    out.push(row?);
                }
            }
            Ok(out)
        })
    }

    /// v0.4.0：列出全部活跃标签及其关联便签/笔记数量与最近更新时间（供标签补全与标签视图）。
    pub fn list_tags(&self) -> Result<Vec<crate::storage::models::TagSummary>> {
        self.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT nt.tag, COUNT(*) AS cnt, MAX(n.updated_at) AS latest
                 FROM note_tags nt
                 JOIN notes n ON n.id = nt.note_id
                 WHERE n.deleted_at IS NULL
                 GROUP BY lower(nt.tag)
                 ORDER BY cnt DESC, latest DESC, nt.tag ASC
                 LIMIT 200",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok(crate::storage::models::TagSummary {
                    tag: row.get(0)?,
                    count: row.get(1)?,
                    latest_updated_at: row.get(2)?,
                })
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    /// v0.4.3：查询某篇正式笔记的来源便签列表（仅返回未删除记录，单向快照追溯）。
    pub fn list_note_sources(&self, note_id: &str) -> Result<Vec<NoteSourceRef>> {
        self.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT n.id, n.title, n.body, n.day, n.pinned_to_library, n.created_at, n.updated_at, ns.created_at
                 FROM note_sources ns
                 JOIN notes n ON n.id = ns.source_note_id
                 WHERE ns.note_id = ?1 AND n.deleted_at IS NULL
                 ORDER BY COALESCE(n.day, '') ASC, n.created_at ASC, n.id ASC",
            )?;
            let rows = stmt.query_map(params![note_id], |row| {
                let title: String = row.get(1)?;
                let body: String = row.get(2)?;
                let snippet = first_preview_line(&title, &body, "（图片或空白便签）");
                Ok(NoteSourceRef {
                    id: row.get(0)?,
                    title,
                    snippet,
                    day: row.get(3)?,
                    pinned_to_library: row.get::<_, i64>(4)? != 0,
                    created_at: row.get(5)?,
                    updated_at: row.get(6)?,
                    linked_at: row.get(7)?,
                })
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    /// v0.4.3：查询便签派生出的正式笔记关联（`source_note_id = Some(id)` 查单条，`None` 查全部活跃关联）。
    pub fn list_derived_notes(&self, source_note_id: Option<&str>) -> Result<Vec<NoteSourceLink>> {
        self.with_conn(|conn| {
            let mut out = Vec::new();
            if let Some(src_id) = source_note_id {
                let mut stmt = conn.prepare(
                    "SELECT n.id, n.title, n.body, ns.source_note_id, ns.created_at
                     FROM note_sources ns
                     JOIN notes n ON n.id = ns.note_id
                     WHERE ns.source_note_id = ?1 AND n.deleted_at IS NULL AND n.pinned_to_library = 1
                     ORDER BY ns.created_at DESC, n.updated_at DESC",
                )?;
                for row in stmt.query_map(params![src_id], |row| {
                    let title: String = row.get(1)?;
                    let body: String = row.get(2)?;
                    Ok(NoteSourceLink {
                        note_id: row.get(0)?,
                        note_title: first_preview_line(&title, &body, "无标题笔记"),
                        source_note_id: row.get(3)?,
                        created_at: row.get(4)?,
                    })
                })? {
                    out.push(row?);
                }
            } else {
                let mut stmt = conn.prepare(
                    "SELECT n.id, n.title, n.body, ns.source_note_id, ns.created_at
                     FROM note_sources ns
                     JOIN notes n ON n.id = ns.note_id
                     JOIN notes s ON s.id = ns.source_note_id
                     WHERE n.deleted_at IS NULL AND n.pinned_to_library = 1 AND s.deleted_at IS NULL
                     ORDER BY ns.created_at DESC, n.updated_at DESC
                     LIMIT 1000",
                )?;
                for row in stmt.query_map([], |row| {
                    let title: String = row.get(1)?;
                    let body: String = row.get(2)?;
                    Ok(NoteSourceLink {
                        note_id: row.get(0)?,
                        note_title: first_preview_line(&title, &body, "无标题笔记"),
                        source_note_id: row.get(3)?,
                        created_at: row.get(4)?,
                    })
                })? {
                    out.push(row?);
                }
            }
            Ok(out)
        })
    }

    /// v0.4.3：基于多条选中便签整理并起草一篇独立正式笔记：
    /// - 超过 50 条显式返回校验错误，绝不静默截断；
    /// - 严格继承来源的 `local_only` 与 `searchable` 限制；
    /// - 来源便签中的图片/音频附件独立复制到新笔记（原便签与新笔记完全解耦，纯图片便签不再丢内容）；
    /// - 写入 `note_sources` 双向来源关联，不再自动修改原便签的完成状态。
    pub fn draft_note_from_selection(
        &self,
        operation_id: &str,
        source_note_ids: &[String],
        title: Option<&str>,
    ) -> Result<Note> {
        let mut unique_ids = Vec::new();
        let mut seen_ids = HashSet::new();
        for id in source_note_ids {
            let trimmed = id.trim();
            if !trimmed.is_empty() && seen_ids.insert(trimmed.to_string()) {
                unique_ids.push(trimmed.to_string());
            }
        }
        if unique_ids.is_empty() {
            return Err(ApiError::validation("请至少选择 1 条便签以起草笔记"));
        }
        if unique_ids.len() > MAX_DRAFT_SOURCE_NOTES {
            return Err(ApiError::validation(format!(
                "单次最多整理 {MAX_DRAFT_SOURCE_NOTES} 条便签（当前已选 {} 条），请分批选择",
                unique_ids.len()
            )));
        }
        let explicit_title = title.map(|t| t.trim().to_string()).filter(|t| !t.is_empty());
        let data_dir = self.data_dir.clone();
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            let mut sources: Vec<(Note, Vec<Attachment>)> = Vec::new();
            let mut merged_tags = Vec::new();
            let mut any_local_only = false;
            let mut all_searchable = true;
            for id in &unique_ids {
                if let Some(note) = fetch_note(tx, id)? {
                    if note.deleted_at.is_none() {
                        any_local_only |= note.local_only;
                        all_searchable &= note.searchable;
                        merged_tags.extend(note.tags.iter().cloned());
                        let sql = format!(
                            "SELECT {ATTACHMENT_COLS} FROM attachments
                             WHERE note_id = ?1 AND deleted_at IS NULL
                             ORDER BY created_at ASC, id ASC"
                        );
                        let atts = {
                            let mut stmt = tx.prepare(&sql)?;
                            let rows = stmt.query_map(params![note.id], attachment_from_row)?;
                            rows.collect::<rusqlite::Result<Vec<_>>>()?
                        };
                        sources.push((note, atts));
                    }
                }
            }
            if sources.is_empty() {
                return Err(ApiError::not_found("未找到可用于起草的有效便签"));
            }
            sources.sort_by_key(|(n, _)| (n.day.clone(), n.created_at));
            let normalized_tags = crate::storage::models::normalize_tags(&merged_tags);
            let final_title = explicit_title.clone().unwrap_or_else(|| {
                if let Some(first_tag) = normalized_tags.first() {
                    format!("{first_tag} · 整理笔记")
                } else {
                    format!("便签整理（{} 条）", sources.len())
                }
            });

            // 按日期归并同日便签，避免同一天的多条便签重复生成多个 `## YYYY-MM-DD` 标题与分割线。
            let mut day_groups: Vec<(String, Vec<&(Note, Vec<Attachment>)>)> = Vec::new();
            for pair in &sources {
                let day_label = pair.0.day.as_deref().unwrap_or("未定日期").to_string();
                if let Some(last) = day_groups.last_mut() {
                    if last.0 == day_label {
                        last.1.push(pair);
                        continue;
                    }
                }
                day_groups.push((day_label, vec![pair]));
            }
            let mut day_sections = Vec::new();
            for (day_label, group) in day_groups {
                let mut entries = Vec::new();
                for (src, atts) in group {
                    let trimmed_title = src.title.trim();
                    let trimmed_body = src.body.trim();
                    let att_count = atts.len();
                    if !trimmed_title.is_empty() {
                        if trimmed_body.is_empty() {
                            if att_count > 0 {
                                entries.push(format!(
                                    "### {trimmed_title}\n\n> [附图 {att_count} 张，已随笔记保存]"
                                ));
                            } else {
                                entries.push(format!("### {trimmed_title}"));
                            }
                        } else {
                            entries.push(format!("### {trimmed_title}\n\n{trimmed_body}"));
                        }
                    } else if !trimmed_body.is_empty() {
                        entries.push(trimmed_body.to_string());
                    } else if att_count > 0 {
                        entries.push(format!("> [原便签附图 {att_count} 张，已随笔记保存]"));
                    }
                }
                if !entries.is_empty() {
                    day_sections.push(format!("## {day_label}\n\n{}", entries.join("\n\n")));
                }
            }
            let body = day_sections.join("\n\n---\n\n");
            let ts = now_ms();
            let tags_json = serde_json::to_string(&normalized_tags)?;
            let sort_order = next_top_sort_order(tx, true, None)?;
            // 便签归便签，笔记归笔记：整理出的正式笔记不挂归属日（与 `+ 新建笔记` 一致），绝不混回每日便签流。
            let note = Note {
                completed_at: None,
                legacy_resident: false,
                legacy_resident_at: None,
                legacy_title: None,
                cover_id: None,
                pinned_to_library: true,
                tags: normalized_tags,
                sort_order,
                id: new_id(),
                title: final_title,
                body,
                day: None,
                color: "none".to_string(),
                local_only: any_local_only,
                searchable: all_searchable,
                version: 1,
                created_at: ts,
                updated_at: ts,
                deleted_at: None,
            };
            tx.execute(
                "INSERT INTO notes(id,title,body,day,color,local_only,searchable,version,created_at,updated_at,deleted_at,v13_migrated,pinned_to_library,tags_json,sort_order)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,1,?8,?8,NULL,1,1,?9,?10)",
                params![
                    note.id,
                    note.title,
                    note.body,
                    note.day,
                    note.color,
                    bool_int(note.local_only),
                    bool_int(note.searchable),
                    ts,
                    tags_json,
                    note.sort_order
                ],
            )?;
            sync_note_tags(tx, &note.id, &note.tags, false)?;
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
            let mut events = vec![DomainEvent::new(DomainEventName::Note, &note.id, 1)];

            // 写入双向来源关联并独立复制来源附件，确保原便签与新笔记彻底解耦。
            for (src, atts) in &sources {
                tx.execute(
                    "INSERT OR IGNORE INTO note_sources(note_id, source_note_id, created_at)
                     VALUES(?1, ?2, ?3)",
                    params![note.id, src.id, ts],
                )?;
                for src_att in atts {
                    let cloned_rel = copy_attachment_blob_if_exists(&data_dir, &src_att.rel_path)?;
                    let cloned_ann_rel = match src_att.annotated_rel_path.as_deref() {
                        Some(rel) if !rel.trim().is_empty() => {
                            Some(copy_attachment_blob_if_exists(&data_dir, rel)?)
                        }
                        _ => None,
                    };
                    let cloned = Attachment {
                        id: new_id(),
                        note_id: Some(note.id.clone()),
                        draft_id: None,
                        rel_path: cloned_rel,
                        digest: src_att.digest.clone(),
                        ocr_status: src_att.ocr_status.clone(),
                        ocr_raw: src_att.ocr_raw.clone(),
                        ocr_edited: src_att.ocr_edited.clone(),
                        lines_json: src_att.lines_json.clone(),
                        model_version: src_att.model_version.clone(),
                        annotated_rel_path: cloned_ann_rel,
                        annotations_json: src_att.annotations_json.clone(),
                        annotation_digest: src_att.annotation_digest.clone(),
                        ocr_external_blocked: src_att.ocr_external_blocked,
                        media_kind: src_att.media_kind.clone(),
                        duration_ms: src_att.duration_ms,
                        version: 1,
                        created_at: ts,
                        deleted_at: None,
                    };
                    tx.execute(
                        "INSERT INTO attachments(
                           id,note_id,draft_id,rel_path,digest,ocr_status,ocr_raw,ocr_edited,lines_json,model_version,
                           version,created_at,deleted_at,annotated_rel_path,annotations_json,annotation_digest,
                           ocr_external_blocked,media_kind,duration_ms
                         ) VALUES(?1,?2,NULL,?3,?4,?5,?6,?7,?8,?9,1,?10,NULL,?11,?12,?13,?14,?15,?16)",
                        params![
                            cloned.id,
                            cloned.note_id,
                            cloned.rel_path,
                            cloned.digest,
                            cloned.ocr_status,
                            cloned.ocr_raw,
                            cloned.ocr_edited,
                            cloned.lines_json,
                            cloned.model_version,
                            cloned.created_at,
                            cloned.annotated_rel_path,
                            cloned.annotations_json,
                            cloned.annotation_digest,
                            bool_int(cloned.ocr_external_blocked),
                            cloned.media_kind,
                            cloned.duration_ms,
                        ],
                    )?;
                    sync_attachment_doc(tx, &cloned)?;
                    record_history(
                        tx,
                        op,
                        batch,
                        "user",
                        "attachment",
                        &cloned.id,
                        None,
                        Some(1),
                        None,
                        Some(attachment_value(&cloned)),
                    )?;
                    events.push(DomainEvent::new(DomainEventName::Ocr, &cloned.id, 1));
                }
            }
            Ok((note, events))
        })
    }

    /// v0.4.4：批量保存便签或正式笔记的手动拖拽顺序（单事务 + 幂等 + 支持整批撤销，不改写正文与编辑时间）。
    pub fn reorder_notes(&self, operation_id: &str, ordered_ids: &[String]) -> Result<Vec<Note>> {
        let mut unique_ids = Vec::new();
        let mut seen = HashSet::new();
        for id in ordered_ids {
            let trimmed = id.trim();
            if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
                unique_ids.push(trimmed.to_string());
            }
        }
        if unique_ids.is_empty() {
            return Err(ApiError::validation("排序列表不能为空"));
        }
        if unique_ids.len() > 500 {
            return Err(ApiError::validation("单次最多重排 500 条记录"));
        }
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            let mut updated_notes = Vec::new();
            let mut events = Vec::new();
            for (index, id) in unique_ids.iter().enumerate() {
                let Some(before) = fetch_note(tx, id)? else {
                    continue;
                };
                if before.deleted_at.is_some() {
                    continue;
                }
                let next_order = ((index + 1) as f64) * 1000.0;
                if before.sort_order == Some(next_order) {
                    updated_notes.push(before);
                    continue;
                }
                let mut next = before.clone();
                next.sort_order = Some(next_order);
                next.version = next_version(before.version);
                tx.execute(
                    "UPDATE notes SET sort_order=?1, version=?2 WHERE id=?3",
                    params![next.sort_order, next.version, next.id],
                )?;
                sync_note_doc(tx, &next)?;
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
                updated_notes.push(next);
            }
            Ok((updated_notes, events))
        })
    }

    /// v0.4.4：批量从所有未删除便签/笔记中移除指定标签（仅删标签，不删任何正文；单事务可一键撤销）。
    pub fn delete_tags(&self, operation_id: &str, tags: &[String]) -> Result<TagBatchResult> {
        let normalized = crate::storage::models::normalize_tags(tags);
        if normalized.is_empty() {
            return Err(ApiError::validation("请至少选择一个要移除的有效标签"));
        }
        let target_lowers: HashSet<String> = normalized.iter().map(|t| t.to_lowercase()).collect();
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            let note_ids: Vec<String> = {
                let placeholders = vec!["?"; target_lowers.len()].join(",");
                let sql = format!(
                    "SELECT DISTINCT nt.note_id
                     FROM note_tags nt
                     JOIN notes n ON n.id = nt.note_id
                     WHERE n.deleted_at IS NULL AND lower(nt.tag) IN ({placeholders})"
                );
                let values: Vec<rusqlite::types::Value> =
                    target_lowers.iter().cloned().map(Into::into).collect();
                let mut stmt = tx.prepare(&sql)?;
                let rows = stmt.query_map(params_from_iter(values.iter()), |row| row.get(0))?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            };
            let ts = now_ms();
            let mut updated_notes = 0i64;
            let mut events = Vec::new();
            for note_id in note_ids {
                let Some(before) = fetch_note(tx, &note_id)? else {
                    continue;
                };
                if before.deleted_at.is_some() {
                    continue;
                }
                let next_tags: Vec<String> = before
                    .tags
                    .iter()
                    .filter(|t| !target_lowers.contains(&t.to_lowercase()))
                    .cloned()
                    .collect();
                if next_tags == before.tags {
                    continue;
                }
                let mut next = before.clone();
                next.tags = next_tags;
                next.version = next_version(before.version);
                next.updated_at = ts;
                let tags_json = serde_json::to_string(&next.tags)?;
                tx.execute(
                    "UPDATE notes SET tags_json=?1, version=?2, updated_at=?3 WHERE id=?4",
                    params![tags_json, next.version, next.updated_at, next.id],
                )?;
                sync_note_tags(tx, &next.id, &next.tags, false)?;
                sync_note_doc(tx, &next)?;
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
                updated_notes += 1;
            }
            Ok((
                TagBatchResult {
                    updated_notes,
                    affected_tags: normalized,
                },
                events,
            ))
        })
    }

    /// v0.4.4：单标签全局重命名（若目标标签已存在于同一记录，自动去重合并；单事务可一键撤销）。
    pub fn rename_tag(
        &self,
        operation_id: &str,
        old_tag: &str,
        new_tag: &str,
    ) -> Result<TagBatchResult> {
        let old_clean = crate::storage::models::normalize_tags(&[old_tag.to_string()])
            .into_iter()
            .next()
            .ok_or_else(|| ApiError::validation("原标签不能为空或格式非法"))?;
        let new_clean = crate::storage::models::normalize_tags(&[new_tag.to_string()])
            .into_iter()
            .next()
            .ok_or_else(|| ApiError::validation("新标签不能为空、含空格或为十六进制色值"))?;
        if old_clean == new_clean {
            return Ok(TagBatchResult {
                updated_notes: 0,
                affected_tags: vec![new_clean],
            });
        }
        let old_lower = old_clean.to_lowercase();
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            let note_ids: Vec<String> = {
                let mut stmt = tx.prepare(
                    "SELECT DISTINCT nt.note_id
                     FROM note_tags nt
                     JOIN notes n ON n.id = nt.note_id
                     WHERE n.deleted_at IS NULL AND lower(nt.tag) = ?1",
                )?;
                let rows = stmt.query_map(params![old_lower], |row| row.get(0))?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            };
            let ts = now_ms();
            let mut updated_notes = 0i64;
            let mut events = Vec::new();
            for note_id in note_ids {
                let Some(before) = fetch_note(tx, &note_id)? else {
                    continue;
                };
                if before.deleted_at.is_some() {
                    continue;
                }
                let replaced: Vec<String> = before
                    .tags
                    .iter()
                    .map(|t| {
                        if t.to_lowercase() == old_lower {
                            new_clean.clone()
                        } else {
                            t.clone()
                        }
                    })
                    .collect();
                let next_tags = crate::storage::models::normalize_tags(&replaced);
                if next_tags == before.tags {
                    continue;
                }
                let mut next = before.clone();
                next.tags = next_tags;
                next.version = next_version(before.version);
                next.updated_at = ts;
                let tags_json = serde_json::to_string(&next.tags)?;
                tx.execute(
                    "UPDATE notes SET tags_json=?1, version=?2, updated_at=?3 WHERE id=?4",
                    params![tags_json, next.version, next.updated_at, next.id],
                )?;
                sync_note_tags(tx, &next.id, &next.tags, false)?;
                sync_note_doc(tx, &next)?;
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
                updated_notes += 1;
            }
            Ok((
                TagBatchResult {
                    updated_notes,
                    affected_tags: vec![old_clean, new_clean],
                },
                events,
            ))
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
            if let Some(pinned) = patch.pinned_to_library {
                next.pinned_to_library = pinned;
            }
            if let Some(tags) = patch.tags {
                next.tags = crate::storage::models::normalize_tags(&tags);
            }
            validate_day(&next.day)?;
            next.version = next_version(before.version);
            next.updated_at = now_ms();
            let became_local = !before.local_only && next.local_only;
            let searchable_changed = before.searchable != next.searchable;
            let tags_json = serde_json::to_string(&next.tags)?;

            tx.execute(
                "UPDATE notes SET title=?1,body=?2,day=?3,color=?4,local_only=?5,searchable=?6,version=?7,updated_at=?8,completed_at=?10,pinned_to_library=?11,tags_json=?12 WHERE id=?9",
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
                    next.completed_at,
                    bool_int(next.pinned_to_library),
                    tags_json
                ],
            )?;
            sync_note_tags(tx, &next.id, &next.tags, false)?;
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
            let mut plan_day = input.plan_day.clone().or_else(|| {
                input
                    .starts_at
                    .map(|value| local_date(value, parse_tz(&tz).unwrap_or(chrono_tz::Asia::Shanghai)))
            });
            // 相对提醒随截止时间计算（offset 为相对 dueAt 的分钟数，0 表示准时）。
            let remind_offset_min = input.remind_offset_min;
            let remind_at = match (input.due_at, remind_offset_min) {
                (Some(due_at), Some(offset)) => Some(due_at.saturating_add(offset.saturating_mul(60_000))),
                _ => input.remind_at,
            };
            let (series_id, occurrence_key, repeat_rule) = match input.repeat_rule {
                Some(raw_rule) => {
                    if input.kind != ItemKind::Todo {
                        return Err(ApiError::validation("固定事件暂不支持重复提醒"));
                    }
                    let r_ms = remind_at.ok_or_else(|| {
                        ApiError::validation("设置重复提醒前必须先指定提醒时间")
                    })?;
                    let mut rule = raw_rule.validate_and_normalize()?;
                    let zone = parse_tz(&rule.tz)?;
                    let remind_day = local_date(r_ms, zone);
                    if plan_day.is_none() {
                        plan_day = Some(add_days(&remind_day, rule.plan_day_offset)?);
                    } else if rule.plan_day_offset == 0 {
                        if let Some(pd) = plan_day.as_deref() {
                            if let Ok(diff) = days_between(&remind_day, pd) {
                                rule.plan_day_offset = diff;
                            }
                        }
                    }
                    if rule.due_offset_min.is_none() && rule.due_day_offset.is_none() {
                        if let Some(due_at) = input.due_at {
                            rule.due_offset_min = Some((due_at - r_ms) / 60_000);
                        } else if let Some(due_day) = input.due_day.as_deref() {
                            if let Ok(diff) = days_between(&remind_day, due_day) {
                                rule.due_day_offset = Some(diff);
                            }
                        }
                    }
                    let occ_key = occurrence_key_for(&remind_day, &rule.local_time);
                    (Some(new_id()), Some(occ_key), Some(rule))
                }
                None => (None, None, None),
            };
            let original_day = input.original_day.clone().or_else(|| plan_day.clone());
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
                series_id,
                occurrence_key,
                repeat_rule,
                previous_missed: false,
                urgent: input.urgent && remind_at.is_some(),
                local_only,
                searchable: input.searchable,
                version: 1,
                created_at: ts,
                updated_at: ts,
                deleted_at: None,
            };
            validate_item_shape(&item)?;
            let repeat_rule_json = serialize_repeat_rule(&item.repeat_rule)?;
            tx.execute(
                "INSERT INTO items(id,note_id,kind,title,original_day,plan_day,starts_at,ends_at,due_day,due_at,remind_at,remind_offset_min,tz,status,completed_at,manual_defers,series_id,occurrence_key,repeat_rule,previous_missed,urgent,local_only,searchable,version,created_at,updated_at,deleted_at)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,'open',NULL,0,?14,?15,?16,0,?20,?17,?18,1,?19,?19,NULL)",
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
                    item.series_id,
                    item.occurrence_key,
                    repeat_rule_json,
                    bool_int(item.local_only),
                    bool_int(item.searchable),
                    item.created_at,
                    bool_int(item.urgent)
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
            if patch.clear_repeat && patch.repeat_rule.is_some() {
                return Err(ApiError::validation("clearRepeat 与 repeatRule 不能同时指定"));
            }
            if patch.clear_remind_at
                && before.repeat_rule.is_some()
                && !patch.clear_repeat
                && patch.repeat_rule.is_none()
            {
                return Err(ApiError::validation(
                    "清除重复待办的提醒会同时停止重复，请显式传入 clearRepeat: true",
                ));
            }
            if patch.clear_remind_at {
                next.remind_at = None;
                next.remind_offset_min = None;
                next.urgent = false;
            }
            if let Some(remind_at) = patch.remind_at {
                next.remind_at = Some(remind_at);
            }
            if let Some(urgent) = patch.urgent {
                next.urgent = urgent && next.remind_at.is_some();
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
            if patch.clear_repeat {
                next.repeat_rule = None;
                next.series_id = None;
                next.occurrence_key = None;
                next.previous_missed = false;
            } else if let Some(raw_rule) = patch.repeat_rule {
                if next.kind != ItemKind::Todo {
                    return Err(ApiError::validation("固定事件暂不支持重复提醒"));
                }
                let r_ms = next.remind_at.ok_or_else(|| {
                    ApiError::validation("设置重复提醒前必须先指定提醒时间")
                })?;
                let mut rule = raw_rule.validate_and_normalize()?;
                let zone = parse_tz(&rule.tz)?;
                let remind_day = local_date(r_ms, zone);
                if rule.plan_day_offset == 0 {
                    if let Some(pd) = next.plan_day.as_deref() {
                        if let Ok(diff) = days_between(&remind_day, pd) {
                            rule.plan_day_offset = diff;
                        }
                    }
                }
                if rule.due_offset_min.is_none() && rule.due_day_offset.is_none() {
                    if let Some(due_at) = next.due_at {
                        rule.due_offset_min = Some((due_at - r_ms) / 60_000);
                    } else if let Some(due_day) = next.due_day.as_deref() {
                        if let Ok(diff) = days_between(&remind_day, due_day) {
                            rule.due_day_offset = Some(diff);
                        }
                    }
                }
                if next.series_id.is_none() {
                    next.series_id = Some(new_id());
                }
                let new_occ_key = occurrence_key_for(&remind_day, &rule.local_time);
                if let Some(sid) = next.series_id.as_deref() {
                    let occupied: bool = tx.query_row(
                        "SELECT EXISTS(SELECT 1 FROM items WHERE series_id=?1 AND occurrence_key=?2 AND id!=?3)",
                        params![sid, new_occ_key, next.id],
                        |r| r.get(0),
                    )?;
                    if occupied {
                        return Err(ApiError::validation(
                            "目标时间与该系列已有期次冲突，请调整时间或先停止原系列",
                        ));
                    }
                }
                next.occurrence_key = Some(new_occ_key);
                next.repeat_rule = Some(rule);
                next.previous_missed = false;
            }
            let mut withdrawn_successor_event: Option<DomainEvent> = None;
            if let Some(status) = patch.status {
                next.status = status;
                match status {
                    ItemStatus::Open => {
                        next.completed_at = None;
                        if before.status != ItemStatus::Open {
                            if let Some(sid) = next.series_id.clone() {
                                let mut stmt = tx.prepare(
                                    "SELECT id, version FROM items
                                     WHERE series_id=?1 AND status='open' AND deleted_at IS NULL AND id!=?2",
                                )?;
                                let open_others: Vec<(String, i64)> = stmt
                                    .query_map(params![sid, next.id], |r| {
                                        Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
                                    })?
                                    .collect::<std::result::Result<Vec<_>, _>>()?;
                                drop(stmt);

                                if !open_others.is_empty() {
                                    let before_done_ts =
                                        before.completed_at.unwrap_or(before.updated_at);
                                    let has_newer_done: bool = tx.query_row(
                                        "SELECT EXISTS(
                                           SELECT 1 FROM items
                                           WHERE series_id=?1 AND status='done' AND deleted_at IS NULL
                                             AND id!=?2 AND COALESCE(completed_at, updated_at) > ?3
                                         )",
                                        params![sid, next.id, before_done_ts],
                                        |r| r.get(0),
                                    )?;
                                    if open_others.len() == 1
                                        && open_others[0].1 == 1
                                        && !has_newer_done
                                    {
                                        // 误点完成最近一期重复提醒后直接取消勾选：自动撤回尚未改动的新生成下一期，恢复本期并保留重复规则。
                                        let (succ_id, succ_ver) = &open_others[0];
                                        let succ_before = fetch_item(tx, succ_id)?;
                                        tx.execute(
                                            "DELETE FROM reminder_events WHERE item_id=?1",
                                            params![succ_id],
                                        )?;
                                        delete_search_doc(tx, "item", succ_id)?;
                                        tx.execute(
                                            "DELETE FROM items WHERE id=?1",
                                            params![succ_id],
                                        )?;
                                        if let Some(sb) = succ_before {
                                            record_history(
                                                tx,
                                                op,
                                                batch,
                                                "user",
                                                "item",
                                                succ_id,
                                                Some(*succ_ver),
                                                None,
                                                Some(item_value(&sb)),
                                                None,
                                            )?;
                                        }
                                        withdrawn_successor_event = Some(DomainEvent::new(
                                            DomainEventName::Item,
                                            succ_id,
                                            *succ_ver,
                                        ));
                                    } else {
                                        return Err(ApiError::validation(
                                            "该重复系列已有进行中的下一期，无法重开历史期次",
                                        ));
                                    }
                                } else {
                                    // 没有活跃后继时，历史项重开不静默恢复重复规则（需用户显式重新开启）
                                    next.repeat_rule = None;
                                    next.series_id = None;
                                    next.occurrence_key = None;
                                    next.previous_missed = false;
                                }
                            }
                        }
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
            let repeat_rule_json = serialize_repeat_rule(&next.repeat_rule)?;
            tx.execute(
                "UPDATE items SET title=?1,plan_day=?2,starts_at=?3,ends_at=?4,due_day=?5,due_at=?6,
                   remind_at=?7,remind_offset_min=?15,status=?8,local_only=?9,searchable=?10,version=?11,updated_at=?12,completed_at=?14,
                   series_id=?16,occurrence_key=?17,repeat_rule=?18,previous_missed=?19,urgent=?20 WHERE id=?13",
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
                    next.remind_offset_min,
                    next.series_id,
                    next.occurrence_key,
                    repeat_rule_json,
                    bool_int(next.previous_missed),
                    bool_int(next.urgent)
                ],
            )?;
            sync_item_doc(tx, &next)?;
            let mut events = vec![DomainEvent::new(DomainEventName::Item, &next.id, next.version)];
            if let Some(ev) = withdrawn_successor_event {
                events.push(ev);
            }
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
            if next.status == ItemStatus::Done && before.status != ItemStatus::Done {
                if let Some((_, succ_ev)) =
                    spawn_recurring_successor_tx(tx, op, batch, &next, next.updated_at)?
                {
                    events.push(succ_ev);
                }
            }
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
            let mut events = vec![DomainEvent::new(DomainEventName::Item, &id, version)];
            if let Some((_, succ_ev)) = spawn_recurring_successor_tx(tx, op, batch, &after, ts)? {
                events.push(succ_ev);
            }
            Ok((after, events))
        })
    }

    /// v0.3.0 §4.5.2：跳过本次重复期次，不计完成、不标记遗漏，直接推进到下一未来期次。
    pub fn skip_recurring_occurrence(
        &self,
        operation_id: &str,
        id: &str,
        base_version: i64,
        expected_occurrence_key: Option<&str>,
    ) -> Result<Item> {
        let id = id.to_string();
        let expected_key = expected_occurrence_key.map(str::to_string);
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            let before = fetch_item(tx, &id)?
                .ok_or_else(|| ApiError::not_found(format!("待办 {id} 不存在")))?;
            if before.deleted_at.is_some() {
                return Err(ApiError::not_found(format!("待办 {id} 已在回收站")));
            }
            if before.version != base_version {
                return Err(ApiError::conflict(before.version));
            }
            if before.status != ItemStatus::Open {
                return Err(ApiError::validation("只有未完成的重复待办才能跳过本次"));
            }
            if let Some(exp) = expected_key.as_deref() {
                if before.occurrence_key.as_deref() != Some(exp) {
                    return Err(ApiError::conflict(before.version));
                }
            }
            let rule = before
                .repeat_rule
                .as_ref()
                .ok_or_else(|| ApiError::validation("该待办未开启重复提醒"))?;
            let norm = rule.validate_and_normalize()?;
            let ts = now_ms();
            let current_occ_ms = before
                .occurrence_key
                .as_deref()
                .and_then(|k| scheduled_ms_from_occurrence_key(k, &norm.tz))
                .or(before.remind_at)
                .unwrap_or(ts);
            let mut anchor = current_occ_ms.max(ts);
            let mut next_occ = next_occurrence_after(&norm, anchor)?;
            if let Some(sid) = before.series_id.as_deref() {
                for _ in 0..16 {
                    let occupied: bool = tx.query_row(
                        "SELECT EXISTS(SELECT 1 FROM items WHERE series_id=?1 AND occurrence_key=?2 AND id!=?3)",
                        params![sid, next_occ.occurrence_key, before.id],
                        |r| r.get(0),
                    )?;
                    if !occupied {
                        break;
                    }
                    anchor = next_occ.remind_at;
                    next_occ = next_occurrence_after(&norm, anchor)?;
                }
            }
            let (plan_day, due_day, due_at) = derive_occurrence_dates(&norm, &next_occ)?;
            let version = next_version(before.version);
            tx.execute(
                "UPDATE items
                 SET occurrence_key=?1, remind_at=?2, remind_offset_min=NULL,
                     plan_day=?3, due_day=?4, due_at=?5, previous_missed=0,
                     version=?6, updated_at=?7
                 WHERE id=?8",
                params![
                    next_occ.occurrence_key,
                    next_occ.remind_at,
                    plan_day,
                    due_day,
                    due_at,
                    version,
                    ts,
                    id
                ],
            )?;
            let after = fetch_item(tx, &id)?.expect("待办必须存在");
            sync_item_doc(tx, &after)?;
            crate::scheduler::resolve_events_for_item_tx(tx, &id, "invalidated")?;
            policy::invalidate_pending_proposals_for_target(tx, "item", &id)?;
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
            Ok((after, events))
        })
    }

    /// v0.3.0 §4.5.2：停止重复。当前待办保留为一次性待办，清除规则与系列关联，保留历史完成记录。
    pub fn stop_recurring_series(
        &self,
        operation_id: &str,
        id: &str,
        base_version: i64,
        expected_occurrence_key: Option<&str>,
    ) -> Result<Item> {
        let id = id.to_string();
        let expected_key = expected_occurrence_key.map(str::to_string);
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            let before = fetch_item(tx, &id)?
                .ok_or_else(|| ApiError::not_found(format!("待办 {id} 不存在")))?;
            if before.deleted_at.is_some() {
                return Err(ApiError::not_found(format!("待办 {id} 已在回收站")));
            }
            if before.version != base_version {
                return Err(ApiError::conflict(before.version));
            }
            if let Some(exp) = expected_key.as_deref() {
                if before.occurrence_key.as_deref() != Some(exp) {
                    return Err(ApiError::conflict(before.version));
                }
            }
            let ts = now_ms();
            let version = next_version(before.version);
            tx.execute(
                "UPDATE items
                 SET repeat_rule=NULL, series_id=NULL, occurrence_key=NULL, previous_missed=0,
                     version=?1, updated_at=?2
                 WHERE id=?3",
                params![version, ts, id],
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
                Some(after.version),
                Some(item_value(&before)),
                Some(item_value(&after)),
            )?;
            let events = vec![DomainEvent::new(DomainEventName::Item, &id, after.version)];
            Ok((after, events))
        })
    }

    /// v0.3.0 §4.5.2：预览某个重复系列当前的未完成项与历史完成项数量（供“删除整个系列”二次确认）。
    pub fn preview_recurring_series(&self, item_id: &str) -> Result<RecurringSeriesPreview> {
        self.with_conn(|conn| {
            let item = fetch_item(conn, item_id)?
                .ok_or_else(|| ApiError::not_found(format!("待办 {item_id} 不存在")))?;
            let series_id = item
                .series_id
                .ok_or_else(|| ApiError::validation("该待办不属于任何重复系列"))?;
            let active_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM items WHERE series_id=?1 AND deleted_at IS NULL AND status='open'",
                params![series_id],
                |r| r.get(0),
            )?;
            let history_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM items WHERE series_id=?1 AND deleted_at IS NULL AND status!='open'",
                params![series_id],
                |r| r.get(0),
            )?;
            Ok(RecurringSeriesPreview {
                series_id,
                active_count,
                history_count,
            })
        })
    }

    /// v0.3.0 §4.5.2：显式按范围删除重复待办（`scope = "occurrence" | "series"`）。
    /// - `"occurrence"`：当前期移入回收站，若为进行中的重复待办则生成下一期；
    /// - `"series"`：将该系列所有未删除的当前项与历史项一并移入回收站，不再生成后继。
    pub fn delete_recurring_item(
        &self,
        operation_id: &str,
        id: &str,
        base_version: i64,
        scope: &str,
        expected_occurrence_key: Option<&str>,
    ) -> Result<RecurringDeleteResult> {
        if !matches!(scope, "occurrence" | "series") {
            return Err(ApiError::validation(format!(
                "无效的删除范围：{scope}（仅支持 occurrence 或 series）"
            )));
        }
        let id = id.to_string();
        let scope = scope.to_string();
        let expected_key = expected_occurrence_key.map(str::to_string);
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            let before = fetch_item(tx, &id)?
                .ok_or_else(|| ApiError::not_found(format!("待办 {id} 不存在")))?;
            if before.deleted_at.is_some() {
                return Ok((
                    RecurringDeleteResult {
                        deleted_count: 0,
                        next_item: None,
                    },
                    Vec::new(),
                ));
            }
            if before.version != base_version {
                return Err(ApiError::conflict(before.version));
            }
            if let Some(exp) = expected_key.as_deref() {
                if before.occurrence_key.as_deref() != Some(exp) {
                    return Err(ApiError::conflict(before.version));
                }
            }
            let ts = now_ms();
            let mut events = Vec::new();
            if scope == "occurrence" {
                tx.execute(
                    "UPDATE items SET deleted_at=?1, version=version+1, updated_at=?1 WHERE id=?2",
                    params![ts, id],
                )?;
                let after = fetch_item(tx, &id)?.expect("待办必须存在");
                delete_search_doc(tx, "item", &id)?;
                crate::scheduler::resolve_events_for_item_tx(tx, &id, "invalidated")?;
                policy::bump_policy_version_for_targets(
                    tx,
                    "重复待办仅删本次",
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
                events.push(DomainEvent::new(DomainEventName::Item, &id, after.version));
                let next_item = if before.status == ItemStatus::Open {
                    match spawn_recurring_successor_tx(tx, op, batch, &before, ts)? {
                        Some((succ, ev)) => {
                            events.push(ev);
                            Some(succ)
                        }
                        None => None,
                    }
                } else {
                    None
                };
                return Ok((
                    RecurringDeleteResult {
                        deleted_count: 1,
                        next_item,
                    },
                    events,
                ));
            }

            // scope == "series"
            let series_ids: Vec<String> = match before.series_id.as_deref() {
                Some(sid) => {
                    let mut stmt = tx.prepare(
                        "SELECT id FROM items WHERE series_id=?1 AND deleted_at IS NULL ORDER BY id",
                    )?;
                    let rows = stmt.query_map(params![sid], |r| r.get(0))?;
                    rows.collect::<rusqlite::Result<Vec<_>>>()?
                }
                None => vec![id.clone()],
            };
            let mut targets = Vec::new();
            for item_id in &series_ids {
                let row_before = fetch_item(tx, item_id)?.expect("待办必须存在");
                tx.execute(
                    "UPDATE items SET deleted_at=?1, version=version+1, updated_at=?1 WHERE id=?2",
                    params![ts, item_id],
                )?;
                let row_after = fetch_item(tx, item_id)?.expect("待办必须存在");
                delete_search_doc(tx, "item", item_id)?;
                crate::scheduler::resolve_events_for_item_tx(tx, item_id, "invalidated")?;
                record_history(
                    tx,
                    op,
                    batch,
                    "user",
                    "item",
                    item_id,
                    Some(row_before.version),
                    Some(row_after.version),
                    Some(item_value(&row_before)),
                    Some(item_value(&row_after)),
                )?;
                events.push(DomainEvent::new(
                    DomainEventName::Item,
                    item_id,
                    row_after.version,
                ));
                targets.push(("item".to_string(), item_id.clone()));
            }
            policy::bump_policy_version_for_targets(tx, "删除重复系列", ts, &targets)?;
            Ok((
                RecurringDeleteResult {
                    deleted_count: series_ids.len() as i64,
                    next_item: None,
                },
                events,
            ))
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
            let normalized_tags = crate::storage::models::normalize_tags(&input.tags);
            let tags_json = serde_json::to_string(&normalized_tags)?;
            let sort_order = next_top_sort_order(tx, input.pinned_to_library, input.day.as_deref())?;
            let note = Note {
                completed_at: None,
                legacy_resident: false,
                legacy_resident_at: None,
                legacy_title: None,
                cover_id: None,
                pinned_to_library: input.pinned_to_library,
                tags: normalized_tags,
                sort_order,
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
                "INSERT INTO notes(id,title,body,day,color,local_only,searchable,version,created_at,updated_at,deleted_at,v13_migrated,pinned_to_library,tags_json,sort_order)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,1,?8,?8,NULL,1,?9,?10,?11)",
                params![
                    note.id,
                    note.title,
                    note.body,
                    note.day,
                    note.color,
                    bool_int(note.local_only),
                    bool_int(note.searchable),
                    ts,
                    bool_int(note.pinned_to_library),
                    tags_json,
                    note.sort_order
                ],
            )?;
            sync_note_tags(tx, &note.id, &note.tags, false)?;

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
            let media_kind = crate::storage::attachments::media_kind_for_rel_path(&rel_path);
            let is_audio = media_kind == "audio";
            // 读取 `ocr.auto_enabled`：关闭或音频附件时标记为 skipped、不自动入图 OCR 队。
            let auto_enabled = !is_audio && read_setting_bool(tx, "ocr.auto_enabled", true)?;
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
                media_kind: media_kind.to_string(),
                duration_ms: None,
            };
            tx.execute(
                "INSERT INTO attachments(id,note_id,draft_id,rel_path,digest,ocr_status,ocr_raw,ocr_edited,lines_json,model_version,version,created_at,deleted_at,media_kind,duration_ms)
                 VALUES(?1,?2,?3,?4,?5,?6,NULL,NULL,NULL,NULL,1,?7,NULL,?8,?9)",
                params![
                    attachment.id,
                    attachment.note_id,
                    attachment.draft_id,
                    attachment.rel_path,
                    attachment.digest,
                    ocr_status,
                    attachment.created_at,
                    attachment.media_kind,
                    attachment.duration_ms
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
            if let Some(pinned) = patch.pinned_to_library {
                next.pinned_to_library = pinned;
            }
            if let Some(tags) = patch.tags {
                next.tags = crate::storage::models::normalize_tags(&tags);
            }
            next.local_only |= draft.local_only;
            validate_day(&next.day)?;
            next.version = next_version(before.version);
            next.updated_at = ts;
            let became_local = !before.local_only && next.local_only;
            let searchable_changed = before.searchable != next.searchable;
            let tags_json = serde_json::to_string(&next.tags)?;
            tx.execute(
                "UPDATE notes SET title=?1,body=?2,day=?3,color=?4,local_only=?5,searchable=?6,version=?7,updated_at=?8,completed_at=?10,pinned_to_library=?11,tags_json=?12 WHERE id=?9",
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
                    next.completed_at,
                    bool_int(next.pinned_to_library),
                    tags_json
                ],
            )?;
            sync_note_tags(tx, &next.id, &next.tags, false)?;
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
    pub fn apply_captured_ocr(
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
        Ok(self.list_trash_page(limit, None)?.entries)
    }

    /// 稳定分页读取普通回收站：按 `deleted_at DESC, target_kind ASC, id ASC` 排序，
    /// 返回当前页、真实总数 `total`、下一页游标与轻量列表版本指纹（只读，不触发清理）。
    pub fn list_trash_page(&self, limit: i64, cursor: Option<&str>) -> Result<TrashPage> {
        let retention_days = self
            .get_setting_json("data.trash_retention_days")?
            .and_then(|v| v.as_i64())
            .unwrap_or(30);
        let ttl = retention_days * 24 * 60 * 60 * 1000;
        let page_size = limit.clamp(1, 500);
        let parsed_cursor = match cursor.map(str::trim).filter(|value| !value.is_empty()) {
            Some(raw) => {
                let mut parts = raw.splitn(3, ':');
                let ts = parts
                    .next()
                    .and_then(|v| v.parse::<i64>().ok())
                    .ok_or_else(|| ApiError::validation("无效的回收站分页游标"))?;
                let kind = parts
                    .next()
                    .filter(|k| matches!(*k, "note" | "item" | "attachment"))
                    .ok_or_else(|| ApiError::validation("无效的回收站分页游标类型"))?;
                let id = parts
                    .next()
                    .filter(|v| !v.is_empty())
                    .ok_or_else(|| ApiError::validation("无效的回收站分页游标 ID"))?;
                Some((ts, kind.to_string(), id.to_string()))
            }
            None => None,
        };

        self.with_conn(|conn| {
            let note_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM notes WHERE deleted_at IS NOT NULL",
                [],
                |row| row.get(0),
            )?;
            let item_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM items WHERE deleted_at IS NOT NULL",
                [],
                |row| row.get(0),
            )?;
            let att_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM attachments WHERE deleted_at IS NOT NULL",
                [],
                |row| row.get(0),
            )?;
            let total = note_count + item_count + att_count;

            let fingerprint_seed: String = {
                let n_sig: String = conn.query_row(
                    "SELECT COALESCE(MAX(deleted_at),0) || ':' || COALESCE(SUM(version),0) FROM notes WHERE deleted_at IS NOT NULL",
                    [],
                    |r| r.get(0),
                )?;
                let i_sig: String = conn.query_row(
                    "SELECT COALESCE(MAX(deleted_at),0) || ':' || COALESCE(SUM(version),0) FROM items WHERE deleted_at IS NOT NULL",
                    [],
                    |r| r.get(0),
                )?;
                let a_sig: String = conn.query_row(
                    "SELECT COALESCE(MAX(deleted_at),0) || ':' || COALESCE(SUM(version),0) FROM attachments WHERE deleted_at IS NOT NULL",
                    [],
                    |r| r.get(0),
                )?;
                format!("{note_count}:{n_sig}|{item_count}:{i_sig}|{att_count}:{a_sig}")
            };
            let list_version = sha256_hex(fingerprint_seed.as_bytes());

            let fetch_limit = page_size + 1;
            let sql = "
                SELECT target_kind, id, title, body, deleted_at, pinned_to_library FROM (
                    SELECT 'note' AS target_kind, id, title, body, deleted_at, pinned_to_library
                    FROM notes WHERE deleted_at IS NOT NULL
                    UNION ALL
                    SELECT 'item' AS target_kind, id, title, '' AS body, deleted_at, 0 AS pinned_to_library
                    FROM items WHERE deleted_at IS NOT NULL
                    UNION ALL
                    SELECT 'attachment' AS target_kind, id, rel_path AS title, '' AS body, deleted_at, 0 AS pinned_to_library
                    FROM attachments WHERE deleted_at IS NOT NULL
                )
                WHERE (?1 IS NULL OR deleted_at < ?1 OR (deleted_at = ?1 AND (target_kind > ?2 OR (target_kind = ?2 AND id > ?3))))
                ORDER BY deleted_at DESC, target_kind ASC, id ASC
                LIMIT ?4
            ";
            let mut stmt = conn.prepare(sql)?;
            let (c_ts, c_kind, c_id) = match &parsed_cursor {
                Some((ts, kind, id)) => (Some(*ts), kind.as_str(), id.as_str()),
                None => (None, "", ""),
            };
            let rows = stmt.query_map(params![c_ts, c_kind, c_id, fetch_limit], |row| {
                let target_kind: String = row.get(0)?;
                let id: String = row.get(1)?;
                let title: String = row.get(2)?;
                let body: String = row.get(3)?;
                let deleted_at: i64 = row.get(4)?;
                let pinned_to_library: bool = row.get::<_, i64>(5).unwrap_or(0) != 0;
                let display_title = if target_kind == "note" && title.is_empty() {
                    body.lines()
                        .map(|line| line.trim().trim_start_matches('#').trim())
                        .find(|line| !line.is_empty())
                        .unwrap_or("")
                        .to_string()
                } else {
                    title
                };
                Ok(TrashEntry {
                    target_kind,
                    id,
                    title: display_title,
                    pinned_to_library,
                    deleted_at,
                    expires_at: deleted_at + ttl,
                })
            })?;
            let mut entries = rows.collect::<rusqlite::Result<Vec<_>>>()?;
            let has_more = entries.len() as i64 > page_size;
            if has_more {
                entries.truncate(page_size as usize);
            }
            let next_cursor = if has_more {
                entries
                    .last()
                    .map(|last| format!("{}:{}:{}", last.deleted_at, last.target_kind, last.id))
            } else {
                None
            };
            Ok(TrashPage {
                entries,
                total,
                next_cursor,
                list_version,
            })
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
                    // 系列约束校验：挂接的未完成重复待办若所属系列已有进行中实例，拒绝冲突恢复。
                    for item_id in &item_ids {
                        if let Some(child) = fetch_item(tx, item_id)? {
                            if child.status == ItemStatus::Open {
                                if let Some(sid) = child.series_id.as_deref() {
                                    if has_other_active_open_in_series(tx, sid, &child.id)? {
                                        return Err(ApiError::validation(
                                            "该便签挂接的重复待办已有进行中的下一期，无法直接恢复",
                                        ));
                                    }
                                }
                            }
                        }
                    }
                    for item_id in &item_ids {
                        let clear_repeat_on_child = fetch_item(tx, item_id)?
                            .is_some_and(|c| c.status == ItemStatus::Open && c.series_id.is_some());
                        if clear_repeat_on_child {
                            tx.execute(
                                "UPDATE items SET deleted_at=NULL, repeat_rule=NULL, series_id=NULL, occurrence_key=NULL, previous_missed=0, version=version+1, updated_at=?1 WHERE id=?2",
                                params![ts, item_id],
                            )?;
                        } else {
                            tx.execute(
                                "UPDATE items SET deleted_at=NULL, version=version+1, updated_at=?1 WHERE id=?2",
                                params![ts, item_id],
                            )?;
                        }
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
                    // 系列约束：如果该待办是重复系列的未完成项且系列已有进行中的另一期，拒绝冲突恢复。
                    let mut clear_repeat_on_restore = false;
                    if before.status == ItemStatus::Open {
                        if let Some(sid) = before.series_id.as_deref() {
                            if has_other_active_open_in_series(tx, sid, &before.id)? {
                                return Err(ApiError::validation(
                                    "该重复系列已有进行中的下一期，无法恢复该待办",
                                ));
                            }
                            clear_repeat_on_restore = true;
                        }
                    }
                    // 若父便签仍在回收站或已不存在，解除失效的 note_id 引用，避免清理父便签时波及已恢复待办，
                    // 同时保持待办 ID、状态、提醒及原有 local_only / searchable 限制不变。
                    let detach_parent = match before.note_id.as_deref() {
                        Some(parent_id) => match fetch_note(tx, parent_id)? {
                            Some(parent) => parent.deleted_at.is_some(),
                            None => true,
                        },
                        None => false,
                    };
                    match (detach_parent, clear_repeat_on_restore) {
                        (true, true) => {
                            tx.execute(
                                "UPDATE items SET deleted_at=NULL, note_id=NULL, repeat_rule=NULL, series_id=NULL, occurrence_key=NULL, previous_missed=0, version=version+1, updated_at=?1 WHERE id=?2",
                                params![ts, target_id],
                            )?;
                        }
                        (true, false) => {
                            tx.execute(
                                "UPDATE items SET deleted_at=NULL, note_id=NULL, version=version+1, updated_at=?1 WHERE id=?2",
                                params![ts, target_id],
                            )?;
                        }
                        (false, true) => {
                            tx.execute(
                                "UPDATE items SET deleted_at=NULL, repeat_rule=NULL, series_id=NULL, occurrence_key=NULL, previous_missed=0, version=version+1, updated_at=?1 WHERE id=?2",
                                params![ts, target_id],
                            )?;
                        }
                        (false, false) => {
                            tx.execute(
                                "UPDATE items SET deleted_at=NULL, version=version+1, updated_at=?1 WHERE id=?2",
                                params![ts, target_id],
                            )?;
                        }
                    }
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
                    // 附件必须归属一条有效便签或草稿；父便签未恢复时提示先恢复所属便签。
                    if let Some(parent_note_id) = before.note_id.as_deref() {
                        let parent_active = fetch_note(tx, parent_note_id)?
                            .map(|note| note.deleted_at.is_none())
                            .unwrap_or(false);
                        if !parent_active {
                            return Err(ApiError::validation("请先恢复所属便签"));
                        }
                    } else if let Some(parent_draft_id) = before.draft_id.as_deref() {
                        let draft_exists = fetch_draft(tx, parent_draft_id)?.is_some();
                        if !draft_exists {
                            return Err(ApiError::validation("所属草稿已不存在，无法单独恢复附件"));
                        }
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

    /// 预览普通回收站永久清理范围（所有页实际影响 + 受保护项 + 轻量一致性确认摘要）。
    pub fn preview_purge_trash(&self, purge_all: bool) -> Result<TrashPurgePreview> {
        let retention_days = self
            .get_setting_json("data.trash_retention_days")?
            .and_then(|v| v.as_i64())
            .unwrap_or(30);
        let cutoff = now_ms() - retention_days * 24 * 60 * 60 * 1000;
        self.with_conn(|conn| {
            let plan = compute_trash_purge_plan(conn, purge_all, cutoff)?;
            Ok(TrashPurgePreview {
                purge_all,
                notes: plan.deletable_notes.len() as i64,
                items: plan.deletable_items.len() as i64,
                attachments: plan.deletable_attachments.len() as i64,
                total: (plan.deletable_notes.len()
                    + plan.deletable_items.len()
                    + plan.deletable_attachments.len()) as i64,
                protected_notes: plan.protected_notes,
                protected_items: plan.protected_items,
                protected_attachments: plan.protected_attachments,
                confirmation_digest: plan.confirmation_digest,
            })
        })
    }

    pub fn purge_trash(&self, operation_id: &str, purge_all: bool) -> Result<PurgeReport> {
        self.purge_trash_with_digest(operation_id, purge_all, None)
    }

    /// 永久清理普通回收站：
    /// - 仅清理满足条件的回收站记录，绝不删除已恢复的有效待办或未到期的其他记录；
    /// - 若传入 `expected_digest`（手动 UI 确认），在写事务内重新计算并严格比对，集合或版本变化即整批拒绝。
    pub fn purge_trash_with_digest(
        &self,
        operation_id: &str,
        purge_all: bool,
        expected_digest: Option<&str>,
    ) -> Result<PurgeReport> {
        let retention_days = self
            .get_setting_json("data.trash_retention_days")?
            .and_then(|v| v.as_i64())
            .unwrap_or(30);
        let cutoff = now_ms() - retention_days * 24 * 60 * 60 * 1000;
        let expected_digest = expected_digest.map(str::to_string);
        let expected_digest_ref = expected_digest.as_deref();
        let mut removed_paths: Vec<String> = Vec::new();
        let mut report = self.execute_idempotent(operation_id, "user", |tx, _op, _batch| {
            let plan = compute_trash_purge_plan(tx, purge_all, cutoff)?;
            if let Some(expected) = expected_digest_ref {
                if expected != plan.confirmation_digest {
                    return Err(ApiError::new(
                        "TRASH_CHANGED",
                        "回收站内容已变化，请刷新确认范围后再操作。",
                    ));
                }
            }

            let ts = now_ms();
            let mut events: Vec<DomainEvent> = Vec::new();

            // 保护旧库中已恢复但仍指向待删父便签的有效待办，以及未到期保留在回收站的关联待办：
            // 仅解除失效的 note_id，保留待办本体与全部限制字段。
            for item_id in &plan.detach_active_items {
                tx.execute(
                    "UPDATE items SET note_id=NULL, version=version+1, updated_at=?1 WHERE id=?2 AND deleted_at IS NULL",
                    params![ts, item_id],
                )?;
                if let Some(item) = fetch_item(tx, item_id)? {
                    sync_item_doc(tx, &item)?;
                    events.push(DomainEvent::new(DomainEventName::Item, item_id, item.version));
                }
            }
            for item_id in &plan.detach_trashed_items {
                tx.execute(
                    "UPDATE items SET note_id=NULL WHERE id=?1 AND deleted_at IS NOT NULL",
                    params![item_id],
                )?;
            }

            for att in &plan.deletable_attachments {
                tx.execute("DELETE FROM attachments WHERE id=?1", params![att.id])?;
                delete_search_doc(tx, "attachment", &att.id)?;
                tx.execute(
                    "DELETE FROM jobs WHERE scope_json LIKE ?1",
                    params![format!("%\"{}\"", att.id)],
                )?;
                removed_paths.push(att.rel_path.clone());
                if let Some(annotated) = &att.annotated_rel_path {
                    removed_paths.push(annotated.clone());
                }
            }
            for item in &plan.deletable_items {
                tx.execute("DELETE FROM items WHERE id=?1", params![item.id])?;
                delete_search_doc(tx, "item", &item.id)?;
                tx.execute(
                    "UPDATE proposals SET status='invalidated'
                     WHERE status='pending' AND target_kind='item' AND target_id=?1",
                    params![item.id],
                )?;
            }
            for note in &plan.deletable_notes {
                tx.execute("DELETE FROM notes WHERE id=?1", params![note.id])?;
                delete_search_doc(tx, "note", &note.id)?;
                tx.execute(
                    "UPDATE proposals SET status='invalidated'
                     WHERE status='pending' AND target_kind='note' AND target_id=?1",
                    params![note.id],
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

            if !plan.deletable_notes.is_empty()
                || !plan.deletable_items.is_empty()
                || !plan.deletable_attachments.is_empty()
            {
                events.push(DomainEvent::new(DomainEventName::Policy, "trash-purge", ts));
            }

            Ok((
                PurgeReport {
                    notes: plan.deletable_notes.len() as i64,
                    items: plan.deletable_items.len() as i64,
                    attachments: plan.deletable_attachments.len() as i64,
                    files_removed: 0,
                    protected_notes: plan.protected_notes,
                    protected_items: plan.protected_items,
                    protected_attachments: plan.protected_attachments,
                    files_pending_cleanup: 0,
                },
                events,
            ))
        })?;

        let root = self.data_dir.join("attachments");
        for rel_path in &removed_paths {
            let absolute = root.join(rel_path.replace('/', std::path::MAIN_SEPARATOR_STR));
            if absolute.starts_with(&root) && absolute.is_file() {
                match std::fs::remove_file(&absolute) {
                    Ok(()) => report.files_removed += 1,
                    Err(_) => report.files_pending_cleanup += 1,
                }
            }
        }
        report.files_removed += self.cleanup_orphan_files()?;
        Ok(report)
    }

    /// 单条彻底删除回收站记录：校验 `deleted_at` 防旧请求误删已恢复或重新删除的条目；
    /// 删除便签时自动保护并解绑已独立恢复的有效待办，有有效附件时拒绝删除。
    pub fn purge_trash_entry(
        &self,
        operation_id: &str,
        target_kind: &str,
        target_id: &str,
        expected_deleted_at: i64,
    ) -> Result<PurgeReport> {
        if !matches!(target_kind, "note" | "item" | "attachment") {
            return Err(ApiError::validation(format!(
                "不支持彻底删除的类型：{target_kind}"
            )));
        }
        let target_kind = target_kind.to_string();
        let target_id = target_id.to_string();
        let mut removed_paths: Vec<String> = Vec::new();
        let mut report = self.execute_idempotent(operation_id, "user", |tx, _op, _batch| {
            let ts = now_ms();
            let mut notes = 0i64;
            let mut items = 0i64;
            let mut attachments = 0i64;
            let mut protected_items = 0i64;
            match target_kind.as_str() {
                "note" => {
                    let note = fetch_note(tx, &target_id)?.ok_or_else(|| {
                        ApiError::new("TRASH_CHANGED", "该便签已不在回收站中，请刷新后重试")
                    })?;
                    if note.deleted_at != Some(expected_deleted_at) {
                        return Err(ApiError::new(
                            "TRASH_CHANGED",
                            "该便签状态已变化，请刷新后重试",
                        ));
                    }
                    let active_atts: i64 = tx.query_row(
                        "SELECT COUNT(*) FROM attachments WHERE note_id=?1 AND deleted_at IS NULL",
                        params![target_id],
                        |r| r.get(0),
                    )?;
                    if active_atts > 0 {
                        return Err(ApiError::validation(
                            "该便签仍有关联的有效附件，请先处理附件后再彻底删除",
                        ));
                    }
                    // 保护并解绑已恢复的有效待办（绝不连带删除）。
                    let active_items: Vec<String> = {
                        let mut stmt = tx.prepare(
                            "SELECT id FROM items WHERE note_id=?1 AND deleted_at IS NULL",
                        )?;
                        let rows = stmt.query_map(params![target_id], |r| r.get(0))?;
                        rows.collect::<rusqlite::Result<Vec<_>>>()?
                    };
                    for item_id in &active_items {
                        tx.execute(
                            "UPDATE items SET note_id=NULL, version=version+1, updated_at=?1 WHERE id=?2",
                            params![ts, item_id],
                        )?;
                        protected_items += 1;
                    }
                    // 清理随该便签在回收站中的子附件
                    let trashed_atts: Vec<(String, String, Option<String>)> = {
                        let mut stmt = tx.prepare(
                            "SELECT id, rel_path, annotated_rel_path FROM attachments WHERE note_id=?1 AND deleted_at IS NOT NULL",
                        )?;
                        let rows = stmt.query_map(params![target_id], |r| {
                            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                        })?;
                        rows.collect::<rusqlite::Result<Vec<_>>>()?
                    };
                    for (att_id, rel_path, annotated) in trashed_atts {
                        tx.execute("DELETE FROM attachments WHERE id=?1", params![att_id])?;
                        delete_search_doc(tx, "attachment", &att_id)?;
                        tx.execute(
                            "DELETE FROM jobs WHERE scope_json LIKE ?1",
                            params![format!("%\"{}\"", att_id)],
                        )?;
                        removed_paths.push(rel_path);
                        if let Some(a) = annotated {
                            removed_paths.push(a);
                        }
                        attachments += 1;
                    }
                    // 清理随该便签一起在回收站中的子待办
                    let trashed_items: Vec<String> = {
                        let mut stmt = tx.prepare(
                            "SELECT id FROM items WHERE note_id=?1 AND deleted_at IS NOT NULL",
                        )?;
                        let rows = stmt.query_map(params![target_id], |r| r.get(0))?;
                        rows.collect::<rusqlite::Result<Vec<_>>>()?
                    };
                    for item_id in trashed_items {
                        tx.execute("DELETE FROM items WHERE id=?1", params![item_id])?;
                        delete_search_doc(tx, "item", &item_id)?;
                        items += 1;
                    }
                    tx.execute("DELETE FROM notes WHERE id=?1", params![target_id])?;
                    delete_search_doc(tx, "note", &target_id)?;
                    tx.execute(
                        "UPDATE proposals SET status='invalidated' WHERE status='pending' AND target_kind='note' AND target_id=?1",
                        params![target_id],
                    )?;
                    notes = 1;
                }
                "item" => {
                    let item = fetch_item(tx, &target_id)?.ok_or_else(|| {
                        ApiError::new("TRASH_CHANGED", "该待办已不在回收站中，请刷新后重试")
                    })?;
                    if item.deleted_at != Some(expected_deleted_at) {
                        return Err(ApiError::new(
                            "TRASH_CHANGED",
                            "该待办状态已变化，请刷新后重试",
                        ));
                    }
                    tx.execute("DELETE FROM items WHERE id=?1", params![target_id])?;
                    delete_search_doc(tx, "item", &target_id)?;
                    tx.execute(
                        "UPDATE proposals SET status='invalidated' WHERE status='pending' AND target_kind='item' AND target_id=?1",
                        params![target_id],
                    )?;
                    items = 1;
                }
                "attachment" => {
                    let att = fetch_attachment(tx, &target_id)?.ok_or_else(|| {
                        ApiError::new("TRASH_CHANGED", "该附件已不在回收站中，请刷新后重试")
                    })?;
                    if att.deleted_at != Some(expected_deleted_at) {
                        return Err(ApiError::new(
                            "TRASH_CHANGED",
                            "该附件状态已变化，请刷新后重试",
                        ));
                    }
                    tx.execute("DELETE FROM attachments WHERE id=?1", params![target_id])?;
                    delete_search_doc(tx, "attachment", &target_id)?;
                    tx.execute(
                        "DELETE FROM jobs WHERE scope_json LIKE ?1",
                        params![format!("%\"{}\"", target_id)],
                    )?;
                    removed_paths.push(att.rel_path);
                    if let Some(a) = att.annotated_rel_path {
                        removed_paths.push(a);
                    }
                    attachments = 1;
                }
                _ => unreachable!(),
            }
            let events = vec![DomainEvent::new(DomainEventName::Policy, "trash-purge-entry", ts)];
            Ok((
                PurgeReport {
                    notes,
                    items,
                    attachments,
                    files_removed: 0,
                    protected_notes: 0,
                    protected_items,
                    protected_attachments: 0,
                    files_pending_cleanup: 0,
                },
                events,
            ))
        })?;

        let root = self.data_dir.join("attachments");
        for rel_path in &removed_paths {
            let absolute = root.join(rel_path.replace('/', std::path::MAIN_SEPARATOR_STR));
            if absolute.starts_with(&root) && absolute.is_file() {
                match std::fs::remove_file(&absolute) {
                    Ok(()) => report.files_removed += 1,
                    Err(_) => report.files_pending_cleanup += 1,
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
                    "SELECT h.delta_json FROM history h
                     INNER JOIN attachments a ON a.id = h.target_id
                     WHERE h.target_kind = 'attachment'",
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

struct TrashRecordCandidate {
    id: String,
    version: i64,
    deleted_at: i64,
}

struct TrashAttachmentCandidate {
    id: String,
    rel_path: String,
    annotated_rel_path: Option<String>,
    version: i64,
    deleted_at: i64,
}

struct TrashPurgePlan {
    deletable_notes: Vec<TrashRecordCandidate>,
    deletable_items: Vec<TrashRecordCandidate>,
    deletable_attachments: Vec<TrashAttachmentCandidate>,
    detach_active_items: Vec<String>,
    detach_trashed_items: Vec<String>,
    protected_notes: i64,
    protected_items: i64,
    protected_attachments: i64,
    confirmation_digest: String,
}

/// 统一计算普通回收站永久清理候选集合与一致性摘要（供预览与写事务内复核共用）。
/// - 绝不把 `deleted_at IS NULL` 的有效待办或附件纳入删除；
/// - 父便签下存在未到期或仍有效的附件时，保护该父便签及受影响附件（避免违反附件外键约束）；
/// - 父便签下存在已恢复的有效待办或未到期的其他待办时，记录为待解绑保护项而非连带删除。
fn compute_trash_purge_plan(
    conn: &Connection,
    purge_all: bool,
    cutoff: i64,
) -> Result<TrashPurgePlan> {
    let raw_notes: Vec<TrashRecordCandidate> = {
        let mut stmt = conn.prepare(
            "SELECT id, version, deleted_at FROM notes
             WHERE deleted_at IS NOT NULL AND (?1 = 1 OR deleted_at <= ?2)
             ORDER BY id ASC",
        )?;
        let rows = stmt.query_map(params![bool_int(purge_all), cutoff], |row| {
            Ok(TrashRecordCandidate {
                id: row.get(0)?,
                version: row.get(1)?,
                deleted_at: row.get(2)?,
            })
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };

    let deletable_items: Vec<TrashRecordCandidate> = {
        let mut stmt = conn.prepare(
            "SELECT id, version, deleted_at FROM items
             WHERE deleted_at IS NOT NULL AND (?1 = 1 OR deleted_at <= ?2)
             ORDER BY id ASC",
        )?;
        let rows = stmt.query_map(params![bool_int(purge_all), cutoff], |row| {
            Ok(TrashRecordCandidate {
                id: row.get(0)?,
                version: row.get(1)?,
                deleted_at: row.get(2)?,
            })
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };

    let deletable_attachments: Vec<TrashAttachmentCandidate> = {
        let mut stmt = conn.prepare(
            "SELECT id, rel_path, annotated_rel_path, version, deleted_at FROM attachments
             WHERE deleted_at IS NOT NULL AND (?1 = 1 OR deleted_at <= ?2)
             ORDER BY id ASC",
        )?;
        let rows = stmt.query_map(params![bool_int(purge_all), cutoff], |row| {
            Ok(TrashAttachmentCandidate {
                id: row.get(0)?,
                rel_path: row.get(1)?,
                annotated_rel_path: row.get(2)?,
                version: row.get(3)?,
                deleted_at: row.get(4)?,
            })
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };

    let deletable_att_ids: HashSet<String> = deletable_attachments
        .iter()
        .map(|att| att.id.clone())
        .collect();
    let deletable_item_ids: HashSet<String> = deletable_items
        .iter()
        .map(|item| item.id.clone())
        .collect();

    let mut deletable_notes: Vec<TrashRecordCandidate> = Vec::with_capacity(raw_notes.len());
    let mut detach_active_items: Vec<String> = Vec::new();
    let mut detach_trashed_items: Vec<String> = Vec::new();
    let mut protected_notes = 0i64;
    let mut protected_items = 0i64;
    let mut protected_attachments = 0i64;

    for note in raw_notes {
        let mut stmt = conn.prepare("SELECT id FROM attachments WHERE note_id=?1 ORDER BY id ASC")?;
        let att_ids: Vec<String> = stmt
            .query_map(params![note.id], |row| row.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let blocking_atts = att_ids
            .iter()
            .filter(|id| !deletable_att_ids.contains(*id))
            .count() as i64;
        if blocking_atts > 0 {
            protected_notes += 1;
            protected_attachments += blocking_atts;
            continue;
        }

        let mut item_stmt = conn
            .prepare("SELECT id, deleted_at FROM items WHERE note_id=?1 ORDER BY id ASC")?;
        let child_items: Vec<(String, Option<i64>)> = item_stmt
            .query_map(params![note.id], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (item_id, deleted_at) in child_items {
            if !deletable_item_ids.contains(&item_id) {
                protected_items += 1;
                if deleted_at.is_none() {
                    detach_active_items.push(item_id);
                } else {
                    detach_trashed_items.push(item_id);
                }
            }
        }
        deletable_notes.push(note);
    }

    let mut digest_input = format!("v1|purge_all={purge_all}\n");
    for n in &deletable_notes {
        digest_input.push_str(&format!("note:{}:{}:{}\n", n.id, n.version, n.deleted_at));
    }
    for i in &deletable_items {
        digest_input.push_str(&format!("item:{}:{}:{}\n", i.id, i.version, i.deleted_at));
    }
    for a in &deletable_attachments {
        digest_input.push_str(&format!(
            "attachment:{}:{}:{}\n",
            a.id, a.version, a.deleted_at
        ));
    }
    digest_input.push_str(&format!(
        "protected:{protected_notes}:{protected_items}:{protected_attachments}\n"
    ));
    let confirmation_digest = sha256_hex(digest_input.as_bytes());

    Ok(TrashPurgePlan {
        deletable_notes,
        deletable_items,
        deletable_attachments,
        detach_active_items,
        detach_trashed_items,
        protected_notes,
        protected_items,
        protected_attachments,
        confirmation_digest,
    })
}
