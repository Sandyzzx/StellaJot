//! HarmonyOS NEXT / 鸿蒙电脑 Rust 桥接层（`libstellajot_core.so`）。
//!
//! 提供：
//! 1. Rust 侧完整运行时单例 `OhosCoreRuntime`（直接驱动 `stellajot-core` 统一 JSON 分发、
//!    零 Base64 二进制媒体流、会话绑定私密令牌与领域事件回调）；
//! 2. 标准 C ABI 导出符号（`stellajot_ohos_init` / `stellajot_ohos_invoke` / `stellajot_ohos_lock_vault`
//!    / `stellajot_ohos_shutdown` / `stellajot_ohos_free_string`），可被 HarmonyOS NDK C++ N-API
//!    胶水层或 `ohos-rs` (`napi-ohos`) 无缝包装成 `libstellajot_core.so`。

use std::ffi::{CStr, CString};
use std::os::raw::c_char;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use serde_json::json;
use stellajot_core::context::CoreContext;
use stellajot_core::dispatch::dispatch_json;
use stellajot_core::error::{ApiError, Result};
use stellajot_core::ports::{CoreEventSink, CoreRuntimeConfig, EventSink};
use stellajot_core::storage::models::DomainEvent;

pub type EventCallback = Arc<dyn Fn(&str) + Send + Sync>;

struct BridgeEventSink {
    callback: RwLock<Option<EventCallback>>,
}

impl BridgeEventSink {
    fn new() -> Self {
        Self {
            callback: RwLock::new(None),
        }
    }

    fn set_callback(&self, cb: Option<EventCallback>) {
        if let Ok(mut guard) = self.callback.write() {
            *guard = cb;
        }
    }

    fn push_raw(&self, name: &str, payload: serde_json::Value) {
        if let Ok(guard) = self.callback.read() {
            if let Some(cb) = guard.as_ref() {
                let text = json!({ "name": name, "payload": payload }).to_string();
                cb(&text);
            }
        }
    }
}

impl EventSink for BridgeEventSink {
    fn emit(&self, event: DomainEvent) {
        let payload = serde_json::to_value(event.payload()).unwrap_or(serde_json::Value::Null);
        self.push_raw(event.name.event_name(), payload);
    }
}

impl CoreEventSink for BridgeEventSink {
    fn on_ocr_queued(&self) {
        self.push_raw("ocr:queued", serde_json::Value::Null);
    }

    fn on_reminder_dirty(&self) {
        self.push_raw("reminder:changed", serde_json::Value::Null);
    }

    fn on_vault_signal(&self, event: &str, payload_json: &str) {
        let payload = serde_json::from_str(payload_json).unwrap_or(serde_json::Value::Null);
        self.push_raw(event, payload);
    }
}

pub struct MediaBlob {
    pub mime_type: String,
    pub bytes: Vec<u8>,
}

pub struct OhosCoreRuntime {
    ctx: CoreContext,
    sink: Arc<BridgeEventSink>,
}

impl OhosCoreRuntime {
    pub fn open(files_dir: PathBuf, cache_dir: Option<PathBuf>, platform_tag: &str) -> Result<Self> {
        let mut cfg = CoreRuntimeConfig::new(files_dir, platform_tag);
        cfg.cache_dir = cache_dir;
        let ctx = CoreContext::open(cfg)?;
        let sink = Arc::new(BridgeEventSink::new());
        ctx.set_event_sink(sink.clone());
        Ok(Self { ctx, sink })
    }

    pub fn subscribe_events(&self, cb: EventCallback) {
        self.sink.set_callback(Some(cb));
    }

    pub fn invoke(&self, cmd: &str, args_json: &str) -> Result<String> {
        dispatch_json(&self.ctx, cmd, args_json)
    }

    pub fn issue_vault_media_token(&self) -> Result<String> {
        self.ctx
            .vault
            .current_session_token()
            .map(|token| token.to_string())
            .ok_or_else(|| ApiError::new("VAULT_LOCKED", "私密空间尚未解锁"))
    }

    pub fn read_media_blob(
        &self,
        scope: &str,
        attachment_id: &str,
        prefer_original: bool,
        session_token: &str,
    ) -> Result<MediaBlob> {
        match scope {
            "normal" => {
                let (mime_type, bytes) = self
                    .ctx
                    .db
                    .read_attachment_preview_bytes(attachment_id, prefer_original)?;
                Ok(MediaBlob { mime_type, bytes })
            }
            "vault" => {
                let expected = session_token
                    .trim()
                    .parse::<u64>()
                    .map_err(|_| ApiError::new("VAULT_LOCKED", "缺少有效的私密媒体令牌"))?;
                let (mime_type, bytes) = self.ctx.vault.read_attachment_bytes(
                    &self.ctx.db,
                    attachment_id,
                    prefer_original,
                    Some(expected),
                )?;
                Ok(MediaBlob { mime_type, bytes })
            }
            other => Err(ApiError::validation(format!("不支持的媒体域：{other}"))),
        }
    }

