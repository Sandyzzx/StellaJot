//! 跨平台领域上下文 `CoreContext`（零 Tauri / 零 Win32 依赖）。
//!
//! 供 HarmonyOS NEXT / 鸿蒙电脑 N-API（`crates/stellajot-ohos-napi`）与 CLI/测试宿主直接持有，
//! 统一封装 `Database`、`VaultService`、`MemoryService` 与宿主事件回传通道。

use std::path::Path;
use std::sync::{Arc, RwLock};

use crate::error::Result;
use crate::memory::MemoryService;
use crate::ports::{CoreEventSink, CoreRuntimeConfig, NoopCoreEventSink};
use crate::scheduler;
use crate::storage::Database;
use crate::vault::VaultService;

pub struct CoreContext {
    pub config: CoreRuntimeConfig,
    pub db: Arc<Database>,
    pub vault: Arc<VaultService>,
    pub memory: Arc<MemoryService>,
    sink: RwLock<Arc<dyn CoreEventSink>>,
}

impl CoreContext {
    pub fn open(config: CoreRuntimeConfig) -> Result<Self> {
        std::fs::create_dir_all(&config.data_dir)?;
        if let Some(cache) = &config.cache_dir {
            std::fs::create_dir_all(cache)?;
        }
        let db = Arc::new(Database::open(
            config.data_dir.join("stellajot.db"),
            &config.data_dir,
        )?);
        let _ = db.reconcile_on_startup()?;
        let _ = scheduler::purge_expired_trash_on_startup(&db);
        let vault = Arc::new(VaultService::new());
        let _ = vault.reconcile_pending_reset(&db);
        let memory = Arc::new(MemoryService::with_bundled_pack(
            config.data_dir.clone(),
            None,
            None,
            config.bundled_memory_pack.clone(),
        ));
        let sink: Arc<dyn CoreEventSink> = Arc::new(NoopCoreEventSink);
        Ok(Self {
            config,
            db,
            vault,
            memory,
            sink: RwLock::new(sink),
        })
    }

    pub fn set_event_sink(&self, sink: Arc<dyn CoreEventSink>) {
        let as_event_sink: Arc<dyn crate::ports::EventSink> = sink.clone();
        self.db.set_event_sink(as_event_sink);
        if let Ok(mut guard) = self.sink.write() {
            *guard = sink;
        }
    }

    pub fn sink(&self) -> Arc<dyn CoreEventSink> {
        self.sink
            .read()
            .map(|guard| guard.clone())
            .unwrap_or_else(|_| Arc::new(NoopCoreEventSink))
    }

    pub fn data_dir(&self) -> &Path {
        &self.config.data_dir
    }

    pub fn shutdown(&self) {
        self.vault.lock();
        self.memory.shutdown();
    }
}
