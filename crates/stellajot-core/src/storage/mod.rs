pub mod attachments;
pub mod backup;
pub mod migrations;
pub mod models;
pub mod policy;
pub mod portable;
pub mod daily;
pub mod search;
pub mod undo;
pub mod writer;
pub mod zip_archive;

use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, RwLock};
use std::time::Duration;

use crate::error::{ApiError, Result};
use crate::util::{now_ms, DEFAULT_TZ};
use models::{
    Bootstrap, DomainEvent, DomainEventName, ExternalContentRevision, HistoryEntry, SettingEntry,
};

pub const INTERNAL_MCP_CONTENT_REVISION_KEY: &str = "internal.mcp_content_revision";

#[derive(Debug, Clone)]
pub struct McpWriteGuard {
    pub client_id: String,
    pub token_hash: String,
}

thread_local! {
    static ACTIVE_MCP_WRITE_GUARD: RefCell<Option<McpWriteGuard>> = const { RefCell::new(None) };
}

pub fn with_mcp_write_guard<T>(guard: McpWriteGuard, f: impl FnOnce() -> T) -> T {
    struct Reset(Option<McpWriteGuard>);
    impl Drop for Reset {
        fn drop(&mut self) {
            ACTIVE_MCP_WRITE_GUARD.with(|slot| {
                *slot.borrow_mut() = self.0.take();
            });
        }
    }
    let prev = ACTIVE_MCP_WRITE_GUARD.with(|slot| slot.borrow_mut().replace(guard));
    let _reset = Reset(prev);
    f()
}

fn current_mcp_write_guard() -> Option<McpWriteGuard> {
    ACTIVE_MCP_WRITE_GUARD.with(|slot| slot.borrow().clone())
}

static DB_GENERATION_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn current_db_generation() -> u64 {
    DB_GENERATION_SEQ.load(Ordering::SeqCst)
}

pub fn bump_db_generation() -> u64 {
    DB_GENERATION_SEQ.fetch_add(1, Ordering::SeqCst).saturating_add(1)
}

pub trait EventSink: Send + Sync {
    fn emit(&self, event: DomainEvent);
}

pub struct Database {
    pub(crate) path: PathBuf,
    pub(crate) data_dir: PathBuf,
    pub(crate) writer: Mutex<Connection>,
    pub(crate) event_sink: RwLock<Option<Arc<dyn EventSink>>>,
    /// 写事务提交成功后的非阻塞通知钩子（用于后台调度器，如每日自动备份）。
    pub(crate) after_write_hook: RwLock<Option<Arc<dyn Fn() + Send + Sync>>>,
}

impl Database {
    pub fn open(path: impl AsRef<Path>, data_dir: impl AsRef<Path>) -> Result<Self> {
        let path = path.as_ref().to_path_buf();
        let data_dir = data_dir.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::create_dir_all(&data_dir)?;
        let mut conn = Connection::open(&path)?;
        configure_connection(&conn, true)?;
        // v1.3 / v12 数据迁移前先建立完整可回退快照（含私密附件密文）；同一轮升级不重复堆叠快照。
        let snapshot_v13 = migrations::create_v13_snapshot(&conn, &data_dir)?;
        let snapshot_v12 = if snapshot_v13.is_some() {
            None
        } else {
            migrations::create_v12_snapshot(&conn, &data_dir)?
        };
        migrations::migrate(&mut conn)?;
        if let Some(snapshot_path) = snapshot_v13 {
            let snapshot_text = serde_json::to_string(&snapshot_path.to_string_lossy().to_string())?;
            conn.execute(
                "INSERT INTO settings(key,value_json) VALUES('migration.v13_snapshot',?1)
                 ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
                params![snapshot_text],
            )?;
            conn.execute(
                "INSERT INTO settings(key,value_json) VALUES('migration.v13_migrated_at',?1)
                 ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
                params![now_ms().to_string()],
            )?;
        }
        if let Some(snapshot_path) = snapshot_v12 {
            let snapshot_text = serde_json::to_string(&snapshot_path.to_string_lossy().to_string())?;
            conn.execute(
                "INSERT INTO settings(key,value_json) VALUES('migration.v12_snapshot',?1)
                 ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
                params![snapshot_text],
            )?;
            conn.execute(
                "INSERT INTO settings(key,value_json) VALUES('migration.v12_migrated_at',?1)
                 ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
                params![now_ms().to_string()],
            )?;
        }
        Ok(Self {
            path,
            data_dir,
            writer: Mutex::new(conn),
            event_sink: RwLock::new(None),
            after_write_hook: RwLock::new(None),
        })
    }

