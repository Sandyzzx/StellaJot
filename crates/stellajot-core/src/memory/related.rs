//! 第三阶段（三 · 自然关联）：查看时相关记录与停笔输入轻提示。
//!
//! 设计边界：
//! - 只在用户主动查看 / 停笔且已开启被动推荐时工作，无关时安静返回空；
//! - 强制联查实时记录、版本与可搜索性，删除/不可搜索/修改后立即停止召回；
//! - 用户忽略的记录对双向生效，并持久化到会进入备份的 `memory_feedback`；
//! - 只展示原文片段与出现依据，不自动合并原件、改日期、建待办或发通知。

use std::cmp::Ordering;
use std::collections::HashSet;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::error::{ApiError, Result};
use crate::memory::hybrid::{cosine_similarity, decode_embedding};
use crate::memory::{
    MemoryService, MEMORY_ENABLED_KEY, MEMORY_INPUT_HINT_ENABLED_KEY,
    MEMORY_RECOMMEND_ENABLED_KEY,
};
use crate::storage::models::DomainEvent;
use crate::storage::{read_setting_bool, Database};
use crate::util::{char_count, normalize_text, sha256_hex};

/// 查看便签时回捞的相似度阈值：高于主动搜索（0.50），使被动推荐更克制。
pub const RELATED_THRESHOLD: f32 = 0.56;
/// 停笔输入轻提示阈值：更严格，弱草稿绝不打扰。
pub const INPUT_HINT_THRESHOLD: f32 = 0.58;

const RELATED_DEFAULT_LIMIT: i64 = 5;
const RELATED_MAX_LIMIT: i64 = 10;
const HINT_DEFAULT_LIMIT: i64 = 3;
const HINT_MAX_LIMIT: i64 = 5;
const SNIPPET_MAX_CHARS: usize = 72;
const TITLE_MAX_CHARS: usize = 40;

/// 一条相关记录（查看回捞与输入轻提示复用）。
/// 字段为 camelCase，与前端 `src/ipc/types.ts` 的 `RelatedRecord` 严格对齐。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelatedRecord {
    pub source_kind: String,
    pub source_id: String,
    /// 待办/附件所属宿主便签 ID，便于回跳原文；便签本身即自身 ID。
    pub note_id: Option<String>,
    pub title: String,
    /// 原文片段（非归一化、非大模型改写）。
    pub snippet: String,
    pub date: Option<String>,
    pub source_version: i64,
    pub similarity: f32,
    /// 出现依据：共享关键词或「语义相近」。
    pub reason: String,
}

/// 查看便签时相关记录响应；功能关闭或增强包未安装时 `enabled=false, items=[]`。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelatedRecordsResponse {
    pub enabled: bool,
    pub items: Vec<RelatedRecord>,
}

/// 实时可见且向量与当前版本/模型/内容哈希匹配的记录（供关联与聚类共用）。
#[derive(Debug, Clone)]
pub(crate) struct LiveVectorRecord {
    pub source_kind: String,
    pub source_id: String,
    pub note_id: Option<String>,
    pub raw_title: String,
    pub title: String,
    pub raw_text: String,
    pub snippet: String,
    pub normalized: String,
    pub date: Option<String>,
    pub created_at: i64,
    pub activity_at: i64,
    pub source_version: i64,
    pub status: Option<String>,
    pub item_kind: Option<String>,
    pub pinned_to_library: bool,
    pub vector: Vec<f32>,
}

struct RawLiveRow {
    source_kind: String,
    source_id: String,
    normalized: String,
    source_version: i64,
    embedding: Vec<u8>,
    content_hash: String,
    activity_at: i64,
    raw_title: String,
    raw_text: String,
    day: Option<String>,
    created_at: i64,
    note_id: Option<String>,
    status: Option<String>,
    item_kind: Option<String>,
    host_title: String,
    host_body: String,
    pinned_to_library: bool,
}

