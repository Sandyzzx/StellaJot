//! 统一跨平台 JSON 命令分发器（供 HarmonyOS N-API 与无头客户端零胶水复用）。
//!
//! 接收与前端 `src/ipc/client.ts` 完全一致的命令名与 camelCase JSON 参数，返回序列化后的 JSON 字符串。

use std::path::Path;

use serde::{de::DeserializeOwned, Serialize};
use serde_json::{json, Value};

use crate::context::CoreContext;
use crate::error::{ApiError, Result};
use crate::storage::attachments::AttachmentStore;
use crate::storage::models::{
    AttachmentOwnerInput, CreateItemInput, CreateNoteInput, ItemFilter, NotePatch, OcrPayload,
    SaveDraftInput, SearchQuery,
};
use crate::storage::Database;
use crate::util::now_ms;
use crate::vault::VaultQuickAttachmentInput;

fn ok_json<T: Serialize>(value: &T) -> Result<String> {
    Ok(serde_json::to_string(value)?)
}

fn parse_args(args_json: &str) -> Result<Value> {
    let trimmed = args_json.trim();
    if trimmed.is_empty() {
        return Ok(Value::Object(serde_json::Map::new()));
    }
    let val: Value = serde_json::from_str(trimmed)
        .map_err(|e| ApiError::validation(format!("命令参数不是有效 JSON：{e}")))?;
    if !val.is_object() {
        return Err(ApiError::validation("命令参数必须为 JSON 对象"));
    }
    Ok(val)
}

fn req_str<'a>(args: &'a Value, key: &str) -> Result<&'a str> {
    args.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::validation(format!("缺少字符串参数：{key}")))
}

fn opt_str<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

fn req_i64(args: &Value, key: &str) -> Result<i64> {
    args.get(key)
        .and_then(Value::as_i64)
        .ok_or_else(|| ApiError::validation(format!("缺少整数参数：{key}")))
}

fn opt_i64(args: &Value, key: &str) -> Option<i64> {
    args.get(key).and_then(Value::as_i64)
}

fn req_bool(args: &Value, key: &str) -> Result<bool> {
    args.get(key)
        .and_then(Value::as_bool)
        .ok_or_else(|| ApiError::validation(format!("缺少布尔参数：{key}")))
}

fn opt_bool(args: &Value, key: &str) -> Option<bool> {
    args.get(key).and_then(Value::as_bool)
}

fn req_typed<T: DeserializeOwned>(args: &Value, key: &str) -> Result<T> {
    let v = args
        .get(key)
        .ok_or_else(|| ApiError::validation(format!("缺少参数：{key}")))?;
    serde_json::from_value(v.clone())
        .map_err(|e| ApiError::validation(format!("参数 {key} 格式错误：{e}")))
}

fn opt_typed<T: DeserializeOwned>(args: &Value, key: &str) -> Result<Option<T>> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => serde_json::from_value(v.clone())
            .map(Some)
            .map_err(|e| ApiError::validation(format!("参数 {key} 格式错误：{e}"))),
    }
}

