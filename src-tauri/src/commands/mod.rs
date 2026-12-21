use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

use tauri::{AppHandle, Emitter, Manager, State};

use crate::agent::types::{
    AdoptTriageResult, AgentResult, AgentTaskInput, AiConfigStatus, AiModelsResult,
    AssistantActionConfirmResult, AssistantActionEdits, AssistantActionView, AssistantChatInput,
    AssistantChatResult, OutboundPreview, SuggestionPause, VerifyConnectionResult,
};
use crate::agent::AgentTask;
use crate::autostart::{self, AutostartStatus};
use crate::error::{ApiError, Result};
use crate::ocr::OcrHealth;
use crate::schedule::{parse_time_text, ParseResult};
use crate::scheduler::{DueReminder, ReminderView};
use crate::storage::attachments::AttachmentStore;
use crate::storage::models::{
    Attachment, AttachmentOwnerInput, AttachmentPreview, BackupEntry, BackupReport, Bootstrap,
    CreateItemInput, CreateNoteInput, CreateProposalInput, Draft, ExportReport, Item, ItemFilter,
    ItemPatch, Job, Note, NotePatch, OcrApplyOutcome, OcrJobOutcome, Proposal, PurgeReport,
    ReconcileReport, RestoreReport, SaveDraftInput, SearchQuery, SearchResponse, SettingEntry,
    TodayView, TrashEntry, UndoResult, WindowState,
};
use crate::storage::Database;
use crate::util::DEFAULT_TZ;
use crate::window::{DockActivityInput, RestoredWindow, ShortcutStatus};
use crate::AppState;

type SharedState<'a> = State<'a, Arc<AppState>>;

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppVersionInfo {
    /// 完整构建版本（干净为 0.1.x；脏工作区为 0.1.x-dev）。
    pub version: String,
    /// 纯数字补丁基线 0.1.x。
    pub base_version: String,
    pub dirty: bool,
    pub commit: String,
    pub commit_count: u64,
    /// 设置页展示值（含开发版标识）。
    pub display: String,
}

/// 统一构建版本：由 build.rs 读取 git rev-list --count HEAD 注入，设置/程序文件属性同源。
#[tauri::command]
pub fn get_app_version() -> AppVersionInfo {
    AppVersionInfo {
        version: env!("STELLAJOT_VERSION").to_string(),
        base_version: env!("STELLAJOT_BASE_VERSION").to_string(),
        dirty: env!("STELLAJOT_VERSION_DIRTY") == "true",
        commit: env!("STELLAJOT_COMMIT").to_string(),
        commit_count: env!("STELLAJOT_COMMIT_COUNT").parse::<u64>().unwrap_or(1),
        display: env!("STELLAJOT_VERSION_DISPLAY").to_string(),
    }
}

#[tauri::command]
pub fn data_location(state: SharedState<'_>) -> String {
    state.db.data_dir().display().to_string()
}

#[tauri::command]
pub fn list_day_notes(state: SharedState<'_>, day: String) -> Result<Vec<Note>> {
    state.db.day_notes(&day)
}

#[tauri::command]
pub async fn export_today(state: SharedState<'_>) -> Result<crate::storage::daily::DailyExport> {
    let db=state.db.clone();
    tauri::async_runtime::spawn_blocking(move ||db.export_today(crate::util::now_ms())).await
        .map_err(|e|ApiError::internal(e.to_string()))?
}

#[tauri::command]
pub async fn export_day(state: SharedState<'_>, day: String) -> Result<crate::storage::daily::DailyExport> {
    let db=state.db.clone();
    tauri::async_runtime::spawn_blocking(move ||db.export_day(&day, crate::util::now_ms())).await
        .map_err(|e|ApiError::internal(e.to_string()))?
}

#[cfg(windows)]
#[derive(Debug)]
struct CaptureWindowState {
    label: String,
    hwnd: isize,
    was_visible: bool,
    was_topmost: bool,
}

/// 截图窗口恢复清单：记录可见窗口、前台归属与置顶状态；集中隐藏，按存在状态恢复，
/// 不强制置顶、不重复显示，也不把切走的外部应用拉回前台。
#[cfg(windows)]
struct CaptureRestore<'a> {
    app: &'a AppHandle,
    states: Vec<CaptureWindowState>,
    foreground_label: Option<String>,
    restored: bool,
}

#[cfg(windows)]
impl<'a> CaptureRestore<'a> {
    fn new(app: &'a AppHandle) -> Self {
        let mut labels: Vec<String> = app
            .webview_windows()
            .into_keys()
            .filter(|label| {
                matches!(label.as_str(), "main-dock" | "quick-bar" | "reminder")
                    || label.starts_with("note-win-")
            })
            .collect();
        labels.sort();
        let foreground = unsafe {
            windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow() as isize
        };
        let mut states = Vec::new();
        let mut foreground_label = None;
        for label in labels {
            let Some(window) = app.get_webview_window(&label) else {
                continue;
            };
            if !window.is_visible().unwrap_or(false) {
                continue;
            }
            let Ok(hwnd) = window.hwnd() else {
                continue;
            };
            let hwnd = hwnd.0 as isize;
            if hwnd == foreground {
                foreground_label = Some(label.clone());
            }
            states.push(CaptureWindowState {
                label,
                hwnd,
                was_visible: true,
                was_topmost: window.is_always_on_top().unwrap_or(false),
            });
        }
        Self {
            app,
            states,
            foreground_label,
            restored: false,
        }
    }

    fn hide_all(&self) {
        for state in &self.states {
            unsafe {
                windows_sys::Win32::UI::WindowsAndMessaging::ShowWindow(
                    state.hwnd as windows_sys::Win32::Foundation::HWND,
                    windows_sys::Win32::UI::WindowsAndMessaging::SW_HIDE,
                );
            }
        }
    }

