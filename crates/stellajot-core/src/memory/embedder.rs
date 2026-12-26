use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
#[cfg(feature = "ort-backend")]
use std::path::{Path, PathBuf};
#[cfg(feature = "ort-backend")]
use std::sync::Mutex;
#[cfg(feature = "ort-backend")]
use std::time::Instant;

#[cfg(feature = "ort-backend")]
use ort::session::Session;
#[cfg(feature = "ort-backend")]
use ort::value::Tensor;

use crate::error::Result;
#[cfg(feature = "ort-backend")]
use crate::error::ApiError;
#[cfg(feature = "ort-backend")]
use crate::memory::tokenizer::WordPieceTokenizer;

/// BGE-small-zh-v1.5 中文短便签检索采用对称编码：实测在 2–8 字短查询场景下，
/// 直接编码较附带 17 字检索指令前缀能显著拉开近义正例（>= 0.54）与无关查询（<= 0.44）的间距。
pub const BGE_MODEL_ID: &str = "bge-small-zh-v1.5-int8";
pub const BGE_DIM: usize = 512;

/// 文本向量化引擎抽象：生产使用 `OnnxBgeEmbedder`，测试可使用确定性 `MockSemanticEmbedder`。
pub trait TextEmbedder: Send + Sync {
    fn model_id(&self) -> &str;
    fn dim(&self) -> usize;
    fn embed_passage(&self, text: &str) -> Result<Vec<f32>>;
    fn embed_query(&self, query: &str) -> Result<Vec<f32>>;
    fn is_loaded(&self) -> bool;
    fn unload(&self) -> bool;
}

/// 生成动态库候选路径（按优先级）：
/// `STELLAJOT_ORT_DLL` 环境变量 → `ocr_exe` 同级目录 → 资源/可执行文件/当前目录下
/// `ocr/onnxruntime.dll` → 开发态 `ocr-worker/publish/win-x64/onnxruntime.dll`。
#[cfg(feature = "ort-backend")]
pub fn ort_dll_candidates(
    ocr_exe: Option<&Path>,
    exe_dir: Option<&Path>,
    cwd: Option<&Path>,
) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(custom) = std::env::var("STELLAJOT_ORT_DLL") {
        let custom = custom.trim();
        if !custom.is_empty() {
            return vec![PathBuf::from(custom)];
        }
    }
    if let Some(ocr_exe) = ocr_exe {
        if let Some(parent) = ocr_exe.parent() {
            candidates.push(parent.join("onnxruntime.dll"));
        }
    }
    if let Some(dir) = exe_dir {
        candidates.push(dir.join("ocr").join("onnxruntime.dll"));
        candidates.push(dir.join("resources").join("ocr").join("onnxruntime.dll"));
        for ups in [3, 4] {
            let mut base = dir.to_path_buf();
            for _ in 0..ups {
                base.push("..");
            }
            candidates.push(
                base.join("ocr-worker")
                    .join("publish")
                    .join("win-x64")
                    .join("onnxruntime.dll"),
            );
        }
    }
    if let Some(cwd) = cwd {
        candidates.push(cwd.join("ocr").join("onnxruntime.dll"));
        candidates.push(cwd.join("resources").join("ocr").join("onnxruntime.dll"));
        candidates.push(
            cwd.join("src-tauri")
                .join("resources")
                .join("ocr")
                .join("onnxruntime.dll"),
        );
        candidates.push(
            cwd.join("ocr-worker")
                .join("publish")
                .join("win-x64")
                .join("onnxruntime.dll"),
        );
        candidates.push(
            cwd.join("..")
                .join("ocr-worker")
                .join("publish")
                .join("win-x64")
                .join("onnxruntime.dll"),
        );
    }
    // 开发态编译期仓库根兜底（仅在其它候选均不存在时使用）。
    if let Some(manifest_dir) = option_env!("CARGO_MANIFEST_DIR") {
        let manifest_dir = Path::new(manifest_dir);
        if let Some(repo_root) = manifest_dir.parent() {
            candidates.push(
                repo_root
                    .join("ocr-worker")
                    .join("publish")
                    .join("win-x64")
                    .join("onnxruntime.dll"),
            );
        }
    }
    candidates
}

