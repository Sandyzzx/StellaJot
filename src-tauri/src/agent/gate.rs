//! 统一外发门控、预算、静默与在途核验（WP-04 §1.2，覆盖 A01 / A02）。
//!
//! 任何模型请求都必须依次通过：
//! 1. [`evaluate_precheck`]：全局模式、Key、触发类型、静默时段、暂停、细分授权、每日预算；
//! 2. [`validate_sources`]：逐来源核对存在性、未删除、非仅本地与版本一致；
//! 3. [`post_check`]：响应返回后、落库前再次核对取消标志、策略版本、模式与全部来源。
//!
//! 外发前 0 请求的拒绝全部返回 `POLICY_DENIED` 或明确错误码（`QUIET_HOURS` /
//! `AUTO_BUDGET_EXCEEDED` / `SCOPE_NOT_AUTHORIZED` / `ASSISTANT_PAUSED`）。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};

use chrono::Timelike;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::{ApiError, Result};
use crate::storage::policy::{current_policy_version, source_local_only};
use crate::storage::{
    read_setting_bool, read_setting_i64, read_setting_string, Database,
};
use crate::util::{local_datetime, parse_tz, DEFAULT_TZ};

use super::credentials::{
    DEFAULT_BASE_URL, DEFAULT_MODEL, DEFAULT_PROVIDER,
};
use super::types::{AgentTask, AutoScope, SourceRef, SuggestionPause, Trigger};

pub const DEFAULT_QUIET_START: &str = "21:00";
pub const DEFAULT_QUIET_END: &str = "08:30";
pub const DEFAULT_DAILY_AUTO_LIMIT: i64 = 20;
pub const IGNORE_PAUSE_THRESHOLD: i64 = 3;
pub const IGNORE_PAUSE_MS: i64 = 7 * 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------- 在途请求句柄

/// 在途请求的取消句柄：`cancel_agent_request` 与模式降级会置位取消标志，
/// HTTP 客户端在发送前/读取后与流式每行都会检查该标志。
#[derive(Debug)]
pub struct ActiveRequest {
    pub request_id: String,
    pub task: AgentTask,
    pub trigger: Trigger,
    cancelled: AtomicBool,
    pub created_at: i64,
}

impl ActiveRequest {
    pub fn new(request_id: impl Into<String>, task: AgentTask, trigger: Trigger, created_at: i64) -> Self {
        Self {
            request_id: request_id.into(),
            task,
            trigger,
            cancelled: AtomicBool::new(false),
            created_at,
        }
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }
}

// ---------------------------------------------------------------- 设置读取

#[derive(Debug, Clone)]
pub struct AiSettings {
    pub provider: String,
    pub base_url: String,
    pub model: String,
    pub key_ref: String,
    pub key_mask: String,
    pub mode: String,
    pub local_locked: bool,
    pub quiet_start: String,
    pub quiet_end: String,
    pub daily_auto_limit: i64,
    pub daily_auto_used: i64,
    pub auto_used_date: String,
    pub auto_used_count: i64,
    pub auto_scope: AutoScope,
    pub policy_version: i64,
    pub tz: String,
    pub today: String,
    pub minute_of_day: u32,
}

/// 本地日期与当日分钟数（用于静默时段与每日自动预算）。
pub fn local_day_minute(now_ms: i64, tz_name: &str) -> (String, u32) {
    let tz = parse_tz(tz_name).unwrap_or(chrono_tz::Asia::Shanghai);
    let dt = local_datetime(now_ms, tz);
    let day = dt.format("%Y-%m-%d").to_string();
    let minute = dt.hour() * 60 + dt.minute();
    (day, minute)
}

pub fn format_local_ms(ms: i64, tz_name: &str) -> String {
    let tz = parse_tz(tz_name).unwrap_or(chrono_tz::Asia::Shanghai);
    local_datetime(ms, tz).format("%Y-%m-%d %H:%M").to_string()
}