    fn restore(&mut self, allow_focus: bool) {
        if self.restored {
            return;
        }
        self.restored = true;
        for state in &self.states {
            let _preserve_topmost = state.was_topmost;
            if !state.was_visible {
                continue;
            }
            if self.app.get_webview_window(&state.label).is_none() {
                continue;
            }
            unsafe {
                let hwnd = state.hwnd as windows_sys::Win32::Foundation::HWND;
                let exists =
                    windows_sys::Win32::UI::WindowsAndMessaging::IsWindow(hwnd) != 0;
                let already_visible =
                    windows_sys::Win32::UI::WindowsAndMessaging::IsWindowVisible(hwnd) != 0;
                if exists && !already_visible {
                    windows_sys::Win32::UI::WindowsAndMessaging::ShowWindow(
                        hwnd,
                        windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNOACTIVATE,
                    );
                }
            }
        }
        if allow_focus {
            if let Some(label) = self.foreground_label.clone() {
                if let Some(window) = self.app.get_webview_window(&label) {
                    let _ = window.set_focus();
                }
            }
        }
    }
}

#[cfg(windows)]
impl Drop for CaptureRestore<'_> {
    fn drop(&mut self) {
        if !self.restored {
            self.restore(false);
        }
    }
}

#[tauri::command]
pub async fn capture_region(app: AppHandle, window: tauri::WebviewWindow) -> Result<Option<String>> {
    let allowed = matches!(window.label(), "quick-bar" | "main-dock")
        || window.label().starts_with("note-win-");
    if !allowed || !window.is_visible().unwrap_or(false) {
        return Err(ApiError::internal("请先切换到星便签窗口"));
    }
    #[cfg(windows)]
    {
        use std::sync::Mutex;
        static SESSION: Mutex<()> = Mutex::new(());
        tauri::async_runtime::spawn_blocking(move || {
            let _session = SESSION
                .try_lock()
                .map_err(|_| ApiError::internal("已有截图正在进行"))?;
            // 截图期间由 RAII 保护推迟自动收边，结束/异常退出自动释放。
            let dock_defer = crate::window::begin_system_defer("screenshot", "capture-region");
            let mut restore = CaptureRestore::new(&app);
            // 先创建隐藏选区窗口与双缓冲，再集中隐藏窗口、等待合成并抓取干净底图。
            let outcome = crate::capture::capture_region(|| restore.hide_all());
            match outcome {
                Ok(outcome) => {
                    // 取消/失焦时选区窗已失焦：恢复窗口不激活、不抢回用户正在使用的应用。
                    restore.restore(!outcome.focus_lost);
                    drop(dock_defer);
                    // 选区窗已撤掉、窗口已恢复后才编码 PNG；前端异步上传与离线 OCR。
                    match outcome.pixels {
                        Some(pixels) => pixels.encode_png_data_url().map(Some),
                        None => Ok(None),
                    }
                }
                Err(error) => {
                    restore.restore(true);
                    drop(dock_defer);
                    Err(error)
                }
            }
        })
        .await
        .map_err(|e| ApiError::internal(e.to_string()))?
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        Err(ApiError::internal("当前系统请使用本地图片"))
    }
}

#[tauri::command]
pub fn dock_move_handle(
    app: AppHandle,
    offset: f64,
    finish: bool,
    pointer_y: Option<f64>,
    gesture_id: Option<String>,
) -> Result<()> {
    crate::window::dock_move_handle(&app, offset, finish, pointer_y, gesture_id.as_deref())
}

#[tauri::command]
pub fn dock_cancel_handle_move(app: AppHandle, gesture_id: Option<String>) -> Result<()> {
    crate::window::dock_cancel_handle_move(&app, gesture_id.as_deref())
}

#[tauri::command]
pub async fn ocr_scratch(state: SharedState<'_>, base64_data:String) -> Result<String> {
    let ocr=state.ocr.clone();
    tauri::async_runtime::spawn_blocking(move ||{
        let (bytes,_)=crate::storage::attachments::decode_base64_upload("paste.png",&base64_data)?;
        ocr.recognize_scratch(&bytes)
    }).await.map_err(|e|ApiError::internal(e.to_string()))?
}

// ---------------------------------------------------------------- 启动与设置

#[tauri::command]
pub fn get_bootstrap(state: SharedState<'_>) -> Result<Bootstrap> {
    state.db.bootstrap()
}

#[tauri::command]
pub fn get_settings(state: SharedState<'_>) -> Result<Vec<SettingEntry>> {
    state.db.get_settings()
}

#[tauri::command]
pub fn set_setting(
    state: SharedState<'_>,
    operation_id: String,
    key: String,
    value_json: String,
) -> Result<SettingEntry> {
    state.db.set_setting(&operation_id, &key, &value_json)
}

#[tauri::command]
pub fn set_ai_mode(
    state: SharedState<'_>,
    operation_id: String,
    mode: String,
) -> Result<SettingEntry> {
    let before = state
        .db
        .get_setting_json("ai.mode")?
        .and_then(|value| value.as_str().map(str::to_string))
        .unwrap_or_else(|| "local".to_string());
    let entry = state.db.set_ai_mode(&operation_id, &mode)?;
    // 升级与降级均在事务提交后广播 `policy:changed`（DB 内完成），所有窗口据此即时同步三档模式。
    // 模式降级先递增策略版本（DB 内完成），再取消不再允许的在途请求；迟到结果由 Post-Check 丢弃。
    state.agent.cancel_requests_for_mode(&before, &mode);
    Ok(entry)
}

#[tauri::command]
pub fn reconcile_on_startup(state: SharedState<'_>) -> Result<ReconcileReport> {
    state.db.reconcile_on_startup()
}

