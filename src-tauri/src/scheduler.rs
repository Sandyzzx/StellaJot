//! 本地后台调度器（纯本地、零云端唤醒）。
//!
//! 提供三件收尾能力：
//! 1. 每日首次持久化变更后的自动一致性备份（v1.2 §8.2），单日最多 1 次，遵守 `data.backup_keep`；
//! 2. 启动自检后的温和回收站到期清理（`purge_trash(purge_all = false)`）；
//! 3. 本地到期提醒调度：合并所有到期/错过的提醒并按 `(item_id, remind_at)` 去重，
//!    用户提醒完全独立于助手静默时段（21:00–08:30 照常触发）。
//!
//! 所有入口都接受显式 `now_ms`，便于确定性单元测试；生产环境由 `AppState` 在后台线程中驱动。

use std::sync::Arc;

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::agent::types::{AgentTaskInput};
use crate::agent::{AgentService, AgentTask};
use crate::error::{ApiError, Result};
use crate::storage::models::{
    item_from_row, BackupReport, DomainEvent, DomainEventName, Item, ItemStatus, PurgeReport,
    ITEM_COLS,
};
use crate::storage::policy::invalidate_pending_proposals_for_target;
use crate::storage::writer::{fetch_item, sync_item_doc};
use crate::storage::{
    read_setting_bool, read_setting_i64, read_setting_string, record_history, Database,
};
use crate::util::{local_date, now_ms as system_now_ms, parse_tz, DEFAULT_TZ};

/// 自动备份“最近一次执行日期（本地日历 YYYY-MM-DD）”设置键。
pub const LAST_AUTO_BACKUP_DAY_KEY: &str = "data.last_auto_backup_day";
/// 自动备份最近一次执行时刻（UTC 毫秒）。
pub const LAST_AUTO_BACKUP_AT_KEY: &str = "data.last_auto_backup_at";
/// 自动备份最近一次结果：`"ok"` / `"failed"`。
pub const LAST_AUTO_BACKUP_STATUS_KEY: &str = "data.last_auto_backup_status";
/// 自动备份最近一次成功目录。
pub const LAST_AUTO_BACKUP_DIR_KEY: &str = "data.last_auto_backup_dir";
/// 自动备份最近一次失败原因（仅诊断，不含正文）。
pub const LAST_AUTO_BACKUP_ERROR_KEY: &str = "data.last_auto_backup_error";

/// 兼容保留：旧版本用该设置记录已触发提醒；A.1 起由 `reminder_events` 持久化队列取代。
pub const REMINDERS_FIRED_KEY: &str = "reminders.fired";

/// 稍后提醒的允许范围（分钟）。
pub const SNOOZE_MINUTES_MIN: i64 = 1;
pub const SNOOZE_MINUTES_MAX: i64 = 1440;

/// 超过该阈值的到期提醒标记为“错过的提醒”（合并展示，不连续弹窗）。
pub const MISSED_THRESHOLD_MS: i64 = 60_000;

// ---------------------------------------------------------------- 每日自动备份

/// `maybe_run_daily_auto_backup` 的结果。
#[derive(Debug, Clone)]
pub enum AutoBackupOutcome {
    /// 本次完成了一次一致性备份。
    Performed(BackupReport),
    /// 当日（按 `app.tz` 本地日历）已经执行过，跳过。
    AlreadyDone { day: String },
    /// 本次尝试失败，已记录诊断状态，不中断业务。
    Failed { day: String, error: String },
}

/// 本地日历日（`YYYY-MM-DD`，按 `app.tz`）。
pub fn local_day_for(now_ms: i64, tz_name: &str) -> String {
    let tz = parse_tz(tz_name).unwrap_or(chrono_tz::Asia::Shanghai);
    local_date(now_ms, tz)
}

fn write_setting_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &str,
    value: &Value,
) -> Result<()> {
    tx.execute(
        "INSERT INTO settings(key, value_json) VALUES(?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
        params![key, serde_json::to_string(value)?],
    )?;
    Ok(())
}

fn record_backup_status(
    db: &Database,
    day: &str,
    at_ms: i64,
    status: &str,
    backup_dir: Option<&str>,
    error: Option<&str>,
) -> Result<()> {
    db.with_tx(|tx| {
        write_setting_tx(tx, LAST_AUTO_BACKUP_DAY_KEY, &json!(day))?;
        write_setting_tx(tx, LAST_AUTO_BACKUP_AT_KEY, &json!(at_ms))?;
        write_setting_tx(tx, LAST_AUTO_BACKUP_STATUS_KEY, &json!(status))?;
        write_setting_tx(
            tx,
            LAST_AUTO_BACKUP_DIR_KEY,
            &match backup_dir {
                Some(dir) => json!(dir),
                None => Value::Null,
            },
        )?;
        write_setting_tx(
            tx,
            LAST_AUTO_BACKUP_ERROR_KEY,
            &match error {
                Some(message) => json!(message),
                None => Value::Null,
            },
        )?;
        Ok(())
    })
}

