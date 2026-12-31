use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Instant;

use serde_json::Value;

use crate::error::{ApiError, Result};
use crate::ocr::client::{OcrCallError, OcrClient, OcrConfig, OcrHealth, OcrRequestOptions};
use crate::storage::models::{Job, OcrJobOutcome, OcrPayload};
use crate::storage::Database;

/// OCR 宿主服务：管理单个子进程客户端的生命周期，串行消费队列中的本机 OCR 作业，
/// 并在写回前由 `Database::apply_ocr_result` 复核附件版本、摘要、归属与删除状态。
pub struct OcrService {
    config: OcrConfig,
    // Client and last completed request share a lock so reclamation can't race inference.
    client: Mutex<Option<(OcrClient, Instant)>>,
    run_lock: Mutex<()>,
    busy: AtomicBool,
}

struct OcrBusyGuard<'a>(&'a AtomicBool);

impl Drop for OcrBusyGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

impl OcrService {
    pub fn new(config: OcrConfig) -> Self {
        Self {
            config,
            client: Mutex::new(None),
            run_lock: Mutex::new(()),
            busy: AtomicBool::new(false),
        }
    }

    /// 正在执行 OCR（截图识别或后台作业消费）时为 true，供本地记忆索引线程让路。
    pub fn is_busy(&self) -> bool {
        self.busy.load(Ordering::SeqCst)
    }

    /// 当前是否仍有存活的 OCR 子进程（用于后台线程在无子进程时彻底休眠、零空转唤醒）。
    pub fn has_live_worker(&self) -> bool {
        self.client
            .try_lock()
            .map(|guard| guard.is_some())
            .unwrap_or(true)
    }

    /// 一次性识别。临时图片不入库，不触发自动分拣。
    pub fn recognize_scratch(&self, bytes:&[u8])->Result<String>{
        self.busy.store(true, Ordering::SeqCst);
        let _busy_guard = OcrBusyGuard(&self.busy);
        let rel=format!("scratch-{}.png",uuid::Uuid::new_v4());
        let temp=self.config.attachments_root.join(&rel);
        std::fs::create_dir_all(&self.config.attachments_root)?;
        let result=(||{
            std::fs::write(&temp,bytes)?;
            self.with_client(|c|c.ocr(&rel,&OcrRequestOptions::default())).map(|r|r.text)
        })();
        if let Err(e)=std::fs::remove_file(&temp){
            if e.kind()!=std::io::ErrorKind::NotFound {return Err(e.into())}
        }
        result
    }

    pub fn config(&self) -> &OcrConfig {
        &self.config
    }

    /// 写入不含图像、路径、正文或识别文本的本地诊断日志（耗时 + 错误类别）。
    pub fn record_diagnostic(&self, kind: &str, elapsed_ms: u64, ok: bool, error_code: Option<&str>) {
        let log_dir = self
            .config
            .attachments_root
            .parent()
            .map(|parent| parent.join("logs"))
            .unwrap_or_else(|| self.config.attachments_root.join("logs"));
        if std::fs::create_dir_all(&log_dir).is_err() {
            return;
        }
        let entry = serde_json::json!({
            "at": crate::util::now_ms(),
            "kind": kind,
            "elapsedMs": elapsed_ms,
            "ok": ok,
            "errorCode": error_code,
        });
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(log_dir.join("diagnostics.jsonl"))
        {
            use std::io::Write;
            let _ = writeln!(file, "{entry}");
        }
    }