/// 向量候选池的统一实时校验：模型、维度、版本、可搜索性与宿主便签可见性。
const LIVE_VECTOR_SELECT: &str = "
SELECT v.source_kind, v.source_id, d.normalized, v.source_version,
       v.embedding, v.content_hash,
       CASE v.source_kind
         WHEN 'note' THEN n.updated_at
         WHEN 'item' THEN i.updated_at
         WHEN 'attachment' THEN COALESCE(an.updated_at, a.created_at)
         ELSE v.updated_at
       END AS activity_at,
       CASE v.source_kind
         WHEN 'note' THEN n.title
         WHEN 'item' THEN i.title
         WHEN 'attachment' THEN COALESCE(an.title, '')
         ELSE ''
       END AS raw_title,
       CASE v.source_kind
         WHEN 'note' THEN n.body
         WHEN 'item' THEN i.title
         WHEN 'attachment' THEN COALESCE(a.ocr_edited, a.ocr_raw, '')
         ELSE ''
       END AS raw_text,
       CASE v.source_kind
         WHEN 'note' THEN n.day
         WHEN 'item' THEN COALESCE(i.plan_day, i.due_day)
         WHEN 'attachment' THEN an.day
       END AS day,
       CASE v.source_kind
         WHEN 'note' THEN n.created_at
         WHEN 'item' THEN i.created_at
         WHEN 'attachment' THEN a.created_at
         ELSE 0
       END AS created_at,
       CASE v.source_kind
         WHEN 'note' THEN n.id
         WHEN 'item' THEN i.note_id
         WHEN 'attachment' THEN a.note_id
       END AS note_id,
       CASE v.source_kind WHEN 'item' THEN i.status ELSE NULL END AS status,
       CASE v.source_kind WHEN 'item' THEN i.kind ELSE NULL END AS item_kind,
       CASE v.source_kind WHEN 'attachment' THEN COALESCE(an.title, '') ELSE '' END AS host_title,
       CASE v.source_kind WHEN 'attachment' THEN COALESCE(an.body, '') ELSE '' END AS host_body,
       CASE v.source_kind
         WHEN 'note' THEN COALESCE(n.pinned_to_library, 0)
         WHEN 'attachment' THEN COALESCE(an.pinned_to_library, 0)
         WHEN 'item' THEN COALESCE(inote.pinned_to_library, 0)
         ELSE 0
       END AS pinned_to_library
FROM memory_vectors v
JOIN search_docs d ON d.source_kind = v.source_kind AND d.source_id = v.source_id
LEFT JOIN notes n ON v.source_kind = 'note' AND n.id = v.source_id
LEFT JOIN items i ON v.source_kind = 'item' AND i.id = v.source_id
LEFT JOIN notes inote ON v.source_kind = 'item' AND inote.id = i.note_id
LEFT JOIN attachments a ON v.source_kind = 'attachment' AND a.id = v.source_id
LEFT JOIN notes an ON an.id = a.note_id
WHERE v.model_id = ?1 AND v.dim = ?2
  AND v.source_version = d.source_version
  AND (
    (v.source_kind = 'note' AND n.deleted_at IS NULL AND n.searchable = 1 AND n.version = v.source_version)
    OR (v.source_kind = 'item' AND i.deleted_at IS NULL AND i.searchable = 1 AND i.version = v.source_version)
    OR (v.source_kind = 'attachment' AND a.deleted_at IS NULL AND a.version = v.source_version
        AND an.deleted_at IS NULL AND an.searchable = 1)
  )";

fn raw_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RawLiveRow> {
    Ok(RawLiveRow {
        source_kind: row.get(0)?,
        source_id: row.get(1)?,
        normalized: row.get(2)?,
        source_version: row.get(3)?,
        embedding: row.get(4)?,
        content_hash: row.get(5)?,
        activity_at: row.get::<_, Option<i64>>(6)?.unwrap_or(0),
        raw_title: row.get::<_, Option<String>>(7)?.unwrap_or_default(),
        raw_text: row.get::<_, Option<String>>(8)?.unwrap_or_default(),
        day: row.get(9)?,
        created_at: row.get::<_, Option<i64>>(10)?.unwrap_or(0),
        note_id: row.get(11)?,
        status: row.get(12)?,
        item_kind: row.get(13)?,
        host_title: row.get::<_, Option<String>>(14)?.unwrap_or_default(),
        host_body: row.get::<_, Option<String>>(15)?.unwrap_or_default(),
        pinned_to_library: row.get::<_, Option<i64>>(16)?.unwrap_or(0) != 0,
    })
}

