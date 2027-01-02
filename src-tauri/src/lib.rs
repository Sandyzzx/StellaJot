pub mod app_version;
pub mod autostart;
pub mod commands;
#[cfg(windows)]
mod capture;
pub mod credentials;
pub mod ocr;
pub mod packs;
pub mod platform_win;
pub mod sound;
pub mod updater;
pub mod voice;
pub mod window;

// 复用纯跨平台领域核 crates/stellajot-core，保持既有 crate::* 模块路径与单测 100% 兼容。
pub use stellajot_core::{error, mcp, memory, ports, schedule, scheduler, storage, util, vault};

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager};

use crate::error::{ApiError, Result};
use crate::memory::MemoryService;
use crate::ocr::{OcrConfig, OcrService};
use crate::storage::models::DomainEvent;
use crate::storage::{Database, EventSink};
use crate::updater::UpdaterService;
use crate::vault::VaultService;
use crate::window::ShortcutStatus;

/// 应用共享状态：唯一写入口的 SQLite 存储 + OCR 宿主服务 + 全局快捷键状态 + 旧凭据检查/清理服务。
///
/// 所有 Tauri command 通过 `State<'_, Arc<AppState>>` 访问；数据库内部为
/// 单个串行写连接（`Mutex<Connection>`），OCR 子进程由独立互斥量串行驱动。
/// 后台线程（OCR 消费、每日自动备份、到期提醒）共享同一 `Arc<Database>`。
pub struct AppState {
    pub db: Arc<Database>,
    pub ocr: Arc<OcrService>,
    pub shortcut: Mutex<ShortcutStatus>,
    /// v0.3.0 §4.1：当前实际生效的全局热键字符串（供回调严格核对，避免切换期间双触发）。
    pub shortcut_active_accel: Mutex<Option<String>>,
    /// v0.3.0 §4.1：设置页正在录制新热键时置 true，暂缓响应旧全局热键以免系统拦截唤窗。
    pub shortcut_recording: AtomicBool,
    /// 第二阶段：可选本地记忆增强（增强包管理、后台增量索引与混合检索编码）。
    pub memory: Arc<MemoryService>,
    /// v0.2 P4：独立加密私密空间（仅内存会话密钥，锁定/锁屏/收边/退出/空闲自动清零）。
    pub vault: Arc<VaultService>,
    /// v0.2.2：GitHub Releases 便携版自动更新（WinHTTP + Ed25519 验签 + 安全回滚替换）。
    pub updater: Arc<UpdaterService>,
    /// v0.5.0：本地语音输入、120 分钟长录音与离线 SenseVoice 转文字服务。
    pub voice: Arc<voice::VoiceService>,
    /// v0.5.0：离线引擎包下载取消标记。
    pub packs_cancel: Arc<AtomicBool>,
    /// 非阻塞唤醒后台 OCR 消费线程的通道（容量 1，写满即合并信号）。
    ocr_kick: SyncSender<()>,
    /// 非阻塞唤醒提醒调度线程（写事务提交后、醒来/恢复时重新计算最近提醒）。
    pub reminder_kick: SyncSender<()>,
    /// 启动时移交给提醒线程的唤醒接收端。
    reminder_rx: Mutex<Option<Receiver<()>>>,
    /// 进程退出标记：提醒调度线程据此结束循环。
    pub shutdown: AtomicBool,
}

impl AppState {
    /// 打开（必要时迁移）数据库、执行启动自检与温和回收站清理，并启动后台调度线程：
    /// - OCR 队列后台消费（`ocr.auto_enabled=true` 时新附件入队后非阻塞识别）；
    /// - 每日首次持久化变更后的自动一致性备份；
    /// - 到期提醒检查（每 10 秒，全部在本机完成）。
    pub fn initialize(
        data_dir: PathBuf,
        ocr_exe: PathBuf,
        ocr_models_dir: Option<PathBuf>,
    ) -> Result<Self> {
        Self::initialize_with_memory_pack(data_dir, ocr_exe, ocr_models_dir, None)
    }

    pub fn initialize_with_memory_pack(
        data_dir: PathBuf,
        ocr_exe: PathBuf,
        ocr_models_dir: Option<PathBuf>,
        bundled_memory_pack: Option<PathBuf>,
    ) -> Result<Self> {
        Self::initialize_with_packs(data_dir, ocr_exe, ocr_models_dir, bundled_memory_pack, None)
    }

