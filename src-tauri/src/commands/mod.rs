use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

use tauri::{AppHandle, Emitter, Manager, State};

use crate::autostart::{self, AutostartStatus};
use crate::error::{ApiError, Result};
use crate::memory::cluster::MemoryClustersResponse;
use crate::memory::related::{RelatedRecord, RelatedRecordsResponse};
use crate::memory::MemoryStatus;
use crate::ocr::OcrHealth;
use crate::schedule::{parse_time_text, ParseResult};
use crate::scheduler::{DueReminder, ReminderView};
use crate::storage::attachments::AttachmentStore;
use crate::storage::models::{
    Attachment, AttachmentOwnerInput, AttachmentPreview, BackupEntry, BackupInspection,
    BackupReport, Bootstrap, CreateItemInput, CreateNoteInput, Draft, ExportReport,
    InPlaceRestoreReport, Item, ItemFilter, ItemPatch, Job, MarkedDay, Note, NotePatch, OcrApplyOutcome,
    OcrJobOutcome, PurgeReport, ReconcileReport, SaveDraftInput, SearchQuery,
    SearchResponse, SettingEntry, TodayView, TrashEntry, TrashPage, TrashPurgePreview, UndoResult,
    WindowState,
};
use crate::storage::Database;
use crate::util::DEFAULT_TZ;
use crate::window::{DockActivityInput, ShortcutStatus};
use crate::AppState;

type SharedState<'a> = State<'a, Arc<AppState>>;

// Keep image I/O, inference and vector scans off WebView2's message loop.
async fn background_read<T: Send + 'static>(
    state: SharedState<'_>,
    read: impl FnOnce(&AppState) -> Result<T> + Send + 'static,
) -> Result<T> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || read(&state))
        .await
        .map_err(|error| ApiError::internal(format!("后台读取失败：{error}")))?
}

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
    /// 是否为 Microsoft Store MSIX 打包版本（商店版禁用应用内自更新）。
    pub is_packaged_store: bool,
}