pub fn load_ai_settings(conn: &Connection, now_ms: i64) -> Result<AiSettings> {
    let tz = read_setting_string(conn, "app.tz", DEFAULT_TZ)?;
    let (today, minute_of_day) = local_day_minute(now_ms, &tz);
    let auto_used_date = read_setting_string(conn, "assistant.auto_used_date", "")?;
    let auto_used_count = read_setting_i64(conn, "assistant.auto_used_count", 0)?.max(0);
    let daily_auto_used = if auto_used_date == today {
        auto_used_count
    } else {
        0
    };
    Ok(AiSettings {
        provider: read_setting_string(conn, "ai.provider", DEFAULT_PROVIDER)?,
        base_url: read_setting_string(conn, "ai.base_url", DEFAULT_BASE_URL)?,
        model: read_setting_string(conn, "ai.model", DEFAULT_MODEL)?,
        key_ref: read_setting_string(conn, "ai.key_ref", "")?,
        key_mask: read_setting_string(conn, "ai.key_mask", "")?,
        mode: read_setting_string(conn, "ai.mode", "local")?,
        local_locked: read_setting_bool(conn, "ai.local_locked", false)?,
        quiet_start: read_setting_string(conn, "assistant.quiet_start", DEFAULT_QUIET_START)?,
        quiet_end: read_setting_string(conn, "assistant.quiet_end", DEFAULT_QUIET_END)?,
        daily_auto_limit: read_setting_i64(conn, "assistant.auto_call_daily_limit", DEFAULT_DAILY_AUTO_LIMIT)?
            .clamp(0, 500),
        daily_auto_used,
        auto_used_date,
        auto_used_count,
        auto_scope: AutoScope {
            history: read_setting_bool(conn, "ai.auto_scope.history", false)?,
            ocr_text: read_setting_bool(conn, "ai.auto_scope.ocr_text", false)?,
            background_prep: read_setting_bool(conn, "ai.auto_scope.background_prep", false)?,
        },
        policy_version: current_policy_version(conn)?,
        tz,
        today,
        minute_of_day,
    })
}

pub fn write_setting_value(conn: &Connection, key: &str, value: &Value) -> Result<()> {
    conn.execute(
        "INSERT INTO settings(key, value_json) VALUES(?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
        params![key, serde_json::to_string(value)?],
    )?;
    Ok(())
}

// ---------------------------------------------------------------- 静默时段

/// 解析 `HH:MM` 为当日分钟数（允许 `H:MM`）。
pub fn parse_hhmm(value: &str) -> Option<u32> {
    let trimmed = value.trim();
    let (hour, minute) = trimmed.split_once(':')?;
    if hour.is_empty() || hour.len() > 2 || minute.len() != 2 {
        return None;
    }
    let hour: u32 = hour.parse().ok()?;
    let minute: u32 = minute.parse().ok()?;
    if hour > 23 || minute > 59 {
        return None;
    }
    Some(hour * 60 + minute)
}

/// 静默区间判定，支持跨午夜（如 21:00–08:30）。起止相同视为关闭静默。
pub fn in_quiet_hours(minute_of_day: u32, start_minute: u32, end_minute: u32) -> bool {
    if start_minute == end_minute {
        return false;
    }
    if start_minute < end_minute {
        minute_of_day >= start_minute && minute_of_day < end_minute
    } else {
        minute_of_day >= start_minute || minute_of_day < end_minute
    }
}

// ---------------------------------------------------------------- 连续忽略与暂停

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SuggestionPauseState {
    #[serde(default)]
    pub streak: i64,
    #[serde(default)]
    pub paused_until: Option<i64>,
}

pub fn bucket_for_proposal_kind(proposal_kind: &str) -> Option<&'static str> {
    match proposal_kind {
        "triage" => Some("triage"),
        "prep" => Some("prep"),
        _ => None,
    }
}

pub fn read_ignore_state(conn: &Connection) -> Result<HashMap<String, SuggestionPauseState>> {
    let value = crate::storage::read_setting(conn, "assistant.ignore_state")?;
    Ok(match value {
        Some(Value::String(raw)) => {
            serde_json::from_str::<HashMap<String, SuggestionPauseState>>(&raw).unwrap_or_default()
        }
        Some(Value::Object(_)) => {
            serde_json::from_value::<HashMap<String, SuggestionPauseState>>(value.unwrap())
                .unwrap_or_default()
        }
        _ => HashMap::new(),
    })
}

