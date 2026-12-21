//! 写入提案（第一阶段）：由应用保存待确认操作、目标版本快照与幂等操作 ID。
//!
//! 安全约束：
//! - 提案只写入现有 `proposals` 表（`kind = "assistant_action"`、`target_kind = "request"`），
//!   不新增表结构；通用 `accept_proposal` 无法采纳它；
//! - 模型只能生成受限动作数据，无法调用确认接口；确认只能由用户在界面单独点击触发；
//! - 确认时再次校验目标版本、权限与编辑后的字段；目标版本变化返回 `VERSION_CONFLICT`，
//!   由 `refresh_action` 按最新版本重新生成预览；
//! - 写入复用现有历史/撤销/检索投影/策略版本机制：整批可撤销、重复确认幂等、不产生重复待办；
//! - 删除只做软删除（移入回收站），绝不执行永久删除。

use rusqlite::{params, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::agent::gate::load_ai_settings;
use crate::agent::types::{
    AssistantActionChange, AssistantActionConfirmResult, AssistantActionEdits, AssistantActionTarget,
    AssistantActionView, AssistantTargetRef,
};
use crate::error::{ApiError, Result};
use crate::storage::models::{
    DomainEvent, DomainEventName, Item, ItemKind, ItemStatus, Note, Proposal,
};
use crate::storage::policy;
use crate::storage::writer::{
    delete_search_doc, fetch_item, fetch_note, fetch_proposal, sync_item_doc, sync_note_doc,
};
use crate::storage::{next_version, record_history, Database};
use crate::util::{
    bool_int, local_date, local_ms, local_time, parse_date, parse_time, parse_tz, weekday_cn,
};

pub const ACTION_PROPOSAL_KIND: &str = "assistant_action";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ActionTargetSnapshot {
    pub kind: String,
    pub id: String,
    pub title: String,
    pub date: Option<String>,
    pub time: Option<String>,
    pub version: i64,
    pub local_only: bool,
    pub excerpt: Option<String>,
}

impl Default for ActionTargetSnapshot {
    fn default() -> Self {
        Self {
            kind: String::new(),
            id: String::new(),
            title: String::new(),
            date: None,
            time: None,
            version: 0,
            local_only: false,
            excerpt: None,
        }
    }
}

/// `proposals.patch_json` 中的受控动作数据。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ActionPayload {
    /// `create_note` | `create_item` | `update_item` | `complete_item` | `delete_records`
    pub action_kind: String,
    pub summary: String,
    pub title: Option<String>,
    pub body: Option<String>,
    /// `todo` | `event`
    pub item_kind: Option<String>,
    pub day: Option<String>,
    /// `HH:MM`
    pub time: Option<String>,
    pub remind: Option<bool>,
    /// 提前多少分钟提醒（0 表示到点提醒）。
    pub remind_offset_minutes: Option<i64>,
    pub local_only: Option<bool>,
    pub targets: Vec<ActionTargetSnapshot>,
    pub note: Option<String>,
}

impl Default for ActionPayload {
    fn default() -> Self {
        Self {
            action_kind: String::new(),
            summary: String::new(),
            title: None,
            body: None,
            item_kind: None,
            day: None,
            time: None,
            remind: None,
            remind_offset_minutes: None,
            local_only: None,
            targets: Vec::new(),
            note: None,
        }
    }
}

/// 解析后的完整日期与时间（如 `2026-12-22（周二）15:00`）。
pub fn full_date_label(day: &str, time: Option<&str>) -> String {
    match parse_date(day) {
        Ok(date) => {
            let mut out = format!("{day}（{}）", weekday_cn(date));
            if let Some(time) = time.map(str::trim).filter(|value| !value.is_empty()) {
                out.push_str(time);
            }
            out
        }
        Err(_) => format!(
            "{day}{}",
            time.map(|t| format!(" {t}")).unwrap_or_default()
        ),
    }
}

fn item_day_time(item: &Item) -> (Option<String>, Option<String>) {
    let tz = parse_tz(&item.tz).unwrap_or(chrono_tz::Asia::Shanghai);
    let day = item
        .plan_day
        .clone()
        .or_else(|| item.due_day.clone())
        .or_else(|| item.starts_at.map(|ms| local_date(ms, tz)))
        .or_else(|| item.due_at.map(|ms| local_date(ms, tz)));
    let time = item
        .starts_at
        .map(|ms| local_time(ms, tz))
        .or_else(|| item.due_at.map(|ms| local_time(ms, tz)));
    (day, time)
}

/// 从现有记录构造目标快照（包含当前版本）。
pub fn snapshot_note_target(note: &Note, local_only: bool) -> ActionTargetSnapshot {
    let excerpt = note
        .body
        .split(['\n', '\r'])
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|line| line.chars().take(60).collect::<String>());
    ActionTargetSnapshot {
        kind: "note".to_string(),
        id: note.id.clone(),
        title: if note.title.trim().is_empty() {
            excerpt.clone().unwrap_or_else(|| "（空便签）".to_string())
        } else {
            note.title.trim().to_string()
        },
        date: note.day.clone(),
        time: None,
        version: note.version,
        local_only,
        excerpt,
    }
}

pub fn snapshot_item_target(item: &Item, local_only: bool) -> ActionTargetSnapshot {
    let (date, time) = item_day_time(item);
    ActionTargetSnapshot {
        kind: "item".to_string(),
        id: item.id.clone(),
        title: item.title.clone(),
        date,
        time,
        version: item.version,
        local_only,
        excerpt: Some(format!(
            "{} · {}",
            if item.kind == ItemKind::Event { "固定日程" } else { "待办" },
            match item.status {
                ItemStatus::Open => "未完成",
                ItemStatus::Done => "已完成",
                ItemStatus::Archived => "已归档",
            }
        )),
    }
}

fn target_schedule_before(target: &ActionTargetSnapshot) -> String {
    match (&target.date, &target.time) {
        (Some(day), Some(time)) => full_date_label(day, Some(time)),
        (Some(day), None) => full_date_label(day, None),
        (None, _) => "未指定日期".to_string(),
    }
}

fn trim_edit(value: &Option<String>) -> Option<String> {
    value.as_ref().map(|text| text.trim().to_string())
}

