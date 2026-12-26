use rusqlite::{params, Connection};
use serde_json::json;
use stellajot_lib::mcp::tools::{call_tool, call_tool_at, list_tools, READ_TOOL_NAMES, WRITE_TOOL_NAMES};
use stellajot_lib::mcp::{
    create_mcp_client, get_mcp_status, list_mcp_write_requests, revoke_mcp_client, set_mcp_policy,
};
use stellajot_lib::storage::attachments::AttachmentStore;
use stellajot_lib::storage::models::{
    AttachmentOwnerInput, CreateItemInput, CreateNoteInput, ItemKind, ItemStatus, OcrPayload,
    SaveDraftInput,
};
use stellajot_lib::storage::Database;
use stellajot_lib::util::base64_encode;
use tempfile::tempdir;

fn make_valid_png() -> Vec<u8> {
    let mut buf = Vec::new();
    let mut encoder = png::Encoder::new(&mut buf, 1, 1);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header().unwrap();
    writer.write_image_data(&[10, 20, 30, 255]).unwrap();
    drop(writer);
    buf
}

fn at_shanghai(db: &Database, day: &str, time: &str) -> i64 {
    db.local_ms_for_test(day, Some(time), "Asia/Shanghai").unwrap()
}

#[test]
fn d1_upgrade_v9_to_v10_resets_write_invalidates_pending_and_switch_rules_work() {
    let dir = tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let db_path = data_dir.join("stellajot.db");

    // 模拟旧版 v9 数据库：开启了读取与旧写入提案，并存在 1 条 pending 提案。
    {
        let db = Database::open(&db_path, &data_dir).unwrap();
        let _ = create_mcp_client(&db, "op-c", "LegacyClient", "read_write").unwrap();
        drop(db);

        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "INSERT INTO settings(key,value_json) VALUES('mcp.enabled','true')
               ON CONFLICT(key) DO UPDATE SET value_json='true';
             INSERT INTO settings(key,value_json) VALUES('mcp.read_enabled','true')
               ON CONFLICT(key) DO UPDATE SET value_json='true';
             INSERT INTO settings(key,value_json) VALUES('mcp.write_enabled','true')
               ON CONFLICT(key) DO UPDATE SET value_json='true';
             INSERT INTO mcp_write_requests(
               id,client_id,client_name,action_type,target_kind,target_id,base_version,
               before_json,after_json,diff_summary,payload_json,reason,status,
               applied_batch_id,applied_target_id,created_at,resolved_at
             ) VALUES (
               'legacy-pending-1','cid','LegacyClient','create_note','note',NULL,NULL,
               NULL,'{}','legacy pending','{}',NULL,'pending',NULL,NULL,1000,NULL
             );
             DROP TABLE IF EXISTS private_attachments;
             DROP TABLE IF EXISTS private_drafts;
             DROP TABLE IF EXISTS private_notes;
             DROP TABLE IF EXISTS private_vault_meta;
             DELETE FROM schema_migrations WHERE version IN (10, 11, 12);
             PRAGMA user_version = 9;",
        )
        .unwrap();
    }

    // 升级打开 -> 自动执行 v10 迁移
    let db = Database::open(&db_path, &data_dir).unwrap();
    assert_eq!(db.schema_version().unwrap(), 12);
    let status = get_mcp_status(&db).unwrap();
    assert!(status.read_enabled, "升级应保留旧版已生效的读取授权");
    assert!(!status.write_enabled, "升级时允许写入必须默认关闭");
    assert_eq!(status.pending_write_count, 0, "历史未决申请必须全部失效");
    let pending = list_mcp_write_requests(&db, Some("pending"), Some(20)).unwrap();
    assert!(pending.is_empty());

    // 创建只读与可写客户端，验证两档开关行为：无首次告知确认、关读停写、重开读不恢复写
    let ro = create_mcp_client(&db, "op-ro", "ReadOnly", "read").unwrap();
    let rw = create_mcp_client(&db, "op-rw", "ReadWrite", "read_write").unwrap();
    assert_eq!(list_tools(&db, Some(&ro.token)).unwrap().len(), READ_TOOL_NAMES.len());
    assert_eq!(list_tools(&db, Some(&rw.token)).unwrap().len(), READ_TOOL_NAMES.len());

    // 开启写入（不传 ackCloudDisclosure）
    let on = set_mcp_policy(&db, "op-on", true, true, true, None).unwrap();
    assert!(on.read_enabled && on.write_enabled);
    assert_eq!(
        list_tools(&db, Some(&rw.token)).unwrap().len(),
        READ_TOOL_NAMES.len() + WRITE_TOOL_NAMES.len()
    );
    assert_eq!(list_tools(&db, Some(&ro.token)).unwrap().len(), READ_TOOL_NAMES.len());

    // 关闭读取 -> 立即停止读写
    let off = set_mcp_policy(&db, "op-off", false, false, false, None).unwrap();
    assert!(!off.read_enabled && !off.write_enabled);
    assert_eq!(list_tools(&db, Some(&rw.token)).unwrap_err().code, "MCP_DISABLED");

    // 重新开启读取 -> 不自动恢复写入
    let read_again = set_mcp_policy(&db, "op-read-again", true, true, false, None).unwrap();
    assert!(read_again.read_enabled && !read_again.write_enabled);
    assert_eq!(list_tools(&db, Some(&rw.token)).unwrap().len(), READ_TOOL_NAMES.len());
}