// ---------------------------------------------------------------- 便签

#[tauri::command]
pub fn create_note(
    state: SharedState<'_>,
    operation_id: String,
    input: CreateNoteInput,
) -> Result<Note> {
    state.db.create_note(&operation_id, input)
}

#[tauri::command]
pub fn get_note(state: SharedState<'_>, id: String) -> Result<Note> {
    state.db.get_note(&id)
}

#[tauri::command]
pub fn list_notes(
    state: SharedState<'_>,
    limit: Option<i64>,
    offset: Option<i64>,
    include_legacy: Option<bool>,
) -> Result<Vec<Note>> {
    if include_legacy.unwrap_or(false) {
        return state.db.list_notes_with_legacy(limit.unwrap_or(50), offset.unwrap_or(0));
    }
    state
        .db
        .list_notes(limit.unwrap_or(50).clamp(1, 500), offset.unwrap_or(0).max(0))
}

#[tauri::command]
pub fn update_note(
    state: SharedState<'_>,
    operation_id: String,
    id: String,
    base_version: i64,
    patch: NotePatch,
) -> Result<Note> {
    state.db.update_note(&operation_id, &id, base_version, patch)
}

#[tauri::command]
pub fn delete_note(
    app: AppHandle,
    state: SharedState<'_>,
    operation_id: String,
    id: String,
    base_version: i64,
) -> Result<()> {
    state.db.delete_note(&operation_id, &id, base_version)?;
    // 删除原便签后同步关闭所有独立窗口副本。
    crate::window::close_note_windows(&app, &id);
    Ok(())
}

// ---------------------------------------------------------------- 待办 / 固定事件

#[tauri::command]
pub fn create_item(
    state: SharedState<'_>,
    operation_id: String,
    input: CreateItemInput,
) -> Result<Item> {
    state.db.create_item(&operation_id, input)
}

#[tauri::command]
pub fn get_item(state: SharedState<'_>, id: String) -> Result<Item> {
    state.db.get_item(&id)
}

#[tauri::command]
pub fn list_items(state: SharedState<'_>, filter: Option<ItemFilter>) -> Result<Vec<Item>> {
    state.db.list_items(filter.unwrap_or_default())
}

#[tauri::command]
pub fn update_item(
    state: SharedState<'_>,
    operation_id: String,
    id: String,
    base_version: i64,
    patch: ItemPatch,
) -> Result<Item> {
    state.db.update_item(&operation_id, &id, base_version, patch)
}

#[tauri::command]
pub fn complete_item(
    state: SharedState<'_>,
    operation_id: String,
    id: String,
    base_version: i64,
) -> Result<Item> {
    state.db.complete_item(&operation_id, &id, base_version)
}

#[tauri::command]
pub fn defer_item(
    state: SharedState<'_>,
    operation_id: String,
    id: String,
    base_version: i64,
    new_plan_day: String,
) -> Result<Item> {
    state
        .db
        .defer_item(&operation_id, &id, base_version, &new_plan_day)
}

#[tauri::command]
pub fn delete_item(
    state: SharedState<'_>,
    operation_id: String,
    id: String,
    base_version: i64,
) -> Result<()> {
    state.db.delete_item(&operation_id, &id, base_version)
}

#[tauri::command]
pub fn query_today_view(
    state: SharedState<'_>,
    now_ms: Option<i64>,
    tz: Option<String>,
    rollover_hour: Option<u32>,
    carry_over_enabled: Option<bool>,
) -> Result<TodayView> {
    state
        .db
        .query_today_view(now_ms, tz.as_deref(), rollover_hour, carry_over_enabled)
}

// ---------------------------------------------------------------- 草稿与附件

#[tauri::command]
pub fn save_draft(
    state: SharedState<'_>,
    operation_id: String,
    input: SaveDraftInput,
) -> Result<Draft> {
    state.db.save_draft(&operation_id, input)
}

#[tauri::command]
pub fn get_draft(state: SharedState<'_>, owner_key: String) -> Result<Option<Draft>> {
    state.db.get_draft(&owner_key)
}

#[tauri::command]
pub fn delete_draft(
    state: SharedState<'_>,
    operation_id: String,
    draft_id: String,
    base_version: i64,
) -> Result<()> {
    state.db.delete_draft(&operation_id, &draft_id, base_version)
}

#[tauri::command]
pub fn commit_draft_to_note(
    state: SharedState<'_>,
    operation_id: String,
    draft_id: String,
    base_version: i64,
    input: CreateNoteInput,
) -> Result<Note> {
    let note = state
        .db
        .commit_draft_to_note(&operation_id, &draft_id, base_version, input)?;
    // 草稿转存后非阻塞唤醒后台 OCR 消费（ocr.auto_enabled=false 时队列为空，自动无操作）。
    state.kick_ocr();
    Ok(note)
}

#[tauri::command]
pub fn list_drafts(state: SharedState<'_>) -> Result<Vec<Draft>> {
    state.db.list_drafts()
}

#[tauri::command]
pub fn commit_draft_to_note_update(
    state: SharedState<'_>,
    operation_id: String,
    draft_id: String,
    draft_base_version: i64,
    note_id: String,
    note_base_version: i64,
    patch: NotePatch,
) -> Result<Note> {
    let note = state.db.commit_draft_to_note_update(
        &operation_id,
        &draft_id,
        draft_base_version,
        &note_id,
        note_base_version,
        patch,
    )?;
    state.kick_ocr();
    Ok(note)
}

#[tauri::command]
pub fn delete_attachment(
    state: SharedState<'_>,
    operation_id: String,
    attachment_id: String,
    base_version: i64,
) -> Result<()> {
    state
        .db
        .delete_attachment(&operation_id, &attachment_id, base_version)
}

