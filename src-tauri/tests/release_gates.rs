//! WP-05 发布门禁自动化套件（v1.2 §10.3 L01 与收尾调度/多窗/AI 模式同步）。
//!
//! 所有测试使用真实临时 SQLite 文件、真实受控附件目录与真实离线 OCR 子进程
//! `ocr-worker/publish/win-x64/stellajot-ocr.exe`；不访问外网（本地监听端口仅用于断言 0 连接）。

use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use chrono::TimeZone;
use serde_json::json;
use tempfile::tempdir;

use stellajot_lib::agent::gate::in_quiet_hours;
use stellajot_lib::agent::types::{AgentTask, AgentTaskInput};
use stellajot_lib::agent::{AgentService, MemoryCredentialStore};
use stellajot_lib::ocr::{OcrConfig, OcrService};
use stellajot_lib::scheduler::{
    check_due_reminders, local_day_for, maybe_run_daily_auto_backup, snooze_reminder,
    auto_backup_diagnostics, AutoBackupOutcome, LAST_AUTO_BACKUP_STATUS_KEY,
};
use stellajot_lib::storage::attachments::AttachmentStore;
use stellajot_lib::storage::models::*;
use stellajot_lib::storage::{Database, EventSink};
use stellajot_lib::util::normalize_text;

// ================================================================ 公共夹具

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

fn local_ms(day: &str, hhmm: &str) -> i64 {
    let tz: chrono_tz::Tz = "Asia/Shanghai".parse().unwrap();
    let naive = chrono::NaiveDateTime::parse_from_str(&format!("{day} {hhmm}"), "%Y-%m-%d %H:%M")
        .unwrap();
    tz.from_local_datetime(&naive)
        .single()
        .expect("本地时间必须唯一")
        .timestamp_millis()
}

fn utc_ms(day: &str, hhmm: &str) -> i64 {
    let naive = chrono::NaiveDateTime::parse_from_str(&format!("{day} {hhmm}"), "%Y-%m-%d %H:%M")
        .unwrap();
    chrono::Utc.from_utc_datetime(&naive).timestamp_millis()
}

fn create_note(db: &Database, op: &str, title: &str, body: &str, day: Option<&str>) -> Note {
    db.create_note(
        op,
        CreateNoteInput {
            title: title.to_string(),
            body: body.to_string(),
            day: day.map(str::to_string),
            ..Default::default()
        },
    )
    .unwrap()
}

fn create_reminder_item(
    db: &Database,
    op: &str,
    title: &str,
    remind_at: i64,
    plan_day: Option<&str>,
) -> Item {
    db.create_item(
        op,
        CreateItemInput {
            kind: ItemKind::Todo,
            title: title.to_string(),
            original_day: plan_day.map(str::to_string),
            plan_day: plan_day.map(str::to_string),
            remind_at: Some(remind_at),
            tz: "Asia/Shanghai".to_string(),
            ..Default::default()
        },
    )
    .unwrap()
}

/// 捕获领域事件的测试 EventSink。
struct CaptureSink {
    events: Mutex<Vec<ChangeEvent>>,
}

impl CaptureSink {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            events: Mutex::new(Vec::new()),
        })
    }

    fn take(&self) -> Vec<ChangeEvent> {
        std::mem::take(&mut *self.events.lock().unwrap())
    }
}

impl EventSink for CaptureSink {
    fn emit(&self, event: DomainEvent) {
        self.events.lock().unwrap().push(event.payload());
    }
}

/// 本地端口监听器：仅用于证明纯本地模式下 0 次网络连接。
struct ZeroNetworkGuard {
    addr: std::net::SocketAddr,
    hits: Arc<AtomicUsize>,
    shutdown: Arc<AtomicBool>,
    join: Option<JoinHandle<()>>,
}

impl ZeroNetworkGuard {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("绑定本地监听端口失败");
        listener.set_nonblocking(true).unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let shutdown = Arc::new(AtomicBool::new(false));
        let hits_c = hits.clone();
        let shutdown_c = shutdown.clone();
        let join = thread::spawn(move || {
            while !shutdown_c.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((_stream, _)) => {
                        hits_c.fetch_add(1, Ordering::SeqCst);
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });
        Self {
            addr,
            hits,
            shutdown,
            join: Some(join),
        }
    }