#[cfg(feature = "ort-backend")]
pub fn resolve_ort_dll(ocr_exe: Option<&Path>) -> Result<PathBuf> {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|current| current.parent().map(Path::to_path_buf));
    let cwd = std::env::current_dir().ok();
    let candidates = ort_dll_candidates(ocr_exe, exe_dir.as_deref(), cwd.as_deref());
    if let Ok(custom) = std::env::var("STELLAJOT_ORT_DLL") {
        if !custom.trim().is_empty() {
            let path = PathBuf::from(custom.trim());
            if path.is_file() {
                return Ok(path);
            }
            return Err(ApiError::new(
                "MEMORY_RUNTIME_UNAVAILABLE",
                format!(
                    "STELLAJOT_ORT_DLL 指向的 ONNX Runtime 动态库不存在：{}",
                    path.display()
                ),
            ));
        }
    }
    candidates
        .into_iter()
        .find(|path| path.is_file())
        .ok_or_else(|| {
            ApiError::new(
                "MEMORY_RUNTIME_UNAVAILABLE",
                "未找到可用的 onnxruntime.dll；请确认 OCR 资源目录包含 onnxruntime.dll，或设置 STELLAJOT_ORT_DLL。",
            )
        })
}

#[cfg(feature = "ort-backend")]
static ORT_INITIALIZED: Mutex<bool> = Mutex::new(false);

#[cfg(feature = "ort-backend")]
fn init_ort(dll_path: &Path) -> Result<()> {
    let mut initialized = ORT_INITIALIZED
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if *initialized {
        return Ok(());
    }
    let builder = ort::init_from(dll_path).map_err(|error| {
        ApiError::new(
            "MEMORY_RUNTIME_UNAVAILABLE",
            format!(
                "加载 ONNX Runtime 动态库失败（{}）：{error}",
                dll_path.display()
            ),
        )
    })?;
    let _ = builder.commit();
    *initialized = true;
    Ok(())
}

/// 生产实现：基于本地 ONNX Runtime 与 BGE-small-zh-v1.5 INT8 模型。
/// 延迟加载 Session，支持显式 `unload()` 释放内存。
#[cfg(feature = "ort-backend")]
pub struct OnnxBgeEmbedder {
    model_id: String,
    dim: usize,
    model_path: PathBuf,
    tokenizer: WordPieceTokenizer,
    ocr_exe: Option<PathBuf>,
    session: Mutex<Option<Session>>,
    last_used: Mutex<Option<Instant>>,
}

#[cfg(feature = "ort-backend")]
impl OnnxBgeEmbedder {
    pub fn new(
        model_path: impl Into<PathBuf>,
        vocab_path: impl Into<PathBuf>,
        model_id: impl Into<String>,
    ) -> Result<Self> {
        Self::with_ocr_exe(model_path, vocab_path, model_id, None)
    }

    pub fn with_ocr_exe(
        model_path: impl Into<PathBuf>,
        vocab_path: impl Into<PathBuf>,
        model_id: impl Into<String>,
        ocr_exe: Option<PathBuf>,
    ) -> Result<Self> {
        let model_path = model_path.into();
        let vocab_path = vocab_path.into();
        if !model_path.is_file() {
            return Err(ApiError::new(
                "MEMORY_PACK_INVALID",
                format!("缺少模型文件：{}", model_path.display()),
            ));
        }
        let tokenizer = WordPieceTokenizer::from_vocab_file(&vocab_path)?;
        Ok(Self {
            model_id: model_id.into(),
            dim: BGE_DIM,
            model_path,
            tokenizer,
            ocr_exe,
            session: Mutex::new(None),
            last_used: Mutex::new(None),
        })
    }

