//! 第一阶段（一 · 做好便签）验收测试：
//! 内置云端助手退场后的旧库升级、旧凭据显式清理、当日导出统计、本地日程规则与离线全链路。

use std::path::Path;
use std::sync::Arc;

use chrono::TimeZone;
use serde_json::json;
use tempfile::tempdir;

use stellajot_lib::credentials::{
    LegacyCredentialService, MemoryCredentialStore, KEYRING_SERVICE, KEY_ACCOUNT,
};
use stellajot_lib::scheduler::check_due_reminders;
use stellajot_lib::storage::attachments::AttachmentStore;
use stellajot_lib::storage::models::*;
use stellajot_lib::storage::Database;

fn local_ms(day: &str, hhmm: &str) -> i64 {
    let tz: chrono_tz::Tz = "Asia/Shanghai".parse().unwrap();
    let naive = chrono::NaiveDateTime::parse_from_str(&format!("{day} {hhmm}"), "%Y-%m-%d %H:%M")
        .unwrap();
    tz.from_local_datetime(&naive)
        .single()
        .expect("本地时区应唯一")
        .timestamp_millis()
}

fn todo_input(title: &str, plan_day: &str) -> CreateItemInput {
    CreateItemInput {
        kind: ItemKind::Todo,
        title: title.to_string(),
        original_day: Some(plan_day.to_string()),
        plan_day: Some(plan_day.to_string()),
        tz: "Asia/Shanghai".to_string(),
        ..Default::default()
    }
}

