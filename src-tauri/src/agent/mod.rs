//! WP-04 隐身个人助手内核。
//!
//! 模块划分：
//! - [`credentials`]：系统凭据库抽象（Windows Credential Manager / 测试内存实现）、掩码与配置校验；
//! - [`gate`]：统一外发门控、静默时段、每日自动预算、连续忽略暂停、来源隐私检查、在途核验（Post-Check）；
//! - [`client`]：DeepSeek 兼容 HTTP 客户端（rustls + reqwest blocking，超时/取消/错误映射）；
//! - [`diff`]：本地确定性事实差异检测（否定词 / 限定词 / 数字金额 / 百分比 / 日期时间）；
//! - [`tasks`]：四项核心能力（分拣 / 回捞 / 前置 / 润色）的本地准备、严格 JSON 校验、提案落库与 `//` 路由；
//! - [`types`]：IPC DTO 契约。

pub mod actions;
pub mod assistant;
pub mod client;
pub mod credentials;
pub mod diff;
pub mod gate;
pub mod intent;
pub mod tasks;
pub mod tools;
pub mod types;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use serde_json::json;
use rusqlite::Connection;

use crate::error::{ApiError, Result};
use crate::storage::models::{DomainEvent, DomainEventName};
use crate::storage::policy::bump_policy_version;
use crate::storage::{read_setting_bool, read_setting_string, record_history, Database};
use crate::util::now_ms as system_now_ms;

pub use client::{
    resolve_chat_endpoint, resolve_models_endpoint, ChatMessage, ChatRequest, ClientConfig,
    ClientError, ClientErrorKind, DeepSeekClient, DEFAULT_TIMEOUT_MS,
};
pub use credentials::{
    mask_api_key, CredentialError, CredentialStore, KeyringStore, MemoryCredentialStore,
    UnavailableCredentialStore, KEYRING_SERVICE, KEY_ACCOUNT,
};
pub use gate::{
    evaluate_precheck, in_quiet_hours, parse_hhmm, post_check, validate_sources, ActiveRequest,
    AiSettings, GateRequest, PostCheck, RequestSnapshot, SuggestionPauseState,
};
pub use types::*;

use client::ChatCompletion;
use credentials::{
    normalize_provider, validate_api_key, validate_base_url, validate_model, DEFAULT_BASE_URL,
    DEFAULT_MODEL, DEFAULT_PROVIDER,
};
use gate::{
    assistant_pauses, evaluate_precheck as gate_precheck, finish_agent_job, insert_agent_job,
    load_ai_settings, post_check as gate_post_check, resume_suggestions, write_setting_value,
};
use tasks::{
    persist_proposal_checked, prepare_from_input, PrepareOutcome, ProposalDraft, TaskPlan,
};

/// 隐身个人助手服务：无状态数据库访问 + 凭据库 + 在途请求注册表 + 自动调用并发槽。
pub struct AgentService {
    credentials: Arc<dyn CredentialStore>,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    requests: Mutex<HashMap<String, Arc<ActiveRequest>>>,
    // Only fingerprints of previously delivered general-chat pairs. No private record scan.
    chat_receipts: Mutex<std::collections::VecDeque<String>>,
    auto_slot: Mutex<Option<String>>,
    default_timeout_ms: u64,
    client: DeepSeekClient,
}

impl AgentService {
    /// 生产默认：Windows 系统凭据管理器 + 系统时钟。
    pub fn production() -> Self {
        Self::with_parts(
            Arc::new(KeyringStore::new()),
            Arc::new(system_now_ms),
            DEFAULT_TIMEOUT_MS,
        )
    }

    /// 测试/注入构造：可替换凭据库、时钟与默认超时。
    pub fn with_parts(
        credentials: Arc<dyn CredentialStore>,
        clock: Arc<dyn Fn() -> i64 + Send + Sync>,
        default_timeout_ms: u64,
    ) -> Self {
        Self {
            credentials,
            clock,
            requests: Mutex::new(HashMap::new()),
            chat_receipts: Mutex::new(Default::default()),
            auto_slot: Mutex::new(None),
            default_timeout_ms,
            client: DeepSeekClient::new(),
        }
    }

    pub fn now(&self) -> i64 {
        (self.clock)()
    }

    // ------------------------------------------------------------ 凭据与配置

    fn key_ref(db: &Database) -> Result<String> {
        db.with_conn(|conn| read_setting_string(conn, "ai.key_ref", ""))
    }

    fn read_secret(&self, key_ref: &str) -> Result<Option<String>> {
        if key_ref.trim().is_empty() {
            return Ok(None);
        }
        let secret = self
            .credentials
            .get_secret(key_ref)
            .map_err(|error| error.into_api_error())?;
        Ok(secret.filter(|value| !value.trim().is_empty()))
    }

    /// 读取当前有效 API Key（仅原生层内存中使用，绝不返回前端或写入 SQLite）。
    pub fn resolve_api_key(&self, db: &Database) -> Result<Option<String>> {
        let key_ref = Self::key_ref(db)?;
        self.read_secret(&key_ref)
    }

    fn status_from_conn(conn: &Connection, configured: bool, now: i64) -> Result<AiConfigStatus> {
        let settings = load_ai_settings(conn, now)?;
        Ok(AiConfigStatus {
            configured,
            provider: settings.provider,
            base_url: settings.base_url,
            model: settings.model,
            masked_key: if configured {
                settings.key_mask
            } else {
                String::new()
            },
            mode: settings.mode,
            policy_version: settings.policy_version,
            daily_auto_used: settings.daily_auto_used,
            daily_auto_limit: settings.daily_auto_limit,
            quiet_start: settings.quiet_start,
            quiet_end: settings.quiet_end,
            auto_scope: settings.auto_scope,
        })
    }

