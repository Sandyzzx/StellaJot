use rusqlite::Connection;
use serde_json::json;
use stellajot_lib::mcp::tools::call_tool;
use stellajot_lib::mcp::{create_mcp_client, set_mcp_policy};
use stellajot_lib::storage::attachments::AttachmentStore;
use stellajot_lib::storage::migrations::LATEST_SCHEMA_VERSION;
use stellajot_lib::storage::models::{
    normalize_tags, AttachmentOwnerInput, CreateNoteInput, NotePatch, SearchQuery,
};
use stellajot_lib::storage::Database;
use tempfile::tempdir;

#[test]
fn v15_tags_provenance_library_queries_privacy_attachments_undo_and_zip_roundtrip() {
    // 1. 规范化标签校验：去重、去前导 #、排除十六进制色值与超长/含空格文本
    let normalized = normalize_tags(&[
        "#鸿蒙迁移".into(),
        "鸿蒙迁移".into(),
        "  架构设计 ".into(),
        "#5B62F6".into(),
        "#fff".into(),
        "含 空格".into(),
        "".into(),
        "端侧离线".into(),
    ]);
    assert_eq!(normalized, vec!["鸿蒙迁移", "架构设计", "端侧离线"]);

    let dir_a = tempdir().unwrap();
    let db_path = dir_a.path().join("stellajot.db");
    let db = Database::open(&db_path, dir_a.path()).unwrap();
    assert_eq!(db.schema_version().unwrap(), LATEST_SCHEMA_VERSION);
    assert_eq!(LATEST_SCHEMA_VERSION, 18);

    // 2. 创建正式笔记 + 带标签便签 + 无标签短便签
    let n1 = db
        .create_note(
            "op-n1",
            CreateNoteInput {
                title: "鸿蒙架构方案".into(),
                body: "共享纯 Rust 领域核与双态窗口设计".into(),
                day: Some("2026-12-27".into()),
                color: "blue".into(),
                pinned_to_library: true,
                tags: vec!["#鸿蒙迁移".into(), "架构设计".into(), "#5B62F6".into()],
                ..Default::default()
            },
        )
        .unwrap();
    assert!(n1.pinned_to_library);
    assert_eq!(n1.tags, vec!["鸿蒙迁移", "架构设计"]);

    let n2 = db
        .create_note(
            "op-n2",
            CreateNoteInput {
                title: String::new(),
                body: "真机实测 2×4 万能卡片勾选速度".into(),
                day: Some("2026-12-28".into()),
                color: "mint".into(),
                pinned_to_library: false,
                tags: vec!["鸿蒙迁移".into()],
                ..Default::default()
            },
        )
        .unwrap();
    assert!(!n2.pinned_to_library);

    let untagged_short = db
        .create_note(
            "op-short",
            CreateNoteInput {
                title: String::new(),
                body: "买牛奶".into(),
                day: Some("2026-12-29".into()),
                color: "none".into(),
                pinned_to_library: false,
                tags: vec![],
                ..Default::default()
            },
        )
        .unwrap();

    // 3. list_tags & list_library_notes_by_kind 精准分离笔记/便签，无标签短便签不被漏滤
    let tags = db.list_tags().unwrap();
    assert_eq!(tags.len(), 2);
    assert_eq!(tags[0].tag, "鸿蒙迁移");
    assert_eq!(tags[0].count, 2);

    let notes_only = db.list_library_notes_by_kind(None, Some("note"), 50, 0).unwrap();
    assert_eq!(notes_only.len(), 1);
    assert_eq!(notes_only[0].id, n1.id);

    let stickies_only = db.list_library_notes_by_kind(None, Some("sticky"), 50, 0).unwrap();
    assert!(stickies_only.iter().any(|n| n.id == n2.id));
    assert!(stickies_only.iter().any(|n| n.id == untagged_short.id));
    assert!(!stickies_only.iter().any(|n| n.id == n1.id));

    let by_tag = db.list_library_notes(Some("鸿蒙迁移"), false, 50, 0).unwrap();
    assert_eq!(by_tag.len(), 2);

    // 3b. list_marked_days 忽略正式笔记（2026-12-27 仅有正式笔记 n1，不应出现空日历点）
    let marks = db.list_marked_days("2026-12-27", "2026-12-29", None, None).unwrap();
    assert!(!marks.iter().any(|m| m.day == "2026-12-27" && m.has_content));
    assert!(marks.iter().any(|m| m.day == "2026-12-28" && m.has_content));
    assert!(marks.iter().any(|m| m.day == "2026-12-29" && m.has_content));

    // 4. 标签自动进入全文搜索
    let hits = db
        .search(&SearchQuery {
            text: "架构设计".into(),
            ..Default::default()
        })
        .unwrap();
    assert!(hits.hits.iter().any(|h| h.source_id == n1.id));

    // 5. 更新标签与常驻态，并验证撤销栈完整还原
    let updated = db
        .update_note(
            "op-upd-n2",
            &n2.id,
            n2.version,
            NotePatch {
                pinned_to_library: Some(true),
                tags: Some(vec!["鸿蒙迁移".into(), "卡片".into()]),
                ..Default::default()
            },
        )
        .unwrap();
    assert!(updated.pinned_to_library);
    assert_eq!(updated.tags, vec!["鸿蒙迁移", "卡片"]);

    let batch = db.batch_id_for_operation("op-upd-n2").unwrap().unwrap();
    db.undo_batch(&batch).unwrap();
    let after_undo = db.get_note(&n2.id).unwrap();
    assert!(!after_undo.pinned_to_library);
    assert_eq!(after_undo.tags, vec!["鸿蒙迁移"]);

    // 6. 整理为笔记：不自动完成原便签、同日归并、建立双向 note_sources 来源关联
    let n3 = db
        .create_note(
            "op-n3",
            CreateNoteInput {
                title: "".into(),
                body: "同日第二条补充记录".into(),
                day: Some("2026-12-27".into()),
                color: "none".into(),
                pinned_to_library: false,
                tags: vec!["鸿蒙迁移".into()],
                local_only: false,
                searchable: true,
            },
        )
        .unwrap();
    let drafted = db
        .draft_note_from_selection("op-draft-1", &[n2.id.clone(), n3.id.clone()], None)
        .unwrap();
    assert!(drafted.pinned_to_library);
    assert!(drafted.day.is_none(), "整理出的正式笔记不挂归属日，不混回每日便签流");
    assert!(drafted.title.contains("鸿蒙迁移"));
    assert!(drafted.body.contains("2×4 万能卡片"));
    assert!(drafted.body.contains("同日第二条补充记录"));
    // 取消整理自动完成：原便签保持未完成且版本不漂移
    assert!(db.get_note(&n2.id).unwrap().completed_at.is_none());
    assert!(db.get_note(&n3.id).unwrap().completed_at.is_none());

    // 双向来源查询：笔记查来源便签 + 便签查派生笔记
    let sources = db.list_note_sources(&drafted.id).unwrap();
    assert_eq!(sources.len(), 2);
    assert!(sources.iter().any(|s| s.id == n2.id));
    assert!(sources.iter().any(|s| s.id == n3.id));
    let derived_for_n2 = db.list_derived_notes(Some(&n2.id)).unwrap();
    assert_eq!(derived_for_n2.len(), 1);
    assert_eq!(derived_for_n2[0].note_id, drafted.id);

    // 6b. P0-1：历史 searchable=false 便签整理后，派生笔记严格继承 searchable=false，绝不泄露进搜索
    let non_searchable = db
        .create_note(
            "op-hidden-src",
            CreateNoteInput {
                title: String::new(),
                body: "历史不参与搜索栗子茶秘方".into(),
                day: Some("2026-12-28".into()),
                color: "none".into(),
                pinned_to_library: false,
                tags: vec!["财务".into()],
                local_only: false,
                searchable: false,
            },
        )
        .unwrap();
    let hidden_draft = db
        .draft_note_from_selection(
            "op-draft-hidden",
            &[non_searchable.id.clone()],
            Some("保密汇总".into()),
        )
        .unwrap();
    assert!(!hidden_draft.searchable, "派生笔记必须继承 searchable=false");
    let leak_hits = db
        .search(&SearchQuery {
            text: "栗子茶秘方".into(),
            ..Default::default()
        })
        .unwrap();
    assert!(
        !leak_hits.hits.iter().any(|h| h.source_id == hidden_draft.id),
        "不参与搜索的来源整理后不得进入全文搜索"
    );

    // 6c. P0-2：纯图片便签整理后保留正文提示并独立复制附件，且撤销可完整回滚
    let img_sticky = db
        .create_note(
            "op-img-sticky",
            CreateNoteInput {
                title: String::new(),
                body: String::new(),
                day: Some("2026-12-28".into()),
                color: "none".into(),
                pinned_to_library: false,
                tags: vec!["截图".into()],
                ..Default::default()
            },
        )
        .unwrap();
    let store = AttachmentStore::new(dir_a.path()).unwrap();
    let png_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde";
    let src_att = store
        .add_from_bytes(
            &db,
            "op-att-1",
            AttachmentOwnerInput {
                note_id: Some(img_sticky.id.clone()),
                draft_id: None,
            },
            png_bytes,
            "png",
        )
        .unwrap();
    let img_draft = db
        .draft_note_from_selection(
            "op-draft-img",
            &[img_sticky.id.clone()],
            Some("纯图便签整理".into()),
        )
        .unwrap();
    assert!(!img_draft.body.trim().is_empty(), "纯图片便签整理后不得生成空白正文");
    let copied_atts = db.list_attachments(Some(&img_draft.id), None).unwrap();
    assert_eq!(copied_atts.len(), 1);
    assert_ne!(
        copied_atts[0].rel_path, src_att.rel_path,
        "派生笔记必须拥有独立附件文件副本，删除原便签不影响笔记阅读"
    );
    assert!(store.absolute(&copied_atts[0].rel_path).is_file());
    // 撤销整理：新笔记、复制附件与来源关联一并回滚
    let img_batch = db.batch_id_for_operation("op-draft-img").unwrap().unwrap();
    db.undo_batch(&img_batch).unwrap();
    assert!(db.get_note(&img_draft.id).unwrap().deleted_at.is_some());
    assert!(db.list_note_sources(&img_draft.id).unwrap().is_empty());
    assert!(db.list_derived_notes(Some(&img_sticky.id)).unwrap().is_empty());
    assert!(db.list_attachments(Some(&img_draft.id), None).unwrap().is_empty());

    // 6d. P0-4：超过 50 条便签显式返回校验错误，绝不静默截断
    let too_many: Vec<String> = (0..51).map(|i| format!("fake-id-{i}")).collect();
    let over_err = db
        .draft_note_from_selection("op-draft-over-50", &too_many, None)
        .unwrap_err();
    assert_eq!(over_err.code, "VALIDATION_ERROR");

    // 7. 单文件 ZIP 备份与跨端恢复保留常驻标记、标签与 note_sources 双向来源关联
    let backup_root = dir_a.path().join("backups");
    let backup = db.create_backup(Some(&backup_root)).unwrap();
    assert_eq!(backup.schema_version, 18);

    let dir_b = tempdir().unwrap();
    let restored_report = Database::restore_backup(&backup.backup_dir, dir_b.path()).unwrap();
    assert_eq!(restored_report.schema_version, 18);

    let db_b = Database::open(dir_b.path().join("stellajot.db"), dir_b.path()).unwrap();
    let restored_tags = db_b.list_tags().unwrap();
    assert!(restored_tags.iter().any(|t| t.tag == "鸿蒙迁移" && t.count >= 2));
    let restored_pinned = db_b.list_library_notes(None, true, 50, 0).unwrap();
    assert!(restored_pinned.iter().any(|n| n.id == n1.id));
    assert!(restored_pinned.iter().any(|n| n.id == drafted.id));
    let restored_sources = db_b.list_note_sources(&drafted.id).unwrap();
    assert_eq!(restored_sources.len(), 2);
}

