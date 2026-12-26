//! v0.2.4 回收站安全、分页与一致性确认回归测试（对应设计稿 §1.6 / §6.2）。

use std::collections::HashSet;

use stellajot_lib::storage::attachments::AttachmentStore;
use stellajot_lib::storage::models::*;
use stellajot_lib::storage::Database;
use tempfile::tempdir;

fn setup() -> (tempfile::TempDir, Database) {
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("stellajot.db"), dir.path()).unwrap();
    (dir, db)
}

fn make_note(db: &Database, op: &str, title: &str) -> Note {
    db.create_note(
        op,
        CreateNoteInput {
            title: title.to_string(),
            body: format!("{title} 正文"),
            ..Default::default()
        },
    )
    .unwrap()
}

fn make_todo(db: &Database, op: &str, note_id: Option<&str>, title: &str) -> Item {
    db.create_item(
        op,
        CreateItemInput {
            note_id: note_id.map(str::to_string),
            kind: ItemKind::Todo,
            title: title.to_string(),
            plan_day: Some("2026-12-25".to_string()),
            local_only: true,
            searchable: false,
            ..Default::default()
        },
    )
    .unwrap()
}

#[test]
fn restored_child_item_survives_expired_and_full_purge_preserving_restrictions() {
    for purge_all in [false, true] {
        let (_dir, db) = setup();
        let note = make_note(&db, "n1", "含待办的便签");
        let item = make_todo(&db, "i1", Some(&note.id), "单独恢复的待办");

        db.delete_note("del-note", &note.id, note.version).unwrap();
        db.restore_from_trash("restore-item", "item", &item.id)
            .unwrap();

        let restored = db.get_item(&item.id).unwrap();
        assert!(restored.deleted_at.is_none());
        assert!(
            restored.note_id.is_none(),
            "父便签仍在回收站时单独恢复待办应解除失效 note_id"
        );
        assert!(restored.local_only, "不能放宽原有 local_only");
        assert!(!restored.searchable, "不能放宽原有 searchable");

        if !purge_all {
            db.set_setting("ret", "data.trash_retention_days", "0")
                .unwrap();
        }
        let preview = db.preview_purge_trash(purge_all).unwrap();
        assert_eq!(preview.notes, 1);
        assert_eq!(preview.items, 0);
        assert_eq!(preview.total, 1);

        let report = db
            .purge_trash_with_digest("purge", purge_all, Some(&preview.confirmation_digest))
            .unwrap();
        assert_eq!(report.notes, 1);
        assert_eq!(report.items, 0);

        let after = db.get_item(&item.id).unwrap();
        assert!(after.deleted_at.is_none());
        assert!(after.local_only);
        assert!(!after.searchable);
    }
}

#[test]
fn legacy_restored_child_item_still_pointing_to_trashed_note_is_protected_and_detached() {
    let (_dir, db) = setup();
    let note = make_note(&db, "n1", "旧库父便签");
    let item = make_todo(&db, "i1", Some(&note.id), "旧库已恢复待办");
    db.delete_note("del-note", &note.id, note.version).unwrap();

    // 模拟 v0.2.3 旧库状态：待办已被恢复（deleted_at IS NULL）但仍保留指向已删除父便签的 note_id。
    let raw_conn = rusqlite::Connection::open(db.database_path()).unwrap();
    raw_conn
        .execute(
            "UPDATE items SET deleted_at = NULL WHERE id = ?1",
            rusqlite::params![item.id],
        )
        .unwrap();
    drop(raw_conn);

    let preview = db.preview_purge_trash(true).unwrap();
    assert_eq!(preview.notes, 1);
    assert_eq!(preview.items, 0);
    assert_eq!(preview.protected_items, 1);

    let report = db
        .purge_trash_with_digest("purge-legacy", true, Some(&preview.confirmation_digest))
        .unwrap();
    assert_eq!(report.notes, 1);
    assert_eq!(report.items, 0);
    assert_eq!(report.protected_items, 1);

    let surviving = db.get_item(&item.id).unwrap();
    assert!(surviving.deleted_at.is_none());
    assert!(surviving.note_id.is_none());
    assert!(surviving.local_only);
    assert!(!surviving.searchable);
}

#[test]
fn attachment_cannot_be_restored_while_parent_note_is_in_trash() {
    let (dir, db) = setup();
    let store = AttachmentStore::new(dir.path()).unwrap();
    let note = make_note(&db, "n1", "带图便签");
    let att = store
        .add_from_bytes(
            &db,
            "a1",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note.id.clone()),
            },
            &[137, 80, 78, 71, 13, 10, 26, 10],
            "png",
        )
        .unwrap();
    db.delete_note("del-note", &note.id, note.version).unwrap();

    let err = db
        .restore_from_trash("restore-att", "attachment", &att.id)
        .unwrap_err();
    assert_eq!(err.code, "VALIDATION_ERROR");
    assert!(err.message.contains("请先恢复所属便签"));
    assert!(db.get_attachment(&att.id).unwrap().deleted_at.is_some());

    // 恢复父便签后附件随同恢复
    db.restore_from_trash("restore-note", "note", &note.id)
        .unwrap();
    assert!(db.get_attachment(&att.id).unwrap().deleted_at.is_none());
}

