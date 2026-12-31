//! v0.3.0 §4.5 & §6.2 重复提醒端到端回归测试：
//! - 每天 / 工作日 / 多星期 / 月末 31 日回落后恢复 / 夏令时
//! - 稍后提醒不漂移系列基准与相对截止
//! - 离线多日仅一步推进到最近到期期次并标记 previousMissed
//! - 完成生成后继 + 撤销物理删除未改动后继（不进回收站）+ 再次完成
//! - 后继被修改后撤销整批拒绝
//! - 跳过本次 / 停止重复 / 只删本次 vs 删除整个系列 / 恢复与重开冲突保护
//! - MCP 读取重复摘要 + 拒绝 clearRemindAt 隐式停止重复
//! - Markdown 导出附注实际重复规则
//! - Schema v11 → v12 迁移 + 迁移前快照（含 private_attachments/）+ 重复有效项预检中止 + 旧版拒开高版本

use chrono::NaiveDate;
use rusqlite::Connection;
use serde_json::json;
use stellajot_lib::mcp::tools::call_tool;
use stellajot_lib::mcp::{create_mcp_client, set_mcp_policy};
use stellajot_lib::schedule::repeat::{
    latest_due_occurrence, next_occurrence_after, resolve_local_occurrence_ms, RepeatRule,
};
use stellajot_lib::scheduler::{check_due_reminders, snooze_reminder};
use stellajot_lib::storage::migrations::LATEST_SCHEMA_VERSION;
use stellajot_lib::storage::models::*;
use stellajot_lib::storage::Database;
use tempfile::tempdir;

fn shanghai_ms(y: i32, m: u32, d: u32, hhmm: &str) -> i64 {
    let date = NaiveDate::from_ymd_opt(y, m, d).unwrap();
    resolve_local_occurrence_ms(date, hhmm, chrono_tz::Asia::Shanghai).unwrap()
}

fn daily_rule(time: &str) -> RepeatRule {
    RepeatRule {
        freq: "daily".to_string(),
        interval: 1,
        basis: None,
        by_weekday: vec![],
        by_monthday: None,
        local_time: time.to_string(),
        tz: "Asia/Shanghai".to_string(),
        plan_day_offset: 0,
        due_offset_min: None,
        due_day_offset: None,
    }
}

