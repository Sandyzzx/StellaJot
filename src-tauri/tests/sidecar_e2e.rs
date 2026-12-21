//! 真实 OCR Sidecar 端到端测试：直接使用仓库内发布的
//! `ocr-worker/publish/win-x64/stellajot-ocr.exe` 与样图 `tests/ocr/samples/chat_01.png`。
//! 需要真实模型文件；不联网、不 mock 子进程。

use std::path::PathBuf;
use std::time::Instant;

use stellajot_lib::ocr::{OcrConfig, OcrService};
use stellajot_lib::storage::attachments::AttachmentStore;
use stellajot_lib::storage::models::{
    AttachmentOwnerInput, CreateNoteInput, OcrPayload, SaveDraftInput, SearchQuery,
};
use stellajot_lib::storage::Database;
use stellajot_lib::util::normalize_text;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("src-tauri 应位于仓库根目录下")
        .to_path_buf()
}

fn sidecar_dir() -> PathBuf {
    repo_root().join("ocr-worker").join("publish").join("win-x64")
}

fn require_real_assets() -> (PathBuf, PathBuf, PathBuf) {
    let exe = sidecar_dir().join("stellajot-ocr.exe");
    let models = sidecar_dir().join("models");
    let sample = repo_root()
        .join("tests")
        .join("ocr")
        .join("samples")
        .join("chat_01.png");
    assert!(
        exe.is_file(),
        "缺少真实 OCR 子进程（应随 WP-01 发布）：{}",
        exe.display()
    );
    assert!(
        models.join("manifest.json").is_file(),
        "缺少 OCR 模型清单：{}",
        models.join("manifest.json").display()
    );
    assert!(sample.is_file(), "缺少 OCR 样本：{}", sample.display());
    (exe, models, sample)
}

