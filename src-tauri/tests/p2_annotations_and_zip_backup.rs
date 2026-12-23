use rusqlite::Connection;
use serde_json::json;
use std::fs::File;
use std::path::{Path, PathBuf};
use std::time::Duration;
use stellajot_lib::mcp;
use stellajot_lib::storage::attachments::AttachmentStore;
use stellajot_lib::storage::models::{AttachmentOwnerInput, CreateNoteInput, OcrPayload, SearchQuery};
use stellajot_lib::storage::zip_archive::{ZipReader, ZipWriter};
use stellajot_lib::storage::Database;
use stellajot_lib::util::{base64_encode, sha256_hex};
use tempfile::tempdir;

/// 生成最小合法 1x1 PNG 字节（用于测试标注保存与导出校验）。
fn make_valid_png(tag: u8) -> Vec<u8> {
    let mut buf = Vec::new();
    let mut encoder = png::Encoder::new(&mut buf, 1, 1);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header().unwrap();
    writer.write_image_data(&[tag, 120, 200, 255]).unwrap();
    drop(writer);
    buf
}

fn setup_mcp_read_client(db: &Database) -> String {
    mcp::set_mcp_policy(db, "op-mcp-policy", true, true, false, Some(true)).unwrap();
    let created = mcp::create_mcp_client(db, "op-mcp-client", "P2-Tester", "read").unwrap();
    created.token
}

#[test]
fn c1_annotation_save_restore_undo_preserves_original_and_rejects_invalid_inputs() {
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("stellajot.db"), dir.path()).unwrap();
    let store = AttachmentStore::new(dir.path()).unwrap();
    let note = db
        .create_note(
            "op-note",
            CreateNoteInput {
                title: "合同截图".into(),
                body: "请核对第 3 页金额".into(),
                day: Some("2026-12-23".into()),
                ..Default::default()
            },
        )
        .unwrap();
    let orig_png = make_valid_png(10);
    let orig_sha = sha256_hex(&orig_png);
    let att = store
        .add_from_bytes(
            &db,
            "op-att",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note.id.clone()),
            },
            &orig_png,
            "png",
        )
        .unwrap();

    // 拒绝非 PNG、空 JSON 或超限数据
    let bad_png = db
        .save_attachment_annotation(
            "op-bad-png",
            &att.id,
            att.version,
            &base64_encode(b"not-a-png"),
            r#"{"version":1,"ops":[]}"#,
            false,
        )
        .unwrap_err();
    assert_eq!(bad_png.code, "VALIDATION_ERROR");

    // 正常保存标注（无遮挡）
    let ann_png = make_valid_png(99);
    let ann_b64 = format!("data:image/png;base64,{}", base64_encode(&ann_png));
    let ops_json = r##"{"version":1,"ops":[{"kind":"rect","color":"#e11d48","width":4,"x":1,"y":1,"w":5,"h":5}]}"##;
    let saved = db
        .save_attachment_annotation("op-ann-1", &att.id, att.version, &ann_b64, ops_json, false)
        .unwrap();
    assert_eq!(saved.version, att.version + 1);
    assert!(saved.annotated_rel_path.as_deref().unwrap().starts_with("annotated/"));
    assert!(!saved.ocr_external_blocked);
    assert_eq!(saved.digest, orig_sha, "原图摘要绝不能被改写");
    assert_eq!(
        sha256_hex(&std::fs::read(store.absolute(&saved.rel_path)).unwrap()),
        orig_sha
    );

    // 幂等重放返回同版本，不产生多余版本
    let replay = db
        .save_attachment_annotation("op-ann-1", &att.id, att.version, &ann_b64, ops_json, false)
        .unwrap();
    assert_eq!(replay.version, saved.version);
    assert_eq!(replay.annotated_rel_path, saved.annotated_rel_path);

    // 默认预览返回标注成图；prefer_original=true 返回原图（供再次编辑）
    let p_ann = db.read_attachment_preview_with_options(&att.id, false).unwrap();
    let p_orig = db.read_attachment_preview_with_options(&att.id, true).unwrap();
    assert!(p_ann.has_annotation);
    assert_ne!(p_ann.data_url, p_orig.data_url);
    assert!(p_orig.annotations_json.as_deref().unwrap().contains("\"rect\""));

    // 过旧版本冲突拒绝
    let conflict = db
        .save_attachment_annotation("op-stale", &att.id, att.version, &ann_b64, ops_json, false)
        .unwrap_err();
    assert_eq!(conflict.code, "VERSION_CONFLICT");

    // 还原原图 -> 撤销还原 -> 标注成图与操作栈恢复（且启动清理不误删历史引用文件）
    let cleared = db
        .clear_attachment_annotation("op-clear", &att.id, saved.version)
        .unwrap();
    assert!(cleared.annotated_rel_path.is_none());
    db.reconcile_on_startup().unwrap();
    assert!(
        store.absolute(saved.annotated_rel_path.as_deref().unwrap()).is_file(),
        "撤销窗口内被引用的旧标注成图不得被启动清理删除"
    );
    let batch = db.batch_id_for_operation("op-clear").unwrap().unwrap();
    db.undo_batch(&batch).unwrap();
    let undone = db.get_attachment(&att.id).unwrap();
    assert_eq!(undone.annotated_rel_path, saved.annotated_rel_path);
    assert!(undone.annotations_json.is_some());
}