#[test]
fn legacy_upgrade_keeps_data_blocks_cloud_jobs_and_never_silently_deletes_credentials() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("stellajot.db");
    let db = Database::open(&db_path, dir.path()).unwrap();
    let store = AttachmentStore::new(dir.path()).unwrap();

    // 模拟升级前的旧库：原有记录、附件、来源关系与草稿。
    let old_day = "2026-12-21";
    let note = db
        .create_note(
            "u-note",
            CreateNoteInput {
                title: "旧便签标题".into(),
                body: "升级前保存的正文，不能丢".into(),
                day: Some(old_day.into()),
                color: "coral".into(),
                ..Default::default()
            },
        )
        .unwrap();
    let todo = db
        .create_item(
            "u-todo",
            CreateItemInput {
                note_id: Some(note.id.clone()),
                kind: ItemKind::Todo,
                title: "升级前待办".into(),
                original_day: Some(old_day.into()),
                plan_day: Some(old_day.into()),
                remind_at: Some(local_ms(old_day, "16:00")),
                due_at: Some(local_ms(old_day, "18:00")),
                tz: "Asia/Shanghai".into(),
                ..Default::default()
            },
        )
        .unwrap();
    let event = db
        .create_item(
            "u-event",
            CreateItemInput {
                note_id: Some(note.id.clone()),
                kind: ItemKind::Event,
                title: "升级前固定会议".into(),
                original_day: Some(old_day.into()),
                plan_day: Some(old_day.into()),
                starts_at: Some(local_ms(old_day, "10:00")),
                ends_at: Some(local_ms(old_day, "11:00")),
                tz: "Asia/Shanghai".into(),
                ..Default::default()
            },
        )
        .unwrap();
    let attachment = store
        .add_from_bytes(
            &db,
            "u-attach",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note.id.clone()),
            },
            b"legacy-image-bytes",
            "png",
        )
        .unwrap();
    let draft_context = json!({
        "commandActive": true,
        "aiMode": "smart",
        "todo": true,
        "color": "coral",
        "day": old_day,
        "todoDay": old_day,
        "todoDueAt": local_ms(old_day, "18:00"),
        "todoRemind": true,
        "todoRemindAt": local_ms(old_day, "16:00"),
        "todoRemindOffsetMin": null
    })
    .to_string();
    let draft = db
        .save_draft(
            "u-draft",
            SaveDraftInput {
                owner_key: "new:quick:2026-12-21".into(),
                body: "旧草稿正文（含附件）".into(),
                context_json: draft_context.clone(),
                local_only: false,
                base_version: None,
            },
        )
        .unwrap();

    // 旧库遗留：smart 模式、全量自动授权、旧 key_ref/key_mask、pending 提案与排队 agent 作业。
    db.set_setting("u-mode", "ai.mode", "\"smart\"").unwrap();
    db.set_setting("u-auto-h", "ai.auto_scope.history", "true").unwrap();
    db.set_setting("u-auto-o", "ai.auto_scope.ocr_text", "true").unwrap();
    db.set_setting("u-auto-p", "ai.auto_scope.background_prep", "true").unwrap();
    db.set_setting("u-ref", "ai.key_ref", "\"ai.api_key\"").unwrap();
    db.set_setting("u-mask", "ai.key_mask", "\"sk-••••1234\"").unwrap();
    let old_secret = "sk-legacy-secret-12345678";
    let credential_store = Arc::new(MemoryCredentialStore::new());
    credential_store.seed(KEY_ACCOUNT, old_secret);
    let credentials = LegacyCredentialService::with_store(credential_store.clone());

    let proposal = db
        .create_proposal(
            "u-prop",
            CreateProposalInput {
                kind: "triage".into(),
                target_kind: "note".into(),
                target_id: note.id.clone(),
                base_version: note.version,
                anchor_json: None,
                sources_json: "[]".into(),
                patch_json: json!({ "body": "旧提案自动写入的内容（绝不应出现）" }).to_string(),
                reason: Some("旧助手遗留提案".into()),
                expires_at: None,
            },
        )
        .unwrap();
    let job = db
        .enqueue_agent_job("u-job", "auto", "{\"noteId\":\"legacy\"}", "agent:legacy:1")
        .unwrap();

    let before_counts = (
        db.count_all("notes").unwrap(),
        db.count_all("items").unwrap(),
        db.count_all("attachments").unwrap(),
    );
    // 启动自检：旧 agent 作业必须中断且永不重试；不自动执行任何旧提案。
    let first = db.reconcile_on_startup().unwrap();
    assert_eq!(first.agent_interrupted, 1);
    let second = db.reconcile_on_startup().unwrap();
    assert_eq!(second.agent_interrupted, 0, "中断后的旧 agent 作业不得重试");

    let jobs = db.list_jobs(Some("agent"), None, 10).unwrap();
    let after_job = jobs.iter().find(|entry| entry.id == job.id).unwrap();
    assert_eq!(after_job.state, "interrupted");
    assert_eq!(after_job.error_code.as_deref(), Some("APP_RESTARTED"));
    assert!(
        db.list_jobs(Some("agent"), Some("queued"), 10).unwrap().is_empty()
            && db.list_jobs(Some("agent"), Some("running"), 10).unwrap().is_empty(),
        "升级后不得留下可被消费的 agent 作业"
    );

    // 旧 pending 提案保留但不自动执行：记录数量与正文均不变。
    assert_eq!(
        (
            db.count_all("notes").unwrap(),
            db.count_all("items").unwrap(),
            db.count_all("attachments").unwrap(),
        ),
        before_counts
    );
    let proposal_after = db
        .list_proposals(None, Some("note"), Some(&note.id))
        .unwrap()
        .into_iter()
        .find(|entry| entry.id == proposal.id)
        .unwrap();
    assert_ne!(proposal_after.status, "accepted", "旧提案不得被自动采纳");
    let note_after = db.get_note(&note.id).unwrap();
    assert_eq!(note_after.body, "升级前保存的正文，不能丢");
    assert!(!note_after.body.contains("旧提案自动写入"));
    let todo_after = db.get_item(&todo.id).unwrap();
    assert_eq!(todo_after.note_id.as_deref(), Some(note.id.as_str()));
    assert_eq!(todo_after.remind_at, Some(local_ms(old_day, "16:00")));
    assert_eq!(todo_after.due_at, Some(local_ms(old_day, "18:00")));
    let event_after = db.get_item(&event.id).unwrap();
    assert_eq!(event_after.starts_at, Some(local_ms(old_day, "10:00")));
    assert!(db.attachment_exists(&attachment.rel_path));
    let draft_after = db.get_draft("new:quick:2026-12-21").unwrap().unwrap();
    assert_eq!(draft_after.id, draft.id);
    assert_eq!(draft_after.body, "旧草稿正文（含附件）");
    assert_eq!(draft_after.context_json, draft_context);
    assert_eq!(draft_after.local_only, draft.local_only);

    // 旧配置原样保留（不静默改写数据），但已无任何代码路径读取并发起请求。
    assert_eq!(db.get_setting_json("ai.mode").unwrap(), Some(json!("smart")));
    assert_eq!(db.get_setting_json("ai.key_ref").unwrap(), Some(json!("ai.api_key")));
    let manifest = include_str!("../Cargo.toml");
    assert!(
        !manifest.to_ascii_lowercase().contains("reqwest"),
        "第一阶段必须移除 src-tauri/Cargo.toml 中的云端 HTTP 客户端依赖"
    );

    // 旧凭据透明检测：不静默删除系统凭据库里的旧 Key。
    let status = credentials.status(&db).unwrap();
    assert!(status.present);
    assert!(status.has_keyring_secret);
    assert!(status.has_settings_residue);
    assert_eq!(status.service, KEYRING_SERVICE);
    assert_eq!(status.account, KEY_ACCOUNT);
    assert!(credential_store.contains(KEY_ACCOUNT), "状态检查绝不静默删除旧凭据");
    let status_json = serde_json::to_string(&status).unwrap();
    assert!(!status_json.contains(old_secret), "状态 DTO 不得包含明文旧 Key");

    // 用户显式点击「清理旧凭据」后才删除系统凭据并清空设置残留。
    let cleared = credentials.clear(&db, "u-clear").unwrap();
    assert!(!cleared.present);
    assert!(!cleared.has_keyring_secret);
    assert!(!cleared.has_settings_residue);
    assert!(!credential_store.contains(KEY_ACCOUNT));
    assert_eq!(db.get_setting_json("ai.key_ref").unwrap(), Some(json!("")));
    assert_eq!(db.get_setting_json("ai.key_mask").unwrap(), Some(json!("")));
    // 清理动作不触碰用户记录与草稿。
    assert_eq!(db.get_note(&note.id).unwrap().body, "升级前保存的正文，不能丢");
    assert_eq!(
        db.get_draft("new:quick:2026-12-21").unwrap().unwrap().body,
        "旧草稿正文（含附件）"
    );
    let db_bytes = std::fs::read(&db_path).unwrap_or_default();
    assert!(
        !db_bytes
            .windows(old_secret.len())
            .any(|window| window == old_secret.as_bytes()),
        "明文旧 Key 绝不能写入 SQLite 数据库文件"
    );
}