    /// 仅返回非敏感配置与掩码；不含明文 Key。
    pub fn get_ai_config_status(&self, db: &Database) -> Result<AiConfigStatus> {
        let now = self.now();
        let key_ref = Self::key_ref(db)?;
        let configured = self.read_secret(&key_ref)?.is_some();
        db.with_conn(|conn| Self::status_from_conn(conn, configured, now))
    }

    /// 保存 AI 配置。若传入 `api_key`，写入系统凭据库并只更新掩码。
    /// 首次成功配置 Key 且用户未主动锁定纯本地时，默认切至按需模式（`ondemand`）。
    pub fn save_ai_config(
        &self,
        db: &Database,
        operation_id: &str,
        provider: &str,
        base_url: &str,
        model: &str,
        api_key: Option<&str>,
    ) -> Result<AiConfigStatus> {
        let op = operation_id.trim();
        if op.is_empty() {
            return Err(ApiError::validation("operationId 不能为空"));
        }
        if db.batch_id_for_operation(op)?.is_some() {
            return self.get_ai_config_status(db);
        }
        let provider = normalize_provider(provider)?;
        let base_url = validate_base_url(base_url)?;
        let model = validate_model(model)?;
        let new_key = api_key.map(str::trim).filter(|value| !value.is_empty());
        if let Some(key) = new_key {
            validate_api_key(key)?;
        }
        let existing_ref = Self::key_ref(db)?;
        let existing_secret = self.read_secret(&existing_ref)?;
        let had_key = existing_secret.is_some();

        let mut stored_new_key = false;
        if let Some(key) = new_key {
            // 写入系统凭据库；失败时明确报错，绝不退化为明文写入 SQLite。
            self.credentials
                .set_secret(KEY_ACCOUNT, key)
                .map_err(|error| error.into_api_error())?;
            stored_new_key = true;
        }
        let now = self.now();
        let new_key_owned = new_key.map(str::to_string);
        let op_owned = op.to_string();
        let outcome = db.execute_idempotent::<AiConfigStatus, _>(&op_owned, "user", move |tx, op, batch| {
            let mode_before = read_setting_string(tx, "ai.mode", "local")?;
            let local_locked = read_setting_bool(tx, "ai.local_locked", false)?;
            let before_value = json!({
                "provider": read_setting_string(tx, "ai.provider", DEFAULT_PROVIDER)?,
                "baseUrl": read_setting_string(tx, "ai.base_url", DEFAULT_BASE_URL)?,
                "model": read_setting_string(tx, "ai.model", DEFAULT_MODEL)?,
                "keyRef": read_setting_string(tx, "ai.key_ref", "")?,
                "keyMask": read_setting_string(tx, "ai.key_mask", "")?,
                "mode": mode_before,
            });
            write_setting_value(tx, "ai.provider", &json!(provider))?;
            write_setting_value(tx, "ai.base_url", &json!(base_url))?;
            write_setting_value(tx, "ai.model", &json!(model))?;
            let mut configured = had_key;
            if let Some(key) = &new_key_owned {
                write_setting_value(tx, "ai.key_ref", &json!(KEY_ACCOUNT))?;
                write_setting_value(tx, "ai.key_mask", &json!(mask_api_key(key)))?;
                configured = true;
            } else if had_key && existing_ref.is_empty() {
                write_setting_value(tx, "ai.key_ref", &json!(KEY_ACCOUNT))?;
            } else if !configured {
                write_setting_value(tx, "ai.key_ref", &json!(""))?;
                write_setting_value(tx, "ai.key_mask", &json!(""))?;
            }
            let mut events = Vec::new();
            if new_key_owned.is_some() && !had_key && mode_before == "local" && !local_locked {
                write_setting_value(tx, "ai.mode", &json!("ondemand"))?;
                events.push(DomainEvent::new(DomainEventName::Policy, "ai.mode", 0));
            }
            let after_value = json!({
                "provider": provider,
                "baseUrl": base_url,
                "model": model,
                "keyRef": read_setting_string(tx, "ai.key_ref", "")?,
                "keyMask": read_setting_string(tx, "ai.key_mask", "")?,
                "mode": read_setting_string(tx, "ai.mode", "local")?,
            });
            record_history(
                tx,
                op,
                batch,
                "user",
                "setting",
                "ai.config",
                None,
                None,
                Some(before_value),
                Some(after_value),
            )?;
            let status = Self::status_from_conn(tx, configured, now)?;
            Ok((status, events))
        });
        match outcome {
            Ok(status) => Ok(status),
            Err(error) => {
                // 数据库事务失败时尽力回滚已写入的系统凭据。
                if stored_new_key {
                    match &existing_secret {
                        Some(old) => {
                            let _ = self.credentials.set_secret(KEY_ACCOUNT, old);
                        }
                        None => {
                            let _ = self.credentials.delete_secret(KEY_ACCOUNT);
                        }
                    }
                }
                Err(error)
            }
        }
    }