    pub fn lock_vault_immediate(&self) -> bool {
        let locked = self.ctx.vault.lock();
        if locked {
            self.sink
                .push_raw("vault:locked", json!({ "reason": "host_lifecycle" }));
        }
        locked
    }

    pub fn shutdown(&self) {
        self.ctx.shutdown();
        self.sink.set_callback(None);
    }
}

// ---------------------------------------------------------------- 全局单例 & C ABI（供 HarmonyOS N-API C++ 胶水直连）

static GLOBAL_RUNTIME: OnceLock<Mutex<Option<OhosCoreRuntime>>> = OnceLock::new();

fn global_slot() -> &'static Mutex<Option<OhosCoreRuntime>> {
    GLOBAL_RUNTIME.get_or_init(|| Mutex::new(None))
}

fn cstr_to_string(ptr: *const c_char) -> Option<String> {
    if ptr.is_null() {
        return None;
    }
    unsafe { CStr::from_ptr(ptr) }.to_str().ok().map(str::to_string)
}

fn into_c_string(text: String) -> *mut c_char {
    CString::new(text)
        .unwrap_or_else(|_| CString::new("{\"ok\":false,\"error\":{\"code\":\"INTERNAL_ERROR\",\"message\":\"NUL byte in payload\"}}").expect("valid fallback"))
        .into_raw()
}

/// 初始化全局鸿蒙核心运行时（返回 JSON `{ "ok": true }` 或 `{ "ok": false, "error": ... }`）。
#[no_mangle]
pub extern "C" fn stellajot_ohos_init(
    files_dir: *const c_char,
    cache_dir: *const c_char,
    platform_tag: *const c_char,
) -> *mut c_char {
    let Some(files) = cstr_to_string(files_dir) else {
        return into_c_string(
            json!({ "ok": false, "error": ApiError::validation("files_dir 不能为空") }).to_string(),
        );
    };
    let cache = cstr_to_string(cache_dir).filter(|s| !s.is_empty()).map(PathBuf::from);
    let tag = cstr_to_string(platform_tag).unwrap_or_else(|| "harmonyos-mobile".to_string());
    match OhosCoreRuntime::open(PathBuf::from(files), cache, &tag) {
        Ok(rt) => {
            if let Ok(mut guard) = global_slot().lock() {
                *guard = Some(rt);
            }
            into_c_string(json!({ "ok": true }).to_string())
        }
        Err(err) => into_c_string(json!({ "ok": false, "error": err }).to_string()),
    }
}

/// 执行统一 JSON 命令（返回 `{ "ok": true, "data": ... }` 或 `{ "ok": false, "error": ... }`）。
#[no_mangle]
pub extern "C" fn stellajot_ohos_invoke(
    cmd: *const c_char,
    args_json: *const c_char,
) -> *mut c_char {
    let Some(cmd_name) = cstr_to_string(cmd) else {
        return into_c_string(
            json!({ "ok": false, "error": ApiError::validation("cmd 不能为空") }).to_string(),
        );
    };
    let args = cstr_to_string(args_json).unwrap_or_else(|| "{}".to_string());
    let guard = match global_slot().lock() {
        Ok(g) => g,
        Err(_) => {
            return into_c_string(
                json!({ "ok": false, "error": ApiError::internal("运行时锁已损坏") }).to_string(),
            );
        }
    };
    let Some(rt) = guard.as_ref() else {
        return into_c_string(
            json!({ "ok": false, "error": ApiError::internal("核心尚未初始化") }).to_string(),
        );
    };
    match rt.invoke(&cmd_name, &args) {
        Ok(data_json) => into_c_string(format!(r#"{{"ok":true,"data":{data_json}}}"#)),
        Err(err) => into_c_string(json!({ "ok": false, "error": err }).to_string()),
    }
}

/// 立即锁定私密空间并清零会话密钥。
#[no_mangle]
pub extern "C" fn stellajot_ohos_lock_vault() -> bool {
    global_slot()
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|rt| rt.lock_vault_immediate()))
        .unwrap_or(false)
}

/// 关闭核心运行时并释放资源。
#[no_mangle]
pub extern "C" fn stellajot_ohos_shutdown() {
    if let Ok(mut guard) = global_slot().lock() {
        if let Some(rt) = guard.take() {
            rt.shutdown();
        }
    }
}