#[tauri::command]
pub fn add_attachment(
    state: SharedState<'_>,
    operation_id: String,
    owner: AttachmentOwnerInput,
    source_path: String,
) -> Result<Attachment> {
    let started = Instant::now();
    let outcome = (|| -> Result<Attachment> {
        let store = AttachmentStore::new(state.db.data_dir())?;
        let attachment = store.add_from_path(&state.db, &operation_id, owner, &source_path)?;
        if attachment.ocr_status == "queued" {
            state.kick_ocr();
        }
        Ok(attachment)
    })();
    let elapsed = started.elapsed().as_millis() as u64;
    match outcome {
        Ok(attachment) => {
            state.ocr.record_diagnostic("image_save", elapsed, true, None);
            Ok(attachment)
        }
        Err(error) => {
            state.ocr.record_diagnostic("image_save", elapsed, false, Some(error.code.as_str()));
            Err(error)
        }
    }
}

#[tauri::command]
pub fn add_attachment_bytes(
    state: SharedState<'_>,
    operation_id: String,
    owner: AttachmentOwnerInput,
    file_name: String,
    base64_data: String,
) -> Result<Attachment> {
    let started = Instant::now();
    let outcome = (|| -> Result<Attachment> {
        let store = AttachmentStore::new(state.db.data_dir())?;
        let attachment = store.add_from_base64(&state.db, &operation_id, owner, &file_name, &base64_data)?;
        if attachment.ocr_status == "queued" {
            state.kick_ocr();
        }
        Ok(attachment)
    })();
    let elapsed = started.elapsed().as_millis() as u64;
    match outcome {
        Ok(attachment) => {
            state.ocr.record_diagnostic("image_save", elapsed, true, None);
            Ok(attachment)
        }
        Err(error) => {
            state.ocr.record_diagnostic("image_save", elapsed, false, Some(error.code.as_str()));
            Err(error)
        }
    }
}

#[tauri::command]
pub fn read_attachment_preview(
    state: SharedState<'_>,
    attachment_id: String,
) -> Result<AttachmentPreview> {
    state.db.read_attachment_preview(&attachment_id)
}

#[tauri::command]
pub fn list_attachments(
    state: SharedState<'_>,
    note_id: Option<String>,
    draft_id: Option<String>,
) -> Result<Vec<Attachment>> {
    state
        .db
        .list_attachments(note_id.as_deref(), draft_id.as_deref())
}

#[tauri::command]
pub fn update_ocr_text(
    state: SharedState<'_>,
    operation_id: String,
    attachment_id: String,
    base_version: i64,
    edited: String,
) -> Result<OcrApplyOutcome> {
    state
        .db
        .update_ocr_text(&operation_id, &attachment_id, base_version, &edited)
}

// ---------------------------------------------------------------- OCR

#[tauri::command]
pub fn trigger_ocr(
    state: SharedState<'_>,
    operation_id: String,
    attachment_id: String,
) -> Result<Job> {
    let job = state.db.trigger_ocr(&operation_id, &attachment_id)?;
    // 手动识别（含 ocr.auto_enabled=false 时的 skipped 附件）同样非阻塞后台消费。
    state.kick_ocr();
    Ok(job)
}

/// 在阻塞线程池中串行消费 OCR 队列，避免 .NET 子进程耗时阻塞 IPC 主线程。
#[tauri::command]
pub async fn run_ocr_jobs(
    state: SharedState<'_>,
    max_jobs: Option<i64>,
) -> Result<Vec<OcrJobOutcome>> {
    let state = state.inner().clone();
    let max_jobs = max_jobs.unwrap_or(8);
    let outcomes = tauri::async_runtime::spawn_blocking(move || {
        // 阶段 A：OCR 文本在用户确认插入前不自动进入任何模型请求（保留显式拆入日程入口）。
        let outcomes = state.ocr.run_pending(&state.db, max_jobs)?;
        Ok::<Vec<OcrJobOutcome>, ApiError>(outcomes)
    })
    .await
    .map_err(|error| ApiError::internal(format!("OCR 任务线程异常：{error}")))??;
    Ok(outcomes)
}

#[tauri::command]
pub async fn ocr_health(state: SharedState<'_>) -> Result<OcrHealth> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || state.ocr.health())
        .await
        .map_err(|error| ApiError::internal(format!("OCR 健康检查线程异常：{error}")))?
}

#[tauri::command]
pub fn ocr_unload(state: SharedState<'_>) -> Result<bool> {
    state.ocr.unload()
}

// ---------------------------------------------------------------- 搜索

#[tauri::command]
pub fn search(state: SharedState<'_>, query: SearchQuery) -> Result<SearchResponse> {
    state.db.search(&query)
}

#[tauri::command]
pub fn rebuild_search_index(state: SharedState<'_>) -> Result<i64> {
    state.db.rebuild_search_index()
}

// ---------------------------------------------------------------- 提案

#[tauri::command]
pub fn list_proposals(
    state: SharedState<'_>,
    status: Option<String>,
    target_kind: Option<String>,
    target_id: Option<String>,
) -> Result<Vec<Proposal>> {
    state
        .db
        .list_proposals(status.as_deref(), target_kind.as_deref(), target_id.as_deref())
}

#[tauri::command]
pub fn create_proposal(
    state: SharedState<'_>,
    operation_id: String,
    input: CreateProposalInput,
) -> Result<Proposal> {
    state.db.create_proposal(&operation_id, input)
}

#[tauri::command]
pub fn accept_proposal(
    state: SharedState<'_>,
    operation_id: String,
    id: String,
    base_version: i64,
) -> Result<Proposal> {
    state.db.accept_proposal(&operation_id, &id, base_version)
}

