//! v0.3.0 阶段 1 后端回归测试（自定义热键、周历/月历打点、安全外部链接）。

use stellajot_lib::platform_win::validate_external_url;
use stellajot_lib::storage::models::*;
use stellajot_lib::storage::Database;
use stellajot_lib::window::{
    normalize_quick_bar_shortcut, switch_quick_bar_shortcut_with_ops, ShortcutStatus,
};
use tempfile::tempdir;

fn setup() -> (tempfile::TempDir, Database) {
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("stellajot.db"), dir.path()).unwrap();
    (dir, db)
}

#[test]
fn shortcut_normalization_and_validation_rules() {
    assert_eq!(
        normalize_quick_bar_shortcut("ctrl + alt + n").unwrap(),
        "Ctrl+Alt+N"
    );
    assert_eq!(
        normalize_quick_bar_shortcut("Shift+Ctrl+space").unwrap(),
        "Ctrl+Shift+Space"
    );
    assert_eq!(
        normalize_quick_bar_shortcut("alt + f4").unwrap(),
        "Alt+F4"
    );
    // 拒绝单独修饰键、Shift+字母、Win 组合、Esc、空串
    assert!(normalize_quick_bar_shortcut("Ctrl").is_err());
    assert!(normalize_quick_bar_shortcut("Shift+A").is_err());
    assert!(normalize_quick_bar_shortcut("Win+Space").is_err());
    assert!(normalize_quick_bar_shortcut("Super+N").is_err());
    assert!(normalize_quick_bar_shortcut("Ctrl+Escape").is_err());
    assert!(normalize_quick_bar_shortcut("").is_err());
}

#[test]
fn shortcut_switch_handles_all_failure_and_rollback_paths() {
    let initial = ShortcutStatus {
        accelerator: "Alt+Space".to_string(),
        registered: true,
        error: None,
        hint: String::new(),
    };

    // 1) 新键注册失败 → 保留旧键
    let (s1, active1) = switch_quick_bar_shortcut_with_ops(
        &initial,
        "Ctrl+Alt+N",
        |_| Err("occupied".into()),
        |_| Ok(()),
        |_| Ok(()),
    );
    assert_eq!(s1.accelerator, "Alt+Space");
    assert!(s1.registered);
    assert_eq!(active1.as_deref(), Some("Alt+Space"));
    assert!(s1.error.as_deref().unwrap().contains("Ctrl+Alt+N"));

    // 2) 旧键注销失败 → 注销新键并回退旧键
    let mut unregistered = Vec::new();
    let (s2, active2) = switch_quick_bar_shortcut_with_ops(
        &initial,
        "Ctrl+Alt+N",
        |_| Ok(()),
        |accel| {
            unregistered.push(accel.to_string());
            if accel == "Alt+Space" {
                Err("unreg failed".into())
            } else {
                Ok(())
            }
        },
        |_| Ok(()),
    );
    assert_eq!(s2.accelerator, "Alt+Space");
    assert!(s2.registered);
    assert_eq!(active2.as_deref(), Some("Alt+Space"));
    assert_eq!(unregistered, vec!["Alt+Space", "Ctrl+Alt+N"]);

    // 3) 持久化失败 → 注销新键并恢复旧键
    let mut reg_calls = Vec::new();
    let (s3, active3) = switch_quick_bar_shortcut_with_ops(
        &initial,
        "Ctrl+Alt+N",
        |accel| {
            reg_calls.push(accel.to_string());
            Ok(())
        },
        |_| Ok(()),
        |_| Err("disk full".into()),
    );
    assert_eq!(s3.accelerator, "Alt+Space");
    assert!(s3.registered);
    assert_eq!(active3.as_deref(), Some("Alt+Space"));
    assert_eq!(reg_calls, vec!["Ctrl+Alt+N", "Alt+Space"]);

    // 4) 持久化失败且回退重注册也失败 → 如实反馈 registered=false & active=None
    let (s4, active4) = switch_quick_bar_shortcut_with_ops(
        &initial,
        "Ctrl+Alt+N",
        |accel| {
            if accel == "Alt+Space" {
                Err("re-reg failed".into())
            } else {
                Ok(())
            }
        },
        |_| Ok(()),
        |_| Err("disk full".into()),
    );
    assert!(!s4.registered);
    assert!(active4.is_none());
    assert!(s4.error.is_some());

    // 5) 正常切换成功
    let (s5, active5) = switch_quick_bar_shortcut_with_ops(
        &initial,
        "ctrl+alt+n",
        |_| Ok(()),
        |_| Ok(()),
        |_| Ok(()),
    );
    assert_eq!(s5.accelerator, "Ctrl+Alt+N");
    assert!(s5.registered);
    assert!(s5.error.is_none());
    assert_eq!(active5.as_deref(), Some("Ctrl+Alt+N"));
}

