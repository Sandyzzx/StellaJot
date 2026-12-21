# WP-02 核心原生层交付报告（存储 / 日程 / OCR 宿主 / 类型化 IPC）

- 日期：2026-12-20
- 工作包：WP-02（StellaJot 最小 Tauri 2 + React + TypeScript + Vite 工程与 Rust 核心）
- 规范依据：[`StellaJot-v1.2.md`](../StellaJot-v1.2.md)（§7–§9、附录 A、附录 B）、[`ocr-worker/PROTOCOL.md`](../ocr-worker/PROTOCOL.md)
- 上游交付：[`docs/wp01-ocr-report.md`](wp01-ocr-report.md)（离线 OCR sidecar 与发布物）
- 本报告：`docs/wp02-core-report.md`

---

## 0. 结论摘要

| 项目 | 结果 |
|---|---|
| 前端构建 | `pnpm.cmd run build`（`tsc --noEmit` 严格模式 + Vite 6.4.6）通过，`✓ built in 1.44s`，产物 `dist/index.html`、`dist/assets/index-td9EeL7L.css`、`dist/assets/index-CVEPQYwE.js` |
| Rust 编译检查 | `cargo check --manifest-path src-tauri/Cargo.toml --color never` **退出码 0，0 错误 0 警告** |
| Rust 自动测试 | `cargo test --manifest-path src-tauri/Cargo.toml -- --nocapture --test-threads=1` **52 通过 / 0 失败 / 0 忽略**：库内单测 35、`tests/core_flows.rs` 13、`tests/sidecar_e2e.rs` 4（另 2 个空测试目标：main 0、doc 0） |
| 中文混合检索（10,000 条） | 真实计时 31 次/项：2 字短词“老王” **P50 20 ms / P95 20 ms**；4 字长词“确认报价” **P50 2 ms / P95 2 ms**（阈值均为 P95 ≤ 150 ms，通过） |
| 中文必命中样例 | `老王`、`报价`、`报价单`、`确认报价`、`老王 报价` 在数据集测试与真实 OCR 附件 E2E 中全部命中 |
| 真实 OCR sidecar E2E | 直接运行 `ocr-worker/publish/win-x64/stellajot-ocr.exe` + `tests/ocr/samples/chat_01.png`：health `RapidOcrNet 4.2.0 / PP-OCRv6Tiny / pp-ocrv6-tiny / models_ok=true / loaded=false`；识别写回 `applied=true`，`elapsed_ms=2257`，7 行文字；5 个检索词全部命中该附件；`unload -> true`；损坏图片标记 `OCR_FAILED` 且保留原图 |
| 幂等与并发 | 同一 `operationId` 重放返回首次结果且不新增任何行；6 线程同 `operationId` 只落 1 条；8 线程同 `baseVersion` 竞争恰好 1 个成功、7 个 `VERSION_CONFLICT` 且带 `currentVersion` |
| 撤销 / L04 / L05 / R01 | 撤销（恢复、检索回退、级联软删除、后续手改 `UNDO_CONFLICT`）通过；L04 双窗口冲突、旧提案失效、采纳→撤销→pending→再采纳冲突全部通过；L05 独立待办完成/改期使提案失效、删除后 OCR 不回填通过；R01 备份→空目录还原→既有目录替换（`pre-restore-*` 快照）、篡改/缺失/清单损坏拒绝且不留暂存、9 次备份只保留最新 7 份，全部通过 |
| 基线保护 | `StellaJot-v1.2.md`、`StellaJot-design-review.md`、`StellaJot-QuickBar-v1.2.html` SHA-256 与开工前一致；`ocr-worker/` 364 个源文件/模型文件哈希全部一致；未创建任何 git 提交 |

---

## 1. 环境与范围

### 1.1 实测环境

| 项 | 值 |
|---|---|
| 操作系统 | Microsoft Windows 11 专业版 Insider Preview 10.0.26320，AMD64 |
| 处理器 | AMD Ryzen 7 1700X Eight-Core Processor，16 个逻辑处理器 |
| Rust 工具链 | `rustc 1.100.1 (20ddd0171 2026-11-25)` / `cargo 1.100.1 (3acc79c0c 2026-11-05)`，MSVC 目标 |
| Node / pnpm | Node.js `v24.22.3`，pnpm `10.34.9` |
| 前端工具链 | Vite `6.4.6`、React 19、TypeScript `~5.7.2`、`@tauri-apps/api ^2`、`@tauri-apps/cli ^2` |
| Rust 依赖（直接） | `tauri 2`、`rusqlite 0.32`（`bundled`、`backup`、`functions`、`serde_json`，内置 SQLite 启用 FTS5 trigram）、`serde`/`serde_json`、`chrono 0.4`、`chrono-tz 0.10`、`sha2 0.10`、`uuid 1`（v4）、`thiserror 2`；dev：`tempfile 3` |
| 正则依赖 | **无**。`Cargo.toml` 没有 `regex` 直接依赖；自然语言时间解析为手写字符扫描（`Cargo.lock` 中出现的 `regex*` 仅为 Tauri 生态的传递依赖） |
| 应用标识 | `com.stellajot.desktop`（`src-tauri/tauri.conf.json`） |

### 1.2 范围

本工作包交付：可构建的最小 Tauri 2 + React + TypeScript + Vite 工程骨架、`src/ipc/` 类型化 IPC 客户端（43 个命令与 5 个领域事件的类型）、Rust 核心（SQLite 单写连接存储、FTS5 trigram 中文检索、幂等/版本冲突/撤销、提案、回收站、备份/恢复/Markdown 导出、日程 rollover 与自然语言解析、OCR sidecar 宿主与队列），以及真实数据库/真实子进程的自动化测试。

未改动：`StellaJot-v1.2.md`、`StellaJot-design-review.md`、`StellaJot-QuickBar-v1.2.html`、`ocr-worker/` 下所有源码、模型与发布物；未执行 `git init` 或任何 `git commit`。

---

## 2. 交付物清单

### 2.1 前端与工程配置

| 路径 | 说明 |
|---|---|
| `package.json` / `pnpm-lock.yaml` | 前端依赖与脚本：`dev` / `build`（`tsc --noEmit && vite build`）/ `preview` / `tauri` |
| `tsconfig.json` | 严格模式：`strict`、`noUnusedLocals`、`noUnusedParameters`、`noFallthroughCasesInSwitch`、`noUncheckedIndexedAccess`、`isolatedModules` |
| `vite.config.ts` | React 插件；固定开发端口 1420；忽略 `src-tauri/**` 与 `ocr-worker/**` 监听；`dist` 输出 |
| `index.html` | Vite 入口页（根节点 `#root`，加载 `/src/main.tsx`） |
| `src/main.tsx` | React 挂载入口 |
| `src/App.tsx` | WP-02 联调壳子：启动并行调用 `api.bootstrap()` / `api.todayView()` / `api.listNotes()`；订阅 `note:changed`、`item:changed`、`ocr:done`、`policy:changed` 后重取；提供“随手记”新建便签（Enter 提交、输入法组合期间不误提交）、今日视图分组展示、本地搜索框与命中摘要、`api.ocrHealth()` 诊断面板，并演示 `IpcError` 结构化错误（含 `currentVersion`）；不包含 WP-03 的正式 QuickBar / MainDock / NoteCard / SettingsDrawer |
| `src/styles.css` | 联调壳子样式（浅色/暗色变量、响应式网格与基础排版） |
| `src/ipc/types.ts` | 全部 IPC DTO 的 TypeScript 类型（与 Rust `serde(rename_all = "camelCase")` 对齐），含 `OcrHealth`、`ParsedCandidate.remindAt`、`ChangeEvent`、`DomainEventName` 等 |
| `src/ipc/client.ts` | 类型化 `api` 对象：43 个命令一一对应 `lib.rs` 的 `generate_handler!`（脚本核对 43/43，无缺漏无多余）；`IpcError.from` 解析结构化错误；`subscribe` 封装 `note:changed` / `item:changed` / `ocr:done` / `proposal:changed` / `policy:changed` |
| `.gitignore` | 原有 .NET 规则之外新增 Node（`node_modules/`、`dist/` 等）与 Rust/Tauri（`target/`、`src-tauri/target/`、`src-tauri/gen/` 等）及本地运行数据（`*.db`、`*.db-wal`、`*.db-shm`、`.stellajot-data/` 等） |

### 2.2 Tauri 壳与 Rust 核心（`src-tauri/`）