#[test]
fn d2_direct_writes_relative_dates_midnight_retry_briefing_rollover_and_dossier() {
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("stellajot.db"), dir.path()).unwrap();
    set_mcp_policy(&db, "op-pol", true, true, true, None).unwrap();
    let rw = create_mcp_client(&db, "op-rw", "PersonalAgent", "read_write").unwrap();

    // 1) 跨午夜重试（相同 requestId）：首次在 2026-12-22 23:59 用 today 创建，次日 00:05 重试不得重算日期或重复创建
    let before_midnight = at_shanghai(&db, "2026-12-22", "23:59");
    let after_midnight = at_shanghai(&db, "2026-12-23", "00:05");
    let created1 = call_tool_at(
        &db,
        None,
        Some(&rw.token),
        "create_note",
        &json!({
            "body": "项目星辰：今晚确认报价单",
            "day": "today",
            "color": "mint",
            "requestId": "req-midnight-1"
        }),
        before_midnight,
    )
    .unwrap();
    assert_eq!(created1["resolvedDay"], json!("2026-12-22"));
    let note_id = created1["note"]["id"].as_str().unwrap().to_string();

    let retry = call_tool_at(
        &db,
        None,
        Some(&rw.token),
        "create_note",
        &json!({
            "body": "项目星辰：今晚确认报价单",
            "day": "today",
            "color": "mint",
            "requestId": "req-midnight-1"
        }),
        after_midnight,
    )
    .unwrap();
    assert_eq!(retry["note"]["id"], json!(note_id));
    assert_eq!(retry["resolvedDay"], json!("2026-12-22"), "跨午夜重试必须保持首次解析的绝对日期");
    assert_eq!(db.count_all("notes").unwrap(), 1);

    // 2) 直接改期、新建待办、完成、重开、删除与桌面回收站可恢复；已过提醒必须报错不静默改期
    let past_remind = call_tool_at(
        &db,
        None,
        Some(&rw.token),
        "create_task",
        &json!({
            "title": "过时提醒测试",
            "planDay": "today",
            "remindAt": after_midnight - 60_000
        }),
        after_midnight,
    )
    .unwrap_err();
    assert_eq!(past_remind.error.code, "VALIDATION_ERROR");

    let task_res = call_tool_at(
        &db,
        None,
        Some(&rw.token),
        "create_task",
        &json!({
            "title": "项目星辰：联系客户确认合同",
            "planDay": "yesterday",
            "dueDay": "+2d",
            "remindAt": after_midnight + 3_600_000,
            "noteId": note_id
        }),
        after_midnight,
    )
    .unwrap();
    assert_eq!(task_res["resolvedPlanDay"], json!("2026-12-22"));
    assert_eq!(task_res["resolvedDueDay"], json!("2026-12-25"));
    let task_id = task_res["task"]["id"].as_str().unwrap().to_string();
    let task_ver = task_res["task"]["version"].as_i64().unwrap();

    // 3) get_today_briefing：02:00（整理时刻 04:00 前）vs 04:00（整理时刻后）与非今天不套用动态顺延
    db.set_setting("op-notes-carry", "schedule.carry_over_notes_enabled", "true")
        .unwrap();
    let at_0200 = at_shanghai(&db, "2026-12-23", "02:00");
    let brief_0200 = call_tool_at(
        &db,
        None,
        Some(&rw.token),
        "get_today_briefing",
        &json!({}),
        at_0200,
    )
    .unwrap();
    assert_eq!(brief_0200["observedDay"], json!("2026-12-23"));
    assert_eq!(brief_0200["isAfterRollover"], json!(false));
    assert_eq!(brief_0200["carryoverTasks"].as_array().unwrap().len(), 0);
    assert_eq!(brief_0200["pastIncompleteTasks"].as_array().unwrap().len(), 1);
    assert_eq!(brief_0200["carryoverNotes"].as_array().unwrap().len(), 0);
    assert_eq!(brief_0200["recentNotes"].as_array().unwrap().len(), 0, "默认 recentDays=0 不拼近期正文");

    let at_0400 = at_shanghai(&db, "2026-12-23", "04:00");
    let brief_0400 = call_tool_at(
        &db,
        None,
        Some(&rw.token),
        "get_today_briefing",
        &json!({}),
        at_0400,
    )
    .unwrap();
    assert_eq!(brief_0400["isAfterRollover"], json!(true));
    assert_eq!(brief_0400["carryoverTasks"].as_array().unwrap().len(), 1);
    assert_eq!(brief_0400["carryoverNotes"].as_array().unwrap().len(), 1);

    // 查询非今天（yesterday = 2026-12-22）：不套用今天的动态顺延
    let brief_yesterday = call_tool_at(
        &db,
        None,
        Some(&rw.token),
        "get_today_briefing",
        &json!({ "day": "yesterday" }),
        at_0400,
    )
    .unwrap();
    assert_eq!(brief_yesterday["observedDay"], json!("2026-12-22"));
    assert_eq!(brief_yesterday["isToday"], json!(false));
    assert_eq!(brief_yesterday["carryoverTasks"].as_array().unwrap().len(), 0);
    assert_eq!(brief_yesterday["plannedTasks"].as_array().unwrap().len(), 1);

    // 4) complete_task -> reopen_task -> delete_task -> MCP 立即不可见，桌面回收站可恢复
    let done = call_tool_at(
        &db,
        None,
        Some(&rw.token),
        "complete_task",
        &json!({ "itemId": task_id, "baseVersion": task_ver }),
        at_0400,
    )
    .unwrap();
    assert_eq!(done["task"]["status"], json!("done"));
    let done_ver = done["task"]["version"].as_i64().unwrap();

    let reopened = call_tool_at(
        &db,
        None,
        Some(&rw.token),
        "reopen_task",
        &json!({ "itemId": task_id, "baseVersion": done_ver }),
        at_0400,
    )
    .unwrap();
    assert_eq!(reopened["task"]["status"], json!("open"));
    let reopen_ver = reopened["task"]["version"].as_i64().unwrap();

    let deleted = call_tool_at(
        &db,
        None,
        Some(&rw.token),
        "delete_task",
        &json!({ "itemId": task_id, "baseVersion": reopen_ver }),
        at_0400,
    )
    .unwrap();
    assert_eq!(deleted["deleted"], json!(true));
    assert!(!deleted.to_string().contains("联系客户确认合同"), "删除结果不得附带已删正文");
    // 删除后 MCP 不可见，桌面回收站可恢复
    let tasks_after = call_tool(&db, None, Some(&rw.token), "get_tasks", &json!({})).unwrap();
    assert_eq!(tasks_after["count"], json!(0));
    assert!(db.list_trash(20).unwrap().iter().any(|t| t.id == task_id));
    db.restore_from_trash("op-desktop-restore", "item", &task_id).unwrap();
    assert_eq!(db.get_item(&task_id).unwrap().status, ItemStatus::Open);

    // 5) get_topic_dossier 分页、16 KiB 截断保护与关键词回退
    for idx in 0..4 {
        db.create_note(
            &format!("op-dossier-{idx}"),
            CreateNoteInput {
                title: format!("星辰纪要 #{idx}"),
                body: format!("项目星辰 第 {idx} 阶段进展：{}", "详述细节。".repeat(400)),
                day: Some(format!("2026-12-1{}", idx + 1)),
                ..Default::default()
            },
        )
        .unwrap();
    }
    let page1 = call_tool(
        &db,
        None,
        Some(&rw.token),
        "get_topic_dossier",
        &json!({ "query": "项目星辰", "includeBody": true, "limit": 2 }),
    )
    .unwrap();
    assert_eq!(page1["searchMode"], json!("lexical"));
    assert_eq!(page1["truncated"], json!(true));
    let cursor = page1["nextCursor"].as_str().expect("应返回续读游标").to_string();
    let page2 = call_tool(
        &db,
        None,
        Some(&rw.token),
        "get_topic_dossier",
        &json!({ "query": "项目星辰", "includeBody": true, "limit": 2, "cursor": cursor }),
    )
    .unwrap();
    assert!(page2["count"].as_u64().unwrap() >= 1);

    // search_notes includeBody 与 limit <= 10 规则
    let bad_body_limit = call_tool(
        &db,
        None,
        Some(&rw.token),
        "search_notes",
        &json!({ "query": "项目星辰", "includeBody": true, "limit": 15 }),
    )
    .unwrap_err();
    assert_eq!(bad_body_limit.error.code, "VALIDATION_ERROR");
    let with_body = call_tool(
        &db,
        None,
        Some(&rw.token),
        "search_notes",
        &json!({ "query": "项目星辰", "sourceKinds": ["note"], "includeBody": true, "limit": 2 }),
    )
    .unwrap();
    assert!(with_body["hits"][0]["body"].as_str().unwrap().contains("项目星辰"));
}

