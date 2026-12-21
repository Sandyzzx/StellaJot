# WP-05 交付报告：收尾调度与多窗完善、Release 打包集成、全量门禁回归与发布验收

- 日期：2026-12-20
- 工作包：WP-05（星便签 StellaJot 收官任务包）
- 基线依据：[`StellaJot-v1.2.md`](../StellaJot-v1.2.md)（§5.3、§8.2、§10.2、§10.3）、[`docs/wp01-ocr-report.md`](wp01-ocr-report.md)、[`docs/wp02-core-report.md`](wp02-core-report.md)、[`docs/wp03-ui-report.md`](wp03-ui-report.md)、[`docs/wp04-agent-report.md`](wp04-agent-report.md)
- 本报告：`docs/wp05-release-report.md`
- 所有构建、测试、打包与性能数据均来自本机真实运行输出（Windows 11 AMD64，Ryzen 7 1700X 16 逻辑处理器，rustc/cargo 1.100.1，Node v24.22.3，pnpm 10.34.9，.NET 10.0.404）；未执行 `git commit` / `git push`。

---

## 0. 结论摘要

| 项目 | 实测结果 |
|---|---|
| 一键全量门禁 `scripts/verify-all.ps1` | **退出码 0，`ALL_GATES_PASSED`**：.NET 78 项 + 前端 67 项 + Rust 102 项全部通过；`cargo check --all-targets` 0 警告；IPC 契约 73/73/73 完全一致；三份设计基线 SHA-256 与 `ocr-worker/` 完整性校验通过 |
| 收尾功能 | 本地后台调度器（每日首次持久化变更自动备份 1 次/日、启动温和回收站清理、到期提醒合并去重 + `snooze_reminder` + `reminder:due` 事件）、`ocr.auto_enabled` 真实联动（`skipped` + 手动 `trigger_ocr`）、`set_ai_mode` 升降级双向 `policy:changed`（新增门禁测试确认升级不误杀提案）、`resize_quick_bar(76..=560)` + QuickBar 自适应高度、OCR 写回后智能模式自动分拣与今日卡自动后台准备挂接全部落地 |
| IPC 契约 | **73 / 73 / 73**：`lib.rs::generate_handler!` 73 项 = `commands/mod.rs` 73 个 `#[tauri::command]` = `src/ipc/client.ts` 73 个 `call(...)`；新增 `snooze_reminder`、`check_due_reminders`、`resize_quick_bar` |
| 离线 OCR 资源打包 | `scripts/prepare-release-ocr.ps1` 校验 4 个模型文件大小与 SHA-256 后复制 207 个文件（111.52 MiB）到 `src-tauri/resources/ocr/`；`.gitignore` 已忽略该目录；`tauri.conf.json` 配置 `bundle.resources = { "resources/ocr": "ocr" }`；`resolve_ocr_paths` 支持 `ocr/` 与 `resources/ocr/` |
| Release 编译 | `cargo build --manifest-path src-tauri/Cargo.toml --release` **退出码 0**，耗时 3m56s，产出 `src-tauri/target/release/stellajot.exe`（21,727,232 字节 / 20.72 MiB）；构建脚本自动复制同级 `ocr/` 资源（207 文件 / 111.52 MiB，与发布源逐文件大小一致、exe SHA-256 一致） |
| Tauri 打包 | `pnpm.cmd run tauri build` 完成前端构建与 Release 编译后，在 MSI 打包阶段下载 `wix314-binaries.zip` 超时（`failed to bundle project: timeout: global`）；`--bundles nsis` 下载 `nsis-3.13.zip` 同样超时；**未产出 MSI/NSIS 安装包**。`pnpm.cmd exec tauri build --no-bundle` 退出码 0（63 s） |
| Release 性能（真实） | 10,000 条中文混合检索：两次运行短词“老王” P50 16–18 ms / P95 17–25 ms，长词“确认报价” P50 14–15 ms / P95 14–20 ms（目标 P95 ≤ 150 ms）；真实 `stellajot-ocr.exe` E2E 4/4 通过，`chat_01` 首次识别 `applied=true elapsed_ms=745 batch_ms=746`，5 个检索词全部命中，`unload -> true` |
| 新增门禁测试 | `src-tauri/tests/release_gates.rs` 5 项全部通过（L01 全流程 0 网络、自动备份单日一次 + keep、22:30 静默时段提醒合并去重 + snooze、`ocr.auto_enabled=false` skipped + 手动识别、`set_ai_mode` 双向广播）；前端新增 `src/__tests__/Wp05.test.tsx` 6 项全部通过 |
| 工程纪律 | 三份设计基线 SHA-256 与 WP-04 记录一致；`ocr-worker/` `git status --porcelain -- ocr-worker` 为空；未执行任何 `git commit` / `git push` |

---

## 1. 新增 / 修改文件清单

### 1.1 Rust 与 Tauri（`src-tauri/`）