/// 释放由 `stellajot_ohos_*` 返回的 C 字符串内存。
#[no_mangle]
pub extern "C" fn stellajot_ohos_free_string(ptr: *mut c_char) {
    if !ptr.is_null() {
        unsafe {
            let _ = CString::from_raw(ptr);
        }
    }
}

/// 同步检查核心是否已初始化。
#[no_mangle]
pub extern "C" fn stellajot_ohos_is_initialized() -> bool {
    global_slot()
        .lock()
        .ok()
        .map(|guard| guard.is_some())
        .unwrap_or(false)
}

/// 签发当前已解锁私密会话绑定的短时媒体令牌（JSON `{ "ok": true, "data": "<token>" }`）。
#[no_mangle]
pub extern "C" fn stellajot_ohos_issue_vault_media_token() -> *mut c_char {
    let guard = match global_slot().lock() {
        Ok(g) => g,
        Err(_) => {
            return into_c_string(
                json!({ "ok": false, "error": ApiError::internal("运行时锁已损坏") }).to_string(),
            );
        }
    };
    let Some(rt) = guard.as_ref() else {
        return into_c_string(
            json!({ "ok": false, "error": ApiError::internal("核心尚未初始化") }).to_string(),
        );
    };
    match rt.issue_vault_media_token() {
        Ok(token) => into_c_string(json!({ "ok": true, "data": token }).to_string()),
        Err(err) => into_c_string(json!({ "ok": false, "error": err }).to_string()),
    }
}

/// 订阅 Rust 领域事件（C 回调，由 C++ N-API 层通过 napi_threadsafe_function 安全投递到 ArkTS 主线程）。
#[no_mangle]
pub extern "C" fn stellajot_ohos_subscribe_events(cb: Option<extern "C" fn(*const c_char)>) {
    if let Ok(guard) = global_slot().lock() {
        if let Some(rt) = guard.as_ref() {
            if let Some(func) = cb {
                rt.subscribe_events(Arc::new(move |event_json: &str| {
                    if let Ok(cstr) = CString::new(event_json) {
                        func(cstr.as_ptr());
                    }
                }));
            }
        }
    }
}

/// 零 Base64 二进制媒体流 FFI 结果结构体（由 `stellajot_ohos_free_media_blob` 释放）。
#[repr(C)]
pub struct OhosMediaBlobFfi {
    pub ok: bool,
    pub mime_type: *mut c_char,
    pub data: *mut u8,
    pub data_len: usize,
    pub data_cap: usize,
    pub error_json: *mut c_char,
}

/// 读取普通或已解密私密附件二进制字节流（零 Base64，直接供 C++ `napi_create_arraybuffer` 拷贝）。
#[no_mangle]
pub extern "C" fn stellajot_ohos_read_media_blob(
    scope: *const c_char,
    attachment_id: *const c_char,
    prefer_original: bool,
    session_token: *const c_char,
) -> *mut OhosMediaBlobFfi {
    let err_box = |err: ApiError| -> *mut OhosMediaBlobFfi {
        Box::into_raw(Box::new(OhosMediaBlobFfi {
            ok: false,
            mime_type: std::ptr::null_mut(),
            data: std::ptr::null_mut(),
            data_len: 0,
            data_cap: 0,
            error_json: into_c_string(json!(err).to_string()),
        }))
    };
    let Some(scope_s) = cstr_to_string(scope) else {
        return err_box(ApiError::validation("scope 不能为空"));
    };
    let Some(att_id) = cstr_to_string(attachment_id) else {
        return err_box(ApiError::validation("attachmentId 不能为空"));
    };
    let token_s = cstr_to_string(session_token).unwrap_or_default();
    let guard = match global_slot().lock() {
        Ok(g) => g,
        Err(_) => return err_box(ApiError::internal("运行时锁已损坏")),
    };
    let Some(rt) = guard.as_ref() else {
        return err_box(ApiError::internal("核心尚未初始化"));
    };
    match rt.read_media_blob(&scope_s, &att_id, prefer_original, &token_s) {
        Ok(blob) => {
            let mut bytes = blob.bytes;
            let data_ptr = bytes.as_mut_ptr();
            let data_len = bytes.len();
            let data_cap = bytes.capacity();
            std::mem::forget(bytes);
            Box::into_raw(Box::new(OhosMediaBlobFfi {
                ok: true,
                mime_type: into_c_string(blob.mime_type),
                data: data_ptr,
                data_len,
                data_cap,
                error_json: std::ptr::null_mut(),
            }))
        }
        Err(err) => err_box(err),
    }
}

