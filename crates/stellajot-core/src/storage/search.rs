use rusqlite::{params, params_from_iter, OptionalExtension};
use std::collections::HashMap;
use std::time::Instant;

use crate::error::{ApiError, Result};
use crate::memory::chunking::{utf8_byte_range_to_utf16, CHUNK_STRATEGY_VERSION};
use crate::memory::hybrid::{
    cosine_similarity_blob, fuse_hybrid_hits, l2_norm, SemanticMatch, SEMANTIC_THRESHOLD,
};
use crate::storage::models::{
    attachment_from_row, item_from_row, note_from_row, SearchHit, SearchQuery, SearchResponse,
    ATTACHMENT_COLS, ITEM_COLS, NOTE_COLS,
};
use crate::storage::writer::{sync_attachment_doc, sync_item_doc, sync_note_doc};
use crate::storage::Database;
use crate::util::{char_count, normalize_text, query_terms, sha256_hex};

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

fn locate_raw_match_bytes(raw: &str, terms: &[String]) -> Option<(usize, usize)> {
    let mut best: Option<(usize, usize)> = None;
    for term in terms {
        if term.is_empty() {
            continue;
        }
        if let Some(pos) = raw.find(term) {
            let end = pos + term.len();
            if best.map(|(b, _)| pos < b).unwrap_or(true) {
                best = Some((pos, end));
            }
        }
    }
    best
}