/// 应用用户编辑并校验字段；返回可执行的最终动作数据。
pub fn apply_edits_and_validate(
    mut payload: ActionPayload,
    edits: Option<&AssistantActionEdits>,
) -> Result<ActionPayload> {
    if let Some(edits) = edits {
        if let Some(title) = trim_edit(&edits.title) {
            payload.title = Some(title);
        }
        if let Some(body) = edits.body.clone() {
            payload.body = Some(body);
        }
        if let Some(day) = trim_edit(&edits.day) {
            payload.day = if day.is_empty() { None } else { Some(day) };
        }
        if let Some(time) = trim_edit(&edits.time) {
            payload.time = if time.is_empty() {
                if payload.action_kind == "update_item" {
                    // 显式清空时刻：确认时清除 due_at / 保留仅日期（固定日程会要求重新填写时间）。
                    Some(String::new())
                } else {
                    None
                }
            } else {
                Some(time)
            };
        }
        if let Some(remind) = edits.remind {
            payload.remind = Some(remind);
        }
        if let Some(local_only) = edits.local_only {
            payload.local_only = Some(local_only);
        }
    }
    match payload.action_kind.as_str() {
        "create_note" => {
            let title = payload.title.clone().unwrap_or_default();
            let body = payload.body.clone().unwrap_or_default();
            if title.trim().is_empty() && body.trim().is_empty() {
                return Err(ApiError::validation("便签内容不能为空"));
            }
            if title.chars().count() > 200 || body.chars().count() > 20_000 {
                return Err(ApiError::validation("便签内容过长"));
            }
            if let Some(day) = payload.day.as_deref() {
                parse_date(day)?;
            }
            payload.title = Some(title);
            payload.body = Some(body);
            payload.local_only = Some(payload.local_only.unwrap_or(false));
            let preview = payload
                .body
                .clone()
                .unwrap_or_default()
                .split(['\n', '\r'])
                .map(str::trim)
                .find(|line| !line.is_empty())
                .map(|line| line.chars().take(40).collect::<String>())
                .unwrap_or_else(|| "（空便签）".to_string());
            payload.summary = format!("将新建便签：{preview}");
            payload.note = Some("确认后写入一次，可在提示条中撤销；内容默认不参与后台自动分拣。".to_string());
        }
        "create_item" => {
            let title = payload.title.clone().unwrap_or_default().trim().to_string();
            if title.is_empty() {
                return Err(ApiError::validation("标题不能为空"));
            }
            if title.chars().count() > 200 {
                return Err(ApiError::validation("标题过长（最多 200 字）"));
            }
            let day = payload
                .day
                .clone()
                .ok_or_else(|| ApiError::validation("请先选择日期"))?;
            parse_date(&day)?;
            if let Some(time) = payload.time.as_deref().filter(|value| !value.trim().is_empty()) {
                parse_time(time.trim())?;
            }
            let item_kind = payload.item_kind.clone().unwrap_or_else(|| "todo".to_string());
            if !matches!(item_kind.as_str(), "todo" | "event") {
                return Err(ApiError::validation("不支持的日程类型"));
            }
            if item_kind == "event" && payload.time.as_deref().map(str::trim).unwrap_or("").is_empty() {
                return Err(ApiError::validation("固定日程需要具体时间，请填写时刻或改为待办"));
            }
            payload.title = Some(title.clone());
            payload.item_kind = Some(item_kind.clone());
            payload.day = Some(day.clone());
            payload.remind = Some(payload.remind.unwrap_or(false));
            payload.local_only = Some(payload.local_only.unwrap_or(false));
            let label = full_date_label(&day, payload.time.as_deref());
            let kind_label = if item_kind == "event" { "固定日程" } else { "待办" };
            let remind_label = if payload.remind == Some(true) { " · 开启提醒" } else { "" };
            payload.summary = format!("将新建{kind_label}「{title}」· {label}{remind_label}");
            payload.note = Some("请核对完整日期与时间；确认后写入一次，可撤销。".to_string());
        }
        "update_item" => {
            let target = payload
                .targets
                .first()
                .ok_or_else(|| ApiError::validation("缺少要修改的目标"))?;
            if target.kind != "item" {
                return Err(ApiError::validation("只有待办或日程可以修改/改期"));
            }
            if let Some(title) = payload.title.as_deref() {
                if title.trim().is_empty() || title.chars().count() > 200 {
                    return Err(ApiError::validation("标题不能为空且最多 200 字"));
                }
            }
            if let Some(day) = payload.day.as_deref() {
                parse_date(day)?;
            }
            if let Some(time) = payload.time.as_deref().filter(|value| !value.trim().is_empty()) {
                parse_time(time.trim())?;
            }
            if payload.title.is_none() && payload.day.is_none() && payload.time.is_none() {
                return Err(ApiError::validation("没有可应用的修改"));
            }
            let title = payload
                .title
                .clone()
                .unwrap_or_else(|| target.title.clone());
            let day = payload
                .day
                .clone()
                .or_else(|| target.date.clone());
            let time = match (&payload.time, &payload.day) {
                (Some(value), _) if value.trim().is_empty() => None,
                (Some(value), _) => Some(value.trim().to_string()),
                (None, Some(_)) => target.time.clone(),
                (None, None) => target.time.clone(),
            };
            let label = match (&day, &time) {
                (Some(day), Some(time)) => full_date_label(day, Some(&time)),
                (Some(day), None) => full_date_label(day, None),
                _ => "未指定日期".to_string(),
            };
            payload.title = Some(title.clone());
            payload.day = day;
            payload.time = time;
            payload.summary = format!("将修改「{}」· {label}", target.title);
            payload.note = Some("确认前请核对日期、时间与改动；目标版本变化时会要求重新预览。".to_string());
        }
        "complete_item" => {
            let target = payload
                .targets
                .first()
                .ok_or_else(|| ApiError::validation("缺少要完成的目标"))?;
            if target.kind != "item" {
                return Err(ApiError::validation("只有待办或日程可以标记完成"));
            }
            if payload.targets.len() != 1 {
                return Err(ApiError::validation("一次只能完成一条待办"));
            }
            payload.summary = format!("将把「{}」标记为已完成", target.title);
            payload.note = Some("完成后可在提示条中撤销。".to_string());
        }
        "delete_records" => {
            if payload.targets.is_empty() {
                return Err(ApiError::validation("请先选择要移入回收站的目标"));
            }
            if payload.targets.len() > 30 {
                return Err(ApiError::validation("单次最多处理 30 条记录"));
            }
            for target in &payload.targets {
                if !matches!(target.kind.as_str(), "note" | "item") {
                    return Err(ApiError::validation("只能删除便签或待办"));
                }
            }
            let titles = payload
                .targets
                .iter()
                .map(|target| format!("「{}」", target.title))
                .collect::<Vec<_>>()
                .join("、");
            payload.summary = format!(
                "将把 {} 项移入回收站（30 天内可恢复）：{titles}",
                payload.targets.len()
            );
            payload.note = Some("仅移入回收站，不会永久删除；确认后可在提示条中撤销。".to_string());
        }
        other => return Err(ApiError::validation(format!("未知的写入操作：{other}"))),
    }
    Ok(payload)
}