/// 统一构建版本：由 build.rs 读取 git rev-list --count HEAD 注入，设置/程序文件属性同源。
#[tauri::command]
pub fn get_app_version() -> AppVersionInfo {
    let info = crate::app_version::current();
    AppVersionInfo {
        version: info.version.to_string(),
        base_version: info.base_version.to_string(),
        dirty: info.dirty,
        commit: info.commit.to_string(),
        commit_count: env!("STELLAJOT_COMMIT_COUNT").parse::<u64>().unwrap_or(1),
        display: env!("STELLAJOT_VERSION_DISPLAY").to_string(),
        is_packaged_store: crate::platform_win::is_msix_packaged(),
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
pub async fn export_today(
    state: SharedState<'_>,
    export_dir: Option<String>,
) -> Result<crate::storage::daily::DailyExport> {
    if let Some(ref dir) = export_dir {
        reject_unc_or_device_path(dir, "导出目录")?;
    }
    let db = state.db.clone();
    let export_dir = export_dir.filter(|dir| !dir.trim().is_empty()).map(std::path::PathBuf::from);
    tauri::async_runtime::spawn_blocking(move || {
        db.export_today_to(export_dir.as_deref(), crate::util::now_ms())
    })
    .await
    .map_err(|e| ApiError::internal(e.to_string()))?
}

#[tauri::command]
pub async fn export_day(
    state: SharedState<'_>,
    day: String,
    export_dir: Option<String>,
) -> Result<crate::storage::daily::DailyExport> {
    if let Some(ref dir) = export_dir {
        reject_unc_or_device_path(dir, "导出目录")?;
    }
    let db = state.db.clone();
    let export_dir = export_dir.filter(|dir| !dir.trim().is_empty()).map(std::path::PathBuf::from);
    tauri::async_runtime::spawn_blocking(move || {
        db.export_day_to(&day, export_dir.as_deref(), crate::util::now_ms())
    })
    .await
    .map_err(|e| ApiError::internal(e.to_string()))?
}

#[cfg(windows)]
#[derive(Debug)]
struct CaptureWindowState {
    label: String,
    hwnd: isize,
    was_visible: bool,
    was_topmost: bool,
}

#[cfg(windows)]
fn set_dwm_transitions_disabled(hwnd: isize, disabled: bool) -> bool {
    use windows_sys::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_TRANSITIONS_FORCEDISABLED,
    };
    let value: i32 = i32::from(disabled);
    let result = unsafe {
        DwmSetWindowAttribute(
            hwnd as windows_sys::Win32::Foundation::HWND,
            DWMWA_TRANSITIONS_FORCEDISABLED as u32,
            (&value as *const i32).cast(),
            std::mem::size_of::<i32>() as u32,
        )
    };
    result >= 0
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
    fn new(app: &'a AppHandle, hide_windows: bool) -> Self {
        let mut labels: Vec<String> = if hide_windows {
            app.webview_windows().into_keys().collect()
        } else {
            Vec::new()
        };
        labels.sort();
        let foreground = if hide_windows {
            unsafe { windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow() as isize }
        } else {
            0
        };
        let mut states = Vec::new();
        let mut foreground_label = None;
        for label in labels {
            let Some(window) = app.get_webview_window(&label) else {
                continue;
            };
            let Ok(hwnd) = window.hwnd() else {
                continue;
            };
            let hwnd = hwnd.0 as isize;
            let visible = unsafe {
                windows_sys::Win32::UI::WindowsAndMessaging::IsWindowVisible(
                    hwnd as windows_sys::Win32::Foundation::HWND,
                )
            } != 0;
            if !visible {
                continue;
            }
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

    /// 隐藏全部已记录窗口，并返回是否成功为目标窗口禁用 DWM 过渡动画。
    /// 透明 WebView2 窗口被隐藏后会经历约 250ms 的 DWM 淡出，淡出期间
    /// `BitBlt` 仍会截到半透明残影；先禁用该窗口的过渡动画再隐藏可立即消失。
    fn hide_all(&self) -> bool {
        let mut all_transitions_disabled = true;
        for state in &self.states {
            if !state.was_visible {
                continue;
            }
            unsafe {
                let hwnd = state.hwnd as windows_sys::Win32::Foundation::HWND;
                if windows_sys::Win32::UI::WindowsAndMessaging::IsWindow(hwnd) == 0 {
                    continue;
                }
                if !set_dwm_transitions_disabled(state.hwnd, true) {
                    all_transitions_disabled = false;
                }
                windows_sys::Win32::UI::WindowsAndMessaging::ShowWindow(
                    hwnd,
                    windows_sys::Win32::UI::WindowsAndMessaging::SW_HIDE,
                );
            }
        }
        all_transitions_disabled
    }

    /// 抓取前复核：若隐藏期间窗口标志/事件处理把窗口重新显示，再次立即隐藏。
    fn ensure_hidden(&self) {
        for state in &self.states {
            if !state.was_visible {
                continue;
            }
            unsafe {
                let hwnd = state.hwnd as windows_sys::Win32::Foundation::HWND;
                if windows_sys::Win32::UI::WindowsAndMessaging::IsWindow(hwnd) == 0 {
                    continue;
                }
                if windows_sys::Win32::UI::WindowsAndMessaging::IsWindowVisible(hwnd) != 0 {
                    let _ = set_dwm_transitions_disabled(state.hwnd, true);
                    windows_sys::Win32::UI::WindowsAndMessaging::ShowWindow(
                        hwnd,
                        windows_sys::Win32::UI::WindowsAndMessaging::SW_HIDE,
                    );
                }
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
                if !exists {
                    continue;
                }
                let already_visible =
                    windows_sys::Win32::UI::WindowsAndMessaging::IsWindowVisible(hwnd) != 0;
                if !already_visible {
                    windows_sys::Win32::UI::WindowsAndMessaging::ShowWindow(
                        hwnd,
                        windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNOACTIVATE,
                    );
                }
                // 立即恢复该窗口原本的 DWM 过渡动画设置。
                let _ = set_dwm_transitions_disabled(state.hwnd, false);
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

#[cfg(windows)]
static CAPTURE_SESSION: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(windows)]
fn run_capture_region_flow(app: &AppHandle) -> Result<(bool, Option<crate::capture::SelectionOutcome>)> {
    let _session = CAPTURE_SESSION
        .try_lock()
        .map_err(|_| ApiError::internal("已有截图正在进行"))?;
    // 截图期间由 RAII 保护推迟自动收边，结束/异常退出自动释放。
    let dock_defer = crate::window::begin_system_defer("screenshot", "capture-region");
    let hide_setting = app
        .try_state::<std::sync::Arc<crate::AppState>>()
        .map(|state| {
            state
                .db
                .get_setting_json("capture.hide_windows")
                .ok()
                .flatten()
                .and_then(|value| value.as_bool())
        })
        .unwrap_or(None);
    let hide_windows = crate::capture::should_hide_windows(hide_setting);
    let mut restore = CaptureRestore::new(app, hide_windows);
    // 先创建隐藏选区窗口与双缓冲，再按设置隐藏星便签窗口、等待合成并抓取干净底图。
    let outcome = crate::capture::capture_region(
        || restore.hide_all(),
        || restore.ensure_hidden(),
    );
    match outcome {
        Ok(outcome) => {
            let captured = outcome.pixels.is_some();
            // 取消/失焦时选区窗已失焦：恢复窗口不激活、不抢回用户正在使用的应用。
            restore.restore(captured && !outcome.focus_lost);
            drop(dock_defer);
            Ok((captured, Some(outcome)))
        }
        Err(error) => {
            restore.restore(true);
            drop(dock_defer);
            Err(error)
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
        tauri::async_runtime::spawn_blocking(move || {
            let (_, outcome) = run_capture_region_flow(&app)?;
            // 选区窗已撤掉、窗口已恢复后才编码 PNG；前端异步上传与离线 OCR。
            match outcome.and_then(|outcome| outcome.pixels) {
                Some(pixels) => pixels.encode_png_data_url().map(Some),
                None => Ok(None),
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

/// 托盘「截图」：不预先弹出快捷窗，直接静默进入区域框选；
/// 取消时仅恢复操作前窗口状态并返回 None，成功返回 PNG data URL 供调用方展示快捷窗并写入草稿。
#[cfg(windows)]
pub fn capture_region_from_tray(app: &AppHandle) -> Result<Option<String>> {
    let (_, outcome) = run_capture_region_flow(app)?;
    match outcome.and_then(|outcome| outcome.pixels) {
        Some(pixels) => pixels.encode_png_data_url().map(Some),
        None => Ok(None),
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
    let entry = state.db.set_setting(&operation_id, &key, &value_json)?;
    if key == crate::memory::MEMORY_ENABLED_KEY || key == crate::memory::MEMORY_MODEL_ID_KEY {
        let _ = state.memory.refresh_active(&state.db);
        state.memory.wake_if_active();
    }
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
    app: AppHandle,
    state: SharedState<'_>,
    operation_id: String,
    input: SaveDraftInput,
) -> Result<Draft> {
    let draft = state.db.save_draft(&operation_id, input)?;
    let _ = app.emit("draft:changed", &draft.owner_key);
    Ok(draft)
}

#[tauri::command]
pub fn get_draft(state: SharedState<'_>, owner_key: String) -> Result<Option<Draft>> {
    state.db.get_draft(&owner_key)
}

#[tauri::command]
pub fn delete_draft(
    app: AppHandle,
    state: SharedState<'_>,
    operation_id: String,
    draft_id: String,
    base_version: i64,
) -> Result<()> {
    state.db.delete_draft(&operation_id, &draft_id, base_version)?;
    let _ = app.emit("draft:changed", &draft_id);
    Ok(())
}

#[tauri::command]
pub fn commit_draft_to_note(
    app: AppHandle,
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
    let _ = app.emit("draft:changed", &draft_id);
    Ok(note)
}

#[tauri::command]
pub fn list_drafts(state: SharedState<'_>) -> Result<Vec<Draft>> {
    state.db.list_drafts()
}

#[tauri::command]
pub fn commit_draft_to_note_update(
    app: AppHandle,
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
    let _ = app.emit("draft:changed", &draft_id);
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

fn reject_unc_or_device_path(raw: &str, label: &str) -> Result<()> {
    let trimmed = raw.trim();
    if trimmed.starts_with("\\\\") || trimmed.starts_with("//") {
        return Err(ApiError::validation(format!(
            "{label}不支持网络共享或设备路径（UNC）"
        )));
    }
    Ok(())
}

#[tauri::command]
pub fn add_attachment(
    state: SharedState<'_>,
    operation_id: String,
    owner: AttachmentOwnerInput,
    source_path: String,
) -> Result<Attachment> {
    reject_unc_or_device_path(&source_path, "附件路径")?;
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
pub async fn read_attachment_preview(
    state: SharedState<'_>,
    attachment_id: String,
    prefer_original: Option<bool>,
) -> Result<AttachmentPreview> {
    background_read(state, move |state| {
        state
            .db
            .read_attachment_preview_with_options(&attachment_id, prefer_original.unwrap_or(false))
    }).await
}

#[tauri::command]
pub fn save_attachment_annotation(
    state: SharedState<'_>,
    operation_id: String,
    attachment_id: String,
    base_version: i64,
    png_base64: String,
    annotations_json: String,
    has_redaction: bool,
) -> Result<Attachment> {
    state.db.save_attachment_annotation(
        &operation_id,
        &attachment_id,
        base_version,
        &png_base64,
        &annotations_json,
        has_redaction,
    )
}

#[tauri::command]
pub fn clear_attachment_annotation(
    state: SharedState<'_>,
    operation_id: String,
    attachment_id: String,
    base_version: i64,
) -> Result<Attachment> {
    state
        .db
        .clear_attachment_annotation(&operation_id, &attachment_id, base_version)
}

#[tauri::command]
pub fn set_attachment_ocr_external_blocked(
    state: SharedState<'_>,
    operation_id: String,
    attachment_id: String,
    base_version: i64,
    blocked: bool,
) -> Result<Attachment> {
    state.db.set_attachment_ocr_external_blocked(
        &operation_id,
        &attachment_id,
        base_version,
        blocked,
    )
}

#[tauri::command]
pub async fn copy_image_to_clipboard(png_base64: String) -> Result<bool> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::platform_win::copy_png_to_clipboard(&png_base64)
    })
    .await
    .map_err(|error| ApiError::internal(format!("复制图片线程异常：{error}")))?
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
        // OCR 文本仅在本机识别并写回附件，由用户校对后决定是否插入正文。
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
pub async fn ocr_unload(state: SharedState<'_>) -> Result<bool> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || state.ocr.unload())
        .await
        .map_err(|error| ApiError::internal(format!("卸载 OCR 模型线程异常：{error}")))?
}

// ---------------------------------------------------------------- 搜索

#[tauri::command]
pub async fn search(state: SharedState<'_>, query: SearchQuery) -> Result<SearchResponse> {
    background_read(state, move |state| {
        if let Some((query_vec, model_id)) = state.memory.embed_query_for_search(&state.db, &query.text)
        {
            if let Ok(response) = state
                .db
                .search_hybrid(&query, Some(&query_vec), Some(&model_id))
            {
                return Ok(response);
            }
        }
        state.db.search(&query)
    }).await
}

#[tauri::command]
pub async fn rebuild_search_index(state: SharedState<'_>) -> Result<i64> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || state.db.rebuild_search_index())
        .await
        .map_err(|error| ApiError::internal(format!("重建搜索索引线程异常：{error}")))?
}

// ---------------------------------------------------------------- 本地记忆增强

#[tauri::command]
pub async fn get_memory_status(state: SharedState<'_>) -> Result<MemoryStatus> {
    background_read(state, move |state| {
        state.memory.status(&state.db)
    }).await
}

#[tauri::command]
pub fn set_memory_enabled(
    state: SharedState<'_>,
    operation_id: String,
    enabled: bool,
) -> Result<MemoryStatus> {
    state.memory.set_enabled(&state.db, &operation_id, enabled)
}

#[tauri::command]
pub async fn import_memory_pack(
    state: SharedState<'_>,
    source_path: String,
) -> Result<MemoryStatus> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        state.memory.import_pack(&state.db, &source_path)
    })
    .await
    .map_err(|error| ApiError::internal(format!("导入本地记忆增强包线程异常：{error}")))?
}

#[tauri::command]
pub async fn download_memory_pack(
    state: SharedState<'_>,
    mirror: Option<String>,
) -> Result<MemoryStatus> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        state
            .memory
            .download_pack(&state.db, mirror.as_deref())
    })
    .await
    .map_err(|error| ApiError::internal(format!("下载本地记忆增强包线程异常：{error}")))?
}

#[tauri::command]
pub async fn uninstall_memory_pack(
    state: SharedState<'_>,
    operation_id: String,
) -> Result<MemoryStatus> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        state.memory.uninstall_pack(&state.db, &operation_id)
    })
    .await
    .map_err(|error| ApiError::internal(format!("卸载本地记忆增强包线程异常：{error}")))?
}

#[tauri::command]
pub async fn rebuild_memory_index(state: SharedState<'_>) -> Result<MemoryStatus> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || state.memory.rebuild_index(&state.db))
        .await
        .map_err(|error| ApiError::internal(format!("重建记忆索引线程异常：{error}")))?
}

#[tauri::command]
pub fn unload_memory_model(state: SharedState<'_>) -> Result<bool> {
    Ok(state.memory.unload())
}

// ---------------------------------------------------------------- 第三阶段：自然关联、输入轻提示与主题脉络

#[tauri::command]
pub async fn get_related_records(
    state: SharedState<'_>,
    source_kind: String,
    source_id: String,
    limit: Option<i64>,
) -> Result<RelatedRecordsResponse> {
    background_read(state, move |state| {
        crate::memory::related::get_related_records(
            &state.db,
            &state.memory,
            &source_kind,
            &source_id,
            limit,
        )
    }).await
}

#[tauri::command]
pub async fn get_input_related_hints(
    state: SharedState<'_>,
    text: String,
    exclude_note_id: Option<String>,
    limit: Option<i64>,
) -> Result<Vec<RelatedRecord>> {
    background_read(state, move |state| {
        crate::memory::related::get_input_related_hints(
            &state.db,
            &state.memory,
            &text,
            exclude_note_id.as_deref(),
            limit,
        )
    }).await
}

#[tauri::command]
pub fn dismiss_related_record(
    state: SharedState<'_>,
    operation_id: String,
    source_kind: String,
    source_id: String,
    target_kind: String,
    target_id: String,
) -> Result<bool> {
    crate::memory::related::dismiss_related_record(
        &state.db,
        &operation_id,
        &source_kind,
        &source_id,
        &target_kind,
        &target_id,
    )
}

#[tauri::command]
pub fn restore_related_record(
    state: SharedState<'_>,
    operation_id: String,
    source_kind: String,
    source_id: String,
    target_kind: String,
    target_id: String,
) -> Result<bool> {
    crate::memory::related::restore_related_record(
        &state.db,
        &operation_id,
        &source_kind,
        &source_id,
        &target_kind,
        &target_id,
    )
}

#[tauri::command]
pub async fn list_memory_clusters(
    state: SharedState<'_>,
    limit: Option<i64>,
) -> Result<MemoryClustersResponse> {
    background_read(state, move |state| {
        crate::memory::cluster::list_memory_clusters(&state.db, &state.memory, limit)
    }).await
}

#[tauri::command]
pub fn update_memory_cluster(
    state: SharedState<'_>,
    operation_id: String,
    cluster_key: String,
    custom_title: Option<String>,
    muted: Option<bool>,
) -> Result<bool> {
    crate::memory::cluster::update_memory_cluster(
        &state.db,
        &operation_id,
        &cluster_key,
        custom_title,
        muted,
    )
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
pub fn list_trash_page(
    state: SharedState<'_>,
    limit: Option<i64>,
    cursor: Option<String>,
) -> Result<TrashPage> {
    state
        .db
        .list_trash_page(limit.unwrap_or(100), cursor.as_deref())
}

#[tauri::command]
pub fn preview_purge_trash(
    state: SharedState<'_>,
    purge_all: Option<bool>,
) -> Result<TrashPurgePreview> {
    state
        .db
        .preview_purge_trash(purge_all.unwrap_or(false))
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
    confirmation_digest: Option<String>,
) -> Result<PurgeReport> {
    let digest = confirmation_digest
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            ApiError::validation("缺少回收站清理确认标识，请先预览并刷新确认范围后再操作。")
        })?;
    state
        .db
        .purge_trash_with_digest(&operation_id, purge_all.unwrap_or(false), Some(digest))
}

// ---------------------------------------------------------------- 备份 / 恢复 / 导出

#[tauri::command]
pub async fn create_backup(
    state: SharedState<'_>,
    backup_root: Option<String>,
) -> Result<BackupReport> {
    if let Some(ref root) = backup_root {
        reject_unc_or_device_path(root, "备份目录")?;
    }
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let root = backup_root
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(Path::new);
        state.db.create_backup(root)
    })
    .await
    .map_err(|error| ApiError::internal(format!("创建备份线程异常：{error}")))?
}

#[tauri::command]
pub fn list_backups(
    state: SharedState<'_>,
    backup_root: Option<String>,
) -> Result<Vec<BackupEntry>> {
    if let Some(ref root) = backup_root {
        reject_unc_or_device_path(root, "备份目录")?;
    }
    let root = backup_root
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(Path::new);
    state.db.list_backups(root)
}

#[tauri::command]
pub async fn inspect_backup(backup_path: String) -> Result<BackupInspection> {
    let trimmed = backup_path.trim().to_string();
    if trimmed.is_empty() {
        return Err(ApiError::validation("请先选择备份 ZIP 文件"));
    }
    reject_unc_or_device_path(&trimmed, "备份路径")?;
    tauri::async_runtime::spawn_blocking(move || Database::inspect_backup(&trimmed))
        .await
        .map_err(|error| ApiError::internal(format!("校验备份线程异常：{error}")))?
}

#[tauri::command]
pub async fn stage_in_place_restore(
    state: SharedState<'_>,
    app: AppHandle,
    backup_path: String,
    restart_now: Option<bool>,
) -> Result<InPlaceRestoreReport> {
    let trimmed = backup_path.trim().to_string();
    if trimmed.is_empty() {
        return Err(ApiError::validation("请先选择备份 ZIP 文件或旧版备份目录"));
    }
    reject_unc_or_device_path(&trimmed, "恢复路径")?;
    // §3.4：恢复切换前立即锁定私密空间并中止私密录音。
    crate::lock_vault_and_cleanup(&app, &state);
    let data_dir = state.db.data_dir().to_path_buf();
    let report = tauri::async_runtime::spawn_blocking(move || {
        Database::stage_in_place_restore(&trimmed, &data_dir)
    })
    .await
    .map_err(|error| ApiError::internal(format!("暂存恢复线程异常：{error}")))??;
    if restart_now.unwrap_or(false) {
        let handle = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(220));
            handle.restart();
        });
    }
    Ok(report)
}