/// 每日首次持久化变更后的自动备份（确定性入口，`now_ms` 由调用方注入）。
///
/// - 按 `app.tz` 计算本地日历日，读取 `data.last_auto_backup_day`；
/// - 当日尚未执行过时调用一次 `create_backup(None)`（自动遵守 `data.backup_keep`）；
/// - 单日最多自动尝试 1 次：成功/失败都会记录当日日期；失败仅写入诊断状态，不返回错误中断业务；
/// - 读取设置本身失败时才返回 `Err`。
pub fn maybe_run_daily_auto_backup(db: &Database, now_ms: i64) -> Result<AutoBackupOutcome> {
    let tz_name = db.with_conn(|conn| read_setting_string(conn, "app.tz", DEFAULT_TZ))?;
    let day = local_day_for(now_ms, &tz_name);
    let last_day = db
        .get_setting_json(LAST_AUTO_BACKUP_DAY_KEY)?
        .and_then(|value| value.as_str().map(str::to_string));
    if last_day.as_deref() == Some(day.as_str()) {
        return Ok(AutoBackupOutcome::AlreadyDone { day });
    }

    match db.create_backup(None) {
        Ok(report) => {
            record_backup_status(
                db,
                &day,
                now_ms,
                "ok",
                Some(&report.backup_dir),
                None,
            )?;
            Ok(AutoBackupOutcome::Performed(report))
        }
        Err(error) => {
            let message = format!("[{}] {}", error.code, error.message);
            // 记录失败状态本身尽力而为；即使诊断写入失败也不影响业务调用方。
            let _ = record_backup_status(db, &day, now_ms, "failed", None, Some(&message));
            Ok(AutoBackupOutcome::Failed {
                day,
                error: message,
            })
        }
    }
}

// ---------------------------------------------------------------- 启动回收站到期清理

/// 应用启动自检后调用一次：仅清理已超过 `data.trash_retention_days` 的记录，
/// 绝不触碰保留期内的记录；操作使用唯一幂等 ID，重复启动不会重复删除。
pub fn purge_expired_trash_on_startup(db: &Database) -> Result<PurgeReport> {
    let operation_id = format!("startup-purge-{}", uuid::Uuid::new_v4());
    db.purge_trash(&operation_id, false)
}

// ---------------------------------------------------------------- 本地到期提醒

/// 推送给前端的到期提醒条目（合并到一条 `reminder:due` 事件中）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DueReminder {
    pub item: Item,
    /// 距离 `remind_at` 已过去的毫秒数（未到期为 0）。
    pub overdue_ms: i64,
    /// 是否属于错过的提醒（超过 [`MISSED_THRESHOLD_MS`]）。
    pub missed: bool,
}

/// 提醒事件关联键：`<itemId>:<remindAtMs>`（事项 + 本次提醒时间）。
pub fn reminder_key(item_id: &str, remind_at: i64) -> String {
    format!("{item_id}:{remind_at}")
}

/// 供提醒窗与主面板使用的持久化提醒视图。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReminderView {
    pub key: String,
    pub item: Item,
    pub remind_at: i64,
    pub overdue_ms: i64,
    pub missed: bool,
    /// pending（待展示）/ displayed（已展示未处理）等。
    pub state: String,
    pub display_count: i64,
    pub displayed_at: Option<i64>,
}

fn view_from_item(item: Item, key: String, remind_at: i64, state: String, display_count: i64, displayed_at: Option<i64>, now_ms: i64) -> ReminderView {
    let overdue_ms = (now_ms - remind_at).max(0);
    ReminderView {
        key,
        item,
        remind_at,
        overdue_ms,
        missed: overdue_ms > MISSED_THRESHOLD_MS,
        state,
        display_count,
        displayed_at,
    }
}

fn anonymous_ref(key: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(key.as_bytes());
    digest.iter().take(6).map(|byte| format!("{byte:02x}")).collect()
}

/// 提醒诊断日志：只记录匿名关联标识、计划时间、阶段、状态与失败类别，不写正文/标题/事项 ID。
pub fn record_reminder_diagnostic(
    db: &Database,
    stage: &str,
    key: &str,
    due_ms: i64,
    state: &str,
    error_code: Option<&str>,
) {
    let log_dir = db.data_dir().join("logs");
    if std::fs::create_dir_all(&log_dir).is_err() {
        return;
    }
    let entry = serde_json::json!({
        "at": system_now_ms(),
        "kind": format!("reminder_{stage}"),
        "ref": anonymous_ref(key),
        "dueMs": due_ms,
        "state": state,
        "errorCode": error_code,
    });
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_dir.join("diagnostics.jsonl"))
    {
        use std::io::Write;
        let _ = writeln!(file, "{entry}");
    }
}

fn valid_live_item(item: &Item, remind_at: i64) -> bool {
    item.deleted_at.is_none() && item.status == ItemStatus::Open && item.remind_at == Some(remind_at)
}

