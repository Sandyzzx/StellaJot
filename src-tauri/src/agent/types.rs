//! WP-04 隐身个人助手 IPC 类型契约（与 `src/ipc/types.ts` 严格对齐）。
//!
//! 约定：
//! - 所有结构体 `#[serde(rename_all = "camelCase")]`，Option 序列化为 null。
//! - 凭据明文只存在于系统凭据库与原生层内存中，任何 DTO 都不包含明文 API Key。

use serde::{Deserialize, Serialize};

/// 四项核心助手任务 + 快捷命令路由。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentTask {
    Triage,
    Recall,
    Prep,
    Polish,
    /// 普通问答 / 临时多轮会话 / 本地工具与写操作提案（仅显式触发）。
    Chat,
}

impl AgentTask {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Triage => "triage",
            Self::Recall => "recall",
            Self::Prep => "prep",
            Self::Polish => "polish",
            Self::Chat => "chat",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "triage" => Some(Self::Triage),
            "recall" => Some(Self::Recall),
            "prep" => Some(Self::Prep),
            "polish" => Some(Self::Polish),
            "chat" => Some(Self::Chat),
            _ => None,
        }
    }

    /// 连续忽略暂停桶（仅主动建议类任务可被暂停）。
    pub fn pause_bucket(self) -> Option<&'static str> {
        match self {
            Self::Triage => Some("triage"),
            Self::Prep => Some("prep"),
            Self::Recall | Self::Polish | Self::Chat => None,
        }
    }
}

/// 触发类型：显式用户指令 vs 智能模式后台自动调用。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Trigger {
    Explicit,
    Auto,
}

impl Trigger {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Explicit => "explicit",
            Self::Auto => "auto",
        }
    }

    pub fn parse(value: Option<&str>) -> Option<Self> {
        match value.map(str::trim).unwrap_or("explicit") {
            "" | "explicit" => Some(Self::Explicit),
            "auto" => Some(Self::Auto),
            _ => None,
        }
    }
}

/// 细分自动授权（默认全关，仅智能模式自动调用时检查）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AutoScope {
    pub history: bool,
    pub ocr_text: bool,
    pub background_prep: bool,
}

impl Default for AutoScope {
    fn default() -> Self {
        Self {
            history: false,
            ocr_text: false,
            background_prep: false,
        }
    }
}

/// `get_ai_config_status` / `save_ai_config` / `clear_ai_key` 返回值。
/// 只含非敏感配置与掩码，绝不含明文 Key。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiConfigStatus {
    pub configured: bool,
    pub provider: String,
    pub base_url: String,
    pub model: String,
    pub masked_key: String,
    pub mode: String,
    pub policy_version: i64,
    pub daily_auto_used: i64,
    pub daily_auto_limit: i64,
    pub quiet_start: String,
    pub quiet_end: String,
    pub auto_scope: AutoScope,
}

/// `verify_ai_connection` 返回值：只做轻量连通性探测，不携带任何便签内容。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VerifyConnectionResult {
    pub ok: bool,
    pub message: String,
    pub latency_ms: i64,
    pub status_code: Option<u16>,
    pub model: String,
}

/// `list_ai_models` 返回值：仅来自 `GET /models`，不含任何便签数据。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiModelsResult {
    pub models: Vec<String>,
    pub endpoint: String,
    pub latency_ms: i64,
}

/// 外发来源引用（隐私检查与在途核验的最小单元）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceRef {
    pub kind: String,
    pub id: String,
    pub version: i64,
}

impl SourceRef {
    pub fn new(kind: impl Into<String>, id: impl Into<String>, version: i64) -> Self {
        Self {
            kind: kind.into(),
            id: id.into(),
            version,
        }
    }
}

/// 单条外发内容预览（范围核对条 / OCR 文本确认区）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OutboundSourcePreview {
    /// `input`（用户直接输入/选中的文字）、`note`、`item`、`attachment`（仅 OCR 文本）、`draft`。
    pub kind: String,
    pub id: String,
    pub version: i64,
    pub label: String,
    pub excerpt: String,
    pub chars: usize,
    pub removable: bool,
    pub reason: Option<String>,
}

/// `preview_outbound_scope` 返回值：发送前用户可见的完整外发范围。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OutboundPreview {
    pub task: String,
    pub trigger: String,
    pub mode: String,
    pub scope_summary: String,
    pub items: Vec<OutboundSourcePreview>,
    pub total_chars: usize,
    pub requires_confirmation: bool,
    pub uses_history: bool,
    pub uses_ocr_text: bool,
    pub uses_background_prep: bool,
}