| 路径 | 类型 | 说明 |
|---|---|---|
| `src-tauri/src/scheduler.rs` | **新增** | 本地后台调度器：`maybe_run_daily_auto_backup(db, now_ms)`、`purge_expired_trash_on_startup`、`check_due_reminders(db, now_ms)`、`snooze_reminder(db, op, item, base, minutes)`、`auto_triage_after_ocr_enabled`、`maybe_spawn_auto_triage_for_ocr`、`local_day_for`、`DueReminder`、`AutoBackupOutcome`、`auto_backup_diagnostics` 及 2 项单元测试 |
| `src-tauri/src/lib.rs` | 修改 | 注册 `scheduler` 模块；`AppState` 改为 `Arc<Database>` / `Arc<OcrService>` / `Arc<AgentService>` + `ocr_kick` 通道 + `shutdown` 标记；`initialize` 执行启动自检 → 温和回收站清理 → 启动后台 OCR 消费线程、每日自动备份线程、写后非阻塞钩子；`setup` 启动到期提醒线程（每 10 s 检查并 emit `reminder:due`）；`Exit` 置位退出标记并关闭 OCR；`resolve_ocr_paths` 抽为纯函数 `ocr_exe_candidates`，新增 `resources/ocr/`、`ocr/`、`src-tauri/resources/ocr/` 候选并加单元测试；`generate_handler!` 注册 3 个新命令（共 73） |
| `src-tauri/src/commands/mod.rs` | 修改 | 新增 `snooze_reminder`、`check_due_reminders`、`resize_quick_bar` 命令；`add_attachment` / `add_attachment_bytes` / `commit_draft_to_note` / `trigger_ocr` 非阻塞 `kick_ocr()`；`run_ocr_jobs` 在 OCR 写回成功后调用 `maybe_spawn_auto_triage_for_ocr` |
| `src-tauri/src/storage/mod.rs` | 修改 | `Database` 新增 `after_write_hook`（`set_after_write_hook` / `notify_after_write`），`execute_idempotent` 提交并广播事件后非阻塞通知调度器（幂等重放不触发）；`set_ai_mode` 保持升降级双向 `policy:changed` 广播 |
| `src-tauri/src/storage/writer.rs` | 修改 | `add_attachment_record` 读取 `ocr.auto_enabled`：关闭时 `ocr_status='skipped'` 且不入队；`commit_draft_to_note` 读取 `ocr.auto_enabled`：转存时若自动识别已开启则把 `skipped` 附件补置 `queued` 并入队，仍关闭则保持 `skipped` |
| `src-tauri/src/window/mod.rs` | 修改 | 新增 `QUICK_BAR_MIN_HEIGHT=76`、`QUICK_BAR_MAX_HEIGHT=560`、`clamp_quick_bar_height`、`fit_quick_bar_in_work_area`、`resize_quick_bar(app, height)`；`position_quick_bar` 保留上次高度并限制在工作区内；新增单元测试 `quick_bar_height_clamp_and_work_area_fit` |
| `src-tauri/tauri.conf.json` | 修改 | `bundle.resources` 改为 `{ "resources/ocr": "ocr" }` |
| `src-tauri/tests/release_gates.rs` | **新增** | 5 项发布门禁测试（详见 §3） |

### 1.2 前端（`src/`）

| 路径 | 类型 | 说明 |
|---|---|---|
| `src/ipc/types.ts` | 修改 | 新增 `DueReminder`；`DomainEventName` 增加 `"reminder:due"` |
| `src/ipc/client.ts` | 修改 | 新增 `snoozeReminder`、`checkDueReminders`、`resizeQuickBar` 三个类型化方法（总计 73）与 `events.onReminderDue` |
| `src/windows/QuickBar.tsx` | 修改 | 导出 `computeQuickBarHeight`（76..=560，非有限值回退 236）；浮动窗口态通过 `ResizeObserver` + `resize` 事件 + 渲染后同步，在内容容器高度变化时调用 `resizeQuickBar`（嵌入主面板不调用）；`skipped` 附件状态文案「已保存 · 自动识别已关闭（可手动识别）」 |
| `src/windows/MainDock.tsx` | 修改 | 新增到期提醒横幅（`checkDueReminders` 挂载补取 + `reminder:due` 事件订阅；支持「完成」「稍后 15 分钟」「查看来源」「关闭」；同一事项合并去重）；新增智能模式 + `ai.auto_scope.background_prep` 自动后台准备挂接（仅今日卡、每条临期待办每个版本最多异步尝试 1 次、卡片默认折叠；纯本地/按需/开关关闭 0 调用） |
| `src/styles/app.css` | 修改 | 新增 `.reminder-banner` 系列样式（琥珀色到期标记，不使用靛紫 AI 语义色） |
| `src/__tests__/Wp05.test.tsx` | **新增** | 6 项前端测试：提醒横幅合并/稍后/完成、`reminder:due` 事件合并与查看来源（便签抽屉/独立待办定位）、`computeQuickBarHeight` 限幅、浮动 QuickBar 调用 `resizeQuickBar` 且嵌入不调用、智能模式自动后台准备正/负例 |
| `src/__tests__/MainDock.test.tsx` | 修改（1 处） | 原「订阅五类领域事件」断言因 MainDock 新增 `reminder:due` 订阅，在期望事件集合中补充 `"reminder:due"`；其余断言与全部既有测试未改 |

### 1.3 脚本、配置与文档

| 路径 | 类型 | 说明 |
|---|---|---|
| `scripts/prepare-release-ocr.ps1` | **新增** | 校验发布目录 `stellajot-ocr.exe` 与 `models/manifest.json`（4 个模型文件存在、字节数、SHA-256），复制到 `src-tauri/resources/ocr/` 并复核 exe 哈希与模型清单 |
| `scripts/verify-all.ps1` | **新增** | 一键全量门禁：.NET Release 构建+78 项测试、前端构建+Vitest、Rust `cargo check --all-targets`（0 警告）+ `cargo test -- --test-threads=1`、IPC 契约三方核对、设计基线 SHA-256 + `ocr-worker` manifest 哈希 + git 洁净检查 |
| `.gitignore` | 修改 | 新增 `src-tauri/resources/ocr/` |
| `README.md` | **新增** | 产品定位、三档 AI 与 `//` 理念、技术栈、目录结构、开发/测试/打包指南、数据主权与隐私承诺 |
| `docs/wp05-release-report.md` | **新增** | 本报告 |

未改动：`StellaJot-v1.2.md`、`StellaJot-design-review.md`、`StellaJot-QuickBar-v1.2.html`、`ocr-worker/` 下全部源码/模型/发布物；未执行 `git commit` / `git push`。

---

## 2. 收尾功能实现摘要

### 2.1 本地后台调度器（`src-tauri/src/scheduler.rs`）

