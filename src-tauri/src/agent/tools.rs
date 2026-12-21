//! 受限内部工具层（第一阶段）：本地搜索、读取指定记录、按日查看日程、导出今日。
//!
//! 所有工具都只调用现有 Rust 存储接口，输入输出有明确类型与上限：
//! - 不接受 SQL、文件路径、任意系统命令或模型直连数据库；
//! - 工具结果默认只留在本机；只有经过范围核对与发送前/返回后权限复查的片段才可进入模型上下文；
//! - `local_only` 记录在本地可见，但永远不会被组装进外发内容。

use chrono::NaiveDate;
use rusqlite::params;
use serde::{Deserialize, Serialize};

use crate::agent::gate::inspect_source;
use crate::agent::intent::clean_search_query;
use crate::agent::tasks::extract_keywords;
use crate::agent::types::{
    AssistantEvidence, AssistantRecordView, AssistantScheduleItem, AssistantScheduleView,
};
use crate::error::{ApiError, Result};
use crate::storage::daily::DailyExport;
use crate::storage::models::{
    item_from_row, Item, ItemFilter, ItemStatus, SearchHit, SearchQuery, ITEM_COLS,
};
use crate::storage::policy::source_local_only;
use crate::storage::writer::{fetch_attachment, fetch_item, fetch_note};
use crate::storage::Database;
use crate::util::{
    add_days, local_date, local_ms, local_time, normalize_text, parse_date, parse_tz, weekday_cn,
    DEFAULT_TZ,
};

pub const MAX_SEARCH_RESULTS: usize = 6;
pub const MAX_QUOTE_CHARS: usize = 200;
pub const CONTEXT_EXCERPT_CHARS: usize = 1200;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SearchRecordsInput {
    pub query: String,
    pub source_kinds: Option<Vec<String>>,
    pub date_from: Option<String>,
    pub date_to: Option<String>,
    pub limit: Option<usize>,
}

fn truncate_chars(text: &str, max: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= max {
        return text.to_string();
    }
    chars.into_iter().take(max).collect()
}

fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn note_display_title(note: &crate::storage::models::Note) -> String {
    if !note.title.trim().is_empty() {
        return note.title.trim().to_string();
    }
    note.body
        .split(['\n', '\r'])
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("（空便签）")
        .to_string()
}

/// 从原文中挑选包含关键词的最相关连续句子作为原句引用（不编造、不改写）。
pub fn pick_quote(text: &str, keywords: &[String], max_chars: usize) -> String {
    let compact = text.trim();
    if compact.is_empty() {
        return String::new();
    }
    let mut best: Option<(usize, &str)> = None;
    for raw_line in compact.split(['\n', '\r']) {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        // 再按中文句末标点切句，优先返回包含关键词的完整句子。
        for sentence in line.split_inclusive(['。', '！', '？', '；', '!', '?', ';']) {
            let candidate = sentence.trim();
            if candidate.is_empty() {
                continue;
            }
            let score: usize = keywords
                .iter()
                .filter(|keyword| !keyword.is_empty() && candidate.contains(keyword.as_str()))
                .map(|keyword| keyword.chars().count())
                .sum();
            if score > 0 {
                match best {
                    Some((current, _)) if current >= score => {}
                    _ => best = Some((score, candidate)),
                }
            }
        }
    }
    let chosen = best.map(|(_, sentence)| sentence).unwrap_or_else(|| {
        compact
            .split(['\n', '\r'])
            .map(str::trim)
            .find(|line| !line.is_empty())
            .unwrap_or(compact)
    });
    truncate_chars(chosen, max_chars)
}

fn hit_score_order(a: &SearchHit, b: &SearchHit) -> std::cmp::Ordering {
    a.score
        .cmp(&b.score)
        .then_with(|| match (&a.date, &b.date) {
            (Some(left), Some(right)) => right.cmp(left),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => std::cmp::Ordering::Equal,
        })
        .then_with(|| a.source_kind.cmp(&b.source_kind))
        .then_with(|| a.source_id.cmp(&b.source_id))
}