| 路径 | 行数（约） | 说明 |
|---|---|---|
| `src-tauri/Cargo.toml` / `Cargo.lock` | — | 手写 manifest（无 `regex`）；库名 `stellajot_lib`（`rlib` 供集成测试直接调用），二进制 `stellajot` |
| `src-tauri/build.rs` / `src-tauri/tauri.conf.json` / `src-tauri/capabilities/default.json` | — | Tauri 2 构建脚本；`identifier=com.stellajot.desktop`、窗口 `main`、CSP、图标；默认能力仅 `core:default` |
| `src-tauri/icons/` | — | Tauri 默认图标集（由 `tauri icon` 生成，含 `icon.ico` / `icon.icns` / PNG） |
| `src-tauri/src/main.rs` | 4 | 调用 `stellajot_lib::run()` |
| `src-tauri/src/lib.rs` | 219 | `AppState`（`Database` + `OcrService`）；启动时 `Database::open` + `reconcile_on_startup`；`TauriEventSink` 仅把 `{id, version, kind}` 广播到前端事件名；数据目录与 OCR 路径解析（环境变量→资源目录→exe 同级→仓库开发路径）；43 个命令的 `generate_handler!`；退出时 `ocr.shutdown()` |
| `src-tauri/src/error.rs` | 82 | `ApiError { code, message, currentVersion, details }`（camelCase）；构造器 `validation` / `not_found` / `conflict(current_version)` / `undo_conflict` / `policy_denied` / `storage` / `internal`；`From<rusqlite/serde_json/io/uuid>` 统一映射 |
| `src-tauri/src/util.rs` | 198 | UTC 毫秒、时区与本地日期/时间换算（chrono-tz）、日期加减与天数差、文本归一化（全半角/大小写/空白）、中文查询分词 `query_terms`、SHA-256、安全文件名 |
| `src-tauri/src/storage/mod.rs` | 419 | `Database { writer: Mutex<Connection>, ... }`；`configure_connection`（`foreign_keys=ON`、`journal_mode=WAL`、`synchronous=NORMAL`、`busy_timeout=5000`）；唯一写入口 `execute_idempotent`（整次请求幂等，提交后广播）；`with_tx` 非幂等事务；设置读写；`batch_id_for_operation`；`record_history`；`EventSink` trait 与事件派发 |
| `src-tauri/src/storage/migrations.rs` | 328 | 版本化迁移（`schema_migrations`、`user_version=1`、`LATEST_SCHEMA_VERSION=1`）；附录 A 的 11 张主表 + 3 个 FTS 同步触发器；内部表 `operations`；附录 B 默认设置（含 `policy_version=1`）；`MAIN_TABLES` 常量供测试核对 |
| `src-tauri/src/storage/models.rs` | 720 | 全部领域模型、输入/补丁/过滤 DTO（serde camelCase）、行解码器（`note_from_row` / `item_from_row` / `attachment_from_row` 等）、`DomainEventName`（`note`/`item`/`ocr`/`proposal`/`policy` → 事件名映射）、`ChangeEvent { id, version, kind }` |
| `src-tauri/src/storage/writer.rs` | 2310 | 全部业务写入与查询：便签/待办/事件 CRUD（版本检查）、草稿与草稿转存（附件归属原子迁移）、附件登记与 OCR 作业去重入队、OCR 结果/人工修订写回（版本/摘要/归属/删除复核）、提案创建/列表/采纳/忽略与目标失效、回收站列表/恢复/清理、启动自检 `reconcile_on_startup`、检索投影同步辅助函数 `sync_*_doc` / `delete_search_doc` |
| `src-tauri/src/storage/policy.rs` | 345 | 策略版本（`policy_version` 从 1 起）；全局/定向升级；`local_only` 从便签向派生待办与提案传播；`source_local_only` 继承判断（便签/待办/附件/草稿）；`ai.mode` 降级作废未发 `agent` 作业与 `pending` 提案；待办完成/改期/更新与便签更新/删除使旧提案失效 |
| `src-tauri/src/storage/search.rs` | 420 | 混合检索（短词 `instr`，≥3 字 FTS5 trigram `MATCH`，全部词 AND）；按来源/日期过滤；结果回表复核未删除、`searchable=1`、附件父便签未删除；排序（精确全文 > 标题命中 > 其他，再按日期倒序）；摘要片段；`rebuild_search_index`；10k 真实计时基准 |
| `src-tauri/src/storage/attachments.rs` | 329 | 受控附件目录 `<data_dir>/attachments/YYYY/MM/<uuid>.<ext>`；`.tmp` 写临时文件→非空/长度校验→原子改名→事务登记，失败回滚文件；空附件拒绝；路径越界检查；`add_from_path` 读取源文件后走同一路径 |
| `src-tauri/src/storage/undo.rs` | 472 | `undo_batch(batch_id)`：按 `history` 批次先整体校验（每个目标的当前版本必须等于 `after_version`，提案状态/作业状态/设置值必须等于批次后状态），再统一逆向写入便签/待办/附件/草稿/提案/作业/设置；写入新的 undo 批次历史；恢复检索投影；更新事件；任何不一致整批返回 `UNDO_CONFLICT`（附 `currentVersion`），无历史返回 `NOT_FOUND` |
| `src-tauri/src/storage/backup.rs` | 448 | `create_backup`（SQLite Online Backup API → 目标库 `journal_mode=DELETE`；删除备份副本中 `queued`/`running` 作业；按全部附件行（含回收站软删除）复制并生成 SHA-256 清单 `backup_manifest.json`，缺失附件记入 `missing_attachments`；保留最近 7 份按清单 `createdAt` 排序淘汰）；`restore_backup`（先复制到目标目录内 `.restore-*` 暂存目录，校验完整性/schema/每个附件长度与 SHA-256，任一步失败清理暂存且不触碰目标；通过后把旧库/旧附件移入 `pre-restore-<UTC 时间>` 快照，再换入备份库与附件）；`export_markdown`（Markdown + 相对附件路径 + 有人工修订则导出修订文本，默认排除 `local_only` 与回收站，可选包含） |
| `src-tauri/src/schedule/calendar.rs` | 468 | 只读 `query_today_view`：固定事件仅当日展示不搬移；今日截止/今日计划/提前准备/往日未完成/今日完成；`schedule.rollover_hour`（默认 4）之后且 `carry_over_enabled=true` 才把往日未完成并入今日；永不改写 `original_day` / `plan_day` / `due_day` / `due_at`；L03 边界与休眠三天测试 |
| `src-tauri/src/schedule/parser.rs` | 1259 | 纯手写字符扫描（无正则）：相对日、星期前缀（本周/下周/下下周/上周）、显式数字日期（`YYYY-MM-DD`、`YYYY/M/D`、`YYYY年M月D日`、`M月D日` 跨年）、模糊表达（`下周`、`月底` 等 → `kind: null` 且不生成精确时间）、时刻（`HH:MM`、`N点`、中文数字、时段前缀、分钟/半/一刻、裸小时 1–6 点按下午并标歧义）、截止（尾部 `前/之前/以前/截止`，日期型截止保持 `due_at=null` 并标歧义，不推断 23:59 或 17:00）、`提前N…提醒` → `remindAt`；金额与百分比不误判为时刻 |
| `src-tauri/src/ocr/client.rs` | 674 | `OcrClient`：启动 `stellajot-ocr(.exe)`（`--attachments-root`、`--models-dir`、`--idle-timeout-sec 90`，Windows `CREATE_NO_WINDOW`）；行定界 JSON；独立 stdout 读线程 + `recv_timeout(timeout_ms + 5000)`；stderr 排空保留 40 行；传输失败杀进程重启并重试一次；sidecar `INTERNAL_ERROR` 重试一次；`shutdown` 先发 `shutdown` 再最多等 3 秒后强杀；`Drop` 调用 `shutdown`；`unload` 在进程未启动时直接返回 `Ok(false)` 不拉起进程；错误映射（`OCR_TIMEOUT`→`OCR_TIMEOUT`、`MODEL_MISSING`→`OCR_UNAVAILABLE`、其余→`OCR_FAILED`，传输类→`OCR_TIMEOUT`/`OCR_PROTOCOL_ERROR`/`OCR_UNAVAILABLE`，`into_api_error` 在 `details.sidecarCode` 保留原始码）；`OcrHealth` / `OcrLine`（线协议字段名 `box`）模型 |
| `src-tauri/src/ocr/service.rs` | 243 | `OcrService`：惰性创建客户端；`health`（不加载模型）；`unload`；`shutdown`；`run_pending(db, max_jobs)` 串行消费队列（`list_pending_ocr_jobs` → `claim_ocr_job` → 校验附件存在/未删除/文件存在 → 固化 `expected_version` 与 `digest` → 调 sidecar → `apply_ocr_result(operation_id = ocr-apply:{job}:v{version}:a{attempts})`；被丢弃时 `fail_ocr_job(job_id, "OCR_DISCARDED", reason)`；附件缺失/已删除不调用 sidecar） |
| `src-tauri/src/commands/mod.rs` | 398 | 43 个 `#[tauri::command]`，统一返回 `Result<T, ApiError>`；`run_ocr_jobs` / `ocr_health` 用 `spawn_blocking`；`restore_backup` 拒绝目标为当前活动数据目录（`RESTORE_ERROR`） |
| `src-tauri/src/ocr/mod.rs` / `src-tauri/src/schedule/mod.rs` | — | 模块导出 |