pub(crate) fn first_line(text: &str) -> String {
    text.lines()
        .map(|line| line.split_whitespace().collect::<Vec<_>>().join(" "))
        .find(|line| !line.is_empty())
        .unwrap_or_default()
}

pub(crate) fn truncate_chars(text: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    if char_count(text) <= max_chars {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

fn snippet_text(text: &str, max_chars: usize) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = collapsed.trim();
    if trimmed.is_empty() {
        String::new()
    } else {
        truncate_chars(trimmed, max_chars)
    }
}

fn validated_record(raw: RawLiveRow, dim: usize) -> Result<Option<LiveVectorRecord>> {
    if dim == 0 || sha256_hex(raw.normalized.as_bytes()) != raw.content_hash {
        return Ok(None);
    }
    let Some(vector) = decode_embedding(&raw.embedding, dim) else {
        return Ok(None);
    };
    let raw_title = raw.raw_title.trim();
    let title_source = match raw.source_kind.as_str() {
        "note" => {
            if !raw_title.is_empty() {
                raw_title.to_string()
            } else {
                first_line(&raw.raw_text)
            }
        }
        "item" => {
            if !raw_title.is_empty() {
                raw_title.to_string()
            } else {
                first_line(&raw.raw_text)
            }
        }
        "attachment" => {
            if !raw_title.is_empty() {
                raw_title.to_string()
            } else {
                let host = first_line(&raw.host_body);
                if !host.is_empty() {
                    host
                } else {
                    first_line(&raw.raw_text)
                }
            }
        }
        _ => raw_title.to_string(),
    };
    let fallback_title = match raw.source_kind.as_str() {
        "item" => "待办".to_string(),
        "attachment" => "截图附件".to_string(),
        _ => "空白便签".to_string(),
    };
    let title = if title_source.trim().is_empty() {
        fallback_title
    } else {
        truncate_chars(title_source.trim(), TITLE_MAX_CHARS)
    };
    let raw_text = if !raw.raw_text.trim().is_empty() {
        raw.raw_text.clone()
    } else if !raw.host_title.trim().is_empty() {
        raw.host_title.clone()
    } else {
        raw.normalized.clone()
    };
    let mut snippet = snippet_text(&raw_text, SNIPPET_MAX_CHARS);
    if snippet.is_empty() {
        snippet = title.clone();
    }
    Ok(Some(LiveVectorRecord {
        source_kind: raw.source_kind,
        source_id: raw.source_id,
        note_id: raw.note_id,
        raw_title: raw.raw_title,
        title,
        raw_text,
        snippet,
        normalized: raw.normalized,
        date: raw.day,
        created_at: raw.created_at,
        activity_at: raw.activity_at,
        source_version: raw.source_version,
        status: raw.status,
        item_kind: raw.item_kind,
        pinned_to_library: raw.pinned_to_library,
        vector,
    }))
}

pub(crate) fn load_live_vector_records(
    conn: &Connection,
    model_id: &str,
    dim: usize,
    order_by: &str,
    limit: Option<i64>,
) -> Result<Vec<LiveVectorRecord>> {
    let limit_sql = limit
        .map(|value| format!(" LIMIT {}", value.clamp(1, 10_000)))
        .unwrap_or_default();
    let sql = format!("{LIVE_VECTOR_SELECT} ORDER BY {order_by}{limit_sql}");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![model_id, dim as i64], raw_from_row)?;
    let mut out = Vec::new();
    for row in rows {
        let raw = row?;
        if let Some(record) = validated_record(raw, dim)? {
            out.push(record);
        }
    }
    Ok(out)
}

pub(crate) fn load_source_record(
    conn: &Connection,
    model_id: &str,
    dim: usize,
    source_kind: &str,
    source_id: &str,
) -> Result<Option<LiveVectorRecord>> {
    let sql = format!(
        "{LIVE_VECTOR_SELECT} AND v.source_kind = ?3 AND v.source_id = ?4 LIMIT 1"
    );
    let raw: Option<RawLiveRow> = conn
        .query_row(
            &sql,
            params![model_id, dim as i64, source_kind, source_id],
            raw_from_row,
        )
        .optional()?;
    match raw {
        Some(raw) => validated_record(raw, dim),
        None => Ok(None),
    }
}