#[test]
fn trash_pagination_covers_101_entries_and_restores_last_item() {
    let (_dir, db) = setup();
    let mut created_ids = HashSet::new();
    for i in 0..101 {
        let note = make_note(&db, &format!("n-{i}"), &format!("条目 {i}"));
        db.delete_note(&format!("d-{i}"), &note.id, note.version)
            .unwrap();
        created_ids.insert(note.id);
    }

    let page1 = db.list_trash_page(100, None).unwrap();
    assert_eq!(page1.total, 101);
    assert_eq!(page1.entries.len(), 100);
    assert!(page1.next_cursor.is_some());

    let page2 = db
        .list_trash_page(100, page1.next_cursor.as_deref())
        .unwrap();
    assert_eq!(page2.total, 101);
    assert_eq!(page2.entries.len(), 1);
    assert!(page2.next_cursor.is_none());

    let seen: HashSet<String> = page1
        .entries
        .iter()
        .chain(page2.entries.iter())
        .map(|e| e.id.clone())
        .collect();
    assert_eq!(seen, created_ids);

    // 恢复第 101 条
    let last = &page2.entries[0];
    db.restore_from_trash("restore-101", &last.target_kind, &last.id)
        .unwrap();
    assert!(db.get_note(&last.id).unwrap().deleted_at.is_none());

    let preview = db.preview_purge_trash(true).unwrap();
    assert_eq!(preview.total, 100);
    assert_eq!(preview.notes, 100);
}

#[test]
fn purge_digest_rejects_added_replaced_or_redeleted_items_and_replays_idempotently() {
    let (_dir, db) = setup();
    let n1 = make_note(&db, "n1", "便签一");
    let n2 = make_note(&db, "n2", "便签二");
    db.delete_note("d1", &n1.id, n1.version).unwrap();

    // 1) 确认期间新增删除项 → 拒绝
    let preview1 = db.preview_purge_trash(true).unwrap();
    assert_eq!(preview1.total, 1);
    db.delete_note("d2", &n2.id, n2.version).unwrap();
    let err1 = db
        .purge_trash_with_digest("p1", true, Some(&preview1.confirmation_digest))
        .unwrap_err();
    assert_eq!(err1.code, "TRASH_CHANGED");
    assert_eq!(db.list_trash_page(10, None).unwrap().total, 2);

    // 2) 同数量替换（恢复 n2 再重新删除 n2，数量仍为 2 但版本与删除时间改变）→ 拒绝
    let preview2 = db.preview_purge_trash(true).unwrap();
    assert_eq!(preview2.total, 2);
    db.restore_from_trash("r2", "note", &n2.id).unwrap();
    let n2_reloaded = db.get_note(&n2.id).unwrap();
    db.delete_note("d2-again", &n2.id, n2_reloaded.version)
        .unwrap();
    let err2 = db
        .purge_trash_with_digest("p2", true, Some(&preview2.confirmation_digest))
        .unwrap_err();
    assert_eq!(err2.code, "TRASH_CHANGED");
    assert_eq!(db.list_trash_page(10, None).unwrap().total, 2);

    // 3) 刷新预览后确认成功，且同一 operation_id 重放返回原结果
    let preview3 = db.preview_purge_trash(true).unwrap();
    let report = db
        .purge_trash_with_digest("p3", true, Some(&preview3.confirmation_digest))
        .unwrap();
    assert_eq!(report.notes, 2);
    assert_eq!(db.list_trash_page(10, None).unwrap().total, 0);

    let replayed = db
        .purge_trash_with_digest("p3", true, Some(&preview3.confirmation_digest))
        .unwrap();
    assert_eq!(replayed.notes, 2);
}

#[test]
fn purge_single_trash_entry_protects_restored_items_and_checks_stale_deleted_at() {
    let (_dir, db) = setup();
    let n1 = make_note(&db, "n1", "待单删便签");
    let n2 = make_note(&db, "n2", "保留在回收站的便签");
    let item = make_todo(&db, "i1", Some(&n1.id), "已单独恢复的待办");

    db.delete_note("d1", &n1.id, n1.version).unwrap();
    db.delete_note("d2", &n2.id, n2.version).unwrap();
    db.restore_from_trash("r1", "item", &item.id).unwrap();

    let trashed_n1 = db.get_note(&n1.id).unwrap();
    let del_at = trashed_n1.deleted_at.unwrap();

    // 传入错误的 deleted_at → TRASH_CHANGED
    let stale_err = db
        .purge_trash_entry("single-stale", "note", &n1.id, del_at + 1)
        .unwrap_err();
    assert_eq!(stale_err.code, "TRASH_CHANGED");
    assert_eq!(db.list_trash_page(10, None).unwrap().total, 2);

    // 传入正确的 deleted_at → 仅删除 n1，保留 n2 与已恢复的待办
    let report = db
        .purge_trash_entry("single-ok", "note", &n1.id, del_at)
        .unwrap();
    assert_eq!(report.notes, 1);
    assert_eq!(report.items, 0);
    assert!(db.get_note(&n1.id).is_err());
    assert!(db.get_note(&n2.id).is_ok());
    assert!(db.get_item(&item.id).unwrap().deleted_at.is_none());
    assert_eq!(db.list_trash_page(10, None).unwrap().total, 1);
}