### 2.3 测试

| 路径 | 用例数 | 说明 |
|---|---|---|
| `src-tauri/src/ocr/client.rs`（`#[cfg(test)]`） | 3 | 可执行文件缺失映射 `OCR_UNAVAILABLE`；`OcrLine` 线协议字段 `box`；sidecar 错误码到宿主错误码映射 |
| `src-tauri/src/schedule/calendar.rs`（`#[cfg(test)]`） | 5 | L03 日界线（23:59、00:01、01:30、04:00）；休眠三天恢复不重复；固定事件不搬移；改期只动计划日并失效提案；独立待办完成失效提案 |
| `src-tauri/src/schedule/parser.rs`（`#[cfg(test)]`） | 15 | 明天 15 点事件、提前 30 分钟提醒、周五 16 点截止、仅日期截止不推断时刻、模糊表达不编造时间、普通文本无候选、裸小时歧义、金额/百分比不误判、中文数字与分钟、显式日期与时刻、跨年、仅时刻就近未来、周一不歧义、提醒保留原文、下周五/本周五 |
| `src-tauri/src/storage/attachments.rs`（`#[cfg(test)]`） | 3 | 草稿附件转存便签原子迁移；删除后迟到 OCR 被丢弃且不重建索引；重新 OCR 不覆盖人工修订 |
| `src-tauri/src/storage/migrations.rs`（`#[cfg(test)]`） | 2 | 11 张主表 + 3 个触发器 + 附录 B 默认设置（含 `policy_version=1`）；约束拒绝不一致 items（`due_day` 与 `due_at` 并存、事件缺 `starts_at`、`ends_at < starts_at`） |
| `src-tauri/src/storage/policy.rs`（`#[cfg(test)]`） | 2 | AI 模式降级提升策略版本并作废排队 agent 作业；`local_only` 继承并阻止外发 |
| `src-tauri/src/storage/search.rs`（`#[cfg(test)]`） | 3 | 中文短/长词命中（`老王`、`报价`、`报价单`、`确认报价`、`老王 报价`）；`searchable=false` 与软删除立即退出索引；**10,000 条真实计时基准** |
| `src-tauri/src/util.rs`（`#[cfg(test)]`） | 2 | 日期加减/天数差/时区；全半角与空白归一化 |
| `src-tauri/tests/core_flows.rs` | 13 | 真实文件 SQLite + 真实附件文件：幂等重放与版本冲突、并发同 `operationId`/同 `baseVersion`、撤销及 `UNDO_CONFLICT`、级联软删除批量撤销与部分改动冲突、L04 双窗口/过时提案/采纳→撤销→pending→再采纳冲突/后续手改撤销冲突、L05 独立待办完成/改期/更新使提案失效与忽略、回收站级联与精确时间戳恢复/保留期清理/清空与文件删除、启动自检（重排 OCR、agent 中断、清理 `.tmp` 与孤立文件、幂等）、R01 备份→空目录还原与既有目录替换、备份篡改/缺失/清单损坏拒绝、9→7 保留、Markdown 导出默认排除/显式包含 `local_only`、领域事件仅 `{id,version,kind}` 且只在提交后/不重复广播 |
| `src-tauri/tests/sidecar_e2e.rs` | 4 | 真实 sidecar：`chat_01.png` health→OCR→7 行→写回→5 词检索→unload→shutdown 重建；损坏图片 `OCR_FAILED` 保留原图并可重新入队；已删便签附件跳过 OCR 且不重建索引 + 丢弃草稿取消作业；人工修订后旧版本迟到结果被拒绝 |

---

## 3. 架构与实现要点

### 3.1 依赖方向与写入路径

```text
React (src/App.tsx, src/ipc/*)
        │  invoke("command", camelCase args) / listen(event)
        ▼
Tauri commands (src-tauri/src/commands/mod.rs, 43 个)
        │  State<'_, Arc<AppState>>
        ├── schedule::parse_time_text / Database::query_today_view
        ├── OcrService (spawn_blocking: health / run_pending)
        └── Database（src-tauri/src/storage/*）
                 ├── writer: Mutex<Connection>（唯一连接、唯一写入口）
                 ├── execute_idempotent: BEGIN → 业务写 + history + 检索投影 + 作业 → operations → COMMIT → 事件
                 └── attachments/ 受控目录 + backups/ 备份目录
```

- **单写连接**：整个进程只打开一个 `rusqlite::Connection`，由 `Mutex` 串行化读写（`busy_timeout=5000` 仅作同库其他连接兜底）。所有写操作在单个事务中完成：业务表变更、`history` 记录（每个目标一条，同一 `batch_id`）、`search_docs` 投影同步（触发器同步 `search_fts`）、必要作业登记、`operations` 结果快照。
- **整次请求幂等**：每个写命令接收调用方生成的 `operationId`。`execute_idempotent` 先查 `operations.operation_id`：命中则直接反序列化首次 `result_json` 返回（不再写任何表、不写历史、不广播事件、即使本次入参不同）；未命中则执行事务，结束时写入 `operations(operation_id, batch_id, result_json, created_at)` 后提交。冲突/校验失败不会占用 `operationId`。`operationId` 去空白后必须非空且 ≤ 200 字节。
- **乐观并发**：更新/删除/完成/改期/采纳提案都要求 `baseVersion` 等于当前 `version`，否则 `VERSION_CONFLICT` 且 `currentVersion` 为最新版本、`message` 含“当前版本为 N”；不覆盖对方内容、不写历史。
- **事件**：`DomainEventName` 映射到 `note:changed`、`item:changed`、`ocr:done`、`proposal:changed`、`policy:changed`；载荷固定为 `ChangeEvent { id, version, kind }`，不含正文/标题等敏感内容；仅在事务提交成功后、释放连接锁之后广播；幂等重放不广播；失败不广播。
- **内部表**：除附录 A 的 11 张主表外，新增 `operations`（幂等结果与 `batch_id` 反查）与 `schema_migrations`（迁移版本）两张内部表；`MAIN_TABLES` 与迁移测试断言 11 张主表及 3 个触发器名称/定义存在。

### 3.2 数据库（附录 A / 附录 B）

- 迁移 v1 逐字采用附录 A 的 DDL：`notes`、`items`、`drafts`、`attachments`、`jobs`、`proposals`、`history`、`settings`、`window_states`、`search_docs` 与 FTS5 虚表 `search_fts`（`content='search_docs'`、`content_rowid='id'`、`tokenize='trigram'`），以及 `search_insert` / `search_delete` / `search_update` 三个触发器。
- 迁移在同一事务中写入附录 B 默认设置：`ai.mode="local"`、`ai.auto_scope.history/ocr_text/background_prep=false`、`ocr.auto_enabled=true`、`ocr.fold_text=true`、`ocr.model_set="PP-OCRv6Tiny"`、`ocr.model_version="pp-ocrv6-tiny"`、`clipboard.watch=false`、`schedule.rollover_hour=4`、`schedule.carry_over_enabled=true`、`schedule.prep_enabled=false`、`assistant.quiet_start="21:00"`、`assistant.quiet_end="08:30"`、`assistant.auto_call_daily_limit=20`、`window.appearance="system"`、`window.reduce_motion="system"`、`window.ai_orbit_seconds=6.4`、`data.trash_retention_days=30`、`data.backup_keep=7`、`data.cloud_sync=false`、`app.tz="Asia/Shanghai"`，以及 **`policy_version=1`**。
- 连接 PRAGMA：`foreign_keys=ON`、`journal_mode=WAL`、`synchronous=NORMAL`、`busy_timeout=5000`。
- 校验与约束：日期格式 `YYYY-MM-DD` 校验；`items` 的 `due_day`/`due_at` 互斥、`event` 必须有 `starts_at`、`ends_at >= starts_at`；`attachments` 的 `note_id`/`draft_id` 异或；OCR 作业去重键为 `ocr:{attachmentId}:{digest}`：添加附件/草稿转存时若同摘要作业已存在则复用（仅当已失败/中断/失效/取消才重新排队），手动 `trigger_ocr` 会强制重新排队并清零 `attempts`。