#[tauri::command]
pub async fn pick_backup_path(kind: String) -> Result<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || crate::platform_win::pick_backup_path(&kind))
        .await
        .map_err(|error| ApiError::internal(format!("打开系统文件选择器失败：{error}")))?
}

#[tauri::command]
pub async fn pick_directory(title: Option<String>) -> Result<Option<String>> {
    let title = title
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "选择文件夹".to_string());
    tauri::async_runtime::spawn_blocking(move || crate::platform_win::pick_directory(&title))
        .await
        .map_err(|error| ApiError::internal(format!("打开系统文件夹选择器失败：{error}")))?
}

#[tauri::command]
pub fn open_in_explorer(path: String) -> Result<bool> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(ApiError::validation("路径不能为空"));
    }
    reject_unc_or_device_path(trimmed, "打开路径")?;
    crate::platform_win::open_in_explorer(Path::new(trimmed))
}

#[tauri::command]
pub async fn export_markdown(
    state: SharedState<'_>,
    export_dir: String,
    include_local_only: Option<bool>,
) -> Result<ExportReport> {
    reject_unc_or_device_path(&export_dir, "导出目录")?;
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        state
            .db
            .export_markdown(&export_dir, include_local_only.unwrap_or(false))
    })
    .await
    .map_err(|error| ApiError::internal(format!("导出 Markdown 线程异常：{error}")))?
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
pub async fn toggle_quick_bar(app: AppHandle) -> Result<bool> {
    tauri::async_runtime::spawn_blocking(move || crate::window::toggle_quick_bar(&app))
        .await.map_err(|error| ApiError::internal(format!("唤起快捷窗失败：{error}")))?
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
    large: Option<bool>,
    handoff_id: Option<String>,
) -> Result<String> {
    let note = state.db.get_note(&note_id)?;
    if note.deleted_at.is_some() {
        return Err(ApiError::not_found(format!("便签 {note_id} 已在回收站，无法打开独立窗口")));
    }
    crate::window::open_note_window(&app, &note_id, always_on_top, large, handoff_id.as_deref())
}

