use rusqlite::{params, Connection, OptionalExtension};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::error::{ApiError, Result};

pub const LATEST_SCHEMA_VERSION: i64 = 18;

/// 附录 B 默认设置。值均为 JSON 文本，保持与前端 `SettingEntry.valueJson` 一致。
pub const DEFAULT_SETTINGS: &[(&str, &str)] = &[
    ("ai.mode", "\"local\""),
    // WP-04：只保存非敏感配置与凭据引用/掩码；明文 API Key 仅存于系统凭据库。
    ("ai.provider", "\"deepseek\""),
    ("ai.base_url", "\"https://api.deepseek.com\""),
    ("ai.model", "\"deepseek-flash\""),
    ("ai.key_ref", "\"\""),
    ("ai.key_mask", "\"\""),
    ("ai.local_locked", "false"),
    ("ai.auto_scope.history", "false"),
    ("ai.auto_scope.ocr_text", "false"),
    ("ai.auto_scope.background_prep", "false"),
    ("assistant.auto_used_date", "\"\""),
    ("assistant.auto_used_count", "0"),
    ("assistant.ignore_state", "\"{}\""),
    ("ocr.auto_enabled", "true"),
    ("ocr.fold_text", "true"),
    ("ocr.model_set", "\"PP-OCRv6Tiny\""),
    ("ocr.model_version", "\"pp-ocrv6-tiny\""),
    ("clipboard.watch", "false"),
    ("schedule.rollover_hour", "4"),
    ("schedule.carry_over_enabled", "true"),
    ("schedule.carry_over_notes_enabled", "false"),
    ("schedule.prep_enabled", "false"),
    ("assistant.quiet_start", "\"21:00\""),
    ("assistant.quiet_end", "\"08:30\""),
    ("assistant.auto_call_daily_limit", "20"),
    ("window.appearance", "\"system\""),
    ("window.theme", "\"porcelain\""),
    ("window.reduce_motion", "\"system\""),
    ("window.ai_orbit_seconds", "6"),
    ("data.trash_retention_days", "30"),
    ("data.backup_keep", "7"),
    ("data.cloud_sync", "false"),
    ("app.tz", "\"Asia/Shanghai\""),
    ("policy_version", "1"),
    // v1.3 阶段 A：登录启动、空闲收边、颜色设置与迁移快照指针
    ("app.autostart", "false"),
    ("app.idle_collapse_sec", "\"instant\""),
    ("notes.colors", "[{\"id\":\"coral\",\"name\":\"珊瑚红\"},{\"id\":\"mint\",\"name\":\"薄荷绿\"},{\"id\":\"blue\",\"name\":\"雾蓝\"},{\"id\":\"amber\",\"name\":\"杏黄\"}]"),
    ("notes.color_display", "\"dot\""),
    ("notes.sort", "\"time\""),
    ("notes.library_sort", "\"time\""),
    ("notes.expanded_keep_tint", "false"),
    ("migration.v13_snapshot", "\"\""),
    ("migration.v13_migrated_at", "0"),
    // A.1：提醒音效开关（默认开启，仅播放短提示音，不调整系统音量）
    ("reminders.sound_enabled", "true"),
    // A.3c：完成音效默认开启，与提醒音效相互独立
    ("reminders.complete_sound_enabled", "true"),
    // v0.5.1：强提醒二次轻提示开关（强提醒弹窗常驻未处理时每隔 3 分钟轻提示一次）
    ("reminders.urgent_nag_enabled", "true"),
    // 第二阶段：可选本地记忆增强（默认关闭；安装增强包后由用户显式启用）
    ("memory.enabled", "false"),
    ("memory.model_id", "\"bge-small-zh-v1.5-int8\""),
    // 第三阶段：被动推荐与停笔轻提示独立于主动检索 memory.enabled 控制
    ("memory.recommend_enabled", "true"),
    ("memory.input_hint_enabled", "false"),
    // 第四阶段：本地 MCP 外部接入（默认全部关闭，开启前必须先确认云端告知）
    ("mcp.enabled", "false"),
    ("mcp.read_enabled", "false"),
    ("mcp.write_enabled", "false"),
    ("mcp.consent_acked_at", "0"),
    // v0.2 P4：独立私密空间空闲自动锁定（分钟，默认 3，可选 1 / 3 / 10）
    ("vault.idle_timeout_min", "3"),
    // v0.2.2：GitHub Releases 便携版自动更新（启动安静检查默认关闭）
    ("updater.auto_check", "false"),
    ("updater.mirror_prefix", "\"\""),
    // v0.5.0：离线语音转文字引擎开关（随包安装时默认开启；关闭或未安装时隐藏语音入口）
    ("voice.enabled", "true"),
    // v0.5.1：录音来源（mic=仅麦克风 / mic_and_system=麦克风+系统声音 / system=仅系统声音）
    ("voice.input_source", "\"mic\""),
    // 截图时自动隐藏星便签自身窗口（主面板 / 快捷栏 / 独立便签 / 原图预览），完成后恢复
    ("capture.hide_windows", "true"),
    // 界面语言：zh-CN（默认简体中文）/ en-US（English）
    ("app.language", "\"zh-CN\""),
];

pub const MAIN_TABLES: &[&str] = &[
    "notes",
    "items",
    "drafts",
    "attachments",
    "jobs",
    "proposals",
    "history",
    "settings",
    "window_states",
    "search_docs",
    "search_fts",
    "reminder_events",
    "memory_feedback",
    "memory_topic_overrides",
    "mcp_clients",
    "mcp_write_requests",
    "mcp_audit_log",
    "note_tags",
    "note_sources",
];

const MIGRATION_V1: &str = r#"
CREATE TABLE notes (
  id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '', day TEXT, color TEXT NOT NULL DEFAULT 'ivory',
  local_only INTEGER NOT NULL DEFAULT 0, searchable INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, deleted_at INTEGER
);
CREATE INDEX notes_day ON notes(day) WHERE deleted_at IS NULL;

CREATE TABLE items (
  id TEXT PRIMARY KEY NOT NULL, note_id TEXT REFERENCES notes(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK(kind IN ('todo','event')), title TEXT NOT NULL,
  original_day TEXT, plan_day TEXT, starts_at INTEGER, ends_at INTEGER,
  due_day TEXT, due_at INTEGER, remind_at INTEGER, tz TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','done','archived')),
  completed_at INTEGER, manual_defers INTEGER NOT NULL DEFAULT 0,
  series_id TEXT, occurrence_key TEXT, local_only INTEGER NOT NULL DEFAULT 0,
  searchable INTEGER NOT NULL DEFAULT 1, version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER,
  CHECK(due_day IS NULL OR due_at IS NULL),
  CHECK(kind <> 'event' OR starts_at IS NOT NULL),
  CHECK(ends_at IS NULL OR (starts_at IS NOT NULL AND ends_at >= starts_at)),
  UNIQUE(series_id, occurrence_key)
);
CREATE INDEX items_day ON items(status,plan_day) WHERE deleted_at IS NULL;
CREATE INDEX items_due ON items(due_at) WHERE deleted_at IS NULL;
CREATE INDEX items_remind ON items(remind_at) WHERE status='open' AND deleted_at IS NULL;

CREATE TABLE drafts (
  id TEXT PRIMARY KEY NOT NULL, owner_key TEXT NOT NULL UNIQUE, body TEXT NOT NULL,
  context_json TEXT NOT NULL DEFAULT '{}', local_only INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL
);
CREATE TABLE attachments (
  id TEXT PRIMARY KEY NOT NULL, note_id TEXT REFERENCES notes(id),
  draft_id TEXT REFERENCES drafts(id), rel_path TEXT NOT NULL UNIQUE,
  digest TEXT NOT NULL, ocr_status TEXT NOT NULL DEFAULT 'queued',
  ocr_raw TEXT, ocr_edited TEXT, lines_json TEXT, model_version TEXT,
  version INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, deleted_at INTEGER,
  CHECK((note_id IS NULL) <> (draft_id IS NULL))
);
CREATE INDEX attachments_note ON attachments(note_id);

CREATE TABLE jobs (
  id TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('ocr','agent')),
  trigger_kind TEXT NOT NULL, scope_json TEXT NOT NULL, policy_version INTEGER NOT NULL,
  dedup_key TEXT NOT NULL UNIQUE, state TEXT NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0, error_code TEXT, updated_at INTEGER NOT NULL
);
CREATE TABLE proposals (
  id TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL,
  target_kind TEXT NOT NULL CHECK(target_kind IN ('note','item','selection','request')),
  target_id TEXT NOT NULL, base_version INTEGER NOT NULL, anchor_json TEXT,
  sources_json TEXT NOT NULL DEFAULT '[]', patch_json TEXT NOT NULL,
  reason TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL,
  expires_at INTEGER
);
CREATE INDEX proposals_target ON proposals(target_kind,target_id,status);