#[test]
fn d3_writable_client_strictly_blocked_from_excluded_records_and_revoked_cursor() {
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("stellajot.db"), dir.path()).unwrap();
    let store = AttachmentStore::new(dir.path()).unwrap();
    set_mcp_policy(&db, "op-pol", true, true, true, None).unwrap();
    let rw = create_mcp_client(&db, "op-rw", "Writable", "read_write").unwrap();
    let other = create_mcp_client(&db, "op-other", "Other", "read_write").unwrap();

    let local_note = db
        .create_note(
            "op-local",
            CreateNoteInput {
                body: "机密暗号 LOCAL_SECRET_XYZ".into(),
                day: Some("2026-12-23".into()),
                local_only: true,
                ..Default::default()
            },
        )
        .unwrap();
    let unsearchable_note = db
        .create_note(
            "op-unsearch",
            CreateNoteInput {
                body: "不可搜索暗号 UNSEARCH_XYZ".into(),
                day: Some("2026-12-23".into()),
                searchable: false,
                ..Default::default()
            },
        )
        .unwrap();
    let trashed_note = db
        .create_note(
            "op-trash",
            CreateNoteInput {
                body: "已删暗号 TRASH_XYZ".into(),
                day: Some("2026-12-23".into()),
                ..Default::default()
            },
        )
        .unwrap();
    db.delete_note("op-del-trash", &trashed_note.id, trashed_note.version)
        .unwrap();
    let _draft = db
        .save_draft(
            "op-draft",
            SaveDraftInput {
                owner_key: "new:dock:2026-12-23".into(),
                body: "草稿暗号 DRAFT_XYZ".into(),
                context_json: "{}".into(),
                local_only: false,
                base_version: None,
            },
        )
        .unwrap();
    let child_under_local = db
        .create_item(
            "op-child-local",
            CreateItemInput {
                note_id: Some(local_note.id.clone()),
                kind: ItemKind::Todo,
                title: "私有宿主待办 CHILD_LOCAL_XYZ".into(),
                plan_day: Some("2026-12-23".into()),
                tz: "Asia/Shanghai".into(),
                ..Default::default()
            },
        )
        .unwrap();

    // 公开便签 + 已遮挡附件（限制外发 OCR）
    let pub_note = db
        .create_note(
            "op-pub",
            CreateNoteInput {
                body: "公开报销说明 PUBLIC_BASE".into(),
                day: Some("2026-12-23".into()),
                ..Default::default()
            },
        )
        .unwrap();
    let pub_att = store
        .add_from_bytes(
            &db,
            "op-att",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(pub_note.id.clone()),
            },
            &make_valid_png(),
            "png",
        )
        .unwrap();
    db.apply_ocr_result(
        "op-ocr",
        &pub_att.id,
        pub_att.version,
        &pub_att.digest,
        OcrPayload {
            text: "身份证号 REDACTED_OCR_998877".into(),
            lines_json: "[]".into(),
            model_version: "pp-ocrv6-tiny".into(),
            status: "done".into(),
        },
    )
    .unwrap();
    let pub_att = db.get_attachment(&pub_att.id).unwrap();
    let pub_att = db
        .save_attachment_annotation(
            "op-redact",
            &pub_att.id,
            pub_att.version,
            &base64_encode(&make_valid_png()),
            r##"{"version":1,"ops":[{"kind":"redact","color":"#111827","x":0,"y":0,"w":1,"h":1}]}"##,
            true,
        )
        .unwrap();

    // 所有排除类别按已知 ID 读写删统一 NOT_FOUND，绝不泄露或修改
    for (nid, ver) in [
        (&local_note.id, local_note.version),
        (&unsearchable_note.id, unsearchable_note.version),
        (&trashed_note.id, trashed_note.version + 1),
    ] {
        assert_eq!(
            call_tool(&db, None, Some(&rw.token), "get_note", &json!({ "noteId": nid }))
                .unwrap_err()
                .error
                .code,
            "NOT_FOUND"
        );
        assert_eq!(
            call_tool(
                &db,
                None,
                Some(&rw.token),
                "update_note",
                &json!({ "noteId": nid, "baseVersion": ver, "body": "tamper" }),
            )
            .unwrap_err()
            .error
            .code,
            "NOT_FOUND"
        );
        assert_eq!(
            call_tool(
                &db,
                None,
                Some(&rw.token),
                "delete_note",
                &json!({ "noteId": nid, "baseVersion": ver }),
            )
            .unwrap_err()
            .error
            .code,
            "NOT_FOUND"
        );
    }
    assert_eq!(
        call_tool(
            &db,
            None,
            Some(&rw.token),
            "complete_task",
            &json!({ "itemId": child_under_local.id, "baseVersion": child_under_local.version }),
        )
        .unwrap_err()
        .error
        .code,
        "NOT_FOUND"
    );
    // 已遮挡附件禁止通过 MCP 改写 OCR（返回一致的 NOT_FOUND）
    assert_eq!(
        call_tool(
            &db,
            None,
            Some(&rw.token),
            "update_attachment_ocr",
            &json!({ "attachmentId": pub_att.id, "baseVersion": pub_att.version, "text": "tamper" }),
        )
        .unwrap_err()
        .error
        .code,
        "NOT_FOUND"
    );

    // 简报与资料包（含 includeOcr=true）均不泄露任何排除内容或遮挡 OCR
    let brief = call_tool(
        &db,
        None,
        Some(&rw.token),
        "get_today_briefing",
        &json!({ "day": "2026-12-23" }),
    )
    .unwrap();
    let dossier = call_tool(
        &db,
        None,
        Some(&rw.token),
        "get_topic_dossier",
        &json!({ "query": "PUBLIC_BASE", "includeBody": true, "includeOcr": true }),
    )
    .unwrap();
    for blob in [brief.to_string(), dossier.to_string()] {
        for forbidden in [
            "LOCAL_SECRET_XYZ",
            "UNSEARCH_XYZ",
            "TRASH_XYZ",
            "DRAFT_XYZ",
            "CHILD_LOCAL_XYZ",
            "REDACTED_OCR_998877",
        ] {
            assert!(!blob.contains(forbidden), "响应泄露了受限内容 {forbidden}: {blob}");
        }
    }

    // 游标绑定客户端，跨客户端与撤权后立即失效
    let n2 = db
        .create_note(
            "op-pub-2",
            CreateNoteInput {
                body: "公开报销第二条 PUBLIC_BASE".into(),
                day: Some("2026-12-24".into()),
                ..Default::default()
            },
        )
        .unwrap();
    assert!(!n2.id.is_empty());
    let first_page = call_tool(
        &db,
        None,
        Some(&rw.token),
        "get_topic_dossier",
        &json!({ "query": "PUBLIC_BASE", "limit": 1 }),
    )
    .unwrap();
    let cursor = first_page["nextCursor"].as_str().unwrap().to_string();
    // 另一客户端不能借用游标
    let wrong_client = call_tool(
        &db,
        None,
        Some(&other.token),
        "get_topic_dossier",
        &json!({ "query": "PUBLIC_BASE", "limit": 1, "cursor": cursor }),
    )
    .unwrap_err();
    assert_eq!(wrong_client.error.code, "VALIDATION_ERROR");

    // 撤权后旧请求和游标立即失效
    revoke_mcp_client(&db, "op-rev", &rw.client.id).unwrap();
    let after_revoke = call_tool(
        &db,
        None,
        Some(&rw.token),
        "get_topic_dossier",
        &json!({ "query": "PUBLIC_BASE", "limit": 1, "cursor": cursor }),
    )
    .unwrap_err();
    assert_eq!(after_revoke.error.code, "MCP_REVOKED");

    // 确认审计日志支持新的 direct write/delete action_kind（无 CHECK 约束错误）
    let conn = Connection::open(db.path()).unwrap();
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM mcp_audit_log WHERE action_kind IN ('read','write','delete','auth')",
            params![],
            |r| r.get(0),
        )
        .unwrap();
    assert!(count > 0);
}