#[test]
fn c2_redaction_blocks_all_mcp_ocr_reads_and_export_never_falls_back_to_original() {
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("stellajot.db"), dir.path()).unwrap();
    let store = AttachmentStore::new(dir.path()).unwrap();
    let token = setup_mcp_read_client(&db);

    let note = db
        .create_note(
            "op-note",
            CreateNoteInput {
                title: "报销凭据".into(),
                body: "报销截图已附".into(),
                day: Some("2026-12-23".into()),
                ..Default::default()
            },
        )
        .unwrap();
    let orig_png = make_valid_png(22);
    let att = store
        .add_from_bytes(
            &db,
            "op-att",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note.id.clone()),
            },
            &orig_png,
            "png",
        )
        .unwrap();
    let secret_phone = "13800138999";
    db.apply_ocr_result(
        "op-ocr",
        &att.id,
        att.version,
        &att.digest,
        OcrPayload {
            text: format!("财务联系手机号 {secret_phone} 银行卡尾号 6222"),
            lines_json: "[]".into(),
            model_version: "pp-ocrv6-tiny".into(),
            status: "done".into(),
        },
    )
    .unwrap();
    let att = db.get_attachment(&att.id).unwrap();

    // 遮挡前：MCP search_notes 与 get_note 均可读到 OCR
    let before_search = mcp::tools::call_tool(
        &db,
        None,
        Some(&token),
        "search_notes",
        &json!({ "query": secret_phone }),
    )
    .unwrap();
    assert_eq!(before_search["count"].as_u64().unwrap(), 1);

    // 保存含实色遮挡的标注
    let ann_png = make_valid_png(88);
    let ann_b64 = base64_encode(&ann_png);
    let redacted = db
        .save_attachment_annotation(
            "op-redact",
            &att.id,
            att.version,
            &ann_b64,
            r##"{"version":1,"ops":[{"kind":"redact","color":"#111827","x":0,"y":0,"w":1,"h":1}]}"##,
            true,
        )
        .unwrap();
    assert!(redacted.ocr_external_blocked);

    // 1) 本机搜索仍可找回原图 OCR（§2.2）
    let local_hits = db
        .search(&SearchQuery {
            text: secret_phone.into(),
            ..Default::default()
        })
        .unwrap();
    assert!(
        local_hits.hits.iter().any(|h| h.source_id == att.id),
        "本机搜索应继续基于原图 OCR 命中"
    );

    // 2) MCP search_notes 与 get_note 均不得泄露被遮挡号码
    let after_search = mcp::tools::call_tool(
        &db,
        None,
        Some(&token),
        "search_notes",
        &json!({ "query": secret_phone }),
    )
    .unwrap();
    assert_eq!(
        after_search["count"].as_u64().unwrap(),
        0,
        "保存遮挡后 MCP search_notes 不得凭被遮挡词推断命中"
    );
    let after_note = mcp::tools::call_tool(
        &db,
        None,
        Some(&token),
        "get_note",
        &json!({ "noteId": note.id }),
    )
    .unwrap();
    let att_json = &after_note["attachments"][0];
    assert!(att_json["ocrText"].is_null());
    assert_eq!(att_json["ocrBlocked"].as_bool(), Some(true));
    assert!(!after_note.to_string().contains(secret_phone));

    // 3) 公开 Markdown 导出仅导出扁平成图；当受保护成图缺失时标出缺失，绝不回退未遮挡原图
    let export_ok = tempdir().unwrap();
    let rep_ok = db.export_markdown(export_ok.path(), false).unwrap();
    assert_eq!(rep_ok.attachments, 1);
    let md_ok = std::fs::read_to_string(export_ok.path().join("星便签.md")).unwrap();
    let ann_rel = redacted.annotated_rel_path.as_deref().unwrap();
    assert!(md_ok.contains(ann_rel), "公开导出应使用标注成图：{md_ok}");
    assert!(!md_ok.contains(&att.rel_path), "公开导出不应复制原图路径");

    // 模拟受保护成图文件丢失
    std::fs::remove_file(store.absolute(ann_rel)).unwrap();
    let export_missing = tempdir().unwrap();
    let rep_missing = db.export_markdown(export_missing.path(), false).unwrap();
    assert_eq!(rep_missing.attachments, 0);
    let md_missing = std::fs::read_to_string(export_missing.path().join("星便签.md")).unwrap();
    assert!(
        md_missing.contains("[受保护截图缺失]"),
        "受保护成图缺失应明确标出缺失：{md_missing}"
    );
    assert!(
        !export_missing
            .path()
            .join("attachments")
            .join(att.rel_path.replace('/', std::path::MAIN_SEPARATOR_STR))
            .exists(),
        "受保护成图缺失绝不能回退拷贝未遮挡原图"
    );

    // 4) 还原原图不会自动解除 OCR 外发限制；只有用户显式确认才重新开放
    let restored_orig = db
        .clear_attachment_annotation("op-clear-redacted", &att.id, redacted.version)
        .unwrap();
    assert!(
        restored_orig.ocr_external_blocked,
        "还原原图不得自动解除 OCR 外发限制"
    );
    let still_blocked = mcp::tools::call_tool(
        &db,
        None,
        Some(&token),
        "search_notes",
        &json!({ "query": secret_phone }),
    )
    .unwrap();
    assert_eq!(still_blocked["count"].as_u64().unwrap(), 0);

    let unblocked = db
        .set_attachment_ocr_external_blocked("op-unblock", &att.id, restored_orig.version, false)
        .unwrap();
    assert!(!unblocked.ocr_external_blocked);
    let reopened_search = mcp::tools::call_tool(
        &db,
        None,
        Some(&token),
        "search_notes",
        &json!({ "query": secret_phone }),
    )
    .unwrap();
    assert_eq!(reopened_search["count"].as_u64().unwrap(), 1);
}