    fn with_client<T>(
        &self,
        f: impl FnOnce(&mut OcrClient) -> std::result::Result<T, OcrCallError>,
    ) -> Result<T> {
        let mut guard = self
            .client
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.is_none() {
            let started = Instant::now();
            let mut active_config = self.config.clone();
            if !active_config.exe_path.is_file() {
                if let Some(data_dir) = active_config.attachments_root.parent() {
                    let downloaded_exe = data_dir.join("ocr").join(if cfg!(windows) {
                        "stellajot-ocr.exe"
                    } else {
                        "stellajot-ocr"
                    });
                    if downloaded_exe.is_file() {
                        active_config.exe_path = downloaded_exe;
                    }
                }
            }
            if !active_config.exe_path.is_file() {
                self.record_diagnostic(
                    "ocr_cold_start",
                    started.elapsed().as_millis() as u64,
                    false,
                    Some("OCR_UNAVAILABLE"),
                );
                return Err(ApiError::new(
                    "OCR_UNAVAILABLE",
                    format!(
                        "未找到 OCR 子进程可执行文件：{}。可在「设置 → 高级 → 离线引擎包」一键下载，原图与手动录入仍可使用。",
                        active_config.exe_path.display()
                    ),
                ));
            }
            std::fs::create_dir_all(&active_config.attachments_root)?;
            let mut client = OcrClient::new(active_config);
            // 首次识别前完成进程和模型清单握手，不把尚未启动的进程交给第一张图。
            if let Err(error) = client.health() {
                let code = error.code.clone();
                self.record_diagnostic(
                    "ocr_cold_start",
                    started.elapsed().as_millis() as u64,
                    false,
                    Some(&code),
                );
                return Err(ApiError::from(error));
            }
            self.record_diagnostic(
                "ocr_cold_start",
                started.elapsed().as_millis() as u64,
                true,
                None,
            );
            *guard = Some((client, Instant::now()));
        }
        let (client, last_used) = guard.as_mut().expect("客户端已在上方惰性创建");
        let result = f(client);
        *last_used = Instant::now();
        result.map_err(ApiError::from)
    }

    /// 惰性启动子进程并执行 `health`（不加载模型、不访问网络）。
    pub fn health(&self) -> Result<OcrHealth> {
        self.with_client(|client| client.health())
    }

    /// 主动释放已加载的模型会话；进程未启动或未加载时返回 `false`。
    pub fn unload(&self) -> Result<bool> {
        let mut guard = self
            .client
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match guard.as_mut() {
            Some((client, _)) => client.unload().map_err(ApiError::from),
            None => Ok(false),
        }
    }

    /// The worker's own model unload still retains the runtime and native buffers.
    pub(crate) fn shutdown_if_idle(&self) {
        let timeout = self.config.idle_timeout_sec;
        if timeout == 0 { return; }
        let Ok(mut guard) = self.client.try_lock() else { return };
        let expired = guard.as_ref().is_some_and(|(_, used)| used.elapsed().as_secs() >= timeout);
        if expired {
            let retired = guard.take();
            drop(guard);
            // OcrClient::drop shuts down and joins the reader threads.
            drop(retired);
        }
    }

    /// 发送 `shutdown` 并等待进程退出（最多 3 秒），供应用退出时调用。
    pub fn shutdown(&self) {
        let mut guard = self
            .client
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((mut client, _)) = guard.take() {
            client.shutdown();
        }
    }

    /// 串行消费本机 OCR 队列，最多处理 `max_jobs` 个作业（前台任务优先由调用方指定上限）。
    pub fn run_pending(&self, db: &Database, max_jobs: i64) -> Result<Vec<OcrJobOutcome>> {
        let _run_guard = self
            .run_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.busy.store(true, Ordering::SeqCst);
        let _busy_guard = OcrBusyGuard(&self.busy);
        let max_jobs = max_jobs.clamp(1, 64);
        let mut outcomes = Vec::new();
        let mut processed = 0i64;
        while processed < max_jobs {
            let pending = db.list_pending_ocr_jobs(max_jobs - processed)?;
            if pending.is_empty() {
                break;
            }
            let mut progressed = false;
            for job in pending {
                if processed >= max_jobs {
                    break;
                }
                let Some(claimed) = db.claim_ocr_job(&job.id)? else {
                    continue;
                };
                progressed = true;
                processed += 1;
                outcomes.push(self.process_claimed_job(db, &claimed)?);
            }
            if !progressed {
                break;
            }
        }
        Ok(outcomes)
    }