1. **每日首次持久化变更自动备份（v1.2 §8.2）**
   - `Database::execute_idempotent` 在事务提交、释放连接锁并广播领域事件后调用 `after_write_hook`；生产环境钩子只执行 `SyncSender::try_send(())`（容量 1，满则合并信号），**绝不阻塞写路径**。
   - 后台线程 `stellajot-auto-backup` 收到信号后调用 `maybe_run_daily_auto_backup(&db, now_ms())`：按 `app.tz` 计算本地日历日（`local_day_for`），读取 `data.last_auto_backup_day`；当日未执行过则调用一次 `create_backup(None)`（自动读取 `data.backup_keep`，clamp 1..=30，默认 7）；成功/失败都记录 `data.last_auto_backup_day`（单日最多自动尝试 1 次），并写入 `data.last_auto_backup_at/status/dir/error` 诊断设置；失败返回 `AutoBackupOutcome::Failed` 而不中断业务。
   - `maybe_run_daily_auto_backup(db, now_ms)` 为确定性可测入口，`release_gates.rs` 覆盖同日重复跳过、跨日再次备份、`data.backup_keep=2` 只保留 2 份、失败记录 `status=failed` 且当日不重复尝试。
2. **温和的回收站到期清理**
   - `AppState::initialize` 在 `reconcile_on_startup()` 之后调用 `purge_expired_trash_on_startup(&db)`，即 `purge_trash("startup-purge-<uuid>", false)`：仅删除 `deleted_at < now - data.trash_retention_days×86400000` 的记录（默认 30 天），绝不触碰保留期内记录；失败仅打印日志不阻塞启动。
3. **本地到期提醒调度器（v1.2 §5.3）**
   - `check_due_reminders(db, now_ms)` 在单事务内扫描 `deleted_at IS NULL AND status='open' AND remind_at IS NOT NULL AND remind_at <= now_ms` 的 `items`，按 `remind_at, id` 排序合并为一次返回；去重表 `reminders.fired` 记录 `{itemId: remindAtMs}`（持久化，重启后仍生效），同一事项同一 `remind_at` 不重复触发，`remind_at` 改到新时间后到点会再次触发；超过 60 s 的标记 `missed=true` 并带 `overdueMs`；**完全不检查助手静默时段**。
   - Tauri 层：`setup` 启动 `stellajot-reminders` 线程，每 10 s 调用 `check_due_reminders`，非空时 `emit("reminder:due", &Vec<DueReminder>)`；前端挂载时也会主动调用 `check_due_reminders` 补取错过的提醒，二者共享同一去重表，不会重复弹窗。
   - 处置命令 `snooze_reminder(operation_id, item_id, base_version, minutes)`：校验 `minutes ∈ 1..=1440`、待办存在/未删/未完成/`base_version` 一致，设置 `remind_at = now + minutes×60000`、版本 +1、写历史、同步检索投影、失效旧提案、清除该事项已触发去重记录并广播 `item:changed`；幂等重放返回首次结果。
   - 前端 `MainDock` 轻量横幅：同一事项合并展示为一条，提供「完成」（`completeItem` + 撤销 Toast）、「稍后 15 分钟」（`snoozeReminder`）、「查看来源」（打开关联便签抽屉或定位独立待办弹层）与「关闭」。

### 2.2 `ocr.auto_enabled` 真实联动、多窗同步与浮窗自适应

1. **`ocr.auto_enabled` 真实生效**
   - `add_attachment_record`：读取 `ocr.auto_enabled`（默认 `true`）；`true` → `ocr_status='queued'` + `enqueue_ocr_job`；`false` → `ocr_status='skipped'`、不创建作业。
   - `commit_draft_to_note`：转存时再次读取设置；`skipped` 附件在自动识别已开启时补置 `queued` 并入队，仍关闭时保持 `skipped`。
   - Tauri 命令层：`add_attachment`、`add_attachment_bytes`、`commit_draft_to_note`、`trigger_ocr` 在成功返回前调用 `state.kick_ocr()` 非阻塞唤醒 `stellajot-ocr-worker` 后台线程消费队列；手动 `trigger_ocr` 对 `skipped` 附件同样有效（`force=true` 重新排队并置 `queued`）。前端 `AttachmentStrip` 已有「自动 OCR 已关闭」提示与「重新识别」按钮。
2. **多窗口 AI 模式实时同步**
   - `Database::set_ai_mode` 在升级与降级两个方向都推送 `DomainEventName::Policy`（`policy:changed`，载荷 `{id:"ai.mode", version, kind:"policy"}`）；降级仍递增 `policy_version` 并作废全部 `queued` agent 作业与 `pending` 提案，升级不递增、不误杀；`commands::set_ai_mode` 继续调用 `agent.cancel_requests_for_mode(old, new)` 取消不再允许的在途请求。前端 `App` 监听 `policy:changed` 重读设置，所有已挂载窗口即时更新 `aiMode`。
   - 新增 `release_gates.rs::set_ai_mode_broadcasts_policy_changed_on_both_upgrade_and_downgrade` 完整证明升级/降级广播、版本变化、提案/作业存废与幂等重放不重复广播。
3. **浮动 QuickBar 自适应高度**
   - `window::resize_quick_bar(app, height) -> Result<f64>`：高度先经 `clamp_quick_bar_height` 限幅到 `76.0..=560.0` 逻辑像素；读取当前窗口所在显示器工作区（回退主屏/首个可用屏），用 `fit_quick_bar_in_work_area` 在需要时上移窗口并确保不超出工作区；设置逻辑尺寸并返回实际应用高度。
   - `position_quick_bar` 唤起时保留上次高度（限幅并夹在工作区内），不再固定重置为 236。
   - `QuickBar` 在非 `embedded` 态对 `.quickbar-screen` 使用 `ResizeObserver` + `window.resize` + 每次渲染后的内容同步，按 `Math.max(scrollHeight, offsetHeight)` 计算并经 `computeQuickBarHeight` 限幅，变化 ≥1 px 时调用 `api.resizeQuickBar(next)`；嵌入主面板时不调用任何窗口命令。
