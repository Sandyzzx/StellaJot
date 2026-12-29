//! WP-02 核心流程集成测试：直接通过公开的存储 API 验证
//! 幂等/版本冲突/并发、撤销、L04/L05、回收站、启动自检、R01 备份恢复、Markdown 导出与领域事件。
//! 全部使用真实 SQLite 文件库与真实附件文件，不 mock 存储。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use stellajot_lib::storage::attachments::AttachmentStore;
use stellajot_lib::storage::models::*;
use stellajot_lib::storage::{Database, EventSink};
use tempfile::tempdir;

// ---------------------------------------------------------------- 测试辅助

fn setup() -> (tempfile::TempDir, Database) {
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("stellajot.db"), dir.path()).unwrap();
    (dir, db)
}

fn create_note(db: &Database, op: &str, title: &str, body: &str) -> Note {
    db.create_note(
        op,
        CreateNoteInput {
            title: title.to_string(),
            body: body.to_string(),
            ..Default::default()
        },
    )
    .unwrap()
}

fn base_item(note_id: Option<&str>, kind: ItemKind, title: &str) -> CreateItemInput {
    CreateItemInput {
        note_id: note_id.map(str::to_string),
        kind,
        title: title.to_string(),
        original_day: None,
        plan_day: None,
        starts_at: None,
        ends_at: None,
        due_day: None,
        due_at: None,
        remind_at: None,
        remind_offset_min: None,
        repeat_rule: None,
        urgent: false,
        tz: "Asia/Shanghai".to_string(),
        local_only: false,
        searchable: true,
    }
}

fn todo_input(note_id: Option<&str>, title: &str, plan_day: &str) -> CreateItemInput {
    CreateItemInput {
        original_day: Some(plan_day.to_string()),
        plan_day: Some(plan_day.to_string()),
        ..base_item(note_id, ItemKind::Todo, title)
    }
}

fn proposal_input(
    target_kind: &str,
    target_id: &str,
    base_version: i64,
    patch_json: &str,
) -> CreateProposalInput {
    CreateProposalInput {
        kind: "edit".to_string(),
        target_kind: target_kind.to_string(),
        target_id: target_id.to_string(),
        base_version,
        anchor_json: None,
        sources_json: "[]".to_string(),
        patch_json: patch_json.to_string(),
        reason: Some("测试提案".to_string()),
        expires_at: None,
    }
}