    fn process_claimed_job(&self, db: &Database, job: &Job) -> Result<OcrJobOutcome> {
        let started = Instant::now();
        let scope: Value = serde_json::from_str(&job.scope_json).unwrap_or(Value::Null);
        let attachment_id = scope
            .get("attachmentId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if attachment_id.is_empty() {
            return self.discard_job(
                db,
                job,
                &attachment_id,
                "OCR_DISCARDED",
                "作业范围缺少 attachmentId",
                started,
            );
        }

        let attachment = match db.get_attachment(&attachment_id) {
            Ok(attachment) => attachment,
            Err(error) if error.code == "NOT_FOUND" => {
                return self.discard_job(
                    db,
                    job,
                    &attachment_id,
                    "OCR_DISCARDED",
                    "attachment_missing",
                    started,
                );
            }
            Err(error) => return Err(error),
        };
        if attachment.deleted_at.is_some() {
            // 已删除附件不再占用 OCR 进程，也不写回任何结果。
            return self.discard_job(
                db,
                job,
                &attachment_id,
                "OCR_DISCARDED",
                "attachment_deleted",
                started,
            );
        }
        if !db.attachment_exists(&attachment.rel_path) {
            db.fail_ocr_job(&job.id, "OCR_FAILED", "附件原图文件不存在")?;
            let elapsed = started.elapsed().as_millis() as i64;
            self.record_diagnostic("ocr_job", elapsed as u64, false, Some("FILE_NOT_FOUND"));
            return Ok(OcrJobOutcome {
                job_id: job.id.clone(),
                attachment_id,
                applied: false,
                reason: Some("附件原图文件不存在（FILE_NOT_FOUND）".to_string()),
                elapsed_ms: elapsed,
            });
        }

        // 在调用子进程前固化期望版本与摘要；迟到结果必须与它们完全一致才可入库。
        let expected_version = attachment.version;

        let rel_path = attachment.rel_path.clone();
        let options = OcrRequestOptions::default();

        let result = match self.with_client(|client| client.ocr(&rel_path, &options)) {
            Ok(result) => result,
            Err(error) => {
                let detail = format!("{}（relPath={rel_path}）", error.message);
                let code = error.code.clone();
                db.fail_ocr_job(&job.id, &code, &detail)?;
                let elapsed = started.elapsed().as_millis() as i64;
                self.record_diagnostic("ocr_job", elapsed as u64, false, Some(&code));
                return Ok(OcrJobOutcome {
                    job_id: job.id.clone(),
                    attachment_id,
                    applied: false,
                    reason: Some(format!("[{code}] {detail}")),
                    elapsed_ms: elapsed,
                });
            }
        };

        let payload = OcrPayload {
            text: result.text.clone(),
            lines_json: serde_json::to_string(&result.lines)?,
            model_version: result.model_version.clone(),
            status: result.status.clone(),
        };
        let operation_id = format!(
            "ocr-apply:{}:v{}:a{}",
            job.id, expected_version, job.attempts
        );
        let outcome = db.apply_captured_ocr(&operation_id, &attachment, payload)?;
        if !outcome.applied {
            let reason = outcome
                .reason
                .clone()
                .unwrap_or_else(|| "unknown".to_string());
            // 迟到结果被策略丢弃：把 running 作业收束为 failed，绝不重建索引或回填已删附件。
            let _ = db.fail_ocr_job(&job.id, "OCR_DISCARDED", &reason);
            let elapsed = started.elapsed().as_millis() as i64;
            self.record_diagnostic("ocr_job", elapsed as u64, false, Some("OCR_DISCARDED"));
            return Ok(OcrJobOutcome {
                job_id: job.id.clone(),
                attachment_id,
                applied: false,
                reason: Some(reason),
                elapsed_ms: elapsed,
            });
        }
        let elapsed = started.elapsed().as_millis() as i64;
        self.record_diagnostic("ocr_job", elapsed as u64, true, None);
        Ok(OcrJobOutcome {
            job_id: job.id.clone(),
            attachment_id,
            applied: true,
            reason: None,
            elapsed_ms: elapsed,
        })
    }