4. **智能模式细粒度自动触发挂接**
   - OCR 写回后：后台 OCR 线程与 `run_ocr_jobs` 命令对每个 `applied=true` 的结果调用 `maybe_spawn_auto_triage_for_ocr(&db, &agent, attachment_id)`；仅当 `ai.mode == "smart"` 且 `ai.auto_scope.ocr_text == true` 且存在凭据引用时，派生后台线程调用 `agent.run_task(Triage, { trigger:"auto", attachmentId, origin:"ocr_auto" })`。请求仅含 OCR 文字（绝不含原图），完整经过静默时段、每日 20 次上限、并发 1、连续忽略 3 次暂停 7 天、`local_only` 与 Key 门控；拒绝时静默跳过。
   - 查看今日卡：`MainDock` 在 `aiMode === "smart"` 且 `ai.auto_scope.background_prep === true` 时，于今日卡（`selectedDay === today`）从 `todayView.prep` 或 `todayView.dueToday` 选择 **1 条**未完成待办，异步调用 `agentPrep({ trigger:"auto", task:"prep", origin:"today_view_auto" })`；每个 `(itemId, version)` 最多尝试一次；成功时准备卡默认折叠展示；纯本地、按需或开关关闭时 0 调用。静默时段、预算、并发、暂停、`history`/`ocr_text`/`background_prep` 授权与 `local_only` 仍由 `AgentService` 统一门控。

---

## 3. v1.2 §10.3 全量门禁矩阵

> 自动化证据均为本机真实运行通过；「剩余人工实机项」诚实列出自动化无法覆盖的真实桌面/输入法/网络环境部分。

| 编号 | 自动化测试证据（真实通过） | 覆盖结论 | 剩余人工实机验证项 |
|---|---|---|---|
| **L01** | `release_gates::l01_offline_pure_local_full_story`（未设 Key、纯本地，`chat_01.png` → 真实 `stellajot-ocr.exe` → 搜“老王”“报价”命中 OCR 附件与原便签并保留周一日期 → 创建关联待办 → 完成并保留原件/历史 → 助手命令全部 `POLICY_DENIED` 且本地监听端口 `network_hits=0`）；`sidecar_e2e` 4 项；`agent_gates::a01_local_mode_and_missing_key_make_zero_http_requests`；`storage::search::tests::chinese_short_and_long_terms_hit`；`Wp05.test.tsx` QuickBar 截图上传/OCR 状态 | 自动化全链路通过（纯本地、离线 OCR、中文回查、0 网络） | 断网机器上的真实安装包复验（本轮未产出安装包，见 §4.2）；真实剪贴板粘贴截图、界面预览/复制与原图查看器人工点测 |
| **L02** | `QuickBar.test.tsx`（`isComposing` / `keyCode 229` 组合态不提交、失焦保留草稿、Esc 仅隐藏、丢弃草稿才删除）；`NoteCard.test.tsx`（自动保存状态、失焦刷盘、版本冲突比较/覆盖/另存）；`core_flows::operation_id_replay_and_version_conflict`、`concurrent_same_operation_id_and_same_base_version`（6/8 线程并发）；`storage::attachments::tests::draft_attachment_moves_to_note_atomically` | 逻辑层全部通过 | **Windows 真机微软拼音/第三方中文输入法**选词回车与连续输入回归；强杀进程后已确认内容恢复；**模拟磁盘写满**故障注入（本机未做）与失败重试文案人工核对 |
| **L03** | `schedule::calendar::tests::l03_day_boundary_and_rollover`（23:59 / 00:01 / 01:30 / 04:00）、`sleep_three_days_recomputes_once_without_duplicates`（休眠三天不重复）、`fixed_event_never_moves_to_today`（固定事件不搬移）、`defer_changes_only_plan_and_invalidates_proposal`；`core_flows` / `MainDock.test.tsx` 今日卡与切日历史 | 自动化通过 | 实机系统休眠/唤醒与跨零点长时间挂机复验（可选） |
| **L04** | `core_flows::l04_two_window_conflict_old_proposal_and_undo_conflict`（双窗口同段冲突 `VERSION_CONFLICT` + `currentVersion`、旧提案失效、采纳→撤销→再采纳冲突、后续手改 `UNDO_CONFLICT`）；`NoteCard.test.tsx` 冲突比较栏与「保留我的并覆盖保存 / 放弃本地采用最新 / 另存为新便签」；`domain_events_carry_only_id_version_kind_and_only_after_commit` | 自动化通过 | 真实双窗口同时打开同一便签的人工点测（主面板抽屉 + 独立窗口） |
| **L05** | `core_flows::l05_independent_item_proposals_invalidated_by_complete_and_defer`；`agent_gates::a04_standalone_item_prep_proposal_dedupe_adopt_and_invalidation`（独立待办 `note_id=NULL` 准备提案、去重、采纳、完成/改期/删除失效）；`sidecar_e2e::real_sidecar_skips_deleted_attachment_without_ocr_or_index`（删除后迟到 OCR 不回填、不重建索引）；`storage::attachments::tests::late_ocr_after_delete_is_discarded_without_index`；`release_gates::ocr_auto_enabled_false_marks_skipped_and_allows_manual_trigger` | 自动化通过 | 独立便签窗口中查看准备卡与来源回跳的人工点测 |
| **A01** | `agent_gates.rs` 6 项 A01 测试（纯本地 0 请求；按需仅显式触发；智能静默 22:30/07:00 拦截 auto 且 explicit 照常；每日 20 次上限不可被显式请求绕过；细分授权 + 自动并发 1 `AUTO_BUSY`；连续忽略 3 次暂停 7 天 + 手动恢复）；`scheduler::tests::auto_triage_after_ocr_requires_smart_mode_scope_and_key_ref`、`auto_spawn_triage_returns_false_when_disabled`；`Wp05.test.tsx` 自动后台准备正/负例；`AgentUI.test.tsx` 纯本地零 AI 元素回归 | 自动化通过（真实本机 Mock HTTP 抓包） | 真实桌面三档切换、手输 `//`、粘贴代码/URL 不误触、空指令、取消的人工走查 |
| **A02** | `agent_gates.rs` 4 项 A02 测试（慢响应期间切纯本地 → `discarded` 无写入；期间删源/标仅本地 → `discarded`；主动取消 → `cancelled`；仅本地来源与图片字节 0 外发、`exclude_source_ids` 剔除生效）；`release_gates::set_ai_mode_broadcasts_policy_changed_on_both_upgrade_and_downgrade`；`AgentUI.test.tsx` 范围核对条删减/取消/迟到结果忽略 | 自动化通过 | 多窗口真实切模式时观察各窗口隐藏/取消在途请求（依赖真实 WebView2 窗口） |
| **A03** | `agent_gates.rs`（恶意 OCR 文本仅产生受限提案、无越权写入、`deny_unknown_fields` 拒绝额外字段；超时/500/401/402/429/非法 JSON 各恰好 1 次请求、0 提案、原文不变、无自动重试；重复返回去重不重复建项；分拣逐项采纳可撤销、删源失效）；`agent::tasks::tests` 4 项 | 自动化通过（本机 Mock Server 抓包） | **真实 DeepSeek 兼容端点冒烟**（需用户自行配置 Key 后手动执行）：连接测试、`//润色`、`//找`、`//帮我准备`、智能自动分拣；核对默认模型名 `deepseek-flash` 与真实 401/402/429/超时文案 |
| **A04** | `agent_gates.rs` 3 项 A04 测试（抓包仅发送选中句与风格；`暂按→已确定`、删 `不要`、`6%→8%`、`16:00→18:00` 事实警告；旧选区 `VERSION_CONFLICT` 不可覆盖；凭据掩码/清除/降级/测试连接仅 `ping`；独立待办前置）；`agent::diff::tests` 4 项、`credentials::tests` 3 项；`NoteCard.test.tsx` / `AgentUI.test.tsx` 润色复制与替换分离、4 秒撤销；`SettingsDrawer.test.tsx` 掩码与密码框 | 自动化通过 | 真实 Windows 凭据管理器写入/重启读取/清除无残留；真实端点润色结果与复制/替换人工核对 |
| **V01** | `OrbitRim` / `QuickBar.test.tsx`（减少动效隐藏弧光保留星标与静态边线、失焦/隐藏/取消停止、纯本地无 AI 视觉）；`App.test.tsx`（亮暗色与减少动效令牌）；`Wp05.test.tsx` QuickBar 自适应高度（`resizeQuickBar` 420/560 限幅与嵌入不调用）；`window::tests::quick_bar_height_clamp_and_work_area_fit` | 自动化通过（DOM/逻辑层） | **真实 WebView2 视觉与性能点测**：亮暗色、长输入、150% 缩放、系统“减少动态效果”、沿边光束平滑转弯与文字不跳动、隐藏即停 |
| **R01** | `core_flows::r01_backup_and_restore_into_empty_dir_preserves_truth`（备份→空目录还原→原文/图片/独立待办/来源/提醒一致、索引可重建、运行中队列不入备份、既有目录替换保留 `pre-restore-*` 快照）；`r01_tampered_or_incomplete_backup_is_rejected_without_touching_target`；`backup_retention_keeps_latest_seven_by_manifest_time`；`markdown_export_excludes_local_only_by_default_and_includes_on_request`；`wp03_extensions::create_backup_honors_data_backup_keep_and_list_backups_reports_entries`；`release_gates::scheduler_daily_auto_backup_runs_once_per_day_and_honors_keep` | 自动化通过 | 设置页恢复向导真实操作 + 重启切换数据目录的人工复验（当前恢复命令拒绝覆盖活动数据目录，需重启前切换 `STELLAJOT_DATA_DIR`） |