#[tauri::command]
pub fn ack_note_handoff(
    app: AppHandle,
    note_id: String,
    handoff_id: String,
    draft_version: Option<i64>,
    accepted: bool,
    reason: Option<String>,
) -> Result<()> {
    let _ = app.emit(
        "note:handoff-ack",
        serde_json::json!({
            "noteId": note_id,
            "handoffId": handoff_id,
            "draftVersion": draft_version,
            "accepted": accepted,
            "reason": reason,
        }),
    );
    Ok(())
}

#[tauri::command]
pub async fn open_attachment_preview_window(
    state: SharedState<'_>,
    app: AppHandle,
    attachment_id: String,
) -> Result<String> {
    state.db.validate_attachment_preview(&attachment_id)?;
    crate::window::open_image_preview_window(&app, &attachment_id)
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
pub fn get_shortcut_status(state: SharedState<'_>) -> Result<ShortcutStatus> {
    Ok(state
        .shortcut
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone())
}

#[tauri::command]
pub fn set_shortcut_recording(state: SharedState<'_>, recording: bool) -> Result<bool> {
    state
        .shortcut_recording
        .store(recording, std::sync::atomic::Ordering::SeqCst);
    Ok(recording)
}

#[tauri::command]
pub fn set_quick_bar_shortcut(
    app: AppHandle,
    state: SharedState<'_>,
    operation_id: String,
    accelerator: String,
) -> Result<ShortcutStatus> {
    Ok(crate::window::switch_quick_bar_shortcut(
        &app,
        &state,
        &operation_id,
        &accelerator,
    ))
}

#[tauri::command]
pub fn list_marked_days(
    state: SharedState<'_>,
    from_day: String,
    to_day: String,
) -> Result<Vec<MarkedDay>> {
    state.db.list_marked_days(&from_day, &to_day, None, None)
}

#[tauri::command]
pub fn open_external_url(url: String) -> Result<bool> {
    crate::platform_win::open_external_url(&url)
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

/// 在窄侧栏（< 760px）与双栏宽窗（≥ 760px）之间一键切换，返回切换后是否处于宽窗模式。
#[tauri::command]
pub fn dock_toggle_wide(app: AppHandle) -> Result<bool> {
    crate::window::dock_toggle_wide(&app)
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

/// 快捷浮窗刷盘确认后回复自动收起请求；返回是否真正隐藏了快捷浮窗。
#[tauri::command]
pub fn quick_bar_collapse_ack(app: AppHandle, request_id: u64, ok: bool) -> Result<bool> {
    crate::window::quick_bar_collapse_ack(&app, request_id, ok)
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

// ---------------------------------------------------------------- 第四阶段：本地 MCP 外部接入（仅桌面端 IPC）

/// 读取 MCP 策略、已授权客户端列表与待审批写入数量。
#[tauri::command]
pub fn get_mcp_status(state: SharedState<'_>) -> Result<crate::mcp::McpStatus> {
    crate::mcp::get_mcp_status(&state.db)
}

/// 设置 MCP 分层授权（默认全关；开启前必须确认云端告知；关闭总开关自动收敛子权限）。
#[tauri::command]
pub fn set_mcp_policy(
    state: SharedState<'_>,
    operation_id: String,
    enabled: bool,
    read_enabled: bool,
    write_enabled: bool,
    ack_cloud_disclosure: Option<bool>,
) -> Result<crate::mcp::McpStatus> {
    crate::mcp::set_mcp_policy(
        &state.db,
        &operation_id,
        enabled,
        read_enabled,
        write_enabled,
        ack_cloud_disclosure,
    )
}

/// 创建 MCP 授权客户端：明文令牌只在本次返回值中出现一次，数据库仅保存哈希与前缀。
#[tauri::command]
pub fn create_mcp_client(
    state: SharedState<'_>,
    operation_id: String,
    name: String,
    scope: String,
) -> Result<crate::mcp::CreatedMcpClient> {
    crate::mcp::create_mcp_client(&state.db, &operation_id, &name, &scope)
}

/// 立即撤销 MCP 客户端授权（后续 tools/list 与 tools/call 立即拒绝；不影响桌面使用）。
#[tauri::command]
pub fn revoke_mcp_client(
    state: SharedState<'_>,
    operation_id: String,
    client_id: String,
) -> Result<crate::mcp::McpStatus> {
    crate::mcp::revoke_mcp_client(&state.db, &operation_id, &client_id)
}

/// 恢复已取消授权的 MCP 客户端（不打开全局开关，原令牌按当前全局权限恢复有效）。
#[tauri::command]
pub fn restore_mcp_client(
    state: SharedState<'_>,
    operation_id: String,
    client_id: String,
) -> Result<crate::mcp::McpStatus> {
    crate::mcp::restore_mcp_client(&state.db, &operation_id, &client_id)
}

/// 原位修改 MCP 客户端名称与权限范围，可选轮换令牌（旧令牌立即失效）。
#[tauri::command]
pub fn update_mcp_client(
    state: SharedState<'_>,
    operation_id: String,
    client_id: String,
    name: String,
    scope: String,
    rotate_token: Option<bool>,
) -> Result<crate::mcp::UpdateMcpClientResult> {
    crate::mcp::update_mcp_client(&state.db, &operation_id, &client_id, &name, &scope, rotate_token)
}

/// 删除 MCP 客户端授权（同一事务内删除行并保留审计历史，不删除便签）。
#[tauri::command]
pub fn delete_mcp_client(
    state: SharedState<'_>,
    operation_id: String,
    client_id: String,
) -> Result<crate::mcp::McpStatus> {
    crate::mcp::delete_mcp_client(&state.db, &operation_id, &client_id)
}

/// 查询外部 MCP 内容修订号与库代次（用于丢事件、聚焦/展开补齐）。
#[tauri::command]
pub fn get_external_content_revision(
    state: SharedState<'_>,
) -> Result<crate::storage::models::ExternalContentRevision> {
    state.db.get_external_content_revision()
}

/// 列出 MCP 写入提案（可按 status 过滤），供桌面端审批队列与审计撤销入口使用。
#[tauri::command]
pub fn list_mcp_write_requests(
    state: SharedState<'_>,
    status: Option<String>,
    limit: Option<i64>,
) -> Result<Vec<crate::mcp::McpWriteRequest>> {
    crate::mcp::list_mcp_write_requests(&state.db, status.as_deref(), limit)
}

/// 人工批准待审批写入提案：复核目标/版本后经唯一写入口执行并记录批次，支持随后撤销。
#[tauri::command]
pub fn approve_mcp_write_request(
    state: SharedState<'_>,
    operation_id: String,
    request_id: String,
) -> Result<crate::mcp::McpWriteDecisionResult> {
    crate::mcp::approve_mcp_write_request(&state.db, &operation_id, &request_id)
}

/// 人工拒绝待审批写入提案（不触碰任何便签/待办记录）。
#[tauri::command]
pub fn reject_mcp_write_request(
    state: SharedState<'_>,
    operation_id: String,
    request_id: String,
) -> Result<crate::mcp::McpWriteRequest> {
    crate::mcp::reject_mcp_write_request(&state.db, &operation_id, &request_id)
}

/// 撤销已批准的外部写入（带版本校验整批回滚已应用的批次）。
#[tauri::command]
pub fn undo_mcp_write_request(
    state: SharedState<'_>,
    request_id: String,
) -> Result<UndoResult> {
    crate::mcp::undo_mcp_write_request(&state.db, &request_id)
}

/// 列出最近 MCP 调用与操作审计日志（含拒绝、待审批、批准、拒绝与撤销记录）。
#[tauri::command]
pub fn list_mcp_audit_log(
    state: SharedState<'_>,
    limit: Option<i64>,
) -> Result<Vec<crate::mcp::McpAuditEntry>> {
    crate::mcp::list_mcp_audit_log(&state.db, limit)
}

// ---------------------------------------------------------------- v0.2 P4：独立加密私密空间

#[tauri::command]
pub fn vault_status(state: SharedState<'_>) -> Result<crate::vault::VaultStatus> {
    state.vault.status(&state.db)
}

#[tauri::command]
pub async fn vault_init(
    state: SharedState<'_>,
    passphrase: String,
    idle_timeout_min: Option<i64>,
) -> Result<crate::vault::VaultInitResult> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        state
            .vault
            .init_vault(&state.db, &passphrase, idle_timeout_min)
    })
    .await
    .map_err(|error| ApiError::internal(format!("初始化私密空间线程异常：{error}")))?
}

#[tauri::command]
pub async fn vault_unlock(
    state: SharedState<'_>,
    secret: String,
    use_recovery_key: Option<bool>,
) -> Result<crate::vault::VaultStatus> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        state
            .vault
            .unlock(&state.db, &secret, use_recovery_key.unwrap_or(false))
    })
    .await
    .map_err(|error| ApiError::internal(format!("解锁私密空间线程异常：{error}")))?
}