    /// 删除系统凭据与掩码，自动降级为纯本地模式，递增 policy_version 并作废在途/排队任务。
    pub fn clear_ai_key(&self, db: &Database, operation_id: &str) -> Result<AiConfigStatus> {
        let op = operation_id.trim();
        if op.is_empty() {
            return Err(ApiError::validation("operationId 不能为空"));
        }
        if db.batch_id_for_operation(op)?.is_some() {
            return self.get_ai_config_status(db);
        }
        let existing_ref = Self::key_ref(db).unwrap_or_default();
        // 删除系统凭据：条目不存在视为成功；引用被清空后即便平台删除失败也无法再被读取使用。
        let _ = self.credentials.delete_secret(KEY_ACCOUNT);
        if !existing_ref.is_empty() && existing_ref != KEY_ACCOUNT {
            let _ = self.credentials.delete_secret(&existing_ref);
        }
        let now = self.now();
        let op_owned = op.to_string();
        let status = db.execute_idempotent::<AiConfigStatus, _>(&op_owned, "user", move |tx, op, batch| {
            let before_value = json!({
                "keyRef": read_setting_string(tx, "ai.key_ref", "")?,
                "keyMask": read_setting_string(tx, "ai.key_mask", "")?,
                "mode": read_setting_string(tx, "ai.mode", "local")?,
            });
            write_setting_value(tx, "ai.key_ref", &json!(""))?;
            write_setting_value(tx, "ai.key_mask", &json!(""))?;
            write_setting_value(tx, "ai.mode", &json!("local"))?;
            // 自动降级不等于用户主动锁定纯本地：之后重新配置 Key 仍会推荐按需模式。
            write_setting_value(tx, "ai.local_locked", &json!(false))?;
            let version = bump_policy_version(tx, "清除 AI 密钥", now)?;
            let after_value = json!({
                "keyRef": "",
                "keyMask": "",
                "mode": "local",
                "policyVersion": version,
            });
            record_history(
                tx,
                op,
                batch,
                "user",
                "setting",
                "ai.config",
                None,
                None,
                Some(before_value),
                Some(after_value),
            )?;
            let status = Self::status_from_conn(tx, false, now)?;
            let events = vec![DomainEvent::new(DomainEventName::Policy, "ai.mode", version)];
            Ok((status, events))
        })?;
        // 在途请求全部作废：迟到结果会在 Post-Check 被丢弃。
        self.cancel_all_requests();
        Ok(status)
    }

    /// 仅由用户主动点击触发：向配置端点发起轻量连接检测，绝不携带任何便签、待办、截图或历史文本。
    /// 无参调用沿用既有语义：纯本地模式直接拒绝（0 网络请求）。
    pub fn verify_ai_connection(&self, db: &Database) -> Result<VerifyConnectionResult> {
        self.verify_ai_connection_with(db, None, None, None)
    }

    /// 设置页「测试连接」：优先使用表单中尚未保存的 Base URL / 模型 / API Key（Key 仅内存使用），
    /// 未传则回退数据库设置 + 系统凭据库。显式携带表单参数时，即使用户当前为纯本地模式也允许
    /// 仅含固定 ping 的探测（0 便签正文、0 待办、0 历史、0 截图；未点击按钮时纯本地依旧 0 网络）。
    pub fn verify_ai_connection_with(
        &self,
        db: &Database,
        base_url: Option<&str>,
        model: Option<&str>,
        api_key: Option<&str>,
    ) -> Result<VerifyConnectionResult> {
        let now = self.now();
        let settings = db.with_conn(|conn| load_ai_settings(conn, now))?;
        let explicit_override = base_url.map(|value| !value.trim().is_empty()).unwrap_or(false)
            || model.map(|value| !value.trim().is_empty()).unwrap_or(false)
            || api_key.map(|value| !value.trim().is_empty()).unwrap_or(false);
        if settings.mode == "local" && !explicit_override {
            return Err(ApiError::policy_denied(
                "纯本地模式下不发起任何连接测试；请先切换到按需或智能模式，或填写表单后直接点击「测试连接」。",
            ));
        }
        let base_url_eff = match base_url.map(str::trim).filter(|value| !value.is_empty()) {
            Some(value) => validate_base_url(value)?,
            None => settings.base_url.clone(),
        };
        let model_eff = match model.map(str::trim).filter(|value| !value.is_empty()) {
            Some(value) => validate_model(value)?,
            None => settings.model.clone(),
        };
        let api_key_eff = match api_key.map(str::trim).filter(|value| !value.is_empty()) {
            Some(value) => {
                validate_api_key(value)?;
                value.to_string()
            }
            None => self
                .read_secret(&settings.key_ref)?
                .ok_or_else(|| ApiError::policy_denied("尚未配置 API Key，无法测试连接。"))?,
        };
        let config = ClientConfig {
            base_url: base_url_eff,
            api_key: api_key_eff,
            model: model_eff.clone(),
        };
        // 固定探测内容：不包含任何用户资料；max_tokens=16 兼容推理型模型（content 或 reasoning_content 非空即可）。
        let request = ChatRequest {
            messages: vec![
                ChatMessage::system("You are a connectivity probe. Reply with the single word: pong"),
                ChatMessage::user("ping"),
            ],
            json_mode: false,
            max_tokens: Some(16),
            temperature: Some(0.0),
            timeout_ms: Some(client::VERIFY_TIMEOUT_MS),
            stream: false,
        };
        let started = Instant::now();
        let outcome = self.client.complete(&config, &request, None);
        let latency_ms = started.elapsed().as_millis() as i64;
        match outcome {
            Ok(_) => Ok(VerifyConnectionResult {
                ok: true,
                message: "连接成功：模型服务可访问（仅发送固定 ping，不含任何便签内容）".to_string(),
                latency_ms,
                status_code: Some(200),
                model: model_eff,
            }),
            Err(error) => Ok(VerifyConnectionResult {
                ok: false,
                message: error.message,
                latency_ms,
                status_code: error.status,
                model: model_eff,
            }),
        }
    }