/// 展示前再次校验：已完成、删除、改期的旧事件及时标记失效。
fn revalidate_events_tx(tx: &rusqlite::Transaction<'_>, now_ms: i64) -> Result<Vec<(String, i64)>> {
    let rows: Vec<(String, String, i64)> = {
        let mut stmt = tx.prepare(
            "SELECT key, item_id, remind_at FROM reminder_events
             WHERE state IN ('pending','displayed') ORDER BY remind_at, key",
        )?;
        let mapped = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
        mapped.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut invalidated = Vec::new();
    for (key, item_id, remind_at) in rows {
        let item = fetch_item(tx, &item_id)?;
        let valid = item.as_ref().is_some_and(|item| valid_live_item(item, remind_at));
        if !valid {
            tx.execute(
                "UPDATE reminder_events SET state='invalidated', resolved_at=?1 WHERE key=?2 AND state IN ('pending','displayed')",
                params![now_ms, key],
            )?;
            invalidated.push((key, remind_at));
        }
    }
    Ok(invalidated)
}

/// 扫描未删除、未完成且 `remind_at <= now_ms` 的 `items`，把到期事项写入持久化待展示队列。
///
/// - 以「事项 ID + 本次提醒时间」去重（重启后仍生效）；
/// - 不标记为已展示：只有提醒窗渲染并回执后才转为 displayed；
/// - 不检查助手静默时段：用户设定的提醒在 21:00–08:30 照常触发；
/// - 返回本次新进入待展示队列的到期提醒（兼容旧调用方）。
pub fn check_due_reminders(db: &Database, now_ms: i64) -> Result<Vec<DueReminder>> {
    let (reminders, invalidated, queued_keys) = db.with_tx(|tx| {
        let invalidated = revalidate_events_tx(tx, now_ms)?;
        let due_items: Vec<Item> = {
            let sql = format!(
                "SELECT {ITEM_COLS} FROM items
                 WHERE deleted_at IS NULL AND status='open' AND remind_at IS NOT NULL AND remind_at <= ?1
                 ORDER BY remind_at, id"
            );
            let mut stmt = tx.prepare(&sql)?;
            let rows = stmt.query_map(params![now_ms], item_from_row)?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        let mut reminders = Vec::new();
        let mut queued = Vec::new();
        for item in due_items {
            let Some(remind_at) = item.remind_at else {
                continue;
            };
            let key = reminder_key(&item.id, remind_at);
            let existing: Option<String> = tx
                .query_row(
                    "SELECT state FROM reminder_events WHERE key=?1",
                    params![key],
                    |row| row.get(0),
                )
                .optional()?;
            if existing.is_some() {
                continue; // 同一事项同一 remind_at 已入队/已展示/已处置，不重复触发
            }
            tx.execute(
                "INSERT INTO reminder_events(key,item_id,remind_at,state,created_at,display_count)
                 VALUES(?1,?2,?3,'pending',?4,0)",
                params![key, item.id, remind_at, now_ms],
            )?;
            let overdue_ms = (now_ms - remind_at).max(0);
            queued.push((key, remind_at));
            reminders.push(DueReminder {
                item,
                overdue_ms,
                missed: overdue_ms > MISSED_THRESHOLD_MS,
            });
        }
        Ok((reminders, invalidated, queued))
    })?;
    for (key, due_ms) in queued_keys {
        record_reminder_diagnostic(db, "scan", &key, due_ms, "pending", None);
    }
    for (key, due_ms) in invalidated {
        record_reminder_diagnostic(db, "invalidated", &key, due_ms, "invalidated", None);
    }
    Ok(reminders)
}

fn views_for_state(db: &Database, state: &str, now_ms: i64) -> Result<Vec<ReminderView>> {
    db.with_tx(|tx| {
        revalidate_events_tx(tx, now_ms)?;
        let rows: Vec<(String, String, i64, i64, Option<i64>)> = {
            let mut stmt = tx.prepare(
                "SELECT key, item_id, remind_at, display_count, displayed_at
                 FROM reminder_events WHERE state=?1 ORDER BY remind_at, key",
            )?;
            let mapped = stmt.query_map(params![state], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?))
            })?;
            mapped.collect::<rusqlite::Result<Vec<_>>>()?
        };
        let mut views = Vec::new();
        for (key, item_id, remind_at, display_count, displayed_at) in rows {
            let Some(item) = fetch_item(tx, &item_id)? else {
                continue;
            };
            if !valid_live_item(&item, remind_at) {
                continue;
            }
            views.push(view_from_item(
                item,
                key,
                remind_at,
                state.to_string(),
                display_count,
                displayed_at,
                now_ms,
            ));
        }
        Ok(views)
    })
}

/// 当前待展示（尚未回执）的提醒，按到期时间排序。
pub fn pending_reminders(db: &Database, now_ms: i64) -> Result<Vec<ReminderView>> {
    views_for_state(db, "pending", now_ms)
}

/// 已展示但尚未处理（未查看/关闭/稍后/完成）的提醒。
pub fn unhandled_reminders(db: &Database, now_ms: i64) -> Result<Vec<ReminderView>> {
    views_for_state(db, "displayed", now_ms)
}

/// 查询指定键中仍有效的提醒（供提醒窗在事项变化时刷新当前批次）。
pub fn active_reminder_views(db: &Database, keys: &[String], now_ms: i64) -> Result<Vec<ReminderView>> {
    if keys.is_empty() {
        return Ok(Vec::new());
    }
    db.with_tx(|tx| {
        revalidate_events_tx(tx, now_ms)?;
        let mut views = Vec::new();
        for key in keys {
            let row: Option<(String, i64, String, i64, Option<i64>)> = tx
                .query_row(
                    "SELECT item_id, remind_at, state, display_count, displayed_at
                     FROM reminder_events WHERE key=?1 AND state IN ('pending','displayed')",
                    params![key],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
                )
                .optional()?;
            let Some((item_id, remind_at, state, display_count, displayed_at)) = row else {
                continue;
            };
            let Some(item) = fetch_item(tx, &item_id)? else {
                continue;
            };
            if !valid_live_item(&item, remind_at) {
                continue;
            }
            views.push(view_from_item(
                item,
                key.clone(),
                remind_at,
                state,
                display_count,
                displayed_at,
                now_ms,
            ));
        }
        views.sort_by_key(|view| (view.remind_at, view.key.clone()));
        Ok(views)
    })
}