#[test]
fn real_sidecar_e2e_chat_01_ocr_search_and_unload() {
    let (exe, models, sample) = require_real_assets();
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(dir.path().join("e2e.db"), dir.path()).unwrap();
    let store = AttachmentStore::new(dir.path()).unwrap();

    let note = db
        .create_note(
            "e2e-note",
            CreateNoteInput {
                title: "报价截图".into(),
                body: "周会前的聊天截图".into(),
                ..Default::default()
            },
        )
        .unwrap();
    let attachment = store
        .add_from_path(
            &db,
            "e2e-attach",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note.id.clone()),
            },
            &sample,
        )
        .unwrap();
    assert_eq!(attachment.ocr_status, "queued");
    let pending = db.list_pending_ocr_jobs(10).unwrap();
    assert_eq!(pending.len(), 1, "添加附件应在同一事务登记 OCR 作业");

    let service = OcrService::new(OcrConfig {
        exe_path: exe.clone(),
        models_dir: Some(models.clone()),
        attachments_root: dir.path().join("attachments"),
        idle_timeout_sec: 90,
    });

    let health = service.health().expect("health 应通过真实子进程");
    println!(
        "[E2E] health: engine={} {} model_set={} model_version={} models_ok={} model_status={} loaded={} idle_timeout_sec={}",
        health.engine,
        health.engine_version,
        health.model_set,
        health.model_version,
        health.models_ok,
        health.model_status,
        health.loaded,
        health.idle_timeout_sec
    );
    assert_eq!(health.protocol_version, 1);
    assert_eq!(health.engine, "RapidOcrNet");
    assert_eq!(health.engine_version, "4.2.0");
    assert_eq!(health.model_set, "PP-OCRv6Tiny");
    assert_eq!(health.model_version, "pp-ocrv6-tiny");
    assert!(health.models_ok);
    assert_eq!(health.model_status, "ok");
    assert!(health.model_errors.is_empty());
    assert!(!health.loaded, "health 不应加载模型");
    assert_eq!(health.idle_timeout_sec, 90);

    let started = Instant::now();
    let outcomes = service.run_pending(&db, 8).expect("OCR 队列应正常运行");
    let batch_ms = started.elapsed().as_millis();
    assert_eq!(outcomes.len(), 1);
    let outcome = &outcomes[0];
    println!(
        "[E2E] ocr job: applied={} elapsed_ms={} batch_ms={batch_ms} reason={:?}",
        outcome.applied, outcome.elapsed_ms, outcome.reason
    );
    assert!(outcome.applied, "OCR 结果应写回：{:?}", outcome.reason);
    assert!(outcome.reason.is_none());

    let after = db.get_attachment(&attachment.id).unwrap();
    assert_eq!(after.ocr_status, "done");
    assert_eq!(after.model_version.as_deref(), Some("pp-ocrv6-tiny"));
    assert_eq!(after.version, attachment.version + 1);
    assert!(after.ocr_edited.is_none());
    let raw = after.ocr_raw.clone().expect("ocr_raw 应写入");
    println!("[E2E] ocr_raw:\n{raw}");
    let normalized = normalize_text(&raw);
    assert!(normalized.contains("张伟"), "应识别出 张伟：{normalized}");
    assert!(
        normalized.contains("2026-12-18 14:32"),
        "应识别出日期时间：{normalized}"
    );
    assert!(
        normalized.contains("请老王确认报价单"),
        "应识别出 老王/报价单：{normalized}"
    );
    // OCR 输出在汉字与数字之间的空格不稳定，去掉空白后核对金额与限定语。
    let compact: String = normalized.chars().filter(|c| !c.is_whitespace()).collect();
    assert!(
        compact.contains("报价单金额12,800.50元"),
        "应识别出金额：{normalized}"
    );
    assert!(
        compact.contains("暂按6%不要对外说"),
        "应识别出限定语与百分比：{normalized}"
    );

    let lines: Vec<serde_json::Value> =
        serde_json::from_str(after.lines_json.as_deref().expect("lines_json 应写入")).unwrap();
    println!("[E2E] lines={} 条", lines.len());
    assert!(lines.len() >= 5, "chat_01 至少包含 5 行文字");
    for line in &lines {
        assert!(line.get("text").and_then(|value| value.as_str()).is_some());
        let score = line
            .get("score")
            .and_then(|value| value.as_f64())
            .expect("每行应包含 score");
        assert!((0.0..=1.0).contains(&score));
        let bbox = line
            .get("box")
            .and_then(|value| value.as_array())
            .expect("每行应包含 box 坐标");
        assert_eq!(bbox.len(), 4);
        assert!(line.get("bbox").is_none(), "线协议字段名应为 box");
    }

    // 真实 OCR 文本入库后，同一事务同步到 search_docs/search_fts，中文短词与长词均可命中。
    for term in ["老王", "报价", "报价单", "确认报价", "老王 报价"] {
        let response = db
            .search(&SearchQuery {
                text: term.into(),
                limit: 20,
                ..Default::default()
            })
            .unwrap();
        let hit = response
            .hits
            .iter()
            .find(|hit| hit.source_kind == "attachment" && hit.source_id == attachment.id);
        println!(
            "[E2E] search {term:?}: hits={} attachment_hit={} elapsed_ms={}",
            response.hits.len(),
            hit.is_some(),
            response.elapsed_ms
        );
        assert!(hit.is_some(), "搜索 {term:?} 应命中真实 OCR 附件");
    }
    assert!(
        db.search_docs_for_source("attachment", &attachment.id)
            .unwrap()
            .map(|doc| doc.contains("老王"))
            .unwrap_or(false),
        "search_docs 投影应包含 OCR 文本"
    );

    let second_health = service.health().unwrap();
    assert!(second_health.loaded, "识别后引擎保持加载");
    assert!(second_health.engine == "RapidOcrNet");

    let unloaded = service.unload().unwrap();
    println!("[E2E] unload -> {unloaded}");
    assert!(unloaded, "加载后 unload 应实际释放引擎");
    let third_health = service.health().unwrap();
    assert!(!third_health.loaded, "unload 后引擎应释放");
    assert!(third_health.models_ok);

    // shutdown 后同一 service 可惰性重建子进程并继续 health。
    service.shutdown();
    let health_again = service.health().unwrap();
    assert!(health_again.models_ok);
    assert!(!health_again.loaded);
    service.shutdown();
}

