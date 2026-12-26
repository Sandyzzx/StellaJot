pub mod chunking;
pub mod cluster;
pub mod embedder;
pub mod hybrid;
pub mod pack;
pub mod related;
pub mod tokenizer;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::error::{ApiError, Result};
use crate::memory::chunking::{
    chunk_text, mean_normalize_embeddings, CHUNK_STRATEGY_VERSION,
};
#[cfg(feature = "ort-backend")]
use crate::memory::embedder::OnnxBgeEmbedder;
use crate::memory::embedder::{TextEmbedder, BGE_DIM, BGE_MODEL_ID};
use crate::memory::hybrid::encode_embedding;
use crate::storage::{read_setting_bool, Database};
use crate::util::sha256_hex;

pub const MEMORY_ENABLED_KEY: &str = "memory.enabled";
pub const MEMORY_BUNDLED_AUTO_ENABLED_KEY: &str = "memory.bundled_auto_enabled";
pub const MEMORY_RECOMMEND_ENABLED_KEY: &str = "memory.recommend_enabled";
pub const MEMORY_INPUT_HINT_ENABLED_KEY: &str = "memory.input_hint_enabled";
pub const MEMORY_MODEL_ID_KEY: &str = "memory.model_id";
pub const IDLE_UNLOAD: Duration = Duration::from_secs(90);
const INDEX_BATCH_SIZE: i64 = 8;

/// 设置页/状态栏展示的本地记忆增强状态（camelCase 与前端 types.ts 对齐）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryStatus {
    pub installed: bool,
    pub enabled: bool,
    pub model_id: String,
    pub model_name: String,
    pub dim: usize,
    pub pack_dir: String,
    pub pack_bytes: u64,
    pub pack_source: Option<String>,
    pub installed_at: Option<i64>,
    pub indexed: i64,
    pub total: i64,
    pub pending: i64,
    pub indexing: bool,
    pub loaded: bool,
    /// `unavailable` | `disabled` | `indexing` | `pending` | `idle`
    pub state: String,
    pub last_error: Option<String>,
    pub ocr_busy: bool,
    /// 查看便签时是否自动展示相关记录与主题脉络（独立于主动语义检索）。
    pub recommend_enabled: bool,
    /// 停笔输入框下方轻提示试用开关（默认关闭，受 recommend_enabled 约束）。
    pub input_hint_enabled: bool,
}

/// 本地记忆增强服务：可选增强包管理、低优先级后台增量索引与查询向量编码。
pub struct MemoryService {
    data_dir: PathBuf,
    bundled_pack_dir: Option<PathBuf>,
    ocr_exe: Option<PathBuf>,
    ocr_busy: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
    embedder: Mutex<Option<Arc<dyn TextEmbedder>>>,
    override_embedder: Mutex<Option<Arc<dyn TextEmbedder>>>,
    wake_tx: SyncSender<()>,
    wake_rx: Mutex<Option<Receiver<()>>>,
    indexing: AtomicBool,
    active: AtomicBool,
    shutdown: AtomicBool,
    last_error: Mutex<Option<String>>,
    last_used: Mutex<Option<Instant>>,
}