/// 四项任务、预览与 `//` 快捷命令共用的输入结构。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AgentTaskInput {
    /// 前端预先生成的请求 ID，用于在途 `cancel_agent_request`。
    pub request_id: Option<String>,
    /// `explicit`（默认）或 `auto`。
    pub trigger: Option<String>,
    /// 直接任务文本（分拣文本 / 润色原句 / 回捞查询）。
    pub text: Option<String>,
    /// `//` 快捷路由原始指令（`run_command` 与预览共用）。
    pub command: Option<String>,
    /// 直接任务类型（`triage` / `recall` / `prep` / `polish`）；预览非 `//` 指令时指定。
    pub task: Option<String>,
    pub note_id: Option<String>,
    pub draft_id: Option<String>,
    pub attachment_id: Option<String>,
    pub item_id: Option<String>,
    /// 润色选区（按 Unicode 字符计数的 `[start, end)`）。
    pub selection_start: Option<usize>,
    pub selection_end: Option<usize>,
    /// 润色/提案锚定的便签基准版本。
    pub base_version: Option<i64>,
    /// `natural` | `concise` | `polite`。
    pub style: Option<String>,
    /// 回捞查询（未提供时回退到 `text`）。
    pub query: Option<String>,
    /// 回捞来源类型过滤：`note` / `item` / `attachment`。
    pub source_kinds: Option<Vec<String>>,
    pub date_from: Option<String>,
    pub date_to: Option<String>,
    /// 用户在范围核对条中剔除的来源 ID。
    pub exclude_source_ids: Option<Vec<String>>,
    /// OCR 文本确认区中用户删改后的纯文字（配合 `attachment_id`，仅发送该文本，绝不上传原图）。
    pub ocr_text_override: Option<String>,
    /// 调用来源标记（`quick_bar` / `note_card` / `main_dock` / `ocr` / `auto`）。
    pub origin: Option<String>,
}

/// 事实差异警告（`diff.rs` 确定性本地比对结果）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FactWarning {
    /// `negation` | `hedge` | `number` | `percent` | `dateTime`。
    pub category: String,
    /// `removed` | `added` | `changed`。
    pub kind: String,
    pub original: Option<String>,
    pub suggested: Option<String>,
    pub message: String,
}