#[test]
fn v16_manual_reorder_tag_batch_ops_and_mcp_notes_tags_provenance() {
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("v16.db"), dir.path()).unwrap();
    assert_eq!(db.schema_version().unwrap(), 18);

    // 1. 便签与正式笔记手动排序 + 新建置顶 + 单事务撤销
    let s1 = db
        .create_note(
            "op-s1",
            CreateNoteInput {
                body: "第一条便签".into(),
                day: Some("2026-12-28".into()),
                tags: vec!["待清理".into(), "保留".into()],
                ..Default::default()
            },
        )
        .unwrap();
    let s2 = db
        .create_note(
            "op-s2",
            CreateNoteInput {
                body: "第二条便签".into(),
                day: Some("2026-12-28".into()),
                tags: vec!["待清理".into(), "旧名".into()],
                ..Default::default()
            },
        )
        .unwrap();
    let reordered = db
        .reorder_notes("op-reorder-stickies", &[s2.id.clone(), s1.id.clone()])
        .unwrap();
    assert_eq!(reordered.len(), 2);
    assert_eq!(db.get_note(&s2.id).unwrap().sort_order, Some(1000.0));
    assert_eq!(db.get_note(&s1.id).unwrap().sort_order, Some(2000.0));
    // 新建便签在已手动排序的日期下自动获得 min - 1000（置顶）
    let s3 = db
        .create_note(
            "op-s3",
            CreateNoteInput {
                body: "新建置顶便签".into(),
                day: Some("2026-12-28".into()),
                tags: vec!["旧名".into(), "新名".into()],
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(s3.sort_order, Some(0.0));
    // 撤销排序恢复原 sort_order
    let reorder_batch = db.batch_id_for_operation("op-reorder-stickies").unwrap().unwrap();
    db.undo_batch(&reorder_batch).unwrap();
    assert_eq!(db.get_note(&s2.id).unwrap().sort_order, None);
    assert_eq!(db.get_note(&s1.id).unwrap().sort_order, None);

    // 2. 单标签重命名（自动去重合并）与批量移除标签（不删正文，且可一键撤销）
    let renamed = db.rename_tag("op-rename-tag", "旧名", "新名").unwrap();
    assert_eq!(renamed.updated_notes, 2);
    assert_eq!(db.get_note(&s2.id).unwrap().tags, vec!["待清理", "新名"]);
    // s3 原有 ["旧名", "新名"]，重命名后自动合并去重为 ["新名"]
    assert_eq!(db.get_note(&s3.id).unwrap().tags, vec!["新名"]);

    let deleted = db
        .delete_tags("op-del-tags", &["待清理".into(), "新名".into()])
        .unwrap();
    assert_eq!(deleted.updated_notes, 3);
    assert_eq!(db.get_note(&s1.id).unwrap().tags, vec!["保留"]);
    assert!(db.get_note(&s2.id).unwrap().tags.is_empty());
    assert_eq!(db.get_note(&s2.id).unwrap().body, "第二条便签", "批量删标签绝不删除便签正文");
    let del_batch = db.batch_id_for_operation("op-del-tags").unwrap().unwrap();
    db.undo_batch(&del_batch).unwrap();
    assert!(db.get_note(&s2.id).unwrap().tags.contains(&"待清理".to_string()));

    // 3. MCP 升级：list_tags 排除非公开记录、create/update/get_notes/get_note 标签与正式笔记、draft_note_from_selection 严守公开边界
    set_mcp_policy(&db, "op-mcp-on", true, true, true, None).unwrap();
    let rw = create_mcp_client(&db, "op-mcp-rw", "读写测试端", "read_write").unwrap();
    let hidden = db
        .create_note(
            "op-hidden-tag",
            CreateNoteInput {
                body: "仅本地记录".into(),
                day: Some("2026-12-28".into()),
                tags: vec!["绝密标签".into()],
                local_only: true,
                searchable: true,
                ..Default::default()
            },
        )
        .unwrap();
    let mcp_tags = call_tool(&db, None, Some(&rw.token), "list_tags", &json!({})).unwrap();
    let tag_names: Vec<String> = mcp_tags["tags"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["tag"].as_str().unwrap().to_string())
        .collect();
    assert!(tag_names.contains(&"保留".to_string()));
    assert!(!tag_names.contains(&"绝密标签".to_string()), "MCP list_tags 严禁泄露仅本地标签");

    let created_note = call_tool(
        &db,
        None,
        Some(&rw.token),
        "create_note",
        &json!({
            "title": "MCP 正式笔记",
            "body": "通过 MCP 创建的正式笔记",
            "pinnedToLibrary": true,
            "tags": ["产品规划", "MCP"]
        }),
    )
    .unwrap();
    let formal_id = created_note["note"]["id"].as_str().unwrap().to_string();
    assert_eq!(created_note["note"]["pinnedToLibrary"], json!(true));
    assert_eq!(created_note["note"]["tags"], json!(["产品规划", "MCP"]));

    let by_tag = call_tool(
        &db,
        None,
        Some(&rw.token),
        "get_notes",
        &json!({ "tag": "产品规划", "kind": "note" }),
    )
    .unwrap();
    assert_eq!(by_tag["count"], json!(1));
    assert_eq!(by_tag["notes"][0]["id"], json!(formal_id));

    // MCP draft_note_from_selection：公开便签成功整理并可双向查询，包含非公开便签返回 NOT_FOUND
    let drafted_mcp = call_tool(
        &db,
        None,
        Some(&rw.token),
        "draft_note_from_selection",
        &json!({ "sourceNoteIds": [s1.id, s2.id], "title": "MCP 整理文档" }),
    )
    .unwrap();
    let drafted_id = drafted_mcp["note"]["id"].as_str().unwrap().to_string();
    let detail = call_tool(&db, None, Some(&rw.token), "get_note", &json!({ "noteId": drafted_id })).unwrap();
    assert_eq!(detail["sources"].as_array().unwrap().len(), 2);
    let src_detail = call_tool(&db, None, Some(&rw.token), "get_note", &json!({ "noteId": s1.id })).unwrap();
    assert_eq!(src_detail["derivedNotes"][0]["noteId"], json!(drafted_id));

    let forbidden = call_tool(
        &db,
        None,
        Some(&rw.token),
        "draft_note_from_selection",
        &json!({ "sourceNoteIds": [s1.id, hidden.id] }),
    )
    .unwrap_err();
    assert_eq!(forbidden.error.code, "NOT_FOUND");

    // 4. 正式笔记与普通便签移入回收站后，list_trash_page 精准区分 pinned_to_library
    let formal_ver = db.get_note(&formal_id).unwrap().version;
    let sticky_ver = db.get_note(&s1.id).unwrap().version;
    db.delete_note("op-del-formal-trash", &formal_id, formal_ver).unwrap();
    db.delete_note("op-del-sticky-trash", &s1.id, sticky_ver).unwrap();
    let trash = db.list_trash_page(20, None).unwrap();
    let formal_entry = trash.entries.iter().find(|e| e.id == formal_id).unwrap();
    let sticky_entry = trash.entries.iter().find(|e| e.id == s1.id).unwrap();
    assert!(formal_entry.pinned_to_library, "回收站必须区分正式笔记标识");
    assert!(!sticky_entry.pinned_to_library, "回收站必须保持普通便签标识");
}

#[test]
fn v13_to_v16_migration_is_idempotent_and_preserves_existing_notes() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("v13.db");
    {
        let db = Database::open(&db_path, dir.path()).unwrap();
        db.create_note(
            "op-pre",
            CreateNoteInput {
                title: "旧版笔记".into(),
                body: "来自 v13 的便签正文".into(),
                day: Some("2026-12-20".into()),
                ..Default::default()
            },
        )
        .unwrap();
    }
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "DROP TABLE IF EXISTS note_sources;
             DROP TABLE IF EXISTS note_tags;
             DELETE FROM schema_migrations WHERE version >= 14;
             PRAGMA user_version = 13;",
        )
        .unwrap();
    }
    let reopened = Database::open(&db_path, dir.path()).unwrap();
    assert_eq!(reopened.schema_version().unwrap(), 18);
    let notes = reopened.list_notes(10, 0).unwrap();
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0].title, "旧版笔记");
    assert!(!notes[0].pinned_to_library);
    assert!(notes[0].tags.is_empty());
}

