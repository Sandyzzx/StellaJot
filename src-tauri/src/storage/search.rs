use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use std::time::Instant;

use crate::error::{ApiError, Result};
use crate::storage::models::{
    attachment_from_row, item_from_row, note_from_row, SearchHit, SearchQuery, SearchResponse,
    ATTACHMENT_COLS, ITEM_COLS, NOTE_COLS,
};
use crate::storage::writer::{sync_attachment_doc, sync_item_doc, sync_note_doc};
use crate::storage::Database;
use crate::util::{char_count, normalize_text, query_terms};

const MAX_CANDIDATES: i64 = 500;

fn snippet(normalized: &str, terms: &[String], max_chars: usize) -> String {
    let mut best: Option<usize> = None;
    for term in terms {
        if let Some(index) = normalized.find(term) {
            best = Some(match best {
                Some(current) => current.min(index),
                None => index,
            });
        }
    }
    let Some(byte_index) = best else {
        return normalized.chars().take(max_chars).collect();
    };
    let char_index = normalized[..byte_index].chars().count();
    let start = char_index.saturating_sub(max_chars / 3);
    let take = max_chars.max(40);
    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    out.extend(normalized.chars().skip(start).take(take));
    if start + take < char_count(normalized) {
        out.push('…');
    }
    out
}

fn day_expression() -> &'static str {
    "CASE d.source_kind
       WHEN 'note' THEN n.day
       WHEN 'item' THEN COALESCE(i.plan_day, i.due_day)
       WHEN 'attachment' THEN an.day
     END"
}

impl Database {
    pub fn search(&self, query: &SearchQuery) -> Result<SearchResponse> {
        let started = Instant::now();
        let terms = query_terms(&query.text);
        if terms.is_empty() {
            return Ok(SearchResponse {
                query: query.text.clone(),
                normalized_terms: Vec::new(),
                hits: Vec::new(),
                elapsed_ms: started.elapsed().as_millis() as i64,
            });
        }

        let allowed_kinds = ["note", "item", "attachment"];
        let kinds: Option<Vec<String>> = match &query.source_kinds {
            Some(list) if !list.is_empty() => {
                let mut cleaned = Vec::new();
                for kind in list {
                    if !allowed_kinds.contains(&kind.as_str()) {
                        return Err(ApiError::validation(format!("未知检索来源类型：{kind}")));
                    }
                    cleaned.push(kind.clone());
                }
                Some(cleaned)
            }
            _ => None,
        };

        let limit = query.limit.clamp(1, MAX_CANDIDATES);
        let mut conditions: Vec<String> = vec![
            "((d.source_kind='note' AND n.deleted_at IS NULL AND n.searchable=1)
              OR (d.source_kind='item' AND i.deleted_at IS NULL AND i.searchable=1)
              OR (d.source_kind='attachment' AND a.deleted_at IS NULL AND an.deleted_at IS NULL AND an.searchable=1))"
                .to_string(),
        ];
        let mut values: Vec<rusqlite::types::Value> = Vec::new();

        for term in &terms {
            if char_count(term) >= 3 {
                conditions.push(
                    "d.id IN (SELECT rowid FROM search_fts WHERE search_fts MATCH ?)".to_string(),
                );
                let escaped = term.replace('"', "\"\"");
                values.push(format!("\"{escaped}\"").into());
            } else {
                conditions.push("instr(d.normalized, ?) > 0".to_string());
                values.push(term.clone().into());
            }
        }

        if let Some(kinds) = &kinds {
            let placeholders = std::iter::repeat("?")
                .take(kinds.len())
                .collect::<Vec<_>>()
                .join(",");
            conditions.push(format!("d.source_kind IN ({placeholders})"));
            for kind in kinds {
                values.push(kind.clone().into());
            }
        }

        let day_expr = day_expression();
        if let Some(from) = &query.date_from {
            conditions.push(format!("{day_expr} >= ?"));
            values.push(from.clone().into());
        }
        if let Some(to) = &query.date_to {
            conditions.push(format!("{day_expr} <= ?"));
            values.push(to.clone().into());
        }

