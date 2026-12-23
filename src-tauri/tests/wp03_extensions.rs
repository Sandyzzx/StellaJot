//! WP-03 扩展测试：字节附件落盘与受控预览、备份保留数与列表、窗口状态与多屏限幅。

use std::thread;
use std::time::Duration;

use stellajot_lib::storage::attachments::AttachmentStore;
use stellajot_lib::storage::models::*;
use stellajot_lib::storage::Database;
use stellajot_lib::window::{
    clamp_geometry_to_work_area, MonitorDescriptor, WindowGeometry, WorkArea,
};
use tempfile::tempdir;

fn setup() -> (tempfile::TempDir, Database, AttachmentStore) {
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("stellajot.db"), dir.path()).unwrap();
    let store = AttachmentStore::new(dir.path()).unwrap();
    (dir, db, store)
}

fn create_note(db: &Database, op: &str, body: &str) -> Note {
    db.create_note(
        op,
        CreateNoteInput {
            body: body.to_string(),
            ..Default::default()
        },
    )
    .unwrap()
}

#[test]
fn add_attachment_bytes_lands_on_disk_enqueues_ocr_and_previews_safely() {
    let (_dir, db, store) = setup();
    let note = create_note(&db, "op-note", "截图记录");
    let bytes = b"\x89PNG\r\n\x1a\nfake-image-bytes-for-wp03";
    let payload = format!("data:image/png;base64,{}", {
        // 复用宿主编码器生成真实 base64，避免测试自造错误数据。
        use stellajot_lib::util::base64_encode;
        base64_encode(bytes)
    });
    let attachment = store
        .add_from_base64(
            &db,
            "op-attach-bytes",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note.id.clone()),
            },
            "clipboard.png",
            &payload,
        )
        .unwrap();
    assert_eq!(attachment.note_id.as_deref(), Some(note.id.as_str()));
    assert_eq!(attachment.ocr_status, "queued");
    let absolute = store.absolute(&attachment.rel_path);
    assert!(absolute.is_file());
    assert_eq!(std::fs::read(&absolute).unwrap(), bytes);

    // OCR 作业已入队
    let jobs = db.list_pending_ocr_jobs(10).unwrap();
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0].kind, "ocr");
    assert!(jobs[0].scope_json.contains(&attachment.id));

    // 幂等重放不新增附件或作业
    let replay = store
        .add_from_base64(
            &db,
            "op-attach-bytes",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note.id.clone()),
            },
            "clipboard.png",
            &payload,
        )
        .unwrap();
    assert_eq!(replay.id, attachment.id);
    assert_eq!(db.list_attachments(Some(&note.id), None).unwrap().len(), 1);
    assert_eq!(db.list_pending_ocr_jobs(10).unwrap().len(), 1);
    // 幂等重放不留下重复的孤立附件文件
    fn count_files(dir: &std::path::Path) -> usize {
        if !dir.is_dir() {
            return 0;
        }
        let mut total = 0;
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                total += count_files(&path);
            } else {
                total += 1;
            }
        }
        total
    }
    let attachments_root = store.root().to_path_buf();
    assert_eq!(count_files(&attachments_root), 1);

    // 受控预览：按附件 ID 回读，返回真实 data URL 与 MIME
    let preview = db.read_attachment_preview(&attachment.id).unwrap();
    assert_eq!(preview.mime_type, "image/png");
    assert_eq!(preview.rel_path, attachment.rel_path);
    assert_eq!(preview.data_url, payload);

    // 非法/空载荷被拒绝
    assert!(store
        .add_from_base64(
            &db,
            "op-empty",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note.id.clone()),
            },
            "empty.png",
            "   ",
        )
        .is_err());
    assert!(store
        .add_from_base64(
            &db,
            "op-bad",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note.id.clone()),
            },
            "bad.png",
            "data:image/png;base64,@@@not-base64@@@",
        )
        .is_err());
    assert!(db.read_attachment_preview("missing-id").is_err());
}

