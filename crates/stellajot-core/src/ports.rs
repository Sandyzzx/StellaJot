//! 跨平台端口 Trait：隔离桌面壳（Tauri / Win32）与鸿蒙壳（Stage ArkTS / N-API）。

use crate::storage::models::DomainEvent;
pub use crate::storage::EventSink;

/// 宿主事件分发端口（桌面端转发至 Tauri Window，鸿蒙端转发至 ArkWeb / 万能卡片 / 实况窗）。
pub trait CoreEventSink: EventSink + Send + Sync {
    /// 可选：当附件进入 OCR 队列时通知宿主触发本机 OCR（桌面为 .NET sidecar，鸿蒙为 Core Vision Kit）。
    fn on_ocr_queued(&self) {}

    /// 可选：当待办或重复提醒变更时通知宿主重算系统代理提醒（桌面为调度线程，鸿蒙为 reminderAgentManager）。
    fn on_reminder_dirty(&self) {}

    /// 可选：当私密空间状态或私密附件变化时通知宿主同步隐私窗口/清屏。
    fn on_vault_signal(&self, _event: &str, _payload_json: &str) {}
}

/// 无操作事件接收器（用于单测或纯 CLI/离线环境）。
#[derive(Debug, Default)]
pub struct NoopCoreEventSink;

impl EventSink for NoopCoreEventSink {
    fn emit(&self, _event: DomainEvent) {}
}

impl CoreEventSink for NoopCoreEventSink {}

/// 宿主传入的运行时目录与平台标识。
#[derive(Debug, Clone)]
pub struct CoreRuntimeConfig {
    pub data_dir: std::path::PathBuf,
    pub cache_dir: Option<std::path::PathBuf>,
    pub bundled_memory_pack: Option<std::path::PathBuf>,
    pub platform_tag: String,
}

impl CoreRuntimeConfig {
    pub fn new(data_dir: impl Into<std::path::PathBuf>, platform_tag: impl Into<String>) -> Self {
        Self {
            data_dir: data_dir.into(),
            cache_dir: None,
            bundled_memory_pack: None,
            platform_tag: platform_tag.into(),
        }
    }
}