    pub fn open_in_memory(data_dir: impl AsRef<Path>) -> Result<Self> {
        let data_dir = data_dir.as_ref().to_path_buf();
        std::fs::create_dir_all(&data_dir)?;
        let mut conn = Connection::open_in_memory()?;
        configure_connection(&conn, false)?;
        migrations::migrate(&mut conn)?;
        Ok(Self {
            path: PathBuf::new(),
            data_dir,
            writer: Mutex::new(conn),
            event_sink: RwLock::new(None),
            after_write_hook: RwLock::new(None),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn schema_version(&self) -> Result<i64> {
        let conn = self.conn();
        migrations::schema_version(&conn)
    }

    pub(crate) fn conn(&self) -> MutexGuard<'_, Connection> {
        self.writer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn set_event_sink(&self, sink: Arc<dyn EventSink>) {
        if let Ok(mut guard) = self.event_sink.write() {
            *guard = Some(sink);
        }
    }

    pub fn clear_event_sink(&self) {
        if let Ok(mut guard) = self.event_sink.write() {
            *guard = None;
        }
    }

    /// 注册写事务提交后的非阻塞通知（后台调度器使用；钩子实现不得阻塞写路径）。
    pub fn set_after_write_hook(&self, hook: Arc<dyn Fn() + Send + Sync>) {
        if let Ok(mut guard) = self.after_write_hook.write() {
            *guard = Some(hook);
        }
    }

    fn notify_after_write(&self) {
        let hook = self
            .after_write_hook
            .read()
            .ok()
            .and_then(|guard| guard.as_ref().cloned());
        if let Some(hook) = hook {
            hook();
        }
    }

    pub(crate) fn emit(&self, event: DomainEvent) {
        let sink = self
            .event_sink
            .read()
            .ok()
            .and_then(|guard| guard.as_ref().cloned());
        if let Some(sink) = sink {
            sink.emit(event);
        }
    }

    pub(crate) fn emit_all(&self, events: Vec<DomainEvent>) {
        for event in events {
            self.emit(event);
        }
    }

    /// 所有变更的唯一入口：单个串行写连接 + 单事务 + 整次请求幂等。
    ///
    /// `f` 返回业务结果和需要在提交后广播的事件。若 `operation_id` 已存在，
    /// 直接反序列化上次结果返回，绝不重复写业务表或历史。
    pub(crate) fn execute_idempotent<T, F>(
        &self,
        operation_id: &str,
        _actor: &str,
        f: F,
    ) -> Result<T>
    where
        T: Serialize + DeserializeOwned,
        F: FnOnce(&Transaction<'_>, &str, &str) -> Result<(T, Vec<DomainEvent>)>,
    {
        let operation_id = operation_id.trim();
        if operation_id.is_empty() {
            return Err(ApiError::validation("operationId 不能为空"));
        }
        if operation_id.len() > 200 {
            return Err(ApiError::validation("operationId 过长（最多 200 字节）"));
        }

        let mut conn = self.conn();
        let mcp_guard = current_mcp_write_guard();
        let tx = if mcp_guard.is_some() {
            conn.transaction_with_behavior(TransactionBehavior::Immediate)?
        } else {
            conn.transaction()?
        };

        let existing: Option<String> = tx
            .query_row(
                "SELECT result_json FROM operations WHERE operation_id = ?1",
                params![operation_id],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(result_json) = existing {
            if let Some(ref guard) = mcp_guard {
                crate::mcp::recheck_write_auth_conn(&tx, &guard.client_id, &guard.token_hash)?;
            }
            let value: T = serde_json::from_str(&result_json)?;
            // tx 在 drop 时回滚；重放不产生任何写入，也不递增修订号。
            return Ok(value);
        }

        if let Some(ref guard) = mcp_guard {
            crate::mcp::recheck_write_auth_conn(&tx, &guard.client_id, &guard.token_hash)?;
        }

        let batch_id = uuid::Uuid::new_v4().to_string();
        let (value, events) = f(&tx, operation_id, &batch_id)?;
        let result_json = serde_json::to_string(&value)?;
        tx.execute(
            "INSERT INTO operations(operation_id, batch_id, result_json, created_at) VALUES(?1, ?2, ?3, ?4)",
            params![operation_id, batch_id, result_json, now_ms()],
        )?;
        // v0.2.1 §3.1：仅当 MCP 写操作真正产生业务变更（非重放命中、非空操作、未回滚）时，
        // 在同一事务内递增 internal.mcp_content_revision 一次。
        if mcp_guard.is_some() && !events.is_empty() {
            increment_external_content_revision(&tx)?;
        }
        tx.commit()?;
        drop(conn);
        self.emit_all(events);
        // 持久化变更提交成功后通知后台调度器（非阻塞；每日首次变更触发自动备份）。
        self.notify_after_write();
        Ok(value)
    }

    /// 只读查询也可以走同一连接，保证内存数据库与文件数据库行为一致。
    pub fn with_conn<T>(&self, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let conn = self.conn();
        f(&conn)
    }

    /// 非幂等场景（启动自检、任务认领）使用的单事务写入口。
    pub fn with_tx<T>(&self, f: impl FnOnce(&Transaction<'_>) -> Result<T>) -> Result<T> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let value = f(&tx)?;
        tx.commit()?;
        Ok(value)
    }

    pub fn get_settings(&self) -> Result<Vec<SettingEntry>> {
        self.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT key, value_json FROM settings WHERE key NOT LIKE 'internal.%' ORDER BY key",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok(SettingEntry {
                    key: row.get(0)?,
                    value_json: row.get(1)?,
                })
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    pub fn get_external_content_revision(&self) -> Result<ExternalContentRevision> {
        let revision = self.with_conn(read_external_content_revision)?;
        Ok(ExternalContentRevision {
            db_generation: current_db_generation(),
            revision,
        })
    }

    pub fn get_setting_json(&self, key: &str) -> Result<Option<Value>> {
        self.with_conn(|conn| read_setting(conn, key))
    }

    pub fn bootstrap(&self) -> Result<Bootstrap> {
        self.with_conn(|conn| {
            let schema_version = migrations::schema_version(conn)?;
            let note_count = count_where(conn, "notes", "deleted_at IS NULL")?;
            let item_count = count_where(conn, "items", "deleted_at IS NULL")?;
            let pending_proposal_count =
                count_where(conn, "proposals", "status = 'pending'")?;
            let mut stmt = conn.prepare(
                "SELECT key, value_json FROM settings WHERE key NOT LIKE 'internal.%' ORDER BY key",
            )?;
            let settings = stmt
                .query_map([], |row| {
                    Ok(SettingEntry {
                        key: row.get(0)?,
                        value_json: row.get(1)?,
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(Bootstrap {
                schema_version,
                note_count,
                item_count,
                pending_proposal_count,
                settings,
            })
        })
    }

    pub fn set_setting(&self, operation_id: &str, key: &str, value_json: &str) -> Result<SettingEntry> {
        let parsed: Value = serde_json::from_str(value_json)
            .map_err(|e| ApiError::validation(format!("设置值必须是合法 JSON：{e}")))?;
        if key.trim().is_empty() {
            return Err(ApiError::validation("设置键不能为空"));
        }
        if key.trim().starts_with("internal.") {
            return Err(ApiError::validation("禁止修改内部保留设置键"));
        }
        let key = key.to_string();
        let value_json = serde_json::to_string(&parsed)?;
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            let before = read_setting(tx, &key)?;
            tx.execute(
                "INSERT INTO settings(key, value_json) VALUES(?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
                params![key, value_json],
            )?;
            let after = read_setting(tx, &key)?;
            record_history(
                tx,
                op,
                batch,
                "user",
                "setting",
                &key,
                None,
                None,
                before.clone(),
                after.clone(),
            )?;
            // 任意设置变更（AI/主题/提醒音效/颜色等）都广播 policy:changed，让首页、快捷浮窗、独立窗与提醒窗即时同步。
            let events = vec![DomainEvent::new(DomainEventName::Policy, &key, 0)];
            Ok((
                SettingEntry {
                    key,
                    value_json,
                },
                events,
            ))
        })
    }

    pub fn set_ai_mode(&self, operation_id: &str, mode: &str) -> Result<SettingEntry> {
        let mode = match mode {
            "smart" | "ondemand" | "local" => mode.to_string(),
            other => {
                return Err(ApiError::validation(format!(
                    "AI 模式必须是 smart / ondemand / local，收到 {other}"
                )))
            }
        };
        self.execute_idempotent(operation_id, "user", move |tx, op, batch| {
            let before = read_setting(tx, "ai.mode")?
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_else(|| "local".to_string());
            let old_rank = mode_rank(&before);
            let new_rank = mode_rank(&mode);
            tx.execute(
                "INSERT INTO settings(key, value_json) VALUES('ai.mode', ?1)
                 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
                params![serde_json::to_string(&mode)?],
            )?;
            // 记录用户是否明确选择过纯本地：仅用于首次配置 Key 时是否自动推荐按需模式。
            tx.execute(
                "INSERT INTO settings(key, value_json) VALUES('ai.local_locked', ?1)
                 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
                params![if mode == "local" { "true" } else { "false" }],
            )?;
            let mut events = Vec::new();
            let mut version = 0i64;
            if new_rank < old_rank {
                version = policy::bump_policy_version(
                    tx,
                    &format!("AI 模式由 {before} 降级为 {mode}"),
                    now_ms(),
                )?;
            }
            // 无论升级还是降级都广播策略事件，确保所有窗口即时同步模式。
            events.push(DomainEvent::new(DomainEventName::Policy, "ai.mode", version));
            let after = read_setting(tx, "ai.mode")?;
            record_history(
                tx,
                op,
                batch,
                "user",
                "setting",
                "ai.mode",
                None,
                None,
                Some(Value::String(before)),
                after,
            )?;
            Ok((
                SettingEntry {
                    key: "ai.mode".to_string(),
                    value_json: serde_json::to_string(&mode)?,
                },
                events,
            ))
        })
    }

    /// 用户主动清理旧助手凭据后，清空 `settings` 中残留的 `ai.key_ref` / `ai.key_mask`。
    /// 不删除任何用户记录，也不记录明文凭据；同一 operationId 幂等。
    pub fn clear_legacy_credential_settings(&self, operation_id: &str) -> Result<()> {
        let op = operation_id.trim().to_string();
        let value = self.execute_idempotent::<bool, _>(&op, "user", move |tx, op, batch| {
            let before = serde_json::json!({
                "keyRef": read_setting_string(tx, "ai.key_ref", "")?,
                "keyMask": read_setting_string(tx, "ai.key_mask", "")?,
            });
            let empty = serde_json::to_string("")?;
            tx.execute(
                "INSERT INTO settings(key, value_json) VALUES('ai.key_ref', ?1)
                 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
                params![empty],
            )?;
            tx.execute(
                "INSERT INTO settings(key, value_json) VALUES('ai.key_mask', ?1)
                 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
                params![empty],
            )?;
            let after = serde_json::json!({
                "keyRef": read_setting_string(tx, "ai.key_ref", "")?,
                "keyMask": read_setting_string(tx, "ai.key_mask", "")?,
            });
            record_history(
                tx,
                op,
                batch,
                "user",
                "setting",
                "ai.key_ref",
                None,
                None,
                Some(before),
                Some(after),
            )?;
            let events = vec![DomainEvent::new(DomainEventName::Policy, "ai.key_ref", 0)];
            Ok((true, events))
        });
        value.map(|_| ())
    }

    /// 由幂等 operationId 反查所属历史批次，供前端“撤销上一步”使用。
    pub fn batch_id_for_operation(&self, operation_id: &str) -> Result<Option<String>> {
        self.with_conn(|conn| {
            Ok(conn
                .query_row(
                    "SELECT batch_id FROM operations WHERE operation_id = ?1",
                    params![operation_id],
                    |row| row.get(0),
                )
                .optional()?)
        })
    }

    pub fn list_history(&self, batch_id: &str) -> Result<Vec<HistoryEntry>> {
        self.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT operation_id,batch_id,actor,target_kind,target_id,before_version,after_version,delta_json,created_at
                 FROM history WHERE batch_id = ?1 ORDER BY rowid",
            )?;
            let rows = stmt.query_map(params![batch_id], |row| {
                Ok(HistoryEntry {
                    operation_id: row.get(0)?,
                    batch_id: row.get(1)?,
                    actor: row.get(2)?,
                    target_kind: row.get(3)?,
                    target_id: row.get(4)?,
                    before_version: row.get(5)?,
                    after_version: row.get(6)?,
                    delta_json: row.get(7)?,
                    created_at: row.get(8)?,
                })
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    pub fn policy_version(&self) -> Result<i64> {
        self.with_conn(|conn| policy::current_policy_version(conn))
    }
}

fn mode_rank(mode: &str) -> u8 {
    match mode {
        "smart" => 3,
        "ondemand" => 2,
        _ => 1,
    }
}

/// 安全解析相对路径：拒绝空路径、绝对路径、盘符/NTFS ADS 冒号、控制字符与 `..` 穿越，
/// 并对已存在的基准根目录做规范化归属校验（防符号链接或词法 `starts_with` 绕过）。
pub fn resolve_safe_rel_path(root: &Path, rel_path: &str) -> Result<PathBuf> {
    let trimmed = rel_path.trim();
    if trimmed.is_empty() || trimmed.len() > 1024 {
        return Err(ApiError::validation("相对路径长度无效"));
    }
    if trimmed.contains('\0')
        || trimmed.contains('\\')
        || trimmed.contains(':')
        || trimmed.starts_with('/')
        || trimmed.chars().any(|c| c.is_control())
    {
        return Err(ApiError::validation(format!("相对路径包含非法字符：{rel_path}")));
    }
    let mut joined = root.to_path_buf();
    let mut count = 0usize;
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(ApiError::validation(format!("相对路径越界：{rel_path}")));
        }
        joined.push(seg);
        count += 1;
    }
    if count == 0 {
        return Err(ApiError::validation("相对路径不能为空"));
    }
    // 校验规范化归属（若根目录已落盘，确保已存在的最近祖先仍在规范根目录内）。
    if let Ok(canon_root) = std::fs::canonicalize(root) {
        let mut probe = joined.as_path();
        while !probe.exists() {
            match probe.parent() {
                Some(parent) => probe = parent,
                None => break,
            }
        }
        if probe.exists() {
            let canon_probe = std::fs::canonicalize(probe)?;
            if !canon_probe.starts_with(&canon_root) {
                return Err(ApiError::validation(format!("相对路径逃逸基准目录：{rel_path}")));
            }
        }
    }
    Ok(joined)
}

pub(crate) fn configure_connection(conn: &Connection, file_backed: bool) -> Result<()> {
    conn.busy_timeout(Duration::from_millis(5000))?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    conn.pragma_update(None, "cache_size", -32_000i64)?;
    conn.pragma_update(None, "temp_store", "MEMORY")?;
    if file_backed {
        let _ = conn.pragma_update(None, "mmap_size", 134_217_728i64);
    }
    Ok(())
}

pub(crate) fn read_setting(conn: &Connection, key: &str) -> Result<Option<Value>> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value_json FROM settings WHERE key = ?1",
            params![key],
            |row| row.get(0),
        )
        .optional()?;
    match raw {
        Some(text) => Ok(Some(serde_json::from_str(&text)?)),
        None => Ok(None),
    }
}

pub(crate) fn read_setting_bool(conn: &Connection, key: &str, default: bool) -> Result<bool> {
    Ok(read_setting(conn, key)?
        .and_then(|v| v.as_bool())
        .unwrap_or(default))
}

pub(crate) fn read_setting_i64(conn: &Connection, key: &str, default: i64) -> Result<i64> {
    Ok(read_setting(conn, key)?
        .and_then(|v| v.as_i64())
        .unwrap_or(default))
}

pub fn read_setting_string(conn: &Connection, key: &str, default: &str) -> Result<String> {
    Ok(read_setting(conn, key)?
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_else(|| default.to_string()))
}

pub(crate) fn app_tz(conn: &Connection) -> Result<String> {
    read_setting_string(conn, "app.tz", DEFAULT_TZ)
}

pub(crate) fn record_history(
    tx: &Transaction<'_>,
    operation_id: &str,
    batch_id: &str,
    actor: &str,
    target_kind: &str,
    target_id: &str,
    before_version: Option<i64>,
    after_version: Option<i64>,
    before: Option<Value>,
    after: Option<Value>,
) -> Result<()> {
    record_history_with_meta(
        tx,
        operation_id,
        batch_id,
        actor,
        target_kind,
        target_id,
        before_version,
        after_version,
        before,
        after,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn record_history_with_meta(
    tx: &Transaction<'_>,
    operation_id: &str,
    batch_id: &str,
    actor: &str,
    target_kind: &str,
    target_id: &str,
    before_version: Option<i64>,
    after_version: Option<i64>,
    before: Option<Value>,
    after: Option<Value>,
    extra: Option<(&str, Value)>,
) -> Result<()> {
    let mut delta = serde_json::json!({
        "before": before,
        "after": after,
    });
    if let (Some((key, val)), Some(obj)) = (extra, delta.as_object_mut()) {
        obj.insert(key.to_string(), val);
    }
    tx.execute(
        "INSERT INTO history(operation_id,batch_id,actor,target_kind,target_id,before_version,after_version,delta_json,created_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![
            operation_id,
            batch_id,
            actor,
            target_kind,
            target_id,
            before_version,
            after_version,
            serde_json::to_string(&delta)?,
            now_ms()
        ],
    )?;
    Ok(())
}

pub(crate) fn count_where(conn: &Connection, table: &str, condition: &str) -> Result<i64> {
    let sql = format!("SELECT COUNT(*) FROM {table} WHERE {condition}");
    Ok(conn.query_row(&sql, [], |row| row.get(0))?)
}

pub(crate) fn next_version(current: i64) -> i64 {
    current.saturating_add(1)
}

pub(crate) fn read_external_content_revision(conn: &Connection) -> Result<i64> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value_json FROM settings WHERE key = ?1",
            params![INTERNAL_MCP_CONTENT_REVISION_KEY],
            |row| row.get(0),
        )
        .optional()?;
    let Some(text) = raw else {
        return Ok(0);
    };
    if let Ok(n) = text.trim().trim_matches('"').parse::<i64>() {
        return Ok(n.max(0));
    }
    if let Ok(v) = serde_json::from_str::<Value>(&text) {
        if let Some(n) = v.as_i64() {
            return Ok(n.max(0));
        }
        if let Some(s) = v.as_str() {
            if let Ok(n) = s.trim().parse::<i64>() {
                return Ok(n.max(0));
            }
        }
    }
    Ok(0)
}

pub(crate) fn increment_external_content_revision(tx: &Transaction<'_>) -> Result<i64> {
    let next = read_external_content_revision(tx)?.saturating_add(1);
    tx.execute(
        "INSERT INTO settings(key, value_json) VALUES(?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
        params![INTERNAL_MCP_CONTENT_REVISION_KEY, next.to_string()],
    )?;
    Ok(next)
}

/// 兼容旧调用：检查数据库完整性。
pub fn integrity_check(conn: &Connection) -> Result<String> {
    Ok(conn.query_row("PRAGMA integrity_check", [], |row| row.get(0))?)
}

// ---------------------------------------------------------------- 窗口状态持久化（跨平台：Windows / 鸿蒙 PC 共用）

impl Database {
    /// 写入/更新窗口状态（label 为主键），供多窗口与恢复位置使用。
    pub fn save_window_state(
        &self,
        label: &str,
        monitor_id: &str,
        geometry_json: &str,
        view_json: &str,
    ) -> Result<models::WindowState> {
        let label = label.trim();
        if label.is_empty() || label.len() > 160 {
            return Err(ApiError::validation("窗口 label 不能为空且不能超过 160 字节"));
        }
        if geometry_json.len() > 8 * 1024 {
            return Err(ApiError::validation("窗口几何 JSON 过大"));
        }
        if view_json.len() > 64 * 1024 {
            return Err(ApiError::validation("窗口视图状态 JSON 过大"));
        }
        let monitor_id = if monitor_id.trim().is_empty() {
            "unknown"
        } else {
            monitor_id.trim()
        };
        let ts = now_ms();
        self.with_tx(|tx| {
            tx.execute(
                "INSERT INTO window_states(label,monitor_id,geometry_json,view_json,updated_at)
                 VALUES(?1,?2,?3,?4,?5)
                 ON CONFLICT(label) DO UPDATE SET
                   monitor_id=excluded.monitor_id,
                   geometry_json=excluded.geometry_json,
                   view_json=excluded.view_json,
                   updated_at=excluded.updated_at",
                params![label, monitor_id, geometry_json, view_json, ts],
            )?;
            fetch_window_state(tx, label)?.ok_or_else(|| ApiError::internal("窗口状态写入后读取失败"))
        })
    }

    pub fn get_window_state(&self, label: &str) -> Result<Option<models::WindowState>> {
        self.with_conn(|conn| fetch_window_state(conn, label.trim()))
    }

    pub fn list_window_states(&self) -> Result<Vec<models::WindowState>> {
        self.with_conn(|conn| {
            let sql = format!(
                "SELECT {} FROM window_states ORDER BY label",
                models::WINDOW_STATE_COLS
            );
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map([], models::window_state_from_row)?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }
}

fn fetch_window_state(conn: &Connection, label: &str) -> Result<Option<models::WindowState>> {
    let sql = format!(
        "SELECT {} FROM window_states WHERE label = ?1",
        models::WINDOW_STATE_COLS
    );
    Ok(conn
        .query_row(&sql, params![label], models::window_state_from_row)
        .optional()?)
}