#[tauri::command]
pub fn vault_lock(state: SharedState<'_>, app: AppHandle) -> Result<crate::vault::VaultStatus> {
    crate::lock_vault_and_cleanup(&app, &state);
    state.vault.status(&state.db)
}

#[tauri::command]
pub async fn vault_change_passphrase(
    state: SharedState<'_>,
    current_secret: String,
    use_recovery_key: Option<bool>,
    new_passphrase: String,
) -> Result<crate::vault::VaultStatus> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        state.vault.change_passphrase(
            &state.db,
            &current_secret,
            use_recovery_key.unwrap_or(false),
            &new_passphrase,
        )
    })
    .await
    .map_err(|error| ApiError::internal(format!("修改私密口令线程异常：{error}")))?
}

#[tauri::command]
pub async fn vault_regenerate_recovery_key(
    state: SharedState<'_>,
    current_passphrase: String,
) -> Result<crate::vault::VaultInitResult> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        state
            .vault
            .regenerate_recovery_key(&state.db, &current_passphrase)
    })
    .await
    .map_err(|error| ApiError::internal(format!("重新生成恢复密钥线程异常：{error}")))?
}

#[tauri::command]
pub fn vault_set_idle_timeout(
    state: SharedState<'_>,
    minutes: i64,
) -> Result<crate::vault::VaultStatus> {
    state.vault.set_idle_timeout(&state.db, minutes)
}

#[tauri::command]
pub fn vault_reset_and_wipe(
    state: SharedState<'_>,
    app: AppHandle,
    expected_vault_id: String,
    expected_vault_version: i64,
) -> Result<crate::vault::VaultStatus> {
    state.voice.abort_if_private();
    let status =
        state
            .vault
            .reset_and_wipe(&state.db, &expected_vault_id, expected_vault_version)?;
    crate::window::close_vault_image_preview_window(&app);
    let _ = app.emit("vault:locked", ());
    Ok(status)
}

#[tauri::command]
pub fn vault_list_notes(
    state: SharedState<'_>,
    query: Option<String>,
    color: Option<String>,
    include_trash: Option<bool>,
) -> Result<Vec<crate::vault::PrivateNote>> {
    state.vault.list_notes(
        &state.db,
        query.as_deref(),
        color.as_deref(),
        include_trash.unwrap_or(false),
    )
}

#[tauri::command]
pub fn vault_create_note(
    state: SharedState<'_>,
    body: String,
    color: Option<String>,
    draft_owner_key: Option<String>,
) -> Result<crate::vault::PrivateNote> {
    state
        .vault
        .create_note(&state.db, &body, color.as_deref(), draft_owner_key.as_deref())
}

#[tauri::command]
pub async fn vault_quick_create_note(
    app: AppHandle,
    state: SharedState<'_>,
    body: String,
    color: Option<String>,
    attachments: Option<Vec<crate::vault::VaultQuickAttachmentInput>>,
) -> Result<crate::vault::VaultQuickWriteResult> {
    let state = state.inner().clone();
    let list = attachments.unwrap_or_default();
    let res = tauri::async_runtime::spawn_blocking(move || {
        state
            .vault
            .quick_create_note(&state.db, &body, color.as_deref(), &list)
    })
    .await
    .map_err(|error| ApiError::internal(format!("加密写入线程异常：{error}")))??;
    let _ = app.emit("vault:changed", ());
    Ok(res)
}

#[tauri::command]
pub fn vault_update_note(
    state: SharedState<'_>,
    note_id: String,
    base_version: i64,
    body: String,
    color: Option<String>,
    draft_owner_key: Option<String>,
) -> Result<crate::vault::PrivateNote> {
    state.vault.update_note(
        &state.db,
        &note_id,
        base_version,
        &body,
        color.as_deref(),
        draft_owner_key.as_deref(),
    )
}

