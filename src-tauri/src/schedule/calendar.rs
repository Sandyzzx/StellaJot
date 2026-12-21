use rusqlite::params;
use std::collections::HashSet;

use crate::error::Result;
use crate::storage::models::{
    item_from_row, Item, ItemKind, ItemStatus, TodayItem, TodayView, ITEM_COLS,
};
use crate::storage::{app_tz, read_setting_bool, read_setting_i64, Database};
use crate::util::{add_days, days_between, local_date, local_hour, local_ms, parse_tz};

impl Database {
    /// 今日动态视图。只读：绝不修改 original_day / plan_day / due_day / due_at。
    pub fn query_today_view(
        &self,
        now_ms: Option<i64>,
        tz: Option<&str>,
        rollover_hour: Option<u32>,
        carry_over_enabled: Option<bool>,
    ) -> Result<TodayView> {
        let now = now_ms.unwrap_or_else(crate::util::now_ms);
        let tz_name = match tz {
            Some(value) => value.to_string(),
            None => self.with_conn(|conn| app_tz(conn))?,
        };
        let zone = parse_tz(&tz_name)?;
        let rollover = match rollover_hour {
            Some(value) => value.min(23),
            None => self.with_conn(|conn| {
                Ok(read_setting_i64(conn, "schedule.rollover_hour", 4)?.clamp(0, 23) as u32)
            })?,
        };
        let carry = match carry_over_enabled {
            Some(value) => value,
            None => self.with_conn(|conn| read_setting_bool(conn, "schedule.carry_over_enabled", true))?,
        };
        let prep_enabled = self.with_conn(|conn| {
            read_setting_bool(conn, "schedule.prep_enabled", false)
        })?;

        let today = local_date(now, zone);
        let tomorrow = add_days(&today, 1)?;
        let after_rollover = local_hour(now, zone) >= rollover;
        let today_start = local_ms(&today, None, zone)?;

        let items: Vec<Item> = self.with_conn(|conn| {
            let sql = format!(
                "SELECT {ITEM_COLS} FROM items
                 WHERE deleted_at IS NULL
                   AND (status='open' OR (status='done' AND completed_at IS NOT NULL AND completed_at >= ?1))
                 ORDER BY id"
            );
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map(params![today_start], item_from_row)?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })?;

        let mut events = Vec::new();
        let mut planned = Vec::new();
        let mut due_today = Vec::new();
        let mut prep = Vec::new();
        let mut past_incomplete = Vec::new();
        let mut completed_today = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();

        let push = |bucket: &mut Vec<TodayItem>,
                        item: &Item,
                        is_carryover: bool,
                        overdue_days: i64,
                        seen: &mut HashSet<String>| {
            if !seen.insert(item.id.clone()) {
                return;
            }
            bucket.push(TodayItem {
                item: item.clone(),
                is_carryover,
                original_plan_day: item.plan_day.clone(),
                overdue_days,
            });
        };

        // 1) 固定事件：只取 starts_at 落在今天的，绝不跨日搬移。
        for item in &items {
            if item.kind == ItemKind::Event
                && item.status == ItemStatus::Open
                && item.starts_at.map(|value| local_date(value, zone)) == Some(today.clone())
            {
                push(&mut events, item, false, 0, &mut seen);
            }
        }

        // 2) 完成历史（折叠区）
        for item in &items {
            if item.status == ItemStatus::Done
                && item
                    .completed_at
                    .map(|value| local_date(value, zone))
                    == Some(today.clone())
            {
                push(&mut completed_today, item, false, 0, &mut seen);
            }
        }

        // 3) 今日截止 / 今日计划 / 提前准备 / 往日未完成
        let mut carry_candidates: Vec<Item> = Vec::new();
        for item in &items {
            if item.kind != ItemKind::Todo || item.status != ItemStatus::Open {
                continue;
            }
            let plan_day = item.plan_day.clone();
            let due_day = item.due_day.clone();
            let due_local_day = item.due_at.map(|value| local_date(value, zone));
            let due_date = due_day.clone().or_else(|| due_local_day.clone());

            let is_due_today = due_date.as_deref() == Some(today.as_str());
            let is_planned_today = plan_day.as_deref() == Some(today.as_str());
            let due_passed = item.due_at.map(|value| value < now).unwrap_or(false)
                || due_day.as_deref().map(|value| value < today.as_str()).unwrap_or(false);
            let plan_passed = plan_day
                .as_deref()
                .map(|value| value < today.as_str())
                .unwrap_or(false);
            let is_past_incomplete = due_passed || plan_passed;
            let is_prep = due_date.as_deref() == Some(tomorrow.as_str());

            let overdue_reference = if plan_passed {
                plan_day.clone()
            } else {
                due_date.clone()
            };
            let overdue_days = overdue_reference
                .as_deref()
                .map(|value| days_between(value, &today).unwrap_or(0).max(0))
                .unwrap_or(0);

            if is_due_today {
                push(&mut due_today, item, false, overdue_days, &mut seen);
            } else if is_planned_today {
                push(&mut planned, item, false, overdue_days, &mut seen);
            } else if is_past_incomplete {
                carry_candidates.push(item.clone());
            } else if prep_enabled && is_prep {
                push(&mut prep, item, false, 0, &mut seen);
            }
        }

        // 4) 零点后：往日未完成独立展示；过了整理时间且开启带回才并入今日。
        if after_rollover && carry {
            for item in carry_candidates {
                let reference = item.plan_day.clone().or_else(|| {
                    item.due_day.clone().or_else(|| {
                        item.due_at.map(|value| local_date(value, zone))
                    })
                });
                let overdue_days = reference
                    .as_deref()
                    .map(|value| days_between(value, &today).unwrap_or(0).max(0))
                    .unwrap_or(0);
                push(&mut planned, &item, true, overdue_days, &mut seen);
            }
        } else {
            for item in carry_candidates {
                let reference = item.plan_day.clone().or_else(|| {
                    item.due_day.clone().or_else(|| {
                        item.due_at.map(|value| local_date(value, zone))
                    })
                });
                let overdue_days = reference
                    .as_deref()
                    .map(|value| days_between(value, &today).unwrap_or(0).max(0))
                    .unwrap_or(0);
                push(&mut past_incomplete, &item, false, overdue_days, &mut seen);
            }
        }

        events.sort_by_key(|entry| entry.item.starts_at.unwrap_or(i64::MAX));
        due_today.sort_by_key(|entry| {
            (
                entry.item.due_at.unwrap_or(i64::MAX),
                entry.item.due_day.clone().unwrap_or_default(),
                entry.item.id.clone(),
            )
        });
        planned.sort_by_key(|entry| {
            (
                entry.item.plan_day.clone().unwrap_or_default(),
                entry.item.id.clone(),
            )
        });
        prep.sort_by_key(|entry| entry.item.id.clone());
        past_incomplete.sort_by_key(|entry| {
            (
                entry.item.plan_day.clone().unwrap_or_default(),
                entry.item.id.clone(),
            )
        });
        completed_today.sort_by_key(|entry| entry.item.completed_at.unwrap_or(0));

        Ok(TodayView {
            today,
            now_ms: now,
            tz: tz_name,
            rollover_hour: rollover,
            carry_over_enabled: carry,
            is_after_rollover: after_rollover,
            events,
            planned,
            due_today,
            prep,
            past_incomplete,
            completed_today,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::models::{CreateItemInput, CreateNoteInput, CreateProposalInput, ItemKind};
    use crate::storage::Database;
    use tempfile::tempdir;

    fn setup() -> (tempfile::TempDir, Database) {
        let dir = tempdir().unwrap();
        let db = Database::open(dir.path().join("cal.db"), dir.path()).unwrap();
        (dir, db)
    }

    fn at(db: &Database, date: &str, time: &str) -> i64 {
        db.local_ms_for_test(date, Some(time), "Asia/Shanghai").unwrap()
    }

    fn add_todo(db: &Database, op: &str, title: &str, plan: &str) -> Item {
        db.create_item(
            op,
            CreateItemInput {
                note_id: None,
                kind: ItemKind::Todo,
                title: title.into(),
                plan_day: Some(plan.into()),
                original_day: Some(plan.into()),
                tz: "Asia/Shanghai".into(),
                ..Default::default()
            },
        )
        .unwrap()
    }

    #[test]
    fn l03_day_boundary_and_rollover() {
        let (_dir, db) = setup();
        let item = add_todo(&db, "op-1", "交报价", "2026-12-21");

        // 23:59 当天：进入今日计划
        let view = db
            .query_today_view(
                Some(at(&db, "2026-12-21", "23:59")),
                Some("Asia/Shanghai"),
                Some(4),
                Some(true),
            )
            .unwrap();
        assert_eq!(view.today, "2026-12-21");
        assert!(view.planned.iter().any(|entry| entry.item.id == item.id));
        assert!(view.past_incomplete.is_empty());

        // 00:01：昨日未完成进入独立分组，不搬移
        let view = db
            .query_today_view(
                Some(at(&db, "2026-12-22", "00:01")),
                Some("Asia/Shanghai"),
                Some(4),
                Some(true),
            )
            .unwrap();
        assert_eq!(view.today, "2026-12-22");
        assert!(!view.is_after_rollover);
        assert!(view
            .past_incomplete
            .iter()
            .any(|entry| entry.item.id == item.id));
        assert!(view.planned.is_empty());
        let stored = db.get_item(&item.id).unwrap();
        assert_eq!(stored.plan_day.as_deref(), Some("2026-12-21"));
        assert_eq!(stored.manual_defers, 0);

        // 01:30：仍是独立分组
        let view = db
            .query_today_view(
                Some(at(&db, "2026-12-22", "01:30")),
                Some("Asia/Shanghai"),
                Some(4),
                Some(true),
            )
            .unwrap();
        assert!(view
            .past_incomplete
            .iter()
            .any(|entry| entry.item.id == item.id));
        assert!(view.planned.is_empty());

        // 04:00：开启带回，并入今日主区并标记原计划
        let view = db
            .query_today_view(
                Some(at(&db, "2026-12-22", "04:00")),
                Some("Asia/Shanghai"),
                Some(4),
                Some(true),
            )
            .unwrap();
        assert!(view.is_after_rollover);
        assert!(view.past_incomplete.is_empty());
        let carried = view
            .planned
            .iter()
            .find(|entry| entry.item.id == item.id)
            .expect("应带回今日");
        assert!(carried.is_carryover);
        assert_eq!(carried.original_plan_day.as_deref(), Some("2026-12-21"));
        assert_eq!(carried.overdue_days, 1);
        // 数据库原计划日保持不变
        assert_eq!(
            db.get_item(&item.id).unwrap().plan_day.as_deref(),
            Some("2026-12-21")
        );

        // 04:00 关闭带回：保留折叠分组
        let view = db
            .query_today_view(
                Some(at(&db, "2026-12-22", "04:00")),
                Some("Asia/Shanghai"),
                Some(4),
                Some(false),
            )
            .unwrap();
        assert!(view.past_incomplete.iter().any(|entry| entry.item.id == item.id));
        assert!(view.planned.is_empty());
    }

    #[test]
    fn fixed_event_never_moves_to_today() {
        let (_dir, db) = setup();
        let event = db
            .create_item(
                "op-event",
                CreateItemInput {
                    note_id: None,
                    kind: ItemKind::Event,
                    title: "昨日评审".into(),
                    starts_at: Some(at(&db, "2026-12-21", "15:00")),
                    plan_day: Some("2026-12-21".into()),
                    tz: "Asia/Shanghai".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        let view = db
            .query_today_view(
                Some(at(&db, "2026-12-22", "09:00")),
                Some("Asia/Shanghai"),
                Some(4),
                Some(true),
            )
            .unwrap();
        assert!(view.events.is_empty());
        assert!(!view
            .planned
            .iter()
            .any(|entry| entry.item.id == event.id));
        assert!(!view
            .past_incomplete
            .iter()
            .any(|entry| entry.item.id == event.id));
    }

    #[test]
    fn sleep_three_days_recomputes_once_without_duplicates() {
        let (_dir, db) = setup();
        let item = add_todo(&db, "op-1", "跨日事项", "2026-12-22");
        let before_count = db.count_all("items").unwrap();
        let first = db
            .query_today_view(
                Some(at(&db, "2026-12-22", "09:00")),
                Some("Asia/Shanghai"),
                Some(4),
                Some(true),
            )
            .unwrap();
        let second = db
            .query_today_view(
                Some(at(&db, "2026-12-25", "09:00")),
                Some("Asia/Shanghai"),
                Some(4),
                Some(true),
            )
            .unwrap();
        assert_eq!(db.count_all("items").unwrap(), before_count);
        assert_eq!(first.today, "2026-12-22");
        assert_eq!(second.today, "2026-12-25");
        let total = second.planned.len() + second.past_incomplete.len();
        assert_eq!(total, 1);
        let entry = second
            .planned
            .iter()
            .chain(second.past_incomplete.iter())
            .find(|entry| entry.item.id == item.id)
            .unwrap();
        assert_eq!(entry.item.manual_defers, 0);
        assert!(entry.overdue_days >= 3);
    }

    #[test]
    fn defer_changes_only_plan_and_invalidates_proposal() {
        let (_dir, db) = setup();
        let note = db
            .create_note(
                "op-note",
                CreateNoteInput {
                    body: "独立待办来源".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        let item = db
            .create_item(
                "op-item",
                CreateItemInput {
                    note_id: Some(note.id.clone()),
                    kind: ItemKind::Todo,
                    title: "准备评审材料".into(),
                    plan_day: Some("2026-12-22".into()),
                    due_day: Some("2026-12-24".into()),
                    remind_at: Some(at(&db, "2026-12-23", "09:00")),
                    tz: "Asia/Shanghai".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        let proposal = db
            .create_proposal(
                "op-prop",
                CreateProposalInput {
                    kind: "prep".into(),
                    target_kind: "item".into(),
                    target_id: item.id.clone(),
                    base_version: item.version,
                    anchor_json: None,
                    sources_json: "[]".into(),
                    patch_json: "{\"title\":\"准备评审材料（含附件）\"}".into(),
                    reason: Some("提前准备".into()),
                    expires_at: None,
                },
            )
            .unwrap();
        let deferred = db
            .defer_item("op-defer", &item.id, item.version, "2026-12-23")
            .unwrap();
        assert_eq!(deferred.plan_day.as_deref(), Some("2026-12-23"));
        assert_eq!(deferred.manual_defers, 1);
        assert_eq!(deferred.due_day.as_deref(), Some("2026-12-24"));
        assert_eq!(deferred.remind_at, item.remind_at);
        let proposals = db
            .list_proposals(Some("invalidated"), Some("item"), Some(&item.id))
            .unwrap();
        assert!(proposals.iter().any(|p| p.id == proposal.id));
    }

    #[test]
    fn independent_item_proposal_invalidated_on_complete() {
        let (_dir, db) = setup();
        let item = add_todo(&db, "op-i", "独立待办", "2026-12-22");
        let proposal = db
            .create_proposal(
                "op-p",
                CreateProposalInput {
                    kind: "prep".into(),
                    target_kind: "item".into(),
                    target_id: item.id.clone(),
                    base_version: item.version,
                    anchor_json: None,
                    sources_json: "[]".into(),
                    patch_json: "{}".into(),
                    reason: None,
                    expires_at: None,
                },
            )
            .unwrap();
        db.complete_item("op-done", &item.id, item.version).unwrap();
        let pending = db
            .list_proposals(Some("pending"), Some("item"), Some(&item.id))
            .unwrap();
        assert!(pending.is_empty());
        let invalidated = db
            .list_proposals(Some("invalidated"), Some("item"), Some(&item.id))
            .unwrap();
        assert!(invalidated.iter().any(|p| p.id == proposal.id));
    }
}