---

## 4. Release 构建、打包与性能实测

### 4.1 离线 OCR 资源准备

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\prepare-release-ocr.ps1
# [prepare-release-ocr] OK: verified 4 model files; copied 207 files (111.52 MiB) to D:\StellaJot\src-tauri\resources\ocr
```

- 源目录 `ocr-worker/publish/win-x64`：207 个文件，**116,935,249 字节（111.52 MiB）**，其中 `models/` 5 个文件（4 个模型 + manifest）**7,367,353 字节（7.03 MiB）**。
- 复制到 `src-tauri/resources/ocr/` 后逐文件大小与 exe SHA-256 复核一致；`stellajot-ocr.exe` SHA-256 = `98ADA29CEC442B3C72A7BCEFA87FF6EB793D3E18C997C2F9AA8708F044B53C21`。
- `src-tauri/tauri.conf.json` 配置 `"resources": { "resources/ocr": "ocr" }`；`cargo build --release` 后 Tauri 构建脚本自动把资源复制到 `src-tauri/target/release/ocr/`（207 文件 / 111.52 MiB，与源目录逐文件大小一致）。

### 4.2 Release 编译与 Tauri 打包实测

| 命令 | 结果 | 耗时 | 产物 / 失败原因（真实输出） |
|---|---|---|---|
| `cargo build --manifest-path src-tauri/Cargo.toml --release` | **退出码 0** | 3m56s（236.8 s） | `src-tauri/target/release/stellajot.exe`：**21,727,232 字节（20.72 MiB）**；同级 `ocr/` 207 文件（111.52 MiB） |
| `pnpm.cmd run tauri build`（先按约定把 cargo 加入 PATH） | 退出码 1（仅安装包阶段失败） | 99.1 s | `beforeBuildCommand` 前端构建通过；Release 编译 1m04s；`Built application at: D:\StellaJot\src-tauri\target\release\stellajot.exe`；随后 MSI 打包失败：<br>`Downloading https://github.com/wixtoolset/wix3/releases/download/wix3141rtm/wix314-binaries.zip`<br>`failed to bundle project: \`timeout: global\`` |
| `pnpm.cmd exec tauri build --bundles nsis` | 退出码 1（仅安装包阶段失败） | 86.2 s | `Patching ... with bundle type information: nsis` 后下载失败：<br>`Downloading https://github.com/tauri-apps/binary-releases/releases/download/nsis-3.13/nsis-3.13.zip`<br>`failed to bundle project: \`timeout: global\`` |
| `pnpm.cmd exec tauri build --no-bundle` | **退出码 0** | 63 s | `Built application at: D:\StellaJot\src-tauri\target\release\stellajot.exe` |

