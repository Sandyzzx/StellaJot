//! 第四阶段（四 · 向外开放）：本地 MCP 外部接入。
//!
//! 安全与隐私边界：
//! - 默认关闭；开启只读前必须确认「外部 Agent 可能把读取内容发往云端模型」告知；
//! - 客户端令牌只保存 SHA-256 哈希与短前缀，明文只在创建时返回一次，绝不写入日志/错误；
//! - 每次 tools/list 与 tools/call 都实时读取 SQLite 策略与客户端授权，撤权即时生效；
//! - 草稿、回收站、凭据/设置与「仅本地」记录永不向 MCP 开放；
//! - 写入只能先生成待审批提案，必须由桌面端人工核对差异后批准，可整批版本安全撤销。

pub mod server;
pub mod tools;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::{ApiError, Result};
use crate::storage::models::{
    DomainEvent, DomainEventName, Item, ItemStatus, Note, NotePatch, UndoResult,
};
use crate::storage::{
    read_setting_bool, read_setting_i64, record_history, Database,
};
use crate::util::{now_ms, sha256_hex};

pub const MCP_ENABLED_KEY: &str = "mcp.enabled";
pub const MCP_READ_ENABLED_KEY: &str = "mcp.read_enabled";
pub const MCP_WRITE_ENABLED_KEY: &str = "mcp.write_enabled";
pub const MCP_CONSENT_ACKED_AT_KEY: &str = "mcp.consent_acked_at";

pub const TOKEN_PREFIX: &str = "sj_mcp_";

const CLIENT_COLS: &str =
    "id,name,scope,token_hash,token_prefix,created_at,last_used_at,revoked_at";
const REQUEST_COLS: &str = "id,client_id,client_name,action_type,target_kind,target_id,base_version,before_json,after_json,diff_summary,payload_json,reason,status,applied_batch_id,applied_target_id,created_at,resolved_at";
const AUDIT_COLS: &str = "id,client_id,client_name,tool_name,action_kind,target_kind,target_id,outcome,summary,batch_id,created_at";

// ---------------------------------------------------------------- DTO

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct McpClient {
    pub id: String,
    pub name: String,
    pub scope: String,
    pub token_prefix: String,
    pub created_at: i64,
    pub last_used_at: Option<i64>,
    pub revoked_at: Option<i64>,
}