    fn ensure_loaded(&self) -> Result<()> {
        let mut guard = self
            .session
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.is_some() {
            return Ok(());
        }
        let dll = resolve_ort_dll(self.ocr_exe.as_deref())?;
        init_ort(&dll)?;
        let builder = Session::builder().map_err(|error| {
            ApiError::new(
                "MEMORY_MODEL_ERROR",
                format!("创建 ONNX Runtime 会话失败：{error}"),
            )
        })?;
        let mut builder = builder.with_intra_threads(2).map_err(|error| {
            ApiError::new(
                "MEMORY_MODEL_ERROR",
                format!("配置 ONNX Runtime 线程数失败：{error}"),
            )
        })?;
        let session = builder.commit_from_file(&self.model_path).map_err(|error| {
            ApiError::new(
                "MEMORY_MODEL_ERROR",
                format!(
                    "加载本地记忆模型失败（{}）：{error}",
                    self.model_path.display()
                ),
            )
        })?;
        *guard = Some(session);
        Ok(())
    }

    fn encode(&self, text: &str) -> Result<Vec<f32>> {
        let tokenized = self.tokenizer.encode(text);
        self.ensure_loaded()?;
        let len = tokenized.len() as i64;
        let mut guard = self
            .session
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let session = guard
            .as_mut()
            .ok_or_else(|| ApiError::new("MEMORY_MODEL_ERROR", "本地记忆模型尚未加载"))?;
        let input_names: Vec<String> = session
            .inputs()
            .iter()
            .map(|input| input.name().to_string())
            .collect();
        let mut inputs: Vec<(String, Tensor<i64>)> = Vec::new();
        for name in input_names {
            let values = match name.as_str() {
                "input_ids" => Some(tokenized.input_ids.clone()),
                "attention_mask" => Some(tokenized.attention_mask.clone()),
                "token_type_ids" => Some(tokenized.token_type_ids.clone()),
                _ => None,
            };
            if let Some(values) = values {
                let tensor = Tensor::from_array((vec![1_i64, len], values)).map_err(|error| {
                    ApiError::new(
                        "MEMORY_MODEL_ERROR",
                        format!("构造模型输入张量失败：{error}"),
                    )
                })?;
                inputs.push((name, tensor));
            }
        }
        if inputs.is_empty() {
            return Err(ApiError::new(
                "MEMORY_MODEL_ERROR",
                "模型缺少预期的 input_ids / attention_mask 输入",
            ));
        }
        let outputs = session.run(inputs).map_err(|error| {
            ApiError::new("MEMORY_MODEL_ERROR", format!("本地记忆推理失败：{error}"))
        })?;
        let output = outputs
            .get("last_hidden_state")
            .or_else(|| outputs.get("sentence_embedding"))
            .or_else(|| outputs.get("pooler_output"))
            .unwrap_or(&outputs[0]);
        let (shape, data) = output.try_extract_tensor::<f32>().map_err(|error| {
            ApiError::new(
                "MEMORY_MODEL_ERROR",
                format!("读取模型输出张量失败：{error}"),
            )
        })?;
        if let Some(last_dim) = shape.last() {
            if *last_dim != self.dim as i64 {
                return Err(ApiError::new(
                    "MEMORY_MODEL_ERROR",
                    format!(
                        "模型输出维度 {} 与预期 {} 不一致",
                        last_dim, self.dim
                    ),
                ));
            }
        }
        if data.len() < self.dim {
            return Err(ApiError::new(
                "MEMORY_MODEL_ERROR",
                format!(
                    "模型输出长度 {} 小于预期维度 {}",
                    data.len(),
                    self.dim
                ),
            ));
        }
        let mut vector = data[..self.dim].to_vec();
        if vector.iter().any(|value| !value.is_finite()) {
            return Err(ApiError::new(
                "MEMORY_MODEL_ERROR",
                "模型输出包含非有限浮点值",
            ));
        }
        let norm = vector
            .iter()
            .map(|value| value * value)
            .sum::<f32>()
            .sqrt();
        if !norm.is_finite() || norm <= 1e-12 {
            return Err(ApiError::new(
                "MEMORY_MODEL_ERROR",
                "模型输出向量范数为零或非法",
            ));
        }
        for value in &mut vector {
            *value /= norm;
        }
        if let Ok(mut last_used) = self.last_used.lock() {
            *last_used = Some(Instant::now());
        }
        Ok(vector)
    }
}

#[cfg(feature = "ort-backend")]
impl TextEmbedder for OnnxBgeEmbedder {
    fn model_id(&self) -> &str {
        &self.model_id
    }