    fn base_url(&self) -> String {
        format!("http://{}", self.addr)
    }

    fn hits(&self) -> usize {
        self.hits.load(Ordering::SeqCst)
    }
}

impl Drop for ZeroNetworkGuard {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::SeqCst);
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}

// ================================================================ L01：未设 Key、纯本地全流程

#[test]
fn l01_offline_pure_local_full_story() {
    let (exe, models, sample) = require_real_assets();
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("l01.db"), dir.path()).unwrap();
    let store = AttachmentStore::new(dir.path()).unwrap();
    let guard = ZeroNetworkGuard::start();

    // 未设 Key、纯本地模式：仅把 base_url 指向本地监听端口以便证明 0 连接（模式仍为 local）。
    let mode = db
        .get_setting_json("ai.mode")
        .unwrap()
        .and_then(|value| value.as_str().map(str::to_string));
    assert_eq!(mode.as_deref(), Some("local"), "默认必须为纯本地模式");
    let key_ref = db
        .get_setting_json("ai.key_ref")
        .unwrap()
        .and_then(|value| value.as_str().map(str::to_string));
    assert_eq!(key_ref.as_deref(), Some(""), "默认未配置任何 API Key 引用");
    db.set_setting(
        "l01-base-url",
        "ai.base_url",
        &json!(guard.base_url()).to_string(),
    )
    .unwrap();

    // 周一 2026-12-14：粘贴聊天截图 → 保存原图 → 本机离线 OCR。
    let monday = "2026-12-14";
    let note = create_note(
        &db,
        "l01-note",
        "报价聊天截图",
        "周五 16 点前请老王确认报价单，税率暂按 6%",
        Some(monday),
    );
    let attachment = store
        .add_from_path(
            &db,
            "l01-attach",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note.id.clone()),
            },
            &sample,
        )
        .unwrap();
    assert_eq!(attachment.ocr_status, "queued");
    assert_eq!(db.list_pending_ocr_jobs(10).unwrap().len(), 1);

    let service = OcrService::new(OcrConfig {
        exe_path: exe,
        models_dir: Some(models),
        attachments_root: dir.path().join("attachments"),
        idle_timeout_sec: 90,
    });
    let health = service.health().expect("离线 OCR health 应通过");
    println!(
        "[L01] health: engine={} {} model_set={} model_version={} models_ok={} loaded={}",
        health.engine,
        health.engine_version,
        health.model_set,
        health.model_version,
        health.models_ok,
        health.loaded
    );
    assert!(health.models_ok);
    assert_eq!(health.model_version, "pp-ocrv6-tiny");
    assert!(!health.loaded);

    let outcomes = service.run_pending(&db, 4).expect("离线 OCR 队列应正常执行");
    assert_eq!(outcomes.len(), 1);
    assert!(outcomes[0].applied, "OCR 结果应写回：{:?}", outcomes[0].reason);
    let after_ocr = db.get_attachment(&attachment.id).unwrap();
    assert_eq!(after_ocr.ocr_status, "done");
    assert_eq!(after_ocr.model_version.as_deref(), Some("pp-ocrv6-tiny"));
    let raw = after_ocr.ocr_raw.clone().expect("应写入识别文字");
    let normalized = normalize_text(&raw);
    println!("[L01] ocr_raw:\n{raw}");
    assert!(normalized.contains("老王"), "识别文字应包含 老王");
    assert!(normalized.contains("报价"), "识别文字应包含 报价");
    let lines: Vec<serde_json::Value> =
        serde_json::from_str(after_ocr.lines_json.as_deref().expect("应写入 lines_json")).unwrap();
    assert!(lines.len() >= 5, "chat_01 应识别出多行文字");
    for line in &lines {
        assert!(line.get("text").and_then(|v| v.as_str()).is_some());
        assert!(line.get("box").and_then(|v| v.as_array()).is_some());
    }

    // 搜“老王”“报价”：同时命中原图附件（OCR 文本）与便签原文，带片段/日期/版本。
    for term in ["老王", "报价"] {
        let response = db
            .search(&SearchQuery {
                text: term.to_string(),
                limit: 20,
                ..Default::default()
            })
            .unwrap();
        let attachment_hit = response
            .hits
            .iter()
            .find(|hit| hit.source_kind == "attachment" && hit.source_id == attachment.id)
            .unwrap_or_else(|| panic!("搜索 {term:?} 应命中 OCR 原图附件：{:?}", response.hits));
        assert!(attachment_hit.snippet.contains(term));
        assert!(attachment_hit.source_version >= 2);
        let note_hit = response
            .hits
            .iter()
            .find(|hit| hit.source_kind == "note" && hit.source_id == note.id)
            .unwrap_or_else(|| panic!("搜索 {term:?} 应命中原便签"));
        assert_eq!(note_hit.date.as_deref(), Some(monday), "命中应保留原始日期");
        println!(
            "[L01] search {term:?}: hits={} attachment_hit=true snippet={:?}",
            response.hits.len(),
            attachment_hit.snippet
        );
    }

    // 创建关联待办（周五 16:00 硬截止），完成后周一原件与历史仍可回查。
    let due_at = local_ms("2026-12-18", "16:00");
    let item = db
        .create_item(
            "l01-item",
            CreateItemInput {
                note_id: Some(note.id.clone()),
                kind: ItemKind::Todo,
                title: "找老王确认报价单".to_string(),
                original_day: Some("2026-12-18".to_string()),
                plan_day: Some("2026-12-18".to_string()),
                due_at: Some(due_at),
                tz: "Asia/Shanghai".to_string(),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(item.note_id.as_deref(), Some(note.id.as_str()));
    let completed = db
        .complete_item("l01-complete", &item.id, item.version)
        .unwrap();
    assert_eq!(completed.status, ItemStatus::Done);
    assert!(completed.completed_at.is_some());

    // 周一原件、原图、OCR 文本与完成历史全部保留。
    let note_after = db.get_note(&note.id).unwrap();
    assert_eq!(note_after.day.as_deref(), Some(monday));
    assert_eq!(note_after.deleted_at, None);
    let attachment_after = db.get_attachment(&attachment.id).unwrap();
    assert_eq!(attachment_after.ocr_raw.as_deref(), Some(raw.as_str()));
    assert!(db.attachment_exists(&attachment_after.rel_path));
    let completion_batch = db
        .batch_id_for_operation("l01-complete")
        .unwrap()
        .expect("完成操作应记录历史批次");
    let history = db.list_history(&completion_batch).unwrap();
    assert!(history
        .iter()
        .any(|entry| entry.target_kind == "item" && entry.target_id == item.id));
    let search_after = db
        .search(&SearchQuery {
            text: "老王".to_string(),
            limit: 20,
            ..Default::default()
        })
        .unwrap();
    assert!(search_after
        .hits
        .iter()
        .any(|hit| hit.source_kind == "attachment" && hit.source_id == attachment.id));
    assert!(search_after
        .hits
        .iter()
        .any(|hit| hit.source_kind == "note" && hit.source_id == note.id));
    // 同一便签可同时包含已完成待办与原件；待办仍绑定来源便签。
    let listed = db
        .list_items(ItemFilter {
            note_id: Some(note.id.clone()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].status, ItemStatus::Done);

    // 纯本地：助手命令全部在门控处拒绝，0 网络请求。
    let agent = AgentService::with_parts(
        Arc::new(MemoryCredentialStore::new()),
        Arc::new(|| local_ms("2026-12-18", "10:00")),
        3_000,
    );
    let triage_err = agent
        .run_task(
            &db,
            AgentTask::Triage,
            &AgentTaskInput {
                request_id: Some("l01-agent-triage".to_string()),
                trigger: Some("explicit".to_string()),
                text: Some("周五前找老王确认报价单".to_string()),
                origin: Some("l01".to_string()),
                ..Default::default()
            },
        )
        .expect_err("纯本地模式必须拒绝模型外发");
    assert_eq!(triage_err.code, "POLICY_DENIED");
    let verify_err = agent
        .verify_ai_connection(&db)
        .expect_err("纯本地模式必须拒绝连接测试");
    assert_eq!(verify_err.code, "POLICY_DENIED");
    let preview = agent
        .preview_outbound_scope(
            &db,
            &AgentTaskInput {
                trigger: Some("explicit".to_string()),
                text: Some("周五前找老王确认报价单".to_string()),
                ..Default::default()
            },
        )
        .expect("纯本地预览仍应可用且不联网");
    assert_eq!(preview.mode, "local");
    assert_eq!(guard.hits(), 0, "纯本地流程必须 0 网络连接");
    println!(
        "[L01] pure-local: network_hits={} item_status=done note_day={} attachment_status={}",
        guard.hits(),
        note_after.day.as_deref().unwrap_or(""),
        attachment_after.ocr_status
    );
    service.shutdown();
}

// ================================================================ 每日首次写入自动备份

#[test]
fn scheduler_daily_auto_backup_runs_once_per_day_and_honors_keep() {
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("auto-backup.db"), dir.path()).unwrap();
    db.set_setting("op-keep", "data.backup_keep", "2").unwrap();
    create_note(&db, "op-note-1", "自动备份测试", "正文", Some("2026-12-20"));

    let day1 = local_ms("2026-12-20", "09:00");
    let day1_later = local_ms("2026-12-20", "23:59");
    let day2 = local_ms("2026-12-21", "09:01");
    let day3 = local_ms("2026-12-22", "10:00");

    // 本地日历日按 app.tz（默认 Asia/Shanghai）计算。
    let instant = utc_ms("2026-12-20", "18:00");
    assert_eq!(local_day_for(instant, "UTC"), "2026-12-20");
    assert_eq!(local_day_for(instant, "Asia/Shanghai"), "2026-12-21");

    // 第 1 天：首次触发执行 1 次备份。
    match maybe_run_daily_auto_backup(&db, day1).unwrap() {
        AutoBackupOutcome::Performed(report) => {
            assert_eq!(report.retained, 1);
            assert!(PathBuf::from(&report.backup_dir).join("backup_manifest.json").is_file());
        }
        other => panic!("第 1 天应执行备份，实际：{other:?}"),
    }
    assert_eq!(db.list_backups(None).unwrap().len(), 1);

    // 同日重复调用（含 23:59）不重复备份。
    match maybe_run_daily_auto_backup(&db, day1_later).unwrap() {
        AutoBackupOutcome::AlreadyDone { day } => assert_eq!(day, "2026-12-20"),
        other => panic!("同日应跳过备份，实际：{other:?}"),
    }
    assert_eq!(db.list_backups(None).unwrap().len(), 1);
    let diag = auto_backup_diagnostics(&db).unwrap().unwrap();
    assert_eq!(diag["day"], json!("2026-12-20"));
    assert_eq!(diag["status"], json!("ok"));

    // 第 2 天：跨日再次备份；data.backup_keep=2 生效。
    match maybe_run_daily_auto_backup(&db, day2).unwrap() {
        AutoBackupOutcome::Performed(report) => assert_eq!(report.retained, 2),
        other => panic!("跨日应再次备份，实际：{other:?}"),
    }
    assert_eq!(db.list_backups(None).unwrap().len(), 2);

    // 第 3 天：再次备份后只保留最近 2 个成功版本。
    match maybe_run_daily_auto_backup(&db, day3).unwrap() {
        AutoBackupOutcome::Performed(report) => assert_eq!(report.retained, 2),
        other => panic!("跨日应再次备份，实际：{other:?}"),
    }
    let backups = db.list_backups(None).unwrap();
    assert_eq!(backups.len(), 2, "应遵守 data.backup_keep=2");
    assert!(backups[0].created_at >= backups[1].created_at);
    let diag = auto_backup_diagnostics(&db).unwrap().unwrap();
    assert_eq!(diag["day"], json!("2026-12-22"));
    assert_eq!(diag["status"], json!("ok"));
    println!(
        "[scheduler] auto backup: day1=ok day1_again=skipped day2=ok day3=ok retained={}",
        backups.len()
    );

    // 失败路径：备份目录被文件占用时记录诊断状态、不返回错误中断业务，且当日不再重复尝试。
    let fail_dir = tempdir().unwrap();
    let fail_db = Database::open(fail_dir.path().join("fail.db"), fail_dir.path()).unwrap();
    std::fs::write(fail_dir.path().join("backups"), b"not-a-directory").unwrap();
    let fail_now = local_ms("2026-12-20", "12:00");
    match maybe_run_daily_auto_backup(&fail_db, fail_now).unwrap() {
        AutoBackupOutcome::Failed { day, error } => {
            assert_eq!(day, "2026-12-20");
            assert!(!error.is_empty());
        }
        other => panic!("备份目录不可用时应记录失败，实际：{other:?}"),
    }
    let status = fail_db
        .get_setting_json(LAST_AUTO_BACKUP_STATUS_KEY)
        .unwrap()
        .and_then(|value| value.as_str().map(str::to_string));
    assert_eq!(status.as_deref(), Some("failed"));
    let diag = auto_backup_diagnostics(&fail_db).unwrap().unwrap();
    assert_eq!(diag["status"], json!("failed"));
    assert!(diag["error"].as_str().unwrap_or("").contains("STORAGE_ERROR"));
    match maybe_run_daily_auto_backup(&fail_db, fail_now + 60_000).unwrap() {
        AutoBackupOutcome::AlreadyDone { day } => assert_eq!(day, "2026-12-20"),
        other => panic!("单日最多尝试 1 次，实际：{other:?}"),
    }
}

// ================================================================ 到期提醒合并与静默时段独立

#[test]
fn scheduler_due_reminders_merge_missed_and_ignore_quiet_hours() {
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("reminders.db"), dir.path()).unwrap();
    let today = "2026-12-20";

    // 默认静默时段 21:00–08:30：22:30 正处于助手静默时段内。
    assert!(in_quiet_hours(22 * 60 + 30, 21 * 60, 8 * 60 + 30));

    let item1 = create_reminder_item(
        &db,
        "op-r1",
        "给老王回电话",
        local_ms(today, "22:00"),
        Some(today),
    );
    let item2 = create_reminder_item(
        &db,
        "op-r2",
        "交报价单",
        local_ms(today, "22:25"),
        Some(today),
    );
    let future = create_reminder_item(
        &db,
        "op-r3",
        "未来提醒",
        local_ms(today, "22:45"),
        Some(today),
    );
    let done = create_reminder_item(
        &db,
        "op-r4",
        "已完成事项",
        local_ms(today, "22:10"),
        Some(today),
    );
    db.complete_item("op-r4-done", &done.id, done.version)
        .unwrap();
    let deleted = create_reminder_item(
        &db,
        "op-r5",
        "已删除事项",
        local_ms(today, "22:05"),
        Some(today),
    );
    db.delete_item("op-r5-del", &deleted.id, deleted.version)
        .unwrap();

    let now = local_ms(today, "22:30");
    // 静默时段内用户提醒照常合并触发：2 条到期提醒一次返回（不连续弹窗）。
    let due = check_due_reminders(&db, now).unwrap();
    assert_eq!(due.len(), 2, "应合并返回 2 条到期提醒：{due:?}");
    assert_eq!(due[0].item.id, item1.id);
    assert_eq!(due[1].item.id, item2.id);
    assert!(due[0].missed && due[1].missed, "过期超过 1 分钟标记为错过的提醒");
    assert_eq!(due[0].overdue_ms, 30 * 60_000);
    assert_eq!(due[1].overdue_ms, 5 * 60_000);
    assert!(!due.iter().any(|r| r.item.id == future.id));
    assert!(!due.iter().any(|r| r.item.id == done.id));
    assert!(!due.iter().any(|r| r.item.id == deleted.id));

    // 同一事项同一 remind_at 去重：重复检查不重复触发。
    assert!(check_due_reminders(&db, now).unwrap().is_empty());
    assert!(check_due_reminders(&db, now + 5 * 60_000).unwrap().is_empty());
    // 到 22:46 只新增未来提醒那一条，旧提醒不重复弹出。
    let later = check_due_reminders(&db, local_ms(today, "22:46")).unwrap();
    assert_eq!(later.len(), 1);
    assert_eq!(later[0].item.id, future.id);
    assert!(!later[0].missed, "刚到点的提醒不算错过");

    // 稍后 15 分钟：版本冲突与非法分钟数被拒绝。
    let err = snooze_reminder(&db, "op-snooze-bad", &item1.id, item1.version, 0).unwrap_err();
    assert_eq!(err.code, "VALIDATION_ERROR");
    let conflict = snooze_reminder(&db, "op-snooze-conflict", &item1.id, item1.version + 9, 15)
        .unwrap_err();
    assert_eq!(conflict.code, "VERSION_CONFLICT");

    let before_snooze = stellajot_lib::util::now_ms();
    let snoozed = snooze_reminder(&db, "op-snooze-1", &item1.id, item1.version, 15).unwrap();
    let after_snooze = stellajot_lib::util::now_ms();
    assert_eq!(snoozed.version, item1.version + 1);
    let new_remind = snoozed.remind_at.expect("稍后提醒后应保留 remind_at");
    assert!(
        new_remind >= before_snooze + 15 * 60_000 && new_remind <= after_snooze + 15 * 60_000,
        "新提醒时间应为当前时间 + 15 分钟"
    );
    // 幂等重放返回首次结果，不重复升版本。
    let replay = snooze_reminder(&db, "op-snooze-1", &item1.id, item1.version, 15).unwrap();
    assert_eq!(replay.version, snoozed.version);
    assert_eq!(replay.remind_at, snoozed.remind_at);

    // 新时间之前不触发，到点后再次提醒（新 remind_at 不被旧去重记录吞掉）。
    assert!(check_due_reminders(&db, new_remind - 1).unwrap().is_empty());
    let refired = check_due_reminders(&db, new_remind).unwrap();
    assert_eq!(refired.len(), 1);
    assert_eq!(refired[0].item.id, item1.id);
    assert_eq!(refired[0].item.remind_at, Some(new_remind));
    assert!(!refired[0].missed);
    // 完成后不再提醒。
    let latest = db.get_item(&item1.id).unwrap();
    db.complete_item("op-r1-done", &item1.id, latest.version)
        .unwrap();
    assert!(check_due_reminders(&db, new_remind + 60_000)
        .unwrap()
        .iter()
        .all(|r| r.item.id != item1.id));

    println!(
        "[scheduler] reminders: merged={} at 22:30 (quiet hours), deduped, snoozed_to=+{}min, refired_once",
        due.len(),
        (new_remind - before_snooze) / 60_000
    );
}