### 3.3 中文混合检索

- 写入事务内由 `sync_note_doc` / `sync_item_doc` / `sync_attachment_doc` 生成 `search_docs` 投影（`normalized` 为归一化文本）：便签投影为 `标题\n正文`，待办投影为标题，已归属便签的附件投影为 OCR 文本（`ocr_edited` 优先，否则 `ocr_raw`；尚未产生 OCR 文本、仍属草稿或归属失效时不建投影）；来源被软删除或 `searchable=false`（附件为父便签不可搜/已删除）时删除/刷新投影。
- `search` 用 `query_terms` 把查询归一化并按空白拆词（多个词为 AND 关系）：
  - 词长 ≥ 3 字（如 `报价单`、`确认报价`）：`search_fts MATCH '"词"'`（FTS5 trigram 倒排索引）；
  - 词长 < 3 字（如 `老王`、`报价`）：`instr(d.normalized, ?) > 0` 参数化扫描；
  - `老王 报价` 拆为 2 字短词 + 2 字短词，两条件同时满足。
- 候选行按来源回表 `LEFT JOIN` 并强制：便签/待办未删除且自身 `searchable=1`；附件未删除、父便签未删除且父便签 `searchable=1`（`attachments` 表本身没有 `searchable` 列，继承父便签）；支持 `sourceKinds`（`note`/`item`/`attachment`）与 `dateFrom`/`dateTo`；按 `score`（0 精确整串、1 标题命中、2 其他）→ 日期倒序 → 类型 → ID 排序，截断到 `limit`，并生成 72 字左右的高亮摘要；返回 `elapsedMs` 与 `normalizedTerms`。
- `rebuildSearchIndex` 清空并重建全部投影（含已软删除来源则不生成），用于恢复/排障。
- “仅本地”记录仍参与个人本地检索（规范 §8.1 默认行为）；`searchable=false` 才退出索引。
- 性能：10,000 条（5000 便签 + 5000 待办）基准中 31 次/项真实计时，最终运行 短词 P50 20 ms / P95 20 ms，长词 P50 2 ms / P95 2 ms。

### 3.4 隐私三维度与策略版本

- **本地检索**：普通记录可搜；`local_only` 记录仍可搜；`searchable=false` 或进入回收站立即移除投影。
- **模型外发**：`policy_version` 初始为 1；`set_ai_mode` 仅允许 `smart`/`ondemand`/`local`，模式降级（`smart→ondemand/local` 或 `ondemand→local`）时提升 `policy_version`、作废所有 `queued` 的 `agent` 作业（`POLICY_CHANGED`）与全部 `pending` 提案，并广播 `policy:changed`；升级不提升。`set_setting` 修改 `ai.*` 或 `policy_version` 同样广播 `policy:changed`。便签标记 `local_only` 时传播到派生待办（实际更新行并升版本）、相关提案与排队 agent 作业；`source_local_only` 处理便签、待办（含父便签）、附件（含父便签/草稿）、草稿与提案的 `local_only` / 删除态继承，供 WP-04 外发前统一校验。本工作包不实现任何模型调用或密钥存储。
- **静态加密**：首版不作加密声明；数据库与附件以明文存放于应用数据目录，仅依赖操作系统账户权限；测试与报告均未把 `local_only` 描述为加密。

### 3.5 提案、撤销、回收站

- **提案**（`create_proposal`）：校验目标类型（`note`/`item`/`selection`/`request`）；目标为 `note`/`item` 时必须存在、未删除且 `baseVersion` 等于当前版本（否则 `NOT_FOUND`/`VALIDATION_ERROR`/`VERSION_CONFLICT`）；`patch_json` 必须为合法 JSON（`sources_json`/`anchor_json` 原样保存）。同一目标新建提案时会把该目标此前 `pending` 的提案置为 `invalidated`。便签更新/删除、待办更新/完成/改期/删除也会把该目标的 `pending` 提案置为 `invalidated`。
- **采纳**（`accept_proposal`）：再次校验提案状态（仅 `pending`，否则 `VALIDATION_ERROR`）、未过期（过期返回 `VALIDATION_ERROR`“提案已过期”）、入参 `baseVersion` 等于提案自身 `base_version` 且目标当前版本等于它（否则 `VERSION_CONFLICT` + 当前版本）；套用 `patch_json` 白名单字段（便签：`title`/`body`/`day`/`localOnly`/`searchable`；待办：`title`/`planDay`/`dueDay`/`dueAt`/`remindAt`，并做形状校验），在同一事务写目标新版本、检索投影、`history`（目标 + 提案状态变化）与 `note:changed`/`item:changed` + `proposal:changed` 事件；`localOnly=true` 时同步传播到派生对象。**忽略**（`ignore_proposal`）要求 `pending` 与基准版本一致，写 `ignored` 并记录历史与 `proposal:changed`。
- **撤销**（`undo_batch`）：按 `batch_id` 读取历史；先校验全部目标当前版本等于 `after_version`（提案比较状态、作业比较 state、设置比较值），任何一个被后续修改即整批 `UNDO_CONFLICT`（带 `current_version`，版本号取该目标当前版本），不写任何一行；通过后逆向恢复（新建→软删除并移出索引；更新→写回 before 并升版本；采纳→恢复目标旧内容并恢复提案为 `pending`）且记录一条新的 undo 批次历史，返回 `{sourceBatchId, undoBatchId, restored:[{targetKind,targetId,version}]}`。因此“采纳→撤销→再次采纳旧提案”会因提案基准版本过期得到 `VERSION_CONFLICT` 而不是静默套用。
- **回收站**：`delete_note` 同一毫秒时间戳软删除便签、其未删除的子待办与附件，并把 `policy_version` 定向提升（相关 pending 提案与排队 agent 作业失效），写多条 `history` 共享同一 `batch_id`；`delete_item` 单独软删除待办并定向提升策略版本；`delete_draft` 丢弃草稿时取消（`cancelled`/`DRAFT_DISCARDED`）其排队/运行中的 OCR 作业、删除附件行并清理检索投影。`list_trash` 按 `deleted_at` 倒序列出 note/item/attachment 并给出 `expires_at = deleted_at + data.trash_retention_days×86400000`。`restore_from_trash` 只恢复与目标**同一 `deleted_at` 批次**且未被引用的派生对象（恢复便签时同批次的子待办/附件一并恢复；更早单独删除的待办不复活），并重建检索投影。`purge_trash(false)` 只清理超过保留期的记录；`purge_trash(true)` 清空全部回收站行并删除不再被任何存活附件行引用的受控文件；回收站中的附件文件在彻底清理前保留在磁盘上。

### 3.6 备份 / 恢复 / Markdown 导出（R01）

- **创建**：`create_backup(backupRoot?)` 默认写入 `<data_dir>/backups/backup-<UTC 时间>-<uuid8>`；使用 SQLite Online Backup API 生成一致性副本并切为 `journal_mode=DELETE`；删除副本中 `queued`/`running` 的 `jobs`（不备份运行中队列）；把全部 `attachments` 行（含回收站软删除与排队 OCR 的附件）对应的受控目录文件复制到 `backup/attachments/...`，逐个计算 SHA-256 与字节数写入 `backup_manifest.json`（含 `schemaVersion`、`createdAt`、`appVersion`、`dbFile`、`noteCount`、`itemCount`、`policyVersion`、`attachments[]`、`missingAttachments[]`）；缺失的附件文件记入 `missingAttachments` 但不阻止备份；按清单 `createdAt`（同毫秒再按目录名）保留最近 7 份成功备份并删除更早的。
- **恢复**：`Database::restore_backup(backupDir, targetDataDir)` 先读取并校验清单与 schema 版本；在目标目录内创建 `.restore-<uuid>` 暂存目录，复制备份库并做 `PRAGMA integrity_check` 与 `schema_migrations` 版本核对，再逐附件校验长度与 SHA-256 并复制；任何失败（包括 I/O 错误、附件缺失）统一清理暂存目录后返回 `RESTORE_ERROR`，目标目录原有内容保持不变。全部通过后把目标已有的 `stellajot.db`（先清理 `-wal`/`-shm`）与 `attachments/` 移入同目录的 `pre-restore-<UTC 时间>` 快照，再换入备份库与附件目录。
- **活动目录保护**：Tauri 命令 `restore_backup` 比较目标目录与当前活动 `data_dir`（规范化后），相同则返回 `RESTORE_ERROR`：“不能覆盖正在使用的数据目录；请选择空目录或新目录，重启前再切换数据目录。” 恢复向导由 WP-03 负责在重启前切换数据目录。
- **导出**：`export_markdown(exportDir, includeLocalOnly=false)` 输出 `notes/<day|undated>/<安全标题>-<id8>.md` 与 `attachments/<relPath>` 副本；Front Matter 保留 `id/title/day/createdAt/localOnly/version`，正文之后列出同便签下未删除待办/事件（`- [x]`/`- [ ]`、日期、`· 固定事件`）与附件（相对路径图片引用 + 文本代码块，有人工修订时仅导出修订文本）；默认排除 `local_only=1` 与回收站记录，显式 `includeLocalOnly=true` 时包含并标注；导出是只读单向产物，不修改数据库。