#[tauri::command]
pub fn vault_delete_note(
    state: SharedState<'_>,
    note_id: String,
    base_version: i64,
) -> Result<bool> {
    state.vault.delete_note(&state.db, &note_id, base_version)
}

#[tauri::command]
pub fn vault_restore_note(state: SharedState<'_>, note_id: String) -> Result<bool> {
    state.vault.restore_note(&state.db, &note_id)
}

#[tauri::command]
pub fn vault_purge_trash(state: SharedState<'_>) -> Result<i64> {
    state.vault.purge_trash(&state.db)
}

#[tauri::command]
pub fn vault_save_draft(
    state: SharedState<'_>,
    owner_key: String,
    body: String,
    color: Option<String>,
    base_version: Option<i64>,
) -> Result<crate::vault::PrivateDraft> {
    state
        .vault
        .save_draft_with_base(&state.db, &owner_key, &body, color.as_deref(), base_version)
}

#[tauri::command]
pub fn vault_get_draft(
    state: SharedState<'_>,
    owner_key: String,
) -> Result<Option<crate::vault::PrivateDraft>> {
    state.vault.get_draft(&state.db, &owner_key)
}

#[tauri::command]
pub fn vault_delete_draft(state: SharedState<'_>, owner_key: String) -> Result<bool> {
    state.vault.delete_draft(&state.db, &owner_key)
}

#[tauri::command]
pub fn vault_add_attachment_bytes(
    state: SharedState<'_>,
    note_id: Option<String>,
    draft_owner_key: Option<String>,
    file_name: String,
    base64_data: String,
) -> Result<crate::vault::PrivateAttachmentInfo> {
    state.vault.add_attachment_bytes(
        &state.db,
        note_id.as_deref(),
        draft_owner_key.as_deref(),
        &file_name,
        &base64_data,
    )
}

#[tauri::command]
pub async fn vault_read_attachment_preview(
    state: SharedState<'_>,
    attachment_id: String,
    prefer_original: Option<bool>,
) -> Result<crate::vault::PrivateAttachmentPreview> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        state.vault.read_attachment_preview_with_options(
            &state.db,
            &attachment_id,
            prefer_original.unwrap_or(false),
        )
    })
    .await
    .map_err(|error| ApiError::internal(format!("读取加密图片线程异常：{error}")))?
}

// Windows WebView2 创建窗口需要主线程处理消息，同步 IPC 在此处会死锁。
#[tauri::command]
pub async fn vault_open_image_preview(
    app: AppHandle,
    state: SharedState<'_>,
    attachment_id: String,
) -> Result<String> {
    let token = state.vault.preview_session(&state.db, &attachment_id)?;
    let label = crate::window::open_vault_image_preview_window(&app, &attachment_id)?;
    if !state.vault.preview_session_active(token) {
        crate::window::close_vault_image_preview_window(&app);
        return Err(ApiError::new("VAULT_LOCKED", "私密会话已失效"));
    }
    Ok(label)
}

#[tauri::command]
pub fn vault_save_attachment_annotation(
    app: AppHandle,
    state: SharedState<'_>,
    attachment_id: String,
    base_version: i64,
    png_base64: String,
    annotations_json: String,
) -> Result<crate::vault::PrivateAttachmentInfo> {
    let info = state.vault.save_attachment_annotation(
        &state.db,
        &attachment_id,
        base_version,
        &png_base64,
        &annotations_json,
    )?;
    let _ = app.emit(
        "vault:attachment-changed",
        serde_json::json!({ "id": info.id, "version": info.version }),
    );
    Ok(info)
}

#[tauri::command]
pub fn vault_clear_attachment_annotation(
    app: AppHandle,
    state: SharedState<'_>,
    attachment_id: String,
    base_version: i64,
) -> Result<crate::vault::PrivateAttachmentInfo> {
    let info = state
        .vault
        .clear_attachment_annotation(&state.db, &attachment_id, base_version)?;
    let _ = app.emit(
        "vault:attachment-changed",
        serde_json::json!({ "id": info.id, "version": info.version }),
    );
    Ok(info)
}

#[tauri::command]
pub fn vault_delete_attachment(state: SharedState<'_>, attachment_id: String) -> Result<bool> {
    state.vault.delete_attachment(&state.db, &attachment_id)
}

// ---------------------------------------------------------------- v0.2.2：GitHub Releases 便携版自动更新

fn updater_mirror_prefix(state: &AppState) -> Result<String> {
    Ok(state
        .db
        .get_setting_json(crate::updater::UPDATER_MIRROR_PREFIX_KEY)?
        .and_then(|value| value.as_str().map(str::to_string))
        .unwrap_or_default())
}

fn updater_source(state: &AppState) -> Result<crate::updater::UpdateSource> {
    let raw = state
        .db
        .get_setting_json(crate::updater::UPDATER_SOURCE_KEY)?
        .and_then(|value| value.as_str().map(str::to_string));
    Ok(crate::updater::parse_update_source(raw.as_deref()))
}

#[tauri::command]
pub fn updater_get_status(state: SharedState<'_>) -> crate::updater::UpdaterStatus {
    state.updater.snapshot()
}

#[tauri::command]
pub async fn updater_check(
    app: AppHandle,
    state: SharedState<'_>,
) -> Result<crate::updater::UpdaterStatus> {
    let state = state.inner().clone();
    let source = updater_source(state.as_ref())?;
    let mirror = updater_mirror_prefix(state.as_ref())?;
    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let emit = |status: &crate::updater::UpdaterStatus| {
            let _ = app_handle.emit("updater:status", status);
        };
        state.updater.check_with_source(source, &mirror, &emit)
    })
    .await
    .map_err(|error| ApiError::internal(format!("检查更新线程异常：{error}")))?
}

#[tauri::command]
pub async fn updater_download(
    app: AppHandle,
    state: SharedState<'_>,
) -> Result<crate::updater::UpdaterStatus> {
    let state = state.inner().clone();
    let mirror = updater_mirror_prefix(state.as_ref())?;
    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let emit = |status: &crate::updater::UpdaterStatus| {
            let _ = app_handle.emit("updater:status", status);
        };
        state.updater.download(&mirror, &emit)
    })
    .await
    .map_err(|error| ApiError::internal(format!("下载更新线程异常：{error}")))?
}

#[tauri::command]
pub fn updater_cancel_download(
    app: AppHandle,
    state: SharedState<'_>,
) -> crate::updater::UpdaterStatus {
    let status = state.updater.cancel_download();
    let _ = app.emit("updater:status", &status);
    status
}

#[tauri::command]
pub fn updater_apply_and_restart(
    app: AppHandle,
    state: SharedState<'_>,
) -> Result<crate::updater::UpdaterStatus> {
    let state_arc = state.inner().clone();
    let emit = |status: &crate::updater::UpdaterStatus| {
        let _ = app.emit("updater:status", status);
    };
    let plan = state_arc.updater.begin_apply(&emit)?;
    // 锁定清零私密会话（并发 vault:locked）、停止 OCR/记忆子进程并置位 shutdown。
    let locked = crate::window::shutdown_for_tray_quit(state_arc.as_ref());
    if locked {
        crate::window::close_vault_image_preview_window(&app);
        let _ = app.emit("vault:locked", ());
    }
    // 释放单实例锁文件句柄，允许替换完成后的新进程正常取得实例锁。
    if let Some(lock) = app.try_state::<crate::InstanceLock>() {
        lock.release();
    }
    crate::updater::launch_replace_script(&plan)?;
    let status = state_arc.updater.snapshot();
    app.exit(0);
    Ok(status)
}