CREATE TABLE history (
  operation_id TEXT NOT NULL, batch_id TEXT NOT NULL, actor TEXT NOT NULL,
  target_kind TEXT NOT NULL, target_id TEXT NOT NULL, before_version INTEGER,
  after_version INTEGER, delta_json TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY(operation_id,target_kind,target_id)
);
CREATE INDEX history_batch ON history(batch_id);
CREATE TABLE settings (key TEXT PRIMARY KEY NOT NULL, value_json TEXT NOT NULL);
CREATE TABLE window_states (
  label TEXT PRIMARY KEY NOT NULL, monitor_id TEXT NOT NULL, geometry_json TEXT NOT NULL,
  view_json TEXT NOT NULL, updated_at INTEGER NOT NULL
);

CREATE TABLE search_docs (
  id INTEGER PRIMARY KEY, source_kind TEXT NOT NULL, source_id TEXT NOT NULL,
  normalized TEXT NOT NULL, source_version INTEGER NOT NULL,
  UNIQUE(source_kind,source_id)
);
CREATE VIRTUAL TABLE search_fts USING fts5(
  normalized, content='search_docs', content_rowid='id', tokenize='trigram'
);
CREATE TRIGGER search_insert AFTER INSERT ON search_docs BEGIN
  INSERT INTO search_fts(rowid,normalized) VALUES(new.id,new.normalized);
END;
CREATE TRIGGER search_delete AFTER DELETE ON search_docs BEGIN
  INSERT INTO search_fts(search_fts,rowid,normalized)
  VALUES('delete',old.id,old.normalized);
END;
CREATE TRIGGER search_update AFTER UPDATE ON search_docs BEGIN
  INSERT INTO search_fts(search_fts,rowid,normalized)
  VALUES('delete',old.id,old.normalized);
  INSERT INTO search_fts(rowid,normalized) VALUES(new.id,new.normalized);
END;