        let sql = format!(
            "SELECT d.source_kind, d.source_id, d.normalized, d.source_version,
                    CASE d.source_kind
                      WHEN 'note' THEN n.title
                      WHEN 'item' THEN i.title
                      WHEN 'attachment' THEN COALESCE(an.title,'')
                      ELSE '' END AS title,
                    {day_expr} AS day,
                    CASE d.source_kind
                      WHEN 'note' THEN n.body
                      WHEN 'item' THEN i.title
                      WHEN 'attachment' THEN COALESCE(a.ocr_edited, a.ocr_raw, '')
                      ELSE '' END AS text
             FROM search_docs d
             LEFT JOIN notes n ON d.source_kind='note' AND n.id=d.source_id
             LEFT JOIN items i ON d.source_kind='item' AND i.id=d.source_id
             LEFT JOIN attachments a ON d.source_kind='attachment' AND a.id=d.source_id
             LEFT JOIN notes an ON an.id=a.note_id
             WHERE {}
             ORDER BY day DESC, d.id DESC
             LIMIT ?",
            conditions.join(" AND ")
        );
        values.push(MAX_CANDIDATES.max(limit).into());

        let full_query = normalize_text(&query.text);
        let rows: Vec<(String, String, String, i64, String, Option<String>, String)> =
            self.with_conn(|conn| {
                let mut stmt = conn.prepare(&sql)?;
                let rows = stmt.query_map(params_from_iter(values.iter()), |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                    ))
                })?;
                Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
            })?;

        let mut hits: Vec<SearchHit> = rows
            .into_iter()
            .map(|(kind, id, normalized, version, title, day, text)| {
                let exact = !full_query.is_empty() && normalized.contains(&full_query);
                let title_normalized = normalize_text(&title);
                let title_match = !title_normalized.is_empty()
                    && terms.iter().any(|term| title_normalized.contains(term));
                let score = if exact {
                    0
                } else if title_match {
                    1
                } else {
                    2
                };
                SearchHit {
                    source_kind: kind,
                    source_id: id,
                    title,
                    snippet: snippet(&normalize_text(&text), &terms, 72),
                    date: day,
                    score,
                    source_version: version,
                    exact,
                }
            })
            .collect();

        hits.sort_by(|a, b| {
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
        });
        hits.truncate(limit as usize);

        Ok(SearchResponse {
            query: query.text.clone(),
            normalized_terms: terms,
            hits,
            elapsed_ms: started.elapsed().as_millis() as i64,
        })
    }

    pub fn rebuild_search_index(&self) -> Result<i64> {
        self.with_tx(|tx| {
            tx.execute("DELETE FROM search_docs", [])?;
            let notes: Vec<_> = {
                let sql = format!("SELECT {NOTE_COLS} FROM notes");
                let mut stmt = tx.prepare(&sql)?;
                let rows = stmt.query_map([], note_from_row)?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            };
            for note in &notes {
                sync_note_doc(tx, note)?;
            }
            let items: Vec<_> = {
                let sql = format!("SELECT {ITEM_COLS} FROM items");
                let mut stmt = tx.prepare(&sql)?;
                let rows = stmt.query_map([], item_from_row)?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            };
            for item in &items {
                sync_item_doc(tx, item)?;
            }
            let attachments: Vec<_> = {
                let sql = format!("SELECT {ATTACHMENT_COLS} FROM attachments");
                let mut stmt = tx.prepare(&sql)?;
                let rows = stmt.query_map([], attachment_from_row)?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            };
            for attachment in &attachments {
                sync_attachment_doc(tx, attachment)?;
            }
            let count: i64 =
                tx.query_row("SELECT COUNT(*) FROM search_docs", [], |row| row.get(0))?;
            Ok(count)
        })
    }

    pub fn search_docs_for_source(&self, kind: &str, id: &str) -> Result<Option<String>> {
        self.with_conn(|conn| {
            let value: Option<String> = conn
                .query_row(
                    "SELECT normalized FROM search_docs WHERE source_kind=?1 AND source_id=?2",
                    params![kind, id],
                    |row| row.get(0),
                )
                .optional()?;
            Ok(value)
        })
    }

    #[allow(dead_code)]
    pub(crate) fn connection_for_test(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.conn()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::models::CreateNoteInput;
    use crate::storage::Database;
    use std::time::Instant;
    use tempfile::tempdir;

    fn setup() -> (tempfile::TempDir, Database) {
        let dir = tempdir().unwrap();
        let db = Database::open(dir.path().join("search.db"), dir.path()).unwrap();
        (dir, db)
    }

    #[test]
    fn chinese_short_and_long_terms_hit() {
        let (_dir, db) = setup();
        let note = db
            .create_note(
                "op-hit",
                CreateNoteInput {
                    body: "周五前请老王确认报价单，税率暂按 6%".into(),
                    day: Some("2026-12-18".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        for query in ["老王", "报价", "报价单", "确认报价", "老王 报价"] {
            let response = db
                .search(&SearchQuery {
                    text: query.to_string(),
                    limit: 20,
                    ..Default::default()
                })
                .unwrap();
            assert!(
                response
                    .hits
                    .iter()
                    .any(|hit| hit.source_id == note.id && hit.source_kind == "note"),
                "查询“{query}”未命中便签；命中：{:?}",
                response.hits
            );
        }
    }

    #[test]
    fn searchable_and_deleted_are_removed_from_index() {
        let (_dir, db) = setup();
        let note = db
            .create_note(
                "op-n",
                CreateNoteInput {
                    body: "老王报价".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(db.search_docs_for_source("note", &note.id).unwrap().is_some(), true);
        let hidden = db
            .update_note(
                "op-hide",
                &note.id,
                note.version,
                crate::storage::models::NotePatch {
                    searchable: Some(false),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(hidden.searchable, false);
        assert_eq!(db.search_docs_for_source("note", &note.id).unwrap(), None);
        let response = db
            .search(&SearchQuery {
                text: "老王".into(),
                ..Default::default()
            })
            .unwrap();
        assert!(response.hits.is_empty());

        // 恢复可搜
        db.update_note(
            "op-show",
            &note.id,
            hidden.version,
            crate::storage::models::NotePatch {
                searchable: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(db.search_docs_for_source("note", &note.id).unwrap().is_some());

        // 软删除后立即退出索引
        let current = db.get_note(&note.id).unwrap();
        db.delete_note("op-del", &note.id, current.version).unwrap();
        assert_eq!(db.search_docs_for_source("note", &note.id).unwrap(), None);
    }

    #[test]
    fn ten_thousand_record_chinese_search_benchmark() {
        let (_dir, db) = setup();
        let started = Instant::now();
        db.with_tx(|tx| {
            let mut note_stmt = tx.prepare(
                "INSERT INTO notes(id,title,body,day,color,local_only,searchable,version,created_at,updated_at,deleted_at)
                 VALUES(?1,?2,?3,?4,'ivory',0,1,1,?5,?5,NULL)",
            )?;
            let mut item_stmt = tx.prepare(
                "INSERT INTO items(id,note_id,kind,title,original_day,plan_day,starts_at,ends_at,due_day,due_at,remind_at,tz,status,completed_at,manual_defers,series_id,occurrence_key,local_only,searchable,version,created_at,updated_at,deleted_at)
                 VALUES(?1,NULL,'todo',?2,?3,?3,NULL,NULL,NULL,NULL,NULL,'Asia/Shanghai','open',NULL,0,NULL,NULL,0,1,1,?4,?4,NULL)",
            )?;
            let mut doc_stmt = tx.prepare(
                "INSERT INTO search_docs(source_kind,source_id,normalized,source_version) VALUES(?1,?2,?3,1)",
            )?;
            let bodies = [
                "周五前请老王确认报价单，税率暂按 6%，报价单金额 12800.50 元",
                "明天下午三点和张伟开会，讨论季度预算与采购计划",
                "给李娜回复邮件，确认下周一交付的样品清单",
                "整理客户名单：老王、张伟、李娜、陈晨，备注报价与合同",
                "系统通知：本周五 16:00 前提交报销单与发票扫描件",
                "采购申请：办公椅 12 把，供应商报价待确认，联系人老王",
                "项目评审会议纪要，风险项：交付延期与预算超支",
                "临时记录：周五前问老王报价，不要对外说，未确认",
            ];
            for i in 0..5000 {
                let id = format!("n{i:05}");
                let body = format!("{} 编号 {i}", bodies[i % bodies.len()]);
                let day = format!("2026-12-{:02}", (i % 28) + 1);
                note_stmt.execute(params![id, "", body, day, 1_766_000_000_000i64 + i as i64])?;
                doc_stmt.execute(params!["note", id, normalize_text(&body)])?;
            }
            for i in 0..5000 {
                let id = format!("i{i:05}");
                let title = format!(
                    "{} 事项 {i}",
                    ["确认报价", "老王沟通", "报价单复核", "周五交付", "会议准备"][i % 5]
                );
                let day = format!("2026-12-{:02}", (i % 28) + 1);
                item_stmt.execute(params![id, title, day, 1_766_000_000_000i64 + i as i64])?;
                doc_stmt.execute(params!["item", id, normalize_text(&title)])?;
            }
            Ok(())
        })
        .unwrap();
        let seed_ms = started.elapsed().as_millis();
        let docs = db.search_doc_count().unwrap();
        assert_eq!(docs, 10_000);

        let measure = |text: &str| -> (i64, i64, i64) {
            let mut samples = Vec::with_capacity(31);
            for _ in 0..31 {
                let started = Instant::now();
                let response = db
                    .search(&SearchQuery {
                        text: text.to_string(),
                        limit: 50,
                        ..Default::default()
                    })
                    .unwrap();
                let elapsed = started.elapsed().as_millis() as i64;
                assert!(!response.hits.is_empty(), "查询“{text}”应至少命中一条");
                samples.push(elapsed);
            }
            samples.sort_unstable();
            let p50 = samples[samples.len() / 2];
            let p95 = samples[(samples.len() * 95 / 100).min(samples.len() - 1)];
            (samples[0], p50, p95)
        };

        let (short_min, short_p50, short_p95) = measure("老王");
        let (long_min, long_p50, long_p95) = measure("确认报价");
        println!(
            "10k 中文检索基准（真实计时，31 次/项）：seed={seed_ms}ms, 短词“老王”(2字) min={short_min}ms P50={short_p50}ms P95={short_p95}ms; 长词“确认报价”(4字) min={long_min}ms P50={long_p50}ms P95={long_p95}ms"
        );
        assert!(short_p95 <= 150, "短词 P95 {short_p95}ms 超过 150ms");
        assert!(long_p95 <= 150, "长词 P95 {long_p95}ms 超过 150ms");
    }

    #[test]
    fn ranking_prefers_exact_then_title_then_body_and_newer_date() {
        let (_dir, db) = setup();
        let older_body = db
            .create_note(
                "op-rank-1",
                CreateNoteInput {
                    title: "无关标题".into(),
                    body: "今天先找老王沟通再核对报价单细节".into(),
                    day: Some("2026-12-10".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        let title_hit = db
            .create_note(
                "op-rank-2",
                CreateNoteInput {
                    title: "老王报价跟进".into(),
                    body: "准备材料并和财务核对最终单价".into(),
                    day: Some("2026-12-12".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        let exact_hit = db
            .create_note(
                "op-rank-3",
                CreateNoteInput {
                    title: "".into(),
                    body: "待确认：老王 报价 2026".into(),
                    day: Some("2026-12-15".into()),
                    ..Default::default()
                },
            )
            .unwrap();

        let response = db
            .search(&SearchQuery {
                text: "老王 报价".into(),
                limit: 2,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(response.hits.len(), 2);
        assert_eq!(response.hits[0].source_id, exact_hit.id);
        assert_eq!(response.hits[0].score, 0);
        assert_eq!(response.hits[1].source_id, title_hit.id);
        assert_eq!(response.hits[1].score, 1);

        let all = db
            .search(&SearchQuery {
                text: "老王 报价".into(),
                limit: 10,
                ..Default::default()
            })
            .unwrap();
        let body_hit = all
            .hits
            .iter()
            .find(|hit| hit.source_id == older_body.id)
            .expect("body hit should exist");
        assert_eq!(body_hit.score, 2);
    }
}