    /// 设置页「获取模型列表」：仅 `GET <models_endpoint>`，只携带 Authorization 与会话标记，
    /// 绝不发送任何便签、待办、历史或截图内容；显式点击时纯本地模式同样允许（需提供 Key）。
    pub fn list_ai_models(
        &self,
        db: &Database,
        base_url: Option<&str>,
        api_key: Option<&str>,
    ) -> Result<AiModelsResult> {
        let now = self.now();
        let settings = db.with_conn(|conn| load_ai_settings(conn, now))?;
        let base_url_eff = match base_url.map(str::trim).filter(|value| !value.is_empty()) {
            Some(value) => validate_base_url(value)?,
            None => settings.base_url.clone(),
        };
        let api_key_eff = match api_key.map(str::trim).filter(|value| !value.is_empty()) {
            Some(value) => {
                validate_api_key(value)?;
                value.to_string()
            }
            None => self
                .read_secret(&settings.key_ref)?
                .ok_or_else(|| ApiError::policy_denied("尚未配置 API Key，无法获取模型列表。"))?,
        };
        let endpoint =
            resolve_models_endpoint(&base_url_eff).map_err(|error| error.into_api_error())?;
        let started = Instant::now();
        let models = self
            .client
            .list_models(&base_url_eff, &api_key_eff)
            .map_err(|error| error.into_api_error())?;
        let latency_ms = started.elapsed().as_millis() as i64;
        Ok(AiModelsResult {
            models,
            endpoint,
            latency_ms,
        })
    }

    // ------------------------------------------------------------ 在途请求与并发槽

    fn register_request(
        &self,
        request_id: &str,
        task: AgentTask,
        trigger: Trigger,
        now: i64,
    ) -> Result<Arc<ActiveRequest>> {
        let mut map = self
            .requests
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if map.contains_key(request_id) {
            return Err(ApiError::validation(
                "相同 requestId 的请求正在进行中，请勿重复提交。",
            ));
        }
        let active = Arc::new(ActiveRequest::new(request_id, task, trigger, now));
        map.insert(request_id.to_string(), active.clone());
        Ok(active)
    }

    fn unregister_request(&self, request_id: &str) {
        let mut map = self
            .requests
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        map.remove(request_id);
    }

    /// 取消指定在途请求；返回是否找到活动请求。
    pub fn cancel_request(&self, request_id: &str) -> bool {
        let map = self
            .requests
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match map.get(request_id) {
            Some(active) => {
                active.cancel();
                true
            }
            None => false,
        }
    }

    /// 取消全部在途请求（清除密钥 / 切回纯本地）。
    pub fn cancel_all_requests(&self) {
        let map = self
            .requests
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for active in map.values() {
            active.cancel();
        }
    }

    /// 模式切换时取消不再允许的在途请求：切纯本地取消全部；smart→ondemand 取消全部自动请求。
    pub fn cancel_requests_for_mode(&self, old_mode: &str, new_mode: &str) {
        if new_mode == "local" {
            self.cancel_all_requests();
            return;
        }
        if old_mode == "smart" && new_mode == "ondemand" {
            let map = self
                .requests
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            for active in map.values() {
                if active.trigger == Trigger::Auto {
                    active.cancel();
                }
            }
        }
    }

    pub fn active_request_count(&self) -> usize {
        self.requests
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .len()
    }

    fn acquire_auto_slot(&self, request_id: &str) -> Result<()> {
        let mut slot = self
            .auto_slot
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(current) = slot.as_deref() {
            if current != request_id {
                return Err(ApiError::new(
                    "AUTO_BUSY",
                    "已有自动请求正在进行中，本次自动调用已跳过。",
                ));
            }
        }
        *slot = Some(request_id.to_string());
        Ok(())
    }

    fn release_auto_slot(&self, request_id: &str) {
        let mut slot = self
            .auto_slot
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if slot.as_deref() == Some(request_id) {
            *slot = None;
        }
    }

    // ------------------------------------------------------------ 暂停与恢复

    pub fn get_assistant_pauses(&self, db: &Database) -> Result<Vec<SuggestionPause>> {
        let now = self.now();
        db.with_conn(|conn| assistant_pauses(conn, now))
    }

    pub fn resume_assistant_suggestions(
        &self,
        db: &Database,
        kind: Option<&str>,
    ) -> Result<Vec<SuggestionPause>> {
        resume_suggestions(db, kind, self.now())
    }

    // ------------------------------------------------------------ 外发范围预览