fn copy_dir_all(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.path().is_dir() {
            copy_dir_all(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

fn collect_files(dir: &Path, out: &mut Vec<PathBuf>) {
    if !dir.is_dir() {
        return;
    }
    for entry in std::fs::read_dir(dir).unwrap() {
        let entry = entry.unwrap();
        let path = entry.path();
        if path.is_dir() {
            collect_files(&path, out);
        } else {
            out.push(path);
        }
    }
}

// ---------------------------------------------------------------- 幂等与版本冲突

#[test]
fn operation_id_replay_and_version_conflict() {
    let (_dir, db) = setup();
    let note = create_note(&db, "op-create", "报价", "周五前请老王确认报价单");
    assert_eq!(note.version, 1);

    // 同一 operationId 重放（即使入参不同）返回首次结果，绝不重复写入。
    let replay = db
        .create_note(
            "op-create",
            CreateNoteInput {
                title: "不该生效".into(),
                body: "不该写入".into(),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(replay.id, note.id);
    assert_eq!(replay.title, "报价");
    assert_eq!(db.count_all("notes").unwrap(), 1);
    assert_eq!(db.count_all("history").unwrap(), 1);
    let create_batch = db
        .batch_id_for_operation("op-create")
        .unwrap()
        .expect("成功操作应能反查批次");
    assert_eq!(db.list_history(&create_batch).unwrap().len(), 1);

    let updated = db
        .update_note(
            "op-update",
            &note.id,
            1,
            NotePatch {
                body: Some("改到周一".into()),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(updated.version, 2);
    let history_after_update = db.count_all("history").unwrap();
    assert_eq!(history_after_update, 2);

    let replay_update = db
        .update_note(
            "op-update",
            &note.id,
            1,
            NotePatch {
                body: Some("重放内容".into()),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(replay_update.version, 2);
    assert_eq!(replay_update.body, "改到周一");
    assert_eq!(db.count_all("history").unwrap(), history_after_update);
    assert_eq!(db.get_note(&note.id).unwrap().body, "改到周一");

    // 基于旧版本的提交：结构化冲突 + currentVersion，且不覆盖、不写历史、不占用 operationId。
    let err = db
        .update_note(
            "op-stale",
            &note.id,
            1,
            NotePatch {
                title: Some("旧窗口".into()),
                ..Default::default()
            },
        )
        .unwrap_err();
    assert_eq!(err.code, "VERSION_CONFLICT");
    assert_eq!(err.current_version, Some(2));
    assert!(err.message.contains("当前版本为 2"));
    assert_eq!(db.get_note(&note.id).unwrap().title, "报价");
    assert!(db.batch_id_for_operation("op-stale").unwrap().is_none());
    assert_eq!(db.count_all("history").unwrap(), history_after_update);

    // 空 operationId 被拒绝。
    let empty = db
        .update_note("   ", &note.id, 2, NotePatch::default())
        .unwrap_err();
    assert_eq!(empty.code, "VALIDATION_ERROR");
}

#[test]
fn concurrent_same_operation_id_and_same_base_version() {
    let (_dir, db) = setup();
    let db = Arc::new(db);

    // 1) 同一 operationId 并发提交：所有调用返回同一对象，只落一条记录。
    let mut handles = Vec::new();
    for _ in 0..6 {
        let db = Arc::clone(&db);
        handles.push(std::thread::spawn(move || {
            db.create_note(
                "op-concurrent-same",
                CreateNoteInput {
                    body: "并发提交".into(),
                    ..Default::default()
                },
            )
            .unwrap()
        }));
    }
    let notes: Vec<Note> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    let note_id = notes[0].id.clone();
    assert!(notes.iter().all(|n| n.id == note_id && n.version == 1));
    assert_eq!(db.count_all("notes").unwrap(), 1);
    assert_eq!(db.count_all("history").unwrap(), 1);

    // 2) 不同 operationId、同一 baseVersion 并发：恰好一个赢家，其余得到当前版本。
    let base_version = db.get_note(&note_id).unwrap().version;
    let mut handles = Vec::new();
    for i in 0..8 {
        let db = Arc::clone(&db);
        let id = note_id.clone();
        handles.push(std::thread::spawn(move || {
            let title = format!("窗口 {i} 的修改");
            let result = db.update_note(
                &format!("op-race-{i}"),
                &id,
                base_version,
                NotePatch {
                    title: Some(title.clone()),
                    ..Default::default()
                },
            );
            (title, result)
        }));
    }
    let mut winners: Vec<String> = Vec::new();
    let mut conflicts = 0;
    for handle in handles {
        let (title, result) = handle.join().unwrap();
        match result {
            Ok(note) => {
                assert_eq!(note.version, base_version + 1);
                winners.push(title);
            }
            Err(err) => {
                assert_eq!(err.code, "VERSION_CONFLICT");
                assert_eq!(err.current_version, Some(base_version + 1));
                conflicts += 1;
            }
        }
    }
    assert_eq!(winners.len(), 1, "同一基准版本只能有一个写入成功");
    assert_eq!(conflicts, 7);
    let current = db.get_note(&note_id).unwrap();
    assert_eq!(current.version, base_version + 1);
    assert_eq!(current.title, winners[0]);
    // 8 次竞争只有 1 条成功历史 + 之前 1 条创建历史
    assert_eq!(db.count_all("history").unwrap(), 2);
}

// ---------------------------------------------------------------- 撤销

#[test]
fn undo_batch_restores_and_conflicts_after_later_edit() {
    let (_dir, db) = setup();
    let note = create_note(&db, "op-n", "原标题", "原正文");
    let updated = db
        .update_note(
            "op-u",
            &note.id,
            1,
            NotePatch {
                title: Some("新标题".into()),
                body: Some("新正文".into()),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(updated.version, 2);
    let batch = db.batch_id_for_operation("op-u").unwrap().unwrap();

    let undone = db.undo_batch(&batch).unwrap();
    assert_eq!(undone.source_batch_id, batch);
    assert_eq!(undone.restored.len(), 1);
    assert_eq!(undone.restored[0].target_kind, "note");
    assert_eq!(undone.restored[0].target_id, note.id);
    assert_eq!(undone.restored[0].version, 3);
    let restored = db.get_note(&note.id).unwrap();
    assert_eq!(restored.title, "原标题");
    assert_eq!(restored.body, "原正文");
    assert_eq!(restored.version, 3);

    // 检索投影随撤销同步回退
    let old_hits = db
        .search(&SearchQuery {
            text: "原正文".into(),
            ..Default::default()
        })
        .unwrap();
    assert!(old_hits.hits.iter().any(|h| h.source_id == note.id));
    let new_hits = db
        .search(&SearchQuery {
            text: "新正文".into(),
            ..Default::default()
        })
        .unwrap();
    assert!(new_hits.hits.is_empty());

    // 撤销后再次手改，原批次不能再撤销，且不覆盖新内容。
    let edited = db
        .update_note(
            "op-e",
            &note.id,
            3,
            NotePatch {
                body: Some("再次手改".into()),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(edited.version, 4);
    let err = db.undo_batch(&batch).unwrap_err();
    assert_eq!(err.code, "UNDO_CONFLICT");
    assert_eq!(err.current_version, Some(4));
    assert_eq!(db.get_note(&note.id).unwrap().body, "再次手改");

    let missing = db.undo_batch("no-such-batch").unwrap_err();
    assert_eq!(missing.code, "NOT_FOUND");
}

#[test]
fn undo_soft_delete_batch_restores_note_item_attachment_and_rejects_partial_change() {
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("t.db"), dir.path()).unwrap();
    let store = AttachmentStore::new(dir.path()).unwrap();
    let note = create_note(&db, "op-n", "带图的便签", "正文");
    let item = db
        .create_item("op-i", todo_input(Some(&note.id), "跟进报价", "2026-12-21"))
        .unwrap();
    let attachment = store
        .add_from_bytes(
            &db,
            "op-a",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note.id.clone()),
            },
            b"image-bytes-r01",
            "png",
        )
        .unwrap();

    db.delete_note("op-del", &note.id, note.version).unwrap();
    let batch = db.batch_id_for_operation("op-del").unwrap().unwrap();
    let history = db.list_history(&batch).unwrap();
    assert_eq!(history.len(), 3, "级联软删除应记录便签/待办/附件三条历史");

    let undone = db.undo_batch(&batch).unwrap();
    assert_eq!(undone.restored.len(), 3);
    let restored_note = db.get_note(&note.id).unwrap();
    assert!(restored_note.deleted_at.is_none());
    assert_eq!(restored_note.version, 3);
    let restored_item = db.get_item(&item.id).unwrap();
    assert!(restored_item.deleted_at.is_none());
    assert_eq!(restored_item.version, 3);
    let restored_attachment = db.get_attachment(&attachment.id).unwrap();
    assert!(restored_attachment.deleted_at.is_none());
    assert_eq!(restored_attachment.version, 3);
    assert!(db.list_trash(50).unwrap().is_empty());
    let hits = db
        .search(&SearchQuery {
            text: "跟进报价".into(),
            ..Default::default()
        })
        .unwrap();
    assert!(hits.hits.iter().any(|h| h.source_id == item.id));

    // 再次整批删除 → 单独恢复待办（版本变化）→ 撤销整批删除必须整体拒绝。
    db.delete_note("op-del-2", &note.id, restored_note.version)
        .unwrap();
    let batch2 = db.batch_id_for_operation("op-del-2").unwrap().unwrap();
    db.restore_from_trash("op-restore-item", "item", &item.id)
        .unwrap();
    let err = db.undo_batch(&batch2).unwrap_err();
    assert_eq!(err.code, "UNDO_CONFLICT");
    assert_eq!(err.current_version, Some(5));
    assert!(db.get_note(&note.id).unwrap().deleted_at.is_some());
    assert!(db.get_attachment(&attachment.id).unwrap().deleted_at.is_some());
    assert!(db.get_item(&item.id).unwrap().deleted_at.is_none());
}

// ---------------------------------------------------------------- L04 / L05 冲突与提案

#[test]
fn l04_two_window_conflict_old_proposal_and_undo_conflict() {
    let (_dir, db) = setup();
    let note = create_note(&db, "op-n", "报价评审", "周五 16:00 前确认");

    // 窗口 A 基于 v1 写入成功 → v2。
    let a = db
        .update_note(
            "op-win-a",
            &note.id,
            1,
            NotePatch {
                title: Some("报价评审（A 已确认）".into()),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(a.version, 2);

    // 窗口 B 仍基于 v1 写入：冲突，带 currentVersion，不覆盖 A。
    let conflict = db
        .update_note(
            "op-win-b",
            &note.id,
            1,
            NotePatch {
                title: Some("B 的草稿".into()),
                ..Default::default()
            },
        )
        .unwrap_err();
    assert_eq!(conflict.code, "VERSION_CONFLICT");
    assert_eq!(conflict.current_version, Some(2));
    assert_eq!(db.get_note(&note.id).unwrap().title, "报价评审（A 已确认）");

    // 过时提案：基于 v1 创建直接被拒绝。
    let stale_create = db
        .create_proposal("op-p0", proposal_input("note", &note.id, 1, r#"{"title":"过时提案"}"#))
        .unwrap_err();
    assert_eq!(stale_create.code, "VERSION_CONFLICT");
    assert_eq!(stale_create.current_version, Some(2));

    // 基于 v2 创建提案 → 用户随后手改到 v3 → 提案失效，不能采纳。
    let proposal = db
        .create_proposal(
            "op-p1",
            proposal_input("note", &note.id, 2, r#"{"title":"AI 建议标题"}"#),
        )
        .unwrap();
    assert_eq!(proposal.status, "pending");
    let manual = db
        .update_note(
            "op-win-a-2",
            &note.id,
            2,
            NotePatch {
                body: Some("用户手动补充".into()),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(manual.version, 3);
    let invalidated = db
        .list_proposals(Some("invalidated"), Some("note"), Some(&note.id))
        .unwrap();
    assert_eq!(invalidated.len(), 1);
    assert_eq!(invalidated[0].id, proposal.id);
    let accept_old = db.accept_proposal("op-accept-old", &proposal.id, 2).unwrap_err();
    assert_eq!(accept_old.code, "VALIDATION_ERROR");
    assert_eq!(db.get_note(&note.id).unwrap().title, "报价评审（A 已确认）");

    // 基于 v3 新建提案并采纳 → v4；撤销采纳 → v5 且提案恢复 pending。
    let proposal2 = db
        .create_proposal(
            "op-p2",
            proposal_input(
                "note",
                &note.id,
                3,
                r#"{"title":"AI 建议标题 v2","body":"AI 重写正文"}"#,
            ),
        )
        .unwrap();
    let accepted = db.accept_proposal("op-accept", &proposal2.id, 3).unwrap();
    assert_eq!(accepted.status, "accepted");
    let after_accept = db.get_note(&note.id).unwrap();
    assert_eq!(after_accept.version, 4);
    assert_eq!(after_accept.title, "AI 建议标题 v2");
    assert_eq!(after_accept.body, "AI 重写正文");

    let accept_batch = db.batch_id_for_operation("op-accept").unwrap().unwrap();
    let undone = db.undo_batch(&accept_batch).unwrap();
    assert!(undone
        .restored
        .iter()
        .any(|t| t.target_kind == "note" && t.version == 5));
    let after_undo = db.get_note(&note.id).unwrap();
    assert_eq!(after_undo.version, 5);
    assert_eq!(after_undo.title, "报价评审（A 已确认）");
    assert_eq!(after_undo.body, "用户手动补充");
    let proposals = db
        .list_proposals(None, Some("note"), Some(&note.id))
        .unwrap();
    let p2_after_undo = proposals.iter().find(|p| p.id == proposal2.id).unwrap();
    assert_eq!(p2_after_undo.status, "pending", "撤销采纳应恢复提案待查看状态");

    // 撤销后的提案基准版本仍是 v3，而便签已是 v5：再次采纳给出冲突而不是静默套用。
    let re_accept = db.accept_proposal("op-accept-re", &proposal2.id, 3).unwrap_err();
    assert_eq!(re_accept.code, "VERSION_CONFLICT");
    assert_eq!(re_accept.current_version, Some(5));

    // 重新基于 v5 建提案并采纳（v6）→ 再手改（v7）→ 撤销采纳冲突。
    let proposal3 = db
        .create_proposal(
            "op-p3",
            proposal_input("note", &note.id, 5, r#"{"body":"AI 第三次建议"}"#),
        )
        .unwrap();
    let accept3 = db.accept_proposal("op-accept-3", &proposal3.id, 5).unwrap();
    assert_eq!(accept3.status, "accepted");
    assert_eq!(db.get_note(&note.id).unwrap().version, 6);
    let accept3_batch = db.batch_id_for_operation("op-accept-3").unwrap().unwrap();
    let manual7 = db
        .update_note(
            "op-win-final",
            &note.id,
            6,
            NotePatch {
                title: Some("最终人工标题".into()),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(manual7.version, 7);
    let undo_err = db.undo_batch(&accept3_batch).unwrap_err();
    assert_eq!(undo_err.code, "UNDO_CONFLICT");
    assert_eq!(undo_err.current_version, Some(7));
    let final_note = db.get_note(&note.id).unwrap();
    assert_eq!(final_note.title, "最终人工标题");
    assert_eq!(final_note.body, "AI 第三次建议");
}

#[test]
fn l05_independent_item_proposals_invalidated_by_complete_and_defer() {
    let (_dir, db) = setup();

    // 完成：独立待办（不挂便签）上的提案立即失效。
    let to_complete = db
        .create_item("op-i1", todo_input(None, "提交报价单", "2026-12-21"))
        .unwrap();
    let p1 = db
        .create_proposal(
            "op-p1",
            proposal_input("item", &to_complete.id, 1, r#"{"title":"提交最终报价单"}"#),
        )
        .unwrap();
    let completed = db
        .complete_item("op-done", &to_complete.id, to_complete.version)
        .unwrap();
    assert_eq!(completed.status, ItemStatus::Done);
    assert_eq!(completed.version, 2);
    assert!(db
        .list_proposals(Some("pending"), Some("item"), Some(&to_complete.id))
        .unwrap()
        .is_empty());
    let p1_after = db
        .list_proposals(None, Some("item"), Some(&to_complete.id))
        .unwrap()
        .into_iter()
        .find(|p| p.id == p1.id)
        .unwrap();
    assert_eq!(p1_after.status, "invalidated");
    let accept1 = db.accept_proposal("op-a1", &p1.id, 1).unwrap_err();
    assert_eq!(accept1.code, "VALIDATION_ERROR");

    // 改期：只动计划日与改期次数，截止/提醒/原计划日不变；提案同样失效。
    let remind_at = 1_797_000_000_000i64;
    let mut defer_input = todo_input(None, "准备周会材料", "2026-12-21");
    defer_input.due_day = Some("2026-12-25".into());
    defer_input.remind_at = Some(remind_at);
    let to_defer = db.create_item("op-i2", defer_input).unwrap();
    let p2 = db
        .create_proposal(
            "op-p2",
            proposal_input("item", &to_defer.id, 1, r#"{"planDay":"2026-12-27"}"#),
        )
        .unwrap();
    let deferred = db
        .defer_item("op-defer", &to_defer.id, to_defer.version, "2026-12-23")
        .unwrap();
    assert_eq!(deferred.version, 2);
    assert_eq!(deferred.plan_day.as_deref(), Some("2026-12-23"));
    assert_eq!(deferred.original_day.as_deref(), Some("2026-12-21"));
    assert_eq!(deferred.due_day.as_deref(), Some("2026-12-25"));
    assert_eq!(deferred.due_at, None);
    assert_eq!(deferred.remind_at, Some(remind_at));
    assert_eq!(deferred.manual_defers, 1);
    let p2_after = db
        .list_proposals(None, Some("item"), Some(&to_defer.id))
        .unwrap()
        .into_iter()
        .find(|p| p.id == p2.id)
        .unwrap();
    assert_eq!(p2_after.status, "invalidated");
    let accept2 = db.accept_proposal("op-a2", &p2.id, 1).unwrap_err();
    assert_eq!(accept2.code, "VALIDATION_ERROR");

    // 手动更新同样让 pending 提案失效；忽略后的提案不可再采纳。
    let p3 = db
        .create_proposal(
            "op-p3",
            proposal_input("item", &to_defer.id, 2, r#"{"title":"AI 标题"}"#),
        )
        .unwrap();
    let mut patch = ItemPatch::default();
    patch.title = Some("用户手改标题".into());
    let edited = db.update_item("op-edit-item", &to_defer.id, 2, patch).unwrap();
    assert_eq!(edited.version, 3);
    let p3_after = db
        .list_proposals(None, Some("item"), Some(&to_defer.id))
        .unwrap()
        .into_iter()
        .find(|p| p.id == p3.id)
        .unwrap();
    assert_eq!(p3_after.status, "invalidated");

    let p4 = db
        .create_proposal(
            "op-p4",
            proposal_input("item", &to_defer.id, 3, r#"{"title":"另一条建议"}"#),
        )
        .unwrap();
    let ignored = db.ignore_proposal("op-ignore", &p4.id, 3).unwrap();
    assert_eq!(ignored.status, "ignored");
    let accept4 = db.accept_proposal("op-a4", &p4.id, 3).unwrap_err();
    assert_eq!(accept4.code, "VALIDATION_ERROR");
    assert_eq!(db.get_item(&to_defer.id).unwrap().title, "用户手改标题");
}

// ---------------------------------------------------------------- 回收站

#[test]
fn trash_delete_restore_purge_with_cascade_and_file_cleanup() {
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("t.db"), dir.path()).unwrap();
    let store = AttachmentStore::new(dir.path()).unwrap();
    let note = create_note(&db, "op-n", "带附件便签", "周五前确认报价单");
    let item = db
        .create_item("op-i", todo_input(Some(&note.id), "确认报价单", "2026-12-21"))
        .unwrap();
    let attachment = store
        .add_from_bytes(
            &db,
            "op-a",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note.id.clone()),
            },
            b"image-bytes",
            "png",
        )
        .unwrap();
    assert!(db.attachment_exists(&attachment.rel_path));

    // 软删除：便签、子待办、附件同一时间戳进入回收站；原图保留在磁盘。
    db.delete_note("op-del", &note.id, note.version).unwrap();
    let trash = db.list_trash(50).unwrap();
    assert_eq!(trash.len(), 3);
    let note_entry = trash.iter().find(|e| e.target_kind == "note").unwrap();
    let ttl = 30 * 24 * 60 * 60 * 1000i64;
    assert_eq!(note_entry.expires_at, note_entry.deleted_at + ttl);
    assert!(db.list_notes(50, 0).unwrap().is_empty());
    assert!(db.list_items(ItemFilter::default()).unwrap().is_empty());
    assert!(db.list_attachments(Some(&note.id), None).unwrap().is_empty());
    assert!(db.attachment_exists(&attachment.rel_path), "软删除保留原图以便恢复");
    assert!(
        db.search(&SearchQuery {
            text: "报价".into(),
            ..Default::default()
        })
        .unwrap()
        .hits
        .is_empty(),
        "回收站内容立即退出搜索"
    );
    // 删除动作提升策略版本（供作业/提案失效使用）。
    assert!(db.policy_version().unwrap() >= 2);

    // 恢复便签：只恢复同一批次删除的派生对象。
    db.restore_from_trash("op-restore", "note", &note.id).unwrap();
    let restored_note = db.get_note(&note.id).unwrap();
    assert!(restored_note.deleted_at.is_none());
    assert_eq!(restored_note.version, 3);
    let restored_item = db.get_item(&item.id).unwrap();
    assert!(restored_item.deleted_at.is_none());
    assert_eq!(restored_item.version, 3);
    let restored_attachment = db.get_attachment(&attachment.id).unwrap();
    assert!(restored_attachment.deleted_at.is_none());
    assert_eq!(restored_attachment.version, 3);
    assert!(db.list_trash(50).unwrap().is_empty());
    let hits = db
        .search(&SearchQuery {
            text: "报价".into(),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(hits.hits.len(), 2, "便签与子待办的检索投影应随恢复重建");

    // 单独删除子待办，再删除便签：恢复便签不应复活更早单独删除的待办。
    db.delete_item("op-del-item", &item.id, restored_item.version)
        .unwrap();
    db.delete_note("op-del-2", &note.id, restored_note.version)
        .unwrap();
    let trash2 = db.list_trash(50).unwrap();
    assert_eq!(trash2.iter().filter(|e| e.target_kind == "note").count(), 1);
    assert_eq!(trash2.iter().filter(|e| e.target_kind == "item").count(), 1);
    db.restore_from_trash("op-restore-2", "note", &note.id).unwrap();
    assert!(db.get_note(&note.id).unwrap().deleted_at.is_none());
    assert!(db.get_attachment(&attachment.id).unwrap().deleted_at.is_none());
    assert!(
        db.get_item(&item.id).unwrap().deleted_at.is_some(),
        "不同批次的删除不应被一起复活"
    );
    let trash3 = db.list_trash(50).unwrap();
    assert_eq!(trash3.len(), 1);
    assert_eq!(trash3[0].target_kind, "item");

    // 常规清理只处理超过 30 天的记录：刚删的待办保留。
    let keep = db.purge_trash("op-purge-keep", false).unwrap();
    assert_eq!((keep.notes, keep.items, keep.attachments, keep.files_removed), (0, 0, 0, 0));
    assert_eq!(db.list_trash(50).unwrap().len(), 1);

    // 清空回收站：彻底删除待办行与历史 pending 提案。
    let all = db.purge_trash("op-purge-all", true).unwrap();
    assert_eq!(all.items, 1);
    assert_eq!(all.notes, 0);
    assert!(db.list_trash(50).unwrap().is_empty());
    assert_eq!(db.get_item(&item.id).unwrap_err().code, "NOT_FOUND");
    assert!(db.attachment_exists(&attachment.rel_path), "仍在使用的附件文件不能删除");

    // 删除便签 → 清空回收站：数据库行与附件文件一并清除。
    let note_now = db.get_note(&note.id).unwrap();
    db.delete_note("op-del-3", &note.id, note_now.version).unwrap();
    let all2 = db.purge_trash("op-purge-all-2", true).unwrap();
    assert_eq!(all2.notes, 1);
    assert_eq!(all2.attachments, 1);
    assert!(all2.files_removed >= 1, "附件文件应从受控目录删除：{all2:?}");
    assert!(!db.attachment_exists(&attachment.rel_path));
    assert_eq!(db.get_attachment(&attachment.id).unwrap_err().code, "NOT_FOUND");
    assert_eq!(db.count_all("notes").unwrap(), 0);
    assert_eq!(db.count_all("attachments").unwrap(), 0);

    // 保留天数到期后由常规清理处理。
    let old = create_note(&db, "op-old", "过期便签", "到期清理");
    db.delete_note("op-del-old", &old.id, old.version).unwrap();
    db.set_setting("op-set-retention", "data.trash_retention_days", "0")
        .unwrap();
    let expired = db.purge_trash("op-purge-expired", false).unwrap();
    assert_eq!(expired.notes, 1);
    assert!(db.list_trash(50).unwrap().is_empty());
}

// ---------------------------------------------------------------- 启动自检

#[test]
fn startup_reconciliation_requeues_ocr_interrupts_agent_and_cleans_files() {
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("t.db"), dir.path()).unwrap();
    let store = AttachmentStore::new(dir.path()).unwrap();
    let note = create_note(&db, "op-n", "自检", "正文");
    let attachment = store
        .add_from_bytes(
            &db,
            "op-a",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note.id.clone()),
            },
            b"image-bytes",
            "png",
        )
        .unwrap();
    let pending = db.list_pending_ocr_jobs(10).unwrap();
    assert_eq!(pending.len(), 1);
    let claimed = db.claim_ocr_job(&pending[0].id).unwrap().unwrap();
    assert_eq!(claimed.state, "running");
    assert_eq!(claimed.attempts, 1);
    // 同一作业不能被第二个消费者重复认领。
    assert!(db.claim_ocr_job(&pending[0].id).unwrap().is_none());

    let agent = db
        .enqueue_agent_job(
            "op-agent",
            "prep",
            &format!("{{\"noteId\":\"{}\"}}", note.id),
            "agent:prep:r01",
        )
        .unwrap();
    assert_eq!(agent.state, "queued");

    let root = dir.path().join("attachments");
    std::fs::create_dir_all(root.join(".tmp")).unwrap();
    std::fs::write(root.join(".tmp").join("leftover.part"), b"partial").unwrap();
    let orphan_dir = root.join("2026").join("01");
    std::fs::create_dir_all(&orphan_dir).unwrap();
    std::fs::write(orphan_dir.join("orphan.png"), b"orphan").unwrap();

    let report = db.reconcile_on_startup().unwrap();
    assert_eq!(report.ocr_requeued, 1);
    assert_eq!(report.agent_interrupted, 1);
    assert!(report.temp_files_removed >= 2, "{report:?}");

    let requeued = db.list_pending_ocr_jobs(10).unwrap();
    assert_eq!(requeued.len(), 1);
    assert_eq!(requeued[0].id, claimed.id);
    assert_eq!(requeued[0].attempts, 1, "重新入队保留尝试次数，便于诊断");
    let agent_after = db
        .list_jobs(Some("agent"), None, 10)
        .unwrap()
        .into_iter()
        .find(|j| j.id == agent.id)
        .unwrap();
    assert_eq!(agent_after.state, "interrupted");
    assert_eq!(agent_after.error_code.as_deref(), Some("APP_RESTARTED"));
    assert!(root.join(".tmp").is_dir(), "保留 .tmp 目录本身");
    assert!(!root.join(".tmp").join("leftover.part").exists());
    assert!(!orphan_dir.join("orphan.png").exists());
    assert!(
        db.attachment_exists(&attachment.rel_path),
        "已登记附件不能被当成孤立文件清理"
    );

    // 自检幂等：第二次运行没有需要恢复的内容。
    let second = db.reconcile_on_startup().unwrap();
    assert_eq!(second.ocr_requeued, 0);
    assert_eq!(second.agent_interrupted, 0);
    assert_eq!(second.temp_files_removed, 0);
}

// ---------------------------------------------------------------- R01 备份 / 恢复

#[test]
fn r01_backup_and_restore_into_empty_dir_preserves_truth() {
    let source = tempdir().unwrap();
    let db = Database::open(source.path().join("stellajot.db"), source.path()).unwrap();
    let store = AttachmentStore::new(source.path()).unwrap();

    let note = db
        .create_note(
            "op-n",
            CreateNoteInput {
                title: "报价评审".into(),
                body: "周五前请老王确认报价单".into(),
                day: Some("2026-12-18".into()),
                ..Default::default()
            },
        )
        .unwrap();
    let remind_at = 1_797_000_000_000i64;
    let mut note_item_input = todo_input(Some(&note.id), "确认报价单", "2026-12-18");
    note_item_input.due_day = Some("2026-12-18".into());
    note_item_input.remind_at = Some(remind_at);
    let note_item = db.create_item("op-i1", note_item_input).unwrap();
    let mut standalone_input = todo_input(None, "独立待办：回复张伟", "2026-12-19");
    standalone_input.remind_at = Some(remind_at + 60_000);
    let standalone = db.create_item("op-i2", standalone_input).unwrap();

    // 图片附件 + 真实 OCR 文本（通过标准写回路径）。
    let attachment = store
        .add_from_bytes(
            &db,
            "op-a-ocr",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note.id.clone()),
            },
            b"real-image-bytes-for-r01",
            "png",
        )
        .unwrap();
    let applied = db
        .apply_ocr_result(
            "op-ocr",
            &attachment.id,
            attachment.version,
            &attachment.digest,
            OcrPayload {
                text: "张伟\n请老王确认报价单".into(),
                lines_json: "[]".into(),
                model_version: "pp-ocrv6-tiny".into(),
                status: "done".into(),
            },
        )
        .unwrap();
    assert!(applied.applied);

    // 仍在排队的 OCR 附件：作业不应进入备份，但附件与文件要保留。
    let queued_attachment = store
        .add_from_bytes(
            &db,
            "op-a-queued",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note.id.clone()),
            },
            b"queued-image-bytes",
            "png",
        )
        .unwrap();

    // 回收站中的便签与图片：备份应完整保留，还原后还能从回收站恢复出原图。
    let trashed = create_note(&db, "op-trash", "已删便签", "回收站里的内容");
    let trashed_attachment = store
        .add_from_bytes(
            &db,
            "op-a-trash",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(trashed.id.clone()),
            },
            b"trashed-image-bytes",
            "png",
        )
        .unwrap();
    db.delete_note("op-del-trash", &trashed.id, trashed.version)
        .unwrap();

    let policy_before = db.policy_version().unwrap();
    let backups_root = tempdir().unwrap();
    let report = db.create_backup(Some(backups_root.path())).unwrap();
    println!(
        "[R01] backup dir={} attachments={} bytes={} retained={}",
        report.backup_dir, report.attachment_count, report.total_bytes, report.retained
    );
    assert_eq!(report.schema_version, 17);
    assert_eq!(report.attachment_count, 3);
    assert_eq!(report.retained, 1);
    assert_eq!(report.format, "zip");
    assert!(Path::new(&report.backup_dir).is_file());
    let manifest: serde_json::Value = {
        let mut zr = stellajot_lib::storage::zip_archive::ZipReader::open(
            std::fs::File::open(&report.backup_dir).unwrap(),
        )
        .unwrap();
        serde_json::from_slice(&zr.read_entry_bytes("backup_manifest.json", 4 * 1024 * 1024).unwrap())
            .unwrap()
    };
    assert_eq!(manifest["attachments"].as_array().unwrap().len(), 3);
    for entry in manifest["attachments"].as_array().unwrap() {
        assert_eq!(entry["sha256"].as_str().unwrap().len(), 64);
    }

    // 1) 还原到空目录
    let empty = tempdir().unwrap();
    let restore = Database::restore_backup(&report.backup_dir, empty.path()).unwrap();
    println!(
        "[R01] restore empty: attachments={} snapshot={}",
        restore.attachment_count, restore.snapshot_dir
    );
    assert_eq!(restore.schema_version, 17);
    assert_eq!(restore.attachment_count, 3);
    assert!(Path::new(&restore.snapshot_dir).is_dir());

    let restored = Database::open(empty.path().join("stellajot.db"), empty.path()).unwrap();
    let restored_note = restored.get_note(&note.id).unwrap();
    assert_eq!(restored_note.title, "报价评审");
    assert_eq!(restored_note.body, "周五前请老王确认报价单");
    assert_eq!(restored_note.day.as_deref(), Some("2026-12-18"));
    let restored_item = restored.get_item(&note_item.id).unwrap();
    assert_eq!(restored_item.note_id.as_deref(), Some(note.id.as_str()));
    assert_eq!(restored_item.remind_at, Some(remind_at));
    assert_eq!(restored_item.due_day.as_deref(), Some("2026-12-18"));
    let restored_standalone = restored.get_item(&standalone.id).unwrap();
    assert!(restored_standalone.note_id.is_none());
    assert_eq!(restored_standalone.remind_at, Some(remind_at + 60_000));
    assert_eq!(restored.policy_version().unwrap(), policy_before);

    let restored_attachment = restored.get_attachment(&attachment.id).unwrap();
    assert_eq!(restored_attachment.ocr_status, "done");
    assert_eq!(restored_attachment.model_version.as_deref(), Some("pp-ocrv6-tiny"));
    assert!(restored_attachment
        .ocr_raw
        .as_deref()
        .unwrap()
        .contains("请老王确认报价单"));
    assert!(restored.attachment_exists(&attachment.rel_path));
    assert!(restored.attachment_exists(&queued_attachment.rel_path));
    assert!(
        restored.list_pending_ocr_jobs(10).unwrap().is_empty(),
        "运行/排队中的作业不进入备份"
    );

    for term in ["老王", "报价单"] {
        let hits = restored
            .search(&SearchQuery {
                text: term.into(),
                ..Default::default()
            })
            .unwrap();
        assert!(!hits.hits.is_empty(), "还原后搜索 {term:?} 应有命中");
        assert!(hits
            .hits
            .iter()
            .any(|h| h.source_kind == "attachment" && h.source_id == attachment.id));
    }
    // 索引是副本，可完整重建且不影响数据。
    let rebuilt = restored.rebuild_search_index().unwrap();
    assert!(rebuilt >= 4, "应重建便签/待办/附件检索文档：{rebuilt}");
    let hits = restored
        .search(&SearchQuery {
            text: "确认报价单".into(),
            ..Default::default()
        })
        .unwrap();
    assert!(hits.hits.iter().any(|h| h.source_id == note.id));
    assert!(hits.hits.iter().any(|h| h.source_id == attachment.id));

    // 回收站内容同样被还原；恢复后原图仍在。
    let restored_trash = restored.list_trash(50).unwrap();
    assert_eq!(restored_trash.len(), 2);
    assert!(restored_trash.iter().any(|e| e.target_kind == "note" && e.id == trashed.id));
    assert!(restored
        .list_attachments(Some(&trashed.id), None)
        .unwrap()
        .is_empty());
    restored
        .restore_from_trash("op-restore-trash", "note", &trashed.id)
        .unwrap();
    assert!(restored.get_note(&trashed.id).unwrap().deleted_at.is_none());
    let trashed_attachment_after = restored.get_attachment(&trashed_attachment.id).unwrap();
    assert!(trashed_attachment_after.deleted_at.is_none());
    assert!(
        restored.attachment_exists(&trashed_attachment.rel_path),
        "还原备份后从回收站恢复便签，原图必须可用"
    );

    // 2) 还原到已有旧数据的目录：旧库与旧附件移动到 pre-restore 快照，目标被备份替换。
    let target = tempdir().unwrap();
    std::fs::create_dir_all(target.path().join("attachments").join("old")).unwrap();
    std::fs::write(target.path().join("stellajot.db"), b"old-database-bytes").unwrap();
    std::fs::write(target.path().join("attachments").join("old").join("old.png"), b"old-image").unwrap();
    let replace = Database::restore_backup(&report.backup_dir, target.path()).unwrap();
    let snapshot = PathBuf::from(&replace.snapshot_dir);
    assert_eq!(
        std::fs::read(snapshot.join("stellajot.db")).unwrap(),
        b"old-database-bytes"
    );
    assert!(snapshot.join("attachments").join("old").join("old.png").is_file());
    assert!(!target.path().join("attachments").join("old").join("old.png").exists());
    let mut target_files = Vec::new();
    collect_files(target.path(), &mut target_files);
    assert!(
        target_files
            .iter()
            .any(|p| p.ends_with("backup_manifest.json") || p.to_string_lossy().contains("attachments")),
        "目标目录应包含还原出的附件文件"
    );
    let reopened = Database::open(target.path().join("stellajot.db"), target.path()).unwrap();
    assert_eq!(reopened.get_note(&note.id).unwrap().title, "报价评审");
    assert!(reopened.attachment_exists(&attachment.rel_path));
}

#[test]
fn r01_tampered_or_incomplete_backup_is_rejected_without_touching_target() {
    let source = tempdir().unwrap();
    let db = Database::open(source.path().join("stellajot.db"), source.path()).unwrap();
    let store = AttachmentStore::new(source.path()).unwrap();
    let note = create_note(&db, "op-n", "校验", "备份损坏测试");
    let attachment = store
        .add_from_bytes(
            &db,
            "op-a",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note.id.clone()),
            },
            b"tamper-me-image-bytes",
            "png",
        )
        .unwrap();
    let backups_root = tempdir().unwrap();
    let report = db.create_backup(Some(backups_root.path())).unwrap();

    // 把 ZIP 备份展开为旧版目录结构以分别验证：篡改附件内容、缺失附件、清单损坏均拒绝且不触碰目标。
    let extract_dir = tempdir().unwrap();
    {
        let mut zr = stellajot_lib::storage::zip_archive::ZipReader::open(
            std::fs::File::open(&report.backup_dir).unwrap(),
        )
        .unwrap();
        let names: Vec<String> = zr.entry_names().to_vec();
        for name in names {
            zr.extract_entry_to(&name, &extract_dir.path().join(name.replace('/', std::path::MAIN_SEPARATOR_STR)))
                .unwrap();
        }
    }

    // 复制备份并篡改附件内容（同长度改写，确保是摘要校验而非长度校验拦住）。
    let tampered_root = tempdir().unwrap();
    let tampered_backup = tampered_root.path().join("bak");
    copy_dir_all(extract_dir.path(), &tampered_backup);
    let copied_attachment = tampered_backup
        .join("attachments")
        .join(attachment.rel_path.replace('/', std::path::MAIN_SEPARATOR_STR));
    let mut bytes = std::fs::read(&copied_attachment).unwrap();
    bytes[0] ^= 0xFF;
    std::fs::write(&copied_attachment, &bytes).unwrap();

    let target = tempdir().unwrap();
    let err = Database::restore_backup(&tampered_backup, target.path()).unwrap_err();
    assert_eq!(err.code, "RESTORE_ERROR");
    assert!(err.message.contains("附件校验失败"), "{}", err.message);
    assert!(!target.path().join("stellajot.db").exists());
    assert!(
        std::fs::read_dir(target.path()).unwrap().next().is_none(),
        "校验失败不得留下暂存目录或半成品"
    );

    // 附件缺失同样拒绝。
    let missing_root = tempdir().unwrap();
    let missing_backup = missing_root.path().join("bak");
    copy_dir_all(extract_dir.path(), &missing_backup);
    std::fs::remove_file(
        missing_backup
            .join("attachments")
            .join(attachment.rel_path.replace('/', std::path::MAIN_SEPARATOR_STR)),
    )
    .unwrap();
    let target2 = tempdir().unwrap();
    let err2 = Database::restore_backup(&missing_backup, target2.path()).unwrap_err();
    assert_eq!(err2.code, "RESTORE_ERROR");
    assert!(err2.message.contains("备份附件缺失"), "{}", err2.message);
    assert!(std::fs::read_dir(target2.path()).unwrap().next().is_none());

    // 清单损坏。
    let bad_manifest_root = tempdir().unwrap();
    let bad_manifest_backup = bad_manifest_root.path().join("bak");
    copy_dir_all(extract_dir.path(), &bad_manifest_backup);
    std::fs::write(bad_manifest_backup.join("backup_manifest.json"), b"{not-json").unwrap();
    let target3 = tempdir().unwrap();
    let err3 = Database::restore_backup(&bad_manifest_backup, target3.path()).unwrap_err();
    assert_eq!(err3.code, "RESTORE_ERROR");
    assert!(err3.message.contains("备份清单损坏"), "{}", err3.message);
    assert!(std::fs::read_dir(target3.path()).unwrap().next().is_none());
}

#[test]
fn backup_retention_keeps_latest_seven_by_manifest_time() {
    let (_dir, db) = setup();
    let root = tempdir().unwrap();
    let mut created: Vec<(i64, PathBuf)> = Vec::new();
    for _ in 0..9 {
        let report = db.create_backup(Some(root.path())).unwrap();
        assert!(report.retained <= 7);
        created.push((report.created_at, PathBuf::from(report.backup_dir)));
        std::thread::sleep(Duration::from_millis(15));
    }
    let remain: HashSet<PathBuf> = std::fs::read_dir(root.path())
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.is_file())
        .collect();
    assert_eq!(remain.len(), 7, "只保留最近 7 个成功备份");
    created.sort_by_key(|(created_at, _)| *created_at);
    let expected: HashSet<PathBuf> = created[2..].iter().map(|(_, path)| path.clone()).collect();
    assert_eq!(remain, expected, "淘汰的应是最早的两份备份");
    assert!(!created[0].1.exists());
    assert!(!created[1].1.exists());
}

// ---------------------------------------------------------------- Markdown 导出

#[test]
fn markdown_export_excludes_local_only_by_default_and_includes_on_request() {
    let (dir, db) = setup();
    let store = AttachmentStore::new(dir.path()).unwrap();
    let public = db
        .create_note(
            "op-n1",
            CreateNoteInput {
                title: "公开便签".into(),
                body: "公开正文：周五评审".into(),
                day: Some("2026-12-18".into()),
                ..Default::default()
            },
        )
        .unwrap();
    let done_item = db
        .create_item(
            "op-i1",
            todo_input(Some(&public.id), "确认报价单", "2026-12-18"),
        )
        .unwrap();
    db.complete_item("op-i1-done", &done_item.id, done_item.version)
        .unwrap();
    let mut event_input = base_item(Some(&public.id), ItemKind::Event, "评审会议");
    event_input.starts_at = Some(1_797_000_000_000);
    event_input.plan_day = Some("2026-12-18".into());
    db.create_item("op-i2", event_input).unwrap();

    let attachment = store
        .add_from_bytes(
            &db,
            "op-a",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(public.id.clone()),
            },
            b"export-image-bytes",
            "png",
        )
        .unwrap();
    db.apply_ocr_result(
        "op-ocr",
        &attachment.id,
        attachment.version,
        &attachment.digest,
        OcrPayload {
            text: "原始识别文字".into(),
            lines_json: "[]".into(),
            model_version: "pp-ocrv6-tiny".into(),
            status: "done".into(),
        },
    )
    .unwrap();
    let after_ocr = db.get_attachment(&attachment.id).unwrap();
    db.update_ocr_text("op-ocr-edit", &attachment.id, after_ocr.version, "人工修订的截图文字 老王")
        .unwrap();

    let local = db
        .create_note(
            "op-n2",
            CreateNoteInput {
                title: "仅本地便签".into(),
                body: "仅本地正文，不应默认导出".into(),
                local_only: true,
                ..Default::default()
            },
        )
        .unwrap();
    let deleted = create_note(&db, "op-n3", "已删便签", "回收站内容不导出");
    db.delete_note("op-del", &deleted.id, deleted.version).unwrap();

    // 默认导出：单文件 星便签.md，排除 local_only 与回收站，不生成嵌套 notes/ 目录。
    let export_default = tempdir().unwrap();
    let report = db.export_markdown(export_default.path(), false).unwrap();
    assert_eq!(report.notes, 1);
    assert_eq!(report.attachments, 1);
    assert_eq!(report.files, 1);
    assert!(!report.included_local_only);
    assert!(!export_default.path().join("notes").exists(), "不应再生成嵌套 notes/ 目录");
    let single_md_path = export_default.path().join("星便签.md");
    assert!(single_md_path.is_file(), "应合并输出单个 星便签.md 文件");
    let markdown = std::fs::read_to_string(&single_md_path).unwrap();
    println!("[export] default markdown file: {}", single_md_path.display());
    assert!(markdown.contains("title: 公开便签"));
    assert!(markdown.contains("day: 2026-12-18"));
    assert!(markdown.contains("localOnly: false"));
    assert!(markdown.contains("### 公开便签"));
    assert!(markdown.contains("公开正文：周五评审"));
    assert!(markdown.contains("- [x] 确认报价单 (2026-12-18)"));
    assert!(markdown.contains("评审会议"));
    assert!(markdown.contains("· 固定事件"));
    assert!(markdown.contains(&format!("![{}](attachments/{})", attachment.rel_path, attachment.rel_path)));
    assert!(!markdown.contains("人工修订的截图文字 老王"), "未插入的修订文字不导出");
    assert!(!markdown.contains("原始识别文字"), "未插入的识别草稿不导出");
    assert!(!markdown.contains("仅本地"));
    assert!(!markdown.contains("已删便签"));
    let copied = export_default
        .path()
        .join("attachments")
        .join(attachment.rel_path.replace('/', std::path::MAIN_SEPARATOR_STR));
    assert_eq!(std::fs::read(&copied).unwrap(), b"export-image-bytes");

    // 明示包含 local_only：两个未删除便签都合并写入同一个 星便签.md 文件。
    let export_all = tempdir().unwrap();
    let report_all = db.export_markdown(export_all.path(), true).unwrap();
    assert_eq!(report_all.notes, 2);
    assert_eq!(report_all.files, 1);
    assert_eq!(report_all.attachments, 1);
    assert!(report_all.included_local_only);
    assert!(!export_all.path().join("notes").exists());
    let local_md = std::fs::read_to_string(export_all.path().join("星便签.md")).unwrap();
    assert!(local_md.contains("localOnly: true"));
    assert!(local_md.contains(&format!("id: {}", local.id)));
    assert!(local_md.contains("仅本地正文，不应默认导出"));
    assert!(local_md.contains("公开正文：周五评审"));
    assert!(!local_md.contains("已删便签"));
}

// ---------------------------------------------------------------- 领域事件

struct CaptureSink {
    events: Mutex<Vec<ChangeEvent>>,
}

impl EventSink for CaptureSink {
    fn emit(&self, event: DomainEvent) {
        self.events.lock().unwrap().push(event.payload());
    }
}

#[test]
fn domain_events_carry_only_id_version_kind_and_only_after_commit() {
    let (_dir, db) = setup();
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    db.set_event_sink(sink.clone());

    let note = create_note(&db, "op-n", "事件", "敏感正文不进事件");
    {
        let events = sink.events.lock().unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(
            events[0],
            ChangeEvent {
                id: note.id.clone(),
                version: 1,
                kind: "note".into()
            }
        );
        let json = serde_json::to_value(&events[0]).unwrap();
        let object = json.as_object().unwrap();
        assert_eq!(object.len(), 3, "事件仅含 id/version/kind");
        assert!(object.contains_key("id") && object.contains_key("version") && object.contains_key("kind"));
        assert!(!json.to_string().contains("敏感正文"));
    }

    // 失败/冲突的写入不广播。
    let err = db
        .update_note(
            "op-bad",
            &note.id,
            99,
            NotePatch {
                title: Some("x".into()),
                ..Default::default()
            },
        )
        .unwrap_err();
    assert_eq!(err.code, "VERSION_CONFLICT");
    assert_eq!(sink.events.lock().unwrap().len(), 1);

    // 成功更新广播新版本；幂等重放不重复广播。
    db.update_note(
        "op-u",
        &note.id,
        1,
        NotePatch {
            body: Some("新正文".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(
        sink.events.lock().unwrap().last().unwrap(),
        &ChangeEvent {
            id: note.id.clone(),
            version: 2,
            kind: "note".into()
        }
    );
    let len_before = sink.events.lock().unwrap().len();
    db.update_note(
        "op-u",
        &note.id,
        1,
        NotePatch {
            body: Some("新正文".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(sink.events.lock().unwrap().len(), len_before);

    // item / proposal / policy 事件。
    let item = db
        .create_item("op-i", todo_input(Some(&note.id), "待办", "2026-12-21"))
        .unwrap();
    let last = sink.events.lock().unwrap().last().unwrap().clone();
    assert_eq!((last.kind.as_str(), last.id.as_str(), last.version), ("item", item.id.as_str(), 1));

    let proposal = db
        .create_proposal("op-p", proposal_input("item", &item.id, 1, r#"{"title":"提案"}"#))
        .unwrap();
    let last = sink.events.lock().unwrap().last().unwrap().clone();
    assert_eq!(
        (last.kind.as_str(), last.id.as_str(), last.version),
        ("proposal", proposal.id.as_str(), 0)
    );

    // OCR 结果写回广播 ocr:done（事件名与 kind 映射与 Tauri 广播保持一致）。
    assert_eq!(DomainEventName::Ocr.event_name(), "ocr:done");
    assert_eq!(DomainEventName::Note.event_name(), "note:changed");
    assert_eq!(DomainEventName::Item.event_name(), "item:changed");
    assert_eq!(DomainEventName::Proposal.event_name(), "proposal:changed");
    assert_eq!(DomainEventName::Policy.event_name(), "policy:changed");
    let store = AttachmentStore::new(_dir.path()).unwrap();
    let attachment = store
        .add_from_bytes(
            &db,
            "op-attach",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note.id.clone()),
            },
            b"event-image-bytes",
            "png",
        )
        .unwrap();
    let len_before_ocr = sink.events.lock().unwrap().len();
    let applied = db
        .apply_ocr_result(
            "op-ocr-event",
            &attachment.id,
            attachment.version,
            &attachment.digest,
            OcrPayload {
                text: "识别文本".into(),
                lines_json: "[]".into(),
                model_version: "pp-ocrv6-tiny".into(),
                status: "done".into(),
            },
        )
        .unwrap();
    assert!(applied.applied);
    {
        let events = sink.events.lock().unwrap();
        assert_eq!(events.len(), len_before_ocr + 1);
        let last = events.last().unwrap();
        assert_eq!(
            (last.kind.as_str(), last.id.as_str(), last.version),
            ("ocr", attachment.id.as_str(), attachment.version + 1)
        );
    }

    // AI 模式降级触发 policy:changed。
    db.set_ai_mode("op-mode-1", "smart").unwrap();
    let len_after_upgrade = sink.events.lock().unwrap().len();
    db.set_ai_mode("op-mode-2", "local").unwrap();
    let events = sink.events.lock().unwrap();
    assert_eq!(events.len(), len_after_upgrade + 1, "仅降级触发策略事件");
    let last = events.last().unwrap();
    assert_eq!(last.kind, "policy");
    assert_eq!(last.version, 2);
}