#[tauri::command]
pub fn ignore_proposal(
    state: SharedState<'_>,
    operation_id: String,
    id: String,
    base_version: i64,
) -> Result<Proposal> {
    state.db.ignore_proposal(&operation_id, &id, base_version)
}

// ---------------------------------------------------------------- 撤销

#[tauri::command]
pub fn get_batch_for_operation(state: SharedState<'_>, operation_id: String) -> Result<Option<String>> {
    state.db.batch_id_for_operation(&operation_id)
}

#[tauri::command]
pub fn undo_batch(state: SharedState<'_>, batch_id: String) -> Result<UndoResult> {
    state.db.undo_batch(&batch_id)
}

// ---------------------------------------------------------------- 回收站

#[tauri::command]
pub fn list_trash(state: SharedState<'_>, limit: Option<i64>) -> Result<Vec<TrashEntry>> {
    state.db.list_trash(limit.unwrap_or(100))
}

#[tauri::command]
pub fn restore_from_trash(
    state: SharedState<'_>,
    operation_id: String,
    target_kind: String,
    target_id: String,
) -> Result<()> {
    state
        .db
        .restore_from_trash(&operation_id, &target_kind, &target_id)
}

#[tauri::command]
pub fn purge_trash(
    state: SharedState<'_>,
    operation_id: String,
    purge_all: Option<bool>,
) -> Result<PurgeReport> {
    state
        .db
        .purge_trash(&operation_id, purge_all.unwrap_or(false))
}

// ---------------------------------------------------------------- 备份 / 恢复 / 导出

#[tauri::command]
pub fn create_backup(state: SharedState<'_>, backup_root: Option<String>) -> Result<BackupReport> {
    let root = backup_root
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(Path::new);
    state.db.create_backup(root)
}

#[tauri::command]
pub fn list_backups(
    state: SharedState<'_>,
    backup_root: Option<String>,
) -> Result<Vec<BackupEntry>> {
    let root = backup_root
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(Path::new);
    state.db.list_backups(root)
}

#[tauri::command]
pub fn restore_backup(
    state: SharedState<'_>,
    backup_dir: String,
    target_data_dir: String,
) -> Result<RestoreReport> {
    // 当前进程仍持有活动数据库连接，直接覆盖会破坏 WAL；恢复目标必须是独立目录，
    // 由 WP-03 的恢复向导在下次启动前切换数据目录。
    let active = state
        .db
        .data_dir()
        .canonicalize()
        .unwrap_or_else(|_| state.db.data_dir().to_path_buf());
    let target_path = Path::new(&target_data_dir);
    let target = target_path
        .canonicalize()
        .unwrap_or_else(|_| target_path.to_path_buf());
    if active == target {
        return Err(ApiError::new(
            "RESTORE_ERROR",
            "不能覆盖正在使用的数据目录；请选择空目录或新目录，重启前再切换数据目录。",
        ));
    }
    Database::restore_backup(&backup_dir, &target_data_dir)
}

#[tauri::command]
pub fn export_markdown(
    state: SharedState<'_>,
    export_dir: String,
    include_local_only: Option<bool>,
) -> Result<ExportReport> {
    state
        .db
        .export_markdown(&export_dir, include_local_only.unwrap_or(false))
}

// ---------------------------------------------------------------- 窗口 / 短路由 / 托盘状态

#[tauri::command]
pub fn save_window_state(
    state: SharedState<'_>,
    label: String,
    monitor_id: String,
    geometry_json: String,
    view_json: String,
) -> Result<WindowState> {
    state
        .db
        .save_window_state(&label, &monitor_id, &geometry_json, &view_json)
}

#[tauri::command]
pub fn get_window_state(state: SharedState<'_>, label: String) -> Result<Option<WindowState>> {
    state.db.get_window_state(&label)
}

#[tauri::command]
pub fn list_window_states(state: SharedState<'_>) -> Result<Vec<WindowState>> {
    state.db.list_window_states()
}

#[tauri::command]
pub fn toggle_quick_bar(app: AppHandle) -> Result<bool> {
    crate::window::toggle_quick_bar(&app)
}

#[tauri::command]
pub fn hide_quick_bar(app: AppHandle) -> Result<()> {
    crate::window::hide_quick_bar(&app)
}

// Creating a WebView2 in a synchronous IPC callback can block its own event loop.
#[tauri::command]
pub async fn open_note_window(
    state: SharedState<'_>,
    app: AppHandle,
    note_id: String,
    always_on_top: Option<bool>,
) -> Result<String> {
    let note = state.db.get_note(&note_id)?;
    if note.deleted_at.is_some() {
        return Err(ApiError::not_found(format!("便签 {note_id} 已在回收站，无法打开独立窗口")));
    }
    crate::window::open_note_window(&app, &note_id, always_on_top)
}

#[tauri::command]
pub fn set_window_always_on_top(
    app: AppHandle,
    label: String,
    on_top: bool,
) -> Result<bool> {
    crate::window::set_always_on_top(&app, &label, on_top)
}

#[tauri::command]
pub fn restore_windows_to_primary(app: AppHandle) -> Result<Vec<RestoredWindow>> {
    crate::window::restore_windows_to_primary(&app)
}

#[tauri::command]
pub fn get_shortcut_status(state: SharedState<'_>) -> Result<ShortcutStatus> {
    Ok(state
        .shortcut
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone())
}

// ---------------------------------------------------------------- 时间解析

#[tauri::command]
pub fn parse_time(
    state: SharedState<'_>,
    text: String,
    reference_ms: Option<i64>,
    tz: Option<String>,
) -> Result<ParseResult> {
    let tz_name = match tz {
        Some(value) if !value.trim().is_empty() => value,
        _ => state
            .db
            .get_setting_json("app.tz")?
            .and_then(|value| value.as_str().map(str::to_string))
            .unwrap_or_else(|| DEFAULT_TZ.to_string()),
    };
    parse_time_text(&text, reference_ms, Some(&tz_name))
}