### 3.7 日程引擎（L03 与解析器）

- `query_today_view(nowMs?, tz?, rolloverHour?, carryOverEnabled?)` 为纯只读查询：按 `app.tz`（默认 `Asia/Shanghai`）把 `nowMs` 换算为本地日期/小时；返回 `today`、`nowMs`、`tz`、`rolloverHour`、`carryOverEnabled`、`isAfterRollover` 及 `events / planned / dueToday / prep / pastIncomplete / completedToday` 六个列表（每项 `{item, isCarryover, originalPlanDay, overdueDays}`）。
- 固定事件只按 `starts_at` 落在本地今天展示；截止（`due_at` 或 `due_day`）今天进 `dueToday`；`plan_day` 今天进 `planned`；截止为明天且 `schedule.prep_enabled=true` 才进 `prep`；逾期的 open 待办在 04:00 前只进 `pastIncomplete`，过了整理时间且开启带回才以 `isCarryover=true` 并入 `planned`，并与“原本就计划在今天”的项去重（同一 ID 只出现一次）；`completedToday` 按 `completed_at` 的本地日期聚合。任何列表都不写回日期字段，因此 23:59、00:01、01:30、04:00 与休眠三天后重开看到的解释一致，漏项不重复。
- `parse_time_text(text, referenceMs?, tz?)` 仅产出候选，不写库：每个候选包含 `kind/day/time/startsAt/dueAt/remindAt/isAmbiguous/matchedText/reason/raw`，`raw` 始终是用户原文；歧义或仅模糊表达时 `isAmbiguous=true` 并在 `reason` 中给出具体候选日/时刻或说明；不给没有时刻的截止推断 23:59/17:00。

### 3.8 OCR 宿主

- **进程管理**：首次需要时惰性启动 `stellajot-ocr`（Windows 使用 `CREATE_NO_WINDOW` 不弹控制台），参数 `--attachments-root <data_dir>/attachments --models-dir <models> --idle-timeout-sec 90`；模型目录若不存在则省略 `--models-dir` 由 sidecar 使用自身默认。stdout 由独立线程逐行读入通道，主线程用 `recv_timeout(timeout_ms + 5000)` 等待匹配 `id` 的响应；stderr 同样由线程排空并仅保留最近 40 行用于错误诊断。
- **失败处理**：等待超时或传输中断（进程退出/管道断开/非法 JSON）时杀进程并在下一次调用时重建，同时对该请求重试一次；sidecar 返回 `INTERNAL_ERROR` 也重试一次；`OCR_TIMEOUT`、`MODEL_MISSING`、其他 `OCR_*` 错误分别映射为宿主 `OCR_TIMEOUT`、`OCR_UNAVAILABLE`、`OCR_FAILED`，并保留 `sidecarCode`；`MODEL_MISSING` 还附带“本机 OCR 不可用，原图与手动录入仍可使用”的降级提示。`unload` 在进程未启动或未加载时返回 `false` 且不拉起进程；`shutdown` 发送协议 `shutdown`、最多等 3 秒再强杀；`Drop` 兜底调用 `shutdown`。
- **队列消费**（`run_pending`）：在独立 `run_lock` 下串行处理，最多 `max_jobs`（1..64）个：`list_pending_ocr_jobs` → `claim_ocr_job`（`UPDATE ... WHERE state='queued'` 原子认领并 `attempts+1`，竞争失败返回 `None` 跳过）→ 读取附件与范围 JSON；附件不存在或已软删除时直接 `fail_ocr_job(..., "OCR_DISCARDED", ...)`，不调用 sidecar、不重建索引；附件文件缺失时 `fail_ocr_job(..., "OCR_FAILED", "附件原图文件不存在")`；否则固化 `expected_version` 与 `digest` 后调用 `ocr`，把结果按 `ocr-apply:{jobId}:v{version}:a{attempts}` 幂等写入 `apply_ocr_result`：若附件已不存在/已删除、父便签已删除、版本或摘要与调用前固化的期望值不一致，则返回 `applied=false`（`reason` 为 `attachment_missing` / `attachment_deleted` / `note_deleted` / `version_mismatch…` / `digest_mismatch`），作业被置为 `failed/OCR_DISCARDED`，绝不覆盖人工修订（`ocr_edited`）；写回成功时只更新 `ocr_raw`/`lines_json`/`model_version`/`ocr_status`/`version`，并把对应 OCR 作业置 `done`。
- **启动自检**（`reconcile_on_startup`，打开数据库后由 `AppState::initialize` 自动调用，也可由命令再次触发）：把 `running` 的 OCR 作业退回 `queued`（保留 `attempts` 便于诊断），把 `running` 的 agent 作业标记 `interrupted/APP_RESTARTED`（云端中断不自动重发），清理 `attachments/.tmp` 下的临时文件与受控目录中未被任何 `attachments.rel_path` 引用的孤立文件（保留 `.tmp` 目录），返回 `{ocrRequeued, agentInterrupted, tempFilesRemoved}`；第二次执行计数为 0（幂等）。

---

## 4. 测试与实测结果

### 4.1 命令与真实输出

以下均在仓库根目录 `D:\StellaJot` 执行。

**前端构建**

```powershell
pnpm.cmd run build
```

```text
> stellajot@0.1.0 build D:\StellaJot
> tsc --noEmit && vite build

vite v6.4.6 building for production...
transforming...
✓ 34 modules transformed.
rendering chunks...
computing gzip size...
dist/index.html                   0.46 kB │ gzip:  0.31 kB
dist/assets/index-td9EeL7L.css    3.80 kB │ gzip:  1.38 kB
dist/assets/index-CVEPQYwE.js   235.82 kB │ gzip: 74.02 kB
✓ built in 1.44s
```

**Rust 编译检查**（PowerShell 按要求先 `$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"`）

```powershell
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
cargo check --manifest-path src-tauri/Cargo.toml --color never --message-format short
```

```text
    Checking stellajot v0.1.0 (D:\StellaJot\src-tauri)
    Finished `dev` profile [unoptimized + debuginfo] target(s) in 29.22s
CHECK_EXIT=0
```

**完整测试**（单线程运行，保证基准与 sidecar 计时不受并发干扰）

```powershell
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
cargo test --manifest-path src-tauri/Cargo.toml --color never -- --nocapture --test-threads=1
```

```text
running 35 tests
test result: ok. 35 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 2.13s
running 0 tests
test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
running 13 tests
test result: ok. 13 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 1.00s
running 4 tests
test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 3.81s
running 0 tests
test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
TEST_EXIT=0
```

### 4.2 实测计时与关键输出（最终完整测试运行原文）

**10,000 条混合记录中文检索**（`storage::search::tests::ten_thousand_record_chinese_search_benchmark`，31 次/项，`limit=50`，debug 构建，含建库 seed 1,050 ms）：

```text
10k 中文检索基准（真实计时，31 次/项）：seed=1050ms, 短词“老王”(2字) min=19ms P50=20ms P95=20ms; 长词“确认报价”(4字) min=2ms P50=2ms P95=2ms
```

**真实 OCR sidecar E2E**（`real_sidecar_e2e_chat_01_ocr_search_and_unload`）：