/// 工具 1：本地搜索 / 回捞。返回带日期、原句与来源的证据列表（含 `local_only` 标记）。
/// 找不到时返回空列表，由调用方明确告知「未找到相关记录」，0 次模型请求。
pub fn search_records(
    db: &Database,
    input: &SearchRecordsInput,
) -> Result<Vec<AssistantEvidence>> {
    let query = clean_search_query(&input.query);
    if let Some(kinds) = &input.source_kinds {
        for kind in kinds {
            if !matches!(kind.as_str(), "note" | "item" | "attachment") {
                return Err(ApiError::validation(format!("未知检索来源类型：{kind}")));
            }
        }
    }
    if let Some(from) = &input.date_from {
        parse_date(from)?;
    }
    if let Some(to) = &input.date_to {
        parse_date(to)?;
    }
    let mut keywords = extract_keywords(&query);
    if keywords.is_empty() {
        let fallback = normalize_text(&query);
        if !fallback.is_empty() {
            keywords.push(fallback);
        }
    }
    if keywords.is_empty() {
        return Ok(Vec::new());
    }

    let mut hits: Vec<SearchHit> = Vec::new();
    for keyword in keywords.iter().take(8) {
        let response = db.search(&SearchQuery {
            text: keyword.clone(),
            source_kinds: input.source_kinds.clone(),
            date_from: input.date_from.clone(),
            date_to: input.date_to.clone(),
            limit: 15,
        })?;
        for hit in response.hits {
            if !hits
                .iter()
                .any(|existing| existing.source_kind == hit.source_kind && existing.source_id == hit.source_id)
            {
                hits.push(hit);
            }
        }
    }
    hits.sort_by(hit_score_order);

    let limit = input.limit.unwrap_or(MAX_SEARCH_RESULTS).clamp(1, MAX_SEARCH_RESULTS);
    let mut evidence: Vec<AssistantEvidence> = Vec::new();
    for hit in hits {
        if evidence.len() >= limit {
            break;
        }
        let local_only = source_local_only_in_conn(db, &hit.source_kind, &hit.source_id)?;
        if local_only.is_none() {
            continue;
        }
        let local_only = local_only.unwrap_or(true);
        match hit.source_kind.as_str() {
            "note" => {
                let Some(note) = db.with_conn(|conn| fetch_note(conn, &hit.source_id))? else {
                    continue;
                };
                if note.deleted_at.is_some() {
                    continue;
                }
                let mut text = String::new();
                if !note.title.trim().is_empty() {
                    text.push_str(note.title.trim());
                    text.push('\n');
                }
                text.push_str(note.body.trim());
                if text.trim().is_empty() {
                    continue;
                }
                let quote = pick_quote(&text, &keywords, MAX_QUOTE_CHARS);
                evidence.push(AssistantEvidence {
                    source_kind: "note".to_string(),
                    source_id: note.id.clone(),
                    source_version: note.version,
                    title: note_display_title(&note),
                    date: note.day.clone(),
                    quote,
                    local_only,
                    note_id: Some(note.id.clone()),
                    summary: None,
                });
            }
            "item" => {
                let Some(item) = db.with_conn(|conn| fetch_item(conn, &hit.source_id))? else {
                    continue;
                };
                if item.deleted_at.is_some() {
                    continue;
                }
                let date = item.due_day.clone().or_else(|| item.plan_day.clone());
                let mut text = item.title.trim().to_string();
                if let Some(day) = &date {
                    text.push_str(&format!("（{day}）"));
                }
                let quote = pick_quote(&text, &keywords, MAX_QUOTE_CHARS);
                evidence.push(AssistantEvidence {
                    source_kind: "item".to_string(),
                    source_id: item.id.clone(),
                    source_version: item.version,
                    title: item.title.clone(),
                    date,
                    quote,
                    local_only,
                    note_id: item.note_id.clone(),
                    summary: None,
                });
            }
            "attachment" => {
                let Some(attachment) = db.with_conn(|conn| fetch_attachment(conn, &hit.source_id))? else {
                    continue;
                };
                if attachment.deleted_at.is_some() {
                    continue;
                }
                let text = attachment
                    .ocr_edited
                    .clone()
                    .or_else(|| attachment.ocr_raw.clone())
                    .unwrap_or_default();
                if text.trim().is_empty() {
                    continue;
                }
                let parent = match attachment.note_id.as_deref() {
                    Some(note_id) => db
                        .with_conn(|conn| fetch_note(conn, note_id))?
                        .filter(|note| note.deleted_at.is_none()),
                    None => None,
                };
                let date = parent.as_ref().and_then(|note| note.day.clone());
                let parent_title = parent
                    .as_ref()
                    .map(note_display_title)
                    .unwrap_or_else(|| "未绑定便签".to_string());
                let quote = pick_quote(&text, &keywords, MAX_QUOTE_CHARS);
                evidence.push(AssistantEvidence {
                    source_kind: "attachment".to_string(),
                    source_id: attachment.id.clone(),
                    source_version: attachment.version,
                    title: format!("截图 OCR 文本 · {parent_title}"),
                    date,
                    quote,
                    local_only,
                    note_id: attachment.note_id.clone(),
                    summary: None,
                });
            }
            _ => continue,
        }
    }
    // 按日期倒序展示，日期缺失排后。
    evidence.sort_by(|a, b| match (&a.date, &b.date) {
        (Some(left), Some(right)) => right.cmp(left),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => std::cmp::Ordering::Equal,
    });
    Ok(evidence)
}