#[test]
fn fresh_database_has_no_legacy_credential_traces() {
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("fresh.db"), dir.path()).unwrap();
    let store = Arc::new(MemoryCredentialStore::new());
    let credentials = LegacyCredentialService::with_store(store.clone());
    let status = credentials.status(&db).unwrap();
    assert!(!status.present);
    assert!(!status.has_keyring_secret);
    assert!(!status.has_settings_residue);
    assert!(status.keyring_error.is_none());
    assert_eq!(db.get_setting_json("ai.key_ref").unwrap(), Some(json!("")));
    assert_eq!(db.get_setting_json("ai.key_mask").unwrap(), Some(json!("")));
    // 全新空库上即使调用显式清理也是安全的空操作。
    let cleared = credentials.clear(&db, "fresh-clear").unwrap();
    assert!(!cleared.present);
    assert!(store.is_empty());
}

#[test]
fn daily_export_header_separates_record_count_and_todo_progress() {
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("daily.db"), dir.path()).unwrap();
    let today = db.query_today_view(None, None, None, None).unwrap().today;

    db.create_note(
        "d-note-1",
        CreateNoteInput {
            day: Some(today.clone()),
            body: "仅参考资料一".into(),
            ..Default::default()
        },
    )
    .unwrap();
    db.create_note(
        "d-note-2",
        CreateNoteInput {
            day: Some(today.clone()),
            body: "仅参考资料二".into(),
            ..Default::default()
        },
    )
    .unwrap();

    // 只有普通便签：只显示记录量，不显示待办 0/0 或混算比例。
    let only_notes = db.export_today(lib_now()).unwrap();
    let md = std::fs::read_to_string(&only_notes.path).unwrap();
    assert!(md.contains("便签 2 条"), "{md}");
    assert!(!md.contains("待办"), "无待办时不应出现待办进度：{md}");
    assert!(!md.contains("0 / 0"), "{md}");

    let todo_done = db.create_item("d-todo-1", todo_input("已完成的待办", &today)).unwrap();
    db.create_item("d-todo-2", todo_input("未完成的待办", &today)).unwrap();
    db.complete_item("d-todo-done", &todo_done.id, todo_done.version).unwrap();
    // 已完成普通便签的勾选状态仍按原样导出，但不计入待办比例。
    let note_done = db.list_notes(10, 0).unwrap().into_iter().find(|n| n.body == "仅参考资料一").unwrap();
    db.update_note(
        "d-note-check",
        &note_done.id,
        note_done.version,
        NotePatch {
            done: Some(true),
            ..Default::default()
        },
    )
    .unwrap();

    let mixed = db.export_today(lib_now() + 1).unwrap();
    let md = std::fs::read_to_string(&mixed.path).unwrap();
    assert!(md.contains("便签 2 条"), "{md}");
    assert!(md.contains("待办 1/2"), "{md}");
    assert!(md.contains("- [x] ") && md.contains("- [ ] "), "{md}");
    assert!(md.contains("已完成的待办") && md.contains("未完成的待办"), "{md}");
    assert!(md.contains("仅参考资料一"), "{md}");
}