```text
[E2E] health: engine=RapidOcrNet 4.2.0 model_set=PP-OCRv6Tiny model_version=pp-ocrv6-tiny models_ok=true model_status=ok loaded=false idle_timeout_sec=90
[E2E] ocr job: applied=true elapsed_ms=2257 batch_ms=2258 reason=None
[E2E] ocr_raw:
张伟
2026-12-18 14:32
周五16:00 前请老王确认报价单
收到，税率暂按 6%不要对外说
报价单金额12,800.50元，未确认
OK，我下午16:00前回复
备注:Meeting 改到周五 15:30
[E2E] lines=7 条
[E2E] search "老王": hits=1 attachment_hit=true elapsed_ms=0
[E2E] search "报价": hits=2 attachment_hit=true elapsed_ms=0
[E2E] search "报价单": hits=1 attachment_hit=true elapsed_ms=0
[E2E] search "确认报价": hits=1 attachment_hit=true elapsed_ms=0
[E2E] search "老王 报价": hits=1 attachment_hit=true elapsed_ms=0
[E2E] unload -> true
```

- 说明：识别耗时含首次模型加载，debug 构建下多次运行在约 2.3–6.4 s 之间波动（另两次分别为 2863 ms 与 6387 ms）；健康检查、写回、检索与 `unload` 断言均通过。测试同时断言每行结构为 `{text, score, box[4]}`（无 `bbox` 字段）、`lines_json` 至少 5 行、识别文本 `ocr_status=done`、`model_version=pp-ocrv6-tiny`、版本 +1、`ocr_edited` 为空。
- 其他真实 sidecar 用例输出：损坏图片 `applied=false`、`reason=Some("[OCR_FAILED] 图片无法识别（格式不支持或已损坏）：File is not a recognized image or is corrupted.（relPath=…png）")`，作业 `failed/OCR_FAILED`，原图保留；已删除便签附件 `applied=false, reason=Some("attachment_deleted"), elapsed_ms=0`，作业 `failed/OCR_DISCARDED`，未调用引擎；丢弃草稿的附件被移除、作业 `cancelled/DRAFT_DISCARDED`。

**R01 备份与恢复**（`r01_backup_and_restore_into_empty_dir_preserves_truth`）：

```text
[R01] backup dir=C:\Users\Sandy\AppData\Local\Temp\.tmpr2pNFH\backup-20261220-080849-e30dc8d6 attachments=3 bytes=176189 retained=1
[R01] restore empty: attachments=3 snapshot=C:\Users\Sandy\AppData\Local\Temp\.tmpHl0fuK\pre-restore-20261220-080849
```

**Markdown 导出**（`markdown_export_excludes_local_only_by_default_and_includes_on_request`）：

```text
[export] default markdown file: C:\Users\Sandy\AppData\Local\Temp\.tmpWehg3A\notes\2026-12-18\公开便签-991864e7.md
```

### 4.3 需求 → 测试映射

| 要求 | 覆盖测试 |
|---|---|
| 附录 A 11 张主表 + 3 个 FTS 触发器 + 附录 B 默认值（`policy_version=1`） | `storage::migrations::tests::migration_creates_all_tables_triggers_and_defaults`、`constraints_reject_inconsistent_items` |
| `operationId` 幂等重放、不重复写、不同入参返回首次结果 | `core_flows::operation_id_replay_and_version_conflict`、`concurrent_same_operation_id_and_same_base_version`、`domain_events_*`（重放不重复广播） |
| `base_version` 冲突 + `currentVersion` | `operation_id_replay_and_version_conflict`、`concurrent_same_operation_id_and_same_base_version`、`l04_two_window_conflict_old_proposal_and_undo_conflict` |
| 并发同 `operationId` / 同 `baseVersion` | `concurrent_same_operation_id_and_same_base_version`（6 线程 / 8 线程） |
| `undo_batch` 恢复、检索回退、级联软删除、后续手改冲突 | `undo_batch_restores_and_conflicts_after_later_edit`、`undo_soft_delete_batch_restores_note_item_attachment_and_rejects_partial_change` |
| L03 23:59 / 00:01 / 01:30 / 04:00 与休眠三天 | `schedule::calendar::tests::l03_day_boundary_and_rollover`、`sleep_three_days_recomputes_once_without_duplicates`、`fixed_event_never_moves_to_today` |
| L04 双窗口冲突、旧提案、撤销冲突 | `core_flows::l04_two_window_conflict_old_proposal_and_undo_conflict` |
| L05 独立待办完成/改期使建议失效；删除图片后迟到 OCR 不回填 | `core_flows::l05_independent_item_proposals_invalidated_by_complete_and_defer`、`schedule::calendar::tests::defer_*` / `independent_item_proposal_*`、`storage::attachments::tests::late_ocr_after_delete_is_discarded_without_index`、`sidecar_e2e::real_sidecar_skips_deleted_attachment_without_ocr_or_index`、`late_ocr_result_after_manual_edit_keeps_manual_text` |
| 中文检索 `老王`/`报价`/`报价单`/`确认报价`/`老王 报价` | `storage::search::tests::chinese_short_and_long_terms_hit`、`real_sidecar_e2e_chat_01_ocr_search_and_unload` |
| 10,000 条记录 P50/P95 ≤ 150 ms | `storage::search::tests::ten_thousand_record_chinese_search_benchmark`（P95 20 ms / 2 ms） |
| 隐私三维度：`searchable`、`local_only` 继承、模式降级策略版本与作业失效 | `storage::policy::tests::*`、`searchable_and_deleted_are_removed_from_index`、`l04_*` |
| 草稿/附件原子迁移、丢弃草稿取消作业 | `storage::attachments::tests::draft_attachment_moves_to_note_atomically`、`real_sidecar_skips_deleted_attachment_without_ocr_or_index`（场景 B） |
| 启动自检（OCR 重排、agent 中断、`.tmp`/孤立文件清理、幂等） | `core_flows::startup_reconciliation_requeues_ocr_interrupts_agent_and_cleans_files` |
| 回收站级联、精确时间戳恢复、保留期清理、清空与文件删除 | `core_flows::trash_delete_restore_purge_with_cascade_and_file_cleanup` |
| R01 备份→空目录还原、附件/OCR 文本/待办/提醒/策略版本一致、索引重建、回收站图片恢复 | `core_flows::r01_backup_and_restore_into_empty_dir_preserves_truth` |
| 备份到既有目录：旧数据进 `pre-restore-*` 快照 | 同上（第 2 段） |
| 篡改/缺失/清单损坏备份拒绝且不触碰目标、不留暂存 | `core_flows::r01_tampered_or_incomplete_backup_is_rejected_without_touching_target` |
| 运行/排队作业不进入备份 | `r01_backup_and_restore_into_empty_dir_preserves_truth`（`restored.list_pending_ocr_jobs(10).is_empty()`） |
| 9 次备份只保留最新 7 份（按清单时间） | `core_flows::backup_retention_keeps_latest_seven_by_manifest_time` |
| Markdown 导出默认排除 `local_only`、显式包含、排除回收站 | `core_flows::markdown_export_excludes_local_only_by_default_and_includes_on_request` |
| 领域事件仅 `{id, version, kind}`、仅提交后、失败/重放不广播 | `core_flows::domain_events_carry_only_id_version_kind_and_only_after_commit` |
| 日期解析（事件/截止/提醒/歧义/不误判金额） | `schedule::parser::tests::*`（15 个） |
| OCR 客户端错误映射、协议字段、缺失可执行文件 | `ocr::client::tests::*`（3 个） |
| 真实 sidecar 健康、识别、检索、卸载、重建、坏图、删除跳过 | `tests/sidecar_e2e.rs`（4 个） |

### 4.4 测试过程中的真实修复（供复核）

- `update_note` 原先没有使针对该便签的 `pending` 提案失效，L04 测试暴露后补上 `invalidate_pending_proposals_for_target(tx, "note", id)`，并在 `delete_note` 中同时失效便签与级联待办的提案。
- `restore_backup` 原先在附件缺失分支直接 `?` 返回而留下 `.restore-*` 暂存目录，测试暴露后把暂存校验复制抽为 `stage_backup_for_restore`，任何错误统一清理暂存目录。
- 解析器 `deadline_after` 原先把“前提交”的“前提”当成非截止词导致“12月25日 16:00 前提交”被解析成事件而非截止待办，已细化为仅“前提（非提交/提出/提供…）”与“提前”排除；`下周五` 测试期望修正为 2026-12-25（参考日 2026-12-20 为周日，本周 12-14~12-20，下周五为 12-25）。
- 真实 OCR 输出在“金额/数字”之间不带空格（`报价单金额12,800.50元`），测试改为去空白后核对金额与“暂按 6%不要对外说”，不再要求 OCR 保留特定空格。

---

## 5. 局限与已知边界