#[test]
fn repeat_rule_engine_handles_weekdays_weekly_month31_and_dst() {
    // 1. 周一至周五：周五 09:00 → 下周一 09:00
    let weekdays = RepeatRule {
        freq: "weekdays".into(),
        interval: 1,
        basis: None,
        by_weekday: vec![],
        by_monthday: None,
        local_time: "09:00".into(),
        tz: "Asia/Shanghai".into(),
        plan_day_offset: 0,
        due_offset_min: None,
        due_day_offset: None,
    };
    let fri = shanghai_ms(2026, 12, 25, "09:00"); // 2026-12-25 是周五
    let next = next_occurrence_after(&weekdays, fri).unwrap();
    assert_eq!(next.day, "2026-12-28");
    assert_eq!(next.occurrence_key, "2026-12-28T09:00");

    // 2. 多星期（周一、三）：周一后 → 周三，周三后 → 下周一
    let weekly = RepeatRule {
        freq: "weekly".into(),
        interval: 1,
        basis: None,
        by_weekday: vec![3, 1],
        by_monthday: None,
        local_time: "08:30".into(),
        tz: "Asia/Shanghai".into(),
        plan_day_offset: 0,
        due_offset_min: None,
        due_day_offset: None,
    };
    assert_eq!(weekly.validate_and_normalize().unwrap().summary(), "每周一、三 08:30");
    assert_eq!(
        weekly.validate_and_normalize().unwrap().markdown_note(),
        "每周一、三重复"
    );
    let mon = shanghai_ms(2026, 12, 28, "08:30");
    let wed = next_occurrence_after(&weekly, mon).unwrap();
    assert_eq!(wed.day, "2026-12-30");
    let next_mon = next_occurrence_after(&weekly, wed.remind_at).unwrap();
    assert_eq!(next_mon.day, "2027-01-04");

    // 3. 每月 31 日：1 月 31 日 → 2 月 28 日回落 → 3 月 31 日恢复！
    let monthly31 = RepeatRule {
        freq: "monthly".into(),
        interval: 1,
        basis: None,
        by_weekday: vec![],
        by_monthday: Some(31),
        local_time: "10:00".into(),
        tz: "Asia/Shanghai".into(),
        plan_day_offset: 0,
        due_offset_min: None,
        due_day_offset: None,
    };
    let jan31 = shanghai_ms(2026, 1, 31, "10:00");
    let feb = next_occurrence_after(&monthly31, jan31).unwrap();
    assert_eq!(feb.day, "2026-02-28");
    let mar = next_occurrence_after(&monthly31, feb.remind_at).unwrap();
    assert_eq!(mar.day, "2026-03-31");

    // 4. 夏令时缺失时刻（America/New_York 2026-03-08 02:30 不存在 → 顺推到 03:00）
    let dst_rule = RepeatRule {
        freq: "daily".into(),
        interval: 1,
        basis: None,
        by_weekday: vec![],
        by_monthday: None,
        local_time: "02:30".into(),
        tz: "America/New_York".into(),
        plan_day_offset: 0,
        due_offset_min: None,
        due_day_offset: None,
    };
    let sat = resolve_local_occurrence_ms(
        NaiveDate::from_ymd_opt(2026, 3, 7).unwrap(),
        "02:30",
        chrono_tz::America::New_York,
    )
    .unwrap();
    let sun = next_occurrence_after(&dst_rule, sat).unwrap();
    assert_eq!(sun.day, "2026-03-08");
    let expected_sun = resolve_local_occurrence_ms(
        NaiveDate::from_ymd_opt(2026, 3, 8).unwrap(),
        "03:00",
        chrono_tz::America::New_York,
    )
    .unwrap();
    assert_eq!(sun.remind_at, expected_sun);

    // 5. 离线三天：只推进到最近已到期次
    let mon_0800 = shanghai_ms(2026, 12, 21, "08:00");
    let thu_0900 = shanghai_ms(2026, 12, 24, "09:00");
    let latest = latest_due_occurrence(&daily_rule("08:00"), mon_0800, thu_0900)
        .unwrap()
        .unwrap();
    assert_eq!(latest.day, "2026-12-24");
    assert_eq!(latest.occurrence_key, "2026-12-24T08:00");
}