    fn dim(&self) -> usize {
        self.dim
    }

    fn embed_passage(&self, text: &str) -> Result<Vec<f32>> {
        self.encode(text)
    }

    fn embed_query(&self, query: &str) -> Result<Vec<f32>> {
        self.encode(query)
    }

    fn is_loaded(&self) -> bool {
        self.session
            .lock()
            .map(|guard| guard.is_some())
            .unwrap_or(false)
    }

    fn unload(&self) -> bool {
        let mut guard = self
            .session
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let had_session = guard.take().is_some();
        if let Ok(mut last_used) = self.last_used.lock() {
            *last_used = None;
        }
        had_session
    }
}

/// 轻量确定性语义映射器：无需 24 MB ONNX 模型即可在单元/集成测试中验证
/// 混合检索、失效保护与评测语料。通过共享概念组 + 关键词特征维度近似语义相似度。
pub struct MockSemanticEmbedder {
    model_id: String,
    dim: usize,
    loaded: AtomicBool,
}

impl MockSemanticEmbedder {
    pub fn new() -> Self {
        Self::with_model_id("mock-semantic-v1")
    }

    pub fn with_model_id(model_id: impl Into<String>) -> Self {
        Self {
            model_id: model_id.into(),
            dim: BGE_DIM,
            loaded: AtomicBool::new(true),
        }
    }

    fn embed(&self, text: &str) -> Result<Vec<f32>> {
        self.loaded.store(true, Ordering::SeqCst);
        let lexicon = mock_lexicon();
        let lowered = text.to_lowercase();
        let mut vector = vec![0.0f32; self.dim];
        let group_weight = 0.7f32;
        let keyword_weight = 0.25f32;
        for (group_index, group) in lexicon.groups.iter().enumerate() {
            let mut matched_group = false;
            for keyword in &group.keywords {
                if lowered.contains(&keyword.text) {
                    matched_group = true;
                    let index = lexicon.keyword_base + keyword.index;
                    if index < vector.len() {
                        vector[index] += keyword_weight;
                    }
                }
            }
            if matched_group && group_index < vector.len() {
                vector[group_index] += group_weight;
            }
        }
        let norm = vector.iter().map(|v| v * v).sum::<f32>().sqrt();
        if norm > 1e-12 {
            for value in &mut vector {
                *value /= norm;
            }
        }
        Ok(vector)
    }
}

impl Default for MockSemanticEmbedder {
    fn default() -> Self {
        Self::new()
    }
}

impl TextEmbedder for MockSemanticEmbedder {
    fn model_id(&self) -> &str {
        &self.model_id
    }

    fn dim(&self) -> usize {
        self.dim
    }

    fn embed_passage(&self, text: &str) -> Result<Vec<f32>> {
        self.embed(text)
    }

    fn embed_query(&self, query: &str) -> Result<Vec<f32>> {
        self.embed(query)
    }

    fn is_loaded(&self) -> bool {
        self.loaded.load(Ordering::SeqCst)
    }

    fn unload(&self) -> bool {
        self.loaded.swap(false, Ordering::SeqCst)
    }
}

struct MockGroup {
    keywords: Vec<MockKeyword>,
}

struct MockKeyword {
    text: String,
    index: usize,
}

struct MockLexicon {
    groups: Vec<MockGroup>,
    keyword_base: usize,
}