-- 内部表：整次请求幂等结果与迁移版本（不属于业务主表）。
CREATE TABLE operations (
  operation_id TEXT PRIMARY KEY NOT NULL,
  batch_id TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
"#;

const MIGRATION_V5: &str = r#"
CREATE TABLE IF NOT EXISTS memory_vectors (
  source_kind TEXT NOT NULL CHECK(source_kind IN ('note','item','attachment')),
  source_id TEXT NOT NULL,
  source_version INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  model_id TEXT NOT NULL,
  dim INTEGER NOT NULL,
  embedding BLOB NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(source_kind, source_id)
);
CREATE INDEX IF NOT EXISTS memory_vectors_model ON memory_vectors(model_id);
"#;

/// v6：用户明确选择（忽略 / 固定关联、主题改名与隐藏）属于用户数据，
/// 不属于可重建派生数据，备份与恢复必须完整保留。
const MIGRATION_V6: &str = r#"
CREATE TABLE IF NOT EXISTS memory_feedback (
  source_kind TEXT NOT NULL CHECK(source_kind IN ('note','item','attachment')),
  source_id TEXT NOT NULL,
  target_kind TEXT NOT NULL CHECK(target_kind IN ('note','item','attachment')),
  target_id TEXT NOT NULL,
  relation TEXT NOT NULL CHECK(relation IN ('dismissed','pinned')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(source_kind, source_id, target_kind, target_id)
);
CREATE INDEX IF NOT EXISTS memory_feedback_source ON memory_feedback(source_kind, source_id, relation);

CREATE TABLE IF NOT EXISTS memory_topic_overrides (
  cluster_key TEXT PRIMARY KEY NOT NULL,
  custom_title TEXT,
  muted INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
"#;

/// v7：本地 MCP 外部接入——客户端授权（仅存令牌哈希与前缀）、
/// 待人工审批的写入提案（先读后写、差异审批、可撤销）与可追溯审计日志。
const MIGRATION_V7: &str = r#"
CREATE TABLE IF NOT EXISTS mcp_clients (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  scope TEXT NOT NULL CHECK(scope IN ('read','read_write')),
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);

CREATE TABLE IF NOT EXISTS mcp_write_requests (
  id TEXT PRIMARY KEY NOT NULL,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  action_type TEXT NOT NULL CHECK(action_type IN ('create_note','update_note','create_task','complete_task')),
  target_kind TEXT NOT NULL CHECK(target_kind IN ('note','item')),
  target_id TEXT,
  base_version INTEGER,
  before_json TEXT,
  after_json TEXT NOT NULL,
  diff_summary TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','undone')),
  applied_batch_id TEXT,
  applied_target_id TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS mcp_write_requests_status ON mcp_write_requests(status, created_at DESC);

CREATE TABLE IF NOT EXISTS mcp_audit_log (
  id TEXT PRIMARY KEY NOT NULL,
  client_id TEXT,
  client_name TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  action_kind TEXT NOT NULL CHECK(action_kind IN ('read','propose_write','approve_write','reject_write','undo_write','auth')),
  target_kind TEXT,
  target_id TEXT,
  outcome TEXT NOT NULL CHECK(outcome IN ('ok','denied','pending_approval','error')),
  summary TEXT NOT NULL,
  batch_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mcp_audit_log_time ON mcp_audit_log(created_at DESC);
"#;

/// v8：长文连续分段向量表（可重建派生数据，不进入备份）与索引策略版本。
const MIGRATION_V8: &str = r#"
CREATE TABLE IF NOT EXISTS memory_vector_chunks (
  source_kind TEXT NOT NULL CHECK(source_kind IN ('note','item','attachment')),
  source_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  source_version INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  model_id TEXT NOT NULL,
  strategy_version INTEGER NOT NULL,
  dim INTEGER NOT NULL,
  start_byte INTEGER NOT NULL,
  end_byte INTEGER NOT NULL,
  embedding BLOB NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(source_kind, source_id, chunk_index)
);
CREATE INDEX IF NOT EXISTS memory_vector_chunks_lookup
  ON memory_vector_chunks(model_id, strategy_version, source_kind, source_id);
"#;

/// v11：独立加密私密空间表（与普通便签、全文/向量索引、MCP 彻底隔离，仅存密文与封装密钥）。
const MIGRATION_V11: &str = r#"
CREATE TABLE IF NOT EXISTS private_vault_meta (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  format_version INTEGER NOT NULL,
  vault_id TEXT NOT NULL,
  vault_version INTEGER NOT NULL DEFAULT 1,
  kdf_algorithm TEXT NOT NULL,
  kdf_params_json TEXT NOT NULL,
  pass_salt BLOB NOT NULL,
  wrapped_dek_pass BLOB NOT NULL,
  recovery_salt BLOB NOT NULL,
  wrapped_dek_recovery BLOB NOT NULL,
  verifier_blob BLOB NOT NULL,
  idle_timeout_min INTEGER NOT NULL DEFAULT 3,
  reset_state TEXT NOT NULL DEFAULT 'ready',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS private_notes (
  id TEXT PRIMARY KEY NOT NULL,
  ciphertext BLOB NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS private_notes_active ON private_notes(deleted_at, updated_at DESC);

CREATE TABLE IF NOT EXISTS private_drafts (
  owner_key TEXT PRIMARY KEY NOT NULL,
  ciphertext BLOB NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS private_attachments (
  id TEXT PRIMARY KEY NOT NULL,
  note_id TEXT REFERENCES private_notes(id) ON DELETE CASCADE,
  draft_owner_key TEXT REFERENCES private_drafts(owner_key) ON DELETE CASCADE,
  rel_path TEXT NOT NULL UNIQUE,
  meta_ciphertext BLOB NOT NULL,
  ciphertext_sha256 TEXT NOT NULL,
  ciphertext_bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER,
  CHECK((note_id IS NULL) <> (draft_owner_key IS NULL))
);
CREATE INDEX IF NOT EXISTS private_attachments_note ON private_attachments(note_id);
CREATE INDEX IF NOT EXISTS private_attachments_draft ON private_attachments(draft_owner_key);
"#;

fn ensure_memory_vector_strategy_column(conn: &Connection) -> Result<()> {
    let mut stmt = conn.prepare("PRAGMA table_info(memory_vectors)")?;
    let cols: Vec<String> = stmt
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if !cols.iter().any(|col| col == "strategy_version") {
        conn.execute(
            "ALTER TABLE memory_vectors ADD COLUMN strategy_version INTEGER NOT NULL DEFAULT 1",
            [],
        )?;
    }
    Ok(())
}

/// v9：附件标注版本引用与独立的 OCR 外发限制（默认 0，不影响旧数据与本机检索）。
fn ensure_attachment_annotation_columns(conn: &Connection) -> Result<()> {
    let mut stmt = conn.prepare("PRAGMA table_info(attachments)")?;
    let cols: Vec<String> = stmt
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if !cols.iter().any(|col| col == "annotated_rel_path") {
        conn.execute("ALTER TABLE attachments ADD COLUMN annotated_rel_path TEXT", [])?;
    }
    if !cols.iter().any(|col| col == "annotations_json") {
        conn.execute("ALTER TABLE attachments ADD COLUMN annotations_json TEXT", [])?;
    }
    if !cols.iter().any(|col| col == "annotation_digest") {
        conn.execute("ALTER TABLE attachments ADD COLUMN annotation_digest TEXT", [])?;
    }
    if !cols.iter().any(|col| col == "ocr_external_blocked") {
        conn.execute(
            "ALTER TABLE attachments ADD COLUMN ocr_external_blocked INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    Ok(())
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 在已配置好 PRAGMA 的连接上执行迁移；返回当前 schema 版本。
pub fn migrate(conn: &mut Connection) -> Result<i64> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_migrations (
           version INTEGER PRIMARY KEY NOT NULL,
           applied_at INTEGER NOT NULL,
           description TEXT NOT NULL DEFAULT ''
         );",
    )?;

    let current: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
            [],
            |row| row.get(0),
        )
        .unwrap_or(0);

    if current > LATEST_SCHEMA_VERSION {
        return Err(ApiError::new(
            "STORAGE_ERROR",
            format!(
                "数据库 schema 版本 {current} 高于当前应用支持的 {LATEST_SCHEMA_VERSION}，请升级应用。"
            ),
        ));
    }

    // 可重建派生表：提前确保存在，供 v1.3 数据迁移等早期写入路径的失效保护安全引用。
    conn.execute_batch(MIGRATION_V5)?;
    conn.execute_batch(MIGRATION_V8)?;
    ensure_memory_vector_strategy_column(conn)?;

    if current < 1 {
        let tx = conn.transaction()?;
        tx.execute_batch(MIGRATION_V1)?;
        for (key, value_json) in DEFAULT_SETTINGS {
            tx.execute(
                "INSERT OR IGNORE INTO settings(key, value_json) VALUES(?1, ?2)",
                params![key, value_json],
            )?;
        }
        tx.execute(
            "INSERT INTO schema_migrations(version, applied_at, description) VALUES(1, ?1, 'v1 附录 A 主表、FTS5 trigram 触发器与附录 B 默认设置')",
            params![now_ms()],
        )?;
        tx.pragma_update(None, "user_version", 1)?;
        tx.commit()?;
    }

    if current < 2 {
        let tx = conn.transaction()?;
        tx.execute_batch("ALTER TABLE notes ADD COLUMN completed_at INTEGER;")?;
        tx.execute("INSERT INTO schema_migrations(version, applied_at, description) VALUES(2, ?1, '便签完成时间')", params![now_ms()])?;
        tx.pragma_update(None, "user_version", 2)?;
        tx.commit()?;
    }

    if current < 3 {
        let tx = conn.transaction()?;
        tx.execute_batch(
            "ALTER TABLE notes ADD COLUMN legacy_resident INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE notes ADD COLUMN legacy_resident_at INTEGER;
             ALTER TABLE notes ADD COLUMN legacy_title TEXT;
             ALTER TABLE notes ADD COLUMN v13_migrated INTEGER NOT NULL DEFAULT 0;",
        )?;
        apply_v13_data_migration(&tx)?;
        tx.execute(
            "INSERT INTO schema_migrations(version, applied_at, description) VALUES(3, ?1, 'v1.3：旧标题并入正文、旧常驻按创建日归档并保留原常驻标记')",
            params![now_ms()],
        )?;
        tx.pragma_update(None, "user_version", 3)?;
        tx.commit()?;
    }

    if current < 4 {
        let tx = conn.transaction()?;
        tx.execute_batch(
            "ALTER TABLE items ADD COLUMN remind_offset_min INTEGER;
             CREATE TABLE IF NOT EXISTS reminder_events (
               key TEXT PRIMARY KEY NOT NULL,
               item_id TEXT NOT NULL,
               remind_at INTEGER NOT NULL,
               state TEXT NOT NULL DEFAULT 'pending',
               created_at INTEGER NOT NULL,
               last_attempt_at INTEGER,
               display_count INTEGER NOT NULL DEFAULT 0,
               displayed_at INTEGER,
               resolved_at INTEGER,
               receipt TEXT,
               last_error TEXT,
               UNIQUE(item_id, remind_at)
             );
             CREATE INDEX IF NOT EXISTS reminder_events_state ON reminder_events(state, remind_at);
             CREATE INDEX IF NOT EXISTS reminder_events_item ON reminder_events(item_id, state);",
        )?;
        // A.1：旧值 0 / "manual" 明确迁移为仅手动；新增「立即」使用独立值 "instant"。
        tx.execute(
            "UPDATE settings SET value_json='\"manual\"' WHERE key='app.idle_collapse_sec' AND (value_json='0' OR value_json='\"manual\"')",
            [],
        )?;
        // 旧版外观 dark 迁移到暮紫主题，其余迁移到默认白瓷。
        tx.execute(
            "INSERT OR IGNORE INTO settings(key, value_json) VALUES('window.theme',
               CASE WHEN (SELECT value_json FROM settings WHERE key='window.appearance')='\"dark\"' THEN '\"dusk\"' ELSE '\"porcelain\"' END)",
            [],
        )?;
        tx.execute(
            "INSERT INTO schema_migrations(version, applied_at, description) VALUES(4, ?1, 'A.1：相对提醒偏移、持久化提醒事件队列与仅手动收边值迁移')",
            params![now_ms()],
        )?;
        tx.pragma_update(None, "user_version", 4)?;
        tx.commit()?;
    }

    if current < 5 {
        let tx = conn.transaction()?;
        tx.execute_batch(MIGRATION_V5)?;
        tx.execute(
            "INSERT INTO schema_migrations(version, applied_at, description) VALUES(5, ?1, '第二阶段：可重建派生表 memory_vectors 与默认关闭的本地记忆增强设置')",
            params![now_ms()],
        )?;
        tx.pragma_update(None, "user_version", 5)?;
        tx.commit()?;
    }

    if current < 6 {
        let tx = conn.transaction()?;
        tx.execute_batch(MIGRATION_V6)?;
        tx.execute(
            "INSERT INTO schema_migrations(version, applied_at, description) VALUES(6, ?1, '第三阶段：用户纠偏 memory_feedback 与主题改名/隐藏 memory_topic_overrides，及独立推荐/轻提示开关')",
            params![now_ms()],
        )?;
        tx.pragma_update(None, "user_version", 6)?;
        tx.commit()?;
    }

    if current < 7 {
        let tx = conn.transaction()?;
        tx.execute_batch(MIGRATION_V7)?;
        tx.execute(
            "INSERT INTO schema_migrations(version, applied_at, description) VALUES(7, ?1, '第四阶段：本地 MCP 客户端授权、待审批写入提案与审计日志，默认关闭')",
            params![now_ms()],
        )?;
        tx.pragma_update(None, "user_version", 7)?;
        tx.commit()?;
    }

    if current < 8 {
        let tx = conn.transaction()?;
        tx.execute_batch(MIGRATION_V8)?;
        ensure_memory_vector_strategy_column(&tx)?;
        tx.execute(
            "INSERT INTO schema_migrations(version, applied_at, description) VALUES(8, ?1, 'v0.2 P1b：长文连续分段向量表 memory_vector_chunks 与索引策略版本')",
            params![now_ms()],
        )?;
        tx.pragma_update(None, "user_version", 8)?;
        tx.commit()?;
    }

    if current < 9 {
        let tx = conn.transaction()?;
        ensure_attachment_annotation_columns(&tx)?;
        tx.execute(
            "INSERT INTO schema_migrations(version, applied_at, description) VALUES(9, ?1, 'v0.2 P2：附件标注成图/操作栈引用与独立的 OCR 外发限制字段')",
            params![now_ms()],
        )?;
        tx.pragma_update(None, "user_version", 9)?;
        tx.commit()?;
    }

    if current < 10 {
        let tx = conn.transaction()?;
        let ts = now_ms();
        // §4.1：保留旧版已生效的读取授权；旧版允许提交申请不等于授权直接写入，升级时写入默认关。
        let old_enabled: bool = tx
            .query_row(
                "SELECT value_json FROM settings WHERE key='mcp.enabled'",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .map(|v| v.trim() == "true")
            .unwrap_or(false);
        let old_read: bool = tx
            .query_row(
                "SELECT value_json FROM settings WHERE key='mcp.read_enabled'",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .map(|v| v.trim() == "true")
            .unwrap_or(false);
        let keep_read = old_enabled && old_read;
        let read_val = if keep_read { "true" } else { "false" };
        tx.execute(
            "INSERT INTO settings(key, value_json) VALUES('mcp.enabled', ?1)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
            params![read_val],
        )?;
        tx.execute(
            "INSERT INTO settings(key, value_json) VALUES('mcp.read_enabled', ?1)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
            params![read_val],
        )?;
        tx.execute(
            "INSERT INTO settings(key, value_json) VALUES('mcp.write_enabled', 'false')
             ON CONFLICT(key) DO UPDATE SET value_json = 'false'",
            [],
        )?;
        // 历史未决写入申请全部置为失效，绝不在升级、重授权或重连时重放。
        tx.execute(
            "UPDATE mcp_write_requests SET status = 'rejected', resolved_at = ?1 WHERE status = 'pending'",
            params![ts],
        )?;
        // 适配 mcp_audit_log.action_kind 约束，支持直接写入/删除日志，完整保留历史行。
        tx.execute_batch(
            "CREATE TABLE mcp_audit_log_v10 (
               id TEXT PRIMARY KEY NOT NULL,
               client_id TEXT,
               client_name TEXT NOT NULL,
               tool_name TEXT NOT NULL,
               action_kind TEXT NOT NULL CHECK(action_kind IN ('read','write','delete','propose_write','approve_write','reject_write','undo_write','auth')),
               target_kind TEXT,
               target_id TEXT,
               outcome TEXT NOT NULL CHECK(outcome IN ('ok','denied','pending_approval','error')),
               summary TEXT NOT NULL,
               batch_id TEXT,
               created_at INTEGER NOT NULL
             );
             INSERT INTO mcp_audit_log_v10(id,client_id,client_name,tool_name,action_kind,target_kind,target_id,outcome,summary,batch_id,created_at)
             SELECT id,client_id,client_name,tool_name,action_kind,target_kind,target_id,outcome,summary,batch_id,created_at FROM mcp_audit_log;
             DROP TABLE mcp_audit_log;
             ALTER TABLE mcp_audit_log_v10 RENAME TO mcp_audit_log;
             CREATE INDEX IF NOT EXISTS mcp_audit_log_time ON mcp_audit_log(created_at DESC);",
        )?;
        tx.execute(
            "INSERT INTO schema_migrations(version, applied_at, description) VALUES(10, ?1, 'v0.2 P3：迁移 MCP 读写两档开关、停用历史未决申请并扩展操作日志类型')",
            params![ts],
        )?;
        tx.pragma_update(None, "user_version", 10)?;
        tx.commit()?;
    }

    if current < 11 {
        let tx = conn.transaction()?;
        tx.execute_batch(MIGRATION_V11)?;
        tx.execute(
            "INSERT INTO schema_migrations(version, applied_at, description) VALUES(11, ?1, 'v0.2 P4：独立加密私密空间密文表（private_vault_meta / private_notes / private_drafts / private_attachments）')",
            params![now_ms()],
        )?;
        tx.pragma_update(None, "user_version", 11)?;
        tx.commit()?;
    }

    if current < 12 {
        let tx = conn.transaction()?;
        // 1) 预检既有系列数据：禁止存在同系列多条未删除 open 事项；异常立即报告并中止，不自动丢弃。
        let dup_series: Option<(String, i64)> = tx
            .query_row(
                "SELECT series_id, COUNT(*) FROM items
                 WHERE series_id IS NOT NULL AND deleted_at IS NULL AND status = 'open'
                 GROUP BY series_id HAVING COUNT(*) > 1
                 LIMIT 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        if let Some((series_id, count)) = dup_series {
            return Err(ApiError::storage(format!(
                "v12 迁移预检失败：重复系列 {series_id} 存在 {count} 条未完成事项，已中止迁移并保留原库。"
            )));
        }
        // 2) 复用既有 series_id / occurrence_key，幂等补齐 repeat_rule、previous_missed 与部分唯一索引。
        let mut cols: Vec<String> = Vec::new();
        {
            let mut stmt = tx.prepare("PRAGMA table_info(items)")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
            for row in rows {
                cols.push(row?);
            }
        }
        if !cols.iter().any(|c| c == "repeat_rule") {
            tx.execute("ALTER TABLE items ADD COLUMN repeat_rule TEXT", [])?;
        }
        if !cols.iter().any(|c| c == "previous_missed") {
            tx.execute(
                "ALTER TABLE items ADD COLUMN previous_missed INTEGER NOT NULL DEFAULT 0",
                [],
            )?;
        }
        tx.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS items_one_open_per_series ON items(series_id)
             WHERE series_id IS NOT NULL AND deleted_at IS NULL AND status = 'open'",
            [],
        )?;
        tx.execute(
            "INSERT INTO schema_migrations(version, applied_at, description) VALUES(12, ?1, 'v0.3.0 §4.5：重复提醒规则、上次未完成状态与单系列单未完成唯一索引')",
            params![now_ms()],
        )?;
        tx.pragma_update(None, "user_version", 12)?;
        tx.commit()?;
    }

    if current < 13 {
        let tx = conn.transaction()?;
        let mut att_cols: Vec<String> = Vec::new();
        {
            let mut stmt = tx.prepare("PRAGMA table_info(attachments)")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
            for row in rows {
                att_cols.push(row?);
            }
        }
        if !att_cols.iter().any(|c| c == "media_kind") {
            tx.execute(
                "ALTER TABLE attachments ADD COLUMN media_kind TEXT NOT NULL DEFAULT 'image'",
                [],
            )?;
        }
        if !att_cols.iter().any(|c| c == "duration_ms") {
            tx.execute("ALTER TABLE attachments ADD COLUMN duration_ms INTEGER", [])?;
        }
        tx.execute(
            "INSERT INTO schema_migrations(version, applied_at, description) VALUES(13, ?1, 'v0.3.1 跨端音频附件：media_kind 与 duration_ms 字段（与 Windows/HarmonyOS ZIP 备份互通）')",
            params![now_ms()],
        )?;
        tx.pragma_update(None, "user_version", 13)?;
        tx.commit()?;
    }

    if current < 14 {
        let tx = conn.transaction()?;
        let mut note_cols: Vec<String> = Vec::new();
        {
            let mut stmt = tx.prepare("PRAGMA table_info(notes)")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
            for row in rows {
                note_cols.push(row?);
            }
        }
        if !note_cols.iter().any(|c| c == "pinned_to_library") {
            tx.execute(
                "ALTER TABLE notes ADD COLUMN pinned_to_library INTEGER NOT NULL DEFAULT 0",
                [],
            )?;
        }
        if !note_cols.iter().any(|c| c == "tags_json") {
            tx.execute(
                "ALTER TABLE notes ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'",
                [],
            )?;
        }
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS note_tags (
               note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
               tag TEXT NOT NULL,
               PRIMARY KEY (note_id, tag)
             );
             CREATE INDEX IF NOT EXISTS note_tags_tag ON note_tags(tag);
             CREATE INDEX IF NOT EXISTS notes_pinned_library ON notes(pinned_to_library, updated_at DESC) WHERE deleted_at IS NULL;",
        )?;
        tx.execute(
            "INSERT INTO schema_migrations(version, applied_at, description) VALUES(14, ?1, 'v0.4.0 便签与笔记融合：常驻笔记库 pinned_to_library、结构化标签 tags_json 与 note_tags 索引表')",
            params![now_ms()],
        )?;
        tx.pragma_update(None, "user_version", 14)?;
        tx.commit()?;
    }

    if current < 15 {
        let tx = conn.transaction()?;
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS note_sources (
               note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
               source_note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
               created_at INTEGER NOT NULL,
               PRIMARY KEY (note_id, source_note_id)
             );
             CREATE INDEX IF NOT EXISTS note_sources_source ON note_sources(source_note_id, created_at DESC);",
        )?;
        tx.execute(
            "INSERT INTO schema_migrations(version, applied_at, description) VALUES(15, ?1, 'v0.4.3 笔记与便签双向来源关联表 note_sources')",
            params![now_ms()],
        )?;
        tx.pragma_update(None, "user_version", 15)?;
        tx.commit()?;
    }

    if current < 16 {
        let tx = conn.transaction()?;
        let mut note_cols: Vec<String> = Vec::new();
        {
            let mut stmt = tx.prepare("PRAGMA table_info(notes)")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
            for row in rows {
                note_cols.push(row?);
            }
        }
        if !note_cols.iter().any(|c| c == "sort_order") {
            tx.execute("ALTER TABLE notes ADD COLUMN sort_order REAL", [])?;
        }
        tx.execute(
            "INSERT INTO schema_migrations(version, applied_at, description) VALUES(16, ?1, 'v0.4.4 便签与笔记手动拖拽排序列 sort_order')",
            params![now_ms()],
        )?;
        tx.pragma_update(None, "user_version", 16)?;
        tx.commit()?;
    }

    if current < 17 {
        let tx = conn.transaction()?;
        let mut item_cols: Vec<String> = Vec::new();
        {
            let mut stmt = tx.prepare("PRAGMA table_info(items)")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
            for row in rows {
                item_cols.push(row?);
            }
        }
        if !item_cols.iter().any(|c| c == "urgent") {
            tx.execute(
                "ALTER TABLE items ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0",
                [],
            )?;
        }
        tx.execute(
            "INSERT INTO schema_migrations(version, applied_at, description) VALUES(17, ?1, 'v0.5.1 强提醒标记 items.urgent（常驻提醒弹窗直到手动处理）')",
            params![now_ms()],
        )?;
        tx.pragma_update(None, "user_version", 17)?;
        tx.commit()?;
    }

    if current < 18 {
        let tx = conn.transaction()?;
        // 1) 为 private_attachments 补充无语义标注密文列，确保备份/恢复完整覆盖 *.ann.enc。
        let has_private_table: i64 = tx.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='private_attachments'",
            [],
            |r| r.get(0),
        )?;
        if has_private_table > 0 {
            let mut priv_cols: Vec<String> = Vec::new();
            {
                let mut stmt = tx.prepare("PRAGMA table_info(private_attachments)")?;
                let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
                for row in rows {
                    priv_cols.push(row?);
                }
            }
            if !priv_cols.iter().any(|c| c == "annotated_rel_path") {
                tx.execute(
                    "ALTER TABLE private_attachments ADD COLUMN annotated_rel_path TEXT",
                    [],
                )?;
            }
            if !priv_cols.iter().any(|c| c == "annotated_ciphertext_sha256") {
                tx.execute(
                    "ALTER TABLE private_attachments ADD COLUMN annotated_ciphertext_sha256 TEXT",
                    [],
                )?;
            }
            if !priv_cols.iter().any(|c| c == "annotated_ciphertext_bytes") {
                tx.execute(
                    "ALTER TABLE private_attachments ADD COLUMN annotated_ciphertext_bytes INTEGER",
                    [],
                )?;
            }
        }
        // 2) 补齐高热查询与回收站/关联表缺失索引（部分索引减少写入放大与体积）。
        tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_items_note_id ON items(note_id);
             CREATE INDEX IF NOT EXISTS idx_attachments_draft_id ON attachments(draft_id);
             CREATE INDEX IF NOT EXISTS idx_attachments_note_cover ON attachments(note_id, created_at, id) WHERE deleted_at IS NULL;
             CREATE INDEX IF NOT EXISTS idx_notes_active_updated ON notes(updated_at DESC, id) WHERE deleted_at IS NULL;
             CREATE INDEX IF NOT EXISTS idx_notes_day_sticky ON notes(day, created_at DESC, id) WHERE deleted_at IS NULL AND pinned_to_library = 0;
             CREATE INDEX IF NOT EXISTS idx_notes_trashed ON notes(deleted_at) WHERE deleted_at IS NOT NULL;
             CREATE INDEX IF NOT EXISTS idx_items_trashed ON items(deleted_at) WHERE deleted_at IS NOT NULL;
             CREATE INDEX IF NOT EXISTS idx_attachments_trashed ON attachments(deleted_at) WHERE deleted_at IS NOT NULL;
             CREATE INDEX IF NOT EXISTS idx_note_tags_lower ON note_tags(lower(tag), note_id);
             CREATE INDEX IF NOT EXISTS idx_history_target ON history(target_kind, target_id);
             CREATE INDEX IF NOT EXISTS idx_jobs_kind_state_updated ON jobs(kind, state, updated_at);
             CREATE INDEX IF NOT EXISTS idx_proposals_status ON proposals(status);
             CREATE INDEX IF NOT EXISTS idx_items_status_completed ON items(status, completed_at) WHERE deleted_at IS NULL;
             CREATE INDEX IF NOT EXISTS idx_items_open_repeat ON items(series_id, occurrence_key) WHERE deleted_at IS NULL AND status = 'open' AND repeat_rule IS NOT NULL;",
        )?;
        tx.execute(
            "INSERT INTO schema_migrations(version, applied_at, description) VALUES(18, ?1, 'v0.5.2 私密标注密文备份索引列与 SQLite 高热查询索引补齐')",
            params![now_ms()],
        )?;
        tx.pragma_update(None, "user_version", 18)?;
        tx.commit()?;
    }

    // 可重复执行：即使 schema 已是 v4，仍有未迁移标记的旧行时安全补做（每条只处理一次）。
    let pending: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM notes WHERE v13_migrated = 0",
            [],
            |row| row.get(0),
        )
        .unwrap_or(0);
    if pending > 0 {
        let tx = conn.transaction()?;
        apply_v13_data_migration(&tx)?;
        tx.commit()?;
    }

    // 为旧库补齐后续版本新增的非敏感默认设置（INSERT OR IGNORE 不覆盖已有值）。
    for (key, value_json) in DEFAULT_SETTINGS {
        conn.execute(
            "INSERT OR IGNORE INTO settings(key, value_json) VALUES(?1, ?2)",
            params![key, value_json],
        )?;
    }

    let version: i64 = conn.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
        [],
        |row| row.get(0),
    )?;
    Ok(version)
}


/// 旧版数据升级前是否需要在数据目录建立可回退快照。
/// 空库/新建库不需要；只有已存在 schema_migrations 且版本低于 v3 的旧库才触发。
pub fn needs_v13_snapshot(conn: &Connection) -> bool {
    let has_migrations: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='schema_migrations'",
            [],
            |row| row.get(0),
        )
        .unwrap_or(0);
    if has_migrations == 0 {
        return false;
    }
    let current: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
            [],
            |row| row.get(0),
        )
        .unwrap_or(0);
    current > 0 && current < 3
}