    pub fn initialize_with_packs(
        data_dir: PathBuf,
        ocr_exe: PathBuf,
        ocr_models_dir: Option<PathBuf>,
        bundled_memory_pack: Option<PathBuf>,
        bundled_voice_pack: Option<PathBuf>,
    ) -> Result<Self> {
        std::fs::create_dir_all(&data_dir)?;
        // 启动静默清理应用更新遗留的 staging-* / rollback-* / download-* 临时目录。
        let updater = Arc::new(UpdaterService::new(data_dir.clone()));
        let voice = Arc::new(voice::VoiceService::with_bundled_pack(
            data_dir.clone(),
            bundled_voice_pack,
        ));
        let db = Arc::new(Database::open(data_dir.join("stellajot.db"), &data_dir)?);
        // 启动自检：中断的 OCR 作业回到 queued、agent 作业标记 interrupted、清理 .tmp 与孤立文件。
        let _report = db.reconcile_on_startup()?;
        // 温和的回收站到期清理：只清理超过 data.trash_retention_days 的记录，失败不阻塞启动。
        if let Err(error) = scheduler::purge_expired_trash_on_startup(&db) {
            eprintln!("[StellaJot] 启动回收站到期清理失败：{error}");
        }
        let vault = Arc::new(VaultService::new());
        if let Err(error) = vault.reconcile_pending_reset(&db) {
            eprintln!("[StellaJot] 启动恢复中断的私密空间重置失败：{error}");
        }
        let ocr_exe_for_memory = ocr_exe.clone();
        let ocr = Arc::new(OcrService::new(OcrConfig {
            exe_path: ocr_exe,
            models_dir: ocr_models_dir,
            attachments_root: data_dir.join("attachments"),
            idle_timeout_sec: 90,
        }));
        let memory = Arc::new(MemoryService::with_bundled_pack(
            data_dir.clone(),
            Some(ocr_exe_for_memory),
            {
                let ocr = ocr.clone();
                Some(Arc::new(move || ocr.is_busy()))
            },
            bundled_memory_pack,
        ));
        if let Err(error) = memory.enable_bundled_default_if_needed(&db) {
            eprintln!("[StellaJot] 初始化随包本地记忆增强失败：{error}");
        }
        if let Err(error) = memory.refresh_active(&db) {
            eprintln!("[StellaJot] 读取本地记忆增强设置失败：{error}");
        }
        if let Err(error) = memory.spawn_indexer(db.clone()) {
            eprintln!("[StellaJot] 启动本地记忆索引线程失败：{error}");
        }

        // 后台 OCR 消费线程：入队后非阻塞识别；无存活子进程时阻塞等待唤醒（零空转功耗）。
        let (ocr_kick, ocr_rx) = sync_channel::<()>(1);
        {
            let db = db.clone();
            let ocr = ocr.clone();
            std::thread::Builder::new()
                .name("stellajot-ocr-worker".to_string())
                .spawn(move || {
                    loop {
                        use std::sync::mpsc::RecvTimeoutError;
                        if ocr.has_live_worker() {
                            let wake = ocr_rx.recv_timeout(std::time::Duration::from_secs(5));
                            ocr.shutdown_if_idle();
                            match wake {
                                Ok(()) => {}
                                Err(RecvTimeoutError::Timeout) => continue,
                                Err(RecvTimeoutError::Disconnected) => break,
                            }
                        } else if ocr_rx.recv().is_err() {
                            break;
                        }
                        while ocr_rx.try_recv().is_ok() {}
                        match ocr.run_pending(&db, 8) {
                            Ok(_) => {}
                            Err(error) => {
                                eprintln!("[StellaJot] 后台 OCR 消费失败：{error}");
                            }
                        }
                    }
                })
                .map_err(|error| ApiError::internal(format!("启动 OCR 后台线程失败：{error}")))?;
        }

        // 后台每日自动备份线程：写事务提交后仅 try_send 非阻塞通知，绝不阻塞主写入。
        let (backup_tx, backup_rx) = sync_channel::<()>(1);
        {
            let db = db.clone();
            std::thread::Builder::new()
                .name("stellajot-auto-backup".to_string())
                .spawn(move || {
                    while backup_rx.recv().is_ok() {
                        while backup_rx.try_recv().is_ok() {}
                        let now = util::now_ms();
                        match scheduler::maybe_run_daily_auto_backup(&db, now) {
                            Ok(scheduler::AutoBackupOutcome::Failed { day, error }) => {
                                eprintln!("[StellaJot] {day} 自动备份失败：{error}");
                            }
                            Ok(_) => {}
                            Err(error) => {
                                eprintln!("[StellaJot] 自动备份调度异常：{error}");
                            }
                        }
                    }
                })
                .map_err(|error| ApiError::internal(format!("启动自动备份线程失败：{error}")))?;
        }
        let (reminder_kick, reminder_rx) = sync_channel::<()>(1);
        let kick_for_hook = reminder_kick.clone();
        let memory_for_hook = memory.clone();
        db.set_after_write_hook(Arc::new(move || {
            let _ = backup_tx.try_send(());
            let _ = kick_for_hook.try_send(());
            // 已启用且增强包可用时非阻塞唤醒增量索引；关闭/未安装时零开销。
            memory_for_hook.wake_if_active();
        }));
        if memory.is_active() {
            memory.kick();
        }

        Ok(Self {
            db,
            ocr,
            shortcut: Mutex::new(ShortcutStatus::default()),
            shortcut_active_accel: Mutex::new(None),
            shortcut_recording: AtomicBool::new(false),
            memory,
            vault,
            updater,
            voice,
            packs_cancel: Arc::new(AtomicBool::new(false)),
            ocr_kick,
            reminder_kick,
            reminder_rx: Mutex::new(Some(reminder_rx)),
            shutdown: AtomicBool::new(false),
        })
    }

    /// 非阻塞唤醒后台 OCR 消费线程（通道满时合并为一次唤醒）。
    pub fn kick_ocr(&self) {
        let _ = self.ocr_kick.try_send(());
    }
}

/// 统一私密空间锁定与清理入口：
/// 1) 立即中止任何进行中的私密录音并清理临时音频；
/// 2) 清零内存 DEK 并锁定 Vault；
/// 3) 销毁加密原图预览窗口并广播 `vault:locked`。
pub fn lock_vault_and_cleanup(app: &AppHandle, state: &AppState) -> bool {
    state.voice.abort_if_private();
    let locked = state.vault.lock();
    if locked {
        window::close_vault_image_preview_window(app);
        let _ = app.emit("vault:locked", ());
    }
    locked
}

/// 单实例锁文件句柄（退出前释放，允许自动更新替换后的新进程取得锁）。
pub struct InstanceLock {
    file: Mutex<Option<std::fs::File>>,
}

impl InstanceLock {
    pub fn new(file: std::fs::File) -> Self {
        Self {
            file: Mutex::new(Some(file)),
        }
    }

    pub fn release(&self) {
        let mut guard = self
            .file
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _ = guard.take();
    }
}