pub fn write_ignore_state(
    conn: &Connection,
    state: &HashMap<String, SuggestionPauseState>,
) -> Result<()> {
    let value = serde_json::to_value(state)?;
    write_setting_value(conn, "assistant.ignore_state", &value)
}

/// 提案被忽略时调用：同类主动建议连续忽略 3 次后暂停 7 天（本地记录）。
pub fn record_proposal_ignored(
    conn: &Connection,
    proposal_kind: &str,
    now_ms: i64,
) -> Result<()> {
    let Some(bucket) = bucket_for_proposal_kind(proposal_kind) else {
        return Ok(());
    };
    let mut state = read_ignore_state(conn)?;
    let entry = state.entry(bucket.to_string()).or_default();
    if let Some(until) = entry.paused_until {
        if until <= now_ms {
            entry.paused_until = None;
            entry.streak = 0;
        }
    }
    if entry.paused_until.is_none() {
        entry.streak = entry.streak.saturating_add(1);
        if entry.streak >= IGNORE_PAUSE_THRESHOLD {
            entry.streak = 0;
            entry.paused_until = Some(now_ms.saturating_add(IGNORE_PAUSE_MS));
        }
    }
    write_ignore_state(conn, &state)
}

/// 同类提案被采纳时调用：连续忽略计数清零（暂停仍由用户手动恢复）。
pub fn record_proposal_accepted(conn: &Connection, proposal_kind: &str) -> Result<()> {
    let Some(bucket) = bucket_for_proposal_kind(proposal_kind) else {
        return Ok(());
    };
    let mut state = read_ignore_state(conn)?;
    if let Some(entry) = state.get_mut(bucket) {
        entry.streak = 0;
        write_ignore_state(conn, &state)?;
    }
    Ok(())
}

pub fn paused_until(conn: &Connection, bucket: &str, now_ms: i64) -> Result<Option<i64>> {
    let state = read_ignore_state(conn)?;
    Ok(state
        .get(bucket)
        .and_then(|entry| entry.paused_until)
        .filter(|until| *until > now_ms))
}

pub fn assistant_pauses(conn: &Connection, now_ms: i64) -> Result<Vec<SuggestionPause>> {
    let state = read_ignore_state(conn)?;
    let mut out = Vec::new();
    for bucket in ["triage", "prep"] {
        let entry = state.get(bucket).cloned().unwrap_or_default();
        let paused = entry.paused_until.map(|until| until > now_ms).unwrap_or(false);
        out.push(SuggestionPause {
            kind: bucket.to_string(),
            streak: if paused { 0 } else { entry.streak },
            paused_until: if paused { entry.paused_until } else { None },
            paused,
        });
    }
    Ok(out)
}

/// 手动恢复被暂停的主动建议（`kind = None` 表示全部恢复）。
pub fn resume_suggestions(
    db: &Database,
    kind: Option<&str>,
    now_ms: i64,
) -> Result<Vec<SuggestionPause>> {
    if let Some(value) = kind {
        if !matches!(value, "triage" | "prep") {
            return Err(ApiError::validation("仅支持恢复 triage 或 prep 两类主动建议"));
        }
    }
    let kind = kind.map(str::to_string);
    db.with_tx(|tx| {
        let mut state = read_ignore_state(tx)?;
        match kind.as_deref() {
            Some(bucket) => {
                let entry = state.entry(bucket.to_string()).or_default();
                entry.streak = 0;
                entry.paused_until = None;
            }
            None => {
                for bucket in ["triage", "prep"] {
                    let entry = state.entry(bucket.to_string()).or_default();
                    entry.streak = 0;
                    entry.paused_until = None;
                }
            }
        }
        write_ignore_state(tx, &state)?;
        assistant_pauses(tx, now_ms)
    })
}