// ---------------------------------------------------------------- WP-04 隐身个人助手

/// 仅返回非敏感 AI 配置与掩码，绝不含明文 API Key。
#[tauri::command]
pub fn get_ai_config_status(state: SharedState<'_>) -> Result<AiConfigStatus> {
    state.agent.get_ai_config_status(&state.db)
}

/// 保存服务商/Base URL/模型与可选 API Key；Key 仅写入系统凭据库。
#[tauri::command]
pub fn save_ai_config(
    state: SharedState<'_>,
    operation_id: String,
    provider: String,
    base_url: String,
    model: String,
    api_key: Option<String>,
) -> Result<AiConfigStatus> {
    state
        .agent
        .save_ai_config(&state.db, &operation_id, &provider, &base_url, &model, api_key.as_deref())
}

/// 清除系统凭据与掩码，自动降级纯本地并递增 policy_version（作废在途/排队 agent 请求）。
#[tauri::command]
pub fn clear_ai_key(state: SharedState<'_>, operation_id: String) -> Result<AiConfigStatus> {
    state.agent.clear_ai_key(&state.db, &operation_id)
}

/// 仅由用户主动点击触发：轻量连接检测，不携带任何便签/待办/截图/历史文本。
/// 支持传入设置页尚未保存的 Base URL / 模型 / API Key（优先于数据库与凭据库）。
#[tauri::command]
pub async fn verify_ai_connection(
    state: SharedState<'_>,
    base_url: Option<String>,
    model: Option<String>,
    api_key: Option<String>,
) -> Result<VerifyConnectionResult> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        state.agent.verify_ai_connection_with(
            &state.db,
            base_url.as_deref(),
            model.as_deref(),
            api_key.as_deref(),
        )
    })
    .await
    .map_err(|error| ApiError::internal(format!("连接测试线程异常：{error}")))?
}

/// 设置页「获取模型列表」：仅 `GET /models`（0 便签正文、0 历史、0 OCR 图片），返回去重排序的模型 ID。
#[tauri::command]
pub async fn list_ai_models(
    state: SharedState<'_>,
    base_url: Option<String>,
    api_key: Option<String>,
) -> Result<AiModelsResult> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        state
            .agent
            .list_ai_models(&state.db, base_url.as_deref(), api_key.as_deref())
    })
    .await
    .map_err(|error| ApiError::internal(format!("获取模型列表线程异常：{error}")))?
}

/// 预览本次将发送的内容与来源清单（纯本地，0 网络请求）。
#[tauri::command]
pub fn preview_outbound_scope(
    state: SharedState<'_>,
    input: AgentTaskInput,
) -> Result<OutboundPreview> {
    state.agent.preview_outbound_scope(&state.db, &input)
}

async fn run_agent_blocking<F>(state: SharedState<'_>, task: F) -> Result<AgentResult>
where
    F: FnOnce(&crate::agent::AgentService, &Database) -> Result<AgentResult> + Send + 'static,
{
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || task(&state.agent, &state.db))
        .await
        .map_err(|error| ApiError::internal(format!("个人助手任务线程异常：{error}")))?
}

#[tauri::command]
pub async fn agent_triage(state: SharedState<'_>, input: AgentTaskInput) -> Result<AgentResult> {
    run_agent_blocking(state, move |agent, db| {
        agent.run_task(db, AgentTask::Triage, &input)
    })
    .await
}

#[tauri::command]
pub async fn agent_recall(state: SharedState<'_>, input: AgentTaskInput) -> Result<AgentResult> {
    run_agent_blocking(state, move |agent, db| {
        agent.run_task(db, AgentTask::Recall, &input)
    })
    .await
}

#[tauri::command]
pub async fn agent_prep(state: SharedState<'_>, input: AgentTaskInput) -> Result<AgentResult> {
    run_agent_blocking(state, move |agent, db| {
        agent.run_task(db, AgentTask::Prep, &input)
    })
    .await
}

#[tauri::command]
pub async fn agent_polish(state: SharedState<'_>, input: AgentTaskInput) -> Result<AgentResult> {
    run_agent_blocking(state, move |agent, db| {
        agent.run_task(db, AgentTask::Polish, &input)
    })
    .await
}

/// `//` 快捷命令：统一解析、门控、预览范围、取消与结构化返回。
#[tauri::command]
pub async fn agent_run_command(
    state: SharedState<'_>,
    input: AgentTaskInput,
) -> Result<AgentResult> {
    run_agent_blocking(state, move |agent, db| agent.run_command(db, &input)).await
}

/// 取消在途请求；返回是否命中活动请求。
#[tauri::command]
pub fn cancel_agent_request(state: SharedState<'_>, request_id: String) -> Result<bool> {
    Ok(state.agent.cancel_request(&request_id))
}

/// 分拣提案按用户逐项勾选创建待办/事件（整批可撤销）。
#[tauri::command]
pub fn adopt_triage_candidates(
    state: SharedState<'_>,
    operation_id: String,
    proposal_id: String,
    base_version: i64,
    selected_indices: Vec<usize>,
) -> Result<AdoptTriageResult> {
    state
        .agent
        .adopt_triage(&state.db, &operation_id, &proposal_id, base_version, &selected_indices)
}

/// 助手临时对话：普通问答 / 本地检索、读取、按日日程、今日导出 / 写入提案。
#[tauri::command]
pub async fn agent_chat(
    state: SharedState<'_>,
    input: AssistantChatInput,
) -> Result<AssistantChatResult> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || state.agent.chat(&state.db, &input))
        .await
        .map_err(|error| ApiError::internal(format!("助手对话线程异常：{error}")))?
}