/// 释放 `stellajot_ohos_read_media_blob` 分配的结构体与字节缓冲。
#[no_mangle]
pub extern "C" fn stellajot_ohos_free_media_blob(ptr: *mut OhosMediaBlobFfi) {
    if ptr.is_null() {
        return;
    }
    unsafe {
        let boxed = Box::from_raw(ptr);
        if !boxed.mime_type.is_null() {
            let _ = CString::from_raw(boxed.mime_type);
        }
        if !boxed.error_json.is_null() {
            let _ = CString::from_raw(boxed.error_json);
        }
        if !boxed.data.is_null() {
            let _ = Vec::from_raw_parts(boxed.data, boxed.data_len, boxed.data_cap);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use tempfile::tempdir;

    fn call(rt: &OhosCoreRuntime, cmd: &str, args: Value) -> Value {
        let out = rt.invoke(cmd, &args.to_string()).expect(cmd);
        serde_json::from_str(&out).expect("valid json response")
    }

    #[test]
    fn harmonyos_full_domain_and_audio_zip_roundtrip() {
        let dir_a = tempdir().unwrap();
        let rt = OhosCoreRuntime::open(
            dir_a.path().join("files"),
            Some(dir_a.path().join("cache")),
            "harmonyos-mobile",
        )
        .unwrap();

        // 1. 创建普通便签与重复待办，并校验中文时间解析
        let note = call(
            &rt,
            "create_note",
            json!({
                "operationId": "ohos-op-1",
                "input": { "title": "", "body": "下午三点提交鸿蒙架构评审", "day": "2026-12-27" }
            }),
        );
        let note_id = note["id"].as_str().unwrap().to_string();

        let parsed = call(
            &rt,
            "parse_time",
            json!({ "text": "明天下午三点开会", "referenceMs": 1_798_300_000_000_i64 }),
        );
        assert!(!parsed["candidates"].as_array().unwrap().is_empty());

        // 2. 添加 Schema v13 语音附件 + 写入离线转写文本 + 验证全文搜索可命中转写内容
        let wav_header = [
            b'R', b'I', b'F', b'F', 36, 0, 0, 0, b'W', b'A', b'V', b'E', b'f', b'm', b't', b' ',
            16, 0, 0, 0, 1, 0, 1, 0, 0x80, 0x3e, 0, 0, 0, 0x7d, 0, 0, 2, 0, 16, 0, b'd', b'a',
            b't', b'a', 0, 0, 0, 0,
        ];
        let b64_wav = stellajot_core::util::base64_encode(&wav_header);
        let audio_att = call(
            &rt,
            "add_attachment_bytes",
            json!({
                "operationId": "ohos-op-audio-1",
                "owner": { "noteId": note_id },
                "fileName": "voice_demo.wav",
                "base64Data": format!("data:audio/wav;base64,{b64_wav}")
            }),
        );
        assert_eq!(audio_att["mediaKind"].as_str(), Some("audio"));
        assert_eq!(audio_att["ocrStatus"].as_str(), Some("skipped"));
        let audio_id = audio_att["id"].as_str().unwrap().to_string();

        let updated_audio = call(
            &rt,
            "set_attachment_audio_meta",
            json!({
                "attachmentId": audio_id,
                "durationMs": 4200,
                "transcriptRaw": "记得明天给财务发差旅报销单"
            }),
        );
        assert_eq!(updated_audio["durationMs"].as_i64(), Some(4200));
        assert_eq!(updated_audio["ocrStatus"].as_str(), Some("done"));

        // 3. 零 Base64 二进制流读取（对应 ArkWeb WebSchemeHandler /__media/normal/<id>）
        let blob = rt.read_media_blob("normal", &audio_id, false, "").unwrap();
        assert_eq!(blob.mime_type, "audio/wav");
        assert_eq!(blob.bytes, wav_header);

        // 4. 全文搜索命中语音转写文本
        let search = call(
            &rt,
            "search",
            json!({ "query": { "text": "差旅报销单", "limit": 10 } }),
        );
        assert!(!search["hits"].as_array().unwrap().is_empty());

        // 5. 私密空间：初始化 -> 锁定 -> X25519 免解锁盲写（模拟小艺意图 / 1×1 卡片）-> 解锁可读 + 媒体令牌锁定即作废
        let _init = call(
            &rt,
            "vault_init",
            json!({ "passphrase": "HarmonyVault#2026", "idleTimeoutMin": 3 }),
        );
        // 写入一张加密图片用于测试会话令牌
        let tiny_png = [
            0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, b'I', b'H', b'D', b'R',
            0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0x90, 0x77, 0x53, 0xde,
        ];
        let b64_png = stellajot_core::util::base64_encode(&tiny_png);
        let p_note = call(
            &rt,
            "vault_create_note",
            json!({ "body": "私密原条", "color": "none" }),
        );
        let p_att = call(
            &rt,
            "vault_add_attachment_bytes",
            json!({
                "noteId": p_note["id"],
                "draftOwnerKey": null,
                "fileName": "secret.png",
                "base64Data": format!("data:image/png;base64,{b64_png}")
            }),
        );
        let p_att_id = p_att["id"].as_str().unwrap().to_string();
        let token = rt.issue_vault_media_token().unwrap();
        let vault_blob = rt
            .read_media_blob("vault", &p_att_id, false, &token)
            .unwrap();
        assert_eq!(vault_blob.mime_type, "image/png");
        assert_eq!(vault_blob.bytes, tiny_png);

        // 切后台立即锁定：旧媒体令牌瞬间失效
        assert!(rt.lock_vault_immediate());
        assert!(rt.read_media_blob("vault", &p_att_id, false, &token).is_err());

        // 锁定态免解锁盲写（小艺 QuickPrivateCaptureIntent / 快捷栏）
        let blind = call(
            &rt,
            "vault_quick_create_note",
            json!({ "body": "小艺私密盲写测试内容", "color": "coral", "attachments": null }),
        );
        assert!(blind["sealed"].as_bool().unwrap_or(false));

        // 6. 单文件 ZIP 备份 -> 跨机/跨端（Windows ↔ 鸿蒙）无损恢复，包含音频附件与私密盲写密文
        let backup_root = dir_a.path().join("backups");
        let backup = call(
            &rt,
            "create_backup",
            json!({ "backupRoot": backup_root.to_string_lossy() }),
        );
        let zip_path = backup["backupDir"].as_str().unwrap().to_string();

        let dir_b = tempdir().unwrap();
        let target_b = dir_b.path().join("restored_files");
        let _restore = call(
            &rt,
            "restore_backup",
            json!({
                "backupDir": zip_path,
                "targetDataDir": target_b.to_string_lossy()
            }),
        );

        let rt_b = OhosCoreRuntime::open(target_b, None, "windows").unwrap();
        let _unlocked = call(
            &rt_b,
            "vault_unlock",
            json!({ "secret": "HarmonyVault#2026", "useRecoveryKey": false }),
        );
        let restored_priv = call(
            &rt_b,
            "vault_list_notes",
            json!({ "query": null, "color": null, "includeTrash": false }),
        );
        let bodies: Vec<&str> = restored_priv
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|n| n["body"].as_str())
            .collect();
        assert!(bodies.contains(&"小艺私密盲写测试内容"));
        assert!(bodies.contains(&"私密原条"));
    }

    #[test]
    fn harmonyos_external_core_vision_ocr_queue_roundtrip() {
        let dir = tempdir().unwrap();
        let rt = OhosCoreRuntime::open(dir.path().join("files"), None, "harmonyos-mobile").unwrap();
        let note = call(
            &rt,
            "create_note",
            json!({ "operationId": "ocr-n1", "input": { "title": "", "body": "发票截图" } }),
        );
        let tiny_png = [
            0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, b'I', b'H', b'D', b'R',
            0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0x90, 0x77, 0x53, 0xde,
        ];
        let b64_png = stellajot_core::util::base64_encode(&tiny_png);
        let att = call(
            &rt,
            "add_attachment_bytes",
            json!({
                "operationId": "ocr-a1",
                "owner": { "noteId": note["id"] },
                "fileName": "receipt.png",
                "base64Data": format!("data:image/png;base64,{b64_png}")
            }),
        );
        assert_eq!(att["ocrStatus"].as_str(), Some("queued"));

        let claimed = call(&rt, "claim_queued_ocr_tasks", json!({ "maxJobs": 4 }));
        let arr = claimed.as_array().unwrap();
        assert_eq!(arr.len(), 1);
        assert_eq!(arr[0]["attachmentId"], att["id"]);

        let applied = call(
            &rt,
            "apply_external_ocr_result",
            json!({
                "attachmentId": arr[0]["attachmentId"],
                "baseVersion": arr[0]["version"],
                "rawText": "增值税电子普通发票 金额 368.00",
                "modelVersion": "harmonyos-core-vision-kit"
            }),
        );
        assert_eq!(applied["applied"].as_bool(), Some(true));

        let hits = call(
            &rt,
            "search",
            json!({ "query": { "text": "368.00", "limit": 5 } }),
        );
        assert!(!hits["hits"].as_array().unwrap().is_empty());
    }
}