fn copy_dir_safe(from: &Path, to: &Path) -> std::io::Result<()> {
    if !from.is_dir() {
        return Ok(());
    }
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let path = entry.path();
        let name = entry.file_name();
        if name == ".tmp" {
            continue;
        }
        let destination = to.join(&name);
        if path.is_dir() {
            copy_dir_safe(&path, &destination)?;
        } else if path.is_file() {
            std::fs::copy(&path, &destination)?;
        }
    }
    Ok(())
}

/// 在数据迁移前建立完整可回退快照：SQLite 一致性副本 + 附件目录原样副本 + 清单。
/// 快照写入 `data_dir/snapshots/pre-v1.3-*`，失败时返回错误并阻止迁移继续。
pub fn create_v13_snapshot(conn: &Connection, data_dir: &Path) -> Result<Option<PathBuf>> {
    if !needs_v13_snapshot(conn) {
        return Ok(None);
    }
    let stamp = chrono::Utc::now().format("%Y%m%d-%H%M%S").to_string();
    let short = uuid::Uuid::new_v4().to_string();
    let root = data_dir.join("snapshots");
    std::fs::create_dir_all(&root)?;
    let snapshot_dir = root.join(format!("pre-v1.3-{stamp}-{}", &short[..8]));
    std::fs::create_dir_all(&snapshot_dir)?;
    let db_file = snapshot_dir.join("stellajot.db");
    {
        let mut dest = Connection::open(&db_file)?;
        let backup = rusqlite::backup::Backup::new(conn, &mut dest)?;
        backup.run_to_completion(128, Duration::from_millis(5), None)?;
        drop(backup);
        dest.pragma_update(None, "journal_mode", "DELETE")?;
    }
    copy_dir_safe(&data_dir.join("attachments"), &snapshot_dir.join("attachments"))?;
    let old_version: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
            [],
            |row| row.get(0),
        )
        .unwrap_or(0);
    let manifest = serde_json::json!({
        "kind": "pre-v1.3-migration",
        "createdAt": now_ms(),
        "schemaVersion": old_version,
        "dbFile": "stellajot.db",
        "attachmentsIncluded": true,
    });
    std::fs::write(
        snapshot_dir.join("snapshot_manifest.json"),
        serde_json::to_vec_pretty(&manifest)?,
    )?;
    Ok(Some(snapshot_dir))
}