/// 提醒窗内容渲染并可见后的回执：pending → displayed（记录首次展示时间与次数）。
pub fn ack_reminders_display(db: &Database, keys: &[String], now_ms: i64) -> Result<Vec<ReminderView>> {
    let (views, acked) = db.with_tx(|tx| {
        revalidate_events_tx(tx, now_ms)?;
        let mut acked = Vec::new();
        for key in keys {
            let changed = tx.execute(
                "UPDATE reminder_events SET state='displayed', displayed_at=COALESCE(displayed_at, ?1),
                   display_count=display_count+1, last_attempt_at=?1, receipt='window', last_error=NULL
                 WHERE key=?2 AND state='pending'",
                params![now_ms, key],
            )?;
            if changed > 0 {
                if let Some((due_ms,)) = tx
                    .query_row(
                        "SELECT remind_at FROM reminder_events WHERE key=?1",
                        params![key],
                        |row| Ok((row.get::<_, i64>(0)?,)),
                    )
                    .optional()?
                {
                    acked.push((key.clone(), due_ms));
                }
            }
        }
        let mut views = Vec::new();
        for key in keys {
            let row: Option<(String, i64, i64, Option<i64>)> = tx
                .query_row(
                    "SELECT item_id, remind_at, display_count, displayed_at FROM reminder_events
                     WHERE key=?1 AND state='displayed'",
                    params![key],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
                .optional()?;
            if let Some((item_id, remind_at, display_count, displayed_at)) = row {
                if let Some(item) = fetch_item(tx, &item_id)? {
                    if valid_live_item(&item, remind_at) {
                        views.push(view_from_item(
                            item,
                            key.clone(),
                            remind_at,
                            "displayed".to_string(),
                            display_count,
                            displayed_at,
                            now_ms,
                        ));
                    }
                }
            }
        }
        Ok((views, acked))
    })?;
    for (key, due_ms) in acked {
        record_reminder_diagnostic(db, "receipt", &key, due_ms, "displayed", None);
    }
    Ok(views)
}

/// 只在系统接受通知后记录兜底回执。系统拒绝时保留 pending，稍后重试。
pub fn deliver_reminders_fallback(
    db: &Database,
    keys: &[String],
    now_ms: i64,
    notify: impl FnOnce(usize) -> bool,
) -> Result<bool> {
    let pending: Vec<_> = pending_reminders(db, now_ms)?
        .into_iter()
        .filter(|view| keys.contains(&view.key))
        .collect();
    if pending.is_empty() {
        return Ok(true);
    }
    // 不在数据库事务中调用系统 API。
    if !notify(pending.len()) {
        return Ok(false);
    }
    let delivered = db.with_tx(|tx| {
        revalidate_events_tx(tx, now_ms)?;
        let mut delivered = Vec::new();
        for view in pending {
            let changed = tx.execute(
                "UPDATE reminder_events SET state='displayed', displayed_at=COALESCE(displayed_at, ?1),
                   display_count=display_count+1, last_attempt_at=?1, receipt='system_fallback',
                   last_error='WINDOW_UNAVAILABLE'
                 WHERE key=?2 AND state='pending'",
                params![now_ms, view.key],
            )?;
            if changed > 0 {
                delivered.push((view.key, view.remind_at));
            }
        }
        Ok(delivered)
    })?;
    for (key, remind_at) in delivered {
        record_reminder_diagnostic(db, "fallback", &key, remind_at, "displayed", Some("WINDOW_UNAVAILABLE"));
    }
    Ok(true)
}

/// 提醒事件处置：dismissed / viewed / snoozed / completed / invalidated。
pub fn resolve_reminder_event(db: &Database, key: &str, resolution: &str) -> Result<bool> {
    if !matches!(resolution, "dismissed" | "viewed" | "snoozed" | "completed" | "invalidated") {
        return Err(ApiError::validation("未知的提醒处置方式"));
    }
    let now = system_now_ms();
    let (changed, due_ms) = db.with_tx(|tx| {
        let due: Option<i64> = tx
            .query_row(
                "SELECT remind_at FROM reminder_events WHERE key=?1",
                params![key],
                |row| row.get(0),
            )
            .optional()?;
        let changed = tx.execute(
            "UPDATE reminder_events SET state=?1, resolved_at=?2 WHERE key=?3 AND state IN ('pending','displayed')",
            params![resolution, now, key],
        )?;
        Ok((changed > 0, due.unwrap_or(0)))
    })?;
    if changed {
        record_reminder_diagnostic(db, "resolve", key, due_ms, resolution, None);
    }
    Ok(changed)
}

/// 在写事务内把某事项的待展示/已展示事件标记为已处置（完成、改期、改提醒、稍后、删除）。
pub fn resolve_events_for_item_tx(
    tx: &rusqlite::Transaction<'_>,
    item_id: &str,
    resolution: &str,
) -> Result<()> {
    let now = system_now_ms();
    tx.execute(
        "UPDATE reminder_events SET state=?1, resolved_at=?3
         WHERE item_id=?2 AND state IN ('pending','displayed')",
        params![resolution, item_id, now],
    )?;
    Ok(())
}

/// 下一次需要唤醒的未来提醒时刻（已有事件记录的同一时刻不再唤醒）。
pub fn next_reminder_due_ms(db: &Database) -> Result<Option<i64>> {
    db.with_conn(|conn| {
        let value: Option<i64> = conn
            .query_row(
                "SELECT MIN(i.remind_at) FROM items i
                 WHERE i.deleted_at IS NULL AND i.status='open' AND i.remind_at IS NOT NULL
                   AND NOT EXISTS (
                     SELECT 1 FROM reminder_events e
                     WHERE e.item_id = i.id AND e.remind_at = i.remind_at
                   )",
                [],
                |row| row.get(0),
            )
            .optional()?
            .flatten();
        Ok(value)
    })
}

/// 按事件键查询事项（用于提醒窗定位原文/待办）。
pub fn reminder_item_for_key(db: &Database, key: &str) -> Result<Option<Item>> {
    db.with_conn(|conn| {
        let item_id: Option<String> = conn
            .query_row(
                "SELECT item_id FROM reminder_events WHERE key=?1",
                params![key],
                |row| row.get(0),
            )
            .optional()?;
        match item_id {
            Some(item_id) => fetch_item(conn, &item_id),
            None => Ok(None),
        }
    })
}

/// 稍后提醒：把未完成待办的 `remind_at` 延后 `minutes` 分钟（新版本、写历史、广播 `item:changed`）。
/// 同一 `operation_id` 重放返回首次结果；相对偏移被清除（本次稍后是自定义绝对时间），旧提醒事件结束。
pub fn snooze_reminder(
    db: &Database,
    operation_id: &str,
    item_id: &str,
    base_version: i64,
    minutes: i64,
) -> Result<Item> {
    if !(SNOOZE_MINUTES_MIN..=SNOOZE_MINUTES_MAX).contains(&minutes) {
        return Err(ApiError::validation(format!(
            "稍后提醒分钟数必须在 {SNOOZE_MINUTES_MIN}..={SNOOZE_MINUTES_MAX} 之间，收到 {minutes}"
        )));
    }
    let item_id = item_id.to_string();
    db.execute_idempotent(operation_id, "user", move |tx, op, batch| {
        let before = fetch_item(tx, &item_id)?
            .ok_or_else(|| ApiError::not_found(format!("待办 {item_id} 不存在")))?;
        if before.deleted_at.is_some() {
            return Err(ApiError::not_found(format!("待办 {item_id} 已在回收站")));
        }
        if before.version != base_version {
            return Err(ApiError::conflict(before.version));
        }
        if before.status != ItemStatus::Open {
            return Err(ApiError::validation("待办已完成或归档，无需再提醒"));
        }
        let ts = system_now_ms();
        let next_remind_at = ts.saturating_add(minutes.saturating_mul(60_000));
        let version = before.version.saturating_add(1);
        tx.execute(
            "UPDATE items SET remind_at=?1, remind_offset_min=NULL, version=?2, updated_at=?3 WHERE id=?4",
            params![next_remind_at, version, ts, item_id],
        )?;
        let after = fetch_item(tx, &item_id)?
            .ok_or_else(|| ApiError::internal("待办更新后不可见"))?;
        sync_item_doc(tx, &after)?;
        invalidate_pending_proposals_for_target(tx, "item", &item_id)?;
        resolve_events_for_item_tx(tx, &item_id, "snoozed")?;
        record_history(
            tx,
            op,
            batch,
            "user",
            "item",
            &item_id,
            Some(before.version),
            Some(version),
            Some(serde_json::to_value(&before)?),
            Some(serde_json::to_value(&after)?),
        )?;
        let events = vec![DomainEvent::new(
            DomainEventName::Item,
            &item_id,
            version,
        )];
        Ok((after, events))
    })
}

/// 查询设置中的默认回收站保留天数（诊断/测试辅助）。
pub fn trash_retention_days(db: &Database) -> Result<i64> {
    db.with_conn(|conn| read_setting_i64(conn, "data.trash_retention_days", 30))
}

// ---------------------------------------------------------------- 智能模式 OCR 自动分拣挂接

/// 是否满足“OCR 写回后自动分拣”的前置设置：`ai.mode == "smart"` 且 `ai.auto_scope.ocr_text == true`。
/// 其余门控（静默时段、每日上限、并发 1、暂停、仅本地、Key）仍由 `AgentService` 统一执行。
pub fn auto_triage_after_ocr_enabled(db: &Database) -> Result<bool> {
    db.with_conn(|conn| {
        let mode = read_setting_string(conn, "ai.mode", "local")?;
        if mode != "smart" {
            return Ok(false);
        }
        let scope = read_setting_bool(conn, "ai.auto_scope.ocr_text", false)?;
        if !scope {
            return Ok(false);
        }
        // 未配置凭据引用时门控必然拒绝，直接不创建后台线程（仍属于 0 调用）。
        let key_ref = read_setting_string(conn, "ai.key_ref", "")?;
        Ok(!key_ref.trim().is_empty())
    })
}

/// OCR 结果写回成功后调用：满足设置时在后台线程非阻塞触发一次 `agent_triage(trigger="auto")`，
/// 仅携带 `attachmentId`（只发送 OCR 文字，绝不含原图），完整经过门控与预算。
/// 返回是否已派生后台任务（便于测试/诊断）。
pub fn maybe_spawn_auto_triage_for_ocr(
    db: &Arc<Database>,
    agent: &Arc<AgentService>,
    attachment_id: &str,
) -> bool {
    let enabled = auto_triage_after_ocr_enabled(db).unwrap_or(false);
    if !enabled {
        return false;
    }
    let db = db.clone();
    let agent = agent.clone();
    let attachment_id = attachment_id.to_string();
    std::thread::Builder::new()
        .name("stellajot-auto-triage".to_string())
        .spawn(move || {
            let input = AgentTaskInput {
                request_id: Some(format!("auto-ocr-{}", uuid::Uuid::new_v4())),
                trigger: Some("auto".to_string()),
                attachment_id: Some(attachment_id),
                origin: Some("ocr_auto".to_string()),
                ..Default::default()
            };
            // 门控拒绝（静默时段/预算/暂停/未授权/仅本地/无 Key）时静默跳过，不影响本地结果。
            let _ = agent.run_task(&db, AgentTask::Triage, &input);
        })
        .is_ok()
}

/// 供诊断/测试使用的当前时刻。
pub fn current_ms() -> i64 {
    system_now_ms()
}

/// 读取 `data.last_auto_backup_status` 等诊断设置（测试/诊断辅助）。
pub fn auto_backup_diagnostics(db: &Database) -> Result<Option<Value>> {
    let day = db.get_setting_json(LAST_AUTO_BACKUP_DAY_KEY)?;
    let Some(day) = day else {
        return Ok(None);
    };
    Ok(Some(json!({
        "day": day,
        "at": db.get_setting_json(LAST_AUTO_BACKUP_AT_KEY)?,
        "status": db.get_setting_json(LAST_AUTO_BACKUP_STATUS_KEY)?,
        "dir": db.get_setting_json(LAST_AUTO_BACKUP_DIR_KEY)?,
        "error": db.get_setting_json(LAST_AUTO_BACKUP_ERROR_KEY)?,
    })))
}

/// 轻量读取一个设置项为 JSON（诊断辅助，避免调用方直接暴露 SQL）。
pub fn read_setting_value(db: &Database, key: &str) -> Result<Option<Value>> {
    db.with_conn(|conn| {
        let value: Option<String> = conn
            .query_row(
                "SELECT value_json FROM settings WHERE key=?1",
                params![key],
                |row| row.get(0),
            )
            .optional()?;
        match value {
            Some(raw) => Ok(Some(serde_json::from_str(&raw)?)),
            None => Ok(None),
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::MemoryCredentialStore;
    use tempfile::tempdir;

    #[test]
    fn auto_triage_after_ocr_requires_smart_mode_scope_and_key_ref() {
        let dir = tempdir().unwrap();
        let db = Database::open(dir.path().join("t.db"), dir.path()).unwrap();
        // 默认纯本地：关闭。
        assert!(!auto_triage_after_ocr_enabled(&db).unwrap());
        // 智能模式但未授权 OCR 文本：关闭。
        db.set_ai_mode("op-1", "smart").unwrap();
        assert!(!auto_triage_after_ocr_enabled(&db).unwrap());
        // 开启 OCR 文本授权但尚无凭据引用：仍关闭（0 调用）。
        db.set_setting("op-2", "ai.auto_scope.ocr_text", "true").unwrap();
        assert!(!auto_triage_after_ocr_enabled(&db).unwrap());
        // 配置凭据引用后开启。
        db.set_setting("op-3", "ai.key_ref", "\"ai.api_key\"").unwrap();
        assert!(auto_triage_after_ocr_enabled(&db).unwrap());
        // 按需模式 / 纯本地模式关闭。
        db.set_ai_mode("op-4", "ondemand").unwrap();
        assert!(!auto_triage_after_ocr_enabled(&db).unwrap());
        db.set_ai_mode("op-5", "local").unwrap();
        assert!(!auto_triage_after_ocr_enabled(&db).unwrap());
    }

    #[test]
    fn auto_spawn_triage_returns_false_when_disabled() {
        let dir = tempdir().unwrap();
        let db = Arc::new(Database::open(dir.path().join("t.db"), dir.path()).unwrap());
        let agent = Arc::new(AgentService::with_parts(
            Arc::new(MemoryCredentialStore::new()),
            Arc::new(|| 1_795_000_000_000),
            1_000,
        ));
        // 默认纯本地：不派生后台线程、0 调用。
        assert!(!maybe_spawn_auto_triage_for_ocr(&db, &agent, "att-1"));
    }

    fn make_reminder_todo(db: &Database, op: &str, title: &str, due_at: Option<i64>, remind_at: Option<i64>, offset: Option<i64>) -> Item {
        db.create_item(
            op,
            crate::storage::models::CreateItemInput {
                kind: crate::storage::models::ItemKind::Todo,
                title: title.to_string(),
                plan_day: Some("2026-12-21".to_string()),
                due_at,
                remind_at,
                remind_offset_min: offset,
                tz: "Asia/Shanghai".to_string(),
                ..Default::default()
            },
        )
        .unwrap()
    }

    #[test]
    fn reminder_pipeline_persists_pending_until_visible_receipt_then_dedups() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("reminders.db");
        let db = Database::open(&db_path, dir.path()).unwrap();
        let due = 1_800_000_000_000_i64;
        let item = make_reminder_todo(&db, "rm-1", "秘密正文不要写日志", None, Some(due), None);

        // 扫描只写入待展示，不直接标记已触发/已展示。
        let due_list = check_due_reminders(&db, due + 5_000).unwrap();
        assert_eq!(due_list.len(), 1);
        let pending = pending_reminders(&db, due + 5_000).unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].state, "pending");
        assert_eq!(pending[0].key, format!("{}:{due}", item.id));
        assert!(unhandled_reminders(&db, due + 5_000).unwrap().is_empty());
        // 重复扫描同一 (事项, 提醒时间) 不重复入队。
        assert!(check_due_reminders(&db, due + 6_000).unwrap().is_empty());
        assert_eq!(pending_reminders(&db, due + 6_000).unwrap().len(), 1);

        // 提醒窗未回执前重启：仍为待展示（不会漏提醒）。
        drop(db);
        let db = Database::open(&db_path, dir.path()).unwrap();
        let pending = pending_reminders(&db, due + 10_000).unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].state, "pending");

        // 可见回执后才记为 displayed，并进入未处理列表。
        let keys = vec![pending[0].key.clone()];
        let acked = ack_reminders_display(&db, &keys, due + 12_000).unwrap();
        assert_eq!(acked.len(), 1);
        assert_eq!(acked[0].state, "displayed");
        assert_eq!(acked[0].display_count, 1);
        let repeated = ack_reminders_display(&db, &keys, due + 12_100).unwrap();
        assert_eq!(repeated[0].display_count, 1);
        assert!(pending_reminders(&db, due + 12_000).unwrap().is_empty());
        let unhandled = unhandled_reminders(&db, due + 12_000).unwrap();
        assert_eq!(unhandled.len(), 1);
        assert_eq!(unhandled[0].item.title, "秘密正文不要写日志");

        // 再次重启：已展示不会重复弹出/响铃，但可从「未处理提醒」找回。
        drop(db);
        let db = Database::open(&db_path, dir.path()).unwrap();
        assert!(check_due_reminders(&db, due + 20_000).unwrap().is_empty());
        assert!(pending_reminders(&db, due + 20_000).unwrap().is_empty());
        assert_eq!(unhandled_reminders(&db, due + 20_000).unwrap().len(), 1);

        // 关闭只结束本次提示，待办仍未完成；此后同一时刻不再打扰。
        assert!(resolve_reminder_event(&db, &keys[0], "dismissed").unwrap());
        assert!(unhandled_reminders(&db, due + 30_000).unwrap().is_empty());
        let still_open = db.get_item(&item.id).unwrap();
        assert_eq!(still_open.status, crate::storage::models::ItemStatus::Open);
        assert!(check_due_reminders(&db, due + 40_000).unwrap().is_empty());

        // 诊断日志只包含匿名字段，不写正文/标题/事项 ID/完整键。
        let log = std::fs::read_to_string(dir.path().join("logs").join("diagnostics.jsonl")).unwrap();
        assert!(log.contains("reminder_scan"));
        assert!(log.contains("reminder_receipt"));
        assert!(log.contains("reminder_resolve"));
        assert!(!log.contains("秘密正文"));
        assert!(!log.contains(&item.id));
        assert!(!log.contains(&keys[0]));
        for line in log.lines() {
            let value: Value = serde_json::from_str(line).unwrap();
            let object = value.as_object().unwrap();
            assert!(object.contains_key("ref"));
            assert!(object.contains_key("dueMs"));
            assert!(object.contains_key("state"));
            assert!(object.contains_key("errorCode"));
        }
    }

    #[test]
    fn quick_reminder_cross_day_is_persisted_and_fires_only_once_after_restart() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("quick-cross-day.db");
        let db = Database::open(&db_path, dir.path()).unwrap();
        let remind_at = db
            .local_ms_for_test("2026-12-22", Some("12:00"), "Asia/Shanghai")
            .unwrap();
        let item = db
            .create_item(
                "quick-cross-day",
                crate::storage::models::CreateItemInput {
                    kind: crate::storage::models::ItemKind::Todo,
                    title: "快捷上午提醒跨日".into(),
                    plan_day: Some("2026-12-22".into()),
                    original_day: Some("2026-12-22".into()),
                    remind_at: Some(remind_at),
                    tz: "Asia/Shanghai".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(item.remind_at, Some(remind_at));
        assert!(check_due_reminders(&db, remind_at - 60_000).unwrap().is_empty());
        assert_eq!(check_due_reminders(&db, remind_at).unwrap().len(), 1);
        let pending = pending_reminders(&db, remind_at).unwrap();
        assert_eq!(pending.len(), 1);
        let key = pending[0].key.clone();
        // 跨日/重启后仍以 (事项, 提醒时刻) 去重，只能触发一次。
        drop(db);
        let db = Database::open(&db_path, dir.path()).unwrap();
        assert!(check_due_reminders(&db, remind_at + 86_400_000).unwrap().is_empty());
        assert_eq!(pending_reminders(&db, remind_at + 86_400_000).unwrap().len(), 1);
        let acked = ack_reminders_display(&db, &[key.clone()], remind_at + 10_000).unwrap();
        assert_eq!(acked.len(), 1);
        assert!(resolve_reminder_event(&db, &key, "dismissed").unwrap());
        assert!(check_due_reminders(&db, remind_at + 2 * 86_400_000).unwrap().is_empty());
        assert!(unhandled_reminders(&db, remind_at + 2 * 86_400_000).unwrap().is_empty());
    }

    #[test]
    fn reminder_revalidation_relative_offset_fallback_and_custom_absolute() {
        let dir = tempdir().unwrap();
        let db = Database::open(dir.path().join("rel.db"), dir.path()).unwrap();
        let due_at = 1_800_000_000_000_i64;
        // 相对提醒随截止时间计算并移动（提前 10 分钟）。
        let item = make_reminder_todo(&db, "rel-1", "相对提醒", Some(due_at), Some(due_at + 999), Some(-10));
        assert_eq!(item.remind_at, Some(due_at - 600_000));
        assert_eq!(item.remind_offset_min, Some(-10));
        let moved_due = due_at + 3_600_000;
        let moved = db
            .update_item("rel-move", &item.id, item.version, crate::storage::models::ItemPatch { due_at: Some(moved_due), ..Default::default() })
            .unwrap();
        assert_eq!(moved.remind_at, Some(moved_due - 600_000));
        // 自定义绝对提醒不随截止时间移动。
        let custom = db
            .update_item(
                "rel-custom",
                &item.id,
                moved.version,
                crate::storage::models::ItemPatch {
                    remind_at: Some(moved_due - 60_000),
                    clear_remind_offset: true,
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(custom.remind_at, Some(moved_due - 60_000));
        assert_eq!(custom.remind_offset_min, None);
        let moved_again = db
            .update_item(
                "rel-move-2",
                &item.id,
                custom.version,
                crate::storage::models::ItemPatch { due_at: Some(moved_due + 7_200_000), ..Default::default() },
            )
            .unwrap();
        assert_eq!(moved_again.remind_at, Some(moved_due - 60_000));

        // 改期/改提醒后旧的待展示事件及时失效，新时间到点重新入队。
        let due = 1_700_100_000_000_i64;
        let stale = make_reminder_todo(&db, "stale-1", "已改期", None, Some(due), None);
        assert_eq!(check_due_reminders(&db, due + 1_000).unwrap().len(), 1);
        let new_due = due + 600_000;
        db.update_item(
            "stale-move",
            &stale.id,
            stale.version,
            crate::storage::models::ItemPatch { remind_at: Some(new_due), ..Default::default() },
        )
        .unwrap();
        assert!(pending_reminders(&db, due + 2_000).unwrap().iter().all(|view| view.item.id != stale.id));
        assert_eq!(check_due_reminders(&db, new_due + 1_000).unwrap().len(), 1);
        for view in pending_reminders(&db, new_due + 1_000).unwrap() {
            resolve_reminder_event(&db, &view.key, "dismissed").unwrap();
        }

        // 展示前校验：已完成/删除事项的旧事件被收回。
        let due2 = 1_700_200_000_000_i64;
        let done_item = make_reminder_todo(&db, "done-1", "已完成", None, Some(due2), None);
        assert_eq!(check_due_reminders(&db, due2 + 1_000).unwrap().len(), 1);
        db.complete_item("done-complete", &done_item.id, done_item.version).unwrap();
        assert!(pending_reminders(&db, due2 + 2_000).unwrap().iter().all(|view| view.item.id != done_item.id));
        assert!(unhandled_reminders(&db, due2 + 2_000).unwrap().iter().all(|view| view.item.id != done_item.id));

        // 提醒窗失败兜底：保留一次已展示回执与未处理入口，不重复入队。
        let due3 = 1_700_300_000_000_i64;
        make_reminder_todo(&db, "fallback-1", "兜底通知", None, Some(due3), None);
        assert_eq!(check_due_reminders(&db, due3 + 1_000).unwrap().len(), 1);
        let pending = pending_reminders(&db, due3 + 1_000).unwrap();
        let keys: Vec<String> = pending.iter().map(|view| view.key.clone()).collect();
        assert!(!deliver_reminders_fallback(&db, &keys, due3 + 1_100, |_| false).unwrap());
        let retry = pending_reminders(&db, due3 + 1_200).unwrap();
        assert_eq!(retry.len(), 1);
        assert_eq!(retry[0].display_count, 0);
        assert!(deliver_reminders_fallback(&db, &keys, due3 + 2_000, |count| count == 1).unwrap());
        assert!(deliver_reminders_fallback(&db, &keys, due3 + 2_100, |_| panic!("重复通知")).unwrap());
        assert!(pending_reminders(&db, due3 + 3_000).unwrap().is_empty());
        assert_eq!(unhandled_reminders(&db, due3 + 3_000).unwrap().len(), 1);
        assert!(check_due_reminders(&db, due3 + 4_000).unwrap().is_empty());

        // 最近到期唤醒时间：返回最近一个尚无事件记录的未来提醒。
        let future = due3 + 10_000_000;
        make_reminder_todo(&db, "future-1", "未来提醒", None, Some(future), None);
        assert_eq!(next_reminder_due_ms(&db).unwrap(), Some(future));
    }
}