/// 用户单独确认助手写入提案（模型不能调用；重复确认幂等且不重复写入）。
#[tauri::command]
pub fn confirm_assistant_action(
    state: SharedState<'_>,
    operation_id: String,
    action_id: String,
    base_version: i64,
    edits: Option<AssistantActionEdits>,
) -> Result<AssistantActionConfirmResult> {
    state.agent.confirm_assistant_action(
        &state.db,
        &operation_id,
        &action_id,
        base_version,
        edits,
    )
}

/// 用户取消助手写入提案（不产生任何业务写入）。
#[tauri::command]
pub fn cancel_assistant_action(
    state: SharedState<'_>,
    operation_id: String,
    action_id: String,
) -> Result<bool> {
    state
        .agent
        .cancel_assistant_action(&state.db, &operation_id, &action_id)
}

/// 目标版本变化后按最新版本重新生成待确认预览（不执行写入）。
#[tauri::command]
pub fn refresh_assistant_action(
    state: SharedState<'_>,
    action_id: String,
    edits: Option<AssistantActionEdits>,
) -> Result<AssistantActionView> {
    state
        .agent
        .refresh_assistant_action(&state.db, &action_id, edits)
}

/// 查询连续忽略后的主动建议暂停状态。
#[tauri::command]
pub fn get_assistant_pauses(state: SharedState<'_>) -> Result<Vec<SuggestionPause>> {
    state.agent.get_assistant_pauses(&state.db)
}

/// 手动恢复被暂停的主动建议（`kind = None` 恢复全部）。
#[tauri::command]
pub fn resume_assistant_suggestions(
    state: SharedState<'_>,
    kind: Option<String>,
) -> Result<Vec<SuggestionPause>> {
    state
        .agent
        .resume_assistant_suggestions(&state.db, kind.as_deref())
}

// ---------------------------------------------------------------- WP-05 提醒与快捷浮窗

/// 稍后提醒：把未完成待办的提醒延后 `minutes` 分钟（返回新版本；旧提醒不会重复弹出）。
#[tauri::command]
pub fn snooze_reminder(
    state: SharedState<'_>,
    operation_id: String,
    item_id: String,
    base_version: i64,
    minutes: i64,
) -> Result<Item> {
    crate::scheduler::snooze_reminder(&state.db, &operation_id, &item_id, base_version, minutes)
}

/// 主动检查到期/错过的提醒（前端挂载时补取；把到期事项写入持久化待展示队列，不标记已展示）。
#[tauri::command]
pub fn check_due_reminders(state: SharedState<'_>) -> Result<Vec<DueReminder>> {
    crate::scheduler::check_due_reminders(&state.db, crate::util::now_ms())
}

/// 待展示提醒（尚未收到提醒窗可见回执）。
#[tauri::command]
pub fn reminder_pending(state: SharedState<'_>) -> Result<Vec<ReminderView>> {
    crate::scheduler::pending_reminders(&state.db, crate::util::now_ms())
}

/// 查询指定事件键中仍有效的提醒（提醒窗刷新当前批次）。
#[tauri::command]
pub fn reminder_active(state: SharedState<'_>, keys: Vec<String>) -> Result<Vec<ReminderView>> {
    crate::scheduler::active_reminder_views(&state.db, &keys, crate::util::now_ms())
}

/// 已展示未处理提醒（拉手圆点与「未处理提醒」入口）。
#[tauri::command]
pub fn reminder_unhandled(state: SharedState<'_>) -> Result<Vec<ReminderView>> {
    crate::scheduler::unhandled_reminders(&state.db, crate::util::now_ms())
}

/// 提醒窗内容渲染并可见后的回执：记录已展示并广播 `reminder:changed`。
#[tauri::command]
pub fn reminder_ack_display(
    app: AppHandle,
    state: SharedState<'_>,
    keys: Vec<String>,
) -> Result<Vec<ReminderView>> {
    let views = crate::scheduler::ack_reminders_display(&state.db, &keys, crate::util::now_ms())?;
    let _ = app.emit("reminder:changed", ());
    Ok(views)
}

/// 提醒处置：dismissed（关闭）/ viewed（查看）/ snoozed / completed / invalidated。
#[tauri::command]
pub fn reminder_resolve(
    app: AppHandle,
    state: SharedState<'_>,
    key: String,
    resolution: String,
) -> Result<bool> {
    let changed = crate::scheduler::resolve_reminder_event(&state.db, &key, &resolution)?;
    let _ = app.emit("reminder:changed", ());
    Ok(changed)
}

/// 点提醒正文定位原条目：标记已查看、展开主面板、广播 `reminder:locate` 并收起提醒窗。
#[tauri::command]
pub fn reminder_locate(app: AppHandle, state: SharedState<'_>, key: String) -> Result<bool> {
    let item = crate::scheduler::reminder_item_for_key(&state.db, &key)?;
    let Some(item) = item else {
        let _ = crate::scheduler::resolve_reminder_event(&state.db, &key, "invalidated");
        let _ = crate::window::hide_reminder_window(&app);
        let _ = app.emit("reminder:changed", ());
        return Ok(false);
    };
    let _ = crate::scheduler::resolve_reminder_event(&state.db, &key, "viewed")?;
    let _ = crate::window::hide_reminder_window(&app);
    let payload = serde_json::json!({
        "itemId": item.id,
        "noteId": item.note_id,
        "day": item.plan_day,
    });
    let _ = app.emit("reminder:locate", payload);
    let _ = crate::window::show_main_dock(&app);
    let _ = app.emit("reminder:changed", ());
    Ok(true)
}

/// 收起提醒窗（超时/关闭后；不改变事件状态）。
#[tauri::command]
pub fn reminder_hide(app: AppHandle) -> Result<()> {
    crate::window::hide_reminder_window(&app)
}