    fn discard_job(
        &self,
        db: &Database,
        job: &Job,
        attachment_id: &str,
        code: &str,
        reason: &str,
        started: Instant,
    ) -> Result<OcrJobOutcome> {
        db.fail_ocr_job(&job.id, code, reason)?;
        Ok(OcrJobOutcome {
            job_id: job.id.clone(),
            attachment_id: attachment_id.to_string(),
            applied: false,
            reason: Some(reason.to_string()),
            elapsed_ms: started.elapsed().as_millis() as i64,
        })
    }
}

impl Drop for OcrService {
    fn drop(&mut self) {
        self.shutdown();
    }
}


#[cfg(test)]
mod tests {
    use super::*;
    use crate::ocr::client::OcrConfig;

    #[test]
    fn idle_reaper_skips_active_and_recent_clients() {
        let service = OcrService::new(OcrConfig {
            exe_path: "unused".into(), models_dir: None,
            attachments_root: "unused".into(), idle_timeout_sec: 90,
        });
        let mut guard = service.client.lock().unwrap();
        *guard = Some((OcrClient::new(service.config.clone()), Instant::now() - std::time::Duration::from_secs(91)));
        service.shutdown_if_idle();
        assert!(guard.is_some());
        drop(guard);
        service.with_client(|_| Ok(())).unwrap();
        service.shutdown_if_idle();
        let mut guard = service.client.lock().unwrap();
        guard.as_mut().unwrap().1 -= std::time::Duration::from_secs(91);
        drop(guard);
        service.shutdown_if_idle();
        assert!(service.client.lock().unwrap().is_none());
    }

    #[test]
    fn diagnostics_log_elapsed_and_error_category_without_image_or_text() {
        let dir = tempfile::tempdir().unwrap();
        let service = OcrService::new(OcrConfig {
            exe_path: dir.path().join("missing-ocr.exe"),
            models_dir: None,
            attachments_root: dir.path().join("attachments"),
            idle_timeout_sec: 90,
        });
        service.record_diagnostic("ocr_cold_start", 123, false, Some("OCR_UNAVAILABLE"));
        service.record_diagnostic("image_save", 7, true, None);
        let log = dir.path().join("logs").join("diagnostics.jsonl");
        let text = std::fs::read_to_string(&log).unwrap();
        let lines: Vec<serde_json::Value> = text
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["kind"], "ocr_cold_start");
        assert_eq!(lines[0]["elapsedMs"], 123);
        assert_eq!(lines[0]["ok"], false);
        assert_eq!(lines[0]["errorCode"], "OCR_UNAVAILABLE");
        assert_eq!(lines[1]["kind"], "image_save");
        assert_eq!(lines[1]["ok"], true);
        assert!(lines[1]["errorCode"].is_null());
        // 只包含固定字段，不包含路径、图像、正文或识别文本。
        for line in &lines {
            let object = line.as_object().unwrap();
            assert_eq!(object.len(), 5);
            assert!(object.contains_key("at"));
            assert!(!text.contains("missing-ocr.exe"));
        }
    }

    #[test]
    fn busy_flag_is_false_at_rest_and_resets_after_run_pending() {
        let dir = tempfile::tempdir().unwrap();
        let service = OcrService::new(OcrConfig {
            exe_path: dir.path().join("missing-ocr.exe"),
            models_dir: None,
            attachments_root: dir.path().join("attachments"),
            idle_timeout_sec: 90,
        });
        assert!(!service.is_busy());
        let db = Database::open(dir.path().join("busy.db"), dir.path()).unwrap();
        let outcomes = service.run_pending(&db, 8).unwrap();
        assert!(outcomes.is_empty());
        assert!(!service.is_busy(), "OCR 批次结束后忙碌标记必须复位");
    }
}
