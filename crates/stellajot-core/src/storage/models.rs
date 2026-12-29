use rusqlite::types::{FromSql, FromSqlError, FromSqlResult, ToSql, ToSqlOutput, ValueRef};
use rusqlite::Row;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::schedule::repeat::RepeatRule;

use crate::util::DEFAULT_TZ;

fn default_true() -> bool {
    true
}

fn default_color() -> String {
    "none".to_string()
}

fn default_tz() -> String {
    DEFAULT_TZ.to_string()
}

fn default_limit() -> i64 {
    50
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ItemKind {
    Todo,
    Event,
}

impl ItemKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Todo => "todo",
            Self::Event => "event",
        }
    }
}

impl FromSql for ItemKind {
    fn column_result(value: ValueRef<'_>) -> FromSqlResult<Self> {
        match value.as_str()? {
            "todo" => Ok(Self::Todo),
            "event" => Ok(Self::Event),
            other => Err(FromSqlError::Other(Box::new(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("未知待办类型：{other}"),
            )))),
        }
    }
}

impl ToSql for ItemKind {
    fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
        Ok(ToSqlOutput::from(self.as_str()))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ItemStatus {
    Open,
    Done,
    Archived,
}

impl ItemStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Done => "done",
            Self::Archived => "archived",
        }
    }
}

impl FromSql for ItemStatus {
    fn column_result(value: ValueRef<'_>) -> FromSqlResult<Self> {
        match value.as_str()? {
            "open" => Ok(Self::Open),
            "done" => Ok(Self::Done),
            "archived" => Ok(Self::Archived),
            other => Err(FromSqlError::Other(Box::new(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("未知待办状态：{other}"),
            )))),
        }
    }
}

impl ToSql for ItemStatus {
    fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
        Ok(ToSqlOutput::from(self.as_str()))
    }
}

/// 规范化结构化标签：去首尾空白与前导 `#`、长度限制 1..=24 字符、排除纯 3/6/8 位十六进制色值、按出现序去重且最多 16 个。
pub fn normalize_tags(raw: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for item in raw {
        let cleaned = item.trim().trim_start_matches('#').trim();
        let char_len = cleaned.chars().count();
        if char_len == 0 || char_len > 24 {
            continue;
        }
        if cleaned.chars().any(char::is_whitespace) {
            continue;
        }
        // 排除 CSS 十六进制色值（#fff / #5B62F6 / #5B62F6FF）避免误收为标签。
        if matches!(char_len, 3 | 6 | 8) && cleaned.chars().all(|c| c.is_ascii_hexdigit()) {
            continue;
        }
        let lower = cleaned.to_lowercase();
        if seen.insert(lower) {
            out.push(cleaned.to_string());
            if out.len() >= 16 {
                break;
            }
        }
    }
    out
}

pub fn parse_tags_json(raw: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(raw)
        .map(|list| normalize_tags(&list))
        .unwrap_or_default()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TagSummary {
    pub tag: String,
    pub count: i64,
    pub latest_updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TagBatchResult {
    pub updated_notes: i64,
    pub affected_tags: Vec<String>,
}

/// 笔记底部的来源便签条目（单向快照来源追溯，不含已删除记录）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NoteSourceRef {
    pub id: String,
    pub title: String,
    pub snippet: String,
    pub day: Option<String>,
    pub pinned_to_library: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub linked_at: i64,
}

/// 便签与派生正式笔记之间的轻量来源关联（供便签底部展示 `↗ 已整理至《...》`）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NoteSourceLink {
    pub note_id: String,
    pub note_title: String,
    pub source_note_id: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    #[serde(default)]
    pub completed_at: Option<i64>,
    #[serde(default)]
    pub legacy_resident: bool,
    #[serde(default)]
    pub legacy_resident_at: Option<i64>,
    #[serde(default)]
    pub legacy_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover_id: Option<String>,
    #[serde(default)]
    pub pinned_to_library: bool,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sort_order: Option<f64>,
    pub id: String,
    pub title: String,
    pub body: String,
    pub day: Option<String>,
    pub color: String,
    pub local_only: bool,
    pub searchable: bool,
    pub version: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
}