#[test]
fn complete_undo_hard_deletes_successor_and_modified_successor_blocks_undo() {
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("stellajot.db"), dir.path()).unwrap();

    // 设一个未来时间，避免 now_ms 超过它
    let future_base = shanghai_ms(2030, 5, 1, "08:00");
    let item = db
        .create_item(
            "create-1",
            CreateItemInput {
                kind: ItemKind::Todo,
                title: "吃维生素".into(),
                plan_day: Some("2030-05-01".into()),
                remind_at: Some(future_base),
                due_at: Some(future_base + 30 * 60_000),
                repeat_rule: Some(daily_rule("08:00")),
                tz: "Asia/Shanghai".into(),
                ..Default::default()
            },
        )
        .unwrap();
    assert!(item.series_id.is_some());
    assert_eq!(item.occurrence_key.as_deref(), Some("2030-05-01T08:00"));
    assert_eq!(item.repeat_rule.as_ref().unwrap().due_offset_min, Some(30));

    // 完成本期：应生成 2030-05-02T08:00 且相对截止仍保持 +30 分钟
    let done = db.complete_item("comp-1", &item.id, item.version).unwrap();
    assert_eq!(done.status, ItemStatus::Done);
    let open_items = db
        .list_items(ItemFilter {
            status: Some(ItemStatus::Open),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(open_items.len(), 1);
    let succ = &open_items[0];
    assert_eq!(succ.series_id, item.series_id);
    assert_eq!(succ.occurrence_key.as_deref(), Some("2030-05-02T08:00"));
    assert_eq!(
        succ.due_at.unwrap() - succ.remind_at.unwrap(),
        30 * 60_000
    );

    // 撤销完成：未改动后继必须被物理删除（不进回收站），且原期恢复 open
    let batch = db.batch_id_for_operation("comp-1").unwrap().unwrap();
    db.undo_batch(&batch).unwrap();
    assert!(db.get_item(&succ.id).is_err(), "自动后继应被物理删除而非软删");
    assert_eq!(db.list_trash(100).unwrap().len(), 0, "撤销完成不得污染回收站");
    let reopened = db.get_item(&item.id).unwrap();
    assert_eq!(reopened.status, ItemStatus::Open);
    assert!(reopened.repeat_rule.is_some());

    // 再次完成：能正常再次生成同一发生键 2030-05-02T08:00！
    db.complete_item("comp-2", &reopened.id, reopened.version).unwrap();
    let open_items_2 = db
        .list_items(ItemFilter {
            status: Some(ItemStatus::Open),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(open_items_2.len(), 1);
    let succ2 = &open_items_2[0];
    assert_eq!(succ2.occurrence_key.as_deref(), Some("2030-05-02T08:00"));

    // 修改后继后，撤销 comp-2 必须被整批拒绝，后继修改保留
    db.update_item(
        "edit-succ2",
        &succ2.id,
        succ2.version,
        ItemPatch {
            title: Some("吃维生素（加量）".into()),
            ..Default::default()
        },
    )
    .unwrap();
    let batch2 = db.batch_id_for_operation("comp-2").unwrap().unwrap();
    let err = db.undo_batch(&batch2).unwrap_err();
    assert_eq!(err.code, "UNDO_CONFLICT");
    assert!(err.message.contains("下一次事项已变化"));
    assert_eq!(db.get_item(&succ2.id).unwrap().title, "吃维生素（加量）");
    assert_eq!(db.get_item(&item.id).unwrap().status, ItemStatus::Done);
}

#[test]
fn snooze_does_not_drift_and_offline_advance_sets_previous_missed() {
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("stellajot.db"), dir.path()).unwrap();

    let mon_0800 = shanghai_ms(2026, 12, 21, "08:00");
    let item = db
        .create_item(
            "create-s",
            CreateItemInput {
                kind: ItemKind::Todo,
                title: "晨会".into(),
                plan_day: Some("2026-12-21".into()),
                remind_at: Some(mon_0800),
                repeat_rule: Some(daily_rule("08:00")),
                tz: "Asia/Shanghai".into(),
                ..Default::default()
            },
        )
        .unwrap();

    // 稍后提醒 10 分钟：不能改变 occurrence_key 与 repeat_rule.local_time
    let snoozed = snooze_reminder(&db, "snz-1", &item.id, item.version, 10).unwrap();
    assert_eq!(snoozed.occurrence_key.as_deref(), Some("2026-12-21T08:00"));
    assert_eq!(snoozed.repeat_rule.as_ref().unwrap().local_time, "08:00");

    // 离线三天到周四 08:05 扫描：一步推进到 2026-12-24T08:00，标记 previousMissed = true，且只出 1 条到期提醒
    let thu_0805 = shanghai_ms(2026, 12, 24, "08:05");
    let due = check_due_reminders(&db, thu_0805).unwrap();
    assert_eq!(due.len(), 1);
    let advanced = db.get_item(&item.id).unwrap();
    assert_eq!(advanced.occurrence_key.as_deref(), Some("2026-12-24T08:00"));
    assert_eq!(advanced.remind_at, Some(shanghai_ms(2026, 12, 24, "08:00")));
    assert!(advanced.previous_missed);
    // 仍只有 1 条有效未完成项
    let open_count = db
        .list_items(ItemFilter {
            status: Some(ItemStatus::Open),
            ..Default::default()
        })
        .unwrap()
        .len();
    assert_eq!(open_count, 1);
}

#[test]
fn skip_stop_delete_scopes_restore_conflict_and_export_and_mcp() {
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("stellajot.db"), dir.path()).unwrap();

    let base = shanghai_ms(2030, 6, 1, "09:00");
    let item = db
        .create_item(
            "c-1",
            CreateItemInput {
                kind: ItemKind::Todo,
                title: "交周报".into(),
                plan_day: Some("2030-06-01".into()),
                remind_at: Some(base),
                repeat_rule: Some(daily_rule("09:00")),
                tz: "Asia/Shanghai".into(),
                ..Default::default()
            },
        )
        .unwrap();

    // 导出 Markdown 应包含重复规则附注
    let exported = db.export_day("2030-06-01", base).unwrap();
    let md = std::fs::read_to_string(&exported.path).unwrap();
    assert!(md.contains("交周报（每天重复）"), "{md}");

    // 跳过本次：推进到 2030-06-02 且 previous_missed = false
    let skipped = db
        .skip_recurring_occurrence("skip-1", &item.id, item.version, item.occurrence_key.as_deref())
        .unwrap();
    assert_eq!(skipped.occurrence_key.as_deref(), Some("2030-06-02T09:00"));
    assert!(!skipped.previous_missed);

    // MCP 测试：可读 repeat 摘要，且 update_task(clearRemindAt: true) 直接报错拒绝
    set_mcp_policy(&db, "mcp-pol", true, true, true, None).unwrap();
    let client = create_mcp_client(&db, "mcp-c", "test-ai", "read_write").unwrap();
    let list_res = call_tool(
        &db,
        None,
        Some(&client.token),
        "get_tasks",
        &json!({ "day": "2030-06-02" }),
    )
    .unwrap();
    let tasks = list_res["tasks"].as_array().unwrap();
    assert_eq!(tasks[0]["repeat"], json!("每天 09:00"));
    assert_eq!(tasks[0]["previousMissed"], json!(false));

    let reject_clear = call_tool(
        &db,
        None,
        Some(&client.token),
        "update_task",
        &json!({
            "itemId": skipped.id,
            "baseVersion": skipped.version,
            "clearRemindAt": true,
            "requestId": "mcp-clear-1"
        }),
    );
    assert!(reject_clear.is_err(), "MCP 不得对重复待办隐式清除提醒");

    // 完成一期后再只删本次：生成下一期，且冲突恢复被拒绝
    let done = db
        .complete_item("comp-s1", &skipped.id, skipped.version)
        .unwrap();
    let active_next = db
        .list_items(ItemFilter {
            status: Some(ItemStatus::Open),
            ..Default::default()
        })
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(active_next.occurrence_key.as_deref(), Some("2030-06-03T09:00"));

    // 刚完成的最近一期支持直接取消勾选重开：自动撤回未改动的新生成下一期，并保留重复规则
    let reopened_latest = db
        .update_item(
            "reopen-latest-ok",
            &done.id,
            done.version,
            ItemPatch {
                status: Some(ItemStatus::Open),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(reopened_latest.status, ItemStatus::Open);
    assert!(reopened_latest.repeat_rule.is_some());
    assert!(db.get_item(&active_next.id).is_err());

    // 再次完成两期后，重开更早的历史期次仍应被拒绝（防重）
    let done_again = db
        .complete_item("comp-s1-again", &reopened_latest.id, reopened_latest.version)
        .unwrap();
    let active_next = db
        .list_items(ItemFilter {
            status: Some(ItemStatus::Open),
            ..Default::default()
        })
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(active_next.occurrence_key.as_deref(), Some("2030-06-03T09:00"));
    // 已被用户编辑/推进过（version > 1）的下一期也不允许通过重开旧期次覆盖删除
    let edited_next = db
        .update_item(
            "edit-next-title",
            &active_next.id,
            active_next.version,
            ItemPatch {
                title: Some("晨间站会（改期确认）".into()),
                ..Default::default()
            },
        )
        .unwrap();
    assert!(db
        .update_item(
            "reopen-conflict",
            &done_again.id,
            done_again.version,
            ItemPatch {
                status: Some(ItemStatus::Open),
                ..Default::default()
            }
        )
        .is_err());
    let active_next = edited_next;

    // 只删本次：当前移入回收站并生成 2030-06-04
    let del_one = db
        .delete_recurring_item(
            "del-occ-1",
            &active_next.id,
            active_next.version,
            "occurrence",
            active_next.occurrence_key.as_deref(),
        )
        .unwrap();
    assert_eq!(del_one.deleted_count, 1);
    let after_del = del_one.next_item.unwrap();
    assert_eq!(after_del.occurrence_key.as_deref(), Some("2030-06-04T09:00"));

    // 尝试从回收站恢复 active_next：因系列已有 after_del，必须拒绝！
    assert!(db
        .restore_from_trash("restore-conflict", "item", &active_next.id)
        .is_err());

    // 预览系列数量并删除整个系列（含当前项与历史已完成项）
    let preview = db.preview_recurring_series(&after_del.id).unwrap();
    assert_eq!(preview.active_count, 1);
    assert_eq!(preview.history_count, 1);

    let del_all = db
        .delete_recurring_item(
            "del-series-1",
            &after_del.id,
            after_del.version,
            "series",
            after_del.occurrence_key.as_deref(),
        )
        .unwrap();
    assert_eq!(del_all.deleted_count, 2);
    assert!(del_all.next_item.is_none());

    // 停止重复测试：新建一条然后停止重复，变为普通一次性待办
    let another = db
        .create_item(
            "c-2",
            CreateItemInput {
                kind: ItemKind::Todo,
                title: "浇花".into(),
                plan_day: Some("2030-07-01".into()),
                remind_at: Some(shanghai_ms(2030, 7, 1, "08:00")),
                repeat_rule: Some(daily_rule("08:00")),
                tz: "Asia/Shanghai".into(),
                ..Default::default()
            },
        )
        .unwrap();
    let stopped = db
        .stop_recurring_series("stop-1", &another.id, another.version, None)
        .unwrap();
    assert!(stopped.repeat_rule.is_none());
    assert!(stopped.series_id.is_none());
    assert!(stopped.remind_at.is_some());
}

#[test]
fn v11_to_v12_migration_snapshots_private_attachments_and_aborts_on_duplicate_open() {
    let dir = tempdir().unwrap();
    // 先创建正常 v12 库再手工降级模拟 v11，同时放置 private_attachments/ 文件
    let db = Database::open(dir.path().join("stellajot.db"), dir.path()).unwrap();
    assert_eq!(db.schema_version().unwrap(), LATEST_SCHEMA_VERSION);
    let db_path = db.database_path().to_path_buf();
    drop(db);

    let priv_dir = dir.path().join("private_attachments");
    std::fs::create_dir_all(&priv_dir).unwrap();
    std::fs::write(priv_dir.join("cipher.bin"), b"fake-encrypted-payload").unwrap();

    // 模拟 v11 库：删除 v12 迁移记录、索引与 user_version=11（保留旧表结构用于测试幂等迁移）
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "DROP INDEX IF EXISTS items_one_open_per_series;
             DELETE FROM schema_migrations WHERE version >= 12;
             PRAGMA user_version = 11;",
        )
        .unwrap();
    }

    // 重新打开触发 v11 → v12 迁移 + 迁移前快照
    let reopened = Database::open(&db_path, dir.path()).unwrap();
    assert_eq!(reopened.schema_version().unwrap(), 18);
    let snap_dir = reopened
        .get_setting_json("migration.v12_snapshot")
        .unwrap()
        .and_then(|v| v.as_str().map(str::to_string))
        .expect("应生成 v12 迁移前快照");
    assert!(std::path::Path::new(&snap_dir).join("stellajot.db").is_file());
    assert!(std::path::Path::new(&snap_dir)
        .join("private_attachments")
        .join("cipher.bin")
        .is_file());
    drop(reopened);

    // 测试预检中止：制造同 series_id 两条 open 未删除项，降级回 v11 后打开应中止
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "DROP INDEX IF EXISTS items_one_open_per_series;
             INSERT INTO items(id,kind,title,tz,series_id,occurrence_key,created_at,updated_at)
             VALUES('dup-1','todo','A','Asia/Shanghai','ser-dup','k1',1,1),
                   ('dup-2','todo','B','Asia/Shanghai','ser-dup','k2',1,1);
             DELETE FROM schema_migrations WHERE version >= 12;
             PRAGMA user_version = 11;",
        )
        .unwrap();
    }
    let err = match Database::open(&db_path, dir.path()) {
        Ok(_) => panic!("存在同系列双未完成项时必须中止迁移"),
        Err(e) => e,
    };
    assert!(
        err.message.contains("条未完成事项") && err.message.contains("已中止迁移"),
        "应报告重复有效项并中止迁移，收到：{err}"
    );

    // 测试旧版拒开更高版本库（user_version = 99）
    let dir2 = tempdir().unwrap();
    let db2 = Database::open(dir2.path().join("stellajot.db"), dir2.path()).unwrap();
    let db2_path = db2.database_path().to_path_buf();
    drop(db2);
    {
        let conn = Connection::open(&db2_path).unwrap();
        conn.execute_batch(
            "INSERT INTO schema_migrations(version, applied_at, description) VALUES(99, 1, 'future');
             PRAGMA user_version = 99;",
        )
        .unwrap();
    }
    let future_err = match Database::open(&db2_path, dir2.path()) {
        Ok(_) => panic!("旧版应用必须拒绝打开更高版本库"),
        Err(e) => e,
    };
    assert_eq!(future_err.code, "STORAGE_ERROR");
    assert!(future_err.message.contains("高于当前应用支持"));
}