    /// 预览本次会发送的内容与来源清单（纯本地，0 网络请求）。
    pub fn preview_outbound_scope(
        &self,
        db: &Database,
        input: &AgentTaskInput,
    ) -> Result<OutboundPreview> {
        let now = self.now();
        let trigger = Trigger::parse(input.trigger.as_deref())
            .ok_or_else(|| ApiError::validation("trigger 只能是 explicit 或 auto"))?;
        let request_id = input
            .request_id
            .clone()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let mode = db.with_conn(|conn| read_setting_string(conn, "ai.mode", "local"))?;
        // 普通问答 / 本地搜索 / 今日导出不经过模型外发，无需范围确认。
        if input.task.is_none() {
            let raw = input
                .command
                .clone()
                .or_else(|| input.text.clone())
                .unwrap_or_default();
            let raw = raw.trim();
            if !raw.is_empty() {
                match tasks::parse_command(raw) {
                    tasks::CommandIntent::Chat(_) | tasks::CommandIntent::Recall(_) => {
                        return Ok(OutboundPreview {
                            task: "chat".to_string(),
                            trigger: trigger.as_str().to_string(),
                            mode,
                            scope_summary: "本地处理（普通问答或本地检索，0 次模型请求）".to_string(),
                            items: Vec::new(),
                            total_chars: 0,
                            requires_confirmation: false,
                            uses_history: false,
                            uses_ocr_text: false,
                            uses_background_prep: false,
                        });
                    }
                    _ => {}
                }
            }
        }
        match prepare_from_input(db, None, input, trigger, &request_id, now)? {
            PrepareOutcome::Prepared(prepared) => Ok(prepared.preview),
            PrepareOutcome::Immediate(result) => Ok(result.preview.unwrap_or(OutboundPreview {
                task: result.task.clone(),
                trigger: trigger.as_str().to_string(),
                mode,
                scope_summary: result
                    .message
                    .clone()
                    .unwrap_or_else(|| "无需发送任何内容（0 次模型请求）".to_string()),
                items: Vec::new(),
                total_chars: 0,
                requires_confirmation: false,
                uses_history: false,
                uses_ocr_text: false,
                uses_background_prep: false,
            })),
        }
    }

    // ------------------------------------------------------------ 执行四项能力

    pub fn run_task(
        &self,
        db: &Database,
        task: AgentTask,
        input: &AgentTaskInput,
    ) -> Result<AgentResult> {
        self.run_inner(db, Some(task), input)
    }

    /// 解析并执行 QuickBar `//` 自然指令：
    /// - 润色 / 翻译 / 准备 / 显式分拣沿用原门控与提案流程；
    /// - 回捞改为纯本地检索（0 次模型请求），直接给出日期、原句与来源；
    /// - 其余普通问题/助手操作转交临时对话（agent_chat）。
    pub fn run_command(&self, db: &Database, input: &AgentTaskInput) -> Result<AgentResult> {
        let raw = input
            .command
            .clone()
            .or_else(|| input.text.clone())
            .unwrap_or_default();
        let raw = raw.trim();
        if !raw.is_empty() {
            match tasks::parse_command(raw) {
                tasks::CommandIntent::Chat(message) => {
                    let chat_input = AssistantChatInput {
                        request_id: input.request_id.clone(),
                        conversation_id: None,
                        message,
                        history: Vec::new(),
                        context_refs: None,
                        exclude_source_ids: None,
                        selected_targets: None,
                        confirm_context: false,
                        origin: input.origin.clone(),
                    };
                    let chat = self.chat(db, &chat_input)?;
                    return Ok(agent_result_from_chat(chat));
                }
                tasks::CommandIntent::Recall(query) => {
                    return self.local_recall_command(db, input, &query);
                }
                _ => {}
            }
        }
        self.run_inner(db, None, input)
    }

    /// 显式回捞 `//找…` / `//查…`：只在本地检索并返回日期 + 原句 + 来源，绝不外发。
    fn local_recall_command(
        &self,
        db: &Database,
        input: &AgentTaskInput,
        query: &str,
    ) -> Result<AgentResult> {
        let now = self.now();
        let request_id = input
            .request_id
            .clone()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let trigger = Trigger::parse(input.trigger.as_deref())
            .ok_or_else(|| ApiError::validation("trigger 只能是 explicit 或 auto"))?;
        let settings = db.with_conn(|conn| load_ai_settings(conn, now))?;
        let range = if input.date_from.is_none() && input.date_to.is_none() {
            intent::resolve_date_range(query, now, &settings.tz)
        } else {
            None
        };
        let date_from = input
            .date_from
            .clone()
            .or_else(|| range.as_ref().map(|(from, _)| from.clone()));
        let date_to = input
            .date_to
            .clone()
            .or_else(|| range.as_ref().map(|(_, to)| to.clone()));
        let evidence = tools::search_records(
            db,
            &tools::SearchRecordsInput {
                query: query.to_string(),
                source_kinds: input.source_kinds.clone(),
                date_from,
                date_to,
                limit: None,
            },
        )?;
        let results: Vec<RecallEntry> = evidence
            .iter()
            .map(|item| RecallEntry {
                source_kind: item.source_kind.clone(),
                source_id: item.source_id.clone(),
                source_version: item.source_version,
                title: item.title.clone(),
                date: item.date.clone(),
                quote: item.quote.clone(),
                summary: item.summary.clone(),
                note_id: item.note_id.clone(),
                local_only: item.local_only,
            })
            .collect();
        let preview = OutboundPreview {
            task: "recall".to_string(),
            trigger: trigger.as_str().to_string(),
            mode: settings.mode.clone(),
            scope_summary: if results.is_empty() {
                "本地未找到可回捞的记录（0 次模型请求）".to_string()
            } else {
                format!("本地检索到 {} 条记录（结果仅在本机展示，0 次模型请求）", results.len())
            },
            items: Vec::new(),
            total_chars: 0,
            requires_confirmation: false,
            uses_history: false,
            uses_ocr_text: false,
            uses_background_prep: false,
        };
        let status = if results.is_empty() { "no_result" } else { "ok" };
        let message = if results.is_empty() {
            Some("未找到相关记录".to_string())
        } else {
            None
        };
        let mut result = AgentResult::base(
            &request_id,
            "recall",
            trigger,
            status,
            settings.policy_version,
            Some(preview),
        );
        result.message = message.clone();
        result.daily_auto_used = settings.daily_auto_used;
        result.daily_auto_limit = settings.daily_auto_limit;
        result.recall = Some(RecallResult {
            query: query.to_string(),
            summary: if results.is_empty() {
                "未找到相关记录".to_string()
            } else {
                format!("找到 {} 条相关记录", results.len())
            },
            results,
            candidates_considered: evidence.len(),
            message,
        });
        Ok(result)
    }

