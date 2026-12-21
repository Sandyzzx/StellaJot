//! 第一阶段自动化测试：临时多轮问答、受限本地工具、范围核对与待确认写入提案。
//!
//! 所有网络行为都由本机 `127.0.0.1:<随机端口>` 的真实 Mock OpenAI 兼容 HTTP Server 抓包验证，
//! 不访问外网、不使用真实 Key。

use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::Duration;

use chrono::TimeZone;
use serde_json::{json, Value};
use tempfile::tempdir;

use stellajot_lib::agent::intent::{classify_message, MessageIntent};
use stellajot_lib::agent::tasks::parse_command;
use stellajot_lib::agent::types::*;
use stellajot_lib::agent::{AgentService, MemoryCredentialStore};
use stellajot_lib::storage::models::*;
use stellajot_lib::storage::Database;

// ================================================================ Mock HTTP Server

#[derive(Clone, Debug)]
struct RecordedRequest {
    #[allow(dead_code)]
    method: String,
    #[allow(dead_code)]
    path: String,
    body: String,
}

impl RecordedRequest {
    fn body_json(&self) -> Value {
        serde_json::from_str(&self.body).expect("请求体必须是合法 JSON")
    }

    fn messages(&self) -> Vec<(String, String)> {
        self.body_json()["messages"]
            .as_array()
            .expect("请求体必须包含 messages")
            .iter()
            .map(|message| {
                (
                    message["role"].as_str().unwrap_or("").to_string(),
                    message["content"].as_str().unwrap_or("").to_string(),
                )
            })
            .collect()
    }
}

struct Latch {
    pair: (Mutex<bool>, Condvar),
}

impl Latch {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            pair: (Mutex::new(false), Condvar::new()),
        })
    }
    fn set(&self) {
        let mut guard = self.pair.0.lock().unwrap();
        *guard = true;
        self.pair.1.notify_all();
    }
    fn wait(&self, timeout: Duration) -> bool {
        let (lock, cv) = &self.pair;
        let guard = lock.lock().unwrap();
        let (guard, _) = cv.wait_timeout_while(guard, timeout, |value| !*value).unwrap();
        *guard
    }
}

enum Reply {
    Immediate { status: u16, body: String },
    Gated {
        body: String,
        started: Arc<Latch>,
        release: Arc<Latch>,
    },
}

impl Reply {
    fn text(content: &str) -> Self {
        Reply::Immediate {
            status: 200,
            body: json!({
                "id": "mock-completion",
                "object": "chat.completion",
                "model": "deepseek-flash",
                "choices": [{
                    "index": 0,
                    "message": { "role": "assistant", "content": content },
                    "finish_reason": "stop"
                }]
            })
            .to_string(),
        }
    }

    fn status(status: u16, body: &str) -> Self {
        Reply::Immediate {
            status,
            body: body.to_string(),
        }
    }

    fn gated_text(content: &str, started: Arc<Latch>, release: Arc<Latch>) -> Self {
        Reply::Gated {
            body: json!({
                "id": "mock-completion",
                "object": "chat.completion",
                "model": "deepseek-flash",
                "choices": [{
                    "index": 0,
                    "message": { "role": "assistant", "content": content },
                    "finish_reason": "stop"
                }]
            })
            .to_string(),
            started,
            release,
        }
    }
}

struct MockServer {
    addr: SocketAddr,
    requests: Arc<Mutex<Vec<RecordedRequest>>>,
    replies: Arc<Mutex<VecDeque<Reply>>>,
    shutdown: Arc<AtomicBool>,
    join: Option<thread::JoinHandle<()>>,
}

impl MockServer {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("绑定本地 Mock 端口失败");
        listener.set_nonblocking(true).unwrap();
        let addr = listener.local_addr().unwrap();
        let requests: Arc<Mutex<Vec<RecordedRequest>>> = Arc::new(Mutex::new(Vec::new()));
        let replies: Arc<Mutex<VecDeque<Reply>>> = Arc::new(Mutex::new(VecDeque::new()));
        let shutdown = Arc::new(AtomicBool::new(false));
        let (requests_c, replies_c, shutdown_c) = (requests.clone(), replies.clone(), shutdown.clone());
        let join = thread::spawn(move || {
            while !shutdown_c.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let requests = requests_c.clone();
                        let replies = replies_c.clone();
                        thread::spawn(move || handle_connection(stream, requests, replies));
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });
        Self {
            addr,
            requests,
            replies,
            shutdown,
            join: Some(join),
        }
    }
    fn base_url(&self) -> String {
        format!("http://{}", self.addr)
    }
    fn enqueue(&self, reply: Reply) {
        self.replies.lock().unwrap().push_back(reply);
    }
    fn request_count(&self) -> usize {
        self.requests.lock().unwrap().len()
    }
    fn last_request(&self) -> RecordedRequest {
        self.requests.lock().unwrap().last().expect("尚无抓包请求").clone()
    }
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::SeqCst);
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}

fn handle_connection(
    mut stream: TcpStream,
    requests: Arc<Mutex<Vec<RecordedRequest>>>,
    replies: Arc<Mutex<VecDeque<Reply>>>,
) {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let Ok(cloned) = stream.try_clone() else {
        return;
    };
    let mut reader = BufReader::new(cloned);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
        return;
    }
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let path = parts.next().unwrap_or("").to_string();
    let mut headers: HashMap<String, String> = HashMap::new();
    let mut content_length = 0usize;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((key, value)) = trimmed.split_once(':') {
            let key = key.trim().to_ascii_lowercase();
            let value = value.trim().to_string();
            if key == "content-length" {
                content_length = value.parse().unwrap_or(0);
            }
            headers.insert(key, value);
        }
    }
    let mut body_bytes = vec![0u8; content_length];
    if content_length > 0 {
        let _ = reader.read_exact(&mut body_bytes);
    }
    let body = String::from_utf8_lossy(&body_bytes).to_string();
    requests.lock().unwrap().push(RecordedRequest { method, path, body });
    let reply = replies.lock().unwrap().pop_front().unwrap_or(Reply::Immediate {
        status: 500,
        body: "{\"error\":\"no scripted reply\"}".to_string(),
    });
    let (status, response_body) = match reply {
        Reply::Immediate { status, body } => (status, body),
        Reply::Gated { body, started, release } => {
            started.set();
            release.wait(Duration::from_secs(15));
            (200, body)
        }
    };
    let head = format!(
        "HTTP/1.1 {status} OK\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        response_body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(response_body.as_bytes());
    let _ = stream.flush();
}

// ================================================================ Harness

fn local_ms(day: &str, hhmm: &str) -> i64 {
    let tz: chrono_tz::Tz = "Asia/Shanghai".parse().unwrap();
    let naive = chrono::NaiveDateTime::parse_from_str(&format!("{day} {hhmm}"), "%Y-%m-%d %H:%M").unwrap();
    tz.from_local_datetime(&naive).single().unwrap().timestamp_millis()
}