/// 把领域事件以极简载荷 `{id, version, kind}` 广播给前端窗口；仅在事务提交后调用。
struct TauriEventSink {
    app: AppHandle,
}

impl EventSink for TauriEventSink {
    fn emit(&self, event: DomainEvent) {
        let payload = event.payload();
        let _ = self.app.emit(event.name.event_name(), payload);
    }
}

fn resolve_data_dir(app: &AppHandle) -> Result<PathBuf> {
    if let Ok(custom) = std::env::var("STELLAJOT_DATA_DIR") {
        if !custom.trim().is_empty() { return Ok(PathBuf::from(custom)); }
    }
    // MSIX / Microsoft Store 打包态：安装目录只读，使用包身份对应的
    // `%LOCALAPPDATA%\Packages\<PFN>\LocalState` 沙盒目录；未真正注册为包时回退到通用本地数据目录。
    if platform_win::is_msix_packaged() {
        if let Some(local_state) = platform_win::msix_local_state_dir() {
            return Ok(local_state);
        }
        return app
            .path()
            .app_local_data_dir()
            .map_err(|e| ApiError::internal(e.to_string()));
    }
    let legacy = app.path().app_data_dir().map_err(|e|ApiError::internal(e.to_string()))?;
    let exe=std::env::current_exe()?;
    let dir=exe.parent().ok_or_else(||ApiError::internal("无法确定程序目录"))?;
    storage::portable::select(dir,&legacy)
}

fn sidecar_file_name() -> &'static str {
    if cfg!(windows) {
        "stellajot-ocr.exe"
    } else {
        "stellajot-ocr"
    }
}

/// 生成 OCR 子进程候选路径（按优先级）：
/// 资源目录 `ocr/` 与 `resources/ocr/` → 可执行文件同级 `ocr/`、`resources/ocr/`、
/// 开发态 `src-tauri/resources/ocr/` → 仓库 `ocr-worker/publish/win-x64/`（开发态兜底）。
fn ocr_exe_candidates(
    resource_dir: Option<&Path>,
    exe_dir: Option<&Path>,
    cwd: Option<&Path>,
) -> Vec<PathBuf> {
    let exe_name = sidecar_file_name();
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(resource_dir) = resource_dir {
        candidates.push(resource_dir.join("ocr").join(exe_name));
        candidates.push(resource_dir.join("resources").join("ocr").join(exe_name));
        candidates.push(
            resource_dir
                .join("ocr-worker")
                .join("publish")
                .join("win-x64")
                .join(exe_name),
        );
    }
    if let Some(dir) = exe_dir {
        candidates.push(dir.join("ocr").join(exe_name));
        candidates.push(dir.join("resources").join("ocr").join(exe_name));
        candidates.push(
            dir.join("ocr-worker")
                .join("publish")
                .join("win-x64")
                .join(exe_name),
        );
        // 开发态：src-tauri/target/debug → 仓库根，以及 src-tauri/resources/ocr。
        candidates.push(
            dir.join("..")
                .join("..")
                .join("..")
                .join("ocr-worker")
                .join("publish")
                .join("win-x64")
                .join(exe_name),
        );
        candidates.push(
            dir.join("..")
                .join("..")
                .join("resources")
                .join("ocr")
                .join(exe_name),
        );
    }
    if let Some(cwd) = cwd {
        candidates.push(cwd.join("ocr").join(exe_name));
        candidates.push(cwd.join("resources").join("ocr").join(exe_name));
        candidates.push(
            cwd.join("ocr-worker")
                .join("publish")
                .join("win-x64")
                .join(exe_name),
        );
        candidates.push(
            cwd.join("src-tauri")
                .join("resources")
                .join("ocr")
                .join(exe_name),
        );
        candidates.push(
            cwd.join("..")
                .join("ocr-worker")
                .join("publish")
                .join("win-x64")
                .join(exe_name),
        );
    }
    candidates
}

/// 解析 OCR 子进程与模型目录。
///
/// 优先级：环境变量 `STELLAJOT_OCR_EXE` / `STELLAJOT_OCR_MODELS_DIR` →
/// 资源目录 `ocr/` 或 `resources/ocr/` → 可执行文件同级 `ocr/` 或 `resources/ocr/` →
/// 仓库 `ocr-worker/publish/win-x64/`（开发态）。
fn resolve_ocr_paths(app: &AppHandle) -> (PathBuf, Option<PathBuf>) {
    let env_models = std::env::var("STELLAJOT_OCR_MODELS_DIR")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from);

    let models_for = |exe: &PathBuf| -> Option<PathBuf> {
        if env_models.is_some() {
            return env_models.clone();
        }
        let sibling = exe.parent()?.join("models");
        sibling.is_dir().then_some(sibling)
    };

    if let Ok(exe) = std::env::var("STELLAJOT_OCR_EXE") {
        if !exe.trim().is_empty() {
            let exe = PathBuf::from(exe);
            let models = models_for(&exe);
            return (exe, models);
        }
    }

    let resource_dir = app.path().resource_dir().ok();
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|current| current.parent().map(Path::to_path_buf));
    let cwd = std::env::current_dir().ok();
    let candidates = ocr_exe_candidates(
        resource_dir.as_deref(),
        exe_dir.as_deref(),
        cwd.as_deref(),
    );

    let exe = candidates
        .iter()
        .find(|path| path.is_file())
        .cloned()
        .unwrap_or_else(|| PathBuf::from(sidecar_file_name()));
    let models = models_for(&exe);
    (exe, models)
}


#[cfg(windows)]
mod single_instance {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::sync::Arc;
    use tauri::{AppHandle, Manager};
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Threading::{
        CreateEventW, OpenEventW, SetEvent, WaitForSingleObject, EVENT_MODIFY_STATE,
    };
    use crate::AppState;