// ================================================================ ocr.auto_enabled 真实联动

#[test]
fn ocr_auto_enabled_false_marks_skipped_and_allows_manual_trigger() {
    let (exe, models, sample) = require_real_assets();
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("ocr-auto.db"), dir.path()).unwrap();
    let store = AttachmentStore::new(dir.path()).unwrap();

    // 关闭自动识别。
    db.set_setting("op-auto-off", "ocr.auto_enabled", "false").unwrap();
    let note = create_note(&db, "op-note", "截图便签", "原图必须保留", None);
    let owner = AttachmentOwnerInput {
        draft_id: None,
        note_id: Some(note.id.clone()),
    };
    let skipped = store
        .add_from_path(&db, "op-att-off", owner.clone(), &sample)
        .unwrap();
    assert_eq!(skipped.ocr_status, "skipped", "关闭自动 OCR 后新附件应为 skipped");
    assert!(db.list_pending_ocr_jobs(10).unwrap().is_empty(), "不应自动入队 OCR 作业");
    assert!(db.list_jobs(Some("ocr"), None, 10).unwrap().is_empty());
    assert!(db.attachment_exists(&skipped.rel_path), "原图仍应落盘保留");

    // 手动 trigger_ocr 仍可正常识别。
    let job = db.trigger_ocr("op-manual-trigger", &skipped.id).unwrap();
    assert_eq!(job.state, "queued");
    assert_eq!(job.trigger_kind, "manual");
    assert_eq!(db.get_attachment(&skipped.id).unwrap().ocr_status, "queued");
    assert_eq!(db.list_pending_ocr_jobs(10).unwrap().len(), 1);

    let service = OcrService::new(OcrConfig {
        exe_path: exe,
        models_dir: Some(models),
        attachments_root: dir.path().join("attachments"),
        idle_timeout_sec: 90,
    });
    let outcomes = service.run_pending(&db, 4).expect("手动触发的 OCR 应正常运行");
    assert_eq!(outcomes.len(), 1);
    assert!(outcomes[0].applied, "手动识别应写回：{:?}", outcomes[0].reason);
    let recognized = db.get_attachment(&skipped.id).unwrap();
    assert_eq!(recognized.ocr_status, "done");
    let normalized = normalize_text(recognized.ocr_raw.as_deref().unwrap_or(""));
    assert!(normalized.contains("老王") && normalized.contains("报价"));
    let hits = db
        .search(&SearchQuery {
            text: "老王".to_string(),
            limit: 10,
            ..Default::default()
        })
        .unwrap();
    assert!(hits
        .hits
        .iter()
        .any(|hit| hit.source_kind == "attachment" && hit.source_id == skipped.id));

    // 草稿转存：自动关闭时草稿附件为 skipped，转存后仍 skipped 且不自动入队。
    let draft = db
        .save_draft(
            "op-draft",
            SaveDraftInput {
                owner_key: "quick-bar".to_string(),
                body: "截图草稿".to_string(),
                context_json: "{}".to_string(),
                local_only: false,
                base_version: None,
            },
        )
        .unwrap();
    let draft_att = store
        .add_from_path(
            &db,
            "op-draft-att",
            AttachmentOwnerInput {
                draft_id: Some(draft.id.clone()),
                note_id: None,
            },
            &sample,
        )
        .unwrap();
    assert_eq!(draft_att.ocr_status, "skipped");
    let committed = db
        .commit_draft_to_note(
            "op-commit-off",
            &draft.id,
            draft.version,
            CreateNoteInput {
                title: "转存便签".to_string(),
                ..Default::default()
            },
        )
        .unwrap();
    let moved = db.get_attachment(&draft_att.id).unwrap();
    assert_eq!(moved.note_id.as_deref(), Some(committed.id.as_str()));
    assert_eq!(moved.ocr_status, "skipped", "自动关闭时草稿转存不得自动入队");
    assert!(db.list_pending_ocr_jobs(10).unwrap().is_empty());

    // 草稿入库时关闭、转存前重新开启：转存时读取设置补入队。
    let draft2 = db
        .save_draft(
            "op-draft-2",
            SaveDraftInput {
                owner_key: "quick-bar".to_string(),
                body: "截图草稿二".to_string(),
                context_json: "{}".to_string(),
                local_only: false,
                base_version: None,
            },
        )
        .unwrap();
    let draft_att2 = store
        .add_from_path(
            &db,
            "op-draft-att-2",
            AttachmentOwnerInput {
                draft_id: Some(draft2.id.clone()),
                note_id: None,
            },
            &sample,
        )
        .unwrap();
    assert_eq!(draft_att2.ocr_status, "skipped");
    db.set_setting("op-auto-on", "ocr.auto_enabled", "true").unwrap();
    db.commit_draft_to_note(
        "op-commit-on",
        &draft2.id,
        draft2.version,
        CreateNoteInput {
            title: "转存便签二".to_string(),
            ..Default::default()
        },
    )
    .unwrap();
    let moved2 = db.get_attachment(&draft_att2.id).unwrap();
    assert_eq!(moved2.ocr_status, "queued", "转存时自动识别已开启应补入队");
    assert_eq!(db.list_pending_ocr_jobs(10).unwrap().len(), 1);

    // 自动开启后新附件正常入队。
    let queued = store
        .add_from_path(&db, "op-att-on", owner, &sample)
        .unwrap();
    assert_eq!(queued.ocr_status, "queued");
    assert_eq!(db.list_pending_ocr_jobs(10).unwrap().len(), 2);
    println!(
        "[ocr-auto] auto_enabled=false -> skipped(no job) -> manual trigger -> done; draft commit honors setting"
    );
    service.shutdown();
}