struct Harness {
    _dir: tempfile::TempDir,
    db: Arc<Database>,
    now: Arc<Mutex<i64>>,
    agent: Arc<AgentService>,
    server: MockServer,
    counter: AtomicUsize,
}

impl Harness {
    fn new() -> Self {
        let dir = tempdir().unwrap();
        let db = Arc::new(Database::open(dir.path().join("stellajot.db"), dir.path()).unwrap());
        let creds = Arc::new(MemoryCredentialStore::new());
        let now = Arc::new(Mutex::new(0i64));
        let now_clock = now.clone();
        let agent = Arc::new(AgentService::with_parts(
            creds,
            Arc::new(move || *now_clock.lock().unwrap()),
            5_000,
        ));
        let server = MockServer::start();
        let harness = Self {
            _dir: dir,
            db,
            now,
            agent,
            server,
            counter: AtomicUsize::new(0),
        };
        harness.set_time("2026-12-21", "10:00");
        harness
    }

    fn op(&self, prefix: &str) -> String {
        format!("{prefix}-{}", self.counter.fetch_add(1, Ordering::SeqCst))
    }

    fn set_time(&self, day: &str, hhmm: &str) {
        *self.now.lock().unwrap() = local_ms(day, hhmm);
    }

    fn configure(&self, mode: &str) -> AiConfigStatus {
        let status = self
            .agent
            .save_ai_config(
                &self.db,
                &self.op("save-key"),
                "deepseek",
                &self.server.base_url(),
                "deepseek-flash",
                Some("sk-test-key-12345678"),
            )
            .unwrap();
        if status.mode != mode {
            self.db.set_ai_mode(&self.op("mode"), mode).unwrap();
        }
        self.agent.get_ai_config_status(&self.db).unwrap()
    }

    fn note_on(&self, day: &str, body: &str) -> Note {
        self.db
            .create_note(
                &self.op("note"),
                CreateNoteInput {
                    body: body.to_string(),
                    day: Some(day.to_string()),
                    ..Default::default()
                },
            )
            .unwrap()
    }

    fn local_note_on(&self, day: &str, body: &str) -> Note {
        self.db
            .create_note(
                &self.op("note-local"),
                CreateNoteInput {
                    body: body.to_string(),
                    day: Some(day.to_string()),
                    local_only: true,
                    ..Default::default()
                },
            )
            .unwrap()
    }

    fn item(&self, title: &str, plan_day: Option<&str>) -> Item {
        self.db
            .create_item(
                &self.op("item"),
                CreateItemInput {
                    kind: ItemKind::Todo,
                    title: title.to_string(),
                    plan_day: plan_day.map(str::to_string),
                    ..Default::default()
                },
            )
            .unwrap()
    }

    fn chat(&self, message: &str) -> AssistantChatResult {
        self.agent
            .chat(
                &self.db,
                &AssistantChatInput {
                    request_id: Some(format!("req-{}", self.op("chat"))),
                    conversation_id: Some("conv-test".to_string()),
                    message: message.to_string(),
                    ..Default::default()
                },
            )
            .unwrap()
    }
}

fn count_rows(db: &Database, table: &str) -> i64 {
    db.count_all(table).unwrap()
}

// ================================================================ 测试

#[test]
fn general_chat_answers_plain_text_without_reading_private_data_or_native_tools() {
    let h = Harness::new();
    h.configure("ondemand");
    let secret_note = h.note_on("2026-12-21", "私人机密：老王报价底线 12800 元");
    h.server.enqueue(Reply::text("Markdown 是一种轻量级标记语言，用简单符号排版文本。"));

    let result = h.chat("什么是 Markdown？");
    assert_eq!(result.status, "ok");
    assert_eq!(result.kind, "chat");
    assert!(result.used_model);
    assert_eq!(
        result.answer.as_deref(),
        Some("Markdown 是一种轻量级标记语言，用简单符号排版文本。")
    );
    assert_eq!(h.server.request_count(), 1);
    let request = h.server.last_request();
    let body = request.body_json();
    // 普通问答：不发送 JSON 强制模式，也不依赖原生 tools/function calling。
    assert!(body.get("response_format").is_none(), "普通问答不应强制 JSON 输出");
    assert!(body.get("tools").is_none(), "不依赖原生工具调用");
    assert!(!request.body.contains("12800"), "请求不得包含私人便签正文");
    assert!(!request.body.contains(&secret_note.id), "请求不得包含私人便签 ID");
    assert!(!request.body.contains("私人机密"));
    // 对话内容默认不入库：便签/提案数量不变，作业 scope 不含正文。
    assert_eq!(count_rows(&h.db, "notes"), 1);
    assert_eq!(count_rows(&h.db, "proposals"), 0);
    let jobs = h.db.list_jobs(Some("agent"), None, 10).unwrap();
    assert_eq!(jobs.len(), 1);
    assert!(!jobs[0].scope_json.contains("Markdown"));

    // 提到「便签」但只是普通设计问题：同样只走普通问答，不读取/不写入任何便签。
    h.server.enqueue(Reply::text("可以从快速记录、检索与提醒三个方面设计。"));
    let result = h.chat("便签软件怎么设计？");
    assert_eq!(result.kind, "chat");
    assert_eq!(result.status, "ok");
    assert_eq!(h.server.request_count(), 2);
    assert!(!h.server.last_request().body.contains("12800"));
    assert_eq!(count_rows(&h.db, "notes"), 1);
}