    fn run_inner(
        &self,
        db: &Database,
        task_override: Option<AgentTask>,
        input: &AgentTaskInput,
    ) -> Result<AgentResult> {
        let now = self.now();
        let trigger = Trigger::parse(input.trigger.as_deref())
            .ok_or_else(|| ApiError::validation("trigger 只能是 explicit 或 auto"))?;
        let request_id = input
            .request_id
            .clone()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        if request_id.len() > 120 {
            return Err(ApiError::validation("requestId 过长（最多 120 字符）"));
        }
        // 先注册在途句柄：重复提交相同 requestId 被拒绝，cancel 随时可定位。
        let active = self.register_request(
            &request_id,
            task_override.unwrap_or(AgentTask::Triage),
            trigger,
            now,
        )?;
        let mut guard = RunGuard {
            service: self,
            request_id: request_id.clone(),
            auto_reserved: false,
        };

        // 1) 本地准备（来源核对、去重、组装消息与预览）。
        let prepared = match prepare_from_input(db, task_override, input, trigger, &request_id, now)? {
            PrepareOutcome::Prepared(prepared) => *prepared,
            PrepareOutcome::Immediate(result) => return Ok(result),
        };
        let task = prepared.task;

        // 2) 发送前门控（0 网络请求即可拒绝）。
        let has_key = self.resolve_api_key(db)?.is_some();
        let gate_req = prepared.gate_request();
        let gate_policy_version = db.with_conn(|conn| {
            let settings = load_ai_settings(conn, self.now())?;
            gate_precheck(conn, &settings, has_key, &gate_req, self.now())?;
            Ok(settings.policy_version)
        })?;
        if trigger == Trigger::Auto {
            // 同一时间最多 1 个自动请求。
            self.acquire_auto_slot(&request_id)?;
            guard.auto_reserved = true;
        }

        // 3) 发送前事务：再次核对权限/来源，原子递增当日自动计数并登记运行中作业。
        let (snapshot, job_id, used_after, daily_limit) = db.with_tx(|tx| {
            let now2 = self.now();
            let settings = load_ai_settings(tx, now2)?;
            gate_precheck(tx, &settings, has_key, &gate_req, now2)?;
            if settings.policy_version != gate_policy_version {
                return Err(ApiError::new(
                    "POLICY_CHANGED",
                    "权限版本已更新，请求已取消。",
                ));
            }
            validate_sources(tx, &prepared.sources, true)?;
            let mut used_after = settings.daily_auto_used;
            if trigger == Trigger::Auto {
                // 预算检查在 gate_precheck 中完成；此处原子递增当日计数。
                used_after = settings.daily_auto_used + 1;
                write_setting_value(tx, "assistant.auto_used_date", &json!(settings.today))?;
                write_setting_value(tx, "assistant.auto_used_count", &json!(used_after))?;
            }
            let job_id = uuid::Uuid::new_v4().to_string();
            insert_agent_job(
                tx,
                &job_id,
                trigger,
                &request_id,
                &prepared.sources,
                settings.policy_version,
                now2,
            )?;
            let snapshot = RequestSnapshot {
                request_id: request_id.clone(),
                task,
                trigger,
                policy_version: settings.policy_version,
                sources: prepared.sources.clone(),
                uses_history: prepared.uses_history,
                uses_ocr_text: prepared.uses_ocr_text,
                uses_background_prep: prepared.uses_background_prep,
            };
            Ok((snapshot, job_id, used_after, settings.daily_auto_limit))
        })?;

        // 4) 读取模型配置与凭据（仅原生层内存使用）。
        let key_ref = Self::key_ref(db)?;
        let api_key = self
            .read_secret(&key_ref)?
            .ok_or_else(|| ApiError::policy_denied("尚未配置模型 API Key，全部操作仅在本机完成。"))?;
        let (base_url, model) = db.with_conn(|conn| {
            let settings = load_ai_settings(conn, self.now())?;
            Ok((settings.base_url, settings.model))
        })?;
        let config = ClientConfig {
            base_url,
            api_key,
            model,
        };
        let mut chat_request = prepared.request.clone();
        chat_request.timeout_ms = Some(self.default_timeout_ms);

        // 5) HTTP 调用（超时/取消/错误映射；绝不自动重试或补发）。
        let completion: ChatCompletion = match self.client.complete(&config, &chat_request, Some(&active)) {
            Ok(completion) => completion,
            Err(error) if error.kind == ClientErrorKind::Cancelled => {
                let _ = finish_agent_job(db, &job_id, "cancelled", Some("REQUEST_CANCELLED"), self.now());
                return Ok(self.build_result(
                    &request_id,
                    task,
                    trigger,
                    "cancelled",
                    Some("请求已取消，原文已保留。".to_string()),
                    &prepared.preview,
                    &snapshot,
                    used_after,
                    daily_limit,
                ));
            }
            Err(error) => {
                let code = error.code();
                let _ = finish_agent_job(db, &job_id, "failed", Some(code), self.now());
                return Err(error.into_api_error());
            }
        };

        // 6) 在途核验（Post-Check）：取消 / 策略版本 / 模式 / 全部来源版本。
        let post = db.with_conn(|conn| gate_post_check(conn, &snapshot, &active, self.now()))?;
        match post {
            PostCheck::Valid => {}
            PostCheck::Cancelled => {
                let _ = finish_agent_job(db, &job_id, "cancelled", Some("REQUEST_CANCELLED"), self.now());
                return Ok(self.build_result(
                    &request_id,
                    task,
                    trigger,
                    "cancelled",
                    Some("请求已取消，原文已保留。".to_string()),
                    &prepared.preview,
                    &snapshot,
                    used_after,
                    daily_limit,
                ));
            }
            PostCheck::Discarded(reason) => {
                let _ = finish_agent_job(db, &job_id, "invalidated", Some("POLICY_CHANGED"), self.now());
                return Ok(self.build_result(
                    &request_id,
                    task,
                    trigger,
                    "discarded",
                    Some(reason),
                    &prepared.preview,
                    &snapshot,
                    used_after,
                    daily_limit,
                ));
            }
        }

        // 7) 严格解析模型输出 → 必要时落库提案 → 返回结构化结果。
        match prepared.plan.clone() {
            TaskPlan::Polish(plan) => {
                let polish = match tasks::parse_polish_content(&completion.content, &plan) {
                    Ok(value) => value,
                    Err(error) => {
                        let code = error.code();
                        let _ = finish_agent_job(db, &job_id, "failed", Some(code), self.now());
                        return Err(error.into_api_error());
                    }
                };
                let _ = finish_agent_job(db, &job_id, "done", None, self.now());
                let mut result = self.build_result(
                    &request_id, task, trigger, "ok", None, &prepared.preview, &snapshot, used_after, daily_limit,
                );
                result.polish = Some(polish);
                Ok(result)
            }
            TaskPlan::Recall(plan) => {
                let recall = match tasks::parse_recall_content(&completion.content, &plan) {
                    Ok(value) => value,
                    Err(error) => {
                        let code = error.code();
                        let _ = finish_agent_job(db, &job_id, "failed", Some(code), self.now());
                        return Err(error.into_api_error());
                    }
                };
                let _ = finish_agent_job(db, &job_id, "done", None, self.now());
                let status = if recall.message.is_some() { "no_result" } else { "ok" };
                let mut result = self.build_result(
                    &request_id, task, trigger, status, recall.message.clone(), &prepared.preview, &snapshot, used_after, daily_limit,
                );
                result.recall = Some(recall);
                Ok(result)
            }
            TaskPlan::Triage(plan) => {
                let mut triage = match tasks::build_triage_result(db, &completion.content, &plan) {
                    Ok(value) => value,
                    Err(error) => {
                        let code = error.code();
                        let _ = finish_agent_job(db, &job_id, "failed", Some(code), self.now());
                        return Err(error.into_api_error());
                    }
                };
                let mut proposal_id: Option<String> = None;
                let mut proposal_base_version: Option<i64> = None;
                if !triage.candidates.is_empty() {
                    let patch = json!({
                        "summary": triage.summary,
                        "categories": triage.categories,
                        "candidates": triage.candidates,
                    });
                    let reason = if triage.deduplicated > 0 {
                        format!(
                            "识别到 {} 项候选（已去重 {} 项）",
                            triage.candidates.len(),
                            triage.deduplicated
                        )
                    } else {
                        format!("识别到 {} 项候选", triage.candidates.len())
                    };
                    let draft = ProposalDraft {
                        kind: "triage".to_string(),
                        target_kind: plan.target_kind.clone(),
                        target_id: plan.target_id.clone(),
                        base_version: plan.base_version,
                        anchor_json: Some(json!({ "origin": plan.origin }).to_string()),
                        sources_json: serde_json::to_string(&prepared.sources)?,
                        patch_json: patch.to_string(),
                        reason: Some(reason),
                        expires_at: None,
                    };
                    match persist_proposal_checked(db, &snapshot, draft, self.now())? {
                        tasks::PersistOutcome::Stored(proposal) => {
                            proposal_id = Some(proposal.id.clone());
                            proposal_base_version = Some(proposal.base_version);
                            triage.proposal_id = Some(proposal.id);
                        }
                        tasks::PersistOutcome::Discarded(reason) => {
                            let _ = finish_agent_job(
                                db,
                                &job_id,
                                "invalidated",
                                Some("POLICY_CHANGED"),
                                self.now(),
                            );
                            return Ok(self.build_result(
                                &request_id, task, trigger, "discarded", Some(reason), &prepared.preview, &snapshot, used_after, daily_limit,
                            ));
                        }
                    }
                }
                let _ = finish_agent_job(db, &job_id, "done", None, self.now());
                let status = if triage.candidates.is_empty() { "no_result" } else { "ok" };
                let message = if triage.candidates.is_empty() {
                    Some("未识别到需要新增的候选事项".to_string())
                } else {
                    None
                };
                let mut result = self.build_result(
                    &request_id, task, trigger, status, message, &prepared.preview, &snapshot, used_after, daily_limit,
                );
                result.triage = Some(triage);
                result.proposal_id = proposal_id;
                result.proposal_base_version = proposal_base_version;
                Ok(result)
            }
            TaskPlan::Prep(plan) => {
                let (mut prep, patch_json) = match tasks::parse_prep_content(&completion.content, &plan) {
                    Ok(value) => value,
                    Err(error) => {
                        let code = error.code();
                        let _ = finish_agent_job(db, &job_id, "failed", Some(code), self.now());
                        return Err(error.into_api_error());
                    }
                };
                let draft = ProposalDraft {
                    kind: "prep".to_string(),
                    target_kind: "item".to_string(),
                    target_id: plan.item_id.clone(),
                    base_version: plan.item_version,
                    anchor_json: Some(json!({ "purpose": "prep" }).to_string()),
                    sources_json: serde_json::to_string(&prepared.sources)?,
                    patch_json,
                    reason: Some(prep.why_now.clone()),
                    expires_at: None,
                };
                match persist_proposal_checked(db, &snapshot, draft, self.now())? {
                    tasks::PersistOutcome::Stored(proposal) => {
                        prep.proposal_id = Some(proposal.id.clone());
                        prep.proposal_base_version = Some(proposal.base_version);
                        let _ = finish_agent_job(db, &job_id, "done", None, self.now());
                        let mut result = self.build_result(
                            &request_id, task, trigger, "ok", None, &prepared.preview, &snapshot, used_after, daily_limit,
                        );
                        result.proposal_id = Some(proposal.id);
                        result.proposal_base_version = Some(proposal.base_version);
                        result.prep = Some(prep);
                        Ok(result)
                    }
                    tasks::PersistOutcome::Discarded(reason) => {
                        let _ = finish_agent_job(
                            db,
                            &job_id,
                            "invalidated",
                            Some("POLICY_CHANGED"),
                            self.now(),
                        );
                        Ok(self.build_result(
                            &request_id, task, trigger, "discarded", Some(reason), &prepared.preview, &snapshot, used_after, daily_limit,
                        ))
                    }
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn build_result(
        &self,
        request_id: &str,
        task: AgentTask,
        trigger: Trigger,
        status: &str,
        message: Option<String>,
        preview: &OutboundPreview,
        snapshot: &RequestSnapshot,
        daily_used: i64,
        daily_limit: i64,
    ) -> AgentResult {
        let mut result = AgentResult::base(
            request_id,
            task.as_str(),
            trigger,
            status,
            snapshot.policy_version,
            Some(preview.clone()),
        );
        result.message = message;
        result.daily_auto_used = daily_used;
        result.daily_auto_limit = daily_limit;
        result
    }

    /// 分拣提案按用户勾选逐项创建待办/事件（Rust 事务 + 整批可撤销）。
    pub fn adopt_triage(
        &self,
        db: &Database,
        operation_id: &str,
        proposal_id: &str,
        base_version: i64,
        selected_indices: &[usize],
    ) -> Result<AdoptTriageResult> {
        tasks::adopt_triage_candidates(db, operation_id, proposal_id, base_version, selected_indices)
    }
}

fn agent_result_from_chat(chat: AssistantChatResult) -> AgentResult {
    let status = match chat.status.as_str() {
        "ok" => "ok",
        "no_result" => "no_result",
        "cancelled" => "cancelled",
        "discarded" => "discarded",
        _ => "ok",
    };
    let mut result = AgentResult::base(
        &chat.request_id,
        "chat",
        Trigger::Explicit,
        status,
        chat.policy_version,
        chat.preview.clone(),
    );
    result.message = chat.answer.clone().or_else(|| chat.message.clone());
    result.answer = chat.answer.clone();
    result.proposal_id = chat.action.as_ref().map(|action| action.action_id.clone());
    result.proposal_base_version = chat.action.as_ref().map(|action| action.base_version);
    result.daily_auto_used = chat.daily_auto_used;
    result.daily_auto_limit = chat.daily_auto_limit;
    if chat.kind == "search" {
        let results: Vec<RecallEntry> = chat
            .evidence
            .iter()
            .map(|entry| RecallEntry {
                source_kind: entry.source_kind.clone(),
                source_id: entry.source_id.clone(),
                source_version: entry.source_version,
                title: entry.title.clone(),
                date: entry.date.clone(),
                quote: entry.quote.clone(),
                summary: entry.summary.clone(),
                note_id: entry.note_id.clone(),
                local_only: entry.local_only,
            })
            .collect();
        let summary = if results.is_empty() {
            "未找到相关记录".to_string()
        } else {
            format!("找到 {} 条相关记录", results.len())
        };
        result.recall = Some(RecallResult {
            query: String::new(),
            summary,
            candidates_considered: results.len(),
            results,
            message: chat.message.clone(),
        });
    }
    result.assistant = Some(chat);
    result
}

impl Default for AgentService {
    fn default() -> Self {
        Self::production()
    }
}

impl std::fmt::Debug for AgentService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AgentService")
            .field("active_requests", &self.active_request_count())
            .field("default_timeout_ms", &self.default_timeout_ms)
            .finish()
    }
}

struct RunGuard<'a> {
    service: &'a AgentService,
    request_id: String,
    auto_reserved: bool,
}

impl Drop for RunGuard<'_> {
    fn drop(&mut self) {
        self.service.unregister_request(&self.request_id);
        if self.auto_reserved {
            self.service.release_auto_slot(&self.request_id);
        }
    }
}