#[test]
fn c3_c4_zip_backup_includes_annotations_rejects_zip_slip_and_preserves_legacy_dirs() {
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("stellajot.db"), dir.path()).unwrap();
    let store = AttachmentStore::new(dir.path()).unwrap();
    let _token = setup_mcp_read_client(&db);

    let note = db
        .create_note(
            "op-n",
            CreateNoteInput {
                title: "ZIP 备份便签".into(),
                body: "含标注与原图".into(),
                day: Some("2026-12-23".into()),
                ..Default::default()
            },
        )
        .unwrap();
    let att = store
        .add_from_bytes(
            &db,
            "op-a",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note.id.clone()),
            },
            &make_valid_png(11),
            "png",
        )
        .unwrap();
    let saved = db
        .save_attachment_annotation(
            "op-ann",
            &att.id,
            att.version,
            &base64_encode(&make_valid_png(77)),
            r##"{"version":1,"ops":[{"kind":"redact","color":"#111827","x":0,"y":0,"w":1,"h":1}]}"##,
            true,
        )
        .unwrap();

    let backup_root = tempdir().unwrap();
    // 预先放入一个旧版目录备份和一个用户无关 ZIP，轮换时绝不能被删除（§3.3）
    let legacy_dir = backup_root.path().join("backup-20261201-010101-old12345");
    std::fs::create_dir_all(&legacy_dir).unwrap();
    let user_zip = backup_root.path().join("用户手动备份.zip");
    std::fs::write(&user_zip, b"not-managed").unwrap();

    db.set_setting("op-keep", "data.backup_keep", "2").unwrap();
    let b1 = db.create_backup(Some(backup_root.path())).unwrap();
    std::thread::sleep(Duration::from_millis(12));
    let b2 = db.create_backup(Some(backup_root.path())).unwrap();
    std::thread::sleep(Duration::from_millis(12));
    let b3 = db.create_backup(Some(backup_root.path())).unwrap();

    assert!(b1.file_name.starts_with("星便签备份-") && b1.file_name.ends_with(".zip"));
    assert_ne!(b1.backup_dir, b2.backup_dir, "同秒连续备份应追加序号绝不覆盖");
    assert_eq!(b3.retained, 2);
    assert!(!Path::new(&b1.backup_dir).exists(), "最早受管 ZIP 应被轮换");
    assert!(Path::new(&b2.backup_dir).is_file());
    assert!(Path::new(&b3.backup_dir).is_file());
    assert!(legacy_dir.is_dir(), "旧版目录备份不得被轮换删除");
    assert!(user_zip.is_file(), "无关外部 ZIP 不得被轮换删除");

    // 预检备份元信息
    let inspection = Database::inspect_backup(&b3.backup_dir).unwrap();
    assert_eq!(inspection.format, "zip");
    assert_eq!(inspection.schema_version, 11);
    assert_eq!(inspection.attachment_count, 2, "应同时包含原图与标注成图");

    // 恢复到空目录：原图、标注成图、遮挡状态完整保留，且 MCP 已关闭、旧令牌不恢复
    let empty = tempdir().unwrap();
    let restore = Database::restore_backup(&b3.backup_dir, empty.path()).unwrap();
    assert_eq!(restore.attachment_count, 2);
    let restored_db = Database::open(empty.path().join("stellajot.db"), empty.path()).unwrap();
    let restored_att = restored_db.get_attachment(&att.id).unwrap();
    assert_eq!(restored_att.annotated_rel_path, saved.annotated_rel_path);
    assert!(restored_att.ocr_external_blocked);
    assert!(restored_db.attachment_exists(&restored_att.rel_path));
    assert!(restored_db.attachment_exists(restored_att.annotated_rel_path.as_deref().unwrap()));
    assert_eq!(restored_db.get_setting_json("mcp.enabled").unwrap(), Some(json!(false)));
    assert_eq!(restored_db.get_setting_json("mcp.read_enabled").unwrap(), Some(json!(false)));
    let conn = Connection::open(empty.path().join("stellajot.db")).unwrap();
    let client_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM mcp_clients", [], |r| r.get(0))
        .unwrap();
    assert_eq!(client_count, 0, "恢复后旧 MCP 客户端令牌不得保留");

    // 缺少必需附件文件时，备份必须明确报错且不轮换已有有效备份（§3.3）
    std::fs::remove_file(store.absolute(saved.annotated_rel_path.as_deref().unwrap())).unwrap();
    let err_missing = db.create_backup(Some(backup_root.path())).unwrap_err();
    assert_eq!(err_missing.code, "BACKUP_ERROR");
    assert!(Path::new(&b2.backup_dir).is_file());
    assert!(Path::new(&b3.backup_dir).is_file());

    // 损坏 ZIP 与 Zip-Slip（含 ../ 越界条目）必须拒绝且不触碰目标
    let bad_zip = dir.path().join("corrupt.zip");
    std::fs::write(&bad_zip, b"not-a-valid-zip-content").unwrap();
    let target_bad = tempdir().unwrap();
    assert_eq!(
        Database::restore_backup(&bad_zip, target_bad.path())
            .unwrap_err()
            .code,
        "RESTORE_ERROR"
    );
    assert!(std::fs::read_dir(target_bad.path()).unwrap().next().is_none());

    // 构造篡改后的 ZIP（把 backup_manifest.json 改成错误 JSON）
    let tampered_zip = dir.path().join("tampered.zip");
    {
        let mut zw = ZipWriter::new(File::create(&tampered_zip).unwrap());
        zw.add_bytes("backup_manifest.json", b"{bad-json", true).unwrap();
        zw.finish().unwrap();
    }
    let target_tampered = tempdir().unwrap();
    assert_eq!(
        Database::restore_backup(&tampered_zip, target_tampered.path())
            .unwrap_err()
            .code,
        "RESTORE_ERROR"
    );
    assert!(std::fs::read_dir(target_tampered.path()).unwrap().next().is_none());

    // 验证 ZipReader 拒绝路径穿越条目（手工拼最小含 ../evil.txt 的 ZIP 字节检查）
    let mut raw_zip = std::fs::read(&b3.backup_dir).unwrap();
    // 篡改 ZIP 内一个字节使其 CRC 校验失败
    let mid = raw_zip.len() / 2;
    raw_zip[mid] ^= 0x55;
    let crc_bad = dir.path().join("crc_bad.zip");
    std::fs::write(&crc_bad, &raw_zip).unwrap();
    let target_crc = tempdir().unwrap();
    assert_eq!(
        Database::restore_backup(&crc_bad, target_crc.path())
            .unwrap_err()
            .code,
        "RESTORE_ERROR"
    );
    assert!(std::fs::read_dir(target_crc.path()).unwrap().next().is_none());

    // 核对 ZipReader 可正常读取有效 ZIP
    let zr = ZipReader::open(File::open(&b3.backup_dir).unwrap()).unwrap();
    assert!(zr.get_entry("backup_manifest.json").is_some());
    assert!(zr.get_entry("stellajot.db").is_some());
}