// ================================================================ set_ai_mode 双向广播 policy:changed

#[test]
fn set_ai_mode_broadcasts_policy_changed_on_both_upgrade_and_downgrade() {
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("mode.db"), dir.path()).unwrap();
    let sink = CaptureSink::new();
    db.set_event_sink(sink.clone());

    let note = create_note(&db, "op-note", "模式测试", "正文", None);
    let proposal = db
        .create_proposal(
            "op-prop",
            CreateProposalInput {
                kind: "edit".to_string(),
                target_kind: "note".to_string(),
                target_id: note.id.clone(),
                base_version: note.version,
                anchor_json: None,
                sources_json: "[]".to_string(),
                patch_json: json!({ "body": "提议的新正文" }).to_string(),
                reason: Some("升级不误杀待处理提案".to_string()),
                expires_at: None,
            },
        )
        .unwrap();
    let queued_job = db
        .enqueue_agent_job("op-job", "auto", "{}", "agent:mode-test")
        .unwrap();
    let _ = sink.take();
    assert_eq!(db.policy_version().unwrap(), 1);

    // 升级 1：local → ondemand：广播 policy:changed，策略版本不变，不误杀 pending 提案与排队作业。
    db.set_ai_mode("op-up-1", "ondemand").unwrap();
    let events = sink.take();
    assert_eq!(events.len(), 1, "升级应广播 policy:changed：{events:?}");
    assert_eq!(events[0].kind, "policy");
    assert_eq!(events[0].id, "ai.mode");
    assert_eq!(db.policy_version().unwrap(), 1);
    assert_eq!(
        db.list_proposals(Some("pending"), Some("note"), Some(&note.id))
            .unwrap()
            .len(),
        1,
        "升级不得作废 pending 提案"
    );
    assert_eq!(db.list_jobs(Some("agent"), Some("queued"), 10).unwrap().len(), 1);

    // 升级 2：ondemand → smart：同样广播，策略版本不变，提案与作业仍存活。
    db.set_ai_mode("op-up-2", "smart").unwrap();
    let events = sink.take();
    assert_eq!(events.len(), 1, "升级到智能模式应广播 policy:changed");
    assert_eq!(events[0].kind, "policy");
    assert_eq!(db.policy_version().unwrap(), 1);
    let still_pending = db
        .list_proposals(Some("pending"), Some("note"), Some(&note.id))
        .unwrap();
    assert_eq!(still_pending.len(), 1);
    assert_eq!(still_pending[0].id, proposal.id);
    assert_eq!(db.list_jobs(Some("agent"), Some("queued"), 10).unwrap().len(), 1);
    // 幂等重放不重复广播。
    db.set_ai_mode("op-up-2", "smart").unwrap();
    assert!(sink.take().is_empty(), "幂等重放不得重复广播");

    // 降级 1：smart → ondemand：广播 policy:changed，递增 policy_version，作废 pending 提案与未发 agent 作业。
    db.set_ai_mode("op-down-1", "ondemand").unwrap();
    let events = sink.take();
    assert_eq!(events.len(), 1, "降级应广播 policy:changed");
    assert_eq!(events[0].kind, "policy");
    assert_eq!(db.policy_version().unwrap(), 2);
    assert_eq!(events[0].version, 2);
    let proposals = db.list_proposals(None, Some("note"), Some(&note.id)).unwrap();
    let first = proposals.iter().find(|p| p.id == proposal.id).unwrap();
    assert_eq!(first.status, "invalidated");
    let jobs = db.list_jobs(Some("agent"), None, 10).unwrap();
    let job = jobs.iter().find(|job| job.id == queued_job.id).unwrap();
    assert_eq!(job.state, "invalidated");
    assert_eq!(job.error_code.as_deref(), Some("POLICY_CHANGED"));

    // 降级 2：ondemand → local：再次广播并递增策略版本；新 pending 提案同样被作废。
    let proposal2 = db
        .create_proposal(
            "op-prop-2",
            CreateProposalInput {
                kind: "edit".to_string(),
                target_kind: "note".to_string(),
                target_id: note.id.clone(),
                base_version: note.version,
                anchor_json: None,
                sources_json: "[]".to_string(),
                patch_json: json!({ "body": "第二条提议" }).to_string(),
                reason: None,
                expires_at: None,
            },
        )
        .unwrap();
    let _ = sink.take();
    db.set_ai_mode("op-down-2", "local").unwrap();
    let events = sink.take();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].kind, "policy");
    assert_eq!(db.policy_version().unwrap(), 3);
    assert_eq!(events[0].version, 3);
    let proposals = db.list_proposals(None, Some("note"), Some(&note.id)).unwrap();
    let second = proposals.iter().find(|p| p.id == proposal2.id).unwrap();
    assert_eq!(second.status, "invalidated");
    // 事件载荷仅含 id/version/kind，不含正文等敏感内容。
    let payload = serde_json::to_value(&events[0]).unwrap();
    let object = payload.as_object().unwrap();
    assert_eq!(object.len(), 3);
    assert!(object.contains_key("id") && object.contains_key("version") && object.contains_key("kind"));
    println!(
        "[ai-mode] policy:changed on upgrades (local->ondemand->smart, version=1, pending kept) and downgrades (smart->ondemand->local, version=3, proposals invalidated)"
    );
}
