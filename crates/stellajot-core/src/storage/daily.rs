use super::{
    models::{note_from_row, Note, ITEM_COLS, NOTE_COLS},
    Database,
};
use crate::{
    error::Result,
    util::{local_time, parse_date, parse_tz},
};
use rusqlite::params;
use std::{collections::HashSet, fs, io::Write, path::Path};

#[derive(serde::Serialize)]
pub struct DailyExport {
    pub path: String,
    pub count: usize,
    pub skipped: usize,
}

impl Database {
    pub fn day_notes(&self, day: &str) -> Result<Vec<Note>> {
        parse_date(day)?;
        self.with_conn(|conn|{
            let mut query=conn.prepare(&format!("SELECT {NOTE_COLS} FROM notes WHERE day=? AND deleted_at IS NULL AND pinned_to_library = 0 ORDER BY created_at DESC,id"))?;
            let rows=query.query_map([day],note_from_row)?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
    }
    pub fn export_today(&self, now: i64) -> Result<DailyExport> {
        self.export_today_to(None, now)
    }

    pub fn export_today_to(&self, export_dir: Option<&Path>, now: i64) -> Result<DailyExport> {
        let view = self.query_today_view(Some(now), None, None, None)?;
        self.export_day_with_view(&view.today, now, Some(&view), export_dir)
    }

    /// 导出任意选中日的 Markdown（按记录时间正序；跳过仅本地；不导出未插入 OCR 文本）。
    pub fn export_day(&self, day: &str, now: i64) -> Result<DailyExport> {
        self.export_day_to(day, None, now)
    }

    pub fn export_day_to(
        &self,
        day: &str,
        export_dir: Option<&Path>,
        now: i64,
    ) -> Result<DailyExport> {
        parse_date(day)?;
        let view = self.query_today_view(Some(now), None, None, None)?;
        let day_view = if view.today == day { Some(&view) } else { None };
        self.export_day_with_view(day, now, day_view, export_dir)
    }

    fn export_day_with_view(
        &self,
        day: &str,
        now: i64,
        view: Option<&super::models::TodayView>,
        export_dir: Option<&Path>,
    ) -> Result<DailyExport> {
        let tz_name = self
            .get_setting_json("app.tz")?
            .and_then(|value| value.as_str().map(str::to_string))
            .unwrap_or_else(|| crate::util::DEFAULT_TZ.to_string());
        let zone = parse_tz(&tz_name).unwrap_or(chrono_tz::Asia::Shanghai);
        let mut records = Vec::new();
        let mut skipped = 0;
        for note in self.day_notes(day)? {
            if note.local_only {
                skipped += 1;
                continue;
            }
            let mut text = [note.title.trim(), note.body.trim()]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("\n");
            // 未插入正文的 OCR 结果不属于导出内容；只标记原图数量。
            let image_count = self.list_attachments(Some(&note.id), None)?.len();
            if image_count > 0 {
                text.push_str(&format!("\n[图片 {image_count} 张]"));
            }
            records.push((note.created_at, note.completed_at.is_some(), "便签", text));
        }
        let mut seen = HashSet::new();
        let mut item_rows = Vec::new();
        if let Some(view) = view {
            for row in view
                .events
                .clone()
                .into_iter()
                .chain(view.planned.clone())
                .chain(view.due_today.clone())
                .chain(view.completed_today.clone())
            {
                item_rows.push(row.item);
            }
        } else {
            let day_start_ms = crate::util::local_ms(day, None, zone)?;
            let day_end_ms = day_start_ms.saturating_add(86_400_000);
            let candidates: Vec<super::models::Item> = self.with_conn(|conn| {
                let sql = format!(
                    "SELECT {ITEM_COLS} FROM items
                     WHERE deleted_at IS NULL
                       AND (
                         plan_day = ?1
                         OR due_day = ?1
                         OR original_day = ?1
                         OR (starts_at IS NOT NULL AND starts_at >= ?2 AND starts_at < ?3)
                         OR (completed_at IS NOT NULL AND completed_at >= ?2 AND completed_at < ?3)
                       )
                     ORDER BY COALESCE(starts_at, due_at, created_at), id"
                );
                let mut stmt = conn.prepare(&sql)?;
                let rows = stmt.query_map(
                    params![day, day_start_ms, day_end_ms],
                    super::models::item_from_row,
                )?;
                Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
            })?;
            for item in candidates {
                let on_day = item.plan_day.as_deref() == Some(day)
                    || item.due_day.as_deref() == Some(day)
                    || item
                        .starts_at
                        .map(|ms| crate::util::local_date(ms, zone) == day)
                        .unwrap_or(false)
                    || item
                        .completed_at
                        .map(|ms| crate::util::local_date(ms, zone) == day)
                        .unwrap_or(false)
                    || item.original_day.as_deref() == Some(day);
                if on_day {
                    item_rows.push(item);
                }
            }
        }
        for item in item_rows {
            if !seen.insert(item.id.clone()) {
                continue;
            }
            if item.local_only
                || item.note_id.as_ref().is_some_and(|id| {
                    self.get_note(id)
                        .map_or(true, |n| n.local_only || n.deleted_at.is_some())
                })
            {
                skipped += 1;
                continue;
            }
            let display_title = match item.repeat_rule.as_ref() {
                Some(rule) => format!("{}（{}）", item.title, rule.markdown_note()),
                None => item.title,
            };
            records.push((
                item.created_at,
                item.status == super::models::ItemStatus::Done,
                if item.kind == super::models::ItemKind::Event {
                    "日程"
                } else {
                    "待办"
                },
                display_title,
            ));
        }
        records.sort_by_key(|row| row.0);
        // 记录量与待办完成分开统计：普通便签不参与待办分子/分母；当日没有待办时不显示 0/0。
        let note_count = records.iter().filter(|row| row.2 == "便签").count();
        let task_total = records.len().saturating_sub(note_count);
        let task_done = records
            .iter()
            .filter(|row| row.2 != "便签" && row.1)
            .count();
        let header_stats = if task_total > 0 {
            format!("便签 {note_count} 条　·　待办 {task_done}/{task_total}")
        } else {
            format!("便签 {note_count} 条")
        };
        let mut body = format!("# 星便签 · {day}\n\n{header_stats}　·　按记录时间排列\n\n");
        for (time, done, kind, text) in &records {
            let text = text
                .trim()
                .replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('[', "\\[")
                .replace('\n', "\n  ");
            body.push_str(&format!(
                "- [{}] {} · {} · {}\n",
                if *done { "x" } else { " " },
                local_time(*time, zone),
                kind,
                if text.is_empty() {
                    "（空便签）"
                } else {
                    &text
                }
            ));
        }
        let dir = export_dir
            .map(Path::to_path_buf)
            .unwrap_or_else(|| self.data_dir().join("exports"));
        fs::create_dir_all(&dir)?;
        let path = dir.join(format!("星便签-{day}-{now}.md"));
        let mut out = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)?;
        out.write_all(body.as_bytes())?;
        out.sync_all()?;
        Ok(DailyExport {
            path: path.display().to_string(),
            count: records.len(),
            skipped,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::models::{CreateNoteInput, NotePatch};
    #[test]
    fn export_header_separates_note_count_and_task_progress() {
        let root = tempfile::tempdir().unwrap();
        let db = Database::open_in_memory(root.path()).unwrap();
        let day = db.query_today_view(None, None, None, None).unwrap().today;
        db.create_note(
            "h-note",
            CreateNoteInput {
                day: Some(day.clone()),
                body: "只是参考资料".into(),
                ..Default::default()
            },
        )
        .unwrap();
        // 仅普通便签：只显示记录量，不出现待办进度。
        let notes_only = db.export_day(&day, 1_795_000_000_000).unwrap();
        let md = fs::read_to_string(&notes_only.path).unwrap();
        assert!(md.contains("便签 1 条"), "{md}");
        assert!(!md.contains("待办"), "无待办时不得显示待办进度：{md}");
        assert!(!md.contains("完成 0 / 1"), "{md}");

        // 增加待办：便签数与待办完成数分开显示。
        let todo = db
            .create_item(
                "h-todo-1",
                crate::storage::models::CreateItemInput {
                    kind: crate::storage::models::ItemKind::Todo,
                    title: "发报价".into(),
                    original_day: Some(day.clone()),
                    plan_day: Some(day.clone()),
                    tz: "Asia/Shanghai".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        db.create_item(
            "h-todo-2",
            crate::storage::models::CreateItemInput {
                kind: crate::storage::models::ItemKind::Todo,
                title: "整理发票".into(),
                original_day: Some(day.clone()),
                plan_day: Some(day.clone()),
                tz: "Asia/Shanghai".into(),
                ..Default::default()
            },
        )
        .unwrap();
        db.complete_item("h-complete", &todo.id, todo.version).unwrap();
        let mixed = db.export_day(&day, 1_795_000_000_001).unwrap();
        let md = fs::read_to_string(&mixed.path).unwrap();
        assert!(md.contains("便签 1 条"), "{md}");
        assert!(md.contains("待办 1/2"), "{md}");
        // 适用完成状态仍保留在每条记录上。
        assert!(md.contains("- [x] "), "{md}");
        assert!(md.contains("- [ ] "), "{md}");
    }

    #[test]
    fn export_has_time_state_and_no_private_notes() {
        let root = tempfile::tempdir().unwrap();
        let db = Database::open_in_memory(root.path()).unwrap();
        let day = db.query_today_view(None, None, None, None).unwrap().today;
        let n = db
            .create_note(
                "a",
                CreateNoteInput {
                    day: Some(day.clone()),
                    body: "第一行\n第二行".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        db.create_note(
            "b",
            CreateNoteInput {
                day: Some(day),
                local_only: true,
                body: "排除文字".into(),
                ..Default::default()
            },
        )
        .unwrap();
        db.update_note(
            "c",
            &n.id,
            n.version,
            NotePatch {
                done: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        let report = db.export_today(crate::util::now_ms()).unwrap();
        assert_eq!((report.count, report.skipped), (1, 1));
        let md = fs::read_to_string(report.path).unwrap();
        assert!(
            md.contains("- [x] ") && md.contains("第一行\n  第二行") && !md.contains("排除文字")
        );
    }

    #[test]
    fn export_day_selected_date_and_never_leaks_uninserted_ocr() {
        let root = tempfile::tempdir().unwrap();
        let db = Database::open(root.path().join("t.db"), root.path()).unwrap();
        let store = crate::storage::attachments::AttachmentStore::new(root.path()).unwrap();
        let note = db
            .create_note(
                "n1",
                CreateNoteInput {
                    day: Some("2026-12-20".into()),
                    body: "选中日正文".into(),
                    color: "mint".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        let attachment = store
            .add_from_bytes(
                &db,
                "a1",
                crate::storage::models::AttachmentOwnerInput {
                    draft_id: None,
                    note_id: Some(note.id.clone()),
                },
                b"image",
                "png",
            )
            .unwrap();
        db.apply_ocr_result(
            "ocr1",
            &attachment.id,
            attachment.version,
            &attachment.digest,
            crate::storage::models::OcrPayload {
                text: "未插入的敏感识别文字".into(),
                lines_json: "[]".into(),
                model_version: "test".into(),
                status: "done".into(),
            },
        )
        .unwrap();
        let report = db.export_day("2026-12-20", 1_795_000_000_000).unwrap();
        assert_eq!(report.count, 1);
        let md = fs::read_to_string(&report.path).unwrap();
        assert!(md.contains("选中日正文"));
        assert!(md.contains("[图片 1 张]"));
        assert!(!md.contains("未插入的敏感识别文字"));
        assert!(!md.contains("未插入"), "未插入 OCR 不得导出");
        // 另一天没有便签也能独立导出且不混入选中日内容。
        let other = db.export_day("2026-12-19", 1_795_000_000_001).unwrap();
        assert_eq!(other.count, 0);
        assert!(!fs::read_to_string(&other.path).unwrap().contains("选中日正文"));
    }

    #[test]
    fn export_day_and_today_can_target_user_selected_directory() {
        let root = tempfile::tempdir().unwrap();
        let db = Database::open_in_memory(root.path()).unwrap();
        db.create_note(
            "n-custom-dir",
            CreateNoteInput {
                day: Some("2026-12-20".into()),
                body: "自定义导出目录".into(),
                ..Default::default()
            },
        )
        .unwrap();
        let chosen = root.path().join("chosen-export");
        let report = db
            .export_day_to("2026-12-20", Some(&chosen), 1_795_000_000_000)
            .unwrap();
        let path = std::path::PathBuf::from(&report.path);
        assert_eq!(path.parent(), Some(chosen.as_path()));
        assert!(path.is_file());
        assert!(!root.path().join("exports").join("星便签-2026-12-20-1795000000000.md").exists());

        let today_dir = root.path().join("today-export");
        let today_report = db
            .export_today_to(Some(&today_dir), crate::util::now_ms())
            .unwrap();
        assert_eq!(std::path::Path::new(&today_report.path).parent(), Some(today_dir.as_path()));
        assert!(std::path::Path::new(&today_report.path).is_file());
    }
}