fn slice_chunk_snippet(raw: &str, start_byte: usize, end_byte: usize, max_chars: usize) -> String {
    let mut s = start_byte.min(raw.len());
    let mut e = end_byte.min(raw.len());
    while s > 0 && !raw.is_char_boundary(s) {
        s -= 1;
    }
    while e > s && !raw.is_char_boundary(e) {
        e -= 1;
    }
    let slice = raw[s..e].trim();
    if slice.is_empty() {
        return raw.chars().take(max_chars).collect();
    }
    // 语义分段摘录：若从正文中间切入且段内有明确段落换行，优先从新段落起始展示完整语义段，
    // 同时保证不截断该分段内的核心原文。
    let display_slice = if s > 0 {
        if let Some(break_pos) = slice.rfind("\n\n") {
            let tail = slice[break_pos + 2..].trim();
            if char_count(tail) >= 12 && char_count(slice) > max_chars {
                tail
            } else {
                slice
            }
        } else {
            slice
        }
    } else {
        slice
    };
    let compact: String = display_slice
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut out = String::new();
    if s > 0 {
        out.push('…');
    }
    let total = char_count(&compact);
    out.extend(compact.chars().take(max_chars));
    if total > max_chars || e < raw.len() {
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
                mode: "lexical".to_string(),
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
                let (match_start_byte, match_end_byte, match_start_utf16, match_end_utf16) =
                    if let Some((sb, eb)) = locate_raw_match_bytes(&text, &terms) {
                        let (s16, e16) = utf8_byte_range_to_utf16(&text, sb, eb);
                        (Some(sb), Some(eb), Some(s16), Some(e16))
                    } else {
                        (None, None, None, None)
                    };
                SearchHit {
                    source_kind: kind,
                    source_id: id,
                    title,
                    snippet: snippet(&normalize_text(&text), &terms, 100),
                    date: day,
                    score,
                    source_version: version,
                    exact,
                    match_kind: if exact {
                        "exact".to_string()
                    } else {
                        "keyword".to_string()
                    },
                    semantic_score: None,
                    match_start_byte,
                    match_end_byte,
                    match_start_utf16,
                    match_end_utf16,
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
            mode: "lexical".to_string(),
        })
    }

    /// 混合检索：词法结果 + 可选本地向量语义补充。
    ///
    /// 先严格过滤再打分：向量路与词法路共用实时可见性与筛选条件，并强制校验
    /// `v.source_version = live.version` 与 `v.model_id`；即使缓存未及时清理，
    /// 也绝不召回过期、已删或不可搜索的记录。模型/向量不可用时自动回退纯词法检索。
    pub fn search_hybrid(
        &self,
        query: &SearchQuery,
        query_vec: Option<&[f32]>,
        model_id: Option<&str>,
    ) -> Result<SearchResponse> {
        let started = Instant::now();
        let (Some(query_vec), Some(model_id)) = (query_vec, model_id) else {
            return self.search(query);
        };
        let terms = query_terms(&query.text);
        if terms.is_empty() {
            return self.search(query);
        }
        if query_vec.is_empty() || query_vec.len() > 4096 {
            return self.search(query);
        }
        let query_norm = query_vec
            .iter()
            .map(|value| value * value)
            .sum::<f32>()
            .sqrt();
        if !query_norm.is_finite() || query_norm <= 1e-12 {
            return self.search(query);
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

        let day_expr = day_expression();
        let mut conditions: Vec<String> = vec![
            "v.model_id = ?".to_string(),
            "v.dim = ?".to_string(),
            "v.source_version = d.source_version".to_string(),
            "((v.source_kind='note' AND n.deleted_at IS NULL AND n.searchable=1 AND n.version=v.source_version)
              OR (v.source_kind='item' AND i.deleted_at IS NULL AND i.searchable=1 AND i.version=v.source_version)
              OR (v.source_kind='attachment' AND a.deleted_at IS NULL AND a.version=v.source_version
                  AND an.deleted_at IS NULL AND an.searchable=1))"
                .to_string(),
        ];
        let mut values: Vec<rusqlite::types::Value> = vec![
            model_id.to_string().into(),
            (query_vec.len() as i64).into(),
        ];
        if let Some(kinds) = &kinds {
            let placeholders = std::iter::repeat("?")
                .take(kinds.len())
                .collect::<Vec<_>>()
                .join(",");
            conditions.push(format!("v.source_kind IN ({placeholders})"));
            for kind in kinds {
                values.push(kind.clone().into());
            }
        }
        if let Some(from) = &query.date_from {
            conditions.push(format!("{day_expr} >= ?"));
            values.push(from.clone().into());
        }
        if let Some(to) = &query.date_to {
            conditions.push(format!("{day_expr} <= ?"));
            values.push(to.clone().into());
        }
        let query_norm = l2_norm(query_vec);
        if query_norm <= 1e-12 {
            return self.search(query);
        }

        #[derive(Clone)]
        struct CandidateScore {
            source_kind: String,
            source_id: String,
            source_version: i64,
            content_hash: String,
            similarity: f32,
            start_byte: Option<i64>,
            end_byte: Option<i64>,
        }

        let mut valid_vectors = 0usize;
        let mut best_scores: HashMap<(String, String), CandidateScore> = HashMap::new();
        let mut chunked_records: std::collections::HashSet<(String, String)> =
            std::collections::HashSet::new();

        // Phase 1a：流式扫描 memory_vector_chunks，仅取元数据与 embedding BLOB，零正文读取、零 Vec<f32> 分配、零全库 SHA-256。
        let mut chunk_conditions = conditions.clone();
        chunk_conditions.push("v.strategy_version = ?".to_string());
        let mut chunk_values = values.clone();
        chunk_values.push(CHUNK_STRATEGY_VERSION.into());
        let chunk_sql = format!(
            "SELECT v.source_kind, v.source_id, d.source_version, v.content_hash, v.embedding, v.start_byte, v.end_byte
             FROM memory_vector_chunks v
             JOIN search_docs d ON d.source_kind=v.source_kind AND d.source_id=v.source_id
             LEFT JOIN notes n ON v.source_kind='note' AND n.id=v.source_id
             LEFT JOIN items i ON v.source_kind='item' AND i.id=v.source_id
             LEFT JOIN attachments a ON v.source_kind='attachment' AND a.id=v.source_id
             LEFT JOIN notes an ON an.id=a.note_id
             WHERE {}
             ORDER BY d.id, v.chunk_index",
            chunk_conditions.join(" AND ")
        );
        let _ = self.with_conn(|conn| {
            let mut stmt = conn.prepare(&chunk_sql)?;
            let mut rows = stmt.query(params_from_iter(chunk_values.iter()))?;
            while let Some(row) = rows.next()? {
                let blob = row.get_ref(4)?.as_bytes().ok();
                let Some(blob) = blob else { continue };
                let Some(similarity) = cosine_similarity_blob(query_vec, query_norm, blob) else {
                    continue;
                };
                let kind: String = row.get(0)?;
                let id: String = row.get(1)?;
                valid_vectors += 1;
                let key = (kind.clone(), id.clone());
                chunked_records.insert(key.clone());
                if similarity >= SEMANTIC_THRESHOLD {
                    let replace = best_scores
                        .get(&key)
                        .map(|existing| similarity > existing.similarity)
                        .unwrap_or(true);
                    if replace {
                        best_scores.insert(
                            key,
                            CandidateScore {
                                source_kind: kind,
                                source_id: id,
                                source_version: row.get(2)?,
                                content_hash: row.get(3)?,
                                similarity,
                                start_byte: Some(row.get(5)?),
                                end_byte: Some(row.get(6)?),
                            },
                        );
                    }
                }
            }
            Ok(())
        });

        // Phase 1b：兼容尚未完成段升级的旧单向量记录（仅扫描 strategy_version < CHUNK_STRATEGY_VERSION 或未分块记录）。
        let vec_sql = format!(
            "SELECT v.source_kind, v.source_id, d.source_version, v.content_hash, v.embedding
             FROM memory_vectors v
             JOIN search_docs d ON d.source_kind=v.source_kind AND d.source_id=v.source_id
             LEFT JOIN notes n ON v.source_kind='note' AND n.id=v.source_id
             LEFT JOIN items i ON v.source_kind='item' AND i.id=v.source_id
             LEFT JOIN attachments a ON v.source_kind='attachment' AND a.id=v.source_id
             LEFT JOIN notes an ON an.id=a.note_id
             WHERE {}
             ORDER BY d.id",
            conditions.join(" AND ")
        );
        let fallback_err = self.with_conn(|conn| {
            let mut stmt = conn.prepare(&vec_sql)?;
            let mut rows = stmt.query(params_from_iter(values.iter()))?;
            while let Some(row) = rows.next()? {
                let kind: String = row.get(0)?;
                let id: String = row.get(1)?;
                let key = (kind.clone(), id.clone());
                if chunked_records.contains(&key) {
                    continue;
                }
                let blob = row.get_ref(4)?.as_bytes().ok();
                let Some(blob) = blob else { continue };
                let Some(similarity) = cosine_similarity_blob(query_vec, query_norm, blob) else {
                    continue;
                };
                valid_vectors += 1;
                if similarity >= SEMANTIC_THRESHOLD {
                    best_scores.insert(
                        key,
                        CandidateScore {
                            source_kind: kind,
                            source_id: id,
                            source_version: row.get(2)?,
                            content_hash: row.get(3)?,
                            similarity,
                            start_byte: None,
                            end_byte: None,
                        },
                    );
                }
            }
            Ok(())
        });
        if fallback_err.is_err() && valid_vectors == 0 {
            return self.search(query);
        }
        if valid_vectors == 0 {
            return self.search(query);
        }

        // Phase 2：仅对 Top-K 语义优胜候选回表拉取标题/正文并校验 content_hash，避免全库正文加载与上万次 SHA-256。
        let limit = query.limit.clamp(1, MAX_CANDIDATES);
        let top_k = ((limit as usize) * 4).clamp(60, MAX_CANDIDATES as usize);
        let mut ranked: Vec<CandidateScore> = best_scores.into_values().collect();
        ranked.sort_by(|a, b| {
            b.similarity
                .partial_cmp(&a.similarity)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        ranked.truncate(top_k);

        let hydrate_sql = format!(
            "SELECT d.normalized,
                    CASE d.source_kind
                      WHEN 'note' THEN n.title
                      WHEN 'item' THEN i.title
                      WHEN 'attachment' THEN COALESCE(an.title,'')
                      ELSE '' END AS title,
                    {day_expr} AS day,
                    CASE d.source_kind
                      WHEN 'note' THEN CASE WHEN TRIM(n.title)='' THEN n.body ELSE n.title || char(10) || n.body END
                      WHEN 'item' THEN i.title
                      WHEN 'attachment' THEN COALESCE(a.ocr_edited, a.ocr_raw, '')
                      ELSE '' END AS chunk_text,
                    CASE d.source_kind
                      WHEN 'note' THEN n.body
                      WHEN 'item' THEN i.title
                      WHEN 'attachment' THEN COALESCE(a.ocr_edited, a.ocr_raw, '')
                      ELSE '' END AS plain_text
             FROM search_docs d
             LEFT JOIN notes n ON d.source_kind='note' AND n.id=d.source_id
             LEFT JOIN items i ON d.source_kind='item' AND i.id=d.source_id
             LEFT JOIN attachments a ON d.source_kind='attachment' AND a.id=d.source_id
             LEFT JOIN notes an ON an.id=a.note_id
             WHERE d.source_kind=?1 AND d.source_id=?2 AND d.source_version=?3"
        );
        let semantic_matches: Vec<SemanticMatch> = self.with_conn(|conn| {
            let mut stmt = conn.prepare(&hydrate_sql)?;
            let mut out = Vec::with_capacity(ranked.len());
            for cand in ranked {
                let row: Option<(String, String, Option<String>, String, String)> = stmt
                    .query_row(
                        params![cand.source_kind, cand.source_id, cand.source_version],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
                    )
                    .optional()?;
                let Some((normalized, title, day, chunk_text, plain_text)) = row else {
                    continue;
                };
                if sha256_hex(normalized.as_bytes()) != cand.content_hash {
                    continue;
                }
                if let (Some(start_byte), Some(end_byte)) = (cand.start_byte, cand.end_byte) {
                    let sb = (start_byte.max(0) as usize).min(chunk_text.len());
                    let eb = (end_byte.max(start_byte.max(0)) as usize).min(chunk_text.len());
                    let (s16, e16) = utf8_byte_range_to_utf16(&chunk_text, sb, eb);
                    out.push(SemanticMatch {
                        source_kind: cand.source_kind,
                        source_id: cand.source_id,
                        title,
                        snippet: slice_chunk_snippet(&chunk_text, sb, eb, 400),
                        date: day,
                        source_version: cand.source_version,
                        similarity: cand.similarity,
                        match_start_byte: Some(sb),
                        match_end_byte: Some(eb),
                        match_start_utf16: Some(s16),
                        match_end_utf16: Some(e16),
                    });
                } else {
                    out.push(SemanticMatch {
                        source_kind: cand.source_kind,
                        source_id: cand.source_id,
                        title,
                        snippet: snippet(&normalize_text(&plain_text), &terms, 100),
                        date: day,
                        source_version: cand.source_version,
                        similarity: cand.similarity,
                        match_start_byte: None,
                        match_end_byte: None,
                        match_start_utf16: None,
                        match_end_utf16: None,
                    });
                }
            }
            Ok(out)
        })?;

        let mut lexical_query = query.clone();
        lexical_query.limit = MAX_CANDIDATES;
        let lexical = self.search(&lexical_query)?;
        let hits = fuse_hybrid_hits(lexical.hits, semantic_matches, limit as usize);
        Ok(SearchResponse {
            query: query.text.clone(),
            normalized_terms: lexical.normalized_terms,
            hits,
            elapsed_ms: started.elapsed().as_millis() as i64,
            mode: "hybrid".to_string(),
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