/// 已有旧库升级到 v12 前是否需要独立迁移前快照（空库/新建库或已是 v12+ 不触发）。
pub fn needs_v12_snapshot(conn: &Connection) -> bool {
    let has_migrations: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='schema_migrations'",
            [],
            |row| row.get(0),
        )
        .unwrap_or(0);
    if has_migrations == 0 {
        return false;
    }
    let current: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
            [],
            |row| row.get(0),
        )
        .unwrap_or(0);
    current > 0 && current < 12
}

/// 在 v12 迁移前建立完整可回退快照：一致 SQLite 副本 + `attachments/` + `private_attachments/` + 完整性校验。
/// 若刚刚完成原地恢复（snapshots/ 下已有 60 秒内的 `pre-restore-*` 快照），直接复用该快照路径避免重复堆叠。
pub fn create_v12_snapshot(conn: &Connection, data_dir: &Path) -> Result<Option<PathBuf>> {
    if !needs_v12_snapshot(conn) {
        return Ok(None);
    }
    let root = data_dir.join("snapshots");
    if root.is_dir() {
        let now_sys = SystemTime::now();
        if let Ok(entries) = std::fs::read_dir(&root) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let name_str = name.to_string_lossy();
                if name_str.starts_with("pre-restore-") {
                    if let Ok(meta) = entry.metadata() {
                        if let Ok(modified) = meta.modified() {
                            if now_sys
                                .duration_since(modified)
                                .map(|d| d.as_secs() <= 60)
                                .unwrap_or(false)
                            {
                                return Ok(Some(entry.path()));
                            }
                        }
                    }
                }
            }
        }
    }

    let stamp = chrono::Utc::now().format("%Y%m%d-%H%M%S").to_string();
    let short = uuid::Uuid::new_v4().to_string();
    std::fs::create_dir_all(&root)?;
    let snapshot_dir = root.join(format!("pre-v12-{stamp}-{}", &short[..8]));
    std::fs::create_dir_all(&snapshot_dir)?;
    let db_file = snapshot_dir.join("stellajot.db");
    {
        let mut dest = Connection::open(&db_file)?;
        let backup = rusqlite::backup::Backup::new(conn, &mut dest)?;
        backup.run_to_completion(128, Duration::from_millis(5), None)?;
        drop(backup);
        dest.pragma_update(None, "journal_mode", "DELETE")?;
        let integrity: String = dest.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
        if integrity != "ok" {
            let _ = std::fs::remove_dir_all(&snapshot_dir);
            return Err(ApiError::storage(format!(
                "v12 迁移前快照完整性校验失败：{integrity}"
            )));
        }
    }
    copy_dir_safe(&data_dir.join("attachments"), &snapshot_dir.join("attachments"))?;
    copy_dir_safe(
        &data_dir.join(crate::vault::PRIVATE_ATTACHMENTS_DIR),
        &snapshot_dir.join(crate::vault::PRIVATE_ATTACHMENTS_DIR),
    )?;
    let old_version: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
            [],
            |row| row.get(0),
        )
        .unwrap_or(0);
    let manifest = serde_json::json!({
        "kind": "pre-v12-migration",
        "createdAt": now_ms(),
        "schemaVersion": old_version,
        "dbFile": "stellajot.db",
        "attachmentsIncluded": true,
        "privateAttachmentsIncluded": true,
    });
    std::fs::write(
        snapshot_dir.join("snapshot_manifest.json"),
        serde_json::to_vec_pretty(&manifest)?,
    )?;
    Ok(Some(snapshot_dir))
}