fn lib_now() -> i64 {
    stellajot_lib::util::now_ms()
}

#[test]
fn local_schedule_rules_keep_original_days_and_never_move_past_reminders() {
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("calendar.db"), dir.path()).unwrap();
    let today = "2026-12-22";
    let yesterday = "2026-12-21";
    let now = local_ms(today, "10:00");

    // 普通便签不跨日自动顺延：仍留在原归属日。
    let note = db
        .create_note(
            "c-note",
            CreateNoteInput {
                day: Some(yesterday.into()),
                body: "昨天的摘抄".into(),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(db.get_note(&note.id).unwrap().day.as_deref(), Some(yesterday));

    // 待办顺延保留原计划日与同一身份。
    let carried = db
        .create_item(
            "c-carry",
            CreateItemInput {
                original_day: Some(yesterday.into()),
                plan_day: Some(yesterday.into()),
                ..todo_input("昨天未完成的待办", yesterday)
            },
        )
        .unwrap();
    // 固定事件留在原日。
    let yesterday_event = db
        .create_item(
            "c-event",
            CreateItemInput {
                kind: ItemKind::Event,
                title: "昨天的会议".into(),
                original_day: Some(yesterday.into()),
                plan_day: Some(yesterday.into()),
                starts_at: Some(local_ms(yesterday, "09:00")),
                ends_at: Some(local_ms(yesterday, "10:00")),
                tz: "Asia/Shanghai".into(),
                ..Default::default()
            },
        )
        .unwrap();

    let view = db.query_today_view(Some(now), Some("Asia/Shanghai"), Some(4), Some(true)).unwrap();
    assert_eq!(view.today, today);
    assert!(view.events.is_empty(), "固定事件不得被搬到今天");
    let carried_entry = view
        .planned
        .iter()
        .find(|entry| entry.item.id == carried.id)
        .expect("应顺延的待办继续出现在今日计划");
    assert!(carried_entry.is_carryover);
    assert_eq!(carried_entry.item.plan_day.as_deref(), Some(yesterday));
    assert_eq!(carried_entry.original_plan_day.as_deref(), Some(yesterday));
    // 顺延只计一次：同一事项不同时出现在多个今日分组。
    let occurrences = view
        .events
        .iter()
        .chain(view.due_today.iter())
        .chain(view.planned.iter())
        .chain(view.past_incomplete.iter())
        .chain(view.completed_today.iter())
        .filter(|entry| entry.item.id == carried.id)
        .count();
    assert_eq!(occurrences, 1);
    assert!(!view
        .events
        .iter()
        .chain(view.planned.iter())
        .chain(view.due_today.iter())
        .any(|entry| entry.item.id == yesterday_event.id));

    // 改提醒不偷偷改截止。
    let due_at = local_ms(today, "18:00");
    let remind_before = local_ms(today, "15:00");
    let reminded = db
        .create_item(
            "c-remind",
            CreateItemInput {
                original_day: Some(today.into()),
                plan_day: Some(today.into()),
                due_at: Some(due_at),
                remind_at: Some(remind_before),
                ..todo_input("需要提醒的待办", today)
            },
        )
        .unwrap();
    let updated = db
        .update_item(
            "c-remind-patch",
            &reminded.id,
            reminded.version,
            ItemPatch {
                remind_at: Some(local_ms(today, "16:00")),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(updated.due_at, Some(due_at), "改提醒不得改写截止时间");
    assert_eq!(updated.remind_at, Some(local_ms(today, "16:00")));

    // 已过的提醒时刻保持原值，不静默挪到明天；本地调度仍将其作为错过的提醒返回。
    let past_remind = local_ms(today, "09:00");
    let overdue = db
        .create_item(
            "c-overdue",
            CreateItemInput {
                original_day: Some(today.into()),
                plan_day: Some(today.into()),
                remind_at: Some(past_remind),
                ..todo_input("已过提醒时刻", today)
            },
        )
        .unwrap();
    let due = check_due_reminders(&db, now).unwrap();
    let hit = due.iter().find(|entry| entry.item.id == overdue.id).expect("到期提醒应返回");
    assert!(hit.missed);
    let after = db.get_item(&overdue.id).unwrap();
    assert_eq!(after.remind_at, Some(past_remind), "已过提醒不得被静默挪到明天");
    assert_ne!(after.remind_at, Some(local_ms("2026-12-23", "09:00")));
}

#[test]
fn offline_full_chain_record_search_export_backup_mutate_restore() {
    let dir = tempdir().unwrap();
    let db_dir = dir.path().join("data");
    let db = Database::open(db_dir.join("stellajot.db"), &db_dir).unwrap();
    let store = AttachmentStore::new(&db_dir).unwrap();
    let now = stellajot_lib::util::now_ms();
    let today = db.query_today_view(Some(now), None, None, None).unwrap().today;

    // 记录 + 附件 + 待办与提醒
    let note = db
        .create_note(
            "f-note",
            CreateNoteInput {
                day: Some(today.clone()),
                body: "离线记录：周五前找老王确认报价单".into(),
                color: "mint".into(),
                ..Default::default()
            },
        )
        .unwrap();
    let attachment = store
        .add_from_bytes(
            &db,
            "f-attach",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note.id.clone()),
            },
            b"fake-png-bytes-for-phase1",
            "png",
        )
        .unwrap();
    let applied = db
        .apply_ocr_result(
            "f-ocr",
            &attachment.id,
            attachment.version,
            &attachment.digest,
            OcrPayload {
                text: "聊天截图：老王确认报价".into(),
                lines_json: "[]".into(),
                model_version: "pp-ocrv6-tiny".into(),
                status: "done".into(),
            },
        )
        .unwrap();
    assert!(applied.applied);
    let remind_at = now + 3_600_000;
    let due_at = now + 7_200_000;
    let item = db
        .create_item(
            "f-todo",
            CreateItemInput {
                note_id: Some(note.id.clone()),
                kind: ItemKind::Todo,
                title: "找老王确认报价".into(),
                original_day: Some(today.clone()),
                plan_day: Some(today.clone()),
                remind_at: Some(remind_at),
                due_at: Some(due_at),
                tz: "Asia/Shanghai".into(),
                ..Default::default()
            },
        )
        .unwrap();

    // 搜索（原文与 OCR 文本）
    for term in ["老王", "报价"] {
        let response = db
            .search(&SearchQuery {
                text: term.into(),
                limit: 20,
                ..Default::default()
            })
            .unwrap();
        assert!(
            response.hits.iter().any(|hit| hit.source_kind == "note" && hit.source_id == note.id),
            "搜索 {term:?} 应命中便签"
        );
        assert!(
            response
                .hits
                .iter()
                .any(|hit| hit.source_kind == "attachment" && hit.source_id == attachment.id),
            "搜索 {term:?} 应命中 OCR 附件"
        );
    }

    // 当日导出
    let export = db.export_today(now).unwrap();
    let md = std::fs::read_to_string(&export.path).unwrap();
    assert!(md.contains("离线记录：周五前找老王确认报价单"), "{md}");
    assert!(md.contains("找老王确认报价"), "{md}");
    assert!(md.contains("[图片 1 张]"), "{md}");
    assert!(md.contains("便签 1 条") && md.contains("待办 0/1"), "{md}");
    assert!(export.count >= 2);

    // 创建备份
    let backup_root = dir.path().join("backups");
    let backup = db.create_backup(Some(&backup_root)).unwrap();
    assert_eq!(backup.attachment_count, 1);
    assert!(Path::new(&backup.backup_dir).is_file());
    let backup_db_bytes = {
        let mut zr = stellajot_lib::storage::zip_archive::ZipReader::open(
            std::fs::File::open(&backup.backup_dir).unwrap(),
        )
        .unwrap();
        assert!(zr.get_entry("backup_manifest.json").is_some());
        zr.read_entry_bytes("stellajot.db", 64 * 1024 * 1024).unwrap()
    };
    assert!(!String::from_utf8_lossy(&backup_db_bytes).contains("sk-"));

    // 变更 / 删除
    let changed = db
        .update_note(
            "f-note-edit",
            &note.id,
            note.version,
            NotePatch {
                body: Some("备份后被修改的正文".into()),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(changed.body, "备份后被修改的正文");
    db.complete_item("f-todo-done", &item.id, item.version).unwrap();
    db.delete_note("f-note-delete", &changed.id, changed.version).unwrap();
    assert!(db.get_note(&note.id).unwrap().deleted_at.is_some());

    // 从备份恢复到新目录并核对正文、附件、提醒、状态与搜索
    let restore_dir = dir.path().join("restored");
    let report = Database::restore_backup(&backup.backup_dir, &restore_dir).unwrap();
    assert_eq!(report.attachment_count, 1);
    assert!(Path::new(&report.snapshot_dir).is_dir());
    let restored = Database::open(restore_dir.join("stellajot.db"), &restore_dir).unwrap();
    let restored_note = restored.get_note(&note.id).unwrap();
    assert_eq!(restored_note.body, "离线记录：周五前找老王确认报价单");
    assert_eq!(restored_note.day.as_deref(), Some(today.as_str()));
    assert!(restored_note.deleted_at.is_none());
    let restored_attachment = restored.get_attachment(&attachment.id).unwrap();
    assert_eq!(restored_attachment.ocr_status, "done");
    assert_eq!(restored_attachment.ocr_raw.as_deref(), Some("聊天截图：老王确认报价"));
    assert!(restored.attachment_exists(&attachment.rel_path));
    let restored_item = restored.get_item(&item.id).unwrap();
    assert_eq!(restored_item.remind_at, Some(remind_at));
    assert_eq!(restored_item.due_at, Some(due_at));
    assert_eq!(restored_item.status, ItemStatus::Open, "备份时的未完成状态应被还原");
    assert_eq!(restored_item.note_id.as_deref(), Some(note.id.as_str()));
    let restored_search = restored
        .search(&SearchQuery {
            text: "老王".into(),
            limit: 20,
            ..Default::default()
        })
        .unwrap();
    assert!(restored_search
        .hits
        .iter()
        .any(|hit| hit.source_kind == "note" && hit.source_id == note.id));
    assert!(restored_search
        .hits
        .iter()
        .any(|hit| hit.source_kind == "attachment" && hit.source_id == attachment.id));
    assert!(restored_search
        .hits
        .iter()
        .any(|hit| hit.source_kind == "item" && hit.source_id == item.id));
}