**说明（如实记录）**：

- 本机 `%LOCALAPPDATA%\tauri` 不存在，未预装 WiX/NSIS 工具链；Tauri CLI 尝试从 GitHub 下载 `wix314-binaries.zip` 与 `nsis-3.13.zip` 均网络超时（`timeout: global`），因此 **未产出 MSI/NSIS 安装包**，`src-tauri/target/release/bundle` 目录不存在。
- 另注：直接运行 `pnpm.cmd run tauri build` 若未把 `%USERPROFILE%\.cargo\bin` 加入 PATH，会报 `failed to run 'cargo metadata' ... program not found`；按本任务约定先执行 `$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"` 后即进入上述编译/打包流程。
- 无安装包时的可部署形态已确认完整：`src-tauri/target/release/stellajot.exe` + 同级 `ocr/`（`stellajot-ocr.exe` 与 `models/`）；`resolve_ocr_paths` 优先解析可执行文件同级 `ocr/` 与 `resources/ocr/`，无需环境变量、无需联网下载模型。
- 如需产出真实安装包，在可访问 GitHub 或已预装 WiX/NSIS 的构建机上重新执行 `pnpm.cmd exec tauri build`（或 `--bundles nsis` / `--bundles msi`）即可，无需改动代码。

### 4.3 体积表（真实测量）

| 组成 | 文件数 | 字节数 | 体积 | 说明 |
|---|---:|---:|---:|---|
| `src-tauri/target/release/stellajot.exe` | 1 | 21,727,232 | 20.72 MiB | Rust Release 主程序（含前端 `dist` 资源） |
| 离线 OCR 资源 `ocr/` | 207 | 116,935,249 | 111.52 MiB | 其中模型 5 文件 7,367,353 字节（7.03 MiB），运行库/应用 109,567,896 字节（104.49 MiB） |
| **可部署合计（未压缩）** | 208 | 138,662,481 | **132.24 MiB** | exe + 同级 `ocr/`；未计用户数据目录 |
| 前端 `dist/` | 3 | 416,152 | 0.40 MiB | `index.html` 0.46 kB、CSS 40.91 kB（gzip 7.86 kB）、JS 374.78 kB（gzip 112.84 kB） |
| `src-tauri/resources/ocr/` | 207 | 116,935,249 | 111.52 MiB | 打包输入，已加入 `.gitignore`，不入库 |
| MSI / NSIS 安装包 | 0 | — | — | 未产出（WiX/NSIS 下载超时） |

> 注：WP-01 报告记录发布目录为 116,935,229 字节（111.52 MiB），本次对当前 `ocr-worker/publish/win-x64` 实测为 116,935,249 字节（相差 20 字节，MiB 显示相同）；`src-tauri/resources/ocr` 与 `src-tauri/target/release/ocr` 均与当前发布目录逐文件一致。`ocr-worker/` 未作任何修改。

### 4.4 Release 性能实测（对照 v1.2 §10.2）

**10,000 条中文混合记录检索基准**（`cargo test --release --lib storage::search::tests::ten_thousand_record_chinese_search_benchmark -- --nocapture`，31 次/项，`limit=50`）：

| 运行 | seed | 短词“老王”(2 字) min / P50 / P95 | 长词“确认报价”(4 字) min / P50 / P95 | 判定（P95 ≤ 150 ms） |
|---|---:|---|---|---|
| Release 第 1 次 | 500 ms | 15 / **16** / **17 ms** | 13 / **14** / **14 ms** | 通过 |
| Release 第 2 次 | 591 ms | 16 / **18** / **25 ms** | 13 / **15** / **20 ms** | 通过 |

（原始输出第 1 次：`10k 中文检索基准（真实计时，31 次/项）：seed=500ms, 短词“老王”(2字) min=15ms P50=16ms P95=17ms; 长词“确认报价”(4字) min=13ms P50=14ms P95=14ms`；第 2 次：`seed=591ms, 短词“老王”(2字) min=16ms P50=18ms P95=25ms; 长词“确认报价”(4字) min=13ms P50=15ms P95=20ms`。）

**真实 `stellajot-ocr.exe` Release E2E**（`cargo test --release --test sidecar_e2e -- --nocapture --test-threads=1`）：

- 4 项全部通过（0 失败，2.38 s）：
  - `real_sidecar_e2e_chat_01_ocr_search_and_unload`：health `engine=RapidOcrNet 4.2.0 model_set=PP-OCRv6Tiny model_version=pp-ocrv6-tiny models_ok=true model_status=ok loaded=false idle_timeout_sec=90`；`ocr job: applied=true elapsed_ms=745 batch_ms=746 reason=None`（含首次模型加载）；识别 7 行；搜索 `老王` 1 命中、`报价` 2 命中、`报价单` 1、`确认报价` 1、`老王 报价` 1，全部 `attachment_hit=true`；`unload -> true`。
  - `real_sidecar_invalid_image_marks_failed_and_preserves_original`：坏图 `applied=false`、`OCR_FAILED`、原图保留、可重新入队。
  - `real_sidecar_skips_deleted_attachment_without_ocr_or_index`：已删附件 `attachment_deleted` 不调用引擎、不写回、不重建索引；丢弃草稿取消作业。
  - `late_ocr_result_after_manual_edit_keeps_manual_text`：人工修订不被迟到结果覆盖。
- 说明：OCR 识别耗时随机器负载与首次模型加载波动（WP-02/03 debug 记录为 763–6387 ms）；本次 Release 为单次实测值 745 ms（worker 自报） / 746 ms（含批处理墙钟）。