pub(crate) type RecordKey = (String, String);
pub(crate) type PairKey = (RecordKey, RecordKey);

pub(crate) fn canonical_pair(left: RecordKey, right: RecordKey) -> PairKey {
    if left <= right {
        (left, right)
    } else {
        (right, left)
    }
}

pub(crate) fn load_dismissed_pairs(conn: &Connection) -> Result<HashSet<PairKey>> {
    let mut stmt = conn.prepare(
        "SELECT source_kind, source_id, target_kind, target_id
         FROM memory_feedback WHERE relation = 'dismissed'",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
        ))
    })?;
    let mut pairs = HashSet::new();
    for row in rows {
        let (source_kind, source_id, target_kind, target_id) = row?;
        pairs.insert(canonical_pair(
            (source_kind, source_id),
            (target_kind, target_id),
        ));
    }
    Ok(pairs)
}

pub(crate) fn is_pair_dismissed(
    dismissed: &HashSet<PairKey>,
    left: &RecordKey,
    right: &RecordKey,
) -> bool {
    dismissed.contains(&canonical_pair(left.clone(), right.clone()))
}

fn valid_kind(kind: &str) -> bool {
    matches!(kind, "note" | "item" | "attachment")
}

fn validate_kind(kind: &str) -> Result<()> {
    if valid_kind(kind) {
        Ok(())
    } else {
        Err(ApiError::validation(format!("未知关联记录类型：{kind}")))
    }
}

pub(crate) fn read_memory_switches(db: &Database) -> Result<(bool, bool, bool)> {
    db.with_conn(|conn| {
        let enabled = read_setting_bool(conn, MEMORY_ENABLED_KEY, false)?;
        let recommend = read_setting_bool(conn, MEMORY_RECOMMEND_ENABLED_KEY, true)?;
        let input_hint = read_setting_bool(conn, MEMORY_INPUT_HINT_ENABLED_KEY, false)?;
        Ok((enabled, recommend, input_hint))
    })
}

fn date_desc_cmp(left: &Option<String>, right: &Option<String>) -> Ordering {
    match (left, right) {
        (Some(left), Some(right)) => right.cmp(left),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => Ordering::Equal,
    }
}

fn sort_related(items: &mut [RelatedRecord]) {
    items.sort_by(|a, b| {
        b.similarity
            .partial_cmp(&a.similarity)
            .unwrap_or(Ordering::Equal)
            .then_with(|| date_desc_cmp(&a.date, &b.date))
            .then_with(|| a.source_kind.cmp(&b.source_kind))
            .then_with(|| a.source_id.cmp(&b.source_id))
    });
}

/// 最长公共连续关键词（仅字母/数字/汉字，忽略空白与标点），用于解释出现依据。
fn longest_common_term(left: &str, right: &str) -> Option<String> {
    let left_all: Vec<char> = left.chars().collect();
    let right_all: Vec<char> = right.chars().collect();
    let left: &[char] = &left_all[..left_all.len().min(400)];
    let right: &[char] = &right_all[..right_all.len().min(400)];
    if left.is_empty() || right.is_empty() {
        return None;
    }
    let mut previous = vec![0usize; right.len() + 1];
    let mut best_len = 0usize;
    let mut best_end = 0usize;
    for (i, left_char) in left.iter().enumerate() {
        let mut current = vec![0usize; right.len() + 1];
        for (j, right_char) in right.iter().enumerate() {
            if left_char == right_char && left_char.is_alphanumeric() {
                current[j + 1] = previous[j] + 1;
                if current[j + 1] > best_len {
                    best_len = current[j + 1];
                    best_end = i + 1;
                }
            }
        }
        previous = current;
    }
    if best_len < 2 {
        return None;
    }
    let term: String = left[best_end - best_len..best_end].iter().collect();
    if char_count(&term) > 12 {
        Some(term.chars().take(12).collect())
    } else {
        Some(term)
    }
}

pub(crate) fn related_reason(source_normalized: &str, candidate_normalized: &str) -> String {
    match longest_common_term(source_normalized, candidate_normalized) {
        Some(term) => format!("共享关键词「{term}」"),
        None => "语义相近".to_string(),
    }
}