fn source_local_only_in_conn(db: &Database, kind: &str, id: &str) -> Result<Option<bool>> {
    db.with_conn(|conn| source_local_only(conn, kind, id))
}

/// 工具 2：读取指定便签 / 待办 / 截图 OCR 记录（纯本地）。
pub fn read_record(db: &Database, kind: &str, id: &str) -> Result<AssistantRecordView> {
    let kind = kind.trim();
    let id = id.trim();
    if id.is_empty() {
        return Err(ApiError::validation("缺少要读取的记录 ID"));
    }
    match kind {
        "note" => {
            let note = db
                .with_conn(|conn| fetch_note(conn, id))?
                .ok_or_else(|| ApiError::not_found("便签不存在"))?;
            if note.deleted_at.is_some() {
                return Err(ApiError::not_found("便签已在回收站"));
            }
            let local_only = source_local_only_in_conn(db, "note", id)?.unwrap_or(true);
            let mut body = String::new();
            if !note.title.trim().is_empty() {
                body.push_str(note.title.trim());
                body.push('\n');
            }
            body.push_str(note.body.trim());
            let mut details = vec![format!(
                "日期：{}",
                note.day.clone().unwrap_or_else(|| "未指定".to_string())
            )];
            if local_only {
                details.push("仅本地：不会发送给模型".to_string());
            }
            for attachment in db.list_attachments(Some(&note.id), None)? {
                if attachment.deleted_at.is_some() {
                    continue;
                }
                let text = attachment
                    .ocr_edited
                    .clone()
                    .or_else(|| attachment.ocr_raw.clone())
                    .unwrap_or_default();
                if !text.trim().is_empty() {
                    body.push_str(&format!("\n[截图 OCR] {}", text.trim()));
                    details.push(format!("含截图 OCR 文字（{} 字）", text.trim().chars().count()));
                }
            }
            Ok(AssistantRecordView {
                kind: "note".to_string(),
                id: note.id.clone(),
                title: note_display_title(&note),
                date: note.day.clone(),
                body,
                details,
                local_only,
                version: note.version,
                note_id: Some(note.id),
            })
        }
        "item" => {
            let item = db
                .with_conn(|conn| fetch_item(conn, id))?
                .ok_or_else(|| ApiError::not_found("待办不存在"))?;
            if item.deleted_at.is_some() {
                return Err(ApiError::not_found("待办已在回收站"));
            }
            let local_only = source_local_only_in_conn(db, "item", id)?.unwrap_or(true);
            let mut details = Vec::new();
            details.push(format!("类型：{}", if item.kind == crate::storage::models::ItemKind::Event { "固定日程" } else { "待办" }));
            details.push(format!(
                "状态：{}",
                match item.status {
                    ItemStatus::Open => "未完成",
                    ItemStatus::Done => "已完成",
                    ItemStatus::Archived => "已归档",
                }
            ));
            if let Some(day) = &item.plan_day {
                details.push(format!("计划日：{day}"));
            }
            if let Some(day) = &item.due_day {
                details.push(format!("截止日：{day}"));
            }
            if let Some(ms) = item.starts_at {
                details.push(format!("开始：{}", crate::agent::gate::format_local_ms(ms, &item.tz)));
            }
            if let Some(ms) = item.due_at {
                details.push(format!("截止：{}", crate::agent::gate::format_local_ms(ms, &item.tz)));
            }
            if let Some(ms) = item.remind_at {
                details.push(format!("提醒：{}", crate::agent::gate::format_local_ms(ms, &item.tz)));
            }
            if local_only {
                details.push("仅本地：不会发送给模型".to_string());
            }
            let date = item.plan_day.clone().or_else(|| item.due_day.clone());
            Ok(AssistantRecordView {
                kind: "item".to_string(),
                id: item.id.clone(),
                title: item.title.clone(),
                date,
                body: item.title.clone(),
                details,
                local_only,
                version: item.version,
                note_id: item.note_id.clone(),
            })
        }
        "attachment" => {
            let attachment = db
                .with_conn(|conn| fetch_attachment(conn, id))?
                .ok_or_else(|| ApiError::not_found("截图记录不存在"))?;
            if attachment.deleted_at.is_some() {
                return Err(ApiError::not_found("截图记录已删除"));
            }
            let local_only = source_local_only_in_conn(db, "attachment", id)?.unwrap_or(true);
            let text = attachment
                .ocr_edited
                .clone()
                .or_else(|| attachment.ocr_raw.clone())
                .unwrap_or_default();
            let parent = match attachment.note_id.as_deref() {
                Some(note_id) => db
                    .with_conn(|conn| fetch_note(conn, note_id))?
                    .filter(|note| note.deleted_at.is_none()),
                None => None,
            };
            let title = format!(
                "截图 OCR 文本 · {}",
                parent
                    .as_ref()
                    .map(note_display_title)
                    .unwrap_or_else(|| "未绑定便签".to_string())
            );
            let mut details = vec!["来源：截图 OCR 文字（不含原图）".to_string()];
            if let Some(note) = &parent {
                if let Some(day) = &note.day {
                    details.push(format!("所属便签日期：{day}"));
                }
            }
            if local_only {
                details.push("仅本地：不会发送给模型".to_string());
            }
            Ok(AssistantRecordView {
                kind: "attachment".to_string(),
                id: attachment.id.clone(),
                title,
                date: parent.as_ref().and_then(|note| note.day.clone()),
                body: text.trim().to_string(),
                details,
                local_only,
                version: attachment.version,
                note_id: attachment.note_id.clone(),
            })
        }
        other => Err(ApiError::validation(format!("不支持的记录类型：{other}"))),
    }
}