1. **界面仅为 WP-02 联调壳子**：`src/App.tsx` 提供新建便签、今日视图、本地搜索、OCR 健康检查与事件刷新，用于证明 IPC 通路可用；没有实现设计稿的 QuickBar、流光输入框、正式卡片/编辑器、提案差异、回收站/备份恢复向导与设置抽屉（均为 WP-03 范围）。未运行交互式 `tauri dev` 或桌面窗口实测，前端验证限于 `tsc --noEmit` + `vite build`。
2. **未做安装包/发布构建**：只验证了 `cargo check`、debug 测试二进制与前端 `dist`；未执行 `cargo build --release` / `tauri build` / NSIS 打包。`tauri.conf.json` 的 `bundle.resources` 目前为空，正式打包需把 `stellajot-ocr.exe` 与 `models/` 随资源目录 `ocr/` 一起分发，或由启动器设置 `STELLAJOT_OCR_EXE` / `STELLAJOT_OCR_MODELS_DIR`；`lib.rs` 已按“环境变量→资源目录 `ocr/`→exe 同级 `ocr/`→仓库 `ocr-worker/publish/win-x64/`”的顺序解析。
3. **OCR 子进程为单实例串行**：`OcrService` 用互斥量保护单个子进程，`run_pending` 串行处理队列；没有常驻后台调度线程，需要前端/后续工作包显式调用 `run_ocr_jobs`（或再次 `trigger_ocr` 后消费）来推进队列；侧车自身 90 秒空闲自动卸载模型，宿主也可用 `ocr_unload` 主动释放。仅在 Windows 上实测（`CREATE_NO_WINDOW` 为 Windows 分支）。
4. **恢复不能覆盖活动数据目录**：`restore_backup` 命令显式拒绝目标等于当前 `data_dir`，必须恢复到独立目录，再按 WP-03 恢复向导在下次启动前切换数据目录（`STELLAJOT_DATA_DIR` 或应用配置）；不会热替换当前进程正在使用的 WAL 数据库。
5. **自动备份调度未实现**：备份目前由 `create_backup` 按需触发；规范中“每日首次持久化变更后自动备份”需要 WP-03/后续调度器在写入成功后按日触发。`data.backup_keep` 默认值 7 已写入设置表，但 `create_backup` 的保留数目前固定为 7，未读取该设置允许用户自定义。回收站保留期同样只在调用 `purge_trash(false)` 时清理，没有定时任务。
6. **`local_only` 不是加密**：数据库与附件以明文存储，仅受操作系统账户权限保护；未实现 SQLCipher/文件加密、系统凭据存储、API Key 管理、云同步、遥测、自动更新检查或在线模型下载（纯本地约束；模型调用与密钥属于后续工作包）。
7. **助手/模型侧仅到策略与提案层**：`create_proposal` 可由外部（测试或后续 agent 模块）写入提案，`accept/ignore` 完整实现；`jobs` 中 `agent` 作业只支持入队去重、策略失效、启动中断与回滚，不包含真实模型请求、额度控制、外发字段检查或上下文选择实现。
8. **检索算法边界**：1–2 字短词使用 `instr` 顺序扫描 `search_docs`（1 万条实测 20 ms 内，但数据量大幅增长时为 O(n)）；≥3 字依赖 FTS5 trigram 精确子串匹配；多词为 AND 语义；不支持拼音、模糊纠错或中文分词。`search_docs` 为可重建投影，若手工直接改业务表而不经 Rust 写入层，需调用 `rebuild_search_index`。
9. **时间解析为启发式规则**：覆盖常见中文相对日、星期、显式日期、时段+钟点、中文数字、`提前N…提醒` 与截止 `前/之前/以前/截止`；不对“下周”这类模糊词编造日期，日期型截止不推断具体时刻；没有重复日程（series）展开、节假日/工作日表、农历、跨时区会议或自然语言范围（“周五到周日”）解析。星期按周一起始，`下周X` 在周日仍指即将到来的下一周（如 2026-12-20 周日说“下周五”= 2026-12-25）。
10. **撤销与冲突处理**：`undo_batch` 对整批做严格全有或全无校验，任一目标被后续修改即整批 `UNDO_CONFLICT`，不提供部分撤销或自动合并（由 WP-03 引导用户比较/另存）；撤销本身不是幂等的（没有 `operationId` 入参），同一批次在一次成功撤销后其 `after_version` 已不再成立，再次调用会得到 `UNDO_CONFLICT`。
11. **备份范围与限制**：备份仅包含 SQLite 数据库与受控附件文件；缺失的附件文件记录在清单 `missingAttachments` 中而不阻止备份（还原时以清单 `attachments` 为准校验）；不包含 `-wal`/`-shm`、日志、设置中的任何未来密钥引用或模型缓存；`unload`/OCR 模型文件不在备份范围内。备份保留在默认或指定目录，不提供加密与异地复制（规范也说明仅本地备份无法抵御整盘丢失）。
12. **Markdown 导出为单向**：用于阅读与迁移，不保证可无损导回（无导入器）；导出不会删除或修改数据库中的 `local_only` 记录，仅按参数决定是否写入导出目录。
13. **测试环境与计时**：全部计时来自本机 debug 构建单线程运行，受 CPU/磁盘/OCR 模型首次加载影响；10k 基准数据通过单事务直接向 `notes/items/search_docs` 插入（由触发器同步 FTS）以缩短 seed，未走完整 `create_note/create_item` 写入 API；OCR 识别耗时在多次运行中约 2.3–6.4 s 波动。生产发布前仍需在固定机器、release 构建上复测并记录。
14. **无真实冲突 UI 文案/差异**：L04 的“保留双方内容、比较或另存”与撤销冲突转比较目前仅提供结构化错误（`VERSION_CONFLICT`/`UNDO_CONFLICT` + `currentVersion` + 当前对象），具体差异界面由 WP-03 实现。
15. **工作区状态**：全部改动未提交到 git（仓库中只有开工前的基线提交 `30c1fb8`）；`src-tauri/gen/` 为 `tauri-build` 生成物，已加入 `.gitignore`（不入库）。

---

## 6. WP-03 集成说明

### 6.1 IPC 客户端与类型

- 直接复用 `src/ipc/types.ts` 与 `src/ipc/client.ts`：`api` 对象的 43 个方法与 `src-tauri/src/lib.rs` 的 `generate_handler!` 43 项一一对应（已用脚本核对无缺漏）；Rust 结构体 `#[serde(rename_all = "camelCase")]`，前端调用参数使用 camelCase（如 `operationId`、`baseVersion`、`newPlanDay`、`targetKind`、`includeLocalOnly`），Tauri 自动映射到 Rust 的 snake_case 参数名。
- 所有命令返回 `Result<T, ApiError>`；失败时 `IpcError.from` 会解析为 `IpcError { code, message, currentVersion, details }`。前端分支建议至少处理：`VERSION_CONFLICT`（用 `currentVersion` 提示并重新拉取/比较）、`UNDO_CONFLICT`（转比较/另存）、`NOT_FOUND`、`VALIDATION_ERROR`、`POLICY_DENIED`、`RESTORE_ERROR`、`OCR_TIMEOUT` / `OCR_UNAVAILABLE` / `OCR_FAILED` / `OCR_PROTOCOL_ERROR`（`details.sidecarCode` 为 sidecar 原始码）、`STORAGE_ERROR`、`INTERNAL_ERROR`。
- 写命令都需要前端生成唯一 `operationId`（建议 `crypto.randomUUID()`，一次用户动作一个并在重试时保持不变）；`undoBatch` 只需 `batchId`。

### 6.2 事件订阅

`src/ipc/client.ts` 暴露 `subscribe` 及 `onNoteChanged` / `onItemChanged` / `onOcrDone` / `onProposalChanged` / `onPolicyChanged`，事件名对应 Rust 的 `DomainEventName::event_name()`。载荷恒为 `ChangeEvent { id, version, kind }`（`kind` ∈ `note/item/ocr/proposal/policy`），不含正文；窗口恢复可见时应按 `id` 重新拉取并核对 `version`（事件不持久化、可能丢失）。事件在事务提交后、锁释放后发出：幂等重放、失败、冲突都不会重复/误发。`policy:changed` 在 AI 模式降级、`ai.*`/`policy_version` 设置修改时发出；`ocr:done` 在 OCR 结果写回成功时 `id=attachmentId`。

### 6.3 撤销入口