/// 展开/收起汇总提醒卡。
#[tauri::command]
pub fn reminder_set_expanded(app: AppHandle, expanded: bool) -> Result<crate::window::DockRect> {
    crate::window::resize_reminder_window(&app, expanded)
}

/// 播放一次约 0.4 秒柔和双音（提醒窗或设置试听）；遵守系统静音，不调整系统音量。
#[tauri::command]
pub fn play_reminder_sound() -> bool {
    crate::sound::play_reminder_chime()
}

/// 播放约 0.1 秒完成轻音；仅在「完成音效」开启且用户主动完成成功后调用。
#[tauri::command]
pub fn play_completion_sound() -> bool {
    crate::sound::play_completion_sound()
}

/// 恢复主面板推荐宽度 320（设置页「恢复推荐宽度」）。
#[tauri::command]
pub fn reset_dock_width(app: AppHandle) -> Result<f64> {
    crate::window::reset_dock_width(&app)
}

#[tauri::command]
pub fn reset_dock_handle_position(app: AppHandle) -> Result<()> {
    crate::window::reset_dock_handle_position(&app)
}

/// 快捷浮窗内容高度变化时同步窗口高度（限幅 76..=560 逻辑像素并保持在工作区内）。
#[tauri::command]
pub fn resize_quick_bar(app: AppHandle, height: f64) -> Result<f64> {
    crate::window::resize_quick_bar(&app, height)
}

// ---------------------------------------------------------------- WP-06 主面板停靠与缩边

/// 收起到屏幕右侧边缘：窗口缩为 12×96 拉手条并广播 `dock:collapsed`（true）。
#[tauri::command]
pub fn dock_collapse_right(app: AppHandle) -> Result<()> {
    crate::window::dock_collapse_right(&app)
}

/// 展开主面板：恢复右侧 320 宽完整停靠（高占满工作区），广播 `dock:collapsed`（false）并聚焦。
#[tauri::command]
pub fn dock_expand_right(app: AppHandle) -> Result<()> {
    crate::window::dock_expand_right(&app)
}

/// 在缩边与展开之间切换，返回切换后的缩边状态（true = 已缩边）。
#[tauri::command]
pub fn toggle_dock_collapsed(app: AppHandle) -> Result<bool> {
    crate::window::toggle_dock_collapsed(&app)
}

/// 查询主面板当前是否处于右侧缩边拉手态。
#[tauri::command]
pub fn get_dock_collapsed(app: AppHandle) -> Result<bool> {
    Ok(crate::window::dock_is_collapsed(&app))
}

/// 旧版活动上报接口（兼容保留）：仅忽略普通编辑/菜单/内容标记，不再参与收边判定。
#[tauri::command]
pub fn dock_report_activity(input: DockActivityInput) -> crate::window::DockGuardSnapshot {
    crate::window::dock_report_activity(input)
}

/// 开始一个按窗口、按令牌记录的真实临时操作（输入法组词/文件选择/截图/拖动）。
#[tauri::command]
pub fn dock_defer_begin(window: tauri::WebviewWindow, kind: String, token: String) -> Result<()> {
    crate::window::dock_defer_begin(window.label(), &kind, &token);
    Ok(())
}

/// 结束对应令牌的临时操作；旧/重复令牌不会影响较新的操作，随后重新核对前台。
#[tauri::command]
pub fn dock_defer_end(app: AppHandle, window: tauri::WebviewWindow, token: String) -> Result<()> {
    crate::window::dock_defer_end(window.label(), &token);
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(
            crate::window::FOCUS_SETTLE_MS as u64 + 10,
        ));
        let _ = crate::window::maybe_auto_collapse_dock(&handle);
    });
    Ok(())
}

/// 前端完成草稿确认后回复自动收边请求；返回是否真正执行了收边。
#[tauri::command]
pub fn dock_collapse_ack(app: AppHandle, request_id: u64, ok: bool) -> Result<bool> {
    crate::window::dock_collapse_ack(&app, request_id, ok)
}

/// 登录 Windows 时启动：读取实际注册表项与当前程序路径，返回便携路径失效信息。
#[tauri::command]
pub fn get_autostart_status() -> Result<AutostartStatus> {
    autostart::get_status()
}

/// 开启/关闭登录启动；开启时写入当前程序路径（可重新绑定便携版新路径）。
#[tauri::command]
pub fn set_autostart(
    state: SharedState<'_>,
    operation_id: String,
    enabled: bool,
) -> Result<AutostartStatus> {
    let status = autostart::set_enabled(enabled)?;
    let value_json = if status.enabled && !status.path_mismatch {
        "true"
    } else {
        "false"
    };
    let _ = state
        .db
        .set_setting(&operation_id, "app.autostart", value_json)?;
    Ok(status)
}

/// 开始快捷浮窗移动/缩放（后台读取系统光标，真正跨屏拖动）。
#[tauri::command]
pub fn quick_bar_transform_start(
    app: AppHandle,
    mode: String,
    direction: String,
) -> Result<()> {
    crate::window::quick_bar_transform_start(&app, &mode, &direction)
}

/// 切换快捷浮窗自动测高（双击拖柄恢复自适应；手工缩放后为 false）。
#[tauri::command]
pub fn set_quick_bar_auto_height(app: AppHandle, enabled: bool) -> Result<bool> {
    crate::window::set_quick_bar_auto_height(&app, enabled)
}

/// 隐藏主面板到系统托盘（保留展开几何与草稿；托盘点击或 `show_main_dock` 恢复）。
#[tauri::command]
pub fn hide_main_dock(app: AppHandle) -> Result<()> {
    crate::window::hide_main_dock(&app)
}