#[tauri::command]
pub fn skip_recurring_occurrence(
    state: SharedState<'_>,
    operation_id: String,
    id: String,
    base_version: i64,
    expected_occurrence_key: Option<String>,
) -> Result<Item> {
    state.db.skip_recurring_occurrence(
        &operation_id,
        &id,
        base_version,
        expected_occurrence_key.as_deref(),
    )
}

#[tauri::command]
pub fn stop_recurring_series(
    state: SharedState<'_>,
    operation_id: String,
    id: String,
    base_version: i64,
    expected_occurrence_key: Option<String>,
) -> Result<Item> {
    state.db.stop_recurring_series(
        &operation_id,
        &id,
        base_version,
        expected_occurrence_key.as_deref(),
    )
}

#[tauri::command]
pub fn preview_recurring_series(
    state: SharedState<'_>,
    item_id: String,
) -> Result<crate::storage::models::RecurringSeriesPreview> {
    state.db.preview_recurring_series(&item_id)
}

#[tauri::command]
pub fn delete_recurring_item(
    state: SharedState<'_>,
    operation_id: String,
    id: String,
    base_version: i64,
    scope: String,
    expected_occurrence_key: Option<String>,
) -> Result<crate::storage::models::RecurringDeleteResult> {
    state.db.delete_recurring_item(
        &operation_id,
        &id,
        base_version,
        &scope,
        expected_occurrence_key.as_deref(),
    )
}

#[tauri::command]
pub fn purge_trash_entry(
    state: SharedState<'_>,
    operation_id: String,
    target_kind: String,
    target_id: String,
    expected_deleted_at: i64,
) -> Result<PurgeReport> {
    state
        .db
        .purge_trash_entry(&operation_id, &target_kind, &target_id, expected_deleted_at)
}

#[tauri::command]
pub fn get_dock_edge(app: AppHandle) -> Result<String> {
    Ok(crate::window::dock_get_edge(&app))
}

// ---------------------------------------------------------------- v0.4.0：便签与笔记融合（常驻笔记库、结构化标签与专题起草）

#[tauri::command]
pub fn list_library_notes(
    state: SharedState<'_>,
    tag: Option<String>,
    only_pinned: Option<bool>,
    kind: Option<String>,
    tagged_only: Option<bool>,
    limit: Option<i64>,
    offset: Option<i64>,
) -> Result<Vec<Note>> {
    let resolved_kind = match kind.as_deref() {
        Some(k) if !k.trim().is_empty() => Some(k.trim()),
        _ => {
            if only_pinned.unwrap_or(false) {
                Some("note")
            } else {
                Some("all")
            }
        }
    };
    state.db.list_library_notes_filtered(
        tag.as_deref(),
        resolved_kind,
        tagged_only.unwrap_or(false),
        limit.unwrap_or(100),
        offset.unwrap_or(0),
    )
}

#[tauri::command]
pub fn list_tags(state: SharedState<'_>) -> Result<Vec<crate::storage::models::TagSummary>> {
    state.db.list_tags()
}

#[tauri::command]
pub fn list_note_sources(
    state: SharedState<'_>,
    note_id: String,
) -> Result<Vec<crate::storage::models::NoteSourceRef>> {
    state.db.list_note_sources(&note_id)
}

#[tauri::command]
pub fn list_derived_notes(
    state: SharedState<'_>,
    source_note_id: Option<String>,
) -> Result<Vec<crate::storage::models::NoteSourceLink>> {
    state.db.list_derived_notes(source_note_id.as_deref())
}

#[tauri::command]
pub fn draft_note_from_selection(
    state: SharedState<'_>,
    operation_id: String,
    source_note_ids: Vec<String>,
    title: Option<String>,
) -> Result<Note> {
    state
        .db
        .draft_note_from_selection(&operation_id, &source_note_ids, title.as_deref())
}

#[tauri::command]
pub fn reorder_notes(
    state: SharedState<'_>,
    operation_id: String,
    ordered_ids: Vec<String>,
) -> Result<Vec<Note>> {
    state.db.reorder_notes(&operation_id, &ordered_ids)
}

#[tauri::command]
pub fn delete_tags(
    state: SharedState<'_>,
    operation_id: String,
    tags: Vec<String>,
) -> Result<crate::storage::models::TagBatchResult> {
    state.db.delete_tags(&operation_id, &tags)
}

#[tauri::command]
pub fn rename_tag(
    state: SharedState<'_>,
    operation_id: String,
    old_tag: String,
    new_tag: String,
) -> Result<crate::storage::models::TagBatchResult> {
    state.db.rename_tag(&operation_id, &old_tag, &new_tag)
}

// ---------------------------------------------------------------- v0.5.0：语音输入、120 分钟长录音与本地音频转文字

fn current_voice_input_source(db: &crate::storage::Database) -> crate::voice::VoiceInputSource {
    db.get_setting_json("voice.input_source")
        .ok()
        .flatten()
        .and_then(|v| v.as_str().map(crate::voice::VoiceInputSource::parse))
        .unwrap_or(crate::voice::VoiceInputSource::Mic)
}

#[tauri::command]
pub fn voice_get_status(state: SharedState<'_>) -> crate::voice::VoiceStatus {
    state
        .voice
        .status_with_default_source(current_voice_input_source(&state.db))
}

#[tauri::command]
pub async fn voice_start_recording(
    app: AppHandle,
    state: SharedState<'_>,
    mode: Option<String>,
    is_private: Option<bool>,
) -> Result<crate::voice::VoiceStatus> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let app_handle = app.clone();
        let on_level = std::sync::Arc::new(move |evt: crate::voice::VoiceLevelEvent| {
            let _ = app_handle.emit("voice:level", evt);
        });
        let input_source = current_voice_input_source(&state.db);
        state.voice.start_recording(
            mode.as_deref().unwrap_or("long"),
            is_private.unwrap_or(false),
            input_source,
            on_level,
        )
    })
    .await
    .map_err(|error| ApiError::internal(format!("启动录音线程异常：{error}")))?
}

#[tauri::command]
pub fn voice_pause_recording(state: SharedState<'_>) -> Result<crate::voice::VoiceStatus> {
    state.voice.set_paused(true)
}

#[tauri::command]
pub fn voice_resume_recording(state: SharedState<'_>) -> Result<crate::voice::VoiceStatus> {
    state.voice.set_paused(false)
}

#[tauri::command]
pub async fn voice_stop_recording(
    state: SharedState<'_>,
    operation_id: String,
    owner: Option<AttachmentOwnerInput>,
    save_audio: Option<bool>,
) -> Result<crate::voice::VoiceStopResult> {
    let state = state.inner().clone();
    let keep_audio = save_audio.unwrap_or(true);
    tauri::async_runtime::spawn_blocking(move || {
        let (wav_path, duration_ms, is_private, transcript, offline_engine_used, message) =
            state.voice.finish_recording()?;
        let mut saved_attachment = None;
        let mut saved_audio = false;
        if keep_audio && !is_private {
            if let Some(owner) = owner {
                let store = AttachmentStore::new(state.db.data_dir())?;
                let att = store.add_from_path_with_audio_meta(
                    &state.db,
                    &operation_id,
                    owner,
                    &wav_path,
                    Some(duration_ms),
                    (!transcript.trim().is_empty()).then_some(transcript.as_str()),
                )?;
                saved_attachment = Some(att);
                saved_audio = true;
            }
        }
        let _ = std::fs::remove_file(&wav_path);
        Ok(crate::voice::VoiceStopResult {
            duration_ms,
            transcript,
            offline_engine_used,
            saved_audio,
            attachment: saved_attachment,
            temp_file_path: None,
            message,
        })
    })
    .await
    .map_err(|error| ApiError::internal(format!("结束录音线程异常：{error}")))?
}