fn build_related_record(candidate: &LiveVectorRecord, similarity: f32, reason: String) -> RelatedRecord {
    RelatedRecord {
        source_kind: candidate.source_kind.clone(),
        source_id: candidate.source_id.clone(),
        note_id: candidate.note_id.clone(),
        title: candidate.title.clone(),
        snippet: candidate.snippet.clone(),
        date: candidate.date.clone(),
        source_version: candidate.source_version,
        similarity,
        reason,
    }
}

/// 查看便签时回捞相关记录。
///
/// 功能关闭（`memory.enabled` 或 `memory.recommend_enabled` 为 false）或增强包未安装时
/// 立即返回 `enabled=false, items=[]`，不报错也不触发模型推理。
pub fn get_related_records(
    db: &Database,
    memory: &MemoryService,
    source_kind: &str,
    source_id: &str,
    limit: Option<i64>,
) -> Result<RelatedRecordsResponse> {
    let empty = |enabled: bool| RelatedRecordsResponse {
        enabled,
        items: Vec::new(),
    };
    if !memory.pack_installed() {
        return Ok(empty(false));
    }
    let (memory_enabled, recommend_enabled, _) = read_memory_switches(db)?;
    if !memory_enabled || !recommend_enabled {
        return Ok(empty(false));
    }
    let source_kind = source_kind.trim();
    let source_id = source_id.trim();
    if !valid_kind(source_kind) || source_id.is_empty() {
        return Ok(empty(true));
    }
    let (model_id, dim) = memory.model_identity(db)?;
    if dim == 0 {
        return Ok(empty(true));
    }
    let limit = limit
        .unwrap_or(RELATED_DEFAULT_LIMIT)
        .clamp(1, RELATED_MAX_LIMIT) as usize;
    let (source, candidates, dismissed) = db.with_conn(|conn| {
        let Some(source) = load_source_record(conn, &model_id, dim, source_kind, source_id)? else {
            return Ok((None, Vec::new(), HashSet::new()));
        };
        let candidates = load_live_vector_records(conn, &model_id, dim, "d.id", None)?;
        let dismissed = load_dismissed_pairs(conn)?;
        Ok((Some(source), candidates, dismissed))
    })?;
    let Some(source) = source else {
        return Ok(empty(true));
    };
    let source_key: RecordKey = (source.source_kind.clone(), source.source_id.clone());
    let mut items = Vec::new();
    for candidate in candidates {
        let candidate_key: RecordKey = (candidate.source_kind.clone(), candidate.source_id.clone());
        if candidate_key == source_key {
            continue;
        }
        // 查看便签时，不把该便签自身的附件或派生待办重复推荐给自己。
        if source.source_kind == "note"
            && candidate.note_id.as_deref() == Some(source.source_id.as_str())
        {
            continue;
        }
        if is_pair_dismissed(&dismissed, &source_key, &candidate_key) {
            continue;
        }
        let Some(similarity) = cosine_similarity(&source.vector, &candidate.vector) else {
            continue;
        };
        if similarity < RELATED_THRESHOLD {
            continue;
        }
        let reason = related_reason(&source.normalized, &candidate.normalized);
        items.push(build_related_record(&candidate, similarity, reason));
    }
    sort_related(&mut items);
    items.truncate(limit);
    Ok(RelatedRecordsResponse {
        enabled: true,
        items,
    })
}