**v1.2 §10.2 其余指标（本轮未重测，诚实标注）**：预热快捷框 P95 ≤ 80 ms、短文本保存 P95 ≤ 100 ms、截图反馈 P95 ≤ 100 ms、四种资源状态对比等需要真实 GUI 会话与固定测试机多轮统计，本轮仅完成 10k 检索与真实 OCR E2E 的 Release 实测；其余保留为真机验收项，不宣称达标。

---

## 5. 三端测试总计与一键复验

### 5.1 测试总计

| 端 | 测试命令 | 结果 | 构成 |
|---|---|---|---|
| .NET `ocr-worker` | `dotnet test ocr-worker\StellaJot.OcrWorker.sln -c Release` | **78 通过 / 0 失败 / 0 跳过**（约 15–18 s） | 单元 + manifest + 17 黑盒 E2E（WP-01 基线保留） |
| 前端 Vitest | `pnpm.cmd test` | **7 文件 / 67 通过 / 0 失败** | App 2、QuickBar 14、MainDock 8、NoteCard 9、SettingsDrawer 8、AgentUI 20（既有 61 项保留，其中 MainDock 1 项事件集合断言补充 `reminder:due`）+ 新增 `Wp05.test.tsx` 6 |
| Rust | `cargo test --manifest-path src-tauri\Cargo.toml -- --test-threads=1` | **102 通过 / 0 失败 / 0 忽略** | 库内单测 59（WP-04 基线 55 + `lib.rs` 资源候选 1 + `window` 快捷框限幅 1 + `scheduler` 2）、`release_gates.rs` 5（新增）、`agent_gates.rs` 17、`core_flows.rs` 13、`sidecar_e2e.rs` 4、`wp03_extensions.rs` 4 |
| **合计** | — | **247 项全部通过** | — |

### 5.2 一键验收脚本真实输出摘要

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\verify-all.ps1
```

```text
== 1/5 .NET ocr-worker Release build + tests ==
[dotnet-build] OK (exit=0)   已成功生成，0 个警告，0 个错误
[dotnet-test]  OK (exit=0)   已通过! - 失败: 0，通过: 78，已跳过: 0，总计: 78
[dotnet] verified 78 tests reported

== 2/5 Frontend build + Vitest ==
[pnpm-build] OK (exit=0)   ✓ 50 modules transformed; dist/index.html 0.46 kB, CSS 40.91 kB, JS 374.78 kB; ✓ built in 1.32s
[pnpm-test]  OK (exit=0)   Test Files 7 passed (7); Tests 67 passed (67)
[vitest] verified 67 tests passed

== 3/5 Rust cargo check (0 warnings) + cargo test ==
[cargo-check] OK (exit=0)  Finished dev profile ... ; [cargo-check] verified 0 warnings
[cargo-test]  OK (exit=0)  [cargo-test] verified 102 tests passed

== 4/5 IPC contract consistency ==
[ipc] RUST_HANDLER=73 RUST_DEFINED=73 TS_CLIENT=73 MATCH=identical

== 5/5 Design baseline SHA-256 + ocr-worker integrity ==
[baseline] StellaJot-v1.2.md 449DE5B4B67206A021350EFB2D24F12C2F33CE9CFBDEE083A9E4B7BC9BBCE67A (match)
[baseline] StellaJot-design-review.md BFE0F308E73B7B085381D4DE5D064B9D16A5B5ABE5B5292C3A1FD7E40AE4A785 (match)
[baseline] StellaJot-QuickBar-v1.2.html 4FAE1CE01CFD856DE237DBDBCC8B26D09059383C0B696DC2CF23B5BE31C162E7 (match)
[ocr-worker] manifest verified: 4 model files match size + sha256
[ocr-worker] published sidecar present: stellajot-ocr.exe sha256=98ADA29CEC442B3C72A7BCEFA87FF6EB793D3E18C997C2F9AA8708F044B53C21
[ocr-worker] git status clean (0 changes)

ALL_GATES_PASSED
```

---

## 6. 交付就绪评估

| 维度 | 状态 | 说明 |
|---|---|---|
| 收尾功能（调度器 / `ocr.auto_enabled` / 模式同步 / 浮窗自适应 / 智能自动触发） | **就绪** | 代码、IPC、前端与自动化测试全部落地；`verify-all.ps1` 全绿 |
| 三端自动化回归 | **就绪** | 247 项测试全部通过（.NET 78 + 前端 67 + Rust 102）；`cargo check --all-targets` 0 警告 |
| Release 编译 | **就绪** | `cargo build --release` 成功，`stellajot.exe` 20.72 MiB，同级 `ocr/` 111.52 MiB 资源复制一致 |
| Release 性能 | **关键指标通过** | 10k 中文检索 P95 17–25 ms（目标 ≤ 150 ms）；真实 OCR E2E 4/4 通过，首次识别 745 ms |
| Windows 安装包（MSI/NSIS） | **受环境网络阻塞，未产出** | Tauri CLI 下载 WiX/NSIS 工具超时；需在可访问 GitHub 或预装工具链的构建机复跑 `tauri build` |
| 真机 GUI / 输入法 / 凭据管理器 / 真实模型端点 | **待人工点测** | 见 §7 五分钟检查清单；自动化已覆盖逻辑层与抓包层，但不能替代真实 WebView2、微软拼音、Windows Credential Manager 与真实 DeepSeek 端点 |

**总体判定**：代码与自动化门禁层面**满足收官放行条件**；纯本地核心流程与离线 OCR 已由自动化全链路验证。由于本机未产出安装包且真实桌面/输入法/凭据管理器/真实模型端点尚未人工点测，**对外宣称「完整首版已达标」前需完成 §7 的真机五分钟点测**，并在联网构建机补出安装包后做一次断网安装复验（L01 实机版）。

---

## 7. 需用户在 Windows 真机最后手工点测的 5 分钟检查清单

1. **启动与纯本地（1 分钟）**：在 `src-tauri\target\release\` 直接双击 `stellajot.exe`（同级需保留 `ocr\` 目录；或用 `tauri build` 产出的安装包）。确认无登录/无 Key 配置弹窗、默认「纯本地模式」；托盘图标存在；`Alt+Space` 唤起快捷浮窗（若冲突，托盘菜单「快捷输入」仍可用）。
2. **截图 → 离线 OCR → 搜索 → 待办（1 分钟）**：在快捷框粘贴 `tests\ocr\samples\chat_01.png`，确认缩略图「已保存 · OCR 已入队」并自动完成识别；保存后在主面板搜「老王」「报价」，点击命中可看原图/行框；创建关联待办并勾选完成，回查周一原件与完成历史仍在。
3. **提醒与多窗口（1 分钟）**：新建一个 1–2 分钟后提醒的待办，最小化主面板等待到点，确认弹出合并提醒横幅（22:00 后也照常触发）；依次点「稍后 15 分钟」「查看来源」「完成」；在设置切三档模式，观察主面板与独立便签窗口即时同步（纯本地隐藏所有 AI 元素）。
4. **输入法与草稿（1 分钟）**：用微软拼音/常用第三方输入法在快捷框连续输入并选词回车（不应误提交）；按 Esc 仅隐藏、重开草稿仍在；粘贴 `// 注释` 与 `https://example.org` 原样保存；手输 `//` 进入星标/流光指令态。
5. **打包与备份（1 分钟）**：在设置 → 数据与备份点「立即备份」并查看列表；确认 `%APPDATA%\com.stellajot.desktop\backups\`（或 `STELLAJOT_DATA_DIR` 指定目录）出现 `backup-*` 与清单；在可联网机器执行 `pnpm.cmd exec tauri build` 产出安装包后断网安装复验第 1–4 步；如已配置真实 DeepSeek Key，手动点「测试连接」与 `//润色：今天四点前能确认报价吗？税率暂按 6%。` 核对返回与事实提示。