/// 仅在创建客户端或轮换令牌时返回一次：包含明文令牌与可直接复制的 MCP JSON 配置片段。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedMcpClient {
    pub client: McpClient,
    pub token: String,
    pub config_json: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateMcpClientResult {
    pub client: McpClient,
    pub status: McpStatus,
    pub token: Option<String>,
    pub config_json: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStatus {
    pub enabled: bool,
    pub read_enabled: bool,
    pub write_enabled: bool,
    pub consent_acked_at: i64,
    pub clients: Vec<McpClient>,
    pub pending_write_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct McpWriteRequest {
    pub id: String,
    pub client_id: String,
    pub client_name: String,
    pub action_type: String,
    pub target_kind: String,
    pub target_id: Option<String>,
    pub base_version: Option<i64>,
    pub before_json: Option<String>,
    pub after_json: String,
    pub diff_summary: String,
    pub payload_json: String,
    pub reason: Option<String>,
    pub status: String,
    pub applied_batch_id: Option<String>,
    pub applied_target_id: Option<String>,
    pub created_at: i64,
    pub resolved_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpWriteDecisionResult {
    pub request: McpWriteRequest,
    pub target_kind: String,
    pub target_id: String,
    pub target_version: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct McpAuditEntry {
    pub id: String,
    pub client_id: Option<String>,
    pub client_name: String,
    pub tool_name: String,
    pub action_kind: String,
    pub target_kind: Option<String>,
    pub target_id: Option<String>,
    pub outcome: String,
    pub summary: String,
    pub batch_id: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct McpPolicy {
    pub enabled: bool,
    pub read_enabled: bool,
    pub write_enabled: bool,
    pub consent_acked_at: i64,
}

impl McpPolicy {
    fn read_enabled_effective(&self) -> bool {
        self.enabled && self.read_enabled
    }

    pub(crate) fn write_enabled_effective(&self) -> bool {
        self.enabled && self.read_enabled && self.write_enabled
    }
}

fn client_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<McpClient> {
    Ok(McpClient {
        id: row.get(0)?,
        name: row.get(1)?,
        scope: row.get(2)?,
        token_prefix: row.get(4)?,
        created_at: row.get(5)?,
        last_used_at: row.get(6)?,
        revoked_at: row.get(7)?,
    })
}

fn write_request_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<McpWriteRequest> {
    Ok(McpWriteRequest {
        id: row.get(0)?,
        client_id: row.get(1)?,
        client_name: row.get(2)?,
        action_type: row.get(3)?,
        target_kind: row.get(4)?,
        target_id: row.get(5)?,
        base_version: row.get(6)?,
        before_json: row.get(7)?,
        after_json: row.get(8)?,
        diff_summary: row.get(9)?,
        payload_json: row.get(10)?,
        reason: row.get(11)?,
        status: row.get(12)?,
        applied_batch_id: row.get(13)?,
        applied_target_id: row.get(14)?,
        created_at: row.get(15)?,
        resolved_at: row.get(16)?,
    })
}

fn audit_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<McpAuditEntry> {
    Ok(McpAuditEntry {
        id: row.get(0)?,
        client_id: row.get(1)?,
        client_name: row.get(2)?,
        tool_name: row.get(3)?,
        action_kind: row.get(4)?,
        target_kind: row.get(5)?,
        target_id: row.get(6)?,
        outcome: row.get(7)?,
        summary: row.get(8)?,
        batch_id: row.get(9)?,
        created_at: row.get(10)?,
    })
}

// ---------------------------------------------------------------- 策略读取与审计

pub(crate) fn read_mcp_policy(conn: &Connection) -> Result<McpPolicy> {
    Ok(McpPolicy {
        enabled: read_setting_bool(conn, MCP_ENABLED_KEY, false)?,
        read_enabled: read_setting_bool(conn, MCP_READ_ENABLED_KEY, false)?,
        write_enabled: read_setting_bool(conn, MCP_WRITE_ENABLED_KEY, false)?,
        consent_acked_at: read_setting_i64(conn, MCP_CONSENT_ACKED_AT_KEY, 0)?,
    })
}

fn truncate_chars(text: &str, max: usize) -> String {
    let clean = text.replace(['\r', '\n'], " ");
    if clean.chars().count() <= max {
        clean
    } else {
        let mut out: String = clean.chars().take(max.saturating_sub(1)).collect();
        out.push('…');
        out
    }
}

pub(crate) struct AuditInput<'a> {
    pub client_id: Option<&'a str>,
    pub client_name: &'a str,
    pub tool_name: &'a str,
    pub action_kind: &'a str,
    pub target_kind: Option<&'a str>,
    pub target_id: Option<&'a str>,
    pub outcome: &'a str,
    pub summary: &'a str,
    pub batch_id: Option<&'a str>,
}

pub(crate) fn insert_audit(conn: &Connection, input: &AuditInput<'_>) -> Result<()> {
    let id = uuid::Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO mcp_audit_log(id,client_id,client_name,tool_name,action_kind,target_kind,target_id,outcome,summary,batch_id,created_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
        params![
            id,
            input.client_id,
            input.client_name,
            input.tool_name,
            input.action_kind,
            input.target_kind,
            input.target_id,
            input.outcome,
            truncate_chars(input.summary, 360),
            input.batch_id,
            now_ms()
        ],
    )?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn log_audit(
    db: &Database,
    client_id: Option<&str>,
    client_name: &str,
    tool_name: &str,
    action_kind: &str,
    target_kind: Option<&str>,
    target_id: Option<&str>,
    outcome: &str,
    summary: &str,
    batch_id: Option<&str>,
) {
    let _ = db.with_conn(|conn| {
        insert_audit(
            conn,
            &AuditInput {
                client_id,
                client_name,
                tool_name,
                action_kind,
                target_kind,
                target_id,
                outcome,
                summary,
                batch_id,
            },
        )
    });
}

// ---------------------------------------------------------------- 状态 / 策略

pub fn list_mcp_clients(db: &Database) -> Result<Vec<McpClient>> {
    db.with_conn(|conn| {
        let sql = format!(
            "SELECT {CLIENT_COLS} FROM mcp_clients ORDER BY created_at DESC, id"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map([], client_from_row)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    })
}

fn find_client_by_hash(conn: &Connection, token_hash: &str) -> Result<Option<McpClient>> {
    let sql = format!("SELECT {CLIENT_COLS} FROM mcp_clients WHERE token_hash = ?1");
    Ok(conn
        .query_row(&sql, params![token_hash], client_from_row)
        .optional()?)
}

pub fn get_mcp_status(db: &Database) -> Result<McpStatus> {
    db.with_conn(|conn| {
        let policy = read_mcp_policy(conn)?;
        let sql = format!(
            "SELECT {CLIENT_COLS} FROM mcp_clients ORDER BY created_at DESC, id"
        );
        let mut stmt = conn.prepare(&sql)?;
        let clients = stmt
            .query_map([], client_from_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let pending_write_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM mcp_write_requests WHERE status = 'pending'",
            [],
            |row| row.get(0),
        )?;
        Ok(McpStatus {
            enabled: policy.enabled,
            read_enabled: policy.enabled && policy.read_enabled,
            write_enabled: policy.write_enabled_effective(),
            consent_acked_at: policy.consent_acked_at,
            clients,
            pending_write_count,
        })
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PolicySnapshot {
    enabled: bool,
    read_enabled: bool,
    write_enabled: bool,
    consent_acked_at: i64,
}

pub fn set_mcp_policy(
    db: &Database,
    operation_id: &str,
    enabled: bool,
    read_enabled: bool,
    write_enabled: bool,
    ack_cloud_disclosure: Option<bool>,
) -> Result<McpStatus> {
    let ack = ack_cloud_disclosure.unwrap_or(false);
    db.execute_idempotent::<PolicySnapshot, _>(operation_id, "user", move |tx, op, batch| {
        let before = read_mcp_policy(tx)?;
        // §4.1：仅两档权限（允许读取 / 允许写入），开启即生效，不设首次告知门槛；
        // 关闭读取时同步关闭写入，重新打开读取不自动恢复写入。
        let (next_enabled, next_read, next_write) = if !enabled || !read_enabled {
            (false, false, false)
        } else {
            (true, true, write_enabled)
        };
        let mut next_consent = before.consent_acked_at;
        if ack && next_consent <= 0 {
            next_consent = now_ms().max(1);
        }
        let changes: [(&str, Value, Value); 4] = [
            (
                MCP_ENABLED_KEY,
                Value::Bool(before.enabled),
                Value::Bool(next_enabled),
            ),
            (
                MCP_READ_ENABLED_KEY,
                Value::Bool(before.read_enabled),
                Value::Bool(next_read),
            ),
            (
                MCP_WRITE_ENABLED_KEY,
                Value::Bool(before.write_enabled),
                Value::Bool(next_write),
            ),
            (
                MCP_CONSENT_ACKED_AT_KEY,
                serde_json::json!(before.consent_acked_at),
                serde_json::json!(next_consent),
            ),
        ];
        let mut events = Vec::new();
        for (key, old, new) in changes {
            if old == new {
                continue;
            }
            let text = serde_json::to_string(&new)?;
            tx.execute(
                "INSERT INTO settings(key, value_json) VALUES(?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
                params![key, text],
            )?;
            record_history(
                tx,
                op,
                batch,
                "user",
                "setting",
                key,
                None,
                None,
                Some(old),
                Some(new),
            )?;
            events.push(DomainEvent::new(DomainEventName::Policy, key, 0));
        }
        Ok((
            PolicySnapshot {
                enabled: next_enabled,
                read_enabled: next_read,
                write_enabled: next_write,
                consent_acked_at: next_consent,
            },
            events,
        ))
    })?;
    get_mcp_status(db)
}

// ---------------------------------------------------------------- 客户端授权 / 撤权

fn validate_client_name(name: &str) -> Result<String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(ApiError::validation("客户端名称不能为空"));
    }
    if trimmed.chars().count() > 80 {
        return Err(ApiError::validation("客户端名称过长（最多 80 个字符）"));
    }
    Ok(trimmed.to_string())
}

fn validate_scope(scope: &str) -> Result<String> {
    match scope.trim() {
        "read" => Ok("read".to_string()),
        "read_write" => Ok("read_write".to_string()),
        other => Err(ApiError::validation(format!(
            "客户端权限范围必须是 read 或 read_write，收到 {other}"
        ))),
    }
}

fn build_mcp_config_json(db: &Database, token: &str) -> String {
    let exe = std::env::current_exe()
        .map(|path| path.display().to_string())
        .unwrap_or_else(|_| "stellajot".to_string());
    let data_dir = db.data_dir().display().to_string();
    let config = serde_json::json!({
        "mcpServers": {
            "stellajot": {
                "command": exe,
                "args": ["--mcp", "--data-dir", data_dir],
                "env": {
                    "STELLAJOT_MCP_TOKEN": token
                }
            }
        }
    });
    serde_json::to_string_pretty(&config).unwrap_or_else(|_| "{}".to_string())
}

pub fn create_mcp_client(
    db: &Database,
    operation_id: &str,
    name: &str,
    scope: &str,
) -> Result<CreatedMcpClient> {
    if operation_id.trim().is_empty() {
        return Err(ApiError::validation("operationId 不能为空"));
    }
    let name = validate_client_name(name)?;
    let scope = validate_scope(scope)?;
    // 高熵随机令牌：sj_mcp_ + 两个 UUID v4 去掉连字符后的 64 位十六进制。
    let token = format!(
        "{TOKEN_PREFIX}{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let token_hash = sha256_hex(token.as_bytes());
    let token_prefix = format!("{}…", &token[..TOKEN_PREFIX.len() + 4]);
    let id = uuid::Uuid::new_v4().to_string();
    let created_at = now_ms();
    let client = McpClient {
        id: id.clone(),
        name: name.clone(),
        scope: scope.clone(),
        token_prefix: token_prefix.clone(),
        created_at,
        last_used_at: None,
        revoked_at: None,
    };
    db.with_tx(|tx| {
        tx.execute(
            "INSERT INTO mcp_clients(id,name,scope,token_hash,token_prefix,created_at,last_used_at,revoked_at)
             VALUES(?1,?2,?3,?4,?5,?6,NULL,NULL)",
            params![id, name, scope, token_hash, token_prefix, created_at],
        )?;
        let summary = format!(
            "创建 MCP 授权客户端「{}」（{}）",
            name,
            if scope == "read_write" { "只读+写入" } else { "仅只读" }
        );
        insert_audit(
            tx,
            &AuditInput {
                client_id: Some(&client.id),
                client_name: &client.name,
                tool_name: "create_mcp_client",
                action_kind: "auth",
                target_kind: None,
                target_id: None,
                outcome: "ok",
                summary: &summary,
                batch_id: None,
            },
        )?;
        Ok(())
    })?;
    let config_json = build_mcp_config_json(db, &token);
    Ok(CreatedMcpClient {
        client,
        token,
        config_json,
    })
}

pub fn revoke_mcp_client(
    db: &Database,
    operation_id: &str,
    client_id: &str,
) -> Result<McpStatus> {
    let client_id = client_id.trim().to_string();
    if client_id.is_empty() {
        return Err(ApiError::validation("clientId 不能为空"));
    }
    db.execute_idempotent::<bool, _>(operation_id, "user", move |tx, _op, _batch| {
        let sql = format!("SELECT {CLIENT_COLS} FROM mcp_clients WHERE id = ?1");
        let client = tx
            .query_row(&sql, params![client_id], client_from_row)
            .optional()?
            .ok_or_else(|| ApiError::not_found(format!("MCP 客户端 {client_id} 不存在")))?;
        if client.revoked_at.is_some() {
            return Ok((false, Vec::new()));
        }
        let revoked_at = now_ms();
        tx.execute(
            "UPDATE mcp_clients SET revoked_at = ?1 WHERE id = ?2 AND revoked_at IS NULL",
            params![revoked_at, client_id],
        )?;
        let summary = format!("取消 MCP 客户端「{}」授权（可恢复）", client.name);
        insert_audit(
            tx,
            &AuditInput {
                client_id: Some(&client.id),
                client_name: &client.name,
                tool_name: "revoke_mcp_client",
                action_kind: "auth",
                target_kind: None,
                target_id: None,
                outcome: "ok",
                summary: &summary,
                batch_id: None,
            },
        )?;
        Ok((true, Vec::new()))
    })?;
    get_mcp_status(db)
}

pub fn restore_mcp_client(
    db: &Database,
    operation_id: &str,
    client_id: &str,
) -> Result<McpStatus> {
    let client_id = client_id.trim().to_string();
    if client_id.is_empty() {
        return Err(ApiError::validation("clientId 不能为空"));
    }
    db.execute_idempotent::<bool, _>(operation_id, "user", move |tx, _op, _batch| {
        let sql = format!("SELECT {CLIENT_COLS} FROM mcp_clients WHERE id = ?1");
        let client = tx
            .query_row(&sql, params![client_id], client_from_row)
            .optional()?
            .ok_or_else(|| ApiError::not_found(format!("MCP 客户端 {client_id} 不存在")))?;
        if client.revoked_at.is_none() {
            return Ok((false, Vec::new()));
        }
        tx.execute(
            "UPDATE mcp_clients SET revoked_at = NULL WHERE id = ?1 AND revoked_at IS NOT NULL",
            params![client_id],
        )?;
        let summary = format!("恢复 MCP 客户端「{}」授权", client.name);
        insert_audit(
            tx,
            &AuditInput {
                client_id: Some(&client.id),
                client_name: &client.name,
                tool_name: "restore_mcp_client",
                action_kind: "auth",
                target_kind: None,
                target_id: None,
                outcome: "ok",
                summary: &summary,
                batch_id: None,
            },
        )?;
        Ok((true, Vec::new()))
    })?;
    get_mcp_status(db)
}

pub fn update_mcp_client(
    db: &Database,
    operation_id: &str,
    client_id: &str,
    name: &str,
    scope: &str,
    rotate_token: Option<bool>,
) -> Result<UpdateMcpClientResult> {
    let operation_id = operation_id.trim();
    if operation_id.is_empty() {
        return Err(ApiError::validation("operationId 不能为空"));
    }
    let client_id = client_id.trim().to_string();
    if client_id.is_empty() {
        return Err(ApiError::validation("clientId 不能为空"));
    }
    let name = validate_client_name(name)?;
    let scope = validate_scope(scope)?;
    let should_rotate = rotate_token.unwrap_or(false);

    // 幂等缓存只存非敏感客户端快照，绝不把明文令牌写入 operations 表（v0.2.1 §4.2）。
    let (updated_client, rotated_token): (McpClient, Option<String>) = db.with_tx(|tx| {
        let existing: Option<String> = tx
            .query_row(
                "SELECT result_json FROM operations WHERE operation_id = ?1",
                params![operation_id],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(json) = existing {
            let cached: McpClient = serde_json::from_str(&json)?;
            return Ok((cached, None));
        }

        let sql = format!("SELECT {CLIENT_COLS} FROM mcp_clients WHERE id = ?1");
        let existing_client = tx
            .query_row(&sql, params![client_id], client_from_row)
            .optional()?
            .ok_or_else(|| ApiError::not_found(format!("MCP 客户端 {client_id} 不存在")))?;

        let (next_client, token_opt) = if should_rotate {
            let new_token = format!(
                "{TOKEN_PREFIX}{}{}",
                uuid::Uuid::new_v4().simple(),
                uuid::Uuid::new_v4().simple()
            );
            let new_hash = sha256_hex(new_token.as_bytes());
            let new_prefix = format!("{}…", &new_token[..TOKEN_PREFIX.len() + 4]);
            tx.execute(
                "UPDATE mcp_clients SET name = ?1, scope = ?2, token_hash = ?3, token_prefix = ?4 WHERE id = ?5",
                params![name, scope, new_hash, new_prefix, client_id],
            )?;
            let mut c = existing_client;
            c.name = name.clone();
            c.scope = scope.clone();
            c.token_prefix = new_prefix;
            (c, Some(new_token))
        } else {
            tx.execute(
                "UPDATE mcp_clients SET name = ?1, scope = ?2 WHERE id = ?3",
                params![name, scope, client_id],
            )?;
            let mut c = existing_client;
            c.name = name.clone();
            c.scope = scope.clone();
            (c, None)
        };

        let summary = format!(
            "修改 MCP 客户端「{}」（范围：{}{}{}",
            next_client.name,
            if next_client.scope == "read_write" { "只读+写入" } else { "仅只读" },
            if should_rotate { "，已更换令牌" } else { "" },
            if next_client.revoked_at.is_some() { "，保持已取消状态）" } else { "）" }
        );
        insert_audit(
            tx,
            &AuditInput {
                client_id: Some(&next_client.id),
                client_name: &next_client.name,
                tool_name: "update_mcp_client",
                action_kind: "auth",
                target_kind: None,
                target_id: None,
                outcome: "ok",
                summary: &summary,
                batch_id: None,
            },
        )?;
        let result_json = serde_json::to_string(&next_client)?;
        let batch_id = uuid::Uuid::new_v4().to_string();
        tx.execute(
            "INSERT INTO operations(operation_id, batch_id, result_json, created_at) VALUES(?1, ?2, ?3, ?4)",
            params![operation_id, batch_id, result_json, now_ms()],
        )?;
        Ok((next_client, token_opt))
    })?;
    let status = get_mcp_status(db)?;
    let config_json = rotated_token
        .as_deref()
        .map(|t| build_mcp_config_json(db, t));
    Ok(UpdateMcpClientResult {
        client: updated_client,
        status,
        token: rotated_token,
        config_json,
    })
}

pub fn delete_mcp_client(
    db: &Database,
    operation_id: &str,
    client_id: &str,
) -> Result<McpStatus> {
    let client_id = client_id.trim().to_string();
    if client_id.is_empty() {
        return Err(ApiError::validation("clientId 不能为空"));
    }
    db.execute_idempotent::<bool, _>(operation_id, "user", move |tx, _op, _batch| {
        let sql = format!("SELECT {CLIENT_COLS} FROM mcp_clients WHERE id = ?1");
        let client = tx
            .query_row(&sql, params![client_id], client_from_row)
            .optional()?
            .ok_or_else(|| ApiError::not_found(format!("MCP 客户端 {client_id} 不存在")))?;
        let summary = format!("删除 MCP 客户端「{}」授权（保留历史审计，不删便签）", client.name);
        insert_audit(
            tx,
            &AuditInput {
                client_id: None,
                client_name: &client.name,
                tool_name: "delete_mcp_client",
                action_kind: "auth",
                target_kind: None,
                target_id: None,
                outcome: "ok",
                summary: &summary,
                batch_id: None,
            },
        )?;
        tx.execute("DELETE FROM mcp_clients WHERE id = ?1", params![client_id])?;
        Ok((true, Vec::new()))
    })?;
    get_mcp_status(db)
}

// ---------------------------------------------------------------- 认证与即时生效

pub(crate) struct AuthClient {
    pub id: String,
    pub name: String,
    pub scope: String,
    pub token_hash: String,
}

/// 在同一连接/事务内复核客户端是否仍具备读取权限（用于返回结果前防撤权竞态）。
pub(crate) fn recheck_read_auth_conn(
    conn: &Connection,
    client_id: &str,
    token_hash: &str,
) -> Result<()> {
    let policy = read_mcp_policy(conn)?;
    if !policy.read_enabled_effective() {
        return Err(ApiError::new(
            "MCP_DISABLED",
            "本地 MCP 外部接入未开启或只读查询已关闭。",
        ));
    }
    let client = find_client_by_hash(conn, token_hash)?;
    let Some(client) = client else {
        return Err(ApiError::new("MCP_UNAUTHORIZED", "MCP 访问令牌无效或已更换。"));
    };
    if client.id != client_id {
        return Err(ApiError::new("MCP_UNAUTHORIZED", "MCP 客户端身份已变更。"));
    }
    if client.revoked_at.is_some() {
        return Err(ApiError::new(
            "MCP_REVOKED",
            "MCP 客户端已取消授权，可在星便签设置中恢复或重新授权。",
        ));
    }
    Ok(())
}

/// 在同一写事务内复核全局开关及客户端是否仍未撤权/未轮换/未降权（v0.2.1 §4.2）。
pub(crate) fn recheck_write_auth_conn(
    conn: &Connection,
    client_id: &str,
    token_hash: &str,
) -> Result<()> {
    let policy = read_mcp_policy(conn)?;
    if !policy.write_enabled_effective() {
        return Err(ApiError::new(
            "MCP_WRITE_NOT_AUTHORIZED",
            "外部写入开关已关闭，已拦截本次写入。",
        ));
    }
    let client = find_client_by_hash(conn, token_hash)?;
    let Some(client) = client else {
        return Err(ApiError::new("MCP_UNAUTHORIZED", "MCP 访问令牌无效或已更换。"));
    };
    if client.id != client_id {
        return Err(ApiError::new("MCP_UNAUTHORIZED", "MCP 客户端身份已变更。"));
    }
    if client.revoked_at.is_some() {
        return Err(ApiError::new(
            "MCP_REVOKED",
            "MCP 客户端已取消授权，已拦截本次写入。",
        ));
    }
    if client.scope != "read_write" {
        return Err(ApiError::new(
            "MCP_WRITE_NOT_AUTHORIZED",
            "当前客户端已被降为只读，已拦截本次写入。",
        ));
    }
    Ok(())
}

/// 每次 tools/list 与 tools/call 都实时读取 SQLite 策略与客户端表。
/// 失败时写入 `outcome='denied'` 审计日志；绝不把令牌写入日志或错误消息。
pub(crate) fn authenticate(
    db: &Database,
    token: Option<&str>,
    tool_name: &str,
    action_kind: &str,
) -> Result<AuthClient> {
    let token = token.map(str::trim).filter(|value| !value.is_empty());
    let policy = db.with_conn(|conn| read_mcp_policy(conn))?;
    if !policy.read_enabled_effective() {
        let mut client_id: Option<String> = None;
        let mut client_name = "未认证调用方".to_string();
        if let Some(token) = token {
            let hash = sha256_hex(token.as_bytes());
            if let Ok(Some(client)) = db.with_conn(|conn| find_client_by_hash(conn, &hash)) {
                client_id = Some(client.id);
                client_name = client.name;
            }
        }
        let summary = if !policy.enabled {
            "MCP 总开关未开启，拒绝访问"
        } else {
            "MCP 只读查询未开启，拒绝访问"
        };
        log_audit(
            db,
            client_id.as_deref(),
            &client_name,
            tool_name,
            action_kind,
            None,
            None,
            "denied",
            summary,
            None,
        );
        return Err(ApiError::new(
            "MCP_DISABLED",
            "本地 MCP 外部接入未开启或只读查询已关闭，请在星便签设置中开启并授权客户端。",
        ));
    }
    let Some(token) = token else {
        log_audit(
            db,
            None,
            "未认证调用方",
            tool_name,
            action_kind,
            None,
            None,
            "denied",
            "缺少 MCP 访问令牌（STELLAJOT_MCP_TOKEN）",
            None,
        );
        return Err(ApiError::new(
            "MCP_UNAUTHORIZED",
            "缺少 MCP 访问令牌（STELLAJOT_MCP_TOKEN）。",
        ));
    };
    let hash = sha256_hex(token.as_bytes());
    let client = db.with_conn(|conn| find_client_by_hash(conn, &hash))?;
    let Some(client) = client else {
        log_audit(
            db,
            None,
            "未认证调用方",
            tool_name,
            action_kind,
            None,
            None,
            "denied",
            "MCP 访问令牌无效",
            None,
        );
        return Err(ApiError::new("MCP_UNAUTHORIZED", "MCP 访问令牌无效。"));
    };
    if client.revoked_at.is_some() {
        log_audit(
            db,
            Some(&client.id),
            &client.name,
            tool_name,
            action_kind,
            None,
            None,
            "denied",
            "客户端授权已撤销，拒绝访问",
            None,
        );
        return Err(ApiError::new(
            "MCP_REVOKED",
            "MCP 客户端已取消授权，可在星便签设置中恢复或重新授权。",
        ));
    }
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE mcp_clients SET last_used_at = ?1 WHERE id = ?2",
            params![now_ms(), client.id],
        )?;
        Ok(())
    })?;
    Ok(AuthClient {
        id: client.id,
        name: client.name,
        scope: client.scope,
        token_hash: hash,
    })
}

// ---------------------------------------------------------------- 公共可见性辅助

pub(crate) fn is_public_note(note: &Note) -> bool {
    note.deleted_at.is_none() && !note.local_only && note.searchable
}

pub(crate) fn is_public_item_self(item: &Item) -> bool {
    item.deleted_at.is_none() && !item.local_only && item.searchable
}

pub(crate) fn load_note(db: &Database, id: &str) -> Result<Option<Note>> {
    db.with_conn(|conn| crate::storage::writer::fetch_note(conn, id))
}

pub(crate) fn load_item(db: &Database, id: &str) -> Result<Option<Item>> {
    db.with_conn(|conn| crate::storage::writer::fetch_item(conn, id))
}

pub(crate) fn public_note(db: &Database, id: &str) -> Result<Option<Note>> {
    Ok(load_note(db, id)?.filter(is_public_note))
}

pub(crate) fn public_item(db: &Database, id: &str) -> Result<Option<Item>> {
    let Some(item) = load_item(db, id)? else {
        return Ok(None);
    };
    if !is_public_item_self(&item) {
        return Ok(None);
    }
    if let Some(note_id) = item.note_id.as_deref() {
        if public_note(db, note_id)?.is_none() {
            return Ok(None);
        }
    }
    Ok(Some(item))
}

pub(crate) fn public_attachment(conn: &Connection, id: &str) -> Result<bool> {
    let row: Option<(Option<i64>, Option<String>, i64)> = conn
        .query_row(
            "SELECT deleted_at, note_id, ocr_external_blocked FROM attachments WHERE id = ?1",
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let Some((deleted_at, Some(note_id), ocr_external_blocked)) = row else {
        return Ok(false);
    };
    if deleted_at.is_some() || ocr_external_blocked != 0 {
        return Ok(false);
    }
    let visible: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM notes WHERE id = ?1 AND deleted_at IS NULL AND local_only = 0 AND searchable = 1",
            params![note_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(visible.is_some())
}

/// 附件存在、未删除且宿主便签公开可见（用于删除附件等不依赖 OCR 外发权限的操作）。
pub(crate) fn public_attachment_record(
    db: &Database,
    id: &str,
) -> Result<Option<crate::storage::models::Attachment>> {
    let att = db.with_conn(|conn| crate::storage::writer::fetch_attachment(conn, id))?;
    let Some(att) = att else {
        return Ok(None);
    };
    if att.deleted_at.is_some() {
        return Ok(None);
    }
    let Some(note_id) = att.note_id.as_deref() else {
        return Ok(None);
    };
    if public_note(db, note_id)?.is_none() {
        return Ok(None);
    }
    Ok(Some(att))
}

pub(crate) fn is_public_record(db: &Database, kind: &str, id: &str) -> Result<bool> {
    match kind {
        "note" => Ok(public_note(db, id)?.is_some()),
        "item" => Ok(public_item(db, id)?.is_some()),
        "attachment" => db.with_conn(|conn| public_attachment(conn, id)),
        _ => Ok(false),
    }
}

// ---------------------------------------------------------------- 写入提案

fn read_write_request(conn: &Connection, id: &str) -> Result<Option<McpWriteRequest>> {
    let sql = format!("SELECT {REQUEST_COLS} FROM mcp_write_requests WHERE id = ?1");
    Ok(conn
        .query_row(&sql, params![id], write_request_from_row)
        .optional()?)
}

#[allow(dead_code)]
pub(crate) struct NewWriteRequest<'a> {
    pub client_id: &'a str,
    pub client_name: &'a str,
    pub tool_name: &'a str,
    pub action_type: &'a str,
    pub target_kind: &'a str,
    pub target_id: Option<&'a str>,
    pub base_version: Option<i64>,
    pub before_json: Option<&'a str>,
    pub after_json: &'a str,
    pub diff_summary: &'a str,
    pub payload_json: &'a str,
    pub reason: Option<&'a str>,
}

#[allow(dead_code)]
pub(crate) fn enqueue_write_request(
    db: &Database,
    input: NewWriteRequest<'_>,
) -> Result<McpWriteRequest> {
    let id = uuid::Uuid::new_v4().to_string();
    let created_at = now_ms();
    let reason = input
        .reason
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| truncate_chars(value, 200));
    db.with_tx(|tx| {
        tx.execute(
            "INSERT INTO mcp_write_requests(id,client_id,client_name,action_type,target_kind,target_id,base_version,before_json,after_json,diff_summary,payload_json,reason,status,applied_batch_id,applied_target_id,created_at,resolved_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,'pending',NULL,NULL,?13,NULL)",
            params![
                id,
                input.client_id,
                input.client_name,
                input.action_type,
                input.target_kind,
                input.target_id,
                input.base_version,
                input.before_json,
                input.after_json,
                input.diff_summary,
                input.payload_json,
                reason,
                created_at
            ],
        )?;
        let summary = format!("提交待审批写入提案：{}", input.diff_summary);
        insert_audit(
            tx,
            &AuditInput {
                client_id: Some(input.client_id),
                client_name: input.client_name,
                tool_name: input.tool_name,
                action_kind: "propose_write",
                target_kind: Some(input.target_kind),
                target_id: input.target_id,
                outcome: "pending_approval",
                summary: &summary,
                batch_id: None,
            },
        )?;
        read_write_request(tx, &id)?.ok_or_else(|| ApiError::internal("写入提案保存后不可见"))
    })
}

pub fn list_mcp_write_requests(
    db: &Database,
    status: Option<&str>,
    limit: Option<i64>,
) -> Result<Vec<McpWriteRequest>> {
    let status = status.map(str::trim).filter(|value| !value.is_empty());
    if let Some(value) = status {
        if !matches!(value, "pending" | "approved" | "rejected" | "undone") {
            return Err(ApiError::validation(format!(
                "未知的写入提案状态：{value}（需为 pending / approved / rejected / undone）"
            )));
        }
    }
    let limit = limit.unwrap_or(50).clamp(1, 200);
    db.with_conn(|conn| {
        if let Some(status) = status {
            let sql = format!(
                "SELECT {REQUEST_COLS} FROM mcp_write_requests WHERE status = ?1 ORDER BY created_at DESC, rowid DESC LIMIT ?2"
            );
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map(params![status, limit], write_request_from_row)?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        } else {
            let sql = format!(
                "SELECT {REQUEST_COLS} FROM mcp_write_requests ORDER BY created_at DESC, rowid DESC LIMIT ?1"
            );
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map(params![limit], write_request_from_row)?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        }
    })
}

pub fn list_mcp_audit_log(db: &Database, limit: Option<i64>) -> Result<Vec<McpAuditEntry>> {
    let limit = limit.unwrap_or(50).clamp(1, 200);
    db.with_conn(|conn| {
        let sql = format!(
            "SELECT {AUDIT_COLS} FROM mcp_audit_log ORDER BY created_at DESC, rowid DESC LIMIT ?1"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params![limit], audit_from_row)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    })
}

enum ApprovalAction {
    CreateNote {
        body: String,
        day: Option<String>,
        color: String,
    },
    UpdateNote {
        note_id: String,
        base_version: i64,
        body: Option<String>,
        day: Option<String>,
        color: Option<String>,
    },
    CreateTask {
        title: String,
        plan_day: Option<String>,
        due_day: Option<String>,
        due_at: Option<i64>,
        remind_at: Option<i64>,
        note_id: Option<String>,
    },
    CompleteTask {
        item_id: String,
        base_version: i64,
    },
}

fn payload_str(payload: &Value, key: &str) -> Result<Option<String>> {
    match payload.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        _ => Err(ApiError::validation(format!("写入提案字段 {key} 类型无效"))),
    }
}

fn payload_i64(payload: &Value, key: &str) -> Result<Option<i64>> {
    match payload.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_i64()
            .map(Some)
            .ok_or_else(|| ApiError::validation(format!("写入提案字段 {key} 类型无效"))),
    }
}

fn parse_approval_action(request: &McpWriteRequest) -> Result<ApprovalAction> {
    let payload: Value = serde_json::from_str(&request.payload_json)?;
    match request.action_type.as_str() {
        "create_note" => Ok(ApprovalAction::CreateNote {
            body: payload_str(&payload, "body")?.unwrap_or_default(),
            day: payload_str(&payload, "day")?,
            color: payload_str(&payload, "color")?.unwrap_or_else(|| "none".to_string()),
        }),
        "update_note" => Ok(ApprovalAction::UpdateNote {
            note_id: request
                .target_id
                .clone()
                .or(payload_str(&payload, "noteId")?)
                .unwrap_or_default(),
            base_version: request
                .base_version
                .or(payload_i64(&payload, "baseVersion")?)
                .unwrap_or(0),
            body: payload_str(&payload, "body")?,
            day: payload_str(&payload, "day")?,
            color: payload_str(&payload, "color")?,
        }),
        "create_task" => Ok(ApprovalAction::CreateTask {
            title: payload_str(&payload, "title")?.unwrap_or_default(),
            plan_day: payload_str(&payload, "planDay")?,
            due_day: payload_str(&payload, "dueDay")?,
            due_at: payload_i64(&payload, "dueAt")?,
            remind_at: payload_i64(&payload, "remindAt")?,
            note_id: payload_str(&payload, "noteId")?,
        }),
        "complete_task" => Ok(ApprovalAction::CompleteTask {
            item_id: request
                .target_id
                .clone()
                .or(payload_str(&payload, "itemId")?)
                .unwrap_or_default(),
            base_version: request
                .base_version
                .or(payload_i64(&payload, "baseVersion")?)
                .unwrap_or(0),
        }),
        other => Err(ApiError::validation(format!(
            "未知的写入提案类型：{other}"
        ))),
    }
}

fn operation_result_target(db: &Database, operation_id: &str) -> Result<Option<(String, i64)>> {
    let raw: Option<String> = db.with_conn(|conn| {
        Ok(conn
            .query_row(
                "SELECT result_json FROM operations WHERE operation_id = ?1",
                params![operation_id],
                |row| row.get(0),
            )
            .optional()?)
    })?;
    let Some(raw) = raw else {
        return Ok(None);
    };
    let value: Value = serde_json::from_str(&raw)?;
    let id = value.get("id").and_then(Value::as_str).map(str::to_string);
    let version = value.get("version").and_then(Value::as_i64);
    Ok(match (id, version) {
        (Some(id), Some(version)) => Some((id, version)),
        _ => None,
    })
}

fn decision_result(
    request: McpWriteRequest,
    target_id: &str,
    target_version: Option<i64>,
) -> McpWriteDecisionResult {
    McpWriteDecisionResult {
        target_kind: request.target_kind.clone(),
        target_id: target_id.to_string(),
        request,
        target_version,
    }
}

pub fn approve_mcp_write_request(
    db: &Database,
    operation_id: &str,
    request_id: &str,
) -> Result<McpWriteDecisionResult> {
    let op = operation_id.trim();
    if op.is_empty() {
        return Err(ApiError::validation("operationId 不能为空"));
    }
    if op.len() > 200 {
        return Err(ApiError::validation("operationId 过长（最多 200 字节）"));
    }
    let request_id = request_id.trim();
    if request_id.is_empty() {
        return Err(ApiError::validation("requestId 不能为空"));
    }
    let request = db.with_conn(|conn| read_write_request(conn, request_id))?
        .ok_or_else(|| ApiError::not_found(format!("写入提案 {request_id} 不存在")))?;
    if request.status == "approved" {
        // 同一 operationId 的重放：返回既有结果，不重复执行写入。
        let existing_batch = db.batch_id_for_operation(op)?;
        let target_id = request.applied_target_id.clone().unwrap_or_default();
        if existing_batch.is_some()
            && existing_batch.as_deref() == request.applied_batch_id.as_deref()
            && !target_id.is_empty()
        {
            let version = operation_result_target(db, op)?.and_then(|(id, version)| {
                (id == target_id).then_some(version)
            });
            return Ok(decision_result(request, &target_id, version));
        }
        return Err(ApiError::validation(format!(
            "仅待审批的写入提案可批准（当前状态：{}）",
            request.status
        )));
    }
    if request.status != "pending" {
        return Err(ApiError::validation(format!(
            "仅待审批的写入提案可批准（当前状态：{}）",
            request.status
        )));
    }
    // 崩溃补偿：若同 operationId 已在底层完成写入但提案状态尚未更新，直接补齐 approved 状态与审计。
    if let Some(existing_batch) = db.batch_id_for_operation(op)? {
        if let Some((recovered_id, recovered_version)) = operation_result_target(db, op)? {
            let resolved_at = now_ms();
            let summary = format!(
                "补齐已执行外部写入提案状态（{}）：{}",
                request.action_type,
                truncate_chars(&request.diff_summary, 220)
            );
            db.with_tx(|tx| {
                tx.execute(
                    "UPDATE mcp_write_requests
                     SET status = 'approved', applied_batch_id = ?1, applied_target_id = ?2, resolved_at = ?3
                     WHERE id = ?4 AND status = 'pending'",
                    params![existing_batch, recovered_id, resolved_at, request_id],
                )?;
                insert_audit(
                    tx,
                    &AuditInput {
                        client_id: Some(&request.client_id),
                        client_name: &request.client_name,
                        tool_name: "approve_mcp_write_request",
                        action_kind: "approve_write",
                        target_kind: Some(&request.target_kind),
                        target_id: Some(&recovered_id),
                        outcome: "ok",
                        summary: &summary,
                        batch_id: Some(&existing_batch),
                    },
                )?;
                Ok(())
            })?;
            let updated = db
                .with_conn(|conn| read_write_request(conn, request_id))?
                .ok_or_else(|| ApiError::internal("写入提案批准后不可见"))?;
            return Ok(decision_result(updated, &recovered_id, Some(recovered_version)));
        }
    }
    let action = parse_approval_action(&request)?;

    let outcome = (|| -> Result<(String, String, i64)> {
        match action {
            ApprovalAction::CreateNote { body, day, color } => {
                if body.trim().is_empty() {
                    return Err(ApiError::validation("便签正文不能为空"));
                }
                let note = db.create_note(
                    op,
                    crate::storage::models::CreateNoteInput {
                        title: String::new(),
                        body,
                        day,
                        color,
                        pinned_to_library: false,
                        tags: Vec::new(),
                        local_only: false,
                        searchable: true,
                    },
                )?;
                Ok(("note".to_string(), note.id, note.version))
            }
            ApprovalAction::UpdateNote {
                note_id,
                base_version,
                body,
                day,
                color,
            } => {
                let current = public_note(db, &note_id)?
                    .ok_or_else(|| ApiError::not_found("便签不存在"))?;
                if current.version != base_version {
                    return Err(ApiError::conflict(current.version));
                }
                if body.is_none() && day.is_none() && color.is_none() {
                    return Err(ApiError::validation("更新提案没有任何修改内容"));
                }
                if body.as_ref().is_some_and(|value| value.trim().is_empty()) {
                    return Err(ApiError::validation("便签正文不能为空"));
                }
                let note = db.update_note(
                    op,
                    &note_id,
                    base_version,
                    NotePatch {
                        body,
                        day,
                        color,
                        ..Default::default()
                    },
                )?;
                Ok(("note".to_string(), note.id, note.version))
            }
            ApprovalAction::CreateTask {
                title,
                plan_day,
                due_day,
                due_at,
                remind_at,
                note_id,
            } => {
                if title.trim().is_empty() {
                    return Err(ApiError::validation("待办标题不能为空"));
                }
                if due_day.is_some() && due_at.is_some() {
                    return Err(ApiError::validation("dueDay 与 dueAt 只能二选一"));
                }
                if let Some(note_id) = note_id.as_deref() {
                    if public_note(db, note_id)?.is_none() {
                        return Err(ApiError::not_found("来源便签不存在"));
                    }
                }
                let tz = db.with_conn(|conn| crate::storage::app_tz(conn))?;
                let item = db.create_item(
                    op,
                    crate::storage::models::CreateItemInput {
                        note_id,
                        kind: crate::storage::models::ItemKind::Todo,
                        title,
                        original_day: plan_day.clone(),
                        plan_day,
                        due_day,
                        due_at,
                        remind_at,
                        tz,
                        local_only: false,
                        searchable: true,
                        ..Default::default()
                    },
                )?;
                Ok(("item".to_string(), item.id, item.version))
            }
            ApprovalAction::CompleteTask {
                item_id,
                base_version,
            } => {
                let current = public_item(db, &item_id)?
                    .ok_or_else(|| ApiError::not_found("待办不存在"))?;
                if current.version != base_version {
                    return Err(ApiError::conflict(current.version));
                }
                if current.status == ItemStatus::Done {
                    return Err(ApiError::validation("待办已完成"));
                }
                let item = db.complete_item(op, &item_id, base_version)?;
                Ok(("item".to_string(), item.id, item.version))
            }
        }
    })();

    let (target_kind, target_id, target_version) = match outcome {
        Ok(value) => value,
        Err(error) => {
            let summary = format!(
                "批准写入提案失败：{}",
                truncate_chars(&error.message, 200)
            );
            log_audit(
                db,
                Some(&request.client_id),
                &request.client_name,
                "approve_mcp_write_request",
                "approve_write",
                Some(&request.target_kind),
                request.applied_target_id.as_deref().or(request.target_id.as_deref()),
                "error",
                &summary,
                None,
            );
            return Err(error);
        }
    };

    let batch_id = db
        .batch_id_for_operation(op)?
        .ok_or_else(|| ApiError::internal("写入完成但无法反查操作批次"))?;
    let resolved_at = now_ms();
    let summary = format!(
        "批准并执行外部写入提案（{}）：{}",
        request.action_type,
        truncate_chars(&request.diff_summary, 220)
    );
    let tx_result = db.with_tx(|tx| {
        let changed = tx.execute(
            "UPDATE mcp_write_requests
             SET status = 'approved', applied_batch_id = ?1, applied_target_id = ?2, resolved_at = ?3
             WHERE id = ?4 AND status = 'pending'",
            params![batch_id, target_id, resolved_at, request_id],
        )?;
        if changed == 0 {
            return Err(ApiError::validation("写入提案状态已变化，无法批准"));
        }
        insert_audit(
            tx,
            &AuditInput {
                client_id: Some(&request.client_id),
                client_name: &request.client_name,
                tool_name: "approve_mcp_write_request",
                action_kind: "approve_write",
                target_kind: Some(&target_kind),
                target_id: Some(&target_id),
                outcome: "ok",
                summary: &summary,
                batch_id: Some(&batch_id),
            },
        )?;
        Ok(())
    });
    if let Err(error) = tx_result {
        log_audit(
            db,
            Some(&request.client_id),
            &request.client_name,
            "approve_mcp_write_request",
            "approve_write",
            Some(&target_kind),
            Some(&target_id),
            "error",
            &format!("批准写入后更新提案状态失败：{}", error.message),
            Some(&batch_id),
        );
        return Err(error);
    }
    let updated = db
        .with_conn(|conn| read_write_request(conn, request_id))?
        .ok_or_else(|| ApiError::internal("写入提案批准后不可见"))?;
    Ok(decision_result(updated, &target_id, Some(target_version)))
}

pub fn reject_mcp_write_request(
    db: &Database,
    operation_id: &str,
    request_id: &str,
) -> Result<McpWriteRequest> {
    let request_id = request_id.trim().to_string();
    if request_id.is_empty() {
        return Err(ApiError::validation("requestId 不能为空"));
    }
    db.execute_idempotent::<McpWriteRequest, _>(operation_id, "user", move |tx, _op, _batch| {
        let request = read_write_request(tx, &request_id)?
            .ok_or_else(|| ApiError::not_found(format!("写入提案 {request_id} 不存在")))?;
        if request.status != "pending" {
            return Err(ApiError::validation(format!(
                "仅待审批的写入提案可拒绝（当前状态：{}）",
                request.status
            )));
        }
        let resolved_at = now_ms();
        tx.execute(
            "UPDATE mcp_write_requests SET status = 'rejected', resolved_at = ?1
             WHERE id = ?2 AND status = 'pending'",
            params![resolved_at, request_id],
        )?;
        let summary = format!("拒绝外部写入提案：{}", truncate_chars(&request.diff_summary, 220));
        insert_audit(
            tx,
            &AuditInput {
                client_id: Some(&request.client_id),
                client_name: &request.client_name,
                tool_name: "reject_mcp_write_request",
                action_kind: "reject_write",
                target_kind: Some(&request.target_kind),
                target_id: request.target_id.as_deref(),
                outcome: "ok",
                summary: &summary,
                batch_id: None,
            },
        )?;
        let updated = read_write_request(tx, &request_id)?
            .ok_or_else(|| ApiError::internal("写入提案拒绝后不可见"))?;
        Ok((updated, Vec::new()))
    })
}

pub fn undo_mcp_write_request(db: &Database, request_id: &str) -> Result<UndoResult> {
    let request_id = request_id.trim();
    if request_id.is_empty() {
        return Err(ApiError::validation("requestId 不能为空"));
    }
    let request = db.with_conn(|conn| read_write_request(conn, request_id))?
        .ok_or_else(|| ApiError::not_found(format!("写入提案 {request_id} 不存在")))?;
    if request.status != "approved" {
        return Err(ApiError::validation(format!(
            "仅已批准且未撤销的写入可撤销（当前状态：{}）",
            request.status
        )));
    }
    let Some(batch_id) = request.applied_batch_id.clone() else {
        return Err(ApiError::validation("该写入提案缺少可撤销批次"));
    };
    let undo = match db.undo_batch(&batch_id) {
        Ok(result) => result,
        Err(error) => {
            log_audit(
                db,
                Some(&request.client_id),
                &request.client_name,
                "undo_mcp_write_request",
                "undo_write",
                Some(&request.target_kind),
                request.applied_target_id.as_deref().or(request.target_id.as_deref()),
                "error",
                &format!("撤销外部写入失败：{}", truncate_chars(&error.message, 200)),
                Some(&batch_id),
            );
            return Err(error);
        }
    };
    let resolved_at = now_ms();
    let summary = format!(
        "撤销已批准的外部写入（{}，撤销批次 {}）",
        request.action_type, undo.undo_batch_id
    );
    db.with_tx(|tx| {
        let changed = tx.execute(
            "UPDATE mcp_write_requests SET status = 'undone', resolved_at = ?1
             WHERE id = ?2 AND status = 'approved'",
            params![resolved_at, request_id],
        )?;
        if changed == 0 {
            return Err(ApiError::validation("写入提案状态已变化，无法撤销"));
        }
        insert_audit(
            tx,
            &AuditInput {
                client_id: Some(&request.client_id),
                client_name: &request.client_name,
                tool_name: "undo_mcp_write_request",
                action_kind: "undo_write",
                target_kind: Some(&request.target_kind),
                target_id: request.applied_target_id.as_deref().or(request.target_id.as_deref()),
                outcome: "ok",
                summary: &summary,
                batch_id: Some(&batch_id),
            },
        )?;
        Ok(())
    })?;
    Ok(undo)
}