/// 统一执行纯领域核心命令（覆盖全部 A 类 110+ 条命令及鸿蒙外部 OCR/音频扩展命令）。
pub fn dispatch_json(ctx: &CoreContext, cmd: &str, args_json: &str) -> Result<String> {
    let args = parse_args(args_json)?;
    let db = &ctx.db;
    let vault = &ctx.vault;
    let memory = &ctx.memory;

    match cmd {
        // ---------------------------------------------------------------- 基础与设置
        "data_location" => ok_json(&db.data_dir().to_string_lossy().to_string()),
        "get_bootstrap" => ok_json(&db.bootstrap()?),
        "get_settings" => ok_json(&db.get_settings()?),
        "set_setting" => {
            let op = req_str(&args, "operationId")?;
            let key = req_str(&args, "key")?;
            let val = req_str(&args, "valueJson")?;
            let entry = db.set_setting(op, key, val)?;
            ok_json(&entry)
        }
        "reconcile_on_startup" => ok_json(&db.reconcile_on_startup()?),
        "get_external_content_revision" => ok_json(&db.get_external_content_revision()?),

        // ---------------------------------------------------------------- 便签
        "create_note" => {
            let op = req_str(&args, "operationId")?;
            let input: CreateNoteInput = req_typed(&args, "input")?;
            let note = db.create_note(op, input)?;
            ctx.sink().on_reminder_dirty();
            ok_json(&note)
        }
        "get_note" => ok_json(&db.get_note(req_str(&args, "id")?)?),
        "list_notes" => {
            let limit = opt_i64(&args, "limit").unwrap_or(50);
            let offset = opt_i64(&args, "offset").unwrap_or(0);
            let include_legacy = opt_bool(&args, "includeLegacy").unwrap_or(false);
            let list = if include_legacy {
                db.list_notes_with_legacy(limit, offset)?
            } else {
                db.list_notes(limit, offset)?
            };
            ok_json(&list)
        }
        "list_day_notes" => ok_json(&db.day_notes(req_str(&args, "day")?)?),
        "list_library_notes" => {
            let tag = opt_str(&args, "tag");
            let only_pinned = opt_bool(&args, "onlyPinned").unwrap_or(false);
            let kind = opt_str(&args, "kind").or(if only_pinned { Some("note") } else { Some("all") });
            let tagged_only = opt_bool(&args, "taggedOnly").unwrap_or(false);
            let limit = opt_i64(&args, "limit").unwrap_or(100);
            let offset = opt_i64(&args, "offset").unwrap_or(0);
            ok_json(&db.list_library_notes_filtered(tag, kind, tagged_only, limit, offset)?)
        }
        "list_tags" => ok_json(&db.list_tags()?),
        "list_note_sources" => ok_json(&db.list_note_sources(req_str(&args, "noteId")?)?),
        "list_derived_notes" => ok_json(&db.list_derived_notes(opt_str(&args, "sourceNoteId"))?),
        "draft_note_from_selection" => {
            let op = req_str(&args, "operationId")?;
            let source_ids: Vec<String> = req_typed(&args, "sourceNoteIds")?;
            let title = opt_str(&args, "title");
            ok_json(&db.draft_note_from_selection(op, &source_ids, title)?)
        }
        "reorder_notes" => {
            let op = req_str(&args, "operationId")?;
            let ordered_ids: Vec<String> = req_typed(&args, "orderedIds")?;
            ok_json(&db.reorder_notes(op, &ordered_ids)?)
        }
        "delete_tags" => {
            let op = req_str(&args, "operationId")?;
            let tags: Vec<String> = req_typed(&args, "tags")?;
            ok_json(&db.delete_tags(op, &tags)?)
        }
        "rename_tag" => {
            let op = req_str(&args, "operationId")?;
            let old_tag = req_str(&args, "oldTag")?;
            let new_tag = req_str(&args, "newTag")?;
            ok_json(&db.rename_tag(op, old_tag, new_tag)?)
        }
        "update_note" => {
            let op = req_str(&args, "operationId")?;
            let id = req_str(&args, "id")?;
            let base = req_i64(&args, "baseVersion")?;
            let patch: NotePatch = req_typed(&args, "patch")?;
            ok_json(&db.update_note(op, id, base, patch)?)
        }
        "delete_note" => {
            db.delete_note(
                req_str(&args, "operationId")?,
                req_str(&args, "id")?,
                req_i64(&args, "baseVersion")?,
            )?;
            ok_json(&Value::Null)
        }
        "export_today" => ok_json(&db.export_today(now_ms())?),
        "export_day" => ok_json(&db.export_day(req_str(&args, "day")?, now_ms())?),

        // ---------------------------------------------------------------- 待办 / 固定事件 / 重复提醒
        "create_item" => {
            let op = req_str(&args, "operationId")?;
            let input: CreateItemInput = req_typed(&args, "input")?;
            let item = db.create_item(op, input)?;
            ctx.sink().on_reminder_dirty();
            ok_json(&item)
        }
        "get_item" => ok_json(&db.get_item(req_str(&args, "id")?)?),
        "list_items" => {
            let filter: ItemFilter = opt_typed(&args, "filter")?.unwrap_or_default();
            ok_json(&db.list_items(filter)?)
        }
        "update_item" => {
            let item = db.update_item(
                req_str(&args, "operationId")?,
                req_str(&args, "id")?,
                req_i64(&args, "baseVersion")?,
                req_typed(&args, "patch")?,
            )?;
            ctx.sink().on_reminder_dirty();
            ok_json(&item)
        }
        "complete_item" => {
            let item = db.complete_item(
                req_str(&args, "operationId")?,
                req_str(&args, "id")?,
                req_i64(&args, "baseVersion")?,
            )?;
            ctx.sink().on_reminder_dirty();
            ok_json(&item)
        }
        "defer_item" => {
            let item = db.defer_item(
                req_str(&args, "operationId")?,
                req_str(&args, "id")?,
                req_i64(&args, "baseVersion")?,
                req_str(&args, "newPlanDay")?,
            )?;
            ctx.sink().on_reminder_dirty();
            ok_json(&item)
        }
        "delete_item" => {
            db.delete_item(
                req_str(&args, "operationId")?,
                req_str(&args, "id")?,
                req_i64(&args, "baseVersion")?,
            )?;
            ctx.sink().on_reminder_dirty();
            ok_json(&Value::Null)
        }
        "query_today_view" => {
            let now = opt_i64(&args, "nowMs");
            let tz = opt_str(&args, "tz");
            let rollover = opt_i64(&args, "rolloverHour").map(|h| h as u32);
            let carry = opt_bool(&args, "carryOverEnabled");
            ok_json(&db.query_today_view(now, tz, rollover, carry)?)
        }
        "list_marked_days" => ok_json(&db.list_marked_days(
            req_str(&args, "fromDay")?,
            req_str(&args, "toDay")?,
            opt_i64(&args, "nowMs"),
            opt_str(&args, "tz"),
        )?),
        "parse_time" => {
            let text = req_str(&args, "text")?;
            let reference_ms = opt_i64(&args, "referenceMs");
            let tz_name = opt_str(&args, "tz")
                .map(str::to_string)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| {
                    db.get_setting_json("app.tz")
                        .ok()
                        .flatten()
                        .and_then(|v| v.as_str().map(str::to_string))
                        .unwrap_or_else(|| crate::util::DEFAULT_TZ.to_string())
                });
            ok_json(&crate::schedule::parser::parse_time_text(
                text,
                reference_ms,
                Some(&tz_name),
            )?)
        }
        "snooze_reminder" => {
            let item = crate::scheduler::snooze_reminder(
                db,
                req_str(&args, "operationId")?,
                req_str(&args, "itemId")?,
                req_i64(&args, "baseVersion")?,
                req_i64(&args, "minutes")?,
            )?;
            ctx.sink().on_reminder_dirty();
            ok_json(&item)
        }
        "check_due_reminders" => ok_json(&crate::scheduler::check_due_reminders(db, now_ms())?),
        "reminder_pending" => ok_json(&crate::scheduler::pending_reminders(db, now_ms())?),
        "reminder_active" => {
            let keys: Vec<String> = req_typed(&args, "keys")?;
            ok_json(&crate::scheduler::active_reminder_views(db, &keys, now_ms())?)
        }
        "reminder_unhandled" => ok_json(&crate::scheduler::unhandled_reminders(db, now_ms())?),
        "reminder_ack_display" => {
            let keys: Vec<String> = req_typed(&args, "keys")?;
            let views = crate::scheduler::ack_reminders_display(db, &keys, now_ms())?;
            ctx.sink().on_reminder_dirty();
            ok_json(&views)
        }
        "reminder_resolve" => {
            let ok = crate::scheduler::resolve_reminder_event(
                db,
                req_str(&args, "key")?,
                req_str(&args, "resolution")?,
            )?;
            ctx.sink().on_reminder_dirty();
            ok_json(&ok)
        }
        "skip_recurring_occurrence" => {
            let item = db.skip_recurring_occurrence(
                req_str(&args, "operationId")?,
                req_str(&args, "id")?,
                req_i64(&args, "baseVersion")?,
                opt_str(&args, "expectedOccurrenceKey"),
            )?;
            ctx.sink().on_reminder_dirty();
            ok_json(&item)
        }
        "stop_recurring_series" => {
            let item = db.stop_recurring_series(
                req_str(&args, "operationId")?,
                req_str(&args, "id")?,
                req_i64(&args, "baseVersion")?,
                opt_str(&args, "expectedOccurrenceKey"),
            )?;
            ctx.sink().on_reminder_dirty();
            ok_json(&item)
        }
        "preview_recurring_series" => {
            ok_json(&db.preview_recurring_series(req_str(&args, "itemId")?)?)
        }
        "delete_recurring_item" => {
            let res = db.delete_recurring_item(
                req_str(&args, "operationId")?,
                req_str(&args, "id")?,
                req_i64(&args, "baseVersion")?,
                req_str(&args, "scope")?,
                opt_str(&args, "expectedOccurrenceKey"),
            )?;
            ctx.sink().on_reminder_dirty();
            ok_json(&res)
        }

        // ---------------------------------------------------------------- 草稿与附件（含 Schema v13 音频 + 外部 OCR）
        "save_draft" => ok_json(&db.save_draft(
            req_str(&args, "operationId")?,
            req_typed::<SaveDraftInput>(&args, "input")?,
        )?),
        "get_draft" => ok_json(&db.get_draft(req_str(&args, "ownerKey")?)?),
        "list_drafts" => ok_json(&db.list_drafts()?),
        "delete_draft" => {
            db.delete_draft(
                req_str(&args, "operationId")?,
                req_str(&args, "draftId")?,
                req_i64(&args, "baseVersion")?,
            )?;
            ok_json(&Value::Null)
        }
        "commit_draft_to_note" => ok_json(&db.commit_draft_to_note(
            req_str(&args, "operationId")?,
            req_str(&args, "draftId")?,
            req_i64(&args, "baseVersion")?,
            req_typed::<CreateNoteInput>(&args, "input")?,
        )?),
        "commit_draft_to_note_update" => ok_json(&db.commit_draft_to_note_update(
            req_str(&args, "operationId")?,
            req_str(&args, "draftId")?,
            req_i64(&args, "draftBaseVersion")?,
            req_str(&args, "noteId")?,
            req_i64(&args, "noteBaseVersion")?,
            req_typed::<NotePatch>(&args, "patch")?,
        )?),
        "add_attachment" => {
            let store = AttachmentStore::new(db.data_dir())?;
            let att = store.add_from_path(
                db,
                req_str(&args, "operationId")?,
                req_typed::<AttachmentOwnerInput>(&args, "owner")?,
                req_str(&args, "sourcePath")?,
            )?;
            if att.ocr_status == "queued" {
                ctx.sink().on_ocr_queued();
            }
            ok_json(&att)
        }
        "add_attachment_bytes" => {
            let store = AttachmentStore::new(db.data_dir())?;
            let att = store.add_from_base64(
                db,
                req_str(&args, "operationId")?,
                req_typed::<AttachmentOwnerInput>(&args, "owner")?,
                req_str(&args, "fileName")?,
                req_str(&args, "base64Data")?,
            )?;
            if att.ocr_status == "queued" {
                ctx.sink().on_ocr_queued();
            }
            ok_json(&att)
        }
        "set_attachment_audio_meta" => {
            let att = db.set_attachment_audio_meta(
                req_str(&args, "attachmentId")?,
                opt_i64(&args, "durationMs"),
                opt_str(&args, "transcriptRaw"),
            )?;
            ok_json(&att)
        }
        "list_attachments" => ok_json(&db.list_attachments(
            opt_str(&args, "noteId"),
            opt_str(&args, "draftId"),
        )?),
        "read_attachment_preview" => ok_json(&db.read_attachment_preview_with_options(
            req_str(&args, "attachmentId")?,
            opt_bool(&args, "preferOriginal").unwrap_or(false),
        )?),
        "save_attachment_annotation" => ok_json(&db.save_attachment_annotation(
            req_str(&args, "operationId")?,
            req_str(&args, "attachmentId")?,
            req_i64(&args, "baseVersion")?,
            req_str(&args, "pngBase64")?,
            req_str(&args, "annotationsJson")?,
            req_bool(&args, "hasRedaction")?,
        )?),
        "clear_attachment_annotation" => ok_json(&db.clear_attachment_annotation(
            req_str(&args, "operationId")?,
            req_str(&args, "attachmentId")?,
            req_i64(&args, "baseVersion")?,
        )?),
        "set_attachment_ocr_external_blocked" => {
            ok_json(&db.set_attachment_ocr_external_blocked(
                req_str(&args, "operationId")?,
                req_str(&args, "attachmentId")?,
                req_i64(&args, "baseVersion")?,
                req_bool(&args, "blocked")?,
            )?)
        }
        "update_ocr_text" => ok_json(&db.update_ocr_text(
            req_str(&args, "operationId")?,
            req_str(&args, "attachmentId")?,
            req_i64(&args, "baseVersion")?,
            req_str(&args, "edited")?,
        )?),
        "delete_attachment" => {
            db.delete_attachment(
                req_str(&args, "operationId")?,
                req_str(&args, "attachmentId")?,
                req_i64(&args, "baseVersion")?,
            )?;
            ok_json(&Value::Null)
        }
        "trigger_ocr" => {
            let job = db.trigger_ocr(
                req_str(&args, "operationId")?,
                req_str(&args, "attachmentId")?,
            )?;
            ctx.sink().on_ocr_queued();
            ok_json(&job)
        }
        // 鸿蒙 Core Vision Kit 外部离线 OCR 消费辅助命令
        "claim_queued_ocr_tasks" => {
            let max_jobs = opt_i64(&args, "maxJobs").unwrap_or(8).clamp(1, 32);
            let store = AttachmentStore::new(db.data_dir())?;
            let tasks = db.with_conn(|conn| {
                let mut stmt = conn.prepare(
                    "SELECT id, version, rel_path FROM attachments
                     WHERE deleted_at IS NULL AND media_kind = 'image' AND ocr_status = 'queued'
                     ORDER BY created_at ASC LIMIT ?1",
                )?;
                let rows = stmt.query_map(rusqlite::params![max_jobs], |row| {
                    let id: String = row.get(0)?;
                    let version: i64 = row.get(1)?;
                    let rel_path: String = row.get(2)?;
                    Ok(json!({
                        "attachmentId": id,
                        "version": version,
                        "absolutePath": store.absolute(&rel_path).to_string_lossy().to_string(),
                    }))
                })?;
                Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
            })?;
            ok_json(&tasks)
        }
        "apply_external_ocr_result" => {
            let attachment_id = req_str(&args, "attachmentId")?;
            let base_version = req_i64(&args, "baseVersion")?;
            let raw_text = req_str(&args, "rawText")?;
            let model_version = opt_str(&args, "modelVersion").unwrap_or("harmonyos-core-vision-kit");
            let status = if raw_text.trim().is_empty() {
                "empty"
            } else {
                "done"
            };
            let digest: String = db.with_conn(|conn| {
                conn.query_row(
                    "SELECT digest FROM attachments WHERE id = ?1",
                    rusqlite::params![attachment_id],
                    |row| row.get(0),
                )
                .map_err(ApiError::from)
            })?;
            let op_id = format!("ohos-ocr-{attachment_id}-v{base_version}");
            let outcome = db.apply_ocr_result(
                &op_id,
                attachment_id,
                base_version,
                &digest,
                OcrPayload {
                    text: raw_text.to_string(),
                    lines_json: "[]".to_string(),
                    model_version: model_version.to_string(),
                    status: status.to_string(),
                },
            )?;
            ok_json(&outcome)
        }
        "mark_external_ocr_failed" => {
            let attachment_id = req_str(&args, "attachmentId")?;
            let base_version = req_i64(&args, "baseVersion")?;
            db.with_tx(|tx| {
                tx.execute(
                    "UPDATE attachments SET ocr_status = 'failed', version = version + 1
                     WHERE id = ?1 AND version = ?2 AND deleted_at IS NULL",
                    rusqlite::params![attachment_id, base_version],
                )?;
                Ok(())
            })?;
            ok_json(&json!({ "applied": true }))
        }

        // ---------------------------------------------------------------- 搜索与本地记忆增强
        "search" => {
            let query: SearchQuery = req_typed(&args, "query")?;
            if let Some((query_vec, model_id)) = memory.embed_query_for_search(db, &query.text) {
                if let Ok(response) = db.search_hybrid(&query, Some(&query_vec), Some(&model_id)) {
                    return ok_json(&response);
                }
            }
            ok_json(&db.search(&query)?)
        }
        "rebuild_search_index" => ok_json(&db.rebuild_search_index()?),
        "get_memory_status" => ok_json(&memory.status(db)?),
        "set_memory_enabled" => ok_json(&memory.set_enabled(
            db,
            req_str(&args, "operationId")?,
            req_bool(&args, "enabled")?,
        )?),
        "import_memory_pack" => ok_json(&memory.import_pack(db, req_str(&args, "sourcePath")?)?),
        "download_memory_pack" => ok_json(&memory.download_pack(db, opt_str(&args, "mirror"))?),
        "uninstall_memory_pack" => {
            ok_json(&memory.uninstall_pack(db, req_str(&args, "operationId")?)?)
        }
        "rebuild_memory_index" => ok_json(&memory.rebuild_index(db)?),
        "unload_memory_model" => ok_json(&memory.unload()),
        "get_related_records" => ok_json(&crate::memory::related::get_related_records(
            db,
            memory,
            req_str(&args, "sourceKind")?,
            req_str(&args, "sourceId")?,
            opt_i64(&args, "limit"),
        )?),
        "get_input_related_hints" => ok_json(&crate::memory::related::get_input_related_hints(
            db,
            memory,
            req_str(&args, "text")?,
            opt_str(&args, "excludeNoteId"),
            opt_i64(&args, "limit"),
        )?),
        "dismiss_related_record" => ok_json(&crate::memory::related::dismiss_related_record(
            db,
            req_str(&args, "operationId")?,
            req_str(&args, "sourceKind")?,
            req_str(&args, "sourceId")?,
            req_str(&args, "targetKind")?,
            req_str(&args, "targetId")?,
        )?),
        "restore_related_record" => ok_json(&crate::memory::related::restore_related_record(
            db,
            req_str(&args, "operationId")?,
            req_str(&args, "sourceKind")?,
            req_str(&args, "sourceId")?,
            req_str(&args, "targetKind")?,
            req_str(&args, "targetId")?,
        )?),
        "list_memory_clusters" => ok_json(&crate::memory::cluster::list_memory_clusters(
            db,
            memory,
            opt_i64(&args, "limit"),
        )?),
        "update_memory_cluster" => ok_json(&crate::memory::cluster::update_memory_cluster(
            db,
            req_str(&args, "operationId")?,
            req_str(&args, "clusterKey")?,
            opt_str(&args, "customTitle").map(str::to_string),
            opt_bool(&args, "muted"),
        )?),

        // ---------------------------------------------------------------- 撤销与回收站
        "get_batch_for_operation" => {
            ok_json(&db.batch_id_for_operation(req_str(&args, "operationId")?)?)
        }
        "undo_batch" => ok_json(&db.undo_batch(req_str(&args, "batchId")?)?),
        "list_trash" => ok_json(&db.list_trash(opt_i64(&args, "limit").unwrap_or(100))?),
        "list_trash_page" => ok_json(&db.list_trash_page(
            opt_i64(&args, "limit").unwrap_or(100),
            opt_str(&args, "cursor"),
        )?),
        "preview_purge_trash" => {
            ok_json(&db.preview_purge_trash(opt_bool(&args, "purgeAll").unwrap_or(false))?)
        }
        "restore_from_trash" => {
            db.restore_from_trash(
                req_str(&args, "operationId")?,
                req_str(&args, "targetKind")?,
                req_str(&args, "targetId")?,
            )?;
            ok_json(&Value::Null)
        }
        "purge_trash_entry" => ok_json(&db.purge_trash_entry(
            req_str(&args, "operationId")?,
            req_str(&args, "targetKind")?,
            req_str(&args, "targetId")?,
            req_i64(&args, "expectedDeletedAt")?,
        )?),
        "purge_trash" => {
            let digest = opt_str(&args, "confirmationDigest")
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .ok_or_else(|| {
                    ApiError::validation("缺少回收站清理确认标识，请先预览并刷新确认范围后再操作。")
                })?;
            ok_json(&db.purge_trash_with_digest(
                req_str(&args, "operationId")?,
                opt_bool(&args, "purgeAll").unwrap_or(false),
                Some(digest),
            )?)
        }

        // ---------------------------------------------------------------- 备份 / 恢复 / 导出 / 窗口状态
        "create_backup" => {
            let root = opt_str(&args, "backupRoot")
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(Path::new);
            ok_json(&db.create_backup(root)?)
        }
        "list_backups" => {
            let root = opt_str(&args, "backupRoot")
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(Path::new);
            ok_json(&db.list_backups(root)?)
        }
        "inspect_backup" => ok_json(&Database::inspect_backup(req_str(&args, "backupPath")?)?),
        "restore_backup" => ok_json(&Database::restore_backup(
            req_str(&args, "backupDir")?,
            req_str(&args, "targetDataDir")?,
        )?),
        "stage_in_place_restore" => {
            if vault.lock() {
                ctx.sink().on_vault_signal("vault:locked", "null");
            }
            ok_json(&Database::stage_in_place_restore(
                req_str(&args, "backupPath")?,
                db.data_dir(),
            )?)
        }
        "export_markdown" => ok_json(&db.export_markdown(
            req_str(&args, "exportDir")?,
            opt_bool(&args, "includeLocalOnly").unwrap_or(false),
        )?),
        "save_window_state" => ok_json(&db.save_window_state(
            req_str(&args, "label")?,
            req_str(&args, "monitorId")?,
            req_str(&args, "geometryJson")?,
            req_str(&args, "viewJson")?,
        )?),
        "get_window_state" => ok_json(&db.get_window_state(req_str(&args, "label")?)?),
        "list_window_states" => ok_json(&db.list_window_states()?),

        // ---------------------------------------------------------------- 本地 MCP（鸿蒙 PC 可选开启）
        "get_mcp_status" => ok_json(&crate::mcp::get_mcp_status(db)?),
        "set_mcp_policy" => ok_json(&crate::mcp::set_mcp_policy(
            db,
            req_str(&args, "operationId")?,
            req_bool(&args, "enabled")?,
            req_bool(&args, "readEnabled")?,
            req_bool(&args, "writeEnabled")?,
            opt_bool(&args, "ackCloudDisclosure"),
        )?),
        "create_mcp_client" => ok_json(&crate::mcp::create_mcp_client(
            db,
            req_str(&args, "operationId")?,
            req_str(&args, "name")?,
            req_str(&args, "scope")?,
        )?),
        "revoke_mcp_client" => ok_json(&crate::mcp::revoke_mcp_client(
            db,
            req_str(&args, "operationId")?,
            req_str(&args, "clientId")?,
        )?),
        "restore_mcp_client" => ok_json(&crate::mcp::restore_mcp_client(
            db,
            req_str(&args, "operationId")?,
            req_str(&args, "clientId")?,
        )?),
        "update_mcp_client" => ok_json(&crate::mcp::update_mcp_client(
            db,
            req_str(&args, "operationId")?,
            req_str(&args, "clientId")?,
            req_str(&args, "name")?,
            req_str(&args, "scope")?,
            opt_bool(&args, "rotateToken"),
        )?),
        "delete_mcp_client" => ok_json(&crate::mcp::delete_mcp_client(
            db,
            req_str(&args, "operationId")?,
            req_str(&args, "clientId")?,
        )?),
        "list_mcp_write_requests" => ok_json(&crate::mcp::list_mcp_write_requests(
            db,
            opt_str(&args, "status"),
            opt_i64(&args, "limit"),
        )?),
        "approve_mcp_write_request" => ok_json(&crate::mcp::approve_mcp_write_request(
            db,
            req_str(&args, "operationId")?,
            req_str(&args, "requestId")?,
        )?),
        "reject_mcp_write_request" => ok_json(&crate::mcp::reject_mcp_write_request(
            db,
            req_str(&args, "operationId")?,
            req_str(&args, "requestId")?,
        )?),
        "undo_mcp_write_request" => {
            ok_json(&crate::mcp::undo_mcp_write_request(db, req_str(&args, "requestId")?)?)
        }
        "list_mcp_audit_log" => {
            ok_json(&crate::mcp::list_mcp_audit_log(db, opt_i64(&args, "limit"))?)
        }

        // ---------------------------------------------------------------- 独立加密私密空间（含 X25519 盲写）
        "vault_status" => ok_json(&vault.status(db)?),
        "vault_init" => ok_json(&vault.init_vault(
            db,
            req_str(&args, "passphrase")?,
            opt_i64(&args, "idleTimeoutMin"),
        )?),
        "vault_unlock" => ok_json(&vault.unlock(
            db,
            req_str(&args, "secret")?,
            opt_bool(&args, "useRecoveryKey").unwrap_or(false),
        )?),
        "vault_lock" => {
            if vault.lock() {
                ctx.sink().on_vault_signal("vault:locked", "null");
            }
            ok_json(&vault.status(db)?)
        }
        "vault_change_passphrase" => ok_json(&vault.change_passphrase(
            db,
            req_str(&args, "currentSecret")?,
            opt_bool(&args, "useRecoveryKey").unwrap_or(false),
            req_str(&args, "newPassphrase")?,
        )?),
        "vault_regenerate_recovery_key" => {
            ok_json(&vault.regenerate_recovery_key(db, req_str(&args, "currentPassphrase")?)?)
        }
        "vault_set_idle_timeout" => {
            ok_json(&vault.set_idle_timeout(db, req_i64(&args, "minutes")?)?)
        }
        "vault_reset_and_wipe" => {
            let status = vault.reset_and_wipe(
                db,
                req_str(&args, "expectedVaultId")?,
                req_i64(&args, "expectedVaultVersion")?,
            )?;
            ctx.sink().on_vault_signal("vault:locked", "null");
            ok_json(&status)
        }
        "vault_list_notes" => ok_json(&vault.list_notes(
            db,
            opt_str(&args, "query"),
            opt_str(&args, "color"),
            opt_bool(&args, "includeTrash").unwrap_or(false),
        )?),
        "vault_create_note" => ok_json(&vault.create_note(
            db,
            req_str(&args, "body")?,
            opt_str(&args, "color"),
            opt_str(&args, "draftOwnerKey"),
        )?),
        "vault_quick_create_note" => {
            let attachments: Vec<VaultQuickAttachmentInput> =
                opt_typed(&args, "attachments")?.unwrap_or_default();
            let res = vault.quick_create_note(
                db,
                req_str(&args, "body")?,
                opt_str(&args, "color"),
                &attachments,
            )?;
            ctx.sink().on_vault_signal("vault:changed", "null");
            ok_json(&res)
        }
        "vault_update_note" => ok_json(&vault.update_note(
            db,
            req_str(&args, "noteId")?,
            req_i64(&args, "baseVersion")?,
            req_str(&args, "body")?,
            opt_str(&args, "color"),
            opt_str(&args, "draftOwnerKey"),
        )?),
        "vault_delete_note" => ok_json(&vault.delete_note(
            db,
            req_str(&args, "noteId")?,
            req_i64(&args, "baseVersion")?,
        )?),
        "vault_restore_note" => ok_json(&vault.restore_note(db, req_str(&args, "noteId")?)?),
        "vault_purge_trash" => ok_json(&vault.purge_trash(db)?),
        "vault_save_draft" => ok_json(&vault.save_draft_with_base(
            db,
            req_str(&args, "ownerKey")?,
            req_str(&args, "body")?,
            opt_str(&args, "color"),
            opt_i64(&args, "baseVersion"),
        )?),
        "vault_get_draft" => ok_json(&vault.get_draft(db, req_str(&args, "ownerKey")?)?),
        "vault_delete_draft" => ok_json(&vault.delete_draft(db, req_str(&args, "ownerKey")?)?),
        "vault_add_attachment_bytes" => ok_json(&vault.add_attachment_bytes(
            db,
            opt_str(&args, "noteId"),
            opt_str(&args, "draftOwnerKey"),
            req_str(&args, "fileName")?,
            req_str(&args, "base64Data")?,
        )?),
        "vault_read_attachment_preview" => ok_json(&vault.read_attachment_preview_with_options(
            db,
            req_str(&args, "attachmentId")?,
            opt_bool(&args, "preferOriginal").unwrap_or(false),
        )?),
        "vault_save_attachment_annotation" => {
            let info = vault.save_attachment_annotation(
                db,
                req_str(&args, "attachmentId")?,
                req_i64(&args, "baseVersion")?,
                req_str(&args, "pngBase64")?,
                req_str(&args, "annotationsJson")?,
            )?;
            let payload = json!({ "id": info.id, "version": info.version }).to_string();
            ctx.sink()
                .on_vault_signal("vault:attachment-changed", &payload);
            ok_json(&info)
        }
        "vault_clear_attachment_annotation" => {
            let info = vault.clear_attachment_annotation(
                db,
                req_str(&args, "attachmentId")?,
                req_i64(&args, "baseVersion")?,
            )?;
            let payload = json!({ "id": info.id, "version": info.version }).to_string();
            ctx.sink()
                .on_vault_signal("vault:attachment-changed", &payload);
            ok_json(&info)
        }
        "vault_delete_attachment" => {
            ok_json(&vault.delete_attachment(db, req_str(&args, "attachmentId")?)?)
        }

        other => Err(ApiError::new(
            "UNSUPPORTED_ON_PLATFORM",
            format!("核心分发器未注册命令：{other}"),
        )),
    }
}