#[test]
fn list_marked_days_covers_due_at_completed_over_500_notes_and_excludes_trash_and_original_only() {
    let (_dir, db) = setup();
    let now_ms = db
        .local_ms_for_test("2026-12-25", Some("10:00"), "Asia/Shanghai")
        .unwrap();

    // 1) 超出 500 条限制的旧便签（11 月 15 日）依然能被打点
    db.create_note(
        "old-note",
        CreateNoteInput {
            body: "很早以前的便签".into(),
            day: Some("2026-11-15".into()),
            local_only: true, // 普通区可见的仅本地记录仍参与打点
            ..Default::default()
        },
    )
    .unwrap();

    // 2) 仅带 due_at（无 plan_day / due_day）的待办：2026-12-28 18:00 截止
    let due_ms = db
        .local_ms_for_test("2026-12-28", Some("18:00"), "Asia/Shanghai")
        .unwrap();
    db.create_item(
        "due-at-todo",
        CreateItemInput {
            kind: ItemKind::Todo,
            title: "仅带 dueAt 的未来待办".into(),
            due_at: Some(due_ms),
            ..Default::default()
        },
    )
    .unwrap();

    // 3) 只有已完成事项的日子（2026-12-20）仍显示内容点但 has_open_todo=false
    let done_item = db
        .create_item(
            "done-todo",
            CreateItemInput {
                kind: ItemKind::Todo,
                title: "已完成待办".into(),
                plan_day: Some("2026-12-20".into()),
                ..Default::default()
            },
        )
        .unwrap();
    db.complete_item("complete-done", &done_item.id, done_item.version)
        .unwrap();

    // 4) 改期后的待办：原计划日 2026-12-19，改到 2026-12-27；2026-12-19 仅有 original_day 不应打点
    let deferred = db
        .create_item(
            "defer-todo",
            CreateItemInput {
                kind: ItemKind::Todo,
                title: "已改期待办".into(),
                original_day: Some("2026-12-19".into()),
                plan_day: Some("2026-12-19".into()),
                ..Default::default()
            },
        )
        .unwrap();
    db.defer_item("do-defer", &deferred.id, deferred.version, "2026-12-27")
        .unwrap();

    // 5) 回收站便签不应打点（2026-12-18）
    let trashed = db
        .create_note(
            "trash-note",
            CreateNoteInput {
                body: "已删便签".into(),
                day: Some("2026-12-18".into()),
                ..Default::default()
            },
        )
        .unwrap();
    db.delete_note("del-trash-note", &trashed.id, trashed.version)
        .unwrap();

    // 校验 62 天上限
    assert!(db
        .list_marked_days("2026-10-01", "2026-12-25", Some(now_ms), Some("Asia/Shanghai"))
        .is_err());

    let marks_nov = db
        .list_marked_days("2026-11-01", "2026-11-30", Some(now_ms), Some("Asia/Shanghai"))
        .unwrap();
    assert_eq!(marks_nov.len(), 1);
    assert_eq!(marks_nov[0].day, "2026-11-15");
    assert!(marks_nov[0].has_content);
    assert!(!marks_nov[0].has_open_todo);

    let marks_dec = db
        .list_marked_days("2026-12-15", "2026-12-31", Some(now_ms), Some("Asia/Shanghai"))
        .unwrap();
    let by_day: std::collections::HashMap<_, _> =
        marks_dec.into_iter().map(|m| (m.day.clone(), m)).collect();

    assert!(!by_day.contains_key("2026-12-18"), "回收站记录不应打点");
    assert!(!by_day.contains_key("2026-12-19"), "仅有 original_day 不应打点");
    assert!(by_day["2026-12-20"].has_content && !by_day["2026-12-20"].has_open_todo);
    assert!(by_day["2026-12-27"].has_content && by_day["2026-12-27"].has_open_todo);
    assert!(by_day["2026-12-28"].has_content && by_day["2026-12-28"].has_open_todo);
}

#[test]
fn external_url_validation_accepts_http_https_and_rejects_unsafe_targets() {
    assert_eq!(
        validate_external_url("https://example.com/docs?a=1#top").unwrap(),
        "https://example.com/docs?a=1#top"
    );
    assert_eq!(
        validate_external_url("http://127.0.0.1:8080/test").unwrap(),
        "http://127.0.0.1:8080/test"
    );
    for bad in [
        "",
        "javascript:alert(1)",
        "file:///C:/Windows/System32/cmd.exe",
        "\\\\server\\share\\file.txt",
        "C:\\Users\\test\\doc.txt",
        "mailto:test@example.com",
        "https://good.com@evil.com",
        "https://example.com/a b",
        "https://",
        "http://..invalid",
    ] {
        assert!(validate_external_url(bad).is_err(), "应拒绝非法地址：{bad}");
    }
}