#[test]
fn tagged_only_library_query_excludes_untagged_and_defaults_to_porcelain() {
    let dir = tempdir().unwrap();
    let db = Database::open(&dir.path().join("tags_filter.db"), dir.path()).unwrap();
    assert_eq!(
        db.get_setting_json("window.theme").unwrap(),
        Some(serde_json::json!("porcelain"))
    );

    let tagged_note = db
        .create_note(
            "op-tn",
            CreateNoteInput {
                title: "有标签笔记".into(),
                body: "正文".into(),
                pinned_to_library: true,
                tags: vec!["架构".into()],
                ..Default::default()
            },
        )
        .unwrap();
    let _untagged_note = db
        .create_note(
            "op-un",
            CreateNoteInput {
                title: "无标签笔记".into(),
                body: "正文".into(),
                pinned_to_library: true,
                ..Default::default()
            },
        )
        .unwrap();
    let tagged_sticky = db
        .create_note(
            "op-ts",
            CreateNoteInput {
                body: "有标签便签".into(),
                day: Some("2026-12-31".into()),
                tags: vec!["灵感".into()],
                ..Default::default()
            },
        )
        .unwrap();
    let _untagged_sticky = db
        .create_note(
            "op-us",
            CreateNoteInput {
                body: "无标签便签".into(),
                day: Some("2026-12-31".into()),
                ..Default::default()
            },
        )
        .unwrap();

    let tagged_notes = db
        .list_library_notes_filtered(None, Some("note"), true, 50, 0)
        .unwrap();
    assert_eq!(tagged_notes.len(), 1);
    assert_eq!(tagged_notes[0].id, tagged_note.id);

    let tagged_stickies = db
        .list_library_notes_filtered(None, Some("sticky"), true, 50, 0)
        .unwrap();
    assert_eq!(tagged_stickies.len(), 1);
    assert_eq!(tagged_stickies[0].id, tagged_sticky.id);

    let all_notes = db
        .list_library_notes_filtered(None, Some("note"), false, 50, 0)
        .unwrap();
    assert_eq!(all_notes.len(), 2);
}