#[test]
fn attachment_preview_rejects_deleted_note_deleted_draft_and_missing_ids() {
    let (_dir, db, store) = setup();
    let note = create_note(&db, "op-note-del", "将被删除");
    let attachment = store
        .add_from_bytes(
            &db,
            "op-attach-del",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note.id.clone()),
            },
            b"png-bytes",
            "png",
        )
        .unwrap();
    // 删除前可读
    assert!(db.read_attachment_preview(&attachment.id).is_ok());

    // 软删除便签后拒绝预览
    db.delete_note("op-del-note", &note.id, note.version).unwrap();
    let error = db.read_attachment_preview(&attachment.id).unwrap_err();
    assert_eq!(error.code, "NOT_FOUND");

    // 草稿丢弃后附件行被移除，拒绝预览
    let draft = db
        .save_draft(
            "op-draft",
            SaveDraftInput {
                owner_key: "quick-bar".into(),
                body: "草稿".into(),
                context_json: "{}".into(),
                local_only: false,
                base_version: None,
            },
        )
        .unwrap();
    let draft_attachment = store
        .add_from_bytes(
            &db,
            "op-attach-draft",
            AttachmentOwnerInput {
                draft_id: Some(draft.id.clone()),
                note_id: None,
            },
            b"draft-png",
            "png",
        )
        .unwrap();
    assert!(db.read_attachment_preview(&draft_attachment.id).is_ok());
    db.delete_draft("op-discard", &draft.id, draft.version)
        .unwrap();
    let error = db
        .read_attachment_preview(&draft_attachment.id)
        .unwrap_err();
    assert_eq!(error.code, "NOT_FOUND");

    // 不存在的附件 ID
    let error = db.read_attachment_preview("no-such-attachment").unwrap_err();
    assert_eq!(error.code, "NOT_FOUND");
}

#[test]
fn create_backup_honors_data_backup_keep_and_list_backups_reports_entries() {
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("stellajot.db"), dir.path()).unwrap();
    let note = create_note(&db, "op-note-backup", "备份测试");
    let store = AttachmentStore::new(dir.path()).unwrap();
    let attachment = store
        .add_from_bytes(
            &db,
            "op-attach-backup",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note.id.clone()),
            },
            b"backup-image-bytes",
            "png",
        )
        .unwrap();
    assert!(store.absolute(&attachment.rel_path).is_file());

    let root = dir.path().join("backups");
    assert!(db.list_backups(Some(&root)).unwrap().is_empty());

    // 默认保留 7：单独路径验证可配置为 2
    let configured = dir.path().join("backups-keep-2");
    db.set_setting("op-keep", "data.backup_keep", "2").unwrap();
    let mut reports = Vec::new();
    for _ in 0..5 {
        let report = db.create_backup(Some(&configured)).unwrap();
        assert_eq!(report.attachment_count, 1);
        assert!(report.total_bytes > 0);
        reports.push(report);
        // 确保清单 created_at 毫秒时间戳有可区分的前后顺序
        thread::sleep(Duration::from_millis(4));
    }
    let dirs: Vec<_> = reports
        .iter()
        .map(|report| std::path::PathBuf::from(&report.backup_dir))
        .collect();
    let existing: Vec<_> = dirs.iter().filter(|path| path.is_file()).collect();
    assert_eq!(existing.len(), 2, "data.backup_keep=2 应只保留最新两份备份");
    // 保留的是最后两份
    assert!(dirs[4].is_file());
    assert!(dirs[3].is_file());
    assert!(!dirs[2].is_file());
    assert!(!dirs[0].is_file());
    assert_eq!(reports[4].retained, 2);

    let listed = db.list_backups(Some(&configured)).unwrap();
    assert_eq!(listed.len(), 2);
    // 最新备份排在前面
    assert_eq!(listed[0].backup_dir, dirs[4].to_string_lossy());
    assert_eq!(listed[1].backup_dir, dirs[3].to_string_lossy());
    assert_eq!(listed[0].attachment_count, 1);
    assert_eq!(listed[0].note_count, 1);
    assert!(listed[0].total_bytes > 0);
    assert!(listed[0].created_at >= listed[1].created_at);

    // 恢复备份后仍应可列出（与保留数无关）
    let target = dir.path().join("restored-data");
    std::fs::create_dir_all(&target).unwrap();
    let report = Database::restore_backup(&dirs[4], &target).unwrap();
    assert_eq!(report.schema_version, 10);
    assert!(std::path::Path::new(&report.snapshot_dir).is_dir());

    // 未设置备份目录时返回空数组而不是报错
    assert!(db
        .list_backups(Some(&dir.path().join("no-backups-here")))
        .unwrap()
        .is_empty());
}

#[test]
fn window_clamp_function_is_shared_with_restore_logic() {
    let primary = MonitorDescriptor {
        id: "primary".into(),
        name: Some("primary".into()),
        work_area: WorkArea {
            x: 0.0,
            y: 0.0,
            width: 1280.0,
            height: 720.0,
        },
        is_primary: true,
    };
    let removed_monitor = WindowGeometry {
        monitor_id: "unplugged".into(),
        x: 1500.0,
        y: 200.0,
        width: 360.0,
        height: 780.0,
    };
    let clamped = clamp_geometry_to_work_area(&removed_monitor, &[primary.clone()], Some(&primary));
    assert!(clamped.adjusted);
    assert_eq!(clamped.monitor_id, "primary");
    assert_eq!(clamped.height, 720.0);
    assert_eq!(clamped.x, (1280.0 - 360.0) / 2.0);
    assert_eq!(clamped.y, 0.0);
}