fn payload_changes(payload: &ActionPayload) -> Vec<AssistantActionChange> {
    match payload.action_kind.as_str() {
        "create_note" => {
            let preview = payload
                .title
                .clone()
                .filter(|title| !title.trim().is_empty())
                .or_else(|| payload.body.clone())
                .unwrap_or_default()
                .lines()
                .map(str::trim)
                .find(|line| !line.is_empty())
                .unwrap_or("（空便签）")
                .chars()
                .take(40)
                .collect::<String>();
            vec![AssistantActionChange {
                field: "新建便签".to_string(),
                before: "—".to_string(),
                after: preview,
            }]
        }
        "create_item" => {
            let kind_label = if payload.item_kind.as_deref() == Some("event") {
                "新建固定日程"
            } else {
                "新建待办"
            };
            let label = payload
                .day
                .as_deref()
                .map(|day| full_date_label(day, payload.time.as_deref()))
                .unwrap_or_else(|| "未指定日期".to_string());
            vec![
                AssistantActionChange {
                    field: kind_label.to_string(),
                    before: "—".to_string(),
                    after: payload.title.clone().unwrap_or_default(),
                },
                AssistantActionChange {
                    field: "日期与时间".to_string(),
                    before: "—".to_string(),
                    after: label,
                },
                AssistantActionChange {
                    field: "提醒".to_string(),
                    before: "—".to_string(),
                    after: if payload.remind == Some(true) { "开启" } else { "关闭" }.to_string(),
                },
            ]
        }
        "update_item" => {
            let mut changes = Vec::new();
            if let Some(target) = payload.targets.first() {
                let title_after = payload.title.clone().unwrap_or_else(|| target.title.clone());
                if title_after != target.title {
                    changes.push(AssistantActionChange {
                        field: "标题".to_string(),
                        before: target.title.clone(),
                        after: title_after,
                    });
                }
                let date_after = payload.day.clone().or_else(|| target.date.clone());
                let time_after = match (&payload.time, &payload.day) {
                    (Some(value), _) if value.trim().is_empty() => None,
                    (Some(value), _) => Some(value.trim().to_string()),
                    (None, Some(_)) => target.time.clone(),
                    (None, None) => target.time.clone(),
                };
                let before = target_schedule_before(target);
                let after = match (&date_after, &time_after) {
                    (Some(day), Some(time)) => full_date_label(day, Some(time)),
                    (Some(day), None) => full_date_label(day, None),
                    _ => "未指定日期".to_string(),
                };
                if before != after {
                    changes.push(AssistantActionChange {
                        field: "日期与时间".to_string(),
                        before,
                        after,
                    });
                }
                if payload.remind == Some(true) {
                    changes.push(AssistantActionChange {
                        field: "提醒".to_string(),
                        before: "未开启".to_string(),
                        after: "开启".to_string(),
                    });
                }
            }
            changes
        }
        "complete_item" => payload
            .targets
            .first()
            .map(|target| {
                vec![AssistantActionChange {
                    field: "状态".to_string(),
                    before: format!("未完成 · {}", target_schedule_before(target)),
                    after: "已完成".to_string(),
                }]
            })
            .unwrap_or_default(),
        "delete_records" => payload
            .targets
            .iter()
            .map(|target| AssistantActionChange {
                field: if target.kind == "note" { "便签 → 回收站" } else { "待办 → 回收站" }.to_string(),
                before: format!("{} · v{}", target.title, target.version),
                after: "移入回收站（可恢复）".to_string(),
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn payload_preview_lines(payload: &ActionPayload) -> Vec<String> {
    let mut lines = Vec::new();
    match payload.action_kind.as_str() {
        "create_note" => {
            lines.push(format!("日期：{}", payload.day.clone().unwrap_or_else(|| "未指定".to_string())));
            lines.push(if payload.local_only == Some(true) {
                "仅本地：不会发送给模型".to_string()
            } else {
                "普通便签（本地保存，不自动参与后台分拣）".to_string()
            });
        }
        "create_item" => {
            if let Some(day) = payload.day.as_deref() {
                lines.push(format!(
                    "完整日期与时间：{}",
                    full_date_label(day, payload.time.as_deref())
                ));
            }
            lines.push(format!(
                "类型：{} · 提醒：{}",
                if payload.item_kind.as_deref() == Some("event") { "固定日程" } else { "待办" },
                if payload.remind == Some(true) { "开启" } else { "关闭" }
            ));
        }
        "update_item" | "complete_item" => {
            if let Some(target) = payload.targets.first() {
                lines.push(format!(
                    "目标：{}（当前 {} · v{}）",
                    target.title,
                    target_schedule_before(target),
                    target.version
                ));
            }
        }
        "delete_records" => {
            lines.push("以下记录将移入回收站（不会永久删除）：".to_string());
            for target in &payload.targets {
                lines.push(format!(
                    "{} · {} · v{} → 回收站",
                    if target.kind == "note" { "便签" } else { "待办" },
                    target.title,
                    target.version
                ));
            }
        }
        _ => {}
    }
    lines
}

pub fn view_from_payload(action_id: &str, status: &str, base_version: i64, payload: &ActionPayload) -> AssistantActionView {
    let targets = payload
        .targets
        .iter()
        .map(|target| AssistantActionTarget {
            kind: target.kind.clone(),
            id: target.id.clone(),
            title: target.title.clone(),
            date: target.date.clone(),
            time: target.time.clone(),
            version: target.version,
            local_only: target.local_only,
            excerpt: target.excerpt.clone(),
        })
        .collect::<Vec<_>>();
    let full_date_label = payload
        .day
        .as_deref()
        .map(|day| full_date_label(day, payload.time.as_deref()));
    AssistantActionView {
        action_id: action_id.to_string(),
        action_kind: payload.action_kind.clone(),
        status: status.to_string(),
        summary: payload.summary.clone(),
        base_version,
        title: payload.title.clone(),
        body: payload.body.clone(),
        item_kind: payload.item_kind.clone(),
        day: payload.day.clone(),
        time: payload.time.clone(),
        full_date_label,
        remind: payload.remind,
        local_only: payload.local_only,
        targets,
        changes: payload_changes(payload),
        preview_lines: payload_preview_lines(payload),
        note: payload.note.clone(),
    }
}

pub fn parse_payload(proposal: &Proposal) -> Result<ActionPayload> {
    serde_json::from_str(&proposal.patch_json)
        .map_err(|_| ApiError::internal("助手写入提案结构已损坏"))
}

pub fn view_from_proposal(proposal: &Proposal) -> Result<AssistantActionView> {
    let payload = parse_payload(proposal)?;
    Ok(view_from_payload(
        &proposal.id,
        &proposal.status,
        proposal.base_version,
        &payload,
    ))
}

pub fn proposal_base_for_payload(payload: &ActionPayload) -> i64 {
    if matches!(payload.action_kind.as_str(), "create_note" | "create_item") {
        0
    } else if payload.targets.len() == 1 {
        payload.targets[0].version
    } else {
        0
    }
}

/// 创建待确认写入提案（不写任何业务表）。
pub fn create_pending_action(
    db: &Database,
    conversation_id: &str,
    request_id: &str,
    payload: ActionPayload,
) -> Result<Proposal> {
    let payload = apply_edits_and_validate(payload, None)?;
    let payload_json = serde_json::to_string(&payload)?;
    let base_version = proposal_base_for_payload(&payload);
    let now = crate::util::now_ms();
    let proposal_id = uuid::Uuid::new_v4().to_string();
    let summary = payload.summary.clone();
    let action_kind = payload.action_kind.clone();
    let proposal = Proposal {
        id: proposal_id.clone(),
        kind: ACTION_PROPOSAL_KIND.to_string(),
        target_kind: "request".to_string(),
        target_id: format!("assistant-chat:{conversation_id}"),
        base_version,
        anchor_json: Some(json!({ "actionKind": action_kind, "conversationId": conversation_id }).to_string()),
        sources_json: "[]".to_string(),
        patch_json: payload_json,
        reason: Some(summary),
        status: "pending".to_string(),
        created_at: now,
        expires_at: None,
    };
    db.with_tx(|tx| {
        tx.execute(
            "INSERT INTO proposals(id,kind,target_kind,target_id,base_version,anchor_json,sources_json,patch_json,reason,status,created_at,expires_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,'pending',?10,?11)",
            params![
                proposal.id,
                proposal.kind,
                proposal.target_kind,
                proposal.target_id,
                proposal.base_version,
                proposal.anchor_json,
                proposal.sources_json,
                proposal.patch_json,
                proposal.reason,
                proposal.created_at,
                proposal.expires_at
            ],
        )?;
        record_history(
            tx,
            &format!("assistant-chat-{request_id}"),
            &format!("assistant-chat-{conversation_id}"),
            "agent",
            "proposal",
            &proposal.id,
            None,
            None,
            None,
            Some(serde_json::to_value(&proposal)?),
        )?;
        Ok(())
    })?;
    Ok(proposal)
}

/// 按最新目标版本重新生成预览（目标已被修改但尚未删除时使用）。
pub fn refresh_action(
    db: &Database,
    action_id: &str,
    edits: Option<&AssistantActionEdits>,
) -> Result<AssistantActionView> {
    let action_id = action_id.trim().to_string();
    let proposal = db.with_conn(|conn| {
        fetch_proposal(conn, &action_id)?.ok_or_else(|| ApiError::not_found("待确认操作不存在"))
    })?;
    if proposal.kind != ACTION_PROPOSAL_KIND {
        return Err(ApiError::validation("该提案不是助手写入操作"));
    }
    if proposal.status != "pending" {
        return Err(ApiError::validation("该待确认操作已处理或已取消"));
    }
    let mut payload = parse_payload(&proposal)?;
    if !matches!(payload.action_kind.as_str(), "create_note" | "create_item") {
        let mut refreshed: Vec<ActionTargetSnapshot> = Vec::new();
        for snapshot in &payload.targets {
            match snapshot.kind.as_str() {
                "note" => {
                    let note = db
                        .with_conn(|conn| fetch_note(conn, &snapshot.id))?
                        .ok_or_else(|| ApiError::validation("目标便签已不存在，请重新发起操作"))?;
                    if note.deleted_at.is_some() {
                        return Err(ApiError::validation("目标便签已在回收站，请重新发起操作"));
                    }
                    let local_only = db.is_source_local_only("note", &note.id)?;
                    refreshed.push(snapshot_note_target(&note, local_only));
                }
                "item" => {
                    let item = db
                        .with_conn(|conn| fetch_item(conn, &snapshot.id))?
                        .ok_or_else(|| ApiError::validation("目标待办已不存在，请重新发起操作"))?;
                    if item.deleted_at.is_some() {
                        return Err(ApiError::validation("目标待办已在回收站，请重新发起操作"));
                    }
                    let local_only = db.is_source_local_only("item", &item.id)?;
                    refreshed.push(snapshot_item_target(&item, local_only));
                }
                _ => return Err(ApiError::validation("未知目标类型")),
            }
        }
        payload.targets = refreshed;
    }
    let payload = apply_edits_and_validate(payload, edits)?;
    let base_version = proposal_base_for_payload(&payload);
    let patch_json = serde_json::to_string(&payload)?;
    let summary = payload.summary.clone();
    let proposal_id = proposal.id.clone();
    db.with_tx(|tx| {
        tx.execute(
            "UPDATE proposals SET base_version=?1, patch_json=?2, reason=?3 WHERE id=?4 AND status='pending'",
            params![base_version, patch_json, summary, proposal_id],
        )?;
        Ok(())
    })?;
    Ok(view_from_payload(&proposal.id, "pending", base_version, &payload))
}

/// 用户取消待确认操作（不产生任何业务写入）。
pub fn cancel_action(db: &Database, operation_id: &str, action_id: &str) -> Result<bool> {
    let action_id = action_id.trim().to_string();
    if operation_id.trim().is_empty() {
        return Err(ApiError::validation("operationId 不能为空"));
    }
    db.execute_idempotent::<bool, _>(operation_id, "user", move |tx, op, batch| {
        let proposal = fetch_proposal(tx, &action_id)?
            .ok_or_else(|| ApiError::not_found("待确认操作不存在"))?;
        if proposal.kind != ACTION_PROPOSAL_KIND {
            return Err(ApiError::validation("该提案不是助手写入操作"));
        }
        if proposal.status != "pending" {
            return Ok((false, Vec::new()));
        }
        tx.execute(
            "UPDATE proposals SET status='ignored' WHERE id=?1",
            params![action_id],
        )?;
        let after = fetch_proposal(tx, &action_id)?.expect("提案必须存在");
        record_history(
            tx,
            op,
            batch,
            "user",
            "proposal",
            &action_id,
            None,
            None,
            Some(serde_json::to_value(&proposal)?),
            Some(serde_json::to_value(&after)?),
        )?;
        let events = vec![DomainEvent::new(DomainEventName::Proposal, &action_id, 0)];
        Ok((true, events))
    })
}

fn validate_item_for_action(item: &Item) -> Result<()> {
    if let Some(day) = &item.plan_day {
        parse_date(day)?;
    }
    if let Some(day) = &item.original_day {
        parse_date(day)?;
    }
    if let Some(day) = &item.due_day {
        parse_date(day)?;
    }
    if item.due_day.is_some() && item.due_at.is_some() {
        return Err(ApiError::validation("dueDay 与 dueAt 只能二选一"));
    }
    if item.kind == ItemKind::Event && item.starts_at.is_none() {
        return Err(ApiError::validation("固定事件必须有开始时间"));
    }
    if let Some(ends) = item.ends_at {
        match item.starts_at {
            Some(starts) if ends >= starts => {}
            _ => return Err(ApiError::validation("endsAt 必须不早于 startsAt")),
        }
    }
    parse_tz(&item.tz)?;
    Ok(())
}

fn insert_item_tx(
    tx: &Transaction<'_>,
    op: &str,
    batch: &str,
    item: &Item,
    actor: &str,
) -> Result<Vec<DomainEvent>> {
    validate_item_for_action(item)?;
    tx.execute(
        "INSERT INTO items(id,note_id,kind,title,original_day,plan_day,starts_at,ends_at,due_day,due_at,remind_at,tz,status,completed_at,manual_defers,series_id,occurrence_key,local_only,searchable,version,created_at,updated_at,deleted_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,0,NULL,NULL,?15,?16,?17,?18,?18,NULL)",
        params![
            item.id,
            item.note_id,
            item.kind,
            item.title,
            item.original_day,
            item.plan_day,
            item.starts_at,
            item.ends_at,
            item.due_day,
            item.due_at,
            item.remind_at,
            item.tz,
            item.status,
            item.completed_at,
            bool_int(item.local_only),
            bool_int(item.searchable),
            item.version,
            item.created_at
        ],
    )?;
    sync_item_doc(tx, item)?;
    record_history(
        tx,
        op,
        batch,
        actor,
        "item",
        &item.id,
        None,
        Some(item.version),
        None,
        Some(serde_json::to_value(item)?),
    )?;
    Ok(vec![DomainEvent::new(DomainEventName::Item, &item.id, item.version)])
}

/// 用户确认后由应用执行写入：目标版本校验 + 幂等（同一 operationId 重放不重复写入）+ 可撤销。
pub fn confirm_action(
    db: &Database,
    operation_id: &str,
    action_id: &str,
    base_version: i64,
    edits: Option<AssistantActionEdits>,
) -> Result<AssistantActionConfirmResult> {
    if operation_id.trim().is_empty() {
        return Err(ApiError::validation("operationId 不能为空"));
    }
    let action_id = action_id.trim().to_string();
    let operation_id_owned = operation_id.trim().to_string();
    db.execute_idempotent::<AssistantActionConfirmResult, _>(
        operation_id,
        "user",
        move |tx, op, batch| {
            let proposal = fetch_proposal(tx, &action_id)?
                .ok_or_else(|| ApiError::not_found("待确认操作不存在"))?;
            if proposal.kind != ACTION_PROPOSAL_KIND {
                return Err(ApiError::validation("该提案不是助手写入操作，无法执行"));
            }
            if proposal.status != "pending" {
                return Err(ApiError::validation("该待确认操作已处理或已取消，未重复执行"));
            }
            if proposal.base_version != base_version {
                return Err(ApiError::conflict(proposal.base_version));
            }
            let original_payload = parse_payload(&proposal)?;
            // 纯字段校验（不访问数据库，事务内安全）。
            let payload = apply_edits_and_validate(original_payload, edits.as_ref())?;
            let settings = load_ai_settings(tx, crate::util::now_ms())?;
            let tz_name = settings.tz.clone();
            let tz = parse_tz(&tz_name).unwrap_or(chrono_tz::Asia::Shanghai);
            let ts = crate::util::now_ms();
            let mut events: Vec<DomainEvent> = Vec::new();
            let mut result_note: Option<Note> = None;
            let mut result_item: Option<Item> = None;
            let mut result_items: Vec<Item> = Vec::new();
            let mut deleted: Vec<AssistantTargetRef> = Vec::new();

            match payload.action_kind.as_str() {
                "create_note" => {
                    let title = payload.title.clone().unwrap_or_default();
                    let body = payload.body.clone().unwrap_or_default();
                    let day = payload.day.clone().or_else(|| Some(settings.today.clone()));
                    if let Some(day) = &day {
                        parse_date(day)?;
                    }
                    let note = Note {
                        completed_at: None,
                        legacy_resident: false,
                        legacy_resident_at: None,
                        legacy_title: None,
                        cover_id: None,
                        id: uuid::Uuid::new_v4().to_string(),
                        title,
                        body,
                        day,
                        color: "ivory".to_string(),
                        local_only: payload.local_only.unwrap_or(false),
                        searchable: true,
                        version: 1,
                        created_at: ts,
                        updated_at: ts,
                        deleted_at: None,
                    };
                    tx.execute(
                        "INSERT INTO notes(id,title,body,day,color,local_only,searchable,version,created_at,updated_at,deleted_at,completed_at,v13_migrated)
                         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,NULL,NULL,1)",
                        params![
                            note.id,
                            note.title,
                            note.body,
                            note.day,
                            note.color,
                            bool_int(note.local_only),
                            bool_int(note.searchable),
                            note.version,
                            note.created_at,
                            note.updated_at
                        ],
                    )?;
                    sync_note_doc(tx, &note)?;
                    record_history(
                        tx,
                        op,
                        batch,
                        "user",
                        "note",
                        &note.id,
                        None,
                        Some(note.version),
                        None,
                        Some(serde_json::to_value(&note)?),
                    )?;
                    events.push(DomainEvent::new(DomainEventName::Note, &note.id, note.version));
                    result_note = Some(note);
                }
                "create_item" => {
                    let title = payload.title.clone().unwrap_or_default();
                    let day = payload
                        .day
                        .clone()
                        .ok_or_else(|| ApiError::validation("缺少日期"))?;
                    let time = payload.time.clone().filter(|value| !value.trim().is_empty());
                    let kind = if payload.item_kind.as_deref() == Some("event") {
                        ItemKind::Event
                    } else {
                        ItemKind::Todo
                    };
                    let anchor = match &time {
                        Some(time) => Some(local_ms(&day, Some(time.trim()), tz)?),
                        None => None,
                    };
                    let offset_ms = payload
                        .remind_offset_minutes
                        .unwrap_or(0)
                        .clamp(0, 24 * 60)
                        * 60_000;
                    let (starts_at, due_at, remind_at) = match kind {
                        ItemKind::Event => {
                            let start = anchor.ok_or_else(|| ApiError::validation("固定日程需要具体时间"))?;
                            let remind = if payload.remind == Some(true) {
                                Some(start - offset_ms)
                            } else {
                                None
                            };
                            (Some(start), None, remind)
                        }
                        ItemKind::Todo => {
                            let remind = if payload.remind == Some(true) {
                                match anchor {
                                    Some(value) => Some(value - offset_ms),
                                    None => Some(local_ms(&day, Some("09:00"), tz)? - offset_ms),
                                }
                            } else {
                                None
                            };
                            (None, anchor, remind)
                        }
                    };
                    let item = Item {
                        id: uuid::Uuid::new_v4().to_string(),
                        note_id: None,
                        kind,
                        title,
                        original_day: Some(day.clone()),
                        plan_day: Some(day),
                        starts_at,
                        ends_at: None,
                        due_day: None,
                        due_at,
                        remind_at,
                        remind_offset_min: None,
                        tz: tz_name.clone(),
                        status: ItemStatus::Open,
                        completed_at: None,
                        manual_defers: 0,
                        series_id: None,
                        occurrence_key: None,
                        local_only: payload.local_only.unwrap_or(false),
                        searchable: true,
                        version: 1,
                        created_at: ts,
                        updated_at: ts,
                        deleted_at: None,
                    };
                    events.extend(insert_item_tx(tx, op, batch, &item, "user")?);
                    result_item = Some(item.clone());
                    result_items.push(item);
                }
                "update_item" => {
                    let target = payload
                        .targets
                        .first()
                        .ok_or_else(|| ApiError::validation("缺少要修改的目标"))?
                        .clone();
                    let before = fetch_item(tx, &target.id)?
                        .ok_or_else(|| ApiError::not_found("目标待办不存在"))?;
                    if before.deleted_at.is_some() {
                        return Err(ApiError::validation("目标待办已在回收站"));
                    }
                    if before.version != target.version {
                        return Err(ApiError::conflict(before.version));
                    }
                    let mut next = before.clone();
                    if let Some(title) = payload.title.as_deref() {
                        next.title = title.trim().to_string();
                    }
                    let new_day = payload.day.clone();
                    let time_edit = payload.time.clone();
                    let old_day = next.plan_day.clone().or_else(|| next.due_day.clone());
                    let effective_day = new_day.clone().or(old_day.clone());
                    let old_anchor = match next.kind {
                        ItemKind::Event => next.starts_at,
                        ItemKind::Todo => next.due_at.or(next.starts_at),
                    };
                    let old_remind = next.remind_at;
                    if let Some(day) = &new_day {
                        parse_date(day)?;
                        next.plan_day = Some(day.clone());
                        let target_time = match &time_edit {
                            Some(value) if value.trim().is_empty() => None,
                            Some(value) => Some(value.trim().to_string()),
                            None => old_anchor.map(|ms| local_time(ms, tz)),
                        };
                        match next.kind {
                            ItemKind::Event => {
                                let time = target_time.ok_or_else(|| ApiError::validation("固定日程需要具体时间"))?;
                                let anchor = local_ms(day, Some(&time), tz)?;
                                let duration = match (before.starts_at, before.ends_at) {
                                    (Some(start), Some(end)) => Some(end - start),
                                    _ => None,
                                };
                                next.starts_at = Some(anchor);
                                next.ends_at = duration.map(|value| anchor + value);
                                if old_remind.is_some() || payload.remind == Some(true) {
                                    let offset = match (before.starts_at, before.remind_at) {
                                        (Some(start), Some(remind)) if start >= remind => start - remind,
                                        _ => 0,
                                    };
                                    next.remind_at = Some(anchor - offset);
                                }
                                if payload.remind == Some(false) {
                                    next.remind_at = None;
                                }
                            }
                            ItemKind::Todo => {
                                if let Some(time) = &target_time {
                                    let anchor = local_ms(day, Some(time), tz)?;
                                    next.due_at = Some(anchor);
                                    next.due_day = None;
                                    if old_remind.is_some() || payload.remind == Some(true) {
                                        let offset = match (before.due_at, before.remind_at) {
                                            (Some(due), Some(remind)) if due >= remind => due - remind,
                                            _ => 0,
                                        };
                                        next.remind_at = Some(anchor - offset);
                                    }
                                    if payload.remind == Some(false) {
                                        next.remind_at = None;
                                    }
                                } else {
                                    // 只改日期：截止日/截止时间按原时刻平移到新的一天。
                                    if let Some(due_ms) = before.due_at {
                                        let old_time = local_time(due_ms, tz);
                                        let anchor = local_ms(day, Some(&old_time), tz)?;
                                        next.due_at = Some(anchor);
                                        next.due_day = None;
                                        if let Some(remind_ms) = before.remind_at {
                                            let offset = if due_ms >= remind_ms { due_ms - remind_ms } else { 0 };
                                            next.remind_at = Some(anchor - offset);
                                        }
                                    } else if before.due_day.is_some() {
                                        next.due_day = Some(day.clone());
                                    }
                                    if payload.remind == Some(true) && next.remind_at.is_none() {
                                        let anchor = next.due_at.unwrap_or(local_ms(day, Some("09:00"), tz)?);
                                        next.remind_at = Some(anchor);
                                    }
                                    if payload.remind == Some(false) {
                                        next.remind_at = None;
                                    }
                                }
                            }
                        }
                    } else if let Some(time) = &time_edit {
                        // 只改时刻：保留原日期。
                        let day = effective_day
                            .clone()
                            .ok_or_else(|| ApiError::validation("目标没有可用的日期"))?;
                        if time.trim().is_empty() {
                            if next.kind == ItemKind::Event {
                                return Err(ApiError::validation("固定日程需要具体时间"));
                            }
                            next.due_at = None;
                        } else {
                            let anchor = local_ms(&day, Some(time.trim()), tz)?;
                            match next.kind {
                                ItemKind::Event => {
                                    let duration = match (before.starts_at, before.ends_at) {
                                        (Some(start), Some(end)) => Some(end - start),
                                        _ => None,
                                    };
                                    next.starts_at = Some(anchor);
                                    next.ends_at = duration.map(|value| anchor + value);
                                }
                                ItemKind::Todo => {
                                    next.due_at = Some(anchor);
                                    next.due_day = None;
                                }
                            }
                            if old_remind.is_some() || payload.remind == Some(true) {
                                next.remind_at = Some(anchor);
                            }
                            if payload.remind == Some(false) {
                                next.remind_at = None;
                            }
                        }
                    }
                    validate_item_for_action(&next)?;
                    next.version = next_version(before.version);
                    next.updated_at = ts;
                    tx.execute(
                        "UPDATE items SET title=?1,plan_day=?2,starts_at=?3,ends_at=?4,due_day=?5,due_at=?6,
                           remind_at=?7,status=?8,local_only=?9,searchable=?10,version=?11,updated_at=?12 WHERE id=?13",
                        params![
                            next.title,
                            next.plan_day,
                            next.starts_at,
                            next.ends_at,
                            next.due_day,
                            next.due_at,
                            next.remind_at,
                            next.status,
                            bool_int(next.local_only),
                            bool_int(next.searchable),
                            next.version,
                            next.updated_at,
                            next.id
                        ],
                    )?;
                    sync_item_doc(tx, &next)?;
                    policy::invalidate_pending_proposals_for_target(tx, "item", &next.id)?;
                    record_history(
                        tx,
                        op,
                        batch,
                        "user",
                        "item",
                        &next.id,
                        Some(before.version),
                        Some(next.version),
                        Some(serde_json::to_value(&before)?),
                        Some(serde_json::to_value(&next)?),
                    )?;
                    events.push(DomainEvent::new(DomainEventName::Item, &next.id, next.version));
                    result_item = Some(next.clone());
                    result_items.push(next);
                }
                "complete_item" => {
                    let target = payload
                        .targets
                        .first()
                        .ok_or_else(|| ApiError::validation("缺少要完成的目标"))?
                        .clone();
                    let before = fetch_item(tx, &target.id)?
                        .ok_or_else(|| ApiError::not_found("目标待办不存在"))?;
                    if before.deleted_at.is_some() {
                        return Err(ApiError::validation("目标待办已在回收站"));
                    }
                    if before.version != target.version {
                        return Err(ApiError::conflict(before.version));
                    }
                    if before.status != ItemStatus::Open {
                        return Err(ApiError::validation("待办已完成或归档"));
                    }
                    let version = next_version(before.version);
                    tx.execute(
                        "UPDATE items SET status='done', completed_at=?1, version=?2, updated_at=?1 WHERE id=?3",
                        params![ts, version, before.id],
                    )?;
                    let after = fetch_item(tx, &before.id)?.expect("待办必须存在");
                    sync_item_doc(tx, &after)?;
                    policy::invalidate_pending_proposals_for_target(tx, "item", &after.id)?;
                    record_history(
                        tx,
                        op,
                        batch,
                        "user",
                        "item",
                        &after.id,
                        Some(before.version),
                        Some(version),
                        Some(serde_json::to_value(&before)?),
                        Some(serde_json::to_value(&after)?),
                    )?;
                    events.push(DomainEvent::new(DomainEventName::Item, &after.id, version));
                    result_item = Some(after.clone());
                    result_items.push(after);
                }
                "delete_records" => {
                    let mut seen: Vec<(String, String)> = Vec::new();
                    let mut policy_targets: Vec<(String, String)> = Vec::new();
                    for snapshot in &payload.targets {
                        if seen.iter().any(|(kind, id)| kind == &snapshot.kind && id == &snapshot.id) {
                            continue;
                        }
                        seen.push((snapshot.kind.clone(), snapshot.id.clone()));
                        match snapshot.kind.as_str() {
                            "note" => {
                                let before = fetch_note(tx, &snapshot.id)?
                                    .ok_or_else(|| ApiError::not_found("目标便签不存在"))?;
                                if before.deleted_at.is_some() {
                                    return Err(ApiError::validation("目标便签已在回收站"));
                                }
                                if before.version != snapshot.version {
                                    return Err(ApiError::conflict(before.version));
                                }
                                // 与 delete_note 一致：软删除便签及其未删除的待办、附件。
                                let item_ids: Vec<String> = {
                                    let mut stmt = tx.prepare("SELECT id FROM items WHERE note_id=?1 AND deleted_at IS NULL")?;
                                    let rows = stmt.query_map(params![before.id], |row| row.get(0))?;
                                    rows.collect::<rusqlite::Result<Vec<_>>>()?
                                };
                                for item_id in &item_ids {
                                    let item_before = fetch_item(tx, item_id)?.expect("item 必须存在");
                                    tx.execute(
                                        "UPDATE items SET deleted_at=?1, version=version+1, updated_at=?1 WHERE id=?2",
                                        params![ts, item_id],
                                    )?;
                                    let item_after = fetch_item(tx, item_id)?.expect("item 必须存在");
                                    delete_search_doc(tx, "item", item_id)?;
                                    policy::invalidate_pending_proposals_for_target(tx, "item", item_id)?;
                                    record_history(
                                        tx,
                                        op,
                                        batch,
                                        "user",
                                        "item",
                                        item_id,
                                        Some(item_before.version),
                                        Some(item_after.version),
                                        Some(serde_json::to_value(&item_before)?),
                                        Some(serde_json::to_value(&item_after)?),
                                    )?;
                                    events.push(DomainEvent::new(DomainEventName::Item, item_id, item_after.version));
                                    policy_targets.push(("item".to_string(), item_id.clone()));
                                }
                                let attachment_ids: Vec<String> = {
                                    let mut stmt = tx.prepare("SELECT id FROM attachments WHERE note_id=?1 AND deleted_at IS NULL")?;
                                    let rows = stmt.query_map(params![before.id], |row| row.get(0))?;
                                    rows.collect::<rusqlite::Result<Vec<_>>>()?
                                };
                                for attachment_id in &attachment_ids {
                                    let att_before = crate::storage::writer::fetch_attachment(tx, attachment_id)?.expect("附件必须存在");
                                    tx.execute(
                                        "UPDATE attachments SET deleted_at=?1, version=version+1 WHERE id=?2",
                                        params![ts, attachment_id],
                                    )?;
                                    let att_after = crate::storage::writer::fetch_attachment(tx, attachment_id)?.expect("附件必须存在");
                                    delete_search_doc(tx, "attachment", attachment_id)?;
                                    record_history(
                                        tx,
                                        op,
                                        batch,
                                        "user",
                                        "attachment",
                                        attachment_id,
                                        Some(att_before.version),
                                        Some(att_after.version),
                                        Some(serde_json::to_value(&att_before)?),
                                        Some(serde_json::to_value(&att_after)?),
                                    )?;
                                    policy_targets.push(("attachment".to_string(), attachment_id.clone()));
                                }
                                tx.execute(
                                    "UPDATE notes SET deleted_at=?1, version=version+1, updated_at=?1 WHERE id=?2",
                                    params![ts, before.id],
                                )?;
                                let after = fetch_note(tx, &before.id)?.expect("便签必须存在");
                                delete_search_doc(tx, "note", &before.id)?;
                                policy::invalidate_pending_proposals_for_target(tx, "note", &before.id)?;
                                record_history(
                                    tx,
                                    op,
                                    batch,
                                    "user",
                                    "note",
                                    &before.id,
                                    Some(before.version),
                                    Some(after.version),
                                    Some(serde_json::to_value(&before)?),
                                    Some(serde_json::to_value(&after)?),
                                )?;
                                events.push(DomainEvent::new(DomainEventName::Note, &before.id, after.version));
                                policy_targets.push(("note".to_string(), before.id.clone()));
                                deleted.push(AssistantTargetRef { kind: "note".to_string(), id: before.id });
                            }
                            "item" => {
                                let before = fetch_item(tx, &snapshot.id)?
                                    .ok_or_else(|| ApiError::not_found("目标待办不存在"))?;
                                if before.deleted_at.is_some() {
                                    return Err(ApiError::validation("目标待办已在回收站"));
                                }
                                if before.version != snapshot.version {
                                    return Err(ApiError::conflict(before.version));
                                }
                                tx.execute(
                                    "UPDATE items SET deleted_at=?1, version=version+1, updated_at=?1 WHERE id=?2",
                                    params![ts, before.id],
                                )?;
                                let after = fetch_item(tx, &before.id)?.expect("待办必须存在");
                                delete_search_doc(tx, "item", &before.id)?;
                                policy::invalidate_pending_proposals_for_target(tx, "item", &before.id)?;
                                record_history(
                                    tx,
                                    op,
                                    batch,
                                    "user",
                                    "item",
                                    &before.id,
                                    Some(before.version),
                                    Some(after.version),
                                    Some(serde_json::to_value(&before)?),
                                    Some(serde_json::to_value(&after)?),
                                )?;
                                events.push(DomainEvent::new(DomainEventName::Item, &before.id, after.version));
                                policy_targets.push(("item".to_string(), before.id.clone()));
                                deleted.push(AssistantTargetRef { kind: "item".to_string(), id: before.id });
                            }
                            other => return Err(ApiError::validation(format!("不支持的目标类型：{other}"))),
                        }
                    }
                    if !policy_targets.is_empty() {
                        policy::bump_policy_version_for_targets(tx, "助手批量移入回收站", ts, &policy_targets)?;
                    }
                }
                other => return Err(ApiError::validation(format!("未知的写入操作：{other}"))),
            }

            let updated = tx.execute(
                "UPDATE proposals SET status='accepted' WHERE id=?1 AND status='pending'",
                params![action_id],
            )?;
            if updated == 0 {
                return Err(ApiError::validation("该待确认操作已处理或已取消，未重复执行"));
            }
            let after = fetch_proposal(tx, &action_id)?.expect("提案必须存在");
            record_history(
                tx,
                op,
                batch,
                "user",
                "proposal",
                &action_id,
                None,
                None,
                Some(serde_json::to_value(&proposal)?),
                Some(serde_json::to_value(&after)?),
            )?;
            events.push(DomainEvent::new(DomainEventName::Proposal, &action_id, 0));

            Ok((
                AssistantActionConfirmResult {
                    action_id: action_id.clone(),
                    action_kind: payload.action_kind.clone(),
                    operation_id: operation_id_owned.clone(),
                    note: result_note,
                    item: result_item,
                    items: result_items,
                    deleted,
                    summary: payload.summary.clone(),
                },
                events,
            ))
        },
    )
}