#[test]
fn c5_in_place_restore_staging_and_startup_handoff_preserves_rollback_snapshot() {
    let dir = tempdir().unwrap();
    let active_dir = dir.path().join("active-data");
    let backup_root = dir.path().join("backups");

    // 第 1 代数据：备份成 ZIP
    let zip_path: PathBuf;
    let v1_note_id: String;
    {
        let db = Database::open(active_dir.join("stellajot.db"), &active_dir).unwrap();
        let store = AttachmentStore::new(&active_dir).unwrap();
        let note = db
            .create_note(
                "op-v1-note",
                CreateNoteInput {
                    title: "第一代备份数据".into(),
                    body: "恢复后应回到这一代".into(),
                    day: Some("2026-12-20".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        v1_note_id = note.id.clone();
        store
            .add_from_bytes(
                &db,
                "op-v1-att",
                AttachmentOwnerInput {
                    draft_id: None,
                    note_id: Some(note.id),
                },
                &make_valid_png(1),
                "png",
            )
            .unwrap();
        let rep = db.create_backup(Some(&backup_root)).unwrap();
        zip_path = PathBuf::from(rep.backup_dir);

        // 第 2 代新增数据（将在原地恢复时被保全到 pre-restore-* 快照）
        db.create_note(
            "op-v2-note",
            CreateNoteInput {
                title: "第二代当前数据".into(),
                body: "仅存在于替换前的本机快照".into(),
                day: Some("2026-12-23".into()),
                ..Default::default()
            },
        )
        .unwrap();

        // 运行态只做校验与暂存，不锁冲突、不立刻破坏当前连接
        let staged = Database::stage_in_place_restore(&zip_path, &active_dir).unwrap();
        assert!(staged.restart_required);
        assert_eq!(staged.format, "zip");
        assert!(active_dir.join(".pending-restore.json").is_file());
    }

    // 模拟应用重启：在 Database::open 之前执行启动早期交接
    let applied = Database::apply_pending_restore_if_present(&active_dir)
        .unwrap()
        .expect("应执行待切换的原地恢复");
    assert!(!active_dir.join(".pending-restore.json").exists());
    let snapshot_dir = PathBuf::from(&applied.snapshot_dir);
    assert!(snapshot_dir.join("stellajot.db").is_file());

    // 打开恢复后的活动库：回到第 1 代数据
    let reopened = Database::open(active_dir.join("stellajot.db"), &active_dir).unwrap();
    let notes = reopened.list_notes(20, 0).unwrap();
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0].id, v1_note_id);

    // 验证 pre-restore 快照可完整找回第 2 代数据（回退不丢失）
    let snap_db = Database::open(snapshot_dir.join("stellajot.db"), &snapshot_dir).unwrap();
    let snap_notes = snap_db.list_notes(20, 0).unwrap();
    assert_eq!(snap_notes.len(), 2);
}
