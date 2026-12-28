use rusqlite::Connection;
use stellajot_lib::storage::migrations::LATEST_SCHEMA_VERSION;
use stellajot_lib::storage::models::{normalize_tags, CreateNoteInput, NotePatch, SearchQuery};
use stellajot_lib::storage::Database;
use tempfile::tempdir;

#[test]
fn v14_tags_normalization_library_queries_search_undo_and_zip_roundtrip() {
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
    assert_eq!(LATEST_SCHEMA_VERSION, 14);

    // 2. 创建带标签与常驻标记的笔记 + 普通便签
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

    // 3. list_tags & list_library_notes 精准聚合（单一真源）
    let tags = db.list_tags().unwrap();
    assert_eq!(tags.len(), 2);
    assert_eq!(tags[0].tag, "鸿蒙迁移");
    assert_eq!(tags[0].count, 2);

    let pinned_only = db.list_library_notes(None, true, 50, 0).unwrap();
    assert_eq!(pinned_only.len(), 1);
    assert_eq!(pinned_only[0].id, n1.id);

    let by_tag = db.list_library_notes(Some("鸿蒙迁移"), false, 50, 0).unwrap();
    assert_eq!(by_tag.len(), 2);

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

    // 6. 基于选中便签按需起草一篇常驻笔记初稿（原便签保持不变，同日便签归并到同一日期标题下）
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
        .draft_note_from_selection("op-draft-1", &[n1.id.clone(), n2.id.clone(), n3.id.clone()], None)
        .unwrap();
    assert!(drafted.pinned_to_library);
    assert!(drafted.day.is_none(), "整理出的正式笔记不挂归属日，不混回每日便签流");
    assert!(drafted.title.contains("鸿蒙迁移"));
    assert!(drafted.body.contains("鸿蒙架构方案"));
    assert!(drafted.body.contains("2×4 万能卡片"));
    assert!(drafted.body.contains("同日第二条补充记录"));
    // 2026-12-27 两条便签只生成 1 个日期标题 `## 2026-12-27`，不重复打印
    assert_eq!(drafted.body.matches("## 2026-12-27").count(), 1);
    assert_eq!(db.get_note(&n1.id).unwrap().body, n1.body);
    // 默认开关 notes.complete_sources_on_draft=true：来源便签 n2/n3 自动标为已完成，正式笔记 n1 保持未标记完成
    assert!(db.get_note(&n2.id).unwrap().completed_at.is_some());
    assert!(db.get_note(&n3.id).unwrap().completed_at.is_some());
    assert!(db.get_note(&n1.id).unwrap().completed_at.is_none());
    // 每日便签列表与按日导出不包含正式笔记（pinned_to_library=1）
    let day_stickies = db.day_notes("2026-12-27").unwrap();
    assert!(!day_stickies.iter().any(|n| n.id == n1.id));
    assert!(day_stickies.iter().any(|n| n.id == n3.id));
    assert!(db.day_notes("2026-12-28").unwrap().iter().any(|n| n.id == n2.id));

    // 关闭开关后再次起草：来源便签保持未完成
    db.set_setting("op-set-draft-off", "notes.complete_sources_on_draft", "false")
        .unwrap();
    let n4 = db
        .create_note(
            "op-n4",
            CreateNoteInput {
                title: "".into(),
                body: "关闭自动完成时的来源便签".into(),
                day: Some("2026-12-28".into()),
                color: "none".into(),
                pinned_to_library: false,
                tags: vec!["鸿蒙迁移".into()],
                local_only: false,
                searchable: true,
            },
        )
        .unwrap();
    let drafted2 = db
        .draft_note_from_selection("op-draft-2", &[n4.id.clone()], Some("保留未完成测试".into()))
        .unwrap();
    assert!(drafted2.pinned_to_library);
    assert!(db.get_note(&n4.id).unwrap().completed_at.is_none());

    // 7. 单文件 ZIP 备份与跨端恢复保留常驻标记、标签与 note_tags 索引
    let backup_root = dir_a.path().join("backups");
    let backup = db.create_backup(Some(&backup_root)).unwrap();
    assert_eq!(backup.schema_version, 14);

    let dir_b = tempdir().unwrap();
    let restored_report = Database::restore_backup(&backup.backup_dir, dir_b.path()).unwrap();
    assert_eq!(restored_report.schema_version, 14);

    let db_b = Database::open(dir_b.path().join("stellajot.db"), dir_b.path()).unwrap();
    let restored_tags = db_b.list_tags().unwrap();
    assert!(restored_tags.iter().any(|t| t.tag == "鸿蒙迁移" && t.count >= 2));
    let restored_pinned = db_b.list_library_notes(None, true, 50, 0).unwrap();
    assert!(restored_pinned.iter().any(|n| n.id == n1.id));
    assert!(restored_pinned.iter().any(|n| n.id == drafted.id));
}

#[test]
fn v13_to_v14_migration_is_idempotent_and_preserves_existing_notes() {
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
            "DROP TABLE IF EXISTS note_tags;
             DELETE FROM schema_migrations WHERE version >= 14;
             PRAGMA user_version = 13;",
        )
        .unwrap();
    }
    let reopened = Database::open(&db_path, dir.path()).unwrap();
    assert_eq!(reopened.schema_version().unwrap(), 14);
    let notes = reopened.list_notes(10, 0).unwrap();
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0].title, "旧版笔记");
    assert!(!notes[0].pinned_to_library);
    assert!(notes[0].tags.is_empty());
}