#[test]
fn real_sidecar_invalid_image_marks_failed_and_preserves_original() {
    let (exe, models, _sample) = require_real_assets();
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(dir.path().join("bad.db"), dir.path()).unwrap();
    let store = AttachmentStore::new(dir.path()).unwrap();
    let note = db
        .create_note(
            "bad-note",
            CreateNoteInput {
                title: "损坏图片".into(),
                body: "原图必须保留".into(),
                ..Default::default()
            },
        )
        .unwrap();
    // 先保存一个合法占位附件，再把磁盘文件替换为损坏内容，模拟“非图片/损坏图片”。
    let attachment = store
        .add_from_bytes(
            &db,
            "bad-attach",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note.id.clone()),
            },
            b"placeholder-not-an-image",
            "png",
        )
        .unwrap();

    let service = OcrService::new(OcrConfig {
        exe_path: exe,
        models_dir: Some(models),
        attachments_root: dir.path().join("attachments"),
        idle_timeout_sec: 90,
    });
    let outcomes = service.run_pending(&db, 4).expect("坏图不应让队列崩溃");
    assert_eq!(outcomes.len(), 1);
    let outcome = &outcomes[0];
    println!(
        "[E2E] invalid image outcome: applied={} reason={:?}",
        outcome.applied, outcome.reason
    );
    assert!(!outcome.applied);
    let after = db.get_attachment(&attachment.id).unwrap();
    assert_eq!(after.ocr_status, "failed");
    assert!(after.ocr_raw.is_none());
    let failed_jobs = db.list_jobs(Some("ocr"), Some("failed"), 10).unwrap();
    assert_eq!(failed_jobs.len(), 1);
    assert_eq!(failed_jobs[0].error_code.as_deref(), Some("OCR_FAILED"));
    assert!(
        db.attachment_exists(&attachment.rel_path),
        "识别失败后原图必须保留"
    );
    // 失败后仍可重新入队重试。
    let requeued = db.trigger_ocr("bad-retry", &attachment.id).unwrap();
    assert_eq!(requeued.state, "queued");
    service.shutdown();
}

#[test]
fn real_sidecar_skips_deleted_attachment_without_ocr_or_index() {
    let (exe, models, sample) = require_real_assets();
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(dir.path().join("skip.db"), dir.path()).unwrap();
    let store = AttachmentStore::new(dir.path()).unwrap();

    // 场景 A（L05）：便签连同图片被删除进回收站，排队中的 OCR 作业不得再调用引擎或回填。
    let note = db
        .create_note(
            "note-save",
            CreateNoteInput {
                title: "带图便签".into(),
                body: "删除后不得回填 OCR".into(),
                ..Default::default()
            },
        )
        .unwrap();
    let attachment = store
        .add_from_path(
            &db,
            "attach-note",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note.id.clone()),
            },
            &sample,
        )
        .unwrap();
    db.delete_note("note-del", &note.id, note.version).unwrap();
    let after_delete = db.get_attachment(&attachment.id).unwrap();
    assert!(after_delete.deleted_at.is_some());
    assert!(db.attachment_exists(&attachment.rel_path), "软删除保留原图");

    let service = OcrService::new(OcrConfig {
        exe_path: exe.clone(),
        models_dir: Some(models.clone()),
        attachments_root: dir.path().join("attachments"),
        idle_timeout_sec: 90,
    });
    let outcomes = service.run_pending(&db, 4).unwrap();
    println!("[E2E] deleted-attachment outcomes: {outcomes:?}");
    assert_eq!(outcomes.len(), 1);
    assert!(!outcomes[0].applied);
    assert_eq!(outcomes[0].reason.as_deref(), Some("attachment_deleted"));
    let untouched = db.get_attachment(&attachment.id).unwrap();
    assert!(untouched.ocr_raw.is_none(), "已删附件不得写回 OCR 文本");
    assert!(untouched.deleted_at.is_some());
    assert_eq!(
        db.search_docs_for_source("attachment", &attachment.id).unwrap(),
        None,
        "已删除附件不得重建检索投影"
    );
    let discarded = db.list_jobs(Some("ocr"), Some("failed"), 10).unwrap();
    assert_eq!(discarded.len(), 1);
    assert_eq!(discarded[0].error_code.as_deref(), Some("OCR_DISCARDED"));
    assert!(
        db.search(&SearchQuery {
            text: "报价单".into(),
            ..Default::default()
        })
        .unwrap()
        .hits
        .is_empty(),
        "未调用引擎，回收站内容不进入检索"
    );

    // 场景 B：丢弃快捷草稿时，其附件与排队 OCR 作业一并取消（DRAFT_DISCARDED）。
    let draft = db
        .save_draft(
            "draft-save",
            SaveDraftInput {
                owner_key: "quickbar".into(),
                body: "截图草稿".into(),
                context_json: "{}".into(),
                local_only: false,
                base_version: None,
            },
        )
        .unwrap();
    let draft_attachment = store
        .add_from_path(
            &db,
            "attach-draft",
            AttachmentOwnerInput {
                draft_id: Some(draft.id.clone()),
                note_id: None,
            },
            &sample,
        )
        .unwrap();
    db.delete_draft("draft-del", &draft.id, draft.version).unwrap();
    assert_eq!(
        db.get_attachment(&draft_attachment.id).unwrap_err().code,
        "NOT_FOUND"
    );
    let cancelled = db
        .list_jobs(Some("ocr"), Some("cancelled"), 10)
        .unwrap();
    assert_eq!(cancelled.len(), 1);
    assert_eq!(cancelled[0].error_code.as_deref(), Some("DRAFT_DISCARDED"));
    let second = service.run_pending(&db, 4).unwrap();
    assert!(second.is_empty(), "已取消的草稿作业不应再运行：{second:?}");
    service.shutdown();
}