    const EVENT_NAME: &str = "Local\\StellaJot.ShowMainDock";

    fn wide(value: &str) -> Vec<u16> {
        OsStr::new(value)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    /// 第二实例启动时通知已有实例展开并聚焦主面板。
    pub fn signal_existing_instance() {
        let name = wide(EVENT_NAME);
        unsafe {
            let handle = OpenEventW(EVENT_MODIFY_STATE, 0, name.as_ptr());
            if !handle.is_null() {
                let _ = SetEvent(handle);
                CloseHandle(handle);
            }
        }
    }

    /// 第一实例监听二次启动信号；再次点击程序图标即展开已有窗口，不新增托盘图标。
    pub fn spawn_listener(app: AppHandle) {
        let name = wide(EVENT_NAME);
        let handle: HANDLE = unsafe { CreateEventW(std::ptr::null(), 0, 0, name.as_ptr()) };
        if handle.is_null() {
            return;
        }
        let raw_handle = handle as usize;
        let _ = std::thread::Builder::new()
            .name("stellajot-single-instance".to_string())
            .spawn(move || {
                let event_handle = raw_handle as HANDLE;
                loop {
                    let wait = unsafe { WaitForSingleObject(event_handle, 500) };
                    if wait == WAIT_OBJECT_0 {
                        let _ = crate::window::show_main_dock(&app);
                    } else if wait != WAIT_TIMEOUT {
                        break;
                    }
                    let shutdown = app
                        .try_state::<Arc<AppState>>()
                        .map(|state| state.shutdown.load(std::sync::atomic::Ordering::SeqCst))
                        .unwrap_or(true);
                    if shutdown {
                        break;
                    }
                }
                unsafe {
                    CloseHandle(event_handle);
                }
            });
    }
}

#[cfg(not(windows))]
mod single_instance {
    use tauri::AppHandle;
    pub fn signal_existing_instance() {}
    pub fn spawn_listener(_app: AppHandle) {}
}

pub fn run() {
    tauri::Builder::default()
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() != tauri_plugin_global_shortcut::ShortcutState::Pressed {
                        return;
                    }
                    if let Some(state) = app.try_state::<Arc<AppState>>() {
                        if state.shortcut_recording.load(Ordering::SeqCst) {
                            return;
                        }
                        let active = state
                            .shortcut_active_accel
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner())
                            .clone();
                        let Some(expected) = active else {
                            return;
                        };
                        let expected_parsed: std::result::Result<
                            tauri_plugin_global_shortcut::Shortcut,
                            _,
                        > = expected.parse();
                        if let Ok(expected_sc) = expected_parsed {
                            if expected_sc != *shortcut {
                                return;
                            }
                        }
                    }
                    let handle = app.clone();
                    tauri::async_runtime::spawn_blocking(move || window::toggle_quick_bar(&handle));
                })
                .build(),
        )
        .setup(|app| {
            let handle = app.handle().clone();
            let data_dir = resolve_data_dir(&handle)?;
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                std::fs::create_dir_all(&data_dir)?;
                let lock=std::fs::OpenOptions::new().create(true).truncate(false).write(true)
                    .share_mode(0).open(data_dir.join(".instance-lock"));
                match lock {
                    Ok(file) => {
                        app.manage(InstanceLock::new(file));
                    }
                    Err(e) if e.raw_os_error()==Some(32)=>{
                        single_instance::signal_existing_instance();
                        app.handle().exit(0);
                        return Ok(())
                    }
                    Err(e)=>return Err(e.into()),
                }
            }
            // P2 §3.4：Windows 原地恢复交接——在打开数据库句柄前完成原子替换与原库快照保全。
            match Database::apply_pending_restore_if_present(&data_dir) {
                Ok(Some(report)) => {
                    eprintln!(
                        "[StellaJot] 已完成启动前原地恢复：from={} snapshot={}",
                        report.restored_from, report.snapshot_dir
                    );
                }
                Ok(None) => {}
                Err(error) => {
                    eprintln!("[StellaJot] 启动前原地恢复未执行（原数据已保留）：{error}");
                }
            }
            packs::cleanup_pack_tmp(&data_dir);
            let (exe, models) = resolve_ocr_paths(&handle);
            let res_dir = handle.path().resource_dir().ok();
            let bundled_memory_pack = memory::pack::resolve_bundled_pack_dir(res_dir.as_deref());
            let bundled_voice_pack = voice::resolve_bundled_voice_pack_dir(res_dir.as_deref());
            let state = Arc::new(AppState::initialize_with_packs(
                data_dir,
                exe,
                models,
                bundled_memory_pack,
                bundled_voice_pack,
            )?);
            state
                .db
                .set_event_sink(Arc::new(TauriEventSink { app: handle.clone() }));
            app.manage(state.clone());

            // 单实例二次启动信号：再次打开程序时展开并聚焦已有主面板。
            single_instance::spawn_listener(handle.clone());
            // 登录启动（--autostart）静默显示右侧拉手；手动启动展开主面板。
            let launched_from_autostart = autostart::launched_from_autostart();
            if let Err(error) = window::setup_main_dock(&handle, launched_from_autostart) {
                eprintln!("[StellaJot] 主面板右侧停靠失败：{error}");
            }
            // 单一系统托盘图标：任何初始化失败只记录日志，不阻塞启动。
            if let Err(error) = window::setup_tray(&handle) {
                eprintln!("[StellaJot] 系统托盘初始化失败：{error}");
            }
            // 快捷窗和提醒窗首次唤醒时在后台创建，后续复用。
            // 启动先读取用户保存的热键偏好，未设置时使用 Alt+Space；冲突时不阻塞启动。
            let preferred_accel = state
                .db
                .get_setting_json("app.quick_bar_shortcut")
                .ok()
                .flatten()
                .and_then(|v| v.as_str().map(str::to_string))
                .filter(|v| !v.trim().is_empty())
                .unwrap_or_else(|| window::DEFAULT_QUICK_BAR_SHORTCUT.to_string());
            let shortcut_status =
                window::register_quick_bar_shortcut_for(&handle, &preferred_accel);
            if let Ok(mut guard) = state.shortcut_active_accel.lock() {
                *guard = if shortcut_status.registered {
                    Some(shortcut_status.accelerator.clone())
                } else {
                    None
                };
            }
            if let Ok(mut guard) = state.shortcut.lock() {
                *guard = shortcut_status;
            }
            // 多屏/DPI 变化后窗口恢复：按窗口状态或当前显示器限幅安全区域。
            let _ = window::restore_windows_to_primary(&handle);
            // A.1 提醒全链路：扫描入队 → 显示（不抢焦点）→ 可见回执后才记为已展示。
            // 运行时按最近到期时刻唤醒并保留 5 秒低频补查；锁屏隐藏正文，解锁/睡眠恢复后补查并合并错过提醒。
            {
                let reminder_state = state.clone();
                let reminder_handle = handle.clone();
                let reminder_rx = state
                    .reminder_rx
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .take();
                if let Some(reminder_rx) = reminder_rx {
                    if let Err(error) = std::thread::Builder::new()
                        .name("stellajot-reminders".to_string())
                        .spawn(move || {
                            let db = reminder_state.db.clone();
                            let mut awaiting_keys: Vec<String> = Vec::new();
                            let mut attempts: u32 = 0;
                            let mut last_attempt = std::time::Instant::now();
                            let mut was_locked = false;
                            let mut empty_hide_deadline: Option<std::time::Instant> = None;
                            loop {
                                if reminder_state.shutdown.load(Ordering::SeqCst) {
                                    break;
                                }
                                let now = util::now_ms();
                                if let Err(error) = scheduler::check_due_reminders(&db, now) {
                                    eprintln!("[StellaJot] 到期提醒扫描失败：{error}");
                                }
                                let locked = window::session_is_locked();
                                if locked {
                                    if !was_locked {
                                        lock_vault_and_cleanup(&reminder_handle, &reminder_state);
                                        let _ = window::hide_reminder_window(&reminder_handle);
                                        let _ = reminder_handle.emit("reminder:changed", ());
                                    }
                                    was_locked = true;
                                    awaiting_keys.clear();
                                    attempts = 0;
                                    empty_hide_deadline = None;
                                    let _ = reminder_rx.recv_timeout(Duration::from_millis(500));
                                    while reminder_rx.try_recv().is_ok() {}
                                    continue;
                                }
                                if was_locked {
                                    was_locked = false;
                                    let _ = reminder_handle.emit("reminder:changed", ());
                                }
                                match scheduler::pending_reminders(&db, now) {
                                    Ok(pending) if !pending.is_empty() => {
                                        empty_hide_deadline = None;
                                        let keys: Vec<String> = pending.iter().map(|view| view.key.clone()).collect();
                                        if awaiting_keys != keys {
                                            awaiting_keys = keys.clone();
                                            attempts = 0;
                                            last_attempt = std::time::Instant::now() - Duration::from_secs(10);
                                        }
                                        // 两种渠道均不可用时降低重试频率，新到期的提醒仍立即触发。
                                        if attempts > 3 && last_attempt.elapsed() >= Duration::from_secs(30) {
                                            attempts = 0;
                                        }
                                        let retry_due = attempts == 0
                                            || (attempts <= 3 && last_attempt.elapsed() >= Duration::from_millis(700));
                                        if retry_due {
                                            if attempts >= 3 {
                                                let result = scheduler::deliver_reminders_fallback(
                                                    &db, &keys, util::now_ms(), |count| {
                                                        let title = format!("星便签 · {count} 条提醒");
                                                        let body = if count > 1 {
                                                            format!("{count} 条提醒待处理，点开星便签查看")
                                                        } else {
                                                            "有一条提醒到期，点开星便签查看".to_string()
                                                        };
                                                        window::show_system_notification(&reminder_handle, &title, &body)
                                                    },
                                                );
                                                if matches!(result, Ok(true)) {
                                                    let _ = window::hide_reminder_window(&reminder_handle);
                                                    let _ = reminder_handle.emit("reminder:changed", ());
                                                    awaiting_keys.clear();
                                                    attempts = 0;
                                                } else {
                                                    if let Some(view) = pending.first() {
                                                        scheduler::record_reminder_diagnostic(
                                                            &db, "failure", &view.key, view.remind_at,
                                                            "fallback_failed", Some(if result.is_err() {
                                                                "FALLBACK_RECORD_FAILED"
                                                            } else { "NOTIFICATION_UNAVAILABLE" }),
                                                        );
                                                    }
                                                    attempts = 4;
                                                    last_attempt = std::time::Instant::now();
                                                }
                                            } else {
                                                attempts += 1;
                                                last_attempt = std::time::Instant::now();
                                                match window::show_reminder_window(
                                                    &reminder_handle,
                                                    window::reminder_window_expanded(),
                                                ) {
                                                    Ok(_) => {
                                                        if let Some(view) = pending.first() {
                                                            scheduler::record_reminder_diagnostic(
                                                                &db, "display", &view.key, view.remind_at,
                                                                "shown", None,
                                                            );
                                                        }
                                                        let _ = reminder_handle.emit("reminder:show", &pending);
                                                    }
                                                    Err(error) => {
                                                        if let Some(view) = pending.first() {
                                                            scheduler::record_reminder_diagnostic(
                                                                &db, "failure", &view.key, view.remind_at,
                                                                "show_failed", Some("WINDOW_CREATE_FAILED"),
                                                            );
                                                        }
                                                        eprintln!("[StellaJot] 显示提醒窗失败（将短暂重试）：{error}");
                                                    }
                                                }
                                            }
                                        }
                                    }
                                    Ok(_) => {
                                        awaiting_keys.clear();
                                        attempts = 0;
                                        if let Ok(unhandled) = scheduler::unhandled_reminders(&db, now) {
                                            if unhandled.is_empty() {
                                                // 完成提醒时前端需播放划线/向右擦除离场动画（约 0.8s）；
                                                // 给前端留出收尾时间，再由 safety deadline 兜底隐藏僵尸窗口。
                                                if window::reminder_window_visible(&reminder_handle) {
                                                    let deadline = *empty_hide_deadline.get_or_insert_with(|| {
                                                        std::time::Instant::now() + Duration::from_millis(1500)
                                                    });
                                                    if std::time::Instant::now() >= deadline {
                                                        let _ = window::hide_reminder_window(&reminder_handle);
                                                        empty_hide_deadline = None;
                                                    }
                                                } else {
                                                    empty_hide_deadline = None;
                                                }
                                            } else {
                                                empty_hide_deadline = None;
                                            }
                                        }
                                    }
                                    Err(error) => {
                                        eprintln!("[StellaJot] 读取待展示提醒失败：{error}");
                                    }
                                }
                                let wait_ms = if attempts > 3 {
                                    1000
                                } else if empty_hide_deadline.is_some() {
                                    150
                                } else if !awaiting_keys.is_empty() {
                                    120
                                } else {
                                    let current = util::now_ms();
                                    scheduler::next_reminder_due_ms(&db)
                                        .ok()
                                        .flatten()
                                        .map(|due| (due - current).clamp(60, 5000) as u64)
                                        .unwrap_or(5000)
                                };
                                let _ = reminder_rx.recv_timeout(Duration::from_millis(wait_ms));
                                while reminder_rx.try_recv().is_ok() {}
                            }
                        })
                    {
                        eprintln!("[StellaJot] 启动提醒调度线程失败：{error}");
                    }
                }
            }
            // 自适应空闲收边与可见性自愈线程：
            // 焦点交接期间 50ms 快速复核；已收边且无交互时降频至 250ms（减少 5 倍后台唤醒），每 ~1s 检查可见性与私密超时。
            {
                let idle_handle = handle.clone();
                if let Err(error) = std::thread::Builder::new()
                    .name("stellajot-dock-idle".to_string())
                    .spawn(move || {
                        let mut elapsed_auto_ms: u64 = 0;
                        let mut elapsed_slow_ms: u64 = 0;
                        loop {
                            let shutdown = idle_handle
                                .try_state::<Arc<AppState>>()
                                .map(|state| state.shutdown.load(Ordering::SeqCst))
                                .unwrap_or(true);
                            if shutdown {
                                break;
                            }
                            let fast = window::dock_needs_fast_poll();
                            let collapsed = window::dock_is_collapsed_flag();
                            let step_ms: u64 = if fast {
                                50
                            } else if collapsed {
                                250
                            } else {
                                50
                            };
                            if fast || elapsed_auto_ms >= 250 {
                                elapsed_auto_ms = 0;
                                let _ = window::maybe_auto_collapse_dock(&idle_handle);
                            }
                            if elapsed_slow_ms >= 1000 {
                                elapsed_slow_ms = 0;
                                let _ = window::ensure_windows_visible(&idle_handle);
                                if let Some(state) = idle_handle.try_state::<Arc<AppState>>() {
                                    if state.vault.check_idle_timeout() {
                                        state.voice.abort_if_private();
                                        window::close_vault_image_preview_window(&idle_handle);
                                        let _ = idle_handle.emit("vault:locked", ());
                                    }
                                }
                            }
                            std::thread::sleep(Duration::from_millis(step_ms));
                            elapsed_auto_ms = elapsed_auto_ms.saturating_add(step_ms);
                            elapsed_slow_ms = elapsed_slow_ms.saturating_add(step_ms);
                        }
                    })
                {
                    eprintln!("[StellaJot] 启动空闲收边线程失败：{error}");
                }
            }
            // v0.2.1 §3.1：单一轻量外部 DB 内容修订观察线程。
            // MCP 启用时每 500ms 轻读 internal.mcp_content_revision；MCP 关闭时降频为 5s 低功耗检测。
            {
                let watch_handle = handle.clone();
                let watch_state = state.clone();
                if let Err(error) = std::thread::Builder::new()
                    .name("stellajot-external-db-watch".to_string())
                    .spawn(move || {
                        let mut last_seen = watch_state.db.get_external_content_revision().ok();
                        let mut mcp_enabled_cached = watch_state
                            .db
                            .get_setting_json("mcp.enabled")
                            .ok()
                            .flatten()
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        let mut last_policy_check = std::time::Instant::now();
                        loop {
                            let sleep_ms = if mcp_enabled_cached { 500 } else { 5000 };
                            std::thread::sleep(Duration::from_millis(sleep_ms));
                            if watch_state.shutdown.load(Ordering::SeqCst) {
                                break;
                            }
                            if !mcp_enabled_cached || last_policy_check.elapsed() >= Duration::from_secs(5) {
                                mcp_enabled_cached = watch_state
                                    .db
                                    .get_setting_json("mcp.enabled")
                                    .ok()
                                    .flatten()
                                    .and_then(|v| v.as_bool())
                                    .unwrap_or(false);
                                last_policy_check = std::time::Instant::now();
                            }
                            match watch_state.db.get_external_content_revision() {
                                Ok(current) => {
                                    let changed = match last_seen.as_ref() {
                                        None => true,
                                        Some(prev) => {
                                            prev.db_generation != current.db_generation
                                                || prev.revision != current.revision
                                        }
                                    };
                                    if changed {
                                        last_seen = Some(current.clone());
                                        let _ = watch_handle.emit("external:db-changed", &current);
                                        let _ = watch_state.reminder_kick.try_send(());
                                    }
                                }
                                Err(_) => {
                                    // 读取失败保留旧基线，下轮重试
                                }
                            }
                        }
                    })
                {
                    eprintln!("[StellaJot] 启动外部内容修订观察线程失败：{error}");
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            window::handle_window_event(window, event);
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_bootstrap,
            commands::export_today,
            commands::export_day,
            commands::list_day_notes,
            commands::ocr_scratch,
            commands::capture_region,
            commands::dock_move_handle,
            commands::dock_cancel_handle_move,
            commands::dock_defer_begin,
            commands::dock_defer_end,
            commands::dock_collapse_ack,
            commands::quick_bar_collapse_ack,
            commands::data_location,
            commands::get_settings,
            commands::set_setting,
            commands::reconcile_on_startup,
            commands::create_note,
            commands::get_note,
            commands::list_notes,
            commands::update_note,
            commands::delete_note,
            commands::create_item,
            commands::get_item,
            commands::list_items,
            commands::update_item,
            commands::complete_item,
            commands::defer_item,
            commands::delete_item,
            commands::query_today_view,
            commands::save_draft,
            commands::get_draft,
            commands::delete_draft,
            commands::commit_draft_to_note,
            commands::add_attachment,
            commands::list_attachments,
            commands::update_ocr_text,
            commands::trigger_ocr,
            commands::run_ocr_jobs,
            commands::ocr_health,
            commands::ocr_unload,
            commands::search,
            commands::rebuild_search_index,
            commands::get_batch_for_operation,
            commands::undo_batch,
            commands::list_trash,
            commands::list_trash_page,
            commands::preview_purge_trash,
            commands::restore_from_trash,
            commands::purge_trash,
            commands::create_backup,
            commands::export_markdown,
            commands::parse_time,
            commands::add_attachment_bytes,
            commands::read_attachment_preview,
            commands::list_backups,
            commands::save_window_state,
            commands::get_window_state,
            commands::list_window_states,
            commands::toggle_quick_bar,
            commands::hide_quick_bar,
            commands::open_note_window,
            commands::ack_note_handoff,
            commands::open_attachment_preview_window,
            commands::set_window_always_on_top,
            commands::get_shortcut_status,
            // WP-05 收尾：提醒处置/检查与快捷浮窗自适应高度
            commands::snooze_reminder,
            commands::check_due_reminders,
            commands::resize_quick_bar,
            // WP-06：主面板右侧停靠/缩边/隐藏到托盘
            commands::hide_main_dock,
            commands::dock_collapse_right,
            commands::dock_expand_right,
            commands::toggle_dock_collapsed,
            commands::dock_toggle_wide,
            commands::get_dock_collapsed,
            // v1.3 阶段 A：草稿列表、编辑草稿原子提交、单附件删除、空闲守卫、登录启动、浮窗变换
            commands::list_drafts,
            commands::commit_draft_to_note_update,
            commands::delete_attachment,
            commands::dock_report_activity,
            commands::get_autostart_status,
            commands::set_autostart,
            commands::quick_bar_transform_start,
            commands::set_quick_bar_auto_height,
            // A.1：版本、提醒独立小窗全链路、短音效与推荐宽度恢复
            commands::get_app_version,
            commands::reminder_pending,
            commands::reminder_active,
            commands::reminder_unhandled,
            commands::reminder_ack_display,
            commands::reminder_resolve,
            commands::reminder_locate,
            commands::reminder_hide,
            commands::reminder_set_expanded,
            commands::play_reminder_sound,
            commands::play_completion_sound,
            commands::reset_dock_handle_position,
            // 第二阶段：可选本地记忆增强与混合检索
            commands::get_memory_status,
            commands::set_memory_enabled,
            commands::import_memory_pack,
            commands::download_memory_pack,
            commands::uninstall_memory_pack,
            commands::rebuild_memory_index,
            commands::unload_memory_model,
            // 第三阶段：自然关联（查看回捞 / 停笔轻提示 / 本地主题聚类与事项时间线）
            commands::get_related_records,
            commands::get_input_related_hints,
            commands::dismiss_related_record,
            commands::restore_related_record,
            commands::list_memory_clusters,
            commands::update_memory_cluster,
            // 第四阶段：本地 MCP 外部接入（桌面端策略、客户端授权、写入提案审批与审计）
            commands::get_mcp_status,
            commands::set_mcp_policy,
            commands::create_mcp_client,
            commands::revoke_mcp_client,
            commands::restore_mcp_client,
            commands::update_mcp_client,
            commands::delete_mcp_client,
            commands::get_external_content_revision,
            commands::list_mcp_write_requests,
            commands::approve_mcp_write_request,
            commands::reject_mcp_write_request,
            commands::undo_mcp_write_request,
            commands::list_mcp_audit_log,
            // v0.2 P2：截图标注与遮挡保护、单文件 ZIP 备份与原地换机恢复、原生文件选择与剪贴板
            commands::save_attachment_annotation,
            commands::clear_attachment_annotation,
            commands::set_attachment_ocr_external_blocked,
            commands::copy_image_to_clipboard,
            commands::inspect_backup,
            commands::stage_in_place_restore,
            commands::pick_backup_path,
            commands::pick_directory,
            commands::open_in_explorer,
            // v0.2 P4：独立加密私密空间
            commands::vault_status,
            commands::vault_init,
            commands::vault_unlock,
            commands::vault_lock,
            commands::vault_change_passphrase,
            commands::vault_regenerate_recovery_key,
            commands::vault_set_idle_timeout,
            commands::vault_reset_and_wipe,
            commands::vault_list_notes,
            commands::vault_create_note,
            commands::vault_quick_create_note,
            commands::vault_update_note,
            commands::vault_delete_note,
            commands::vault_restore_note,
            commands::vault_purge_trash,
            commands::vault_save_draft,
            commands::vault_get_draft,
            commands::vault_delete_draft,
            commands::vault_add_attachment_bytes,
            commands::vault_read_attachment_preview,
            commands::vault_open_image_preview,
            commands::vault_save_attachment_annotation,
            commands::vault_clear_attachment_annotation,
            commands::vault_delete_attachment,
            // v0.2.2：GitHub Releases 便携版自动更新（检查/下载/取消/重启替换）
            commands::updater_get_status,
            commands::updater_check,
            commands::updater_download,
            commands::updater_cancel_download,
            commands::updater_apply_and_restart,
            // v0.3.0：自定义热键、周历/月历打点、安全外部链接、重复提醒系列操作、回收站单条清理、三边吸附
            commands::set_shortcut_recording,
            commands::set_quick_bar_shortcut,
            commands::list_marked_days,
            commands::open_external_url,
            commands::skip_recurring_occurrence,
            commands::stop_recurring_series,
            commands::preview_recurring_series,
            commands::delete_recurring_item,
            commands::purge_trash_entry,
            commands::get_dock_edge,
            // v0.4.0 / v0.4.4：便签与笔记融合（正式笔记库、标签管理、整理起草、来源关联与手动拖拽排序）
            commands::list_library_notes,
            commands::list_tags,
            commands::list_note_sources,
            commands::list_derived_notes,
            commands::draft_note_from_selection,
            commands::reorder_notes,
            commands::delete_tags,
            commands::rename_tag,
            // v0.5.0：本地语音输入、120 分钟长录音、128 MiB 音频导入与离线转文字
            commands::voice_get_status,
            commands::voice_start_recording,
            commands::voice_pause_recording,
            commands::voice_resume_recording,
            commands::voice_stop_recording,
            commands::voice_cancel_recording,
            commands::voice_start_test,
            commands::voice_stop_test,
            commands::voice_import_audio_file,
            commands::voice_transcribe_attachment,
            commands::voice_import_pack_dir,
            commands::voice_uninstall_pack,
            // v0.5.0：离线引擎包统一管理（OCR / BGE 记忆 / SenseVoice 语音，三源手动下载、进度、取消与选目录）
            commands::packs_get_status,
            commands::packs_download,
            commands::packs_cancel_download,
            commands::packs_select_dir,
            commands::packs_set_enabled,
            commands::packs_remove,
        ])
        .build(tauri::generate_context!())
        .expect("构建 StellaJot 失败")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(state) = app_handle.try_state::<Arc<AppState>>() {
                    state.shutdown.store(true, Ordering::SeqCst);
                    state.voice.cancel_recording();
                    state.vault.lock();
                    state.memory.shutdown();
                    state.ocr.shutdown();
                }
            }
        });
}