/// 工具 3：按日查看日程（固定事件、计划、截止、提醒）。
pub fn list_day_schedule(db: &Database, day: &str, tz_name: &str) -> Result<AssistantScheduleView> {
    let day_date: NaiveDate = parse_date(day)?;
    let tz = parse_tz(tz_name).unwrap_or(chrono_tz::Asia::Shanghai);
    let next_day = add_days(day, 1)?;
    let day_start = local_ms(day, Some("00:00"), tz)?;
    let day_end = local_ms(&next_day, Some("00:00"), tz)?;
    let items: Vec<Item> = db.with_conn(|conn| {
        let sql = format!(
            "SELECT {ITEM_COLS} FROM items
             WHERE deleted_at IS NULL
               AND (plan_day=?1 OR due_day=?1 OR original_day=?1
                    OR (starts_at IS NOT NULL AND starts_at>=?2 AND starts_at<?3)
                    OR (due_at IS NOT NULL AND due_at>=?2 AND due_at<?3))
             ORDER BY COALESCE(starts_at, due_at, 0), created_at, id
             LIMIT 200"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params![day, day_start, day_end], item_from_row)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    })?;

    let mut out: Vec<AssistantScheduleItem> = Vec::new();
    for item in items {
        let local_only = db
            .with_conn(|conn| source_local_only(conn, "item", &item.id))?
            .unwrap_or(true);
        let time = item
            .starts_at
            .map(|ms| local_time(ms, tz))
            .or_else(|| item.due_at.map(|ms| local_time(ms, tz)));
        out.push(AssistantScheduleItem {
            kind: item.kind.as_str().to_string(),
            id: item.id.clone(),
            title: item.title,
            status: item.status.as_str().to_string(),
            time,
            plan_day: item.plan_day,
            due_day: item.due_day,
            starts_at: item.starts_at,
            due_at: item.due_at,
            remind_at: item.remind_at,
            local_only,
            version: item.version,
            note_id: item.note_id,
        });
    }
    // 有时间的事项按时间排序，无时间的随后；已完成排最后。
    out.sort_by(|a, b| {
        let done_a = a.status == "done";
        let done_b = b.status == "done";
        done_a
            .cmp(&done_b)
            .then_with(|| match (&a.time, &b.time) {
                (Some(left), Some(right)) => left.cmp(right),
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (None, None) => std::cmp::Ordering::Equal,
            })
            .then_with(|| a.title.cmp(&b.title))
    });
    Ok(AssistantScheduleView {
        day: day.to_string(),
        weekday: weekday_cn(day_date).to_string(),
        items: out,
    })
}

/// 工具 4：导出今日 Markdown（纯本地；应用决定目录与文件名，模型不能指定路径）。
pub fn export_today_local(db: &Database, now_ms: i64) -> Result<DailyExport> {
    db.export_today(now_ms)
}

/// 供上下文外发预览使用：读取来源并校验可外发性，返回 (版本, 标题, 正文)。
pub fn load_outbound_source(
    db: &Database,
    kind: &str,
    id: &str,
) -> Result<Option<(i64, String, String, AssistantRecordView)>> {
    match db.with_conn(|conn| inspect_source(conn, kind, id))? {
        crate::agent::gate::SourceState::Allowed(version) => {
            let record = read_record(db, kind, id)?;
            let full = if record.body.trim().is_empty() {
                record.title.clone()
            } else {
                record.body.clone()
            };
            Ok(Some((version, record.title.clone(), full, record)))
        }
        _ => Ok(None),
    }
}

/// 列出本地候选目标（用于歧义澄清 / 批量选择），按最近更新时间倒序。
pub fn list_recent_targets(db: &Database, limit: usize) -> Result<Vec<crate::agent::types::AssistantClarifyOption>> {
    let limit = limit.clamp(1, 20) as i64;
    let mut options = Vec::new();
    let notes = db.list_notes(limit, 0)?;
    for note in notes {
        if note.deleted_at.is_some() {
            continue;
        }
        let local_only = db
            .with_conn(|conn| source_local_only(conn, "note", &note.id))?
            .unwrap_or(true);
        options.push(crate::agent::types::AssistantClarifyOption {
            kind: "note".to_string(),
            id: note.id.clone(),
            title: note_display_title(&note),
            date: note.day.clone(),
            time: None,
            version: note.version,
            local_only,
            excerpt: Some(one_line(&truncate_chars(note.body.trim(), 60))),
        });
    }
    let items = db.list_items(ItemFilter {
        limit,
        ..Default::default()
    })?;
    for item in items {
        if item.deleted_at.is_some() {
            continue;
        }
        let local_only = db
            .with_conn(|conn| source_local_only(conn, "item", &item.id))?
            .unwrap_or(true);
        let time = item.starts_at.and_then(|ms| Some(local_time(ms, parse_tz(&item.tz).unwrap_or(chrono_tz::Asia::Shanghai))));
        options.push(crate::agent::types::AssistantClarifyOption {
            kind: "item".to_string(),
            id: item.id.clone(),
            title: item.title.clone(),
            date: item.plan_day.clone().or_else(|| item.due_day.clone()),
            time,
            version: item.version,
            local_only,
            excerpt: Some(format!(
                "{} · {}",
                if item.kind == crate::storage::models::ItemKind::Event { "固定日程" } else { "待办" },
                match item.status {
                    ItemStatus::Open => "未完成",
                    ItemStatus::Done => "已完成",
                    ItemStatus::Archived => "已归档",
                }
            )),
        });
    }
    options.sort_by(|a, b| a.kind.cmp(&b.kind).then_with(|| a.title.cmp(&b.title)));
    let mut seen = std::collections::HashSet::new();
    options.retain(|option| seen.insert((option.kind.clone(), option.id.clone())));
    options.truncate(limit as usize);
    Ok(options)
}

pub fn _default_tz() -> &'static str {
    DEFAULT_TZ
}

pub fn _local_date_text(ms: i64) -> String {
    local_date(ms, parse_tz(DEFAULT_TZ).unwrap_or(chrono_tz::Asia::Shanghai))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quote_picker_prefers_sentence_with_keywords_and_stays_verbatim() {
        let text = "会议通知\n老王报价：周五前确认，税率暂按 6%。\n其他内容";
        let keywords = vec!["老王".to_string(), "报价".to_string()];
        let quote = pick_quote(text, &keywords, 200);
        assert_eq!(quote, "老王报价：周五前确认，税率暂按 6%。");
        assert!(text.contains(&quote));
    }
}