pub const NOTE_COLS: &str =
    "id,title,body,day,color,local_only,searchable,version,created_at,updated_at,deleted_at,completed_at,legacy_resident,legacy_resident_at,legacy_title,
     (SELECT a.id FROM attachments a WHERE a.note_id=notes.id AND a.deleted_at IS NULL ORDER BY a.created_at,a.id LIMIT 1) AS cover_id,
     pinned_to_library,tags_json,sort_order";

pub fn note_from_row(row: &Row<'_>) -> rusqlite::Result<Note> {
    let tags_raw: String = row.get::<_, Option<String>>(17)?.unwrap_or_else(|| "[]".to_string());
    Ok(Note {
        completed_at: row.get(11)?,
        legacy_resident: row.get::<_, i64>(12)? != 0,
        legacy_resident_at: row.get(13)?,
        legacy_title: row.get(14)?,
        cover_id: row.get(15)?,
        pinned_to_library: row.get::<_, Option<i64>>(16)?.unwrap_or(0) != 0,
        tags: parse_tags_json(&tags_raw),
        sort_order: row.get(18)?,
        id: row.get(0)?,
        title: row.get(1)?,
        body: row.get(2)?,
        day: row.get(3)?,
        color: row.get(4)?,
        local_only: row.get::<_, i64>(5)? != 0,
        searchable: row.get::<_, i64>(6)? != 0,
        version: row.get(7)?,
        created_at: row.get(8)?,
        updated_at: row.get(9)?,
        deleted_at: row.get(10)?,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub id: String,
    pub note_id: Option<String>,
    pub kind: ItemKind,
    pub title: String,
    pub original_day: Option<String>,
    pub plan_day: Option<String>,
    pub starts_at: Option<i64>,
    pub ends_at: Option<i64>,
    pub due_day: Option<String>,
    pub due_at: Option<i64>,
    pub remind_at: Option<i64>,
    pub remind_offset_min: Option<i64>,
    pub tz: String,
    pub status: ItemStatus,
    pub completed_at: Option<i64>,
    pub manual_defers: i64,
    pub series_id: Option<String>,
    pub occurrence_key: Option<String>,
    #[serde(default)]
    pub repeat_rule: Option<RepeatRule>,
    #[serde(default)]
    pub previous_missed: bool,
    #[serde(default)]
    pub urgent: bool,
    pub local_only: bool,
    pub searchable: bool,
    pub version: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
}

pub const ITEM_COLS: &str = "id,note_id,kind,title,original_day,plan_day,starts_at,ends_at,due_day,due_at,remind_at,remind_offset_min,tz,status,completed_at,manual_defers,series_id,occurrence_key,local_only,searchable,version,created_at,updated_at,deleted_at,repeat_rule,previous_missed,urgent";

pub fn item_from_row(row: &Row<'_>) -> rusqlite::Result<Item> {
    let raw_repeat: Option<String> = row.get(24)?;
    let repeat_rule = match raw_repeat {
        Some(text) if !text.trim().is_empty() => serde_json::from_str(&text).ok(),
        _ => None,
    };
    Ok(Item {
        id: row.get(0)?,
        note_id: row.get(1)?,
        kind: row.get(2)?,
        title: row.get(3)?,
        original_day: row.get(4)?,
        plan_day: row.get(5)?,
        starts_at: row.get(6)?,
        ends_at: row.get(7)?,
        due_day: row.get(8)?,
        due_at: row.get(9)?,
        remind_at: row.get(10)?,
        remind_offset_min: row.get(11)?,
        tz: row.get(12)?,
        status: row.get(13)?,
        completed_at: row.get(14)?,
        manual_defers: row.get(15)?,
        series_id: row.get(16)?,
        occurrence_key: row.get(17)?,
        repeat_rule,
        previous_missed: row.get::<_, i64>(25).unwrap_or(0) != 0,
        urgent: row.get::<_, i64>(26).unwrap_or(0) != 0,
        local_only: row.get::<_, i64>(18)? != 0,
        searchable: row.get::<_, i64>(19)? != 0,
        version: row.get(20)?,
        created_at: row.get(21)?,
        updated_at: row.get(22)?,
        deleted_at: row.get(23)?,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    pub id: String,
    pub owner_key: String,
    pub body: String,
    pub context_json: String,
    pub local_only: bool,
    pub version: i64,
    pub updated_at: i64,
}

pub const DRAFT_COLS: &str = "id,owner_key,body,context_json,local_only,version,updated_at";

pub fn draft_from_row(row: &Row<'_>) -> rusqlite::Result<Draft> {
    Ok(Draft {
        id: row.get(0)?,
        owner_key: row.get(1)?,
        body: row.get(2)?,
        context_json: row.get(3)?,
        local_only: row.get::<_, i64>(4)? != 0,
        version: row.get(5)?,
        updated_at: row.get(6)?,
    })
}

fn default_media_kind() -> String {
    "image".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    pub id: String,
    pub note_id: Option<String>,
    pub draft_id: Option<String>,
    pub rel_path: String,
    pub digest: String,
    pub ocr_status: String,
    pub ocr_raw: Option<String>,
    pub ocr_edited: Option<String>,
    pub lines_json: Option<String>,
    pub model_version: Option<String>,
    pub version: i64,
    pub created_at: i64,
    pub deleted_at: Option<i64>,
    #[serde(default)]
    pub annotated_rel_path: Option<String>,
    #[serde(default)]
    pub annotations_json: Option<String>,
    #[serde(default)]
    pub annotation_digest: Option<String>,
    #[serde(default)]
    pub ocr_external_blocked: bool,
    #[serde(default = "default_media_kind")]
    pub media_kind: String,
    #[serde(default)]
    pub duration_ms: Option<i64>,
}

pub const ATTACHMENT_COLS: &str = "id,note_id,draft_id,rel_path,digest,ocr_status,ocr_raw,ocr_edited,lines_json,model_version,version,created_at,deleted_at,annotated_rel_path,annotations_json,annotation_digest,ocr_external_blocked,media_kind,duration_ms";

pub fn attachment_from_row(row: &Row<'_>) -> rusqlite::Result<Attachment> {
    Ok(Attachment {
        id: row.get(0)?,
        note_id: row.get(1)?,
        draft_id: row.get(2)?,
        rel_path: row.get(3)?,
        digest: row.get(4)?,
        ocr_status: row.get(5)?,
        ocr_raw: row.get(6)?,
        ocr_edited: row.get(7)?,
        lines_json: row.get(8)?,
        model_version: row.get(9)?,
        version: row.get(10)?,
        created_at: row.get(11)?,
        deleted_at: row.get(12)?,
        annotated_rel_path: row.get(13)?,
        annotations_json: row.get(14)?,
        annotation_digest: row.get(15)?,
        ocr_external_blocked: row.get::<_, i64>(16)? != 0,
        media_kind: row.get(17)?,
        duration_ms: row.get(18)?,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub id: String,
    pub kind: String,
    pub trigger_kind: String,
    pub scope_json: String,
    pub policy_version: i64,
    pub dedup_key: String,
    pub state: String,
    pub attempts: i64,
    pub error_code: Option<String>,
    pub updated_at: i64,
}

pub const JOB_COLS: &str =
    "id,kind,trigger_kind,scope_json,policy_version,dedup_key,state,attempts,error_code,updated_at";

pub fn job_from_row(row: &Row<'_>) -> rusqlite::Result<Job> {
    Ok(Job {
        id: row.get(0)?,
        kind: row.get(1)?,
        trigger_kind: row.get(2)?,
        scope_json: row.get(3)?,
        policy_version: row.get(4)?,
        dedup_key: row.get(5)?,
        state: row.get(6)?,
        attempts: row.get(7)?,
        error_code: row.get(8)?,
        updated_at: row.get(9)?,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Proposal {
    pub id: String,
    pub kind: String,
    pub target_kind: String,
    pub target_id: String,
    pub base_version: i64,
    pub anchor_json: Option<String>,
    pub sources_json: String,
    pub patch_json: String,
    pub reason: Option<String>,
    pub status: String,
    pub created_at: i64,
    pub expires_at: Option<i64>,
}

pub const PROPOSAL_COLS: &str = "id,kind,target_kind,target_id,base_version,anchor_json,sources_json,patch_json,reason,status,created_at,expires_at";

pub fn proposal_from_row(row: &Row<'_>) -> rusqlite::Result<Proposal> {
    Ok(Proposal {
        id: row.get(0)?,
        kind: row.get(1)?,
        target_kind: row.get(2)?,
        target_id: row.get(3)?,
        base_version: row.get(4)?,
        anchor_json: row.get(5)?,
        sources_json: row.get(6)?,
        patch_json: row.get(7)?,
        reason: row.get(8)?,
        status: row.get(9)?,
        created_at: row.get(10)?,
        expires_at: row.get(11)?,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub operation_id: String,
    pub batch_id: String,
    pub actor: String,
    pub target_kind: String,
    pub target_id: String,
    pub before_version: Option<i64>,
    pub after_version: Option<i64>,
    pub delta_json: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalContentRevision {
    pub db_generation: u64,
    pub revision: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SettingEntry {
    pub key: String,
    pub value_json: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateNoteInput {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub day: Option<String>,
    #[serde(default = "default_color")]
    pub color: String,
    #[serde(default)]
    pub local_only: bool,
    #[serde(default = "default_true")]
    pub searchable: bool,
    #[serde(default)]
    pub pinned_to_library: bool,
    #[serde(default)]
    pub tags: Vec<String>,
}

impl Default for CreateNoteInput {
    fn default() -> Self {
        Self {
            title: String::new(),
            body: String::new(),
            day: None,
            color: default_color(),
            local_only: false,
            searchable: true,
            pinned_to_library: false,
            tags: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotePatch {
    #[serde(default)]
    pub done: Option<bool>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub day: Option<String>,
    #[serde(default)]
    pub clear_day: bool,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub local_only: Option<bool>,
    #[serde(default)]
    pub searchable: Option<bool>,
    #[serde(default)]
    pub pinned_to_library: Option<bool>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateItemInput {
    #[serde(default)]
    pub note_id: Option<String>,
    pub kind: ItemKind,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub original_day: Option<String>,
    #[serde(default)]
    pub plan_day: Option<String>,
    #[serde(default)]
    pub starts_at: Option<i64>,
    #[serde(default)]
    pub ends_at: Option<i64>,
    #[serde(default)]
    pub due_day: Option<String>,
    #[serde(default)]
    pub due_at: Option<i64>,
    #[serde(default)]
    pub remind_at: Option<i64>,
    #[serde(default)]
    pub remind_offset_min: Option<i64>,
    #[serde(default)]
    pub repeat_rule: Option<RepeatRule>,
    #[serde(default)]
    pub urgent: bool,
    #[serde(default = "default_tz")]
    pub tz: String,
    #[serde(default)]
    pub local_only: bool,
    #[serde(default = "default_true")]
    pub searchable: bool,
}

impl Default for CreateItemInput {
    fn default() -> Self {
        Self {
            note_id: None,
            kind: ItemKind::Todo,
            title: String::new(),
            original_day: None,
            plan_day: None,
            starts_at: None,
            ends_at: None,
            due_day: None,
            due_at: None,
            remind_at: None,
            remind_offset_min: None,
            repeat_rule: None,
            urgent: false,
            tz: default_tz(),
            local_only: false,
            searchable: true,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemPatch {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub plan_day: Option<String>,
    #[serde(default)]
    pub starts_at: Option<i64>,
    #[serde(default)]
    pub ends_at: Option<i64>,
    #[serde(default)]
    pub due_day: Option<String>,
    #[serde(default)]
    pub due_at: Option<i64>,
    #[serde(default)]
    pub remind_at: Option<i64>,
    #[serde(default)]
    pub clear_remind_at: bool,
    #[serde(default)]
    pub remind_offset_min: Option<i64>,
    #[serde(default)]
    pub clear_remind_offset: bool,
    #[serde(default)]
    pub repeat_rule: Option<RepeatRule>,
    #[serde(default)]
    pub clear_repeat: bool,
    #[serde(default)]
    pub urgent: Option<bool>,
    #[serde(default)]
    pub status: Option<ItemStatus>,
    #[serde(default)]
    pub local_only: Option<bool>,
    #[serde(default)]
    pub searchable: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RecurringSeriesPreview {
    pub series_id: String,
    pub active_count: i64,
    pub history_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RecurringDeleteResult {
    pub deleted_count: i64,
    pub next_item: Option<Item>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemFilter {
    #[serde(default)]
    pub note_id: Option<String>,
    #[serde(default)]
    pub status: Option<ItemStatus>,
    #[serde(default)]
    pub kind: Option<ItemKind>,
    #[serde(default)]
    pub plan_day: Option<String>,
    #[serde(default)]
    pub due_day: Option<String>,
    #[serde(default)]
    pub include_deleted: bool,
    #[serde(default = "default_limit")]
    pub limit: i64,
    #[serde(default)]
    pub offset: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveDraftInput {
    pub owner_key: String,
    #[serde(default)]
    pub body: String,
    #[serde(default = "default_context")]
    pub context_json: String,
    #[serde(default)]
    pub local_only: bool,
    #[serde(default)]
    pub base_version: Option<i64>,
}

fn default_context() -> String {
    "{}".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentOwnerInput {
    #[serde(default)]
    pub draft_id: Option<String>,
    #[serde(default)]
    pub note_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateProposalInput {
    pub kind: String,
    pub target_kind: String,
    pub target_id: String,
    pub base_version: i64,
    #[serde(default)]
    pub anchor_json: Option<String>,
    #[serde(default = "default_sources")]
    pub sources_json: String,
    pub patch_json: String,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub expires_at: Option<i64>,
}

fn default_sources() -> String {
    "[]".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchQuery {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub source_kinds: Option<Vec<String>>,
    #[serde(default)]
    pub date_from: Option<String>,
    #[serde(default)]
    pub date_to: Option<String>,
    #[serde(default = "default_limit")]
    pub limit: i64,
}

impl Default for SearchQuery {
    fn default() -> Self {
        Self {
            text: String::new(),
            source_kinds: None,
            date_from: None,
            date_to: None,
            limit: default_limit(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub source_kind: String,
    pub source_id: String,
    pub title: String,
    pub snippet: String,
    pub date: Option<String>,
    pub score: i64,
    pub source_version: i64,
    pub exact: bool,
    /// 命中依据：`exact` | `keyword` | `hybrid` | `semantic`。
    pub match_kind: String,
    /// 语义相似度（仅语义/混合命中或精确命中也通过语义阈值时提供）。
    pub semantic_score: Option<f32>,
    /// 命中段落在原文本中的 UTF-8 字节左闭右开区间（可选）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub match_start_byte: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub match_end_byte: Option<usize>,
    /// 命中段落在原文本中的 UTF-16 区间（供前端定位高亮，可选）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub match_start_utf16: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub match_end_utf16: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResponse {
    pub query: String,
    pub normalized_terms: Vec<String>,
    pub hits: Vec<SearchHit>,
    pub elapsed_ms: i64,
    /// 检索模式：`lexical` | `hybrid`。
    pub mode: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayItem {
    pub item: Item,
    pub is_carryover: bool,
    pub original_plan_day: Option<String>,
    pub overdue_days: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayView {
    pub today: String,
    pub now_ms: i64,
    pub tz: String,
    pub rollover_hour: u32,
    pub carry_over_enabled: bool,
    pub is_after_rollover: bool,
    pub events: Vec<TodayItem>,
    pub planned: Vec<TodayItem>,
    pub due_today: Vec<TodayItem>,
    pub prep: Vec<TodayItem>,
    pub past_incomplete: Vec<TodayItem>,
    pub completed_today: Vec<TodayItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoTarget {
    pub target_kind: String,
    pub target_id: String,
    pub version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoResult {
    pub source_batch_id: String,
    pub undo_batch_id: String,
    pub restored: Vec<UndoTarget>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MarkedDay {
    pub day: String,
    pub has_content: bool,
    pub has_open_todo: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrashEntry {
    pub target_kind: String,
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub pinned_to_library: bool,
    pub deleted_at: i64,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrashPage {
    pub entries: Vec<TrashEntry>,
    pub total: i64,
    pub next_cursor: Option<String>,
    pub list_version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrashPurgePreview {
    pub purge_all: bool,
    pub notes: i64,
    pub items: i64,
    pub attachments: i64,
    pub total: i64,
    pub protected_notes: i64,
    pub protected_items: i64,
    pub protected_attachments: i64,
    pub confirmation_digest: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PurgeReport {
    pub notes: i64,
    pub items: i64,
    pub attachments: i64,
    pub files_removed: i64,
    #[serde(default)]
    pub protected_notes: i64,
    #[serde(default)]
    pub protected_items: i64,
    #[serde(default)]
    pub protected_attachments: i64,
    #[serde(default)]
    pub files_pending_cleanup: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BackupReport {
    pub backup_dir: String,
    pub created_at: i64,
    pub schema_version: i64,
    pub attachment_count: i64,
    pub total_bytes: i64,
    pub retained: i64,
    #[serde(default)]
    pub format: String,
    #[serde(default)]
    pub file_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BackupEntry {
    pub backup_dir: String,
    pub created_at: i64,
    pub schema_version: i64,
    pub attachment_count: i64,
    pub note_count: i64,
    pub item_count: i64,
    pub total_bytes: i64,
    #[serde(default)]
    pub format: String,
    #[serde(default)]
    pub file_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BackupInspection {
    pub path: String,
    pub format: String,
    pub created_at: i64,
    pub app_version: String,
    pub schema_version: i64,
    pub note_count: i64,
    pub item_count: i64,
    pub attachment_count: i64,
    pub total_bytes: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InPlaceRestoreReport {
    pub restored_from: String,
    pub staged_dir: String,
    pub schema_version: i64,
    pub attachment_count: i64,
    pub format: String,
    pub restart_required: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentPreview {
    pub mime_type: String,
    pub data_url: String,
    pub rel_path: String,
    #[serde(default)]
    pub version: i64,
    #[serde(default)]
    pub has_annotation: bool,
    #[serde(default)]
    pub annotations_json: Option<String>,
    #[serde(default)]
    pub ocr_external_blocked: bool,
    #[serde(default)]
    pub has_ocr_text: bool,
    #[serde(default)]
    pub note_id: Option<String>,
    #[serde(default)]
    pub ocr_inserted_in_note: bool,
    #[serde(default = "default_media_kind")]
    pub media_kind: String,
    #[serde(default)]
    pub duration_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WindowState {
    pub label: String,
    pub monitor_id: String,
    pub geometry_json: String,
    pub view_json: String,
    pub updated_at: i64,
}

pub const WINDOW_STATE_COLS: &str = "label,monitor_id,geometry_json,view_json,updated_at";

pub fn window_state_from_row(row: &Row<'_>) -> rusqlite::Result<WindowState> {
    Ok(WindowState {
        label: row.get(0)?,
        monitor_id: row.get(1)?,
        geometry_json: row.get(2)?,
        view_json: row.get(3)?,
        updated_at: row.get(4)?,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreReport {
    pub restored_from: String,
    pub target_data_dir: String,
    pub snapshot_dir: String,
    pub schema_version: i64,
    pub attachment_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportReport {
    pub export_dir: String,
    pub notes: i64,
    pub attachments: i64,
    pub files: i64,
    pub included_local_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconcileReport {
    pub ocr_requeued: i64,
    pub agent_interrupted: i64,
    pub temp_files_removed: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrPayload {
    pub text: String,
    pub lines_json: String,
    pub model_version: String,
    /// `done` 或 `empty`。
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrApplyOutcome {
    pub applied: bool,
    pub reason: Option<String>,
    pub attachment: Option<Attachment>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrJobOutcome {
    pub job_id: String,
    pub attachment_id: String,
    pub applied: bool,
    pub reason: Option<String>,
    pub elapsed_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bootstrap {
    pub schema_version: i64,
    pub note_count: i64,
    pub item_count: i64,
    pub pending_proposal_count: i64,
    pub settings: Vec<SettingEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChangeEvent {
    pub id: String,
    pub version: i64,
    pub kind: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DomainEventName {
    Note,
    Item,
    Ocr,
    Proposal,
    Policy,
}

impl DomainEventName {
    pub fn event_name(self) -> &'static str {
        match self {
            Self::Note => "note:changed",
            Self::Item => "item:changed",
            Self::Ocr => "ocr:done",
            Self::Proposal => "proposal:changed",
            Self::Policy => "policy:changed",
        }
    }

    pub fn kind(self) -> &'static str {
        match self {
            Self::Note => "note",
            Self::Item => "item",
            Self::Ocr => "ocr",
            Self::Proposal => "proposal",
            Self::Policy => "policy",
        }
    }
}

#[derive(Debug, Clone)]
pub struct DomainEvent {
    pub name: DomainEventName,
    pub id: String,
    pub version: i64,
}

impl DomainEvent {
    pub fn new(name: DomainEventName, id: impl Into<String>, version: i64) -> Self {
        Self {
            name,
            id: id.into(),
            version,
        }
    }

    pub fn payload(&self) -> ChangeEvent {
        ChangeEvent {
            id: self.id.clone(),
            version: self.version,
            kind: self.name.kind().to_string(),
        }
    }
}

pub fn value_i64(value: Option<&Value>) -> Option<i64> {
    value.and_then(|v| v.as_i64())
}