- 写操作返回体本身不包含 `batchId`；需要“撤销上一步”时，由后端 `Database::batch_id_for_operation(operation_id)` 可按成功的 `operationId` 反查所属批次（当前仅作为库 API 提供，尚无独立 Tauri 命令）。WP-03 若要在前端直接拿到批次号，可新增一个薄命令 `get_batch_for_operation(operation_id) -> Option<String>` 调用该方法（或让写入返回体带 `batchId`）；`undo_batch(batchId)` 已就绪。

### 6.4 恢复向导（必须遵守）

- `restore_backup(backupDir, targetDataDir)` 只接受**非活动**数据目录；若传入当前活动目录会返回 `RESTORE_ERROR` 及说明文案“不能覆盖正在使用的数据目录；请选择空目录或新目录，重启前再切换数据目录。”
- 推荐流程：① 选择备份目录 → 校验后恢复到新的空目录或独立目录（已有数据会被移入该目录下 `pre-restore-*` 快照，`RestoreReport.snapshotDir` 可用于回退）；② 引导用户确认重启；③ 在下次启动前切换数据目录（设置 `STELLAJOT_DATA_DIR` 或更新应用配置/启动器参数）；④ 重启后调用 `get_bootstrap()` / `rebuild_search_index()` 校验。若希望当前进程直接退出并在下次启动切换，需要 WP-03 增加“写入下次数据目录并重启”的启动层逻辑。

### 6.5 数据目录与 OCR 路径

- 数据目录：`STELLAJOT_DATA_DIR` 非空时优先，否则 `app.path().app_data_dir()`（失败回退到 `.stellajot-data`）。数据库 `<data_dir>/stellajot.db`，附件 `<data_dir>/attachments/YYYY/MM/<uuid>.<ext>`，默认备份 `<data_dir>/backups/`。
- OCR 路径：`STELLAJOT_OCR_EXE` / `STELLAJOT_OCR_MODELS_DIR` 可覆盖；否则依次尝试资源目录 `ocr/`（及 `ocr-worker/publish/win-x64/`）、当前 exe 同级 `ocr/`、开发态相对路径 `ocr-worker/publish/win-x64/`。找不到可执行文件时 `ocr_health` / `run_ocr_jobs` 返回 `OCR_UNAVAILABLE`，其余本地功能不受影响。
- 可用 `AppState::initialize(data_dir, ocr_exe, ocr_models_dir)` 在测试或自定义启动器中构造内核；启动时已自动执行一次 `reconcile_on_startup`。

### 6.6 供 WP-03/04 使用的关键调用

| 场景 | 调用 |
|---|---|
| 启动引导 | `api.bootstrap()`（schema、未删除便签/待办数、pending 提案数、设置列表；`policy_version` 在 `settings` 中） |
| 保存便签/待办 | 300ms 防抖/最长 1s 提交由前端编辑层控制，提交 `api.updateNote/updateItem(opId, id, baseVersion, patch)`；冲突用 `IpcError.currentVersion` 进入比较 UI |
| 今日视图/跨日 | `api.todayView(nowMs?, tz?, rolloverHour?, carryOverEnabled?)`；纯只读，跨日刷新仅重查不写库 |
| 输入自然语言时间 | `api.parseTime(text, referenceMs?, tz?)` 展示候选，歧义候选必须由用户确认后才 `createItem` |
| 图片粘贴/导入 | `api.addAttachment(opId, { noteId } 或 { draftId }, sourcePath)`（或后续新增字节流命令）；随后 `api.runOcrJobs()`，UI 可订阅 `ocr:done` 后 `api.listAttachments` 刷新；失败保留原图与手动编辑入口（`api.updateOcrText`）；`api.ocrHealth()` 做诊断，`api.ocrUnload()` 释放模型 |
| 快捷草稿 | `api.saveDraft` / `api.getDraft(ownerKey)` / `api.deleteDraft` / `api.commitDraftToNote(opId, draftId, baseVersion, input)`；提交时自动把草稿附件转到便签并确保 OCR 作业存在 |
| 检索 | `api.search({ text, sourceKinds?, dateFrom?, dateTo?, limit? })`；返回 `hits[].sourceVersion` 可用于回表校验 |
| 提案差异与采纳 | `api.listProposals(status?, targetKind?, targetId?)`、`api.acceptProposal(opId, id, baseVersion)`、`api.ignoreProposal(opId, id, baseVersion)`；失效提案状态为 `invalidated` |
| 回收站 | `api.listTrash(limit?)`、`api.restoreFromTrash(opId, targetKind, targetId)`、`api.purgeTrash(opId, purgeAll?)`（`purgeAll` 前必须二次确认） |
| 备份/导出/恢复 | `api.createBackup(backupRoot?)`、`api.exportMarkdown(exportDir, includeLocalOnly=false)`（导出前提示明文范围，`local_only` 默认不选）、`api.restoreBackup(backupDir, targetDataDir)`（目标必须非活动目录，见 6.4） |
| 设置 | `api.getSettings()`、`api.setSetting(opId, key, valueJson)`（`valueJson` 为 JSON 文本）、`api.setAiMode(opId, "smart"|"ondemand"|"local")` |

### 6.7 后续工作建议

- WP-03 增加 `get_batch_for_operation` 命令或让写接口返回 `batchId`，接入“撤销上一步”。
- WP-03 在编辑层实现 300ms/1s 草稿与失焦/关闭刷新，处理 `VERSION_CONFLICT`/`UNDO_CONFLICT` 的比较与另存界面。
- 打包阶段把 `ocr-worker/publish/win-x64/{stellajot-ocr.exe,models/**}` 加入 Tauri 资源 `ocr/`，并在干净机器断网验证正式安装路径。
- 调度层补齐“每日首次持久化变更后自动备份”“回收站到期清理”“读取 `data.backup_keep`”与 OCR 队列的自动推进策略。

---

## 7. 验收命令

```powershell
# 在仓库根目录 D:\StellaJot 执行（PowerShell）
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"

# 1) 前端类型检查 + 生产构建
pnpm.cmd run build

# 2) Rust 编译检查（应退出码 0、无警告）
cargo check --manifest-path src-tauri/Cargo.toml --color never

# 3) 全部测试（35 库内 + 13 核心流程 + 4 真实 sidecar E2E）
cargo test --manifest-path src-tauri/Cargo.toml -- --nocapture --test-threads=1

# 4) 仅看 10k 中文检索真实计时
cargo test --manifest-path src-tauri/Cargo.toml --lib storage::search::tests::ten_thousand_record_chinese_search_benchmark -- --nocapture --test-threads=1

# 5) 仅跑真实 OCR sidecar E2E
cargo test --manifest-path src-tauri/Cargo.toml --test sidecar_e2e -- --nocapture --test-threads=1

# 6) 仅跑核心流程（幂等/并发/撤销/L04/L05/回收站/启动自检/R01/导出/事件）
cargo test --manifest-path src-tauri/Cargo.toml --test core_flows -- --nocapture --test-threads=1
```

验收通过标准（本次实测均已满足）：`pnpm.cmd run build` 成功；`cargo check` 退出码 0；`cargo test` 52 通过、0 失败；10k 检索 P95 ≤ 150 ms；真实 sidecar E2E 识别并写回 `chat_01.png` 且 5 个中文检索词全部命中。

---

## 8. 未修改文件与基线校验

| 文件/目录 | 开工前 SHA-256（前 12 位） | 收尾校验 |
|---|---|---|
| `StellaJot-v1.2.md` | `449DE5B4B672` | `449DE5B4B67206A021350EFB2D24F12C2F33CE9CFBDEE083A9E4B7BC9BBCE67A`（一致） |
| `StellaJot-design-review.md` | `BFE0F308E73B` | `BFE0F308E73B7B085381D4DE5D064B9D16A5B5ABE5B5292C3A1FD7E40AE4A785`（一致） |
| `StellaJot-QuickBar-v1.2.html` | `4FAE1CE01CFD` | `4FAE1CE01CFD856DE237DBDBCC8B26D09059383C0B696DC2CF23B5BE31C162E7`（一致） |
| `ocr-worker/`（364 个源文件/模型/文档/发布文件） | 逐文件 SHA-256 记录于临时基线清单 | 364 条目逐一比对，0 缺失、0 变更 |

- `git log --oneline -3` 仅显示开工前基线提交 `30c1fb8 chore: initialize StellaJot baseline (v1.2 design docs and WP-01 OCR worker)`；本次未新增提交，改动均在工作区（`M .gitignore`、未跟踪的 `src/`、`src-tauri/`、`docs/wp02-core-report.md`、前端配置文件）。
- 未执行 `git init` / `git commit`；未改动 `ocr-worker/` 下任何文件（包括发布目录与模型）。