---

## 8. 已知限制与未验证项（诚实边界）

1. **安装包未产出**：本机无预装 WiX/NSIS，下载超时；仅验证了 `stellajot.exe + ocr/` 可部署布局与 `tauri build --no-bundle`。未验证 MSI/NSIS 安装、开始菜单/卸载、签名与安装包压缩后体积。
2. **未做真实 GUI 自动化/点测**：自动化覆盖了 Rust 真实数据库/子进程、本机 Mock HTTP 抓包与 jsdom 组件测试；真实 WebView2 渲染、系统托盘、全局快捷键、多显示器拔插/DPI、微软拼音与第三方输入法需按 §7 人工确认。
3. **Windows 凭据管理器与真实模型端点未在自动化中调用**：测试使用 `MemoryCredentialStore` 与本机 Mock Server，避免污染系统凭据与访问外网；真实 `keyring` 持久化与 DeepSeek 端点需用户手动冒烟。
4. **OCR 样本边界**：离线 OCR 质量基准来自 27 张受控合成样本（WP-01），不等同于 ≥100 张真实多样截图与 Tiny/Small 对照；真实截图噪声下指标可能低于报告值。
5. **性能数据范围**：Release 实测仅覆盖 10k 检索与真实 OCR E2E 单次运行；§10.2 其余时延/资源指标（快捷框预热、保存时延、截图预览、四种资源状态）未在本轮重测。
6. **自动备份与提醒的实机行为**：调度逻辑由确定性测试覆盖；真实进程长期运行下的后台线程唤醒、休眠恢复后的合并提醒与每日自动备份目录落盘需真机观察确认。
7. **默认模型名**：`ai.model = "deepseek-flash"` 为 WP-04 约定默认值，发布前应按 DeepSeek 官方最新模型表回归可用模型名与定价。
8. **Native AOT 未通过**：受本机缺少 MSVC C++ 链接器阻塞（WP-01）；当前 OCR 采用常规自包含发布（111.52 MiB）。
9. **`local_only` 不是加密**：数据库与附件明文存放，仅受操作系统账户权限保护。
10. **自动后台准备的授权边界**：智能模式开启 `background_prep` 后，若待办存在本地关键词关联的历史便签/OCR 片段，仍需同时开启 `history` / `ocr_text` 授权，否则门控返回 `SCOPE_NOT_AUTHORIZED` 并静默跳过（0 请求）；这是设计内的最严格限制，不是故障。

---

## 9. Master Agent 验收命令

```powershell
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Set-Location D:\StellaJot

# 1) 一键全量门禁（期望退出码 0，ALL_GATES_PASSED）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\verify-all.ps1

# 2) 离线 OCR 资源准备（期望 4 model files verified; 207 files / 111.52 MiB）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\prepare-release-ocr.ps1

# 3) Release 编译（期望退出码 0；src-tauri\target\release\stellajot.exe + 同级 ocr\）
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
cargo build --manifest-path src-tauri\Cargo.toml --release --color never

# 4) Release 性能复测（10k 中文检索 + 真实 OCR E2E）
cargo test --manifest-path src-tauri\Cargo.toml --release --lib storage::search::tests::ten_thousand_record_chinese_search_benchmark -- --nocapture
cargo test --manifest-path src-tauri\Cargo.toml --release --test sidecar_e2e -- --nocapture --test-threads=1

# 5) 仅运行 WP-05 新增门禁（Rust 5 项 + 前端 Wp05 6 项）
cargo test --manifest-path src-tauri\Cargo.toml --test release_gates -- --nocapture --test-threads=1
pnpm.cmd exec vitest run src/__tests__/Wp05.test.tsx
```

验收对照：`scripts/verify-all.ps1` 全绿（.NET 78 / 前端 67 / Rust 102 / IPC 73 / 基线保护）；`cargo build --release` 成功且 Release 性能数据可复现；门禁矩阵完整、如实标注未产出安装包与人工点测项；三份设计基线与 `ocr-worker/` 0 改动，未执行 `git commit` / `git push`。