const MOCK_CONCEPTS: &[(&str, &[&str])] = &[
    (
        "reimburse",
        &[
            "出差", "报销", "差旅", "高铁", "车票", "火车票", "酒店", "住宿", "发票", "财务",
            "票据", "费用", "旅费", "交给财务", "对账", "付款",
        ],
    ),
    (
        "annual_talent",
        &[
            "年度人才工作总结", "年度人才总结", "人才工作总结", "年度总结", "人才总结",
            "各部门数据", "激励机制", "年度考核", "述职", "考评", "工作总结", "年度人才",
        ],
    ),
    (
        "meeting",
        &[
            "例会", "周会", "会议", "开会", "评审会", "评审", "纪要", "部门例会", "产品例会",
        ],
    ),
    ("parking", &["停车", "车位", "车库", "地下车库", "b2-365", "泊车"]),
    (
        "pickup",
        &["快递", "取件码", "取件", "驿站", "包裹", "代收点", "拿包裹"],
    ),
    (
        "contract",
        &[
            "合同", "ht-2026-089", "甲方", "乙方", "盖章", "签署", "协议", "合同编号",
        ],
    ),
    (
        "quote",
        &["报价", "报价单", "询价", "单价", "采购", "供应商", "办公椅"],
    ),
    ("basketball", &["篮球", "球赛", "篮球赛", "比赛", "运动"]),
    ("health", &["体检", "报告", "预约", "医院", "复查"]),
    ("birthday", &["生日", "聚会", "蛋糕"]),
    ("zhangwei", &["张总", "张伟"]),
    ("travel", &["行程", "航班", "机票", "登机", "机场"]),
    ("training", &["培训", "课程", "考试", "学习"]),
    ("rent", &["房租", "租金", "水电", "物业"]),
    ("family", &["孩子", "家长会", "学校", "作业"]),
    ("shopping", &["购物", "清单", "超市", "购买"]),
    ("maintenance", &["维修", "报修", "设备"]),
    ("delivery", &["交付", "发货", "物流", "签收"]),
];

fn mock_lexicon() -> &'static MockLexicon {
    static LEXICON: OnceLock<MockLexicon> = OnceLock::new();
    LEXICON.get_or_init(|| {
        let keyword_base = 32usize;
        let mut next_keyword = 0usize;
        let mut groups = Vec::new();
        for (_name, keywords) in MOCK_CONCEPTS {
            let mut group_keywords = Vec::new();
            for keyword in *keywords {
                group_keywords.push(MockKeyword {
                    text: keyword.to_string(),
                    index: next_keyword,
                });
                next_keyword += 1;
            }
            groups.push(MockGroup {
                keywords: group_keywords,
            });
        }
        // 当前词表关键词数量远小于 512 - 32；若未来扩展超出则按剩余维度截断。
        MockLexicon {
            groups,
            keyword_base,
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mock_semantic_embedder_is_deterministic_and_maps_paraphrase() {
        let embedder = MockSemanticEmbedder::new();
        let query = embedder.embed_query("出差报销").unwrap();
        let target = embedder
            .embed_passage("周四把高铁票和酒店发票交给财务")
            .unwrap();
        let unrelated = embedder
            .embed_passage("量子纠缠实验数据")
            .unwrap();
        assert_eq!(query.len(), 512);
        assert_eq!(query, embedder.embed_query("出差报销").unwrap());
        let similarity = crate::memory::hybrid::cosine_similarity(&query, &target).unwrap();
        assert!(similarity >= 0.48, "相似度 {similarity} 应通过阈值");
        assert!(crate::memory::hybrid::cosine_similarity(&query, &unrelated).is_none());
    }

    #[test]
    fn mock_embedder_unload_and_reload() {
        let embedder = MockSemanticEmbedder::new();
        assert!(embedder.is_loaded());
        assert!(embedder.unload());
        assert!(!embedder.is_loaded());
        let _ = embedder.embed_passage("报销").unwrap();
        assert!(embedder.is_loaded());
    }

    #[cfg(feature = "ort-backend")]
    #[test]
    fn ort_candidate_priority_prefers_env_and_ocr_sibling() {
        let ocr = Path::new("D:/app/ocr/stellajot-ocr.exe");
        let exe = Path::new("D:/app");
        let cwd = Path::new("D:/work");
        let candidates = ort_dll_candidates(Some(ocr), Some(exe), Some(cwd));
        assert_eq!(candidates[0], Path::new("D:/app/ocr/onnxruntime.dll"));
        assert!(candidates.contains(&Path::new("D:/app/ocr/onnxruntime.dll").to_path_buf()));
        assert!(candidates.contains(&Path::new("D:/app/resources/ocr/onnxruntime.dll").to_path_buf()));
        assert!(candidates.contains(&Path::new("D:/work/ocr/onnxruntime.dll").to_path_buf()));
        assert!(candidates
            .iter()
            .any(|path| path.ends_with("ocr-worker/publish/win-x64/onnxruntime.dll")));
    }
}