/// 停笔输入轻提示：仅在启用被动推荐与轻提示试用开关、且正文去空白不少于 4 字时执行。
/// 本地编码失败静默返回空，不影响输入、草稿与保存。
pub fn get_input_related_hints(
    db: &Database,
    memory: &MemoryService,
    text: &str,
    exclude_note_id: Option<&str>,
    limit: Option<i64>,
) -> Result<Vec<RelatedRecord>> {
    let trimmed = text.trim();
    if char_count(trimmed) < 4 || !memory.pack_installed() {
        return Ok(Vec::new());
    }
    let (memory_enabled, recommend_enabled, input_hint_enabled) = read_memory_switches(db)?;
    if !memory_enabled || !recommend_enabled || !input_hint_enabled {
        return Ok(Vec::new());
    }
    let Some((query_vec, model_id)) = memory.embed_query_for_search(db, text) else {
        return Ok(Vec::new());
    };
    if query_vec.is_empty() {
        return Ok(Vec::new());
    }
    let dim = query_vec.len();
    let candidates = match db.with_conn(|conn| {
        load_live_vector_records(conn, &model_id, dim, "d.id", None)
    }) {
        Ok(records) => records,
        Err(_) => return Ok(Vec::new()),
    };
    let limit = limit
        .unwrap_or(HINT_DEFAULT_LIMIT)
        .clamp(1, HINT_MAX_LIMIT) as usize;
    let exclude_note_id = exclude_note_id.map(str::trim).filter(|value| !value.is_empty());
    let query_normalized = normalize_text(text);
    let mut items = Vec::new();
    for candidate in candidates {
        if let Some(exclude_id) = exclude_note_id {
            if candidate.source_kind == "note" && candidate.source_id == exclude_id {
                continue;
            }
            if candidate.note_id.as_deref() == Some(exclude_id) {
                continue;
            }
        }
        let Some(similarity) = cosine_similarity(&query_vec, &candidate.vector) else {
            continue;
        };
        if similarity < INPUT_HINT_THRESHOLD {
            continue;
        }
        let reason = related_reason(&query_normalized, &candidate.normalized);
        items.push(build_related_record(&candidate, similarity, reason));
    }
    sort_related(&mut items);
    items.truncate(limit);
    Ok(items)
}

/// 用户忽略一条错误关联：写入 `memory_feedback(relation='dismissed')`，幂等且双向生效。
pub fn dismiss_related_record(
    db: &Database,
    operation_id: &str,
    source_kind: &str,
    source_id: &str,
    target_kind: &str,
    target_id: &str,
) -> Result<bool> {
    validate_kind(source_kind)?;
    validate_kind(target_kind)?;
    let source_id = source_id.trim();
    let target_id = target_id.trim();
    if source_id.is_empty() || target_id.is_empty() {
        return Err(ApiError::validation("关联记录 ID 不能为空"));
    }
    let source_kind = source_kind.to_string();
    let source_id = source_id.to_string();
    let target_kind = target_kind.to_string();
    let target_id = target_id.to_string();
    db.execute_idempotent::<bool, _>(operation_id, "user", move |tx, _op, _batch| {
        let now = crate::util::now_ms();
        tx.execute(
            "INSERT INTO memory_feedback(source_kind, source_id, target_kind, target_id, relation, created_at, updated_at)
             VALUES(?1, ?2, ?3, ?4, 'dismissed', ?5, ?5)
             ON CONFLICT(source_kind, source_id, target_kind, target_id) DO UPDATE SET
               relation = 'dismissed',
               updated_at = excluded.updated_at",
            params![source_kind, source_id, target_kind, target_id, now],
        )?;
        let events: Vec<DomainEvent> = Vec::new();
        Ok((true, events))
    })
}

/// 撤销忽略：移除对应的 `dismissed` 记录对（含反向），用户主动纠正后恢复推荐。
pub fn restore_related_record(
    db: &Database,
    operation_id: &str,
    source_kind: &str,
    source_id: &str,
    target_kind: &str,
    target_id: &str,
) -> Result<bool> {
    validate_kind(source_kind)?;
    validate_kind(target_kind)?;
    let source_id = source_id.trim();
    let target_id = target_id.trim();
    if source_id.is_empty() || target_id.is_empty() {
        return Err(ApiError::validation("关联记录 ID 不能为空"));
    }
    let source_kind = source_kind.to_string();
    let source_id = source_id.to_string();
    let target_kind = target_kind.to_string();
    let target_id = target_id.to_string();
    db.execute_idempotent::<bool, _>(operation_id, "user", move |tx, _op, _batch| {
        let deleted = tx.execute(
            "DELETE FROM memory_feedback
             WHERE relation = 'dismissed'
               AND (
                 (source_kind = ?1 AND source_id = ?2 AND target_kind = ?3 AND target_id = ?4)
                 OR (source_kind = ?3 AND source_id = ?4 AND target_kind = ?1 AND target_id = ?2)
               )",
            params![source_kind, source_id, target_kind, target_id],
        )?;
        let events: Vec<DomainEvent> = Vec::new();
        Ok((deleted > 0, events))
    })
}