fn ensure_v14_note_columns(conn: &Connection) -> Result<()> {
    let mut note_cols: Vec<String> = Vec::new();
    {
        let mut stmt = conn.prepare("PRAGMA table_info(notes)")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
        for row in rows {
            note_cols.push(row?);
        }
    }
    if !note_cols.iter().any(|c| c == "pinned_to_library") {
        conn.execute(
            "ALTER TABLE notes ADD COLUMN pinned_to_library INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    if !note_cols.iter().any(|c| c == "tags_json") {
        conn.execute(
            "ALTER TABLE notes ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'",
            [],
        )?;
    }
    if !note_cols.iter().any(|c| c == "sort_order") {
        conn.execute("ALTER TABLE notes ADD COLUMN sort_order REAL", [])?;
    }
    Ok(())
}

fn apply_v13_data_migration(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    use crate::storage::models::{note_from_row, NOTE_COLS};
    use crate::storage::writer::sync_note_doc;
    let tz_name: String = tx
        .query_row(
            "SELECT value_json FROM settings WHERE key='app.tz'",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .and_then(|raw| serde_json::from_str::<String>(&raw).ok())
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| crate::util::DEFAULT_TZ.to_string());
    let tz = crate::util::parse_tz(&tz_name).unwrap_or(chrono_tz::Asia::Shanghai);
    // NOTE_COLS 包含 v14 字段，确保 v1→v14 连续升级时读取 notes 行不缺列（幂等）。
    ensure_v14_note_columns(tx)?;
    let rows: Vec<(String, String, String, Option<String>, i64, i64, Option<i64>)> = {
        let mut stmt = tx.prepare(
            "SELECT id, title, body, day, created_at, legacy_resident, legacy_resident_at
             FROM notes WHERE v13_migrated = 0",
        )?;
        let mapped = stmt.query_map([], |row| {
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
        mapped.collect::<rusqlite::Result<Vec<_>>>()?
    };
    for (id, title, body, day, created_at, legacy_resident, legacy_resident_at) in rows {
        let mut next_body = body.clone();
        let legacy_title = if !title.trim().is_empty() {
            let first_line = next_body.lines().next().unwrap_or("");
            if next_body.trim().is_empty() {
                next_body = title.clone();
            } else if first_line.trim() != title.trim() {
                next_body = format!("{title}\n{next_body}");
            }
            Some(title.clone())
        } else {
            None
        };
        let mut next_day = day.clone();
        let mut is_legacy_resident = legacy_resident != 0;
        if day.is_none() {
            is_legacy_resident = true;
            // 时间戳可判定（2000..2100）才按原创建日归档，否则保留未定日期。
            if (946_684_800_000..=4_102_444_800_000).contains(&created_at) {
                next_day = Some(crate::util::local_date(created_at, tz));
            }
        }
        let resident_at = if is_legacy_resident {
            legacy_resident_at.or(Some(created_at))
        } else {
            legacy_resident_at
        };
        tx.execute(
            "UPDATE notes SET title='', body=?1, day=?2, legacy_resident=?3, legacy_resident_at=?4,
                    legacy_title=COALESCE(legacy_title, ?5), v13_migrated=1
             WHERE id=?6",
            params![
                next_body,
                next_day,
                if is_legacy_resident { 1 } else { 0 },
                resident_at,
                legacy_title,
                id
            ],
        )?;
        let sql = format!("SELECT {NOTE_COLS} FROM notes WHERE id=?1");
        if let Some(note) = tx
            .query_row(&sql, params![id], note_from_row)
            .optional()?
        {
            sync_note_doc(tx, &note)?;
        }
    }
    // 标记剩余所有旧行已处理（例如无标题、有日期的普通旧便签）。
    tx.execute("UPDATE notes SET v13_migrated = 1 WHERE v13_migrated = 0", [])?;
    Ok(())
}

pub fn schema_version(conn: &Connection) -> Result<i64> {
    let version: i64 = conn.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
        [],
        |row| row.get(0),
    )?;
    Ok(version)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::Database;
    use tempfile::tempdir;

    #[test]
    fn migration_creates_all_tables_triggers_and_defaults() {
        let dir = tempdir().unwrap();
        let db = Database::open(dir.path().join("test.db"), dir.path()).unwrap();
        let conn = db.conn();

        // WAL / FK / busy_timeout
        let mode: String = conn
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .unwrap();
        assert_eq!(mode.to_lowercase(), "wal");
        let fk: i64 = conn
            .query_row("PRAGMA foreign_keys", [], |row| row.get(0))
            .unwrap();
        assert_eq!(fk, 1);
        let timeout: i64 = conn
            .query_row("PRAGMA busy_timeout", [], |row| row.get(0))
            .unwrap();
        assert_eq!(timeout, 5000);

        // 11 张主表
        for table in MAIN_TABLES {
            let exists: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type IN ('table','view') AND name = ?1",
                    params![table],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(exists, 1, "缺少主表 {table}");
        }

        // 3 个 FTS5 同步触发器
        let triggers: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name IN ('search_insert','search_delete','search_update')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(triggers, 3);

        // schema_migrations 版本
        assert_eq!(schema_version(&conn).unwrap(), LATEST_SCHEMA_VERSION);

        // 附录 B 默认设置
        let settings: Vec<(String, String)> = conn
            .prepare("SELECT key, value_json FROM settings")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        let map: std::collections::HashMap<_, _> = settings.into_iter().collect();
        assert_eq!(map.get("ai.mode").map(String::as_str), Some("\"local\""));
        assert_eq!(map.get("policy_version").map(String::as_str), Some("1"));
        assert_eq!(
            map.get("schedule.rollover_hour").map(String::as_str),
            Some("4")
        );
        assert_eq!(
            map.get("schedule.carry_over_enabled").map(String::as_str),
            Some("true")
        );
        assert_eq!(
            map.get("schedule.carry_over_notes_enabled").map(String::as_str),
            Some("false")
        );
        assert_eq!(
            map.get("data.trash_retention_days").map(String::as_str),
            Some("30")
        );
        assert_eq!(map.get("data.backup_keep").map(String::as_str), Some("7"));
        assert_eq!(
            map.get("assistant.quiet_start").map(String::as_str),
            Some("\"21:00\"")
        );
        assert_eq!(
            map.get("assistant.auto_call_daily_limit").map(String::as_str),
            Some("20")
        );
        assert_eq!(map.get("app.autostart").map(String::as_str), Some("false"));
        assert_eq!(map.get("app.idle_collapse_sec").map(String::as_str), Some("\"instant\""));
        assert_eq!(map.get("notes.color_display").map(String::as_str), Some("\"dot\""));
        assert_eq!(map.get("notes.sort").map(String::as_str), Some("\"time\""));
        let colors: serde_json::Value =
            serde_json::from_str(map.get("notes.colors").expect("notes.colors")).unwrap();
        assert_eq!(colors.as_array().map(Vec::len), Some(4));
        assert_eq!(map.len(), DEFAULT_SETTINGS.len());

        // FTS5 trigram 可用性：插入投影自动同步，删除触发器可清理
        conn.execute(
            "INSERT INTO search_docs(source_kind, source_id, normalized, source_version) VALUES('note','n1','周五前请老王确认报价单',1)",
            [],
        )
        .unwrap();
        let hit: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM search_fts WHERE search_fts MATCH '\"确认报价\"'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(hit, 1);
        conn.execute("DELETE FROM search_docs WHERE source_id='n1'", [])
            .unwrap();
        let after: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM search_fts WHERE search_fts MATCH '\"确认报价\"'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(after, 0);
    }

    #[test]
    fn constraints_reject_inconsistent_items() {
        let dir = tempdir().unwrap();
        let db = Database::open(dir.path().join("test.db"), dir.path()).unwrap();
        let conn = db.conn();
        // due_day 与 due_at 互斥
        let err = conn.execute(
            "INSERT INTO items(id,kind,title,starts_at,due_day,due_at,tz,created_at,updated_at) VALUES('i1','event','x',100,'2026-12-20',100,'Asia/Shanghai',1,1)",
            [],
        );
        assert!(err.is_err());
        // event 必须有 starts_at
        let err = conn.execute(
            "INSERT INTO items(id,kind,title,tz,created_at,updated_at) VALUES('i2','event','x','Asia/Shanghai',1,1)",
            [],
        );
        assert!(err.is_err());
        // 外键
        let err = conn.execute(
            "INSERT INTO items(id,note_id,kind,title,tz,created_at,updated_at) VALUES('i3','missing','todo','x','Asia/Shanghai',1,1)",
            [],
        );
        assert!(err.is_err());
    }

    #[test]
    fn v13_migration_snapshots_first_and_moves_legacy_titles_and_residents_idempotently() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("legacy.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(MIGRATION_V1).unwrap();
            conn.execute_batch(
                "ALTER TABLE notes ADD COLUMN completed_at INTEGER;
                 CREATE TABLE IF NOT EXISTS schema_migrations (
                   version INTEGER PRIMARY KEY NOT NULL,
                   applied_at INTEGER NOT NULL,
                   description TEXT NOT NULL DEFAULT ''
                 );
                 INSERT INTO schema_migrations(version, applied_at, description) VALUES(1, 1, 'v1');
                 INSERT INTO schema_migrations(version, applied_at, description) VALUES(2, 2, 'v2');",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO settings(key,value_json) VALUES('app.tz','\"Asia/Shanghai\"')",
                [],
            )
            .unwrap();
            let created = crate::util::local_ms(
                "2026-12-01",
                Some("12:00"),
                crate::util::parse_tz("Asia/Shanghai").unwrap(),
            )
            .unwrap();
            let insert = "INSERT INTO notes(id,title,body,day,color,local_only,searchable,version,created_at,updated_at,deleted_at,completed_at) VALUES(?1,?2,?3,?4,?5,?6,1,1,?7,?7,NULL,NULL)";
            conn.execute(insert, params!["n1", "标题甲", "正文甲", Some("2026-12-20"), "sage", 1i64, created]).unwrap();
            conn.execute(insert, params!["n2", "标题乙", "标题乙\n正文乙", Some("2026-12-20"), "ivory", 0i64, created]).unwrap();
            conn.execute(insert, params!["n3", "只有标题", "", Some("2026-12-20"), "ivory", 0i64, created]).unwrap();
            conn.execute(insert, params!["n4", "", "旧常驻正文", Option::<String>::None, "apricot", 1i64, created]).unwrap();
            conn.execute(insert, params!["n5", "旧常驻标题", "无日期正文", Option::<String>::None, "mist", 0i64, 0i64]).unwrap();
        }

        let db = Database::open(&db_path, dir.path()).unwrap();
        // 迁移前快照存在，且快照内保留旧标题/旧常驻原始数据。
        let snapshots_root = dir.path().join("snapshots");
        let snapshot_dirs: Vec<_> = std::fs::read_dir(&snapshots_root)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| path.is_dir())
            .collect();
        assert_eq!(snapshot_dirs.len(), 1);
        let snapshot_db = snapshot_dirs[0].join("stellajot.db");
        assert!(snapshot_db.is_file());
        assert!(snapshot_dirs[0].join("snapshot_manifest.json").is_file());
        {
            let snap = Connection::open(&snapshot_db).unwrap();
            let old_body: String = snap
                .query_row("SELECT body FROM notes WHERE id='n1'", [], |row| row.get(0))
                .unwrap();
            assert_eq!(old_body, "正文甲");
            let old_resident_day: Option<String> = snap
                .query_row("SELECT day FROM notes WHERE id='n4'", [], |row| row.get(0))
                .unwrap();
            assert!(old_resident_day.is_none());
        }
        let snapshot_setting = db.get_setting_json("migration.v13_snapshot").unwrap().unwrap();
        assert!(!snapshot_setting.as_str().unwrap_or("").is_empty());

        let n1 = db.get_note("n1").unwrap();
        assert_eq!(n1.body, "标题甲\n正文甲");
        assert!(n1.title.is_empty());
        assert_eq!(n1.legacy_title.as_deref(), Some("标题甲"));
        assert_eq!(n1.color, "sage");
        assert!(n1.local_only);
        assert!(!n1.legacy_resident);

        let n2 = db.get_note("n2").unwrap();
        assert_eq!(n2.body, "标题乙\n正文乙");
        let n3 = db.get_note("n3").unwrap();
        assert_eq!(n3.body, "只有标题");
        let exported = db.export_day("2026-12-20", n3.created_at).unwrap();
        let md = std::fs::read_to_string(exported.path).unwrap();
        assert_eq!(md.matches("标题乙").count(), 1);
        assert_eq!(md.matches("只有标题").count(), 1);
        assert!(!md.contains("标题甲"));

        let n4 = db.get_note("n4").unwrap();
        let expected_day = crate::util::local_date(
            n4.legacy_resident_at.expect("原常驻创建时间"),
            crate::util::parse_tz("Asia/Shanghai").unwrap(),
        );
        assert_eq!(n4.day.as_deref(), Some(expected_day.as_str()));
        assert!(n4.legacy_resident);
        let page = db.list_notes_with_legacy(1, 0).unwrap();
        assert!(page.iter().any(|n| n.id == "n4"));
        assert!(page.iter().any(|n| n.id == "n5"));
        assert_eq!(n4.color, "apricot");
        assert!(n4.local_only);
        assert_eq!(n4.body, "旧常驻正文");

        let n5 = db.get_note("n5").unwrap();
        assert_eq!(n5.day, None, "不可判定创建日的旧常驻进入未定日期");
        assert!(n5.legacy_resident);
        assert_eq!(n5.body, "旧常驻标题\n无日期正文");
        assert_eq!(n5.color, "mist");
        drop(db);

        // 重复打开：只追加一次标题，不重复建立快照。
        let db2 = Database::open(&db_path, dir.path()).unwrap();
        assert_eq!(db2.get_note("n1").unwrap().body, "标题甲\n正文甲");
        assert_eq!(db2.get_note("n5").unwrap().body, "旧常驻标题\n无日期正文");
        let snapshot_count = std::fs::read_dir(&snapshots_root).unwrap().count();
        assert_eq!(snapshot_count, 1);
        // 新便签不会被迁移改写。
        let fresh = db2
            .create_note(
                "fresh",
                crate::storage::models::CreateNoteInput {
                    title: String::new(),
                    body: "新正文".into(),
                    day: Some("2026-12-21".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(fresh.body, "新正文");
        assert_eq!(fresh.color, "none");
        assert!(!fresh.legacy_resident);
        assert_eq!(fresh.legacy_title, None);
    }

    #[test]
    fn v4_migration_adds_reminder_events_and_migrates_old_idle_zero_to_manual_and_dark_appearance() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("v3.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(MIGRATION_V1).unwrap();
            conn.execute_batch(
                "ALTER TABLE notes ADD COLUMN completed_at INTEGER;
                 ALTER TABLE notes ADD COLUMN legacy_resident INTEGER NOT NULL DEFAULT 0;
                 ALTER TABLE notes ADD COLUMN legacy_resident_at INTEGER;
                 ALTER TABLE notes ADD COLUMN legacy_title TEXT;
                 ALTER TABLE notes ADD COLUMN v13_migrated INTEGER NOT NULL DEFAULT 1;
                 CREATE TABLE IF NOT EXISTS schema_migrations (
                   version INTEGER PRIMARY KEY NOT NULL,
                   applied_at INTEGER NOT NULL,
                   description TEXT NOT NULL DEFAULT ''
                 );
                 INSERT INTO schema_migrations(version, applied_at, description) VALUES(1, 1, 'v1');
                 INSERT INTO schema_migrations(version, applied_at, description) VALUES(2, 2, 'v2');
                 INSERT INTO schema_migrations(version, applied_at, description) VALUES(3, 3, 'v3');
                 INSERT INTO settings(key,value_json) VALUES('app.idle_collapse_sec','0');
                 INSERT INTO settings(key,value_json) VALUES('window.appearance','\"dark\"');",
            )
            .unwrap();
        }
        let db = Database::open(&db_path, dir.path()).unwrap();
        assert_eq!(schema_version(&db.conn()).unwrap(), LATEST_SCHEMA_VERSION);
        assert_eq!(
            db.get_setting_json("app.idle_collapse_sec").unwrap(),
            Some(serde_json::json!("manual"))
        );
        assert_eq!(
            db.get_setting_json("window.theme").unwrap(),
            Some(serde_json::json!("dusk"))
        );
        assert_eq!(
            db.get_setting_json("reminders.sound_enabled").unwrap(),
            Some(serde_json::json!(true))
        );
        // 重复打开保持幂等。
        drop(db);
        let db2 = Database::open(&db_path, dir.path()).unwrap();
        assert_eq!(
            db2.get_setting_json("app.idle_collapse_sec").unwrap(),
            Some(serde_json::json!("manual"))
        );
        assert_eq!(
            db2.get_setting_json("window.theme").unwrap(),
            Some(serde_json::json!("dusk"))
        );
    }
}