#[test]
fn late_ocr_result_after_manual_edit_keeps_manual_text() {
    // 纯数据库层面验证与真实 sidecar 相同写回路径的“人工修订不被覆盖”约束。
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(dir.path().join("late.db"), dir.path()).unwrap();
    let store = AttachmentStore::new(dir.path()).unwrap();
    let note = db
        .create_note(
            "late-note",
            CreateNoteInput {
                body: "人工校正".into(),
                ..Default::default()
            },
        )
        .unwrap();
    let attachment = store
        .add_from_bytes(
            &db,
            "late-attach",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note.id.clone()),
            },
            b"image-bytes",
            "png",
        )
        .unwrap();
    let edited = db
        .update_ocr_text("late-edit", &attachment.id, attachment.version, "人工校正文本")
        .unwrap();
    assert!(edited.applied);
    let current = edited.attachment.unwrap();
    // 用旧版本号的迟到结果必须被拒绝。
    let stale = db
        .apply_ocr_result(
            "late-stale",
            &attachment.id,
            attachment.version,
            &attachment.digest,
            OcrPayload {
                text: "迟到的旧版本识别".into(),
                lines_json: "[]".into(),
                model_version: "pp-ocrv6-tiny".into(),
                status: "done".into(),
            },
        )
        .unwrap();
    assert!(!stale.applied);
    assert!(stale.reason.unwrap().contains("version_mismatch"));
    let final_attachment = db.get_attachment(&attachment.id).unwrap();
    assert_eq!(final_attachment.ocr_edited.as_deref(), Some("人工校正文本"));
    assert!(final_attachment.ocr_raw.is_none());
    assert_eq!(current.version, final_attachment.version);
}

#[test]
fn scratch_cold_start_then_reuse_does_not_keep_images() {
    let (exe, models, sample) = require_real_assets();
    let dir = tempfile::tempdir().unwrap();
    let service=OcrService::new(OcrConfig{exe_path:exe, models_dir:Some(models), attachments_root:dir.path().join("attachments"), idle_timeout_sec:90});
    let bytes=std::fs::read(sample).unwrap();
    for _ in 0..2 {
        let text=service.recognize_scratch(&bytes).unwrap();
        assert!(text.contains("老王"));
    }
    assert!(service.recognize_scratch(b"bad").is_err());
    assert_eq!(std::fs::read_dir(dir.path().join("attachments")).unwrap().count(),0);
    service.shutdown();
}