// ---------------------------------------------------------------- ① 碎片分拣

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TriageCandidate {
    pub kind: String,
    pub title: String,
    pub detail: Option<String>,
    pub date: Option<String>,
    pub time: Option<String>,
    pub due_day: Option<String>,
    pub remind: bool,
    pub category: Option<String>,
    pub confidence: Option<f64>,
    pub reason: Option<String>,
    pub dedupe_key: String,
    pub selected: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TriageResult {
    pub summary: String,
    pub categories: Vec<String>,
    pub candidates: Vec<TriageCandidate>,
    pub deduplicated: usize,
    pub proposal_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AdoptTriageResult {
    pub proposal: crate::storage::models::Proposal,
    pub items: Vec<crate::storage::models::Item>,
    pub skipped_duplicates: usize,
}

// ---------------------------------------------------------------- ② 记忆回捞

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RecallEntry {
    /// `note` | `item` | `attachment`。
    pub source_kind: String,
    pub source_id: String,
    pub source_version: i64,
    pub title: String,
    pub date: Option<String>,
    pub quote: String,
    pub summary: Option<String>,
    /// 来源便签 ID（点击「查看来源」时用于打开对应便签；独立待办为 null）。
    pub note_id: Option<String>,
    /// 仅本地记录：可本地展示，但绝不会发送给模型。
    #[serde(default)]
    pub local_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RecallResult {
    pub query: String,
    pub summary: String,
    pub results: Vec<RecallEntry>,
    pub candidates_considered: usize,
    pub message: Option<String>,
}

// ---------------------------------------------------------------- ③ 待办前置

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PrepRelated {
    pub source_kind: String,
    pub source_id: String,
    pub title: String,
    pub date: Option<String>,
    pub excerpt: String,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PrepResult {
    pub item_id: String,
    pub proposal_id: Option<String>,
    pub proposal_base_version: Option<i64>,
    pub why_now: String,
    pub steps: Vec<String>,
    pub draft_message: String,
    pub related: Vec<PrepRelated>,
    pub deduplicated: bool,
}

// ---------------------------------------------------------------- ④ 短句润色

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PolishTarget {
    pub note_id: String,
    pub base_version: i64,
    pub selection_start: usize,
    pub selection_end: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PolishResult {
    pub original: String,
    pub polished: String,
    pub style: String,
    pub fact_warnings: Vec<FactWarning>,
    pub target: Option<PolishTarget>,
    pub notes: Option<String>,
}

// ---------------------------------------------------------------- 统一结果与状态

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentResult {
    pub request_id: String,
    pub task: String,
    pub trigger: String,
    /// `ok` | `no_result` | `cancelled` | `discarded`。
    pub status: String,
    pub message: Option<String>,
    pub preview: Option<OutboundPreview>,
    pub policy_version: i64,
    pub triage: Option<TriageResult>,
    pub recall: Option<RecallResult>,
    pub prep: Option<PrepResult>,
    pub polish: Option<PolishResult>,
    pub proposal_id: Option<String>,
    pub proposal_base_version: Option<i64>,
    pub used_auto: bool,
    pub daily_auto_used: i64,
    pub daily_auto_limit: i64,
    /// `//` 普通问答/助手对话的纯文本回答（旧客户端可忽略）。
    #[serde(default)]
    pub answer: Option<String>,
    /// `//` 路由到新助手对话时的完整结构化结果。
    #[serde(default)]
    pub assistant: Option<AssistantChatResult>,
}

impl AgentResult {
    pub fn base(
        request_id: &str,
        task: &str,
        trigger: Trigger,
        status: &str,
        policy_version: i64,
        preview: Option<OutboundPreview>,
    ) -> Self {
        Self {
            request_id: request_id.to_string(),
            task: task.to_string(),
            trigger: trigger.as_str().to_string(),
            status: status.to_string(),
            message: None,
            preview,
            policy_version,
            triage: None,
            recall: None,
            prep: None,
            polish: None,
            proposal_id: None,
            proposal_base_version: None,
            used_auto: trigger == Trigger::Auto && status == "ok",
            daily_auto_used: 0,
            daily_auto_limit: 0,
            answer: None,
            assistant: None,
        }
    }
}

// ---------------------------------------------------------------- 临时多轮对话与受限工具（第一阶段）

/// 助手临时对话输入。对话内容仅在本次会话内存中，默认不写入数据库。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AssistantChatInput {
    pub request_id: Option<String>,
    pub conversation_id: Option<String>,
    pub message: String,
    /// 仅包含普通问答轮次（不含本地检索结果/仅本地内容）；长度受限。
    pub history: Vec<AssistantChatTurn>,
    /// 上一轮本地工具结果的来源引用，用于「根据刚才那条记录…」的显式上下文请求。
    pub context_refs: Option<Vec<SourceRef>>,
    /// 用户在范围核对条中剔除的来源 ID（支持 `id` 或 `kind:id`）。
    pub exclude_source_ids: Option<Vec<String>>,
    /// 歧义澄清后用户选定的目标。
    pub selected_targets: Option<Vec<AssistantTargetRef>>,
    /// 用户已核对范围并确认发送所选本地片段。
    pub confirm_context: bool,
    pub origin: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AssistantChatTurn {
    /// `user` 或 `assistant`。
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AssistantTargetRef {
    /// `note` | `item`
    pub kind: String,
    pub id: String,
}

/// 本地检索/回捞证据（日期 + 原句 + 来源），默认只留在本机。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AssistantEvidence {
    pub source_kind: String,
    pub source_id: String,
    pub source_version: i64,
    pub title: String,
    pub date: Option<String>,
    pub quote: String,
    pub local_only: bool,
    pub note_id: Option<String>,
    pub summary: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AssistantClarifyOption {
    pub kind: String,
    pub id: String,
    pub title: String,
    pub date: Option<String>,
    pub time: Option<String>,
    pub version: i64,
    pub local_only: bool,
    pub excerpt: Option<String>,
}

/// 歧义澄清 / 目标选择（例如「把那几个删掉」）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AssistantClarify {
    pub reason: String,
    pub options: Vec<AssistantClarifyOption>,
    pub multi_select: bool,
    /// `delete_records` | `update_item` | `complete_item` | `read_record` | `input`
    pub action_kind: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AssistantActionTarget {
    pub kind: String,
    pub id: String,
    pub title: String,
    pub date: Option<String>,
    pub time: Option<String>,
    pub version: i64,
    pub local_only: bool,
    pub excerpt: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AssistantActionChange {
    pub field: String,
    pub before: String,
    pub after: String,
}

/// 待用户单独确认的写入提案视图（模型无法调用确认接口）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AssistantActionView {
    pub action_id: String,
    /// `create_note` | `create_item` | `update_item` | `complete_item` | `delete_records`
    pub action_kind: String,
    pub status: String,
    pub summary: String,
    pub base_version: i64,
    pub title: Option<String>,
    pub body: Option<String>,
    /// `todo` | `event`
    pub item_kind: Option<String>,
    pub day: Option<String>,
    pub time: Option<String>,
    /// 解析后的完整日期与时间（如 `2026-12-22（周二）15:00`）。
    pub full_date_label: Option<String>,
    pub remind: Option<bool>,
    pub local_only: Option<bool>,
    pub targets: Vec<AssistantActionTarget>,
    pub changes: Vec<AssistantActionChange>,
    pub preview_lines: Vec<String>,
    pub note: Option<String>,
}

/// 用户在卡片上编辑后的字段（确认时由 Rust 再次校验）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AssistantActionEdits {
    pub title: Option<String>,
    pub body: Option<String>,
    pub day: Option<String>,
    /// `HH:MM`；空字符串表示清除时刻。
    pub time: Option<String>,
    pub remind: Option<bool>,
    pub local_only: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AssistantActionConfirmResult {
    pub action_id: String,
    pub action_kind: String,
    pub operation_id: String,
    pub note: Option<crate::storage::models::Note>,
    pub item: Option<crate::storage::models::Item>,
    pub items: Vec<crate::storage::models::Item>,
    pub deleted: Vec<AssistantTargetRef>,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AssistantRecordView {
    pub kind: String,
    pub id: String,
    pub title: String,
    pub date: Option<String>,
    pub body: String,
    pub details: Vec<String>,
    pub local_only: bool,
    pub version: i64,
    pub note_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AssistantScheduleItem {
    pub kind: String,
    pub id: String,
    pub title: String,
    pub status: String,
    pub time: Option<String>,
    pub plan_day: Option<String>,
    pub due_day: Option<String>,
    pub starts_at: Option<i64>,
    pub due_at: Option<i64>,
    pub remind_at: Option<i64>,
    pub local_only: bool,
    pub version: i64,
    pub note_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AssistantScheduleView {
    pub day: String,
    pub weekday: String,
    pub items: Vec<AssistantScheduleItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AssistantExportInfo {
    pub path: String,
    pub count: usize,
    pub skipped: usize,
}

/// 助手临时对话的单轮结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssistantChatResult {
    pub request_id: String,
    pub conversation_id: String,
    /// `ok` | `no_result` | `needs_clarification` | `needs_scope_confirm` | `cancelled` | `discarded`
    pub status: String,
    /// `chat` | `search` | `read` | `schedule` | `export` | `action` | `clarify` | `scope`
    pub kind: String,
    pub answer: Option<String>,
    pub message: Option<String>,
    pub evidence: Vec<AssistantEvidence>,
    pub action: Option<AssistantActionView>,
    pub clarify: Option<AssistantClarify>,
    pub preview: Option<OutboundPreview>,
    pub export: Option<AssistantExportInfo>,
    pub record: Option<AssistantRecordView>,
    pub schedule: Option<AssistantScheduleView>,
    pub used_model: bool,
    pub policy_version: i64,
    pub daily_auto_used: i64,
    pub daily_auto_limit: i64,
}

impl AssistantChatResult {
    pub fn base(
        request_id: &str,
        conversation_id: &str,
        policy_version: i64,
        daily_auto_used: i64,
        daily_auto_limit: i64,
    ) -> Self {
        Self {
            request_id: request_id.to_string(),
            conversation_id: conversation_id.to_string(),
            status: "ok".to_string(),
            kind: "chat".to_string(),
            answer: None,
            message: None,
            evidence: Vec::new(),
            action: None,
            clarify: None,
            preview: None,
            export: None,
            record: None,
            schedule: None,
            used_model: false,
            policy_version,
            daily_auto_used,
            daily_auto_limit,
        }
    }
}

/// 连续忽略后的暂停状态（供「待查看」与快捷框提示、手动恢复）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SuggestionPause {
    /// `triage` | `prep`。
    pub kind: String,
    pub streak: i64,
    pub paused_until: Option<i64>,
    pub paused: bool,
}