#[test]
fn v051_repeat_interval_completion_basis_urgent_and_multi_day_snooze() {
    // 1. 每 3 天重复（interval = 3）
    let every3days = RepeatRule {
        freq: "daily".into(),
        interval: 3,
        basis: None,
        by_weekday: vec![],
        by_monthday: None,
        local_time: "09:00".into(),
        tz: "Asia/Shanghai".into(),
        plan_day_offset: 0,
        due_offset_min: None,
        due_day_offset: None,
    };
    assert_eq!(every3days.validate_and_normalize().unwrap().summary(), "每 3 天 09:00");
    let d1 = shanghai_ms(2026, 12, 20, "09:00");
    let d2 = next_occurrence_after(&every3days, d1).unwrap();
    assert_eq!(d2.day, "2026-12-23");

    // 2. 每 2 个月 31 日（月末自动回落再恢复）
    let every2months = RepeatRule {
        freq: "monthly".into(),
        interval: 2,
        basis: None,
        by_weekday: vec![],
        by_monthday: Some(31),
        local_time: "10:00".into(),
        tz: "Asia/Shanghai".into(),
        plan_day_offset: 0,
        due_offset_min: None,
        due_day_offset: None,
    };
    assert_eq!(
        every2months.validate_and_normalize().unwrap().summary(),
        "每 2 个月 31 日 10:00"
    );
    let dec31 = shanghai_ms(2026, 12, 31, "10:00");
    let feb = next_occurrence_after(&every2months, dec31).unwrap();
    assert_eq!(feb.day, "2027-02-28");
    let apr = next_occurrence_after(&every2months, feb.remind_at).unwrap();
    assert_eq!(apr.day, "2027-04-30");

    // 3. 按完成日顺延（basis = completion）：即使过期不自动跳期，完成后再顺延 N 天，并继承 urgent=true
    let dir = tempdir().unwrap();
    let db = Database::open(dir.path().join("stellajot.db"), dir.path()).unwrap();
    let habit_rule = RepeatRule {
        freq: "daily".into(),
        interval: 5,
        basis: Some("completion".into()),
        by_weekday: vec![],
        by_monthday: None,
        local_time: "09:00".into(),
        tz: "Asia/Shanghai".into(),
        plan_day_offset: 0,
        due_offset_min: None,
        due_day_offset: None,
    };
    assert!(habit_rule.validate_and_normalize().unwrap().summary().contains("按完成日"));
    let created = db
        .create_item(
            "op-urgent-habit",
            CreateItemInput {
                kind: ItemKind::Todo,
                title: "更换净水滤芯".into(),
                plan_day: Some("2026-12-20".into()),
                remind_at: Some(d1),
                repeat_rule: Some(habit_rule),
                urgent: true,
                ..Default::default()
            },
        )
        .unwrap();
    assert!(created.urgent);
    // 完成后应自动生成下一期并继承 urgent = true
    let done = db.complete_item("op-done-habit", &created.id, created.version).unwrap();
    assert_eq!(done.status, ItemStatus::Done);
    let open_items = db
        .list_items(ItemFilter {
            status: Some(ItemStatus::Open),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(open_items.len(), 1);
    assert!(open_items[0].urgent, "强提醒标记应继承到下一重复期次");
    assert_eq!(open_items[0].repeat_rule.as_ref().unwrap().interval, 5);
    assert_eq!(
        open_items[0].repeat_rule.as_ref().unwrap().basis.as_deref(),
        Some("completion")
    );

    // 4. 支持跨天稍后提醒（如 1500 分钟 > 24h）
    let snoozed = stellajot_core::scheduler::snooze_reminder(
        &db,
        "op-snooze-25h",
        &open_items[0].id,
        open_items[0].version,
        1500,
    )
    .unwrap();
    assert!(snoozed.remind_at.unwrap() > open_items[0].created_at);
}
