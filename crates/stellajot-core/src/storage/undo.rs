use rusqlite::{params, OptionalExtension};
use serde_json::Value;

use crate::error::{ApiError, Result};
use crate::storage::models::{
    Attachment, Draft, DomainEvent, DomainEventName, HistoryEntry, Item, Note, Proposal, UndoResult,
    UndoTarget,
};
use crate::storage::writer::{
    delete_search_doc, fetch_attachment, fetch_draft, fetch_item, fetch_note, fetch_proposal,
    sync_attachment_doc, sync_attachment_docs_for_note, sync_item_doc, sync_note_doc,
};
use crate::storage::Database;
use crate::util::now_ms;

impl Database {
    /// 按批次做带版本校验的逆向改动。先整体校验，再统一写入；
    /// 任一目标被后续手改（版本不等于 after_version）则整批拒绝，绝不覆盖。
    pub fn undo_batch(&self, batch_id: &str) -> Result<UndoResult> {
        let undo_batch_id = uuid::Uuid::new_v4().to_string();
        let operation_id = format!("undo:{batch_id}");
        let mut events: Vec<DomainEvent> = Vec::new();
        let restored = self.with_tx(|tx| {
            let mut stmt = tx.prepare(
                "SELECT operation_id,batch_id,actor,target_kind,target_id,before_version,after_version,delta_json,created_at
                 FROM history WHERE batch_id=?1 ORDER BY rowid",
            )?;
            let rows = stmt
                .query_map(params![batch_id], |row| {
                    Ok(HistoryEntry {
                        operation_id: row.get(0)?,
                        batch_id: row.get(1)?,
                        actor: row.get(2)?,
                        target_kind: row.get(3)?,
                        target_id: row.get(4)?,
                        before_version: row.get(5)?,
                        after_version: row.get(6)?,
                        delta_json: row.get(7)?,
                        created_at: row.get(8)?,
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            if rows.is_empty() {
                return Err(ApiError::not_found(format!("批次 {batch_id} 没有历史记录")));
            }

            // 第一遍：全部校验，避免部分写入。
            for row in &rows {
                let delta: Value = serde_json::from_str(&row.delta_json)?;
                let before = delta.get("before").cloned().unwrap_or(Value::Null);
                let after = delta.get("after").cloned().unwrap_or(Value::Null);
                match row.target_kind.as_str() {
                    "note" | "item" | "attachment" | "draft" => {
                        let is_auto_successor = row.target_kind == "item"
                            && delta
                                .get("autoRecurringSuccessor")
                                .and_then(Value::as_bool)
                                .unwrap_or(false);
                        let current = current_version(tx, &row.target_kind, &row.target_id)?;
                        let expected = row.after_version;
                        if is_auto_successor {
                            let item = fetch_item(tx, &row.target_id)?;
                            let untouched = item.as_ref().is_some_and(|it| {
                                Some(it.version) == expected
                                    && it.version == 1
                                    && it.deleted_at.is_none()
                                    && it.status == crate::storage::models::ItemStatus::Open
                                    && !it.previous_missed
                            });
                            let had_user_or_display_event: bool = tx.query_row(
                                "SELECT EXISTS(SELECT 1 FROM reminder_events WHERE item_id=?1 AND state IN ('displayed','dismissed','viewed','snoozed','completed'))",
                                params![row.target_id],
                                |r| r.get(0),
                            )?;
                            if !untouched || had_user_or_display_event {
                                return Err(ApiError::undo_conflict(
                                    "下一次事项已变化，无法撤销",
                                    current.unwrap_or(0),
                                ));
                            }
                        } else if current != expected {
                            return Err(ApiError::undo_conflict(
                                format!(
                                    "{} {} 在批次之后被修改，无法安全撤销",
                                    row.target_kind, row.target_id
                                ),
                                current.unwrap_or(0),
                            ));
                        }
                        let restorable_deleted_draft = row.target_kind == "draft"
                            && row.after_version.is_none()
                            && current.is_none();
                        if !before.is_null() && current.is_none() && !restorable_deleted_draft {
                            return Err(ApiError::undo_conflict(
                                format!(
                                    "{} {} 已被彻底删除，无法撤销",
                                    row.target_kind, row.target_id
                                ),
                                0,
                            ));
                        }
                        let _ = after;
                    }
                    "proposal" => {
                        let current = fetch_proposal(tx, &row.target_id)?;
                        let expected = after.get("status").and_then(Value::as_str);
                        if current.as_ref().map(|p| p.status.as_str()) != expected {
                            return Err(ApiError::undo_conflict(
                                format!("提案 {} 在批次之后被修改，无法安全撤销", row.target_id),
                                0,
                            ));
                        }
                    }
                    "job" => {
                        let current: Option<String> = tx
                            .query_row(
                                "SELECT state FROM jobs WHERE id=?1",
                                params![row.target_id],
                                |r| r.get(0),
                            )
                            .optional()?;
                        let expected = after.get("state").and_then(Value::as_str);
                        if current.as_deref() != expected {
                            return Err(ApiError::undo_conflict(
                                format!("作业 {} 在批次之后被修改，无法安全撤销", row.target_id),
                                0,
                            ));
                        }
                    }
                    "setting" => {
                        let current = current_setting(tx, &row.target_id)?;
                        let after_text = after.as_str().map(str::to_string);
                        if current != after_text {
                            return Err(ApiError::undo_conflict(
                                format!("设置 {} 在批次之后被修改，无法安全撤销", row.target_id),
                                0,
                            ));
                        }
                    }
                    other => {
                        return Err(ApiError::validation(format!(
                            "历史记录包含未知目标类型：{other}"
                        )))
                    }
                }
            }

            // 第二遍：写入逆向状态。
            // 优先级 0：先物理移除未改动的自动后继（释放 items_one_open_per_series 与发生键，不污染回收站），
            //           以及恢复“转存时被删除的草稿”（满足附件外键）。
            let mut targets = Vec::new();
            let mut ordered: Vec<&HistoryEntry> = rows.iter().collect();
            ordered.sort_by_key(|row| {
                let delta: Value = serde_json::from_str(&row.delta_json).unwrap_or(Value::Null);
                let before = delta.get("before").cloned().unwrap_or(Value::Null);
                let after = delta.get("after").cloned().unwrap_or(Value::Null);
                let is_auto_successor = row.target_kind == "item"
                    && delta
                        .get("autoRecurringSuccessor")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                if is_auto_successor
                    || (row.target_kind == "draft" && !before.is_null() && after.is_null())
                {
                    0
                } else {
                    1
                }
            });
            for row in ordered {
                let delta: Value = serde_json::from_str(&row.delta_json)?;
                let before = delta.get("before").cloned().unwrap_or(Value::Null);
                let after = delta.get("after").cloned().unwrap_or(Value::Null);
                let ts = now_ms();
                match row.target_kind.as_str() {
                    "note" => {
                        if before.is_null() {
                            // 撤销“新建”：软删除，并清理该新建笔记的标签与来源关联（若为整理起草的笔记，原便签立即解除“已整理至”指向）。
                            tx.execute(
                                "UPDATE notes SET deleted_at=?1, version=version+1, updated_at=?1 WHERE id=?2",
                                params![ts, row.target_id],
                            )?;
                            tx.execute(
                                "DELETE FROM note_tags WHERE note_id=?1",
                                params![row.target_id],
                            )?;
                            tx.execute(
                                "DELETE FROM note_sources WHERE note_id=?1",
                                params![row.target_id],
                            )?;
                            delete_search_doc(tx, "note", &row.target_id)?;
                            sync_attachment_docs_for_note(tx, &row.target_id)?;
                            let version: i64 = tx.query_row(
                                "SELECT version FROM notes WHERE id=?1",
                                params![row.target_id],
                                |r| r.get(0),
                            )?;
                            targets.push(UndoTarget {
                                target_kind: row.target_kind.clone(),
                                target_id: row.target_id.clone(),
                                version,
                            });
                            events.push(DomainEvent::new(
                                DomainEventName::Note,
                                &row.target_id,
                                version,
                            ));
                        } else {
                            let before_note: Note = serde_json::from_value(before.clone())?;
                            let current = fetch_note(tx, &row.target_id)?
                                .ok_or_else(|| ApiError::not_found("便签已不存在"))?;
                            let version = current.version + 1;
                            let tags_json = serde_json::to_string(&before_note.tags)?;
                            tx.execute(
                                "UPDATE notes SET title=?1,body=?2,day=?3,color=?4,local_only=?5,searchable=?6,version=?7,updated_at=?8,deleted_at=?9,completed_at=?11,pinned_to_library=?12,tags_json=?13,sort_order=?14 WHERE id=?10",
                                params![
                                    before_note.title,
                                    before_note.body,
                                    before_note.day,
                                    before_note.color,
                                    before_note.local_only as i64,
                                    before_note.searchable as i64,
                                    version,
                                    ts,
                                    before_note.deleted_at,
                                    row.target_id,
                                    before_note.completed_at,
                                    before_note.pinned_to_library as i64,
                                    tags_json,
                                    before_note.sort_order
                                ],
                            )?;
                            let restored_note = fetch_note(tx, &row.target_id)?.expect("便签必须存在");
                            crate::storage::writer::sync_note_tags(
                                tx,
                                &restored_note.id,
                                &restored_note.tags,
                                restored_note.deleted_at.is_some(),
                            )?;
                            sync_note_doc(tx, &restored_note)?;
                            sync_attachment_docs_for_note(tx, &row.target_id)?;
                            targets.push(UndoTarget {
                                target_kind: row.target_kind.clone(),
                                target_id: row.target_id.clone(),
                                version,
                            });
                            events.push(DomainEvent::new(
                                DomainEventName::Note,
                                &row.target_id,
                                version,
                            ));
                        }
                    }
                    "item" => {
                        let is_auto_successor = delta
                            .get("autoRecurringSuccessor")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        if before.is_null() && is_auto_successor {
                            // 未改动的自动重复后继：直接物理删除并清理其索引和未展示事件，不污染回收站与发生键。
                            tx.execute(
                                "DELETE FROM reminder_events WHERE item_id=?1",
                                params![row.target_id],
                            )?;
                            delete_search_doc(tx, "item", &row.target_id)?;
                            tx.execute("DELETE FROM items WHERE id=?1", params![row.target_id])?;
                            targets.push(UndoTarget {
                                target_kind: row.target_kind.clone(),
                                target_id: row.target_id.clone(),
                                version: 0,
                            });
                            events.push(DomainEvent::new(
                                DomainEventName::Item,
                                &row.target_id,
                                0,
                            ));
                        } else if before.is_null() {
                            tx.execute(
                                "UPDATE items SET deleted_at=?1, version=version+1, updated_at=?1 WHERE id=?2",
                                params![ts, row.target_id],
                            )?;
                            delete_search_doc(tx, "item", &row.target_id)?;
                            let version: i64 = tx.query_row(
                                "SELECT version FROM items WHERE id=?1",
                                params![row.target_id],
                                |r| r.get(0),
                            )?;
                            targets.push(UndoTarget {
                                target_kind: row.target_kind.clone(),
                                target_id: row.target_id.clone(),
                                version,
                            });
                            events.push(DomainEvent::new(
                                DomainEventName::Item,
                                &row.target_id,
                                version,
                            ));
                        } else {
                            let before_item: Item = serde_json::from_value(before.clone())?;
                            let current = fetch_item(tx, &row.target_id)?
                                .ok_or_else(|| ApiError::not_found("待办已不存在"))?;
                            let version = current.version + 1;
                            let repeat_rule_json = before_item
                                .repeat_rule
                                .as_ref()
                                .map(serde_json::to_string)
                                .transpose()?;
                            tx.execute(
                                "UPDATE items SET note_id=?1,kind=?2,title=?3,original_day=?4,plan_day=?5,starts_at=?6,ends_at=?7,due_day=?8,due_at=?9,remind_at=?10,tz=?11,status=?12,completed_at=?13,manual_defers=?14,series_id=?15,occurrence_key=?16,local_only=?17,searchable=?18,version=?19,updated_at=?20,deleted_at=?21,repeat_rule=?23,previous_missed=?24,urgent=?25 WHERE id=?22",
                                params![
                                    before_item.note_id,
                                    before_item.kind,
                                    before_item.title,
                                    before_item.original_day,
                                    before_item.plan_day,
                                    before_item.starts_at,
                                    before_item.ends_at,
                                    before_item.due_day,
                                    before_item.due_at,
                                    before_item.remind_at,
                                    before_item.tz,
                                    before_item.status,
                                    before_item.completed_at,
                                    before_item.manual_defers,
                                    before_item.series_id,
                                    before_item.occurrence_key,
                                    before_item.local_only as i64,
                                    before_item.searchable as i64,
                                    version,
                                    ts,
                                    before_item.deleted_at,
                                    row.target_id,
                                    repeat_rule_json,
                                    before_item.previous_missed as i64,
                                    before_item.urgent as i64
                                ],
                            )?;
                            let restored_item = fetch_item(tx, &row.target_id)?.expect("待办必须存在");
                            sync_item_doc(tx, &restored_item)?;
                            targets.push(UndoTarget {
                                target_kind: row.target_kind.clone(),
                                target_id: row.target_id.clone(),
                                version,
                            });
                            events.push(DomainEvent::new(
                                DomainEventName::Item,
                                &row.target_id,
                                version,
                            ));
                        }
                    }
                    "attachment" => {
                        if before.is_null() {
                            tx.execute(
                                "UPDATE attachments SET deleted_at=?1, version=version+1 WHERE id=?2",
                                params![ts, row.target_id],
                            )?;
                            delete_search_doc(tx, "attachment", &row.target_id)?;
                            let version: i64 = tx.query_row(
                                "SELECT version FROM attachments WHERE id=?1",
                                params![row.target_id],
                                |r| r.get(0),
                            )?;
                            targets.push(UndoTarget {
                                target_kind: row.target_kind.clone(),
                                target_id: row.target_id.clone(),
                                version,
                            });
                        } else {
                            let before_attachment: Attachment = serde_json::from_value(before.clone())?;
                            let current = fetch_attachment(tx, &row.target_id)?
                                .ok_or_else(|| ApiError::not_found("附件已不存在"))?;
                            let version = current.version + 1;
                            // 保护规则（§2.2）：撤销操作不得静默解除已生效的 OCR 外发限制。
                            let keep_blocked =
                                current.ocr_external_blocked || before_attachment.ocr_external_blocked;
                            tx.execute(
                                "UPDATE attachments SET note_id=?1,draft_id=?2,rel_path=?3,digest=?4,ocr_status=?5,ocr_raw=?6,ocr_edited=?7,lines_json=?8,model_version=?9,version=?10,deleted_at=?11,annotated_rel_path=?12,annotations_json=?13,annotation_digest=?14,ocr_external_blocked=?15 WHERE id=?16",
                                params![
                                    before_attachment.note_id,
                                    before_attachment.draft_id,
                                    before_attachment.rel_path,
                                    before_attachment.digest,
                                    before_attachment.ocr_status,
                                    before_attachment.ocr_raw,
                                    before_attachment.ocr_edited,
                                    before_attachment.lines_json,
                                    before_attachment.model_version,
                                    version,
                                    before_attachment.deleted_at,
                                    before_attachment.annotated_rel_path,
                                    before_attachment.annotations_json,
                                    before_attachment.annotation_digest,
                                    keep_blocked as i64,
                                    row.target_id
                                ],
                            )?;
                            let restored_attachment =
                                fetch_attachment(tx, &row.target_id)?.expect("附件必须存在");
                            sync_attachment_doc(tx, &restored_attachment)?;
                            targets.push(UndoTarget {
                                target_kind: row.target_kind.clone(),
                                target_id: row.target_id.clone(),
                                version,
                            });
                            events.push(DomainEvent::new(
                                DomainEventName::Ocr,
                                &row.target_id,
                                version,
                            ));
                        }
                    }
                    "draft" => {
                        if before.is_null() {
                            tx.execute(
                                "DELETE FROM drafts WHERE id=?1",
                                params![row.target_id],
                            )?;
                            targets.push(UndoTarget {
                                target_kind: row.target_kind.clone(),
                                target_id: row.target_id.clone(),
                                version: 0,
                            });
                        } else {
                            let before_draft: Draft = serde_json::from_value(before.clone())?;
                            let version = match fetch_draft(tx, &row.target_id)? {
                                Some(current) => {
                                    let version = current.version + 1;
                                    tx.execute(
                                        "UPDATE drafts SET body=?1,context_json=?2,local_only=?3,version=?4,updated_at=?5 WHERE id=?6",
                                        params![
                                            before_draft.body,
                                            before_draft.context_json,
                                            before_draft.local_only as i64,
                                            version,
                                            ts,
                                            row.target_id
                                        ],
                                    )?;
                                    version
                                }
                                None => {
                                    // 撤销“草稿转存”：恢复草稿；若同 owner_key 已被新输入占用，
                                    // 改名退回草稿箱，绝不覆盖用户已开始的新草稿。
                                    let mut owner_key = before_draft.owner_key.clone();
                                    let occupied: Option<String> = tx
                                        .query_row(
                                            "SELECT id FROM drafts WHERE owner_key=?1",
                                            params![owner_key],
                                            |row| row.get(0),
                                        )
                                        .optional()?;
                                    if occupied.is_some() {
                                        let short = uuid::Uuid::new_v4().to_string();
                                        owner_key = format!("recovered:{}:{}", owner_key, &short[..8]);
                                    }
                                    let version = before_draft.version + 1;
                                    tx.execute(
                                        "INSERT INTO drafts(id,owner_key,body,context_json,local_only,version,updated_at)
                                         VALUES(?1,?2,?3,?4,?5,?6,?7)",
                                        params![
                                            before_draft.id,
                                            owner_key,
                                            before_draft.body,
                                            before_draft.context_json,
                                            before_draft.local_only as i64,
                                            version,
                                            ts
                                        ],
                                    )?;
                                    version
                                }
                            };
                            targets.push(UndoTarget {
                                target_kind: row.target_kind.clone(),
                                target_id: row.target_id.clone(),
                                version,
                            });
                        }
                    }
                    "proposal" => {
                        if before.is_null() {
                            tx.execute(
                                "DELETE FROM proposals WHERE id=?1",
                                params![row.target_id],
                            )?;
                            targets.push(UndoTarget {
                                target_kind: row.target_kind.clone(),
                                target_id: row.target_id.clone(),
                                version: 0,
                            });
                        } else {
                            let before_proposal: Proposal = serde_json::from_value(before.clone())?;
                            tx.execute(
                                "UPDATE proposals SET status=?1 WHERE id=?2",
                                params![before_proposal.status, row.target_id],
                            )?;
                            targets.push(UndoTarget {
                                target_kind: row.target_kind.clone(),
                                target_id: row.target_id.clone(),
                                version: 0,
                            });
                            events.push(DomainEvent::new(
                                DomainEventName::Proposal,
                                &row.target_id,
                                0,
                            ));
                        }
                    }
                    "job" => {
                        if before.is_null() {
                            tx.execute("DELETE FROM jobs WHERE id=?1", params![row.target_id])?;
                        } else {
                            let before_job: crate::storage::models::Job = serde_json::from_value(before.clone())?;
                            tx.execute(
                                "UPDATE jobs SET state=?1,attempts=?2,error_code=?3,updated_at=?4 WHERE id=?5",
                                params![
                                    before_job.state,
                                    before_job.attempts,
                                    before_job.error_code,
                                    ts,
                                    row.target_id
                                ],
                            )?;
                        }
                        targets.push(UndoTarget {
                            target_kind: row.target_kind.clone(),
                            target_id: row.target_id.clone(),
                            version: 0,
                        });
                    }
                    "setting" => {
                        if before.is_null() {
                            tx.execute("DELETE FROM settings WHERE key=?1", params![row.target_id])?;
                        } else {
                            tx.execute(
                                "INSERT INTO settings(key,value_json) VALUES(?1,?2)
                                 ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
                                params![row.target_id, serde_json::to_string(&before)?],
                            )?;
                        }
                        targets.push(UndoTarget {
                            target_kind: row.target_kind.clone(),
                            target_id: row.target_id.clone(),
                            version: 0,
                        });
                    }
                    other => {
                        return Err(ApiError::validation(format!(
                            "历史记录包含未知目标类型：{other}"
                        )))
                    }
                }
                let _ = after;
                // 撤销本身也写入历史，便于再次审计。
                let delta = serde_json::json!({
                    "undoOf": batch_id,
                    "before": after,
                    "after": before,
                });
                tx.execute(
                    "INSERT OR REPLACE INTO history(operation_id,batch_id,actor,target_kind,target_id,before_version,after_version,delta_json,created_at)
                     VALUES(?1,?2,'undo',?3,?4,?5,?6,?7,?8)",
                    params![
                        operation_id,
                        undo_batch_id,
                        row.target_kind,
                        row.target_id,
                        row.after_version,
                        row.before_version,
                        serde_json::to_string(&delta)?,
                        ts
                    ],
                )?;
            }
            Ok(UndoResult {
                source_batch_id: batch_id.to_string(),
                undo_batch_id,
                restored: targets,
            })
        })?;
        self.emit_all(events);
        Ok(restored)
    }
}

fn current_version(
    tx: &rusqlite::Transaction<'_>,
    kind: &str,
    id: &str,
) -> Result<Option<i64>> {
    let sql = match kind {
        "note" => "SELECT version FROM notes WHERE id=?1",
        "item" => "SELECT version FROM items WHERE id=?1",
        "attachment" => "SELECT version FROM attachments WHERE id=?1",
        "draft" => "SELECT version FROM drafts WHERE id=?1",
        "proposal" => "SELECT COALESCE(base_version,0) FROM proposals WHERE id=?1",
        "job" => "SELECT COALESCE(attempts,0) FROM jobs WHERE id=?1",
        _ => return Ok(None),
    };
    let value: Option<i64> = tx
        .query_row(sql, params![id], |row| row.get(0))
        .optional()?;
    Ok(value)
}

fn current_setting(tx: &rusqlite::Transaction<'_>, key: &str) -> Result<Option<String>> {
    let value: Option<String> = tx
        .query_row(
            "SELECT value_json FROM settings WHERE key=?1",
            params![key],
            |row| row.get(0),
        )
        .optional()?;
    Ok(value)
}