/// 供测试与诊断使用的轻量 API 错误构造器（避免测试重复依赖）。
pub fn not_found(message: impl Into<String>) -> ApiError {
    ApiError::not_found(message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ocr_candidates_cover_resource_and_exe_relative_layouts() {        let resource = Path::new("/res");
        let exe_dir = Path::new("/app");
        let cwd = Path::new("/work");
        let candidates = ocr_exe_candidates(Some(resource), Some(exe_dir), Some(cwd));
        let expected = [
            resource.join("ocr").join(sidecar_file_name()),
            resource.join("resources").join("ocr").join(sidecar_file_name()),
            exe_dir.join("ocr").join(sidecar_file_name()),
            exe_dir.join("resources").join("ocr").join(sidecar_file_name()),
            exe_dir
                .join("..")
                .join("..")
                .join("resources")
                .join("ocr")
                .join(sidecar_file_name()),
            cwd.join("resources").join("ocr").join(sidecar_file_name()),
            cwd.join("src-tauri")
                .join("resources")
                .join("ocr")
                .join(sidecar_file_name()),
            cwd.join("ocr-worker")
                .join("publish")
                .join("win-x64")
                .join(sidecar_file_name()),
        ];
        for path in expected {
            assert!(
                candidates.contains(&path),
                "候选路径应包含 {}：{:?}",
                path.display(),
                candidates
            );
        }
        // 资源目录布局必须排在最前：`$RESOURCE/ocr/` 与 `$RESOURCE/resources/ocr/`。
        assert_eq!(
            candidates[0],
            resource.join("ocr").join(sidecar_file_name())
        );
        assert_eq!(
            candidates[1],
            resource.join("resources").join("ocr").join(sidecar_file_name())
        );
    }

    #[test]
    fn build_version_follows_unified_tag_or_dev_rule() {
        let info = commands::get_app_version();
        let parts: Vec<&str> = info.base_version.split('.').collect();
        assert_eq!(parts.len(), 3, "基准版本必须为 X.Y.Z：{}", info.base_version);
        assert!(parts.iter().all(|p| p.parse::<u64>().is_ok()));
        assert!(info.commit_count >= 1);
        assert!(!info.commit.is_empty());
        let expected_dev = format!("{}-dev.{}", info.base_version, info.commit);
        assert!(
            info.version == info.base_version || info.version == expected_dev,
            "版本 {} 必须为正式版 {} 或开发版 {}",
            info.version,
            info.base_version,
            expected_dev
        );
        if info.dirty {
            assert_eq!(info.version, expected_dev);
            assert!(info.display.contains("开发版"));
        }
        assert!(info.display.contains(&info.base_version));
        assert!(info.display.contains(&info.commit));
    }
}