#[tauri::command]
pub async fn voice_cancel_recording(state: SharedState<'_>) -> Result<crate::voice::VoiceStatus> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || state.voice.cancel_recording())
        .await
        .map_err(|error| ApiError::internal(format!("取消录音线程异常：{error}")))
}

#[tauri::command]
pub async fn voice_start_test(
    app: AppHandle,
    state: SharedState<'_>,
    input_source: Option<String>,
) -> Result<crate::voice::VoiceStatus> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let app_handle = app.clone();
        let on_level = std::sync::Arc::new(move |evt: crate::voice::VoiceLevelEvent| {
            let _ = app_handle.emit("voice:level", evt);
        });
        let source = input_source
            .as_deref()
            .map(crate::voice::VoiceInputSource::parse)
            .unwrap_or_else(|| current_voice_input_source(&state.db));
        state.voice.start_recording("test", false, source, on_level)
    })
    .await
    .map_err(|error| ApiError::internal(format!("启动麦克风测试线程异常：{error}")))?
}

#[tauri::command]
pub async fn voice_stop_test(state: SharedState<'_>) -> Result<crate::voice::VoiceTestResult> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || state.voice.finish_test_recording())
        .await
        .map_err(|error| ApiError::internal(format!("结束麦克风测试线程异常：{error}")))?
}

#[tauri::command]
pub async fn voice_import_audio_file(
    state: SharedState<'_>,
    operation_id: String,
    owner: AttachmentOwnerInput,
    file_path: Option<String>,
) -> Result<Option<Attachment>> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let chosen = match file_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(p) => Some(p.to_string()),
            None => crate::platform_win::pick_audio_path()?,
        };
        let Some(path_str) = chosen else {
            return Ok(None);
        };
        reject_unc_or_device_path(&path_str, "音频文件路径")?;
        let path = std::path::PathBuf::from(&path_str);
        let (transcript, _used, _note) = state
            .voice
            .transcribe_audio_file(&path)
            .unwrap_or_else(|_| (String::new(), false, None));
        let store = AttachmentStore::new(state.db.data_dir())?;
        let att = store.add_from_path_with_audio_meta(
            &state.db,
            &operation_id,
            owner,
            &path,
            None,
            (!transcript.trim().is_empty()).then_some(transcript.as_str()),
        )?;
        Ok(Some(att))
    })
    .await
    .map_err(|error| ApiError::internal(format!("导入本地音频线程异常：{error}")))?
}

#[tauri::command]
pub async fn voice_transcribe_attachment(
    state: SharedState<'_>,
    attachment_id: String,
) -> Result<Attachment> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let att = state.db.get_attachment(&attachment_id)?;
        let store = AttachmentStore::new(state.db.data_dir())?;
        let abs = store.absolute(&att.rel_path);
        let (transcript, used, note) = state.voice.transcribe_audio_file(&abs)?;
        if !used {
            return Err(ApiError::validation(
                note.unwrap_or_else(|| "离线语音模型尚未就绪".to_string()),
            ));
        }
        state.db.set_attachment_audio_meta(
            &attachment_id,
            att.duration_ms,
            Some(transcript.as_str()),
        )
    })
    .await
    .map_err(|error| ApiError::internal(format!("音频转文字线程异常：{error}")))?
}

#[tauri::command]
pub async fn voice_import_pack_dir(
    state: SharedState<'_>,
    source_dir: Option<String>,
) -> Result<crate::voice::VoiceStatus> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let dir = match source_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(p) => p.to_string(),
            None => crate::platform_win::pick_directory("选择离线语音模型目录")?
                .ok_or_else(|| ApiError::validation("已取消选择模型目录"))?,
        };
        state.voice.import_pack_dir(std::path::Path::new(&dir))
    })
    .await
    .map_err(|error| ApiError::internal(format!("导入语音模型包线程异常：{error}")))?
}

#[tauri::command]
pub fn voice_uninstall_pack(state: SharedState<'_>) -> Result<crate::voice::VoiceStatus> {
    state.voice.uninstall_pack()
}

#[tauri::command]
pub fn packs_get_status(state: SharedState<'_>) -> Result<Vec<crate::packs::OfflinePackStatus>> {
    crate::packs::get_all_statuses(&state.db, &state.ocr, &state.memory, &state.voice)
}

#[tauri::command]
pub async fn packs_download(
    app: AppHandle,
    state: SharedState<'_>,
    pack_id: String,
    source: String,
) -> Result<Vec<crate::packs::OfflinePackStatus>> {
    let state = state.inner().clone();
    let app_handle = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let ver = crate::app_version::current().base_version;
        let mut emit_progress = |ev: crate::packs::PackDownloadProgressEvent| {
            let _ = app_handle.emit("packs:progress", ev);
        };
        crate::packs::download_pack_with_progress(
            &state.db,
            &state.ocr,
            &state.memory,
            &state.voice,
            &pack_id,
            &source,
            &ver,
            &state.packs_cancel,
            &mut emit_progress,
        )
    })
    .await
    .map_err(|error| ApiError::internal(format!("下载离线引擎包线程异常：{error}")))??;
    let _ = app.emit("settings:changed", serde_json::json!({ "packChanged": true }));
    Ok(result)
}

#[tauri::command]
pub fn packs_cancel_download(state: SharedState<'_>) -> bool {
    state
        .packs_cancel
        .store(true, std::sync::atomic::Ordering::SeqCst);
    true
}

#[tauri::command]
pub async fn packs_select_dir(
    app: AppHandle,
    state: SharedState<'_>,
    pack_id: String,
    source_dir: Option<String>,
) -> Result<Vec<crate::packs::OfflinePackStatus>> {
    let state = state.inner().clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::packs::select_pack_dir(
            &state.db,
            &state.ocr,
            &state.memory,
            &state.voice,
            &pack_id,
            source_dir.as_deref(),
        )
    })
    .await
    .map_err(|error| ApiError::internal(format!("选择离线引擎包目录线程异常：{error}")))??;
    let _ = app.emit("settings:changed", serde_json::json!({ "packChanged": true }));
    Ok(result)
}

#[tauri::command]
pub async fn packs_set_enabled(
    app: AppHandle,
    state: SharedState<'_>,
    pack_id: String,
    enabled: bool,
) -> Result<Vec<crate::packs::OfflinePackStatus>> {
    let state = state.inner().clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::packs::set_pack_enabled(
            &state.db,
            &state.ocr,
            &state.memory,
            &state.voice,
            &pack_id,
            enabled,
        )
    })
    .await
    .map_err(|error| ApiError::internal(format!("切换离线引擎开关线程异常：{error}")))??;
    let _ = app.emit("settings:changed", serde_json::json!({ "packChanged": true }));
    Ok(result)
}

#[tauri::command]
pub async fn packs_remove(
    app: AppHandle,
    state: SharedState<'_>,
    pack_id: String,
) -> Result<Vec<crate::packs::OfflinePackStatus>> {
    let state = state.inner().clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::packs::remove_pack(&state.db, &state.ocr, &state.memory, &state.voice, &pack_id)
    })
    .await
    .map_err(|error| ApiError::internal(format!("移除离线引擎包线程异常：{error}")))??;
    let _ = app.emit("settings:changed", serde_json::json!({ "packChanged": true }));
    Ok(result)
}