impl MemoryService {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self::with_options(data_dir, None, None)
    }

    pub fn with_options(
        data_dir: impl Into<PathBuf>,
        ocr_exe: Option<PathBuf>,
        ocr_busy: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
    ) -> Self {
        Self::with_bundled_pack(data_dir, ocr_exe, ocr_busy, None)
    }

    pub fn with_bundled_pack(
        data_dir: impl Into<PathBuf>,
        ocr_exe: Option<PathBuf>,
        ocr_busy: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
        bundled_pack_dir: Option<PathBuf>,
    ) -> Self {
        let (wake_tx, wake_rx) = sync_channel::<()>(1);
        Self {
            data_dir: data_dir.into(),
            bundled_pack_dir,
            ocr_exe,
            ocr_busy,
            embedder: Mutex::new(None),
            override_embedder: Mutex::new(None),
            wake_tx,
            wake_rx: Mutex::new(Some(wake_rx)),
            indexing: AtomicBool::new(false),
            active: AtomicBool::new(false),
            shutdown: AtomicBool::new(false),
            last_error: Mutex::new(None),
            last_used: Mutex::new(None),
        }
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    /// 测试注入确定性语义映射器；传入 `None` 恢复使用真实增强包。
    pub fn set_embedder_for_testing(&self, embedder: Option<Arc<dyn TextEmbedder>>) {
        let mut guard = self
            .override_embedder
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = embedder;
    }

    fn has_override(&self) -> bool {
        self.override_embedder
            .lock()
            .map(|guard| guard.is_some())
            .unwrap_or(false)
    }

    fn pack_info(&self) -> Option<pack::PackInfo> {
        pack::read_pack_info_with_bundled(&self.data_dir, self.bundled_pack_dir.as_deref())
    }

    fn installed(&self) -> bool {
        self.has_override() || self.pack_info().is_some()
    }

    /// 随包内置模型首次启动时自动开启本地记忆增强；
    /// 一旦记录过自动开启标记，若用户后续手动关闭，后续启动将尊重用户选择不再重新打开。
    pub fn enable_bundled_default_if_needed(&self, db: &Database) -> Result<bool> {
        let Some(info) = self.pack_info() else {
            return Ok(false);
        };
        if info.meta.source != pack::PACK_SOURCE_BUNDLED {
            return Ok(false);
        }
        let already_initialized = db
            .get_setting_json(MEMORY_BUNDLED_AUTO_ENABLED_KEY)?
            .and_then(|value| value.as_bool())
            .unwrap_or(false);
        if already_initialized {
            return Ok(false);
        }
        let stamp = uuid::Uuid::new_v4();
        db.set_setting(
            &format!("memory-bundled-model-{stamp}"),
            MEMORY_MODEL_ID_KEY,
            &serde_json::to_string(&info.meta.model_id)?,
        )?;
        if !self.enabled_in_db(db)? {
            db.set_setting(
                &format!("memory-bundled-enable-{stamp}"),
                MEMORY_ENABLED_KEY,
                "true",
            )?;
        }
        db.set_setting(
            &format!("memory-bundled-init-{stamp}"),
            MEMORY_BUNDLED_AUTO_ENABLED_KEY,
            "true",
        )?;
        self.refresh_active(db)?;
        Ok(true)
    }

    /// 供自然关联引擎判断增强包是否可用（包括测试覆盖引擎）。
    pub(crate) fn pack_installed(&self) -> bool {
        self.installed()
    }

    fn enabled_in_db(&self, db: &Database) -> Result<bool> {
        db.with_conn(|conn| read_setting_bool(conn, MEMORY_ENABLED_KEY, false))
    }

    pub(crate) fn recommend_enabled(&self, db: &Database) -> Result<bool> {
        db.with_conn(|conn| read_setting_bool(conn, MEMORY_RECOMMEND_ENABLED_KEY, true))
    }

    pub(crate) fn input_hint_enabled(&self, db: &Database) -> Result<bool> {
        db.with_conn(|conn| read_setting_bool(conn, MEMORY_INPUT_HINT_ENABLED_KEY, false))
    }

    /// 当前有效模型的标识与维度：优先测试覆盖引擎，其次本地增强包，最后读取设置。
    pub(crate) fn model_identity(&self, db: &Database) -> Result<(String, usize)> {
        if let Some(embedder) = self
            .override_embedder
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
        {
            return Ok((embedder.model_id().to_string(), embedder.dim()));
        }
        if let Some(info) = self.pack_info() {
            return Ok((info.meta.model_id, info.meta.dim));
        }
        let model_id = db
            .get_setting_json(MEMORY_MODEL_ID_KEY)?
            .and_then(|value| value.as_str().map(str::to_string))
            .unwrap_or_else(|| BGE_MODEL_ID.to_string());
        Ok((model_id, BGE_DIM))
    }

    fn is_ocr_busy(&self) -> bool {
        self.ocr_busy.as_ref().map(|check| check()).unwrap_or(false)
    }

    fn set_last_error(&self, error: Option<String>) {
        if let Ok(mut guard) = self.last_error.lock() {
            *guard = error;
        }
    }

    fn touch_last_used(&self) {
        if let Ok(mut guard) = self.last_used.lock() {
            *guard = Some(Instant::now());
        }
    }

    /// 根据数据库设置与增强包安装状态刷新非阻塞唤醒缓存标记。
    pub fn refresh_active(&self, db: &Database) -> Result<()> {
        let enabled = self.enabled_in_db(db)?;
        self.active
            .store(enabled && self.installed(), Ordering::SeqCst);
        Ok(())
    }

    pub fn is_active(&self) -> bool {
        self.active.load(Ordering::SeqCst)
    }

    pub fn kick(&self) {
        let _ = self.wake_tx.try_send(());
    }

    /// 写事务 hook 调用：仅当已启用且增强包可用时非阻塞唤醒索引线程。
    pub fn wake_if_active(&self) {
        if self.active.load(Ordering::SeqCst) {
            let _ = self.wake_tx.try_send(());
        }
    }

    pub fn shutdown(&self) {
        self.shutdown.store(true, Ordering::SeqCst);
        self.kick();
    }

    /// 启动独立低优先级后台线程 `stellajot-memory-indexer`。
    pub fn spawn_indexer(self: &Arc<Self>, db: Arc<Database>) -> Result<()> {
        let rx = self
            .wake_rx
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        let Some(rx) = rx else {
            return Ok(());
        };
        let memory = self.clone();
        std::thread::Builder::new()
            .name("stellajot-memory-indexer".to_string())
            .spawn(move || memory.indexer_loop(db, rx))
            .map_err(|error| ApiError::internal(format!("启动本地记忆索引线程失败：{error}")))?;
        Ok(())
    }

    fn indexer_loop(self: Arc<Self>, db: Arc<Database>, rx: Receiver<()>) {
        'outer: loop {
            if self.shutdown.load(Ordering::SeqCst) {
                break;
            }
            match rx.recv_timeout(Duration::from_secs(10)) {
                Ok(()) => {
                    while rx.try_recv().is_ok() {}
                    self.unload_if_idle(IDLE_UNLOAD);
                }
                Err(RecvTimeoutError::Timeout) => {
                    self.unload_if_idle(IDLE_UNLOAD);
                    continue;
                }
                Err(RecvTimeoutError::Disconnected) => break,
            }
            loop {
                if self.shutdown.load(Ordering::SeqCst) {
                    break 'outer;
                }
                if !self.active.load(Ordering::SeqCst) {
                    break;
                }
                match self.enabled_in_db(&db) {
                    Ok(true) => {}
                    Ok(false) => {
                        self.active.store(false, Ordering::SeqCst);
                        break;
                    }
                    Err(_) => break,
                }
                if self.is_ocr_busy() {
                    // 让路给 OCR：等待短暂时间或新的唤醒信号后重试。
                    match rx.recv_timeout(Duration::from_millis(250)) {
                        Ok(()) => {
                            while rx.try_recv().is_ok() {}
                        }
                        Err(RecvTimeoutError::Timeout) => {}
                        Err(RecvTimeoutError::Disconnected) => break 'outer,
                    }
                    continue;
                }
                match self.run_pending_batch(&db, INDEX_BATCH_SIZE) {
                    Ok(0) => {
                        if self.is_ocr_busy() {
                            std::thread::sleep(Duration::from_millis(100));
                            continue;
                        }
                        break;
                    }
                    Ok(_) => {
                        // 批间短暂让出，避免抢占输入、截图与提醒。
                        std::thread::sleep(Duration::from_millis(15));
                    }
                    Err(_) => break,
                }
            }
        }
    }

    fn clear_loaded_embedder(&self) {
        let mut guard = self
            .embedder
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = None;
    }

    fn current_embedder(&self, _db: &Database) -> Result<Arc<dyn TextEmbedder>> {
        if let Some(embedder) = self
            .override_embedder
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
        {
            return Ok(embedder);
        }
        let info = self.pack_info().ok_or_else(|| {
            ApiError::new(
                "MEMORY_PACK_NOT_INSTALLED",
                "尚未安装本地记忆增强包（需要 model_quantized.onnx 与 vocab.txt）",
            )
        })?;
        let mut guard = self
            .embedder
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(existing) = guard.as_ref() {
            if existing.model_id() == info.meta.model_id {
                return Ok(existing.clone());
            }
        }
        #[cfg(feature = "ort-backend")]
        {
            let embedder = Arc::new(OnnxBgeEmbedder::with_ocr_exe(
                &info.model_path,
                &info.vocab_path,
                &info.meta.model_id,
                self.ocr_exe.clone(),
            )?);
            *guard = Some(embedder.clone());
            Ok(embedder)
        }
        #[cfg(not(feature = "ort-backend"))]
        {
            let _ = (&info, &mut guard);
            Err(ApiError::new(
                "MEMORY_RUNTIME_UNAVAILABLE",
                "当前平台未启用内置 ONNX Runtime，请通过宿主 MindSpore Lite 注入 TextEmbedder 或使用全文检索",
            ))
        }
    }

    /// 按当前记录版本与权限统计可检索文档与已索引向量数。
    fn index_counts(&self, db: &Database, model_id: &str, dim: usize) -> Result<(i64, i64)> {
        db.with_conn(|conn| {
            let visibility = "((d.source_kind='note' AND n.deleted_at IS NULL AND n.searchable=1)
                OR (d.source_kind='item' AND i.deleted_at IS NULL AND i.searchable=1)
                OR (d.source_kind='attachment' AND a.deleted_at IS NULL AND an.deleted_at IS NULL AND an.searchable=1))";
            let total: i64 = conn.query_row(
                &format!(
                    "SELECT COUNT(*) FROM search_docs d
                     LEFT JOIN notes n ON d.source_kind='note' AND n.id=d.source_id
                     LEFT JOIN items i ON d.source_kind='item' AND i.id=d.source_id
                     LEFT JOIN attachments a ON d.source_kind='attachment' AND a.id=d.source_id
                     LEFT JOIN notes an ON an.id=a.note_id
                     WHERE {visibility}"
                ),
                [],
                |row| row.get(0),
            )?;
            let indexed: i64 = conn.query_row(
                &format!(
                    "SELECT COUNT(*) FROM memory_vectors v
                     JOIN search_docs d ON d.source_kind=v.source_kind AND d.source_id=v.source_id
                     LEFT JOIN notes n ON v.source_kind='note' AND n.id=v.source_id
                     LEFT JOIN items i ON v.source_kind='item' AND i.id=v.source_id
                     LEFT JOIN attachments a ON v.source_kind='attachment' AND a.id=v.source_id
                     LEFT JOIN notes an ON an.id=a.note_id
                     WHERE v.model_id=?1 AND v.dim=?2
                       AND v.source_version=d.source_version
                       AND v.strategy_version=?3
                       AND {visibility}"
                ),
                params![model_id, dim as i64, CHUNK_STRATEGY_VERSION],
                |row| row.get(0),
            )?;
            Ok((total, indexed))
        })
    }

    pub fn status(&self, db: &Database) -> Result<MemoryStatus> {
        let enabled = self.enabled_in_db(db)?;
        let recommend_enabled = self.recommend_enabled(db)?;
        let input_hint_enabled = self.input_hint_enabled(db)?;
        let (model_id, dim) = self.model_identity(db)?;
        let info = self.pack_info();
        let override_embedder = self
            .override_embedder
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let installed = info.is_some() || override_embedder.is_some();
        let model_name = if override_embedder.is_some() {
            "MockSemanticEmbedder（测试）".to_string()
        } else {
            info.as_ref()
                .map(|pack| pack.meta.model_name.clone())
                .unwrap_or_else(|| pack::PACK_MODEL_NAME.to_string())
        };
        let (total, indexed) = self.index_counts(db, &model_id, dim)?;
        let pending = (total - indexed).max(0);
        let indexing = self.indexing.load(Ordering::SeqCst);
        let loaded = override_embedder
            .as_ref()
            .map(|embedder| embedder.is_loaded())
            .unwrap_or(false)
            || self
                .embedder
                .lock()
                .ok()
                .and_then(|guard| guard.as_ref().map(|embedder| embedder.is_loaded()))
                .unwrap_or(false);
        let state = if !installed {
            "unavailable"
        } else if !enabled {
            "disabled"
        } else if indexing {
            "indexing"
        } else if pending > 0 {
            "pending"
        } else {
            "idle"
        };
        Ok(MemoryStatus {
            installed,
            enabled,
            model_id,
            model_name,
            dim,
            pack_dir: info
                .as_ref()
                .map(|pack| pack.dir.to_string_lossy().to_string())
                .unwrap_or_else(|| pack::pack_root(&self.data_dir).to_string_lossy().to_string()),
            pack_bytes: info.as_ref().map(|pack| pack.meta.total_bytes).unwrap_or(0),
            pack_source: info.as_ref().map(|pack| pack.meta.source.clone()),
            installed_at: info.as_ref().map(|pack| pack.meta.installed_at),
            indexed,
            total,
            pending,
            indexing,
            loaded,
            state: state.to_string(),
            last_error: self
                .last_error
                .lock()
                .ok()
                .and_then(|guard| guard.clone()),
            ocr_busy: self.is_ocr_busy(),
            recommend_enabled,
            input_hint_enabled,
        })
    }

    pub fn set_enabled(&self, db: &Database, op_id: &str, enabled: bool) -> Result<MemoryStatus> {
        if enabled && !self.installed() {
            return Err(ApiError::validation(
                "请先下载或离线导入本地记忆增强包，再启用语义检索",
            ));
        }
        db.set_setting(
            op_id,
            MEMORY_ENABLED_KEY,
            if enabled { "true" } else { "false" },
        )?;
        self.refresh_active(db)?;
        if enabled {
            self.kick();
        } else {
            let _ = self.unload();
        }
        self.status(db)
    }

    fn apply_imported_pack(&self, db: &Database, meta: &pack::PackMeta) -> Result<MemoryStatus> {
        self.clear_loaded_embedder();
        {
            let mut guard = self
                .override_embedder
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *guard = None;
        }
        let stamp = uuid::Uuid::new_v4();
        db.set_setting(
            &format!("memory-import-{stamp}"),
            MEMORY_MODEL_ID_KEY,
            &serde_json::to_string(&meta.model_id)?,
        )?;
        db.set_setting(
            &format!("memory-enable-{stamp}"),
            MEMORY_ENABLED_KEY,
            "true",
        )?;
        self.set_last_error(None);
        self.refresh_active(db)?;
        self.kick();
        self.status(db)
    }

    pub fn import_pack(&self, db: &Database, source_path: &str) -> Result<MemoryStatus> {
        let source_path = source_path.trim();
        if source_path.is_empty() {
            return Err(ApiError::validation("请填写本地模型目录或 model_quantized.onnx 路径"));
        }
        let meta = pack::import_pack(
            &self.data_dir,
            Path::new(source_path),
            self.ocr_exe.as_deref(),
        )?;
        self.apply_imported_pack(db, &meta)
    }

    pub fn download_pack(&self, db: &Database, mirror: Option<&str>) -> Result<MemoryStatus> {
        let meta = pack::download_pack(
            &self.data_dir,
            mirror.unwrap_or("hf-mirror"),
            self.ocr_exe.as_deref(),
        )?;
        self.apply_imported_pack(db, &meta)
    }

    pub fn uninstall_pack(&self, db: &Database, op_id: &str) -> Result<MemoryStatus> {
        // 先卸载 ONNX Session 与测试覆盖引擎，再关闭开关并移除模型文件。
        self.clear_loaded_embedder();
        {
            let mut guard = self
                .override_embedder
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *guard = None;
        }
        db.set_setting(op_id, MEMORY_ENABLED_KEY, "false")?;
        let has_override_dir = std::env::var("STELLAJOT_MEMORY_PACK_DIR")
            .ok()
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false);
        // 仅清理应用自管的 <data_dir>/memory-pack/ 目录，绝不删除外部 STELLAJOT_MEMORY_PACK_DIR 中的文件。
        if !has_override_dir {
            let pack_path = pack::default_pack_parent(&self.data_dir);
            if pack_path.exists() {
                std::fs::remove_dir_all(&pack_path)?;
            }
        }
        db.with_tx(|tx| {
            // 仅清理可重建向量；用户纠偏（memory_feedback）与主题覆盖（memory_topic_overrides）必须保留。
            tx.execute("DELETE FROM memory_vectors", [])?;
            tx.execute("DELETE FROM memory_vector_chunks", [])?;
            Ok(())
        })?;
        self.set_last_error(None);
        self.refresh_active(db)?;
        self.status(db)
    }

    pub fn rebuild_index(&self, db: &Database) -> Result<MemoryStatus> {
        db.with_tx(|tx| {
            // 重建向量索引不丢弃用户已忽略的关联与自定义主题名/隐藏选择。
            tx.execute("DELETE FROM memory_vectors", [])?;
            tx.execute("DELETE FROM memory_vector_chunks", [])?;
            Ok(())
        })?;
        self.set_last_error(None);
        self.refresh_active(db)?;
        if self.is_active() {
            self.kick();
        }
        self.status(db)
    }

    pub fn unload(&self) -> bool {
        let mut freed = false;
        if let Some(embedder) = self
            .override_embedder
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
        {
            freed |= embedder.unload();
        }
        if let Some(embedder) = self
            .embedder
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
        {
            freed |= embedder.unload();
        }
        if let Ok(mut guard) = self.last_used.lock() {
            *guard = None;
        }
        freed
    }

    pub fn unload_if_idle(&self, max_idle: Duration) -> bool {
        let idle = self
            .last_used
            .lock()
            .ok()
            .and_then(|guard| guard.map(|instant| instant.elapsed()))
            .map(|elapsed| elapsed >= max_idle)
            .unwrap_or(false);
        if idle {
            self.unload()
        } else {
            false
        }
    }

    /// 供搜索命令使用：仅当已启用且增强包可用时编码查询；任何失败返回 `None` 由调用方降级。
    pub fn embed_query_for_search(&self, db: &Database, query: &str) -> Option<(Vec<f32>, String)> {
        if query.trim().is_empty() || !self.enabled_in_db(db).ok()? || !self.installed() {
            return None;
        }
        let embedder = match self.current_embedder(db) {
            Ok(embedder) => embedder,
            Err(error) => {
                self.set_last_error(Some(error.message));
                return None;
            }
        };
        match embedder.embed_query(query) {
            Ok(vector) => {
                self.touch_last_used();
                Some((vector, embedder.model_id().to_string()))
            }
            Err(error) => {
                self.set_last_error(Some(error.message));
                None
            }
        }
    }

    /// 增量索引一批待处理记录（最多 `limit` 条），每批之间由后台线程短暂让出。
    pub fn run_pending_batch(&self, db: &Database, limit: i64) -> Result<usize> {
        self.indexing.store(true, Ordering::SeqCst);
        let result = self.run_pending_batch_inner(db, limit);
        self.indexing.store(false, Ordering::SeqCst);
        match &result {
            Ok(_) => self.set_last_error(None),
            Err(error) => self.set_last_error(Some(error.message.clone())),
        }
        result
    }

    fn run_pending_batch_inner(&self, db: &Database, limit: i64) -> Result<usize> {
        let limit = limit.clamp(1, 64) as usize;
        // 清理无对应当前版本投影的过期/孤立向量与段向量（可重建派生数据）。
        db.with_tx(|tx| {
            tx.execute(
                "DELETE FROM memory_vectors WHERE NOT EXISTS (
                   SELECT 1 FROM search_docs d
                   WHERE d.source_kind=memory_vectors.source_kind
                     AND d.source_id=memory_vectors.source_id
                     AND d.source_version=memory_vectors.source_version
                 )",
                [],
            )?;
            tx.execute(
                "DELETE FROM memory_vector_chunks WHERE NOT EXISTS (
                   SELECT 1 FROM search_docs d
                   WHERE d.source_kind=memory_vector_chunks.source_kind
                     AND d.source_id=memory_vector_chunks.source_id
                     AND d.source_version=memory_vector_chunks.source_version
                 )",
                [],
            )?;
            Ok(())
        })?;
        let mut processed = 0usize;
        while processed < limit {
            if self.shutdown.load(Ordering::SeqCst) {
                break;
            }
            if !self.enabled_in_db(db)? {
                self.active.store(false, Ordering::SeqCst);
                break;
            }
            if self.is_ocr_busy() {
                break;
            }
            // A wake-up with no pending documents should not allocate the tokenizer.
            let (model_id, dim) = self.model_identity(db)?;
            let pending: Vec<(String, String, String, String, i64)> = db.with_conn(|conn| {
                let mut stmt = conn.prepare(
                    "SELECT d.source_kind, d.source_id, d.normalized,
                            CASE d.source_kind
                              WHEN 'note' THEN CASE WHEN TRIM(n.title)='' THEN n.body ELSE n.title || char(10) || n.body END
                              WHEN 'item' THEN i.title
                              WHEN 'attachment' THEN COALESCE(a.ocr_edited, a.ocr_raw, '')
                              ELSE d.normalized
                            END AS raw_text,
                            d.source_version
                     FROM search_docs d
                     LEFT JOIN memory_vectors v
                       ON v.source_kind=d.source_kind AND v.source_id=d.source_id
                     LEFT JOIN notes n ON d.source_kind='note' AND n.id=d.source_id
                     LEFT JOIN items i ON d.source_kind='item' AND i.id=d.source_id
                     LEFT JOIN attachments a ON d.source_kind='attachment' AND a.id=d.source_id
                     LEFT JOIN notes an ON an.id=a.note_id
                     WHERE ((d.source_kind='note' AND n.deleted_at IS NULL AND n.searchable=1)
                         OR (d.source_kind='item' AND i.deleted_at IS NULL AND i.searchable=1)
                         OR (d.source_kind='attachment' AND a.deleted_at IS NULL AND an.deleted_at IS NULL AND an.searchable=1))
                       AND (v.source_id IS NULL OR v.source_version != d.source_version OR v.model_id != ?1 OR v.strategy_version != ?2)
                     ORDER BY d.id
                     LIMIT ?3",
                )?;
                let rows = stmt.query_map(
                    params![model_id, CHUNK_STRATEGY_VERSION, (limit - processed) as i64],
                    |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1)?,
                            row.get(2)?,
                            row.get::<_, Option<String>>(3)?.unwrap_or_default(),
                            row.get(4)?,
                        ))
                    },
                )?;
                Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
            })?;
            if pending.is_empty() {
                break;
            }
            let embedder = self.current_embedder(db)?;
            if embedder.model_id() != model_id || embedder.dim() != dim {
                break;
            }
            let mut progressed = false;
            for (kind, id, normalized, raw_text, version) in pending {
                if processed >= limit || self.shutdown.load(Ordering::SeqCst) {
                    break;
                }
                if !self.enabled_in_db(db)? {
                    self.active.store(false, Ordering::SeqCst);
                    break;
                }
                if self.is_ocr_busy() {
                    break;
                }
                let raw_for_chunks = if raw_text.trim().is_empty() {
                    normalized.as_str()
                } else {
                    raw_text.as_str()
                };
                let chunks = chunk_text(raw_for_chunks);
                let mut chunk_vectors: Vec<(i64, usize, usize, Vec<f32>)> =
                    Vec::with_capacity(chunks.len());
                let mut interrupted = false;
                if chunks.len() <= 1 {
                    let embedding = embedder.embed_passage(&normalized)?;
                    if embedding.len() != dim || embedding.iter().any(|value| !value.is_finite()) {
                        return Err(ApiError::new(
                            "MEMORY_MODEL_ERROR",
                            format!(
                                "向量维度或数值非法：期望 {dim} 维有限浮点，实际 {} 维",
                                embedding.len()
                            ),
                        ));
                    }
                    let (start_byte, end_byte) = chunks
                        .first()
                        .map(|c| (c.start_byte, c.end_byte))
                        .unwrap_or((0, raw_for_chunks.len()));
                    chunk_vectors.push((0, start_byte, end_byte, embedding));
                } else {
                    for chunk in &chunks {
                        if self.shutdown.load(Ordering::SeqCst)
                            || self.is_ocr_busy()
                            || !self.enabled_in_db(db)?
                        {
                            interrupted = true;
                            break;
                        }
                        let embedding = embedder.embed_passage(&chunk.text)?;
                        if embedding.len() != dim || embedding.iter().any(|value| !value.is_finite())
                        {
                            return Err(ApiError::new(
                                "MEMORY_MODEL_ERROR",
                                format!(
                                    "分段向量维度或数值非法：期望 {dim} 维有限浮点，实际 {} 维",
                                    embedding.len()
                                ),
                            ));
                        }
                        chunk_vectors.push((
                            chunk.chunk_index,
                            chunk.start_byte,
                            chunk.end_byte,
                            embedding,
                        ));
                    }
                }
                if interrupted || chunk_vectors.is_empty() {
                    break;
                }
                let raw_vecs: Vec<Vec<f32>> =
                    chunk_vectors.iter().map(|(_, _, _, v)| v.clone()).collect();
                let summary_embedding = if raw_vecs.len() == 1 {
                    raw_vecs[0].clone()
                } else {
                    mean_normalize_embeddings(&raw_vecs, dim).unwrap_or_else(|| raw_vecs[0].clone())
                };
                self.touch_last_used();
                let content_hash = sha256_hex(normalized.as_bytes());
                let summary_blob = encode_embedding(&summary_embedding);
                let now = crate::util::now_ms();
                let written = db.with_tx(|tx| {
                    let current: Option<(i64, String)> = tx
                        .query_row(
                            "SELECT source_version, normalized FROM search_docs
                             WHERE source_kind=?1 AND source_id=?2",
                            params![kind, id],
                            |row| Ok((row.get(0)?, row.get(1)?)),
                        )
                        .optional()?;
                    let Some((current_version, current_normalized)) = current else {
                        return Ok(false);
                    };
                    if current_version != version || current_normalized != normalized {
                        return Ok(false);
                    }
                    // 完整一代段向量全部就绪后，在同一事务内原子切换，避免半代残缺状态。
                    tx.execute(
                        "DELETE FROM memory_vector_chunks WHERE source_kind=?1 AND source_id=?2",
                        params![kind, id],
                    )?;
                    {
                        let mut insert_chunk = tx.prepare(
                            "INSERT INTO memory_vector_chunks(
                               source_kind,source_id,chunk_index,source_version,content_hash,
                               model_id,strategy_version,dim,start_byte,end_byte,embedding,updated_at
                             ) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
                        )?;
                        for (chunk_index, start_byte, end_byte, vec) in &chunk_vectors {
                            let blob = encode_embedding(vec);
                            insert_chunk.execute(params![
                                kind,
                                id,
                                chunk_index,
                                version,
                                content_hash,
                                model_id,
                                CHUNK_STRATEGY_VERSION,
                                dim as i64,
                                *start_byte as i64,
                                *end_byte as i64,
                                blob,
                                now
                            ])?;
                        }
                    }
                    tx.execute(
                        "INSERT INTO memory_vectors(source_kind,source_id,source_version,content_hash,model_id,dim,embedding,updated_at,strategy_version)
                         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)
                         ON CONFLICT(source_kind,source_id) DO UPDATE SET
                           source_version=excluded.source_version,
                           content_hash=excluded.content_hash,
                           model_id=excluded.model_id,
                           dim=excluded.dim,
                           embedding=excluded.embedding,
                           updated_at=excluded.updated_at,
                           strategy_version=excluded.strategy_version
                         WHERE memory_vectors.source_version <= excluded.source_version",
                        params![
                            kind,
                            id,
                            version,
                            content_hash,
                            model_id,
                            dim as i64,
                            summary_blob,
                            now,
                            CHUNK_STRATEGY_VERSION
                        ],
                    )?;
                    Ok(true)
                })?;
                if written {
                    processed += 1;
                    progressed = true;
                }
            }
            if !progressed {
                break;
            }
        }
        Ok(processed)
    }
}

impl Drop for MemoryService {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::SeqCst);
    }
}