// ---------------------------------------------------------------- 来源隐私检查

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SourceState {
    Allowed(i64),
    Missing,
    Blocked(String),
}

pub fn source_version(conn: &Connection, kind: &str, id: &str) -> Result<Option<i64>> {
    let table = match kind {
        "note" => "notes",
        "item" => "items",
        "attachment" => "attachments",
        "draft" => "drafts",
        _ => return Ok(None),
    };
    let sql = format!("SELECT version FROM {table} WHERE id=?1");
    Ok(conn
        .query_row(&sql, params![id], |row| row.get::<_, i64>(0))
        .optional()?)
}

/// 核对单个来源：必须存在、未删除、非仅本地（含父便签/草稿继承）。
pub fn inspect_source(conn: &Connection, kind: &str, id: &str) -> Result<SourceState> {
    let Some(version) = source_version(conn, kind, id)? else {
        return Ok(SourceState::Missing);
    };
    match source_local_only(conn, kind, id)? {
        Some(true) => Ok(SourceState::Blocked(format!(
            "来源 {kind} {id} 已删除或被标为仅本地，禁止进入模型上下文"
        ))),
        Some(false) => Ok(SourceState::Allowed(version)),
        None => Ok(SourceState::Missing),
    }
}

/// 逐一检查全部外发来源；`check_version = true` 时同时核对来源版本未变化。
pub fn validate_sources(conn: &Connection, sources: &[SourceRef], check_version: bool) -> Result<()> {
    for source in sources {
        match inspect_source(conn, &source.kind, &source.id)? {
            SourceState::Allowed(version) => {
                if check_version && version != source.version {
                    return Err(ApiError::policy_denied(format!(
                        "来源 {} {} 版本已变化（当前 v{}，快照 v{}），已停止发送。",
                        source.kind, source.id, version, source.version
                    )));
                }
            }
            SourceState::Missing => {
                return Err(ApiError::policy_denied(format!(
                    "来源 {} {} 不存在或已删除，禁止进入模型上下文。",
                    source.kind, source.id
                )));
            }
            SourceState::Blocked(message) => return Err(ApiError::policy_denied(message)),
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- 发送前门控

#[derive(Debug, Clone)]
pub struct GateRequest {
    pub task: AgentTask,
    pub trigger: Trigger,
    pub sources: Vec<SourceRef>,
    pub uses_history: bool,
    pub uses_ocr_text: bool,
    pub uses_background_prep: bool,
}

/// 发送前门控（纯检查，不写库）：任何不满足项都会在 0 网络请求下被拒绝。
pub fn evaluate_precheck(
    conn: &Connection,
    settings: &AiSettings,
    has_key: bool,
    req: &GateRequest,
    now_ms: i64,
) -> Result<()> {
    if settings.mode == "local" {
        return Err(ApiError::policy_denied(
            "当前为纯本地模式，禁止任何模型外发请求。",
        ));
    }
    if !has_key {
        return Err(ApiError::policy_denied(
            "尚未配置模型 API Key，全部操作仅在本机完成。",
        ));
    }
    if !matches!(settings.mode.as_str(), "ondemand" | "smart") {
        return Err(ApiError::policy_denied(format!(
            "未知的 AI 介入模式：{}",
            settings.mode
        )));
    }
    if req.trigger == Trigger::Auto {
        if settings.mode != "smart" {
            return Err(ApiError::policy_denied(
                "按需模式仅响应显式指令，不执行自动调用。",
            ));
        }
        if !matches!(req.task, AgentTask::Triage | AgentTask::Prep) {
            return Err(ApiError::policy_denied("该任务仅支持显式触发。"));
        }
        // 静默时段：仅拦截 auto，不拦截 explicit。
        if let (Some(start), Some(end)) = (
            parse_hhmm(&settings.quiet_start),
            parse_hhmm(&settings.quiet_end),
        ) {
            if in_quiet_hours(settings.minute_of_day, start, end) {
                return Err(ApiError::new(
                    "QUIET_HOURS",
                    format!(
                        "当前处于静默时段（{}–{}），自动调用已跳过；显式指令不受影响。",
                        settings.quiet_start, settings.quiet_end
                    ),
                )
                .with_details(json!({
                    "quietStart": settings.quiet_start,
                    "quietEnd": settings.quiet_end,
                })));
            }
        }
        // 连续忽略后的暂停。
        if let Some(bucket) = req.task.pause_bucket() {
            if let Some(until) = paused_until(conn, bucket, now_ms)? {
                return Err(ApiError::new(
                    "ASSISTANT_PAUSED",
                    format!(
                        "该类主动建议因连续忽略已暂缓至 {}，可手动恢复。",
                        format_local_ms(until, &settings.tz)
                    ),
                )
                .with_details(json!({ "kind": bucket, "pausedUntil": until })));
            }
        }
        // 细分自动授权：未开启时自动请求不得附带对应范围数据。
        if req.uses_history && !settings.auto_scope.history {
            return Err(ApiError::new(
                "SCOPE_NOT_AUTHORIZED",
                "未开启「历史记录」自动授权，自动请求不得附带历史片段。",
            )
            .with_details(json!({ "scope": "history" })));
        }
        if req.uses_ocr_text {
            return Err(ApiError::new(
                "SCOPE_NOT_AUTHORIZED",
                "自动请求不得附带截图识别文字。请先手动插入正文。",
            )
            .with_details(json!({ "scope": "ocr_text" })));
        }
        if req.uses_background_prep && !settings.auto_scope.background_prep {
            return Err(ApiError::new(
                "SCOPE_NOT_AUTHORIZED",
                "未开启「后台准备」自动授权，不执行后台准备调用。",
            )
            .with_details(json!({ "scope": "background_prep" })));
        }
        // 每日自动调用预算（静态检查；真正递增在发送前事务中原子完成）。
        if settings.daily_auto_used >= settings.daily_auto_limit {
            return Err(ApiError::new(
                "AUTO_BUDGET_EXCEEDED",
                format!(
                    "今日自动调用已达上限（{}/{} 次），继续本地处理。",
                    settings.daily_auto_used, settings.daily_auto_limit
                ),
            )
            .with_details(json!({
                "limit": settings.daily_auto_limit,
                "used": settings.daily_auto_used,
            })));
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- 在途核验（Post-Check）

#[derive(Debug, Clone)]
pub struct RequestSnapshot {
    pub request_id: String,
    pub task: AgentTask,
    pub trigger: Trigger,
    pub policy_version: i64,
    pub sources: Vec<SourceRef>,
    pub uses_history: bool,
    pub uses_ocr_text: bool,
    pub uses_background_prep: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PostCheck {
    Valid,
    Cancelled,
    Discarded(String),
}

/// 收到模型响应后、写库/返回前再次核对：取消标志、策略版本、模式、授权与全部来源。
pub fn post_check(
    conn: &Connection,
    snapshot: &RequestSnapshot,
    active: &ActiveRequest,
    now_ms: i64,
) -> Result<PostCheck> {
    if active.is_cancelled() {
        return Ok(PostCheck::Cancelled);
    }
    let settings = load_ai_settings(conn, now_ms)?;
    if settings.mode == "local" {
        return Ok(PostCheck::Discarded(
            "当前已切回纯本地模式，迟到结果已丢弃。".to_string(),
        ));
    }
    if snapshot.trigger == Trigger::Auto {
        if settings.mode != "smart" {
            return Ok(PostCheck::Discarded(
                "当前模式不再允许自动调用，迟到结果已丢弃。".to_string(),
            ));
        }
        let scope_revoked = (snapshot.uses_history && !settings.auto_scope.history)
            || snapshot.uses_ocr_text
            || (snapshot.uses_background_prep && !settings.auto_scope.background_prep);
        if scope_revoked {
            return Ok(PostCheck::Discarded(
                "自动授权范围已收紧，迟到结果已丢弃。".to_string(),
            ));
        }
    }
    if settings.policy_version != snapshot.policy_version {
        return Ok(PostCheck::Discarded(
            "权限版本已更新，迟到结果已丢弃。".to_string(),
        ));
    }
    for source in &snapshot.sources {
        match inspect_source(conn, &source.kind, &source.id)? {
            SourceState::Allowed(version) if version == source.version => {}
            SourceState::Allowed(_) => {
                return Ok(PostCheck::Discarded(format!(
                    "来源 {} 已被修改，迟到结果已丢弃。",
                    source.id
                )));
            }
            SourceState::Missing => {
                return Ok(PostCheck::Discarded(format!(
                    "来源 {} 已被删除，迟到结果已丢弃。",
                    source.id
                )));
            }
            SourceState::Blocked(_) => {
                return Ok(PostCheck::Discarded(format!(
                    "来源 {} 已被标为仅本地或删除，迟到结果已丢弃。",
                    source.id
                )));
            }
        }
    }
    if active.is_cancelled() {
        return Ok(PostCheck::Cancelled);
    }
    Ok(PostCheck::Valid)
}

/// 写入一条在途 agent 作业记录（用于诊断与策略失效追踪，不含正文）。
pub fn insert_agent_job(
    tx: &Transaction<'_>,
    job_id: &str,
    trigger: Trigger,
    request_id: &str,
    sources: &[SourceRef],
    policy_version: i64,
    now_ms: i64,
) -> Result<()> {
    let source_ids: Vec<Value> = sources
        .iter()
        .map(|source| json!({ "kind": source.kind, "id": source.id }))
        .collect();
    let scope = json!({ "requestId": request_id, "sources": source_ids }).to_string();
    tx.execute(
        "INSERT OR IGNORE INTO jobs(id,kind,trigger_kind,scope_json,policy_version,dedup_key,state,attempts,error_code,updated_at)
         VALUES(?1,'agent',?2,?3,?4,?5,'running',1,NULL,?6)",
        params![
            job_id,
            trigger.as_str(),
            scope,
            policy_version,
            format!("agent:{request_id}"),
            now_ms
        ],
    )?;
    Ok(())
}

pub fn finish_agent_job(
    db: &Database,
    job_id: &str,
    state: &str,
    error_code: Option<&str>,
    now_ms: i64,
) -> Result<()> {
    db.with_tx(|tx| {
        tx.execute(
            "UPDATE jobs SET state=?1, error_code=?2, updated_at=?3 WHERE id=?4",
            params![state, error_code, now_ms, job_id],
        )?;
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quiet_hours_support_cross_midnight_and_boundaries() {
        let start = parse_hhmm("21:00").unwrap();
        let end = parse_hhmm("08:30").unwrap();
        assert!(in_quiet_hours(parse_hhmm("22:30").unwrap(), start, end));
        assert!(in_quiet_hours(parse_hhmm("21:00").unwrap(), start, end));
        assert!(in_quiet_hours(parse_hhmm("07:00").unwrap(), start, end));
        assert!(in_quiet_hours(parse_hhmm("00:00").unwrap(), start, end));
        assert!(in_quiet_hours(parse_hhmm("08:29").unwrap(), start, end));
        assert!(!in_quiet_hours(parse_hhmm("08:30").unwrap(), start, end));
        assert!(!in_quiet_hours(parse_hhmm("14:00").unwrap(), start, end));
        assert!(!in_quiet_hours(parse_hhmm("20:59").unwrap(), start, end));
        // 非跨午夜区间
        let s = parse_hhmm("12:00").unwrap();
        let e = parse_hhmm("14:00").unwrap();
        assert!(in_quiet_hours(parse_hhmm("13:00").unwrap(), s, e));
        assert!(!in_quiet_hours(parse_hhmm("14:00").unwrap(), s, e));
        assert!(!in_quiet_hours(parse_hhmm("11:59").unwrap(), s, e));
        // 起止相同 = 关闭
        assert!(!in_quiet_hours(parse_hhmm("13:00").unwrap(), s, s));
        assert!(parse_hhmm("24:00").is_none());
        assert!(parse_hhmm("9:5").is_none());
        assert_eq!(parse_hhmm("8:30"), Some(510));
    }
}