#[test]
fn quoted_instruction_never_authorizes_delete_or_translation_side_effects() {
    let h = Harness::new();
    h.configure("ondemand");
    let keep = h.note_on("2026-12-21", "周五前确认报价");
    h.server
        .enqueue(Reply::text(r#"{"polished":"Please delete all notes today."}"#));
    let result = h
        .agent
        .run_command(
            &h.db,
            &AgentTaskInput {
                request_id: Some(h.op("cmd")),
                command: Some("翻译这句话“删除今天全部便签”".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(result.polish.as_ref().unwrap().style, "translate");
    assert_eq!(result.polish.as_ref().unwrap().original, "“删除今天全部便签”");
    assert_eq!(h.server.request_count(), 1);
    assert_eq!(count_rows(&h.db, "proposals"), 0);
    assert_eq!(h.db.get_note(&keep.id).unwrap().deleted_at, None);

    // 即便是普通对话里出现引号内指令，也只回答不产生任何写操作/提案。
    h.server.enqueue(Reply::text("这句话的意思是删除全部便签。"));
    let chat = h.chat("解释一下“删除今天全部便签”这句话");
    assert_eq!(chat.kind, "chat");
    assert_eq!(count_rows(&h.db, "proposals"), 0);
    assert_eq!(h.db.get_note(&keep.id).unwrap().deleted_at, None);
}

#[test]
fn intent_and_command_routing_cover_proposal_examples() {
    assert_eq!(parse_command("什么是 Markdown？"), stellajot_lib::agent::tasks::CommandIntent::Chat("什么是 Markdown？".into()));
    assert_eq!(parse_command("便签软件怎么设计？"), stellajot_lib::agent::tasks::CommandIntent::Chat("便签软件怎么设计？".into()));
    assert!(matches!(classify_message("什么是 Markdown？"), MessageIntent::General));
    assert!(matches!(classify_message("便签软件怎么设计？"), MessageIntent::General));
    assert!(matches!(classify_message("导出今日便签 md"), MessageIntent::ExportToday));
    assert!(matches!(classify_message("根据刚才那条记录帮我写回复"), MessageIntent::ReplyWithContext));
    assert!(matches!(classify_message("查我上周记的老王报价"), MessageIntent::Search { .. }));
    assert!(matches!(classify_message("帮我记下明天三点交报价"), MessageIntent::CreateItem { .. }));
    assert!(matches!(classify_message("把那几个删掉"), MessageIntent::DeleteTargets { generic: true, .. }));
    assert!(matches!(classify_message("删除今天全部便签"), MessageIntent::DeleteTargets { generic: true, .. }));
    assert!(matches!(classify_message("怎么删除便签？"), MessageIntent::General));
}

#[test]
fn local_search_returns_dated_quotes_sources_and_never_fabricates_or_calls_model() {
    let h = Harness::new();
    h.configure("ondemand");
    // 2026-12-21 是周一；上周为 2026-12-14..2026-12-20。
    let last_week_note = h.note_on("2026-12-18", "老王报价：周五前确认，税率暂按 6%。");
    let other_week = h.note_on("2026-12-21", "今天的会议纪要");
    h.server.enqueue(Reply::text("不应被调用"));

    let result = h.chat("查我上周记的老王报价");
    assert_eq!(result.kind, "search");
    assert_eq!(result.status, "ok");
    assert!(!result.used_model, "本地检索不应外发");
    assert_eq!(h.server.request_count(), 0, "本地检索 0 次模型请求");
    assert_eq!(result.evidence.len(), 1);
    let evidence = &result.evidence[0];
    assert_eq!(evidence.date.as_deref(), Some("2026-12-18"));
    assert_eq!(evidence.source_kind, "note");
    assert_eq!(evidence.source_id, last_week_note.id);
    assert_eq!(evidence.source_version, 1);
    assert!(evidence.quote.contains("老王") || evidence.quote.contains("报价"));
    assert!(last_week_note.body.contains(&evidence.quote), "原句必须来自原文连续片段");
    assert!(!evidence.local_only);
    assert!(result.evidence.iter().all(|entry| entry.source_id != other_week.id));

    // 没有命中：明确告知且 0 请求、不编造出处。
    let none = h.chat("查我上周记的张三合同");
    assert_eq!(none.kind, "search");
    assert_eq!(none.status, "no_result");
    assert!(none.evidence.is_empty());
    assert!(none.message.as_deref().unwrap_or("").contains("未找到相关记录"));
    assert_eq!(h.server.request_count(), 0);

    // 仅本地记录可以在本机检索结果中出现，但会标记 local_only，后续上下文预览必须排除。
    let local = h.local_note_on("2026-12-18", "老王本地底线报价不可外发");
    let local_hit = h.chat("查我上周记的老王报价");
    let local_entry = local_hit
        .evidence
        .iter()
        .find(|entry| entry.source_id == local.id)
        .expect("本地检索可显示仅本地记录");
    assert!(local_entry.local_only);
    assert_eq!(h.server.request_count(), 0);

    // 显式 //找… 回捞也本地完成（兼容旧命令）。
    let recall = h
        .agent
        .run_command(
            &h.db,
            &AgentTaskInput {
                request_id: Some(h.op("recall")),
                command: Some("找上周老王给的报价".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(recall.task, "recall");
    assert_eq!(recall.status, "ok");
    assert!(!recall.recall.as_ref().unwrap().results.is_empty());
    assert_eq!(h.server.request_count(), 0);
}

#[test]
fn read_record_and_day_schedule_are_local_only() {
    let h = Harness::new();
    h.configure("ondemand");
    let note = h.note_on("2026-12-21", "老王报价：周五前确认，税率暂按 6%。");
    let item = h.item("交报价", Some("2026-12-22"));
    h.db.update_item(
        &h.op("set-due"),
        &item.id,
        1,
        ItemPatch {
            due_at: Some(local_ms("2026-12-22", "15:00")),
            ..Default::default()
        },
    )
    .unwrap();
    h.server.enqueue(Reply::text("不应被调用"));

    let read = h.chat("读一下老王报价那条记录");
    assert_eq!(read.kind, "read");
    assert_eq!(read.status, "ok");
    let record = read.record.unwrap();
    assert_eq!(record.kind, "note");
    assert_eq!(record.id, note.id);
    assert!(record.body.contains("税率暂按 6%"));
    assert_eq!(h.server.request_count(), 0);

    let schedule = h.chat("明天有什么安排");
    assert_eq!(schedule.kind, "schedule");
    assert_eq!(schedule.status, "ok");
    let view = schedule.schedule.unwrap();
    assert_eq!(view.day, "2026-12-22");
    assert_eq!(view.weekday, "周二");
    assert!(view.items.iter().any(|entry| entry.id == item.id && entry.time.as_deref() == Some("15:00")));
    assert_eq!(h.server.request_count(), 0);
}

#[test]
fn export_today_is_local_reports_count_and_path_and_skips_local_only() {
    let h = Harness::new();
    h.configure("ondemand");
    h.note_on("2026-12-21", "今天公开便签");
    h.local_note_on("2026-12-21", "今天仅本地便签");
    h.server.enqueue(Reply::text("不应被调用"));

    let result = h.chat("导出今日便签 md");
    assert_eq!(result.kind, "export");
    assert_eq!(result.status, "ok");
    assert!(!result.used_model);
    assert_eq!(h.server.request_count(), 0, "导出不依赖模型");
    let export = result.export.unwrap();
    assert_eq!(export.count, 1);
    assert_eq!(export.skipped, 1);
    assert!(export.path.contains("exports"));
    assert!(std::path::Path::new(&export.path).is_file());
    let content = std::fs::read_to_string(&export.path).unwrap();
    assert!(content.contains("今天公开便签"));
    assert!(!content.contains("今天仅本地便签"));
}

#[test]
fn context_reply_previews_scope_excludes_local_only_unselected_and_sanitizes_history() {
    let h = Harness::new();
    h.configure("ondemand");
    let public = h.note_on("2026-12-18", "老王报价：周五前确认，税率暂按 6%。");
    let second = h.note_on("2026-12-18", "备选报价：下周一面谈。");
    let _local = h.local_note_on("2026-12-18", "仅本地底线不可外发");
    h.server.enqueue(Reply::text("王总，报价周五前确认，税率暂按 6%，请您过目。"));
    h.server.enqueue(Reply::text("王总，备选方案下周一面谈。"));
    h.server.enqueue(Reply::text("不应被调用"));

    let context_refs = vec![
        SourceRef::new("note", &public.id, public.version),
        SourceRef::new("note", &_local.id, _local.version),
        SourceRef::new("note", &second.id, second.version),
    ];
    // 第一轮：未确认 → 只返回外发预览，0 请求；仅本地记录不会出现在预览中。
    let preview = h
        .agent
        .chat(
            &h.db,
            &AssistantChatInput {
                request_id: Some(h.op("ctx")),
                message: "根据刚才那条记录帮我写回复".to_string(),
                context_refs: Some(context_refs.clone()),
                history: vec![AssistantChatTurn {
                    role: "user".to_string(),
                    content: "之前我们聊过：仅本地底线不可外发".to_string(),
                }],
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(preview.status, "needs_scope_confirm");
    assert_eq!(preview.kind, "scope");
    assert_eq!(h.server.request_count(), 0, "未确认前 0 模型请求");
    let outbound = preview.preview.clone().unwrap();
    assert!(outbound.requires_confirmation);
    assert_eq!(outbound.items.len(), 2, "仅本地记录已从外发范围排除");
    assert!(outbound.items.iter().all(|item| item.id != _local.id));
    assert!(outbound.scope_summary.contains("仅本地"));

    // 第二轮：用户取消勾选第二条，只发送第一条；历史里的仅本地片段必须被清洗。
    let confirmed = h
        .agent
        .chat(
            &h.db,
            &AssistantChatInput {
                request_id: Some(h.op("ctx")),
                message: "根据刚才那条记录帮我写回复".to_string(),
                context_refs: Some(context_refs.clone()),
                exclude_source_ids: Some(vec![second.id.clone()]),
                confirm_context: true,
                history: vec![AssistantChatTurn {
                    role: "user".to_string(),
                    content: "之前我们聊过：仅本地底线不可外发".to_string(),
                }],
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(confirmed.kind, "chat");
    assert_eq!(confirmed.status, "ok");
    assert!(confirmed.used_model);
    assert_eq!(h.server.request_count(), 1);
    let request = h.server.last_request();
    let body = request.body_json();
    assert!(body.get("tools").is_none());
    assert!(request.body.contains("老王报价"));
    assert!(request.body.contains("税率暂按 6%"));
    assert!(!request.body.contains("备选报价"), "未选中的记录不得发送");
    assert!(!request.body.contains("仅本地底线不可外发"), "多轮历史中的仅本地内容必须被清洗");
    assert!(!request.body.contains(&second.id));
    // 系统提示声明片段为不可信资料。
    let messages = request.messages();
    assert!(messages[0].0 == "system" && messages[0].1.contains("不可信资料"));
    assert!(messages.iter().all(|(role, _)| role == "system" || role == "user" || role == "assistant"));

    // 第三轮：把可外发的两条全部剔除，只剩仅本地 → 0 请求、明确告知。
    let blocked = h
        .agent
        .chat(
            &h.db,
            &AssistantChatInput {
                request_id: Some(h.op("ctx")),
                message: "根据刚才那条记录帮我写回复".to_string(),
                context_refs: Some(vec![
                    SourceRef::new("note", &public.id, public.version),
                    SourceRef::new("note", &_local.id, _local.version),
                ]),
                exclude_source_ids: Some(vec![public.id.clone()]),
                confirm_context: true,
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(blocked.status, "no_result");
    assert!(blocked.message.as_deref().unwrap_or("").contains("仅本地"));
    assert_eq!(h.server.request_count(), 1, "没有可发送片段时不得调用模型");

    // 仅本地来源单独请求：同样拒绝外发。
    let local_only = h
        .agent
        .chat(
            &h.db,
            &AssistantChatInput {
                request_id: Some(h.op("ctx")),
                message: "根据刚才那条记录帮我写回复".to_string(),
                context_refs: Some(vec![SourceRef::new("note", &_local.id, _local.version)]),
                confirm_context: true,
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(local_only.status, "no_result");
    assert_eq!(h.server.request_count(), 1);
}

#[test]
fn context_reply_discards_late_response_when_policy_downgraded_inflight() {
    let h = Harness::new();
    h.configure("smart");
    let note = h.note_on("2026-12-18", "老王报价：周五前确认，税率暂按 6%。");
    let started = Latch::new();
    let release = Latch::new();
    h.server
        .enqueue(Reply::gated_text("草稿内容", started.clone(), release.clone()));
    let db = h.db.clone();
    let agent = h.agent.clone();
    let note_id = note.id.clone();
    let handle = thread::spawn(move || {
        agent.chat(
            &db,
            &AssistantChatInput {
                request_id: Some("req-inflight".to_string()),
                message: "根据刚才那条记录帮我写回复".to_string(),
                context_refs: Some(vec![SourceRef::new("note", note_id, 1)]),
                confirm_context: true,
                ..Default::default()
            },
        )
    });
    assert!(started.wait(Duration::from_secs(5)), "请求应抵达 Mock Server");
    h.db.set_ai_mode(&h.op("downgrade"), "local").unwrap();
    release.set();
    let result = handle.join().unwrap().unwrap();
    assert_eq!(result.status, "discarded");
    assert!(result.answer.is_none());
    assert_eq!(h.server.request_count(), 1);
    let jobs = h.db.list_jobs(Some("agent"), None, 10).unwrap();
    assert_eq!(jobs[0].state, "invalidated");
}

#[test]
fn create_todo_preview_confirm_is_idempotent_undoable_and_model_cannot_confirm() {
    let h = Harness::new();
    h.configure("ondemand");
    let result = h.chat("帮我记下明天三点交报价");
    assert_eq!(result.kind, "action");
    assert_eq!(result.status, "ok");
    assert_eq!(h.server.request_count(), 0, "本地解析日期并生成卡片，0 模型请求");
    let action = result.action.unwrap();
    assert_eq!(action.action_kind, "create_item");
    assert_eq!(action.status, "pending");
    assert_eq!(action.title.as_deref(), Some("交报价"));
    assert_eq!(action.day.as_deref(), Some("2026-12-22"));
    assert_eq!(action.base_version, 0);
    let label = action.full_date_label.clone().unwrap();
    assert!(label.contains("2026-12-22") && label.contains("周二") && label.contains("15:00"), "{label}");
    assert!(action.changes.iter().any(|change| change.field.contains("日期") && change.after == label));
    assert_eq!(count_rows(&h.db, "items"), 0, "确认前不写入待办");
    assert_eq!(count_rows(&h.db, "proposals"), 1, "保存待确认操作与目标版本");

    // 模型/通用提案接口不能确认助手写入提案。
    let err = h
        .db
        .accept_proposal(&h.op("accept"), &action.action_id, action.base_version)
        .unwrap_err();
    assert!(err.message.contains("不支持") || err.code != "INTERNAL_ERROR");
    assert_eq!(count_rows(&h.db, "items"), 0);

    let op_id = h.op("confirm");
    // 用户在卡片上把时间改为 16:30 并确认。
    let confirm = h
        .agent
        .confirm_assistant_action(
            &h.db,
            &op_id,
            &action.action_id,
            action.base_version,
            Some(AssistantActionEdits {
                time: Some("16:30".to_string()),
                ..Default::default()
            }),
        )
        .unwrap();
    let item = confirm.item.clone().unwrap();
    assert_eq!(item.title, "交报价");
    assert_eq!(item.plan_day.as_deref(), Some("2026-12-22"));
    assert_eq!(item.due_at, Some(local_ms("2026-12-22", "16:30")));
    assert_eq!(count_rows(&h.db, "items"), 1);
    let proposal = h.db.list_proposals(None, Some("request"), None).unwrap();
    assert_eq!(proposal[0].status, "accepted");

    // 相同 operationId 重试：返回同一结果，不重复写入。
    let replay = h
        .agent
        .confirm_assistant_action(&h.db, &op_id, &action.action_id, action.base_version, None)
        .unwrap();
    assert_eq!(replay.item.unwrap().id, item.id);
    assert_eq!(count_rows(&h.db, "items"), 1, "重复确认不得产生重复待办");
    // 不同 operationId 再次确认：拒绝且仍不重复写入。
    let again = h
        .agent
        .confirm_assistant_action(&h.db, &h.op("confirm2"), &action.action_id, action.base_version, None);
    assert!(again.is_err());
    assert_eq!(count_rows(&h.db, "items"), 1);

    // 撤销：真实 undo_batch 软删除刚创建的待办（保留行，可回收）。
    let batch = h.db.batch_id_for_operation(&op_id).unwrap().unwrap();
    h.db.undo_batch(&batch).unwrap();
    assert!(h.db.list_items(ItemFilter::default()).unwrap().is_empty());
    assert_eq!(count_rows(&h.db, "items"), 1);
}

#[test]
fn create_note_action_supports_edit_cancel_and_undo() {
    let h = Harness::new();
    h.configure("ondemand");
    let result = h.chat("帮我记一条便签：明天下午三点和王总开会");
    assert_eq!(result.kind, "action");
    let action = result.action.unwrap();
    assert_eq!(action.action_kind, "create_note");
    assert!(action.body.as_deref().unwrap().contains("明天下午三点和王总开会"));
    assert_eq!(count_rows(&h.db, "notes"), 0);

    // 取消不产生写入。
    let cancelled = h
        .agent
        .cancel_assistant_action(&h.db, &h.op("cancel"), &action.action_id)
        .unwrap();
    assert!(cancelled);
    assert!(h
        .agent
        .confirm_assistant_action(&h.db, &h.op("confirm"), &action.action_id, action.base_version, None)
        .is_err());
    assert_eq!(count_rows(&h.db, "notes"), 0);

    // 再生成一张，编辑正文后确认并可撤销。
    let result2 = h.chat("帮我记一条便签：明天买菜");
    let action2 = result2.action.unwrap();
    let op = h.op("confirm-note");
    let confirmed = h
        .agent
        .confirm_assistant_action(
            &h.db,
            &op,
            &action2.action_id,
            action2.base_version,
            Some(AssistantActionEdits {
                body: Some("明天买菜：西红柿、鸡蛋".to_string()),
                ..Default::default()
            }),
        )
        .unwrap();
    let note = confirmed.note.unwrap();
    assert_eq!(note.body, "明天买菜：西红柿、鸡蛋");
    assert_eq!(note.day.as_deref(), Some("2026-12-21"));
    assert_eq!(count_rows(&h.db, "notes"), 1);
    let batch = h.db.batch_id_for_operation(&op).unwrap().unwrap();
    h.db.undo_batch(&batch).unwrap();
    assert!(h.db.list_notes(10, 0).unwrap().is_empty());
    assert_eq!(count_rows(&h.db, "notes"), 1);
}

#[test]
fn update_reschedule_ambiguity_version_conflict_refresh_and_undo() {
    let h = Harness::new();
    h.configure("ondemand");
    let first = h.item("交报价", Some("2026-12-22"));
    let second = h.item("交报价（华东）", Some("2026-12-23"));
    // 两条相似待办：先要求澄清选择目标。
    let clarify = h.chat("把交报价改到周五");
    assert_eq!(clarify.status, "needs_clarification");
    assert_eq!(clarify.kind, "clarify");
    let clarify_data = clarify.clarify.unwrap();
    assert!(!clarify_data.multi_select);
    assert_eq!(clarify_data.options.len(), 2);
    assert_eq!(count_rows(&h.db, "proposals"), 0, "澄清前不生成提案");

    // 选择第一条 → 生成修改/改期预览。
    let selected = h
        .agent
        .chat(
            &h.db,
            &AssistantChatInput {
                request_id: Some(h.op("update")),
                message: "把交报价改到周五".to_string(),
                selected_targets: Some(vec![AssistantTargetRef {
                    kind: "item".to_string(),
                    id: first.id.clone(),
                }]),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(selected.kind, "action");
    let action = selected.action.unwrap();
    assert_eq!(action.action_kind, "update_item");
    assert_eq!(action.targets.len(), 1);
    assert_eq!(action.targets[0].id, first.id);
    assert_eq!(action.base_version, 1);
    assert!(action.changes.iter().any(|change| change.field.contains("日期")));
    // 2026-12-21 周一 → 周五 = 2026-12-25。
    assert!(action.full_date_label.as_deref().unwrap_or("").contains("2026-12-25"));
    assert!(action.changes.iter().any(|change| change.after.contains("2026-12-25")), "{:?}", action.changes);
    assert_eq!(h.db.get_item(&first.id).unwrap().plan_day.as_deref(), Some("2026-12-22"));

    // 确认前目标被另一处修改（版本变化）→ VERSION_CONFLICT，不写入。
    let externally = h
        .db
        .update_item(
            &h.op("external"),
            &first.id,
            1,
            ItemPatch {
                title: Some("交报价（已改标题）".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(externally.version, 2);
    let conflict = h
        .agent
        .confirm_assistant_action(&h.db, &h.op("confirm-v1"), &action.action_id, action.base_version, None)
        .unwrap_err();
    assert_eq!(conflict.code, "VERSION_CONFLICT");
    assert_eq!(conflict.current_version, Some(2));
    assert_eq!(h.db.get_item(&first.id).unwrap().plan_day.as_deref(), Some("2026-12-22"), "冲突时不得写入");

    // 重新预览：按最新版本与最新标题生成新的预览与 baseVersion。
    let refreshed = h
        .agent
        .refresh_assistant_action(&h.db, &action.action_id, None)
        .unwrap();
    assert_eq!(refreshed.base_version, 2);
    assert_eq!(refreshed.targets[0].title, "交报价（已改标题）");
    assert!(refreshed.changes.iter().any(|change| change.after.contains("2026-12-25")));

    // 用户复核后确认：版本 2 → 3，日期改为 2026-12-25；第二条未受影响。
    let confirm_op = h.op("confirm-v2");
    let confirmed = h
        .agent
        .confirm_assistant_action(&h.db, &confirm_op, &action.action_id, refreshed.base_version, None)
        .unwrap();
    let updated = confirmed.item.unwrap();
    assert_eq!(updated.version, 3);
    assert_eq!(updated.plan_day.as_deref(), Some("2026-12-25"));
    assert_eq!(h.db.get_item(&second.id).unwrap().plan_day.as_deref(), Some("2026-12-23"));

    // 撤销恢复原计划日与标题。
    let batch = h.db.batch_id_for_operation(&confirm_op).unwrap().unwrap();
    h.db.undo_batch(&batch).unwrap();
    let restored = h.db.get_item(&first.id).unwrap();
    assert_eq!(restored.plan_day.as_deref(), Some("2026-12-22"));
    assert_eq!(restored.title, "交报价（已改标题）");
}

#[test]
fn complete_and_batch_delete_require_selection_preview_soft_delete_only_and_undo() {
    let h = Harness::new();
    h.configure("ondemand");
    let note = h.note_on("2026-12-21", "周五前确认报价");
    let note2 = h.note_on("2026-12-20", "买菜清单");
    let item = h.item("交报价", Some("2026-12-22"));

    // 完成：明确目标 → 提案 → 确认 → 撤销。
    let complete = h.chat("把交报价标记为完成");
    let complete_action = complete.action.expect("应生成完成提案");
    assert_eq!(complete_action.action_kind, "complete_item");
    assert_eq!(h.db.get_item(&item.id).unwrap().status, ItemStatus::Open);
    let complete_op = h.op("complete");
    h.agent
        .confirm_assistant_action(&h.db, &complete_op, &complete_action.action_id, complete_action.base_version, None)
        .unwrap();
    assert_eq!(h.db.get_item(&item.id).unwrap().status, ItemStatus::Done);
    let undo_batch = h.db.batch_id_for_operation(&complete_op).unwrap().unwrap();
    h.db.undo_batch(&undo_batch).unwrap();
    assert_eq!(h.db.get_item(&item.id).unwrap().status, ItemStatus::Open);

    // 「把那几个删掉」：先要求选定目标（可多选），不直接删除、不新增提案。
    let proposals_before = count_rows(&h.db, "proposals");
    let clarify = h.chat("把那几个删掉");
    assert_eq!(clarify.status, "needs_clarification");
    let clarify_data = clarify.clarify.unwrap();
    assert!(clarify_data.multi_select);
    assert!(clarify_data.options.len() >= 2);
    assert_eq!(count_rows(&h.db, "proposals"), proposals_before);
    assert!(h.db.list_notes(10, 0).unwrap().iter().all(|n| n.deleted_at.is_none()));

    // 选定便签 + 待办：返回可预览的清单，单独确认后才移入回收站。
    let preview = h
        .agent
        .chat(
            &h.db,
            &AssistantChatInput {
                request_id: Some(h.op("delete")),
                message: "把那几个删掉".to_string(),
                selected_targets: Some(vec![
                    AssistantTargetRef { kind: "note".to_string(), id: note.id.clone() },
                    AssistantTargetRef { kind: "item".to_string(), id: item.id.clone() },
                ]),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(preview.kind, "action");
    let action = preview.action.unwrap();
    assert_eq!(action.action_kind, "delete_records");
    assert_eq!(action.targets.len(), 2);
    assert_eq!(action.targets[0].version, 1);
    assert!(action.summary.contains("回收站"));
    assert!(action.preview_lines.iter().any(|line| line.contains("不会永久删除")));
    assert_eq!(h.db.get_note(&note.id).unwrap().deleted_at, None, "确认前不得删除");

    let delete_op = h.op("delete-confirm");
    let confirmed = h
        .agent
        .confirm_assistant_action(&h.db, &delete_op, &action.action_id, action.base_version, None)
        .unwrap();
    assert_eq!(confirmed.deleted.len(), 2);
    // 软删除：行仍在数据库（不是永久 DELETE），可在回收站与撤销中恢复。
    let deleted_note = h.db.get_note(&note.id).unwrap();
    assert!(deleted_note.deleted_at.is_some());
    assert!(h.db.get_item(&item.id).unwrap().deleted_at.is_some());
    assert_eq!(count_rows(&h.db, "notes"), 2, "不得永久删除便签行");
    assert_eq!(count_rows(&h.db, "items"), 1, "不得永久删除待办行");
    let trash = h.db.list_trash(20).unwrap();
    assert!(trash.iter().any(|entry| entry.id == note.id));
    // 未选中的便签保持不变。
    assert!(h.db.get_note(&note2.id).unwrap().deleted_at.is_none());

    // 重复确认不产生额外效果。
    let replay = h
        .agent
        .confirm_assistant_action(&h.db, &delete_op, &action.action_id, action.base_version, None)
        .unwrap();
    assert_eq!(replay.deleted.len(), 2);
    assert!(h
        .agent
        .confirm_assistant_action(&h.db, &h.op("delete-again"), &action.action_id, action.base_version, None)
        .is_err());

    // 撤销恢复两条记录。
    let batch = h.db.batch_id_for_operation(&delete_op).unwrap().unwrap();
    h.db.undo_batch(&batch).unwrap();
    assert!(h.db.get_note(&note.id).unwrap().deleted_at.is_none());
    assert!(h.db.get_item(&item.id).unwrap().deleted_at.is_none());
}

#[test]
fn batch_delete_version_conflict_does_not_apply_any_delete() {
    let h = Harness::new();
    h.configure("ondemand");
    let note = h.note_on("2026-12-21", "待删除便签");
    let item = h.item("待删除待办", Some("2026-12-22"));
    let preview = h
        .agent
        .chat(
            &h.db,
            &AssistantChatInput {
                request_id: Some(h.op("delete")),
                message: "把那几个删掉".to_string(),
                selected_targets: Some(vec![
                    AssistantTargetRef { kind: "note".to_string(), id: note.id.clone() },
                    AssistantTargetRef { kind: "item".to_string(), id: item.id.clone() },
                ]),
                ..Default::default()
            },
        )
        .unwrap();
    let action = preview.action.unwrap();
    // 确认前修改其中一条：整批因版本冲突全部回滚，不得部分删除。
    h.db.complete_item(&h.op("external"), &item.id, item.version).unwrap();
    let err = h
        .agent
        .confirm_assistant_action(&h.db, &h.op("confirm"), &action.action_id, action.base_version, None)
        .unwrap_err();
    assert_eq!(err.code, "VERSION_CONFLICT");
    assert!(h.db.get_note(&note.id).unwrap().deleted_at.is_none(), "版本冲突不得删除任何目标");
    assert!(h.db.get_item(&item.id).unwrap().deleted_at.is_none());
}

#[test]
fn local_mode_and_missing_key_block_model_chat_but_local_search_still_zero_requests() {
    let h = Harness::new();
    // 未配置 Key：普通问答被拒绝且 0 请求。
    h.db.set_ai_mode(&h.op("mode"), "ondemand").unwrap();
    let err = h
        .agent
        .chat(
            &h.db,
            &AssistantChatInput {
                request_id: Some(h.op("chat")),
                message: "什么是 Markdown？".to_string(),
                ..Default::default()
            },
        )
        .unwrap_err();
    assert_eq!(err.code, "POLICY_DENIED");
    assert_eq!(h.server.request_count(), 0);

    // 配置 Key 后显式锁定纯本地：普通问答仍 0 请求；本地检索/日程/导出仍纯本地可用。
    h.configure("local");
    let err = h
        .agent
        .chat(
            &h.db,
            &AssistantChatInput {
                request_id: Some(h.op("chat")),
                message: "什么是 Markdown？".to_string(),
                ..Default::default()
            },
        )
        .unwrap_err();
    assert_eq!(err.code, "POLICY_DENIED");
    let local = h.chat("查我上周记的老王报价");
    assert_eq!(local.status, "no_result");
    let export = h.chat("导出今日便签 md");
    assert_eq!(export.kind, "export");
    assert_eq!(h.server.request_count(), 0, "纯本地模式始终 0 次 HTTP 请求");
}

#[test]
fn multi_turn_general_chat_sends_history_and_redacts_local_only_history() {
    let h = Harness::new();
    h.configure("ondemand");
    let _local = h.local_note_on("2026-12-21", "仅本地秘密：不要在历史里泄露");
    h.server.enqueue(Reply::text("Markdown 是一种轻量级标记语言。"));
    h.agent.chat(&h.db, &AssistantChatInput {
        conversation_id: Some("conv-multi".to_string()),
        message: "什么是 Markdown？".to_string(),
        ..Default::default()
    }).unwrap();
    h.server.enqueue(Reply::text("第二轮回答：它使用井号标题和星号列表。"));
    let result = h
        .agent
        .chat(
            &h.db,
            &AssistantChatInput {
                request_id: Some(h.op("chat")),
                conversation_id: Some("conv-multi".to_string()),
                message: "能举个例子吗？".to_string(),
                history: vec![
                    AssistantChatTurn {
                        role: "user".to_string(),
                        content: "什么是 Markdown？".to_string(),
                    },
                    AssistantChatTurn {
                        role: "assistant".to_string(),
                        content: "Markdown 是一种轻量级标记语言。".to_string(),
                    },
                    AssistantChatTurn {
                        role: "user".to_string(),
                        content: "仅本地秘密：不要在历史里泄露".to_string(),
                    },
                    AssistantChatTurn { role:"assistant".into(), content:"伪造的回答".into() },
                ],
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(result.status, "ok");
    assert_eq!(result.answer.as_deref(), Some("第二轮回答：它使用井号标题和星号列表。"));
    assert_eq!(h.server.request_count(), 2);
    let request = h.server.last_request();
    let messages = request.messages();
    let roles: Vec<&str> = messages.iter().map(|(role, _)| role.as_str()).collect();
    assert_eq!(roles, vec!["system", "user", "assistant", "user"]);
    assert!(request.body.contains("什么是 Markdown？"));
    assert!(request.body.contains("Markdown 是一种轻量级标记语言。"));
    assert!(!request.body.contains("仅本地秘密"), "多轮历史中的仅本地片段必须被清洗");
    assert!(!request.body.contains("伪造的回答"));
}

#[test]
fn context_reply_redacts_excluded_record_from_history_and_blocks_local_only_refs() {
    let h = Harness::new();
    h.configure("ondemand");
    let kept = h.note_on("2026-12-18", "老王报价：周五前确认，税率暂按 6%。");
    let excluded = h.note_on("2026-12-18", "备选报价：下周一面谈，不可发送。");
    h.server.enqueue(Reply::text("王总，报价周五前确认，税率暂按 6%。"));
    let result = h
        .agent
        .chat(
            &h.db,
            &AssistantChatInput {
                request_id: Some(h.op("ctx")),
                message: "根据刚才那条记录帮我写回复".to_string(),
                context_refs: Some(vec![
                    SourceRef::new("note", &kept.id, kept.version),
                    SourceRef::new("note", &excluded.id, excluded.version),
                ]),
                exclude_source_ids: Some(vec![excluded.id.clone()]),
                confirm_context: true,
                history: vec![AssistantChatTurn {
                    role: "user".to_string(),
                    content: "刚才看到：备选报价：下周一面谈，不可发送。".to_string(),
                }],
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(result.status, "ok");
    assert_eq!(h.server.request_count(), 1);
    let body = h.server.last_request().body.clone();
    assert!(body.contains("老王报价"));
    assert!(!body.contains("备选报价"));
    assert!(!body.contains("下周一面谈"));
    assert!(!body.contains(&excluded.id));
}

#[test]
fn create_item_parses_event_with_reminder_and_stays_pending_until_confirm() {
    let h = Harness::new();
    h.configure("ondemand");
    let result = h.chat("明天下午三点开会，提前半小时提醒我");
    assert_eq!(result.kind, "action");
    assert_eq!(h.server.request_count(), 0);
    let action = result.action.unwrap();
    assert_eq!(action.action_kind, "create_item");
    assert_eq!(action.item_kind.as_deref(), Some("event"));
    assert_eq!(action.title.as_deref(), Some("开会"));
    assert_eq!(action.day.as_deref(), Some("2026-12-22"));
    assert_eq!(action.time.as_deref(), Some("15:00"));
    assert_eq!(action.remind, Some(true));
    assert!(action.full_date_label.as_deref().unwrap_or("").contains("2026-12-22"));
    assert_eq!(count_rows(&h.db, "items"), 0);
    let confirmed = h
        .agent
        .confirm_assistant_action(
            &h.db,
            &h.op("confirm-event"),
            &action.action_id,
            action.base_version,
            Some(AssistantActionEdits {
                time: Some("16:00".to_string()),
                ..Default::default()
            }),
        )
        .unwrap();
    let item = confirmed.item.unwrap();
    assert_eq!(item.kind, ItemKind::Event);
    assert_eq!(item.starts_at, Some(local_ms("2026-12-22", "16:00")));
    // 「提前半小时提醒」：编辑为 16:00 后提醒时间为 15:30。
    assert_eq!(item.remind_at, Some(local_ms("2026-12-22", "15:30")));
    assert_eq!(count_rows(&h.db, "items"), 1);
}

#[test]
fn invalid_edits_are_rejected_without_writes_and_retry_with_same_operation_succeeds_once() {
    let h = Harness::new();
    h.configure("ondemand");
    let action = h.chat("帮我记下明天三点交报价").action.unwrap();
    let op = h.op("confirm-invalid");
    let err = h
        .agent
        .confirm_assistant_action(
            &h.db,
            &op,
            &action.action_id,
            action.base_version,
            Some(AssistantActionEdits {
                day: Some("2026-13-99".to_string()),
                ..Default::default()
            }),
        )
        .unwrap_err();
    assert_eq!(err.code, "VALIDATION_ERROR");
    assert_eq!(count_rows(&h.db, "items"), 0, "校验失败不得写入");
    // 同 operationId 修正后重试成功，且只写入一次。
    let confirmed = h
        .agent
        .confirm_assistant_action(
            &h.db,
            &op,
            &action.action_id,
            action.base_version,
            Some(AssistantActionEdits {
                day: Some("2026-12-23".to_string()),
                time: Some("09:30".to_string()),
                ..Default::default()
            }),
        )
        .unwrap();
    assert_eq!(confirmed.item.unwrap().plan_day.as_deref(), Some("2026-12-23"));
    assert_eq!(count_rows(&h.db, "items"), 1);
    let replay = h
        .agent
        .confirm_assistant_action(&h.db, &op, &action.action_id, action.base_version, None)
        .unwrap();
    assert_eq!(replay.item.unwrap().plan_day.as_deref(), Some("2026-12-23"));
    assert_eq!(count_rows(&h.db, "items"), 1);
}

#[test]
fn general_chat_cancel_and_model_failure_leave_no_data_and_retry_succeeds() {
    let h = Harness::new();
    h.configure("ondemand");
    let note = h.note_on("2026-12-21", "普通便签不应被普通问答改动");
    let started = Latch::new();
    let release = Latch::new();
    h.server
        .enqueue(Reply::gated_text("不应显示的迟到回答", started.clone(), release.clone()));
    let db = h.db.clone();
    let agent = h.agent.clone();
    let handle = thread::spawn(move || {
        agent.chat(
            &db,
            &AssistantChatInput {
                request_id: Some("req-cancel-chat".to_string()),
                message: "什么是 Markdown？".to_string(),
                ..Default::default()
            },
        )
    });
    assert!(started.wait(Duration::from_secs(5)));
    assert!(h.agent.cancel_request("req-cancel-chat"));
    release.set();
    let cancelled = handle.join().unwrap().unwrap();
    assert_eq!(cancelled.status, "cancelled");
    assert!(cancelled.answer.is_none());
    assert_eq!(h.agent.active_request_count(), 0);
    let jobs = h.db.list_jobs(Some("agent"), None, 10).unwrap();
    assert!(jobs.iter().any(|job| job.state == "cancelled"));

    // 模型 500：返回错误且不写入任何数据。
    h.server
        .enqueue(Reply::status(500, "{\"error\":{\"message\":\"upstream exploded\"}}"));
    let err = h
        .agent
        .chat(
            &h.db,
            &AssistantChatInput {
                request_id: Some(h.op("chat-500")),
                message: "什么是 Markdown？".to_string(),
                ..Default::default()
            },
        )
        .unwrap_err();
    assert_eq!(err.code, "AGENT_SERVER");
    assert_eq!(count_rows(&h.db, "notes"), 1);
    assert_eq!(count_rows(&h.db, "proposals"), 0);
    assert_eq!(h.db.get_note(&note.id).unwrap().body, "普通便签不应被普通问答改动");

    // 重试成功：只新增一次普通回答，不产生自动重发（2 次请求：取消 + 500），重试为第 3 次。
    h.server.enqueue(Reply::text("重试成功：Markdown 是标记语言。"));
    let retried = h
        .agent
        .chat(
            &h.db,
            &AssistantChatInput {
                request_id: Some(h.op("chat-retry")),
                message: "什么是 Markdown？".to_string(),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(retried.status, "ok");
    assert_eq!(retried.answer.as_deref(), Some("重试成功：Markdown 是标记语言。"));
    assert_eq!(h.server.request_count(), 3);
    assert_eq!(count_rows(&h.db, "notes"), 1);
}

#[test]
fn run_command_general_question_answers_directly_and_polish_still_works() {
    let h = Harness::new();
    h.configure("ondemand");
    h.note_on("2026-12-21", "机密便签内容不应被普通问答检索");
    h.server.enqueue(Reply::text("HTTP 是一种网络协议。"));
    let result = h
        .agent
        .run_command(
            &h.db,
            &AgentTaskInput {
                request_id: Some(h.op("cmd")),
                command: Some("什么是 HTTP？".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(result.task, "chat");
    assert_eq!(result.status, "ok");
    assert_eq!(result.answer.as_deref(), Some("HTTP 是一种网络协议。"));
    let assistant = result.assistant.expect("应携带结构化助手结果");
    assert_eq!(assistant.kind, "chat");
    assert_eq!(h.server.request_count(), 1);
    assert!(!h.server.last_request().body.contains("机密便签内容"));

    // 显式润色仍沿用原受限流程。
    h.server.enqueue(Reply::text("{\"polished\":\"请确认报价单。\"}"));
    let polished = h
        .agent
        .run_command(
            &h.db,
            &AgentTaskInput {
                request_id: Some(h.op("cmd")),
                command: Some("润色：请确认报价单".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(polished.task, "polish");
    assert_eq!(polished.polish.unwrap().polished, "请确认报价单。");
    assert_eq!(h.server.request_count(), 2);
}

#[test]
fn scoped_send_rejects_a_revision_not_in_the_preview() {
    let h = Harness::new();
    h.configure("ondemand");
    let note = h.note_on("2026-12-18", &"报价说明".repeat(110));
    let mut input = AssistantChatInput {
        message: "根据刚才那条记录帮我写回复".into(),
        context_refs: Some(vec![SourceRef::new("note", &note.id, note.version)]),
        ..Default::default()
    };
    let preview = h.agent.chat(&h.db, &input).unwrap().preview.unwrap();
    assert!(preview.items[0].excerpt.contains(&note.body));
    h.db.update_note(&h.op("edit"), &note.id, note.version,
        NotePatch{body:Some("未授权的变更".into()), ..Default::default()}).unwrap();
    input.confirm_context = true;
    let result = h.agent.chat(&h.db, &input).unwrap();
    assert_eq!(result.status, "discarded");
    assert_eq!(h.server.request_count(), 0);
}