#[test]
fn v021_external_content_revision_and_client_lifecycle_management() {
    use stellajot_lib::mcp::{
        delete_mcp_client, get_mcp_status, list_mcp_audit_log, restore_mcp_client,
        update_mcp_client,
    };

    let dir = tempdir().unwrap();
    let db_path = dir.path().join("stellajot.db");
    let db = Database::open(&db_path, dir.path()).unwrap();
    set_mcp_policy(&db, "op-pol-v21", true, true, true, Some(true)).unwrap();
    let rw = create_mcp_client(&db, "op-cli-v21", "EditorAgent", "read_write").unwrap();

    // 初始修订号为 0，且不对 get_settings / set_setting 暴露 internal.* 键
    let rev0 = db.get_external_content_revision().unwrap();
    assert_eq!(rev0.revision, 0);
    assert!(
        db.get_settings()
            .unwrap()
            .iter()
            .all(|s| !s.key.starts_with("internal."))
    );
    assert!(
        db.set_setting("op-block-internal", "internal.mcp_content_revision", "99")
            .is_err()
    );

    // MCP 只读查询（会写 last_used_at 和审计）不递增修订号
    let _ = call_tool(
        &db,
        None,
        Some(&rw.token),
        "get_notes",
        &json!({ "day": "2026-12-23" }),
    )
    .unwrap();
    assert_eq!(db.get_external_content_revision().unwrap().revision, 0);

    // MCP 写操作递增修订号一次；幂等重放不重复递增
    let create_args = json!({
        "body": "天气晴朗",
        "day": "2026-12-23",
        "requestId": "mcp-fixed-op-1"
    });
    let _ = call_tool(&db, None, Some(&rw.token), "create_note", &create_args).unwrap();
    let rev1 = db.get_external_content_revision().unwrap();
    assert_eq!(rev1.revision, 1);
    let _ = call_tool(&db, None, Some(&rw.token), "create_note", &create_args).unwrap();
    assert_eq!(db.get_external_content_revision().unwrap().revision, 1);

    // 失败的写操作（回滚）不递增修订号
    let _ = call_tool(
        &db,
        None,
        Some(&rw.token),
        "update_note",
        &json!({ "noteId": "missing-id", "baseVersion": 1, "body": "x" }),
    )
    .unwrap_err();
    assert_eq!(db.get_external_content_revision().unwrap().revision, 1);

    // 取消授权 -> 可恢复；原令牌恢复有效且不自动打开全局开关
    revoke_mcp_client(&db, "op-rev-1", &rw.client.id).unwrap();
    assert_eq!(
        call_tool(&db, None, Some(&rw.token), "get_notes", &json!({ "day": "2026-12-23" }))
            .unwrap_err()
            .error
            .code,
        "MCP_REVOKED"
    );

    // 已取消态修改名称和范围，仍保持已取消状态
    let upd_revoked = update_mcp_client(
        &db,
        "op-upd-rev",
        &rw.client.id,
        "EditorAgent-Renamed",
        "read",
        Some(false),
    )
    .unwrap();
    assert!(upd_revoked.client.revoked_at.is_some());
    assert_eq!(upd_revoked.client.name, "EditorAgent-Renamed");
    assert_eq!(upd_revoked.client.scope, "read");

    // 恢复授权后：可读，但因已降权为 read 不可写
    restore_mcp_client(&db, "op-res-1", &rw.client.id).unwrap();
    let _ = call_tool(&db, None, Some(&rw.token), "get_notes", &json!({ "day": "2026-12-23" }))
        .unwrap();
    assert_eq!(
        call_tool(
            &db,
            None,
            Some(&rw.token),
            "create_note",
            &json!({ "body": "should deny", "day": "2026-12-23" }),
        )
        .unwrap_err()
        .error
        .code,
        "MCP_WRITE_NOT_AUTHORIZED"
    );

    // 轮换令牌：旧令牌立即失效，新令牌有效；幂等重放不重复发令牌
    let rotated = update_mcp_client(
        &db,
        "op-rot-1",
        &rw.client.id,
        "EditorAgent-Renamed",
        "read_write",
        Some(true),
    )
    .unwrap();
    let new_token = rotated.token.clone().expect("rotate must return new token");
    assert_ne!(new_token, rw.token);
    let replayed = update_mcp_client(
        &db,
        "op-rot-1",
        &rw.client.id,
        "EditorAgent-Renamed",
        "read_write",
        Some(true),
    )
    .unwrap();
    assert!(replayed.token.is_none(), "幂等重放不得重复发放明文令牌");

    assert_eq!(
        call_tool(&db, None, Some(&rw.token), "get_notes", &json!({ "day": "2026-12-23" }))
            .unwrap_err()
            .error
            .code,
        "MCP_UNAUTHORIZED"
    );
    let _ = call_tool(&db, None, Some(&new_token), "get_notes", &json!({ "day": "2026-12-23" }))
        .unwrap();

    // 删除客户端：卡片消失，审计历史保留名称，便签不删除
    delete_mcp_client(&db, "op-del-1", &rw.client.id).unwrap();
    assert!(get_mcp_status(&db).unwrap().clients.is_empty());
    assert_eq!(
        call_tool(&db, None, Some(&new_token), "get_notes", &json!({ "day": "2026-12-23" }))
            .unwrap_err()
            .error
            .code,
        "MCP_UNAUTHORIZED"
    );
    let audits = list_mcp_audit_log(&db, Some(50)).unwrap();
    assert!(audits.iter().any(|a| a.tool_name == "delete_mcp_client" && a.client_name == "EditorAgent-Renamed"));
    assert_eq!(db.list_notes(10, 0).unwrap().len(), 1);
}
