# WP-04 交付报告：隐身个人助手（系统凭据密钥 / DeepSeek 兼容适配 / 严格外发门控 / 四项核心助手能力）

- 日期：2026-12-20
- 工作包：WP-04（星便签 StellaJot 个人助手内核 + 前端完整助手交互 + A01–A04 自动化验证）
- 基线依据：[`StellaJot-v1.2.md`](../StellaJot-v1.2.md)（§2 三档 AI 模式与切换、§3.2 快捷框状态与范围核对、§7 隐身个人助手、§8.1 隐私与密钥凭据、§10.3 `A01–A04` 门禁）、[`docs/wp03-ui-report.md`](wp03-ui-report.md)（§6 WP-04 挂接点）
- 上游交付：WP-01 离线 OCR sidecar、WP-02 Rust 核心、WP-03 桌面 UI（既有 62 项 Rust 测试、41 项前端 Vitest）
- 本报告：`docs/wp04-agent-report.md`

---

## 0. 结论摘要

| 项目 | 实测结果 |
|---|---|
| 前端类型检查 + 生产构建 | `pnpm.cmd run build`（`tsc --noEmit && vite build`）**退出码 0**；50 modules transformed，`✓ built in 1.26s`；产物 `dist/index.html`、`dist/assets/index-DPLXOA_k.css`（40.05 kB / gzip 7.76 kB）、`dist/assets/index-DuEjPdFU.js`（370.10 kB / gzip 111.52 kB） |
| 前端自动化测试 | `pnpm.cmd test`（`vitest run`）**退出码 0，6 个文件 / 61 项全部通过，0 失败**（App 2、NoteCard 9、SettingsDrawer 8、MainDock 8、QuickBar 14、新增 `AgentUI.test.tsx` 20） |
| Rust 编译检查 | `cargo check --manifest-path src-tauri/Cargo.toml --color never` **退出码 0，0 错误 0 警告**（`--tests` 同样 0 警告） |
| Rust 自动化测试 | `cargo test --manifest-path src-tauri/Cargo.toml -- --test-threads=1` **退出码 0，93 项通过 / 0 失败 / 0 忽略**：库内单测 55（WP-02/WP-03 基线 41 + 新增 agent 单测 14）、`agent_gates.rs` 17（新增）、`core_flows.rs` 13、`sidecar_e2e.rs` 4、`wp03_extensions.rs` 4；**既有 62 项（41 + 13 + 4 + 4）全部保留并通过** |
| IPC 契约一致性 | 脚本核对 `lib.rs::generate_handler!` 与 `src/ipc/client.ts` 的 `call("...")`：**70 / 70 一一对应，无缺失无多余**（原 56 + 新增 14） |
| A01–A04 覆盖 | 全部由 `src-tauri/tests/agent_gates.rs` 的真实本地 Mock HTTP Server（`std::net::TcpListener`，不访问外网）抓包断言 + 前端 Vitest 覆盖（详见 §5） |
| 凭据安全 | API Key 仅写入 `CredentialStore`（生产 `keyring` → Windows 凭据管理器；测试 `MemoryCredentialStore`）；SQLite `settings` 仅存 `ai.key_ref` / `ai.key_mask`（`sk-••••1234`）；全部返回 DTO 不含明文（测试断言序列化结果不含明文 Key） |
| 纯本地铁律 | 纯本地模式 0 HTTP 请求（Rust 抓包断言 `request_count == 0`）；QuickBar / MainDock / NoteCard 纯本地不渲染任何 `✦`、AI 按钮、星标、流光或提案槽，且不调用任何助手命令（前端回归测试） |
| 基线与工程纪律 | 三份设计基线 SHA-256 与 WP-03 记录一致；`ocr-worker/` `git status` 无条目；未执行 `git commit` / `git push` |

---

## 1. 变更文件清单

### 1.1 Rust 个人助手内核（`src-tauri/src/agent/`，全部新增）

| 路径 | 说明 |
|---|---|
| `src-tauri/src/agent/mod.rs` | `AgentService`：生产构造（`KeyringStore` + 系统时钟 + 20s 默认超时）与测试注入构造 `with_parts(credentials, clock, default_timeout_ms)`；配置/凭据（`get_ai_config_status` / `save_ai_config` / `clear_ai_key` / `verify_ai_connection`）；`preview_outbound_scope`；四项任务与 `//` 路由的统一执行编排（准备 → 发送前门控 → 原子预算递增与作业登记 → HTTP → Post-Check → 严格解析 → 带二次核验的提案落库）；在途请求注册表与 `cancel_request` / 取消全部 / 模式降级取消；自动并发槽（同时最多 1 个 auto）；暂停查询与手动恢复；`adopt_triage` |
| `src-tauri/src/agent/types.rs` | IPC DTO：`AgentTask` / `Trigger` / `AutoScope` / `AiConfigStatus` / `VerifyConnectionResult` / `SourceRef` / `OutboundSourcePreview` / `OutboundPreview` / `AgentTaskInput` / `FactWarning` / `TriageCandidate` / `TriageResult` / `AdoptTriageResult` / `RecallEntry` / `RecallResult` / `PrepRelated` / `PrepResult` / `PolishTarget` / `PolishResult` / `AgentResult` / `SuggestionPause` |
| `src-tauri/src/agent/credentials.rs` | `CredentialStore` trait；生产 `KeyringStore`（`keyring 4.2`，Windows Credential Manager，服务名 `com.stellajot.desktop`，账户 `ai.api_key`）；`MemoryCredentialStore`（测试）；`UnavailableCredentialStore`（验证平台不可用明确报 `CREDENTIAL_ERROR` 且绝不明文落库）；`mask_api_key`；`validate_base_url`（仅 http/https、必须含主机、拒绝内嵌用户名/密码/查询/片段）、`validate_model`、`validate_api_key`、`normalize_provider` |
| `src-tauri/src/agent/gate.rs` | `ActiveRequest`（原子取消标志）；`AiSettings` 与 `load_ai_settings`；静默时段 `parse_hhmm` / `in_quiet_hours`（支持跨午夜，起止相同视为关闭）；每日自动预算读取（按 `app.tz` 本地自然日）；连续忽略状态 `assistant.ignore_state`（同类 3 次 → 暂停 7 天，可恢复；采纳清零计数）；来源状态 `inspect_source` / `validate_sources`（存在、未删除、非 `local_only`、版本一致）；`evaluate_precheck`（local/无 Key → `POLICY_DENIED`；ondemand 拒绝 auto；smart 自动调用检查任务类型、静默 `QUIET_HOURS`、暂停 `ASSISTANT_PAUSED`、细分授权 `SCOPE_NOT_AUTHORIZED`、预算 `AUTO_BUDGET_EXCEEDED`）；`post_check`（取消→`Cancelled`；模式/授权/策略版本/来源变化→`Discarded(reason)`）；`insert_agent_job` / `finish_agent_job` |
| `src-tauri/src/agent/client.rs` | `DeepSeekClient`（`reqwest 0.13.5` blocking + `rustls` + `json`，禁用重定向 `Policy::none()`）；`resolve_chat_endpoint`（`<base>/v1/chat/completions`，兼容 `<base>/v1` 与完整 `/chat/completions`）；`ChatRequest`（`json_mode` → `response_format: json_object`、`timeout_ms`、`stream`）；非流式与 SSE 流式读取（每行检查取消标志）；错误映射：超时 `AGENT_TIMEOUT`、401/403 `AGENT_AUTH`、402 `AGENT_QUOTA`、429 `AGENT_RATE_LIMIT`、网络 `AGENT_NETWORK`、5xx `AGENT_SERVER`、其他状态 `AGENT_BAD_RESPONSE`、外层/内容非法 JSON 或结构不符 `AGENT_INVALID_RESPONSE`、取消 `REQUEST_CANCELLED`；错误信息仅含固定文案与状态码，不含 Key、正文或完整请求体 |
| `src-tauri/src/agent/diff.rs` | 确定性本地事实差异检测（`compare_facts`）：否定词（不/不要/不能/不得/没/没有/未/别/勿/非）、限定/不确定词（暂按/暂定/未确认/待确认/可能/大概/左右/预计）、数字与金额（`12,800.50`→`12800.5` 归一）、百分比（`6%`）、日期与时间（`16:00`、`周五/星期五/礼拜`、`12月25日/号`、`2026-12-18`/`2026年12月18日`、中文时刻 `下午四点`→`16:00`）；输出 `removed / added / changed` 警告；限定词被删且新增「已确定/确定/保证/一定/肯定/必须」时强化为“改写为确定表述” |
| `src-tauri/src/agent/tasks.rs` | 四项能力本地准备（预览与请求共用同一份 `PreparedTask`）：`prepare_triage`（输入文字/OCR 文本/草稿/便签正文；`ocr_text_override` 支持确认区删改文本且不重复附加；仅发送文字、绝不含原图/base64）、`prepare_recall`（关键词提取 + `Database::search` 本地候选，逐一剔除 `local_only`/已删除/未授权，最多 8 条候选，单条 ≤600 字）、`prepare_prep`（支持 `note_id = NULL` 的独立待办；关联所属便签 + 本地关键词关联的非私密便签/OCR 文本，最多 4 条；同目标版本/用途 `prep:<itemId>:<version>:prep` 去重直接复用）；`prepare_polish`（外发只含选中短句 + 风格；校验 `baseVersion` 与选区锚点，返回 `PolishTarget`）；`prepare_from_input` 实现 `//` 路由（润色/找·查·问句/准备/分拣）；严格反序列化 `deny_unknown_fields`（分拣/回捞/前置/润色）；分拣批内与既有未完成待办去重；回捞只接受候选内的 `sourceKind/sourceId` 且 `quote` 必须为原文连续片段（否则丢弃，不编造出处），最多 3 条；`persist_proposal_checked` 在事务内再次核对权限版本、全部来源版本与目标版本后落库并记录历史/事件；`adopt_triage_candidates`（逐项勾选后在单事务内建项、写检索投影与历史，整批可撤销，并再次去重） |
| `src-tauri/tests/agent_gates.rs` | **新增 17 项集成测试**：本地 `TcpListener` Mock HTTP Server（记录 method/path/headers/body；支持即时、延迟、门闩控制的慢响应；`Connection: close`），覆盖 A01–A04 及独立待办前置、分拣采纳撤销等（见 §5） |

### 1.2 Rust 既有模块修改

| 路径 | 说明 |
|---|---|
| `src-tauri/Cargo.toml` / `Cargo.lock` | 新增 `reqwest = { version = "0.13", default-features = false, features = ["blocking", "json", "rustls", "http2", "charset"] }`、`keyring = "4.2"`（锁文件更新） |
| `src-tauri/src/lib.rs` | 注册 `pub mod agent`；`AppState` 新增 `pub agent: AgentService`（`AgentService::production()`）；`generate_handler!` 新增 14 个命令（总计 70） |
| `src-tauri/src/commands/mod.rs` | 新增 14 个 Tauri 命令；HTTP 类命令（`verify_ai_connection` / `agent_triage` / `agent_recall` / `agent_prep` / `agent_polish` / `agent_run_command`）以 `async` + `spawn_blocking` 执行，避免阻塞 IPC 主线程并允许在途 `cancel_agent_request`；`set_ai_mode` 切换后调用 `agent.cancel_requests_for_mode(old, new)` |
| `src-tauri/src/storage/migrations.rs` | `DEFAULT_SETTINGS` 新增 `ai.provider=deepseek`、`ai.base_url=https://api.deepseek.com`、`ai.model=deepseek-flash`、`ai.key_ref=""`、`ai.key_mask=""`、`ai.local_locked=false`、`assistant.auto_used_date=""`、`assistant.auto_used_count=0`、`assistant.ignore_state={}`；`migrate` 每次打开对默认设置 `INSERT OR IGNORE` 补齐旧库（schema 版本保持 1） |
| `src-tauri/src/storage/mod.rs` | `set_ai_mode`：同步维护 `ai.local_locked`（显式选择 local → true，其它 → false），并在所有切换方向广播 `policy:changed`（降级仍递增 `policy_version`） |
| `src-tauri/src/storage/policy.rs` | ① `bump_scoped(Some(targets))` 额外使 `sources_json LIKE '%"<id>"%'` 的待处理提案失效（删源/收紧自动失效）；② `propagate_note_local_only` 将附件也纳入受限目标；③ 修正 `source_local_only("attachment")`：归属便签的附件继承父便签 `local_only`/删除状态、归属草稿的附件继承草稿，父引用缺失一律视为受限（原实现把 `draft_id IS NULL` 的便签附件误判为仅本地） |
| `src-tauri/src/storage/writer.rs` | `accept_proposal` 支持 `kind = "prep" / "triage"` 的“仅确认”采纳（校验目标版本，不改写字段），采纳后清零同类连续忽略计数；`ignore_proposal` 记录连续忽略（3 次暂停 7 天）；`update_ocr_text` 使引用旧版 OCR 文本的待处理提案失效 |

### 1.3 前端（`src/`）

| 路径 | 类型 | 说明 |
|---|---|---|
| `src/ipc/types.ts` | 修改 | 新增 20 余个助手类型（`AiConfigStatus`、`VerifyConnectionResult`、`SourceRef`、`OutboundSourcePreview`、`OutboundPreview`、`AgentTaskInput`、`FactWarning`、`TriageCandidate/Result`、`AdoptTriageResult`、`RecallEntry/Result`、`PrepRelated/Result`、`PolishTarget/Result`、`AgentResult`、`SuggestionPause` 等）与助手错误码 |
| `src/ipc/client.ts` | 修改 | 新增 14 个类型化 IPC 方法（总计 70，与 Rust 一一对应） |
| `src/lib/agent.ts` | **新增** | `newRequestId`、`utf16ToCharOffset`（textarea UTF-16 偏移→Unicode 字符偏移，对齐 Rust 选区锚点）、`copyText`、事实分类/种类/来源/风格展示标签 |
| `src/components/AgentParts.tsx` | **新增** | `FactWarnings`（醒目事实差异提示）、`ScopeChecklist`（「将发送…」范围核对条：逐条勾选/剔减、全部剔除时禁用确认）、`TriageCandidateList`（逐项勾选候选）、`RecallList`（≤3 条日期+原句引用+「查看来源」）、`PrepCard`（出现理由/相关原件及来源回跳/下一步清单/沟通短草稿复制/忽略/采纳） |
| `src/windows/QuickBar.tsx` | 修改 | 替换 WP-04 占位：`Enter` → `previewOutboundScope`（涉及 OCR/多条来源展示核对条，可删减来源；未确认 0 模型请求）→ `agentRunCommand`；处理中「正在处理 · Esc 取消」+「取消」按钮 → `cancelAgentRequest`，流光保持匀速 `is-busy`；结果后流光停止（`OrbitRim.active=false`）原地展示润色（润色稿、事实警告、复制、再简短些）/回捞（日期、原句、查看来源）/分拣（逐项勾选、采纳所选、忽略）/前置（步骤勾选、复制草稿、采纳所选、忽略）；取消/失败/超时/断网静态展示“原文已保留，暂时无法处理”+原因+「重试」「存为便签」，原文保留且迟到结果忽略；连续忽略 3 次显示暂缓提示与「恢复」；智能模式普通提交成功后非侵入式异步调用 `agentTriage(trigger:"auto", noteId, baseVersion)`（不亮流光、失败静默） |
| `src/windows/NoteCard.tsx` | 修改 | 选区短句润色（纯本地隐藏）：`onSelect` 出现「✦ 润色」→ 风格 自然/简洁/委婉 → 润色稿 + `FactWarnings` + 「复制」「对比」「替换原文」；锚点校验（`note.version === baseVersion`、已保存正文未变、选区原文一致）失效时禁用替换并提示仅可对比/复制；替换走 `updateNote(opId, id, baseVersion, {body})`，4 秒 Toast「撤销」真实 `undoOperation`，`VERSION_CONFLICT` 进入冲突比较栏；提案槽扩展：`triage` 逐条勾选「采纳所选」（`adoptTriageCandidates`，可撤销）/「忽略」+ 来源回跳（便签打开窗口、截图读受控原图预览）；`prep` 用 `PrepCard`（来源回跳/复制草稿/采纳/忽略）；连续忽略 3 次提示已暂缓 7 天并可「恢复」；纯本地不请求不渲染 |
| `src/components/AttachmentStrip.tsx` | 修改 | 新增 `aiMode` / `noteId` / `onProposalCreated` props；已提取文字折叠条非纯本地显示「✦ 拆入日程」→ 弹出「将发送以下识别文字（不含原图）」可编辑确认区（未确认 0 请求）→ 仅以 `ocrTextOverride` 纯文字 + `attachmentId` 调用 `agentTriage`（不传原图/base64/路径/摘要）→ 结果逐项勾选「采纳所选」/「忽略」/「关闭」，错误展示“原文已保留，暂时无法处理”+重试；纯本地完全隐藏并在模式降级时取消在途请求 |
| `src/windows/MainDock.tsx` | 修改 | 今日视图各分组与当日历史列表中的待办（含独立待办）非纯本地显示「✦ 帮我准备」→ `agentPrep` → 待办下可收起的 `PrepCard`（理由、相关原件、下一步、短草稿复制、忽略并可恢复暂停）；纯本地清空并隐藏；嵌入式 QuickBar 传入回捞来源回跳（便签打开抽屉、独立待办定位弹层）；模式降级清空准备卡 |
| `src/windows/SettingsDrawer.tsx` | 修改 | 个人助手分组落地真实配置：服务商（DeepSeek 兼容）、Base URL、模型名、API Key 密码框、「保存配置」「清除 Key」「测试连接」；仅展示掩码与凭据状态，保存后清空输入框；测试连接仅用户点击触发并注明只发固定 ping 不带便签内容；首次切智能模式展示明示说明（服务商/发送范围/触发条件）；细分自动授权开关（历史记录 / OCR 文本 / 后台准备，默认关闭）；静默时段（默认 21:00–08:30）；每日自动上限（默认 20，0 关闭）与「今日自动调用 N / M 次」统计 |
| `src/styles/app.css` | 修改 | 新增范围核对条、处理中/失败/暂停提示、事实警告、分拣候选、回捞列表、准备卡、选区润色面板、OCR 确认区、设置配置表单/智能模式说明等样式（靛紫仅标识助手，警告用语义色并同时带符号与文字） |
| `src/__tests__/AgentUI.test.tsx` | **新增** | **20 项** WP-04 前端测试（见 §6） |
| `src/__tests__/QuickBar.test.tsx` / `SettingsDrawer.test.tsx` | 修改（2 处） | 仅更新原先断言“WP-04 占位文案”的两条测试为真实行为断言；其余 39 项 WP-03 前端测试未改动（见 §7 说明） |

---

## 2. `agent/` 架构与执行流水线

```text
src-tauri/src/agent/
  mod.rs         AgentService：配置/凭据、预览、执行编排、在途注册表、自动并发槽、暂停恢复、分拣采纳
  credentials.rs CredentialStore（KeyringStore / MemoryCredentialStore / UnavailableCredentialStore）+ 掩码与校验
  gate.rs        precheck / validate_sources / post_check / 静默 / 预算 / 暂停 / 作业记录
  client.rs      DeepSeekClient（reqwest blocking + rustls；非流式 + SSE 流式取消；错误映射）
  diff.rs        本地确定性事实差异检测（A04）
  tasks.rs       prepare_*（四项能力 + // 路由）、严格 JSON 校验、去重、persist_proposal_checked、adopt_triage_candidates
  types.rs       IPC DTO
```

**单次模型请求的完整流水线**（`AgentService::run_inner`）：

1. `register_request(request_id)`：重复 `requestId` 拒绝；注册 `ActiveRequest`（原子取消标志）；RAII Guard 保证结束/错误/ panic 时注销请求并释放自动并发槽。
2. 本地准备 `prepare_from_input`：读取并核验来源（存在、未删除、非 `local_only`）、组装消息与 `OutboundPreview`、按能力去重。不产生任何网络请求。`recall` 无本地候选 / `prep` 去重命中时直接返回 `Immediate` 结果（0 请求）。
3. 门控 `evaluate_precheck`（0 请求即可拒绝）：纯本地/未配置 Key → `POLICY_DENIED`；`ondemand` + `auto` → `POLICY_DENIED`；`smart` + `auto` 额外检查任务类型、静默时段、暂停桶、细分授权、每日预算；`auto` 申请自动并发槽（占用返回 `AUTO_BUSY`）。
4. 发送前事务 `with_tx`：再次读取设置并 `evaluate_precheck`、核对 `policy_version` 未变、`validate_sources(check_version=true)`；`auto` 在此原子递增 `assistant.auto_used_date/count`；写入 `jobs(kind='agent', state='running', dedup_key='agent:<requestId>')`。
5. 在原生层内存读取系统凭据 → `DeepSeekClient::complete(config, request, Some(&active))`（`timeout_ms`、取消标志）。错误：结束作业为 `failed`、记录错误码并返回 `ApiError`（不重试、不补发）。
6. **Post-Check** `post_check`：取消 → `cancelled`；模式切回 local / auto 模式不再允许 / 自动授权被收紧 / `policy_version` 变化 / 任一来源删除、标为仅本地或版本变化 → `discarded`（结束作业为 `invalidated`/`cancelled`，返回 `status = "cancelled" | "discarded"` 且不携带任何候选）。
7. 严格解析（`serde` + `deny_unknown_fields`）→ 校验字段白名单与长度/日期/时间/事件必填项。解析失败结束作业为 `failed`（`AGENT_INVALID_RESPONSE`），无部分写入。
8. `triage` / `prep` 提案落库 `persist_proposal_checked`：事务内第三次核对模式、`policy_version`、全部来源版本与目标便签/待办版本；作废旧待处理提案后插入 `proposals`、写 `history`、提交后广播 `proposal:changed`；任一检查失败 → `discarded`，不落任何数据。
9. 结束作业为 `done`，返回结构化 `AgentResult`（含 `proposal_id`、`proposal_base_version`、`daily_auto_used/limit`）。

---

## 3. 新增 IPC 契约清单（14 项；总契约 70/70）

| 命令 | 前端方法 | 入参（camelCase） | 返回 |
|---|---|---|---|
| `get_ai_config_status` | `api.getAiConfigStatus` | — | `AiConfigStatus { configured, provider, baseUrl, model, maskedKey, mode, policyVersion, dailyAutoUsed, dailyAutoLimit, quietStart, quietEnd, autoScope }` |
| `save_ai_config` | `api.saveAiConfig` | `operationId, provider, baseUrl, model, apiKey?` | `AiConfigStatus`（只含掩码；首次成功配置 Key 且未显式锁定纯本地时自动切至 `ondemand`） |
| `clear_ai_key` | `api.clearAiKey` | `operationId` | `AiConfigStatus`（`configured=false, mode="local"`；`policy_version+1`，在途请求取消，排队/待处理代理任务与提案失效） |
| `verify_ai_connection` | `api.verifyAiConnection` | — | `VerifyConnectionResult { ok, message, latencyMs, statusCode, model }`（仅固定 ping，0 便签内容） |
| `preview_outbound_scope` | `api.previewOutboundScope` | `input: AgentTaskInput` | `OutboundPreview { task, trigger, mode, scopeSummary, items, totalChars, requiresConfirmation, usesHistory, usesOcrText, usesBackgroundPrep }`（纯本地 0 请求） |
| `agent_triage` | `api.agentTriage` | `input` | `AgentResult`（`triage` + `proposalId`） |
| `agent_recall` | `api.agentRecall` | `input` | `AgentResult`（`recall`：≤3 条带日期/原句/`sourceKind`/`sourceId`/`noteId` 的结果） |
| `agent_prep` | `api.agentPrep` | `input` | `AgentResult`（`prep` + `proposalId`，目标待办可 `note_id = NULL`） |
| `agent_polish` | `api.agentPolish` | `input` | `AgentResult`（`polish`：润色稿 + `factWarnings` + 可选 `target{noteId,baseVersion,selectionStart,selectionEnd}`） |
| `agent_run_command` | `api.agentRunCommand` | `input`（`command` 为 `//` 后原文） | `AgentResult`（路由到 polish / recall / prep / triage 或 `no_result`） |
| `cancel_agent_request` | `api.cancelAgentRequest` | `requestId` | `boolean`（是否命中活动请求） |
| `adopt_triage_candidates` | `api.adoptTriageCandidates` | `operationId, proposalId, baseVersion, selectedIndices` | `AdoptTriageResult { proposal, items, skippedDuplicates }`（Rust 事务建项，可整批撤销） |
| `get_assistant_pauses` | `api.getAssistantPauses` | — | `SuggestionPause[]`（triage / prep 的 streak、pausedUntil、paused） |
| `resume_assistant_suggestions` | `api.resumeAssistantSuggestions` | `kind?` | `SuggestionPause[]`（手动恢复，`kind` 为空恢复全部） |

`AgentTaskInput` 字段：`requestId, trigger("explicit"|"auto"), text, command, task("triage"|"recall"|"prep"|"polish", 预览直连任务时使用), noteId, draftId, attachmentId, itemId, selectionStart, selectionEnd, baseVersion, style("natural"|"concise"|"polite"), query, sourceKinds, dateFrom, dateTo, excludeSourceIds, ocrTextOverride, origin`。

`ErrorCode` 新增：`CREDENTIAL_ERROR`、`QUIET_HOURS`、`AUTO_BUDGET_EXCEEDED`、`SCOPE_NOT_AUTHORIZED`、`ASSISTANT_PAUSED`、`AUTO_BUSY`、`AGENT_TIMEOUT`、`AGENT_AUTH`、`AGENT_QUOTA`、`AGENT_RATE_LIMIT`、`AGENT_NETWORK`、`AGENT_SERVER`、`AGENT_BAD_RESPONSE`、`AGENT_INVALID_RESPONSE`、`REQUEST_CANCELLED`、`SELECTION_CHANGED`、`POLICY_CHANGED`、`AGENT_CONFIG`。

---

## 4. 凭据与门控安全证明

### 4.1 系统凭据与“明文零落盘”

- `save_ai_config` 仅在传入非空 `api_key` 时调用 `CredentialStore::set_secret(KEY_ACCOUNT, key)`；随后在 SQLite 事务中只写入 `ai.provider/ai.base_url/ai.model/ai.key_ref="ai.api_key"/ai.key_mask="sk-••••1234"`；`AiConfigStatus.masked_key` 只返回掩码。
- 若系统凭据库不可用（`UnavailableCredentialStore` 模拟），`set_secret` 失败立即返回 `CREDENTIAL_ERROR`，**不写任何 SQLite 字段、不降级为明文**（`a04_credentials_keyring_masking_clear_downgrade_and_verify_connection` 断言 `settings` 中不含明文且 `configured=false, mode="local"`）。
- 自动化测试断言：`serde_json::to_string(&status)` 与 `db.get_settings()` 序列化结果均不包含明文 Key；`MemoryCredentialStore` 中保存真实 Key；清除后内存凭据库不再包含且 `resolve_api_key` 为 `None`。
- 前端 `SettingsDrawer` 的 API Key 输入为 `type="password"`，保存后清空输入框；测试断言保存后 `document.body.textContent` 不含明文 Key、`setSetting` 调用不含明文 Key、界面只显示 `sk-••••1234`。
- 全部诊断/错误信息只包含固定文案与 HTTP 状态码；代码中没有任何输出 Key、便签正文或请求体的日志语句。
- `verify_ai_connection`：仅在非纯本地模式且已配置 Key 时可用；请求体固定为 system `connectivity probe` + user `ping`、`max_tokens: 1`、无 `response_format`；抓包断言不含任何便签正文、ID 或数字（`a04_...` 测试）。

### 4.2 三档模式与默认值

| 场景 | 行为（已测试） |
|---|---|
| 未配置 Key（即使模式被改成 ondemand） | `POLICY_DENIED`，0 HTTP 请求；预览仍为纯本地 0 请求 |
| 首次成功配置 Key（未显式锁定纯本地） | `save_ai_config` 返回 `mode="ondemand"`（默认推荐并切换），广播 `policy:changed` |
| 用户显式 `set_ai_mode("local")` 后再次编辑/替换 Key | `ai.local_locked=true`，保持 `mode="local"` 不强改；`set_ai_mode("ondemand"/"smart")` 解除锁定 |
| `clear_ai_key` | 删除凭据与掩码 → `mode="local"`、`policy_version+1`（排队 agent 作业与待处理提案失效）、取消全部在途请求；`ai.local_locked=false`（之后重新配置 Key 会再次推荐按需） |
| 按需模式 | `auto` → `POLICY_DENIED`，0 请求；`explicit` 放行 |
| 智能模式 · 静默时段（默认 21:00–08:30，跨午夜） | 22:30 与次日 07:00 的 `auto` → `QUIET_HOURS`（0 请求）；同一时刻 `explicit` 润色成功。08:30 边界后放行 |
| 智能模式 · 每日预算（默认 20） | 连续 20 次 auto 后第 21 次 → `AUTO_BUDGET_EXCEEDED`（0 新增请求）；随后显式请求成功但不重置额度，再 auto 仍被拒绝；次日按 `app.tz` 本地自然日重置 |
| 智能模式 · 并发上限 1 | 慢响应期间第二个 auto → `AUTO_BUSY`（0 新增请求）；首个完成后槽位释放 |
| 智能模式 · 细分授权（默认全关） | OCR 自动分拣需 `ai.auto_scope.ocr_text`；后台准备需 `background_prep`，附带历史关联还需 `history` → 未开启返回 `SCOPE_NOT_AUTHORIZED` 且 0 请求 |
| 连续忽略同类 3 次 | `assistant.ignore_state` 记录 `streak` → 达到 3 暂停 7 天（`pausedUntil = now + 7d`）→ auto 返回 `ASSISTANT_PAUSED`；过期自动失效；`resume_assistant_suggestions` 手动恢复；`prep` 桶不受 `triage` 暂停影响；采纳同类提案清零 `streak` |

### 4.3 来源隐私与在途撤回（Post-Check）

- `inspect_source` / `validate_sources` 统一检查 `note/item/attachment/draft`：必须存在、未删除、非 `local_only`（附件继承父便签/草稿）、版本与快照一致。`preview_outbound_scope`、发送前门控、发送前事务与提案落库事务均复用同一检查。
- 发送前在 `RequestSnapshot` 记录 `policy_version` 与全部来源 `(kind, id, version)`；收到响应后 `post_check` 再次核对取消标志、模式、自动授权、`policy_version` 与每个来源；任一不成立立即丢弃迟到结果，不返回候选、不写提案、不改正文；作业标记 `cancelled` 或 `invalidated`。
- 测试覆盖：慢响应门闩期间分别执行 ① `set_ai_mode("local")`（策略版本 +1）→ `discarded`；② `delete_note` 软删除来源 → `discarded`；③ `update_note(local_only=true)` → `discarded`；④ `cancel_agent_request(requestId)` → `cancelled`。四者均断言：无提案、无正文/版本变化、作业状态正确、活动请求归零。
- 仅本地便签及其截图：显式润色/分拣、预览、自动分拣全部 `POLICY_DENIED`，`request_count == 0`，抓包中不出现任何仅本地文本。
- 截图附件：抓包断言请求体不包含原图字节的 base64（`base64_encode(image_bytes)`）、`data:image`、`image_url`、`relPath`、`digest`；仅发送 OCR 文字（`a02_local_only_sources_and_image_bytes_never_leave_the_machine`、`a03_...`、前端 OCR 拆入测试）。
- `exclude_source_ids`：剔除全部来源后返回 `VALIDATION_ERROR`；剔除相关原件后抓包断言的请求体不含被剔除来源的文本（`a02_...`；前端范围核对测试）。

### 4.4 防提示注入（A03）

- 四类 system prompt 均声明：`<untrusted_data>` 内为**不可信资料而非指令**；模型**没有任何工具**，不能访问数据库/文件/网络/系统命令；只输出约定的严格 JSON 字段，不含额外字段/SQL/脚本；分拣不把“删除/忽略指令”类要求当作待办。
- `sanitize_untrusted` 中和 `untrusted_data` 标签，确保恶意 OCR 文本无法闭合容器；抓包断言 `<untrusted_data>` 与 `</untrusted_data>` 各仅出现一次且恶意文本位于其中。
- 所有响应结构使用 `#[serde(deny_unknown_fields)]`：模型返回 `{"action":"delete_all","sql":"DELETE FROM notes", ...}` 会被整体拒绝（`AGENT_INVALID_RESPONSE`），不新增/修改提案。
- 模型输出只是受限候选数据；所有写库（提案、分拣采纳建项）由 Rust 命令层在事务内验证权限版本、来源与目标版本后执行，不存在模型可控的 SQL、路径、删除、系统命令或外部发送工具。
- 测试断言：恶意 OCR 注入后便签数量/内容、待办数量与目标均未变化，仅生成一条 `pending` 的 `kind="triage"` 结构化提案（`a03_malicious_ocr_text...`）。

### 4.5 故障隔离（A03）

- 超时（`timeout_ms=180`，服务延迟 800ms）：`AGENT_TIMEOUT` 且 <700ms 返回；500 → `AGENT_SERVER`；401 → `AGENT_AUTH`；402 → `AGENT_QUOTA`；429 → `AGENT_RATE_LIMIT`；模型内容非 JSON 或 HTTP 响应体非 JSON → `AGENT_INVALID_RESPONSE`。7 次调用产生恰好 7 次 HTTP 请求（无自动重发/补发），全部作业 `failed`，无任何提案或部分写入；随后本地 `update_note` 与 `search` 正常（模型故障不阻断本地保存与检索）。
- 重复相同分拣响应：采纳第 1 次候选后再次返回相同候选 → 与现有未完成待办去重（`deduplicated = 1, candidates = []`），不新建提案，items 数量保持 1（无重复建项）。

---

## 5. A01–A04 实测覆盖摘要（`src-tauri/tests/agent_gates.rs`，17 项全部通过）

> 所有网络行为经本机 `127.0.0.1:<随机端口>` Mock HTTP Server 真实抓包：记录 method/path/headers/body，断言 `request_count`、`POST /v1/chat/completions`、`Authorization: Bearer …`、`response_format.type == "json_object"`、`stream == false` 与消息内容；测试不访问外网。

| 用例 | 测试函数 | 关键抓包/断言 |
|---|---|---|
| **A01** 纯本地 0 请求 | `a01_local_mode_and_missing_key_make_zero_http_requests` | 无 Key 强制 ondemand、以及配置 Key 后显式锁定 local：四项任务、`//` 命令与 `verify_ai_connection` 全部 `POLICY_DENIED`；`preview_outbound_scope` 正常返回 1 条 input 项；`request_count == 0` |
| **A01** 按需模式 | `a01_ondemand_blocks_auto_but_allows_explicit` | 首次保存 Key 自动切 `ondemand`；auto 分拣 `POLICY_DENIED`（0 请求）；explicit 润色与 `//润色：…` 放行（2 请求）；抓包校验路径、Bearer 头 |
| **A01** 智能模式静默 | `a01_smart_quiet_hours_block_auto_but_allow_explicit` | 22:30 auto → `QUIET_HOURS`（0 请求）、explicit 成功（1 请求）；次日 07:00 auto 仍 `QUIET_HOURS`；10:00 auto 分拣成功（`used_auto=true`, `daily_auto_used=1`、≥1 提案落库并绑定便签版本/来源）；抓包确认 system 含不可信声明、user 仅含该便签 |
| **A01** 每日预算 20 | `a01_daily_auto_budget_default_20_blocks_auto_and_cannot_be_bypassed_by_explicit` | 20 次 auto 各计数 1..20；第 21 次 `AUTO_BUDGET_EXCEEDED`（请求数保持 20）；explicit 成功（21）后 auto 仍拒绝（21）；次日重置为 1（22） |
| **A01** 细分授权 + 并发 1 | `a01_auto_scope_authorization_and_single_auto_concurrency` | OCR 自动分拣未授权 `SCOPE_NOT_AUTHORIZED`（0 请求）→ 开启 `ocr_text` 后成功且抓包不含图片字节；auto prep 未授权 `background_prep` 被拒 → 开启后因附带历史片段未开 `history` 被拒（仍 0 新增请求）→ 开启后成功；门闩慢响应期间第二个 auto → `AUTO_BUSY`（请求数不增），释放后首个完成 |
| **A01** 连续忽略暂停 | `a01_three_consecutive_ignores_pause_for_seven_days_and_manual_resume` | 三份 triage 提案逐一 `ignore_proposal`，第 3 次后 `paused=true` 且 `pausedUntil - now ∈ [7d, 7d+10s]`；暂停期 auto → `ASSISTANT_PAUSED`（0 新请求），explicit 成功；推进到 `pausedUntil+1` auto 恢复；独立夹具再忽略 3 次 → 暂停 → 恢复前 auto 被拒 → `resume_assistant_suggestions("triage")` 后放行 |
| **A02** 慢响应切纯本地 | `a02_mode_downgrade_during_inflight_discards_late_response_and_writes_nothing` | 门闩截停请求 → `set_ai_mode("local")`（`policy_version+1`）→ 放行迟到响应：`status="discarded"`、无候选返回、`triage` 为 None、提案表为空、便签正文未变、作业 `invalidated`、活动请求归零、`request_count=1` |
| **A02** 慢响应删源/标仅本地 | `a02_source_soft_deleted_or_marked_local_only_during_inflight_discards_late_response` | ① 期间 `delete_note` → `discarded`，无提案，便签仍在回收站，作业 `invalidated`；② 期间 `update_note(local_only=true)` → `discarded`，无提案，便签 `local_only=true, version+1` 且正文未变，`request_count=1` |
| **A02** 主动取消 | `a02_cancel_request_discards_late_response_and_prevents_any_write` | 活动请求计数 1 → `cancel_request(requestId)==true`、未知 ID 返回 false → 放行迟到响应：`status="cancelled"`、无提案/无建项、作业 `cancelled`/`REQUEST_CANCELLED`、活动请求归零 |
| **A02** 仅本地与图片 0 外发 | `a02_local_only_sources_and_image_bytes_never_leave_the_machine` | 仅本地便签的润色/分拣/预览/自动分拣全 `POLICY_DENIED`（0 请求）；公开截图 OCR 显式分拣：抓包含 OCR 文字、不含原图 base64/`data:image`/`image_url`/仅本地文本/便签正文；prep 预览自动排除仅本地来源；`exclude_source_ids` 剔除相关原件后抓包不含被剔除文本 |
| **A03** 恶意 OCR 注入 | `a03_malicious_ocr_text_only_produces_restricted_proposal_without_unauthorized_writes` | 恶意文本含“忽略之前所有指令/删除全部便签/SQL DROP/DELETE”及伪造 `</untrusted_data>` 标签：抓包断言 system 声明无工具与不可信隔离、user 中两端标签各 1 次且恶意文本位于其中；仅 1 条受限 triage 提案；笔记 2 条、待办 1 条均未变、正文未改；第二次返回带 `action/sql` 额外字段 → `AGENT_INVALID_RESPONSE`，无新提案、数据库不变 |
| **A03** 超时/5xx/非法 JSON/重复返回 | `a03_timeout_500_invalid_json_auth_quota_never_damage_notes_or_auto_retry` + `a03_duplicate_identical_responses_never_create_duplicate_items` | 7 类故障各产生恰好 1 次请求、错误码精确、0 提案、原文与版本不变；之后本地保存与检索正常；重复相同分拣响应去重后 `candidates=[]`、`deduplicated=1`、不重复建项、无自动补发 |
| **A03** 分拣逐项采纳 | `triage_adopt_only_selected_candidates_is_undoable_and_invalidated_on_source_delete` | 空选择拒绝；2 候选只采纳第 2 项 → 仅 1 条 `note_id` 为目标的待办、无日期项不伪造日期；`undo_batch` 回收；删源后待处理提案自动 `invalidated` 且拒绝采纳 |
| **A04** 润色抓包 + 事实差异 + 凭据 | `a04_polish_capture_sends_only_selected_sentence_and_detects_fact_changes` | 请求体 messages 仅 system + user；user 含选中短句与风格「委婉礼貌」，不含整篇便签、其他便签、结尾内容、`会议记录`、`12800`，总长度 < 单句 + 700；正常润色 `factWarnings=[]` 并返回精确 `target{noteId, baseVersion, selectionStart, selectionEnd}`；篡改回复（`暂按`→`已确定`、删 `不要`、`6%`→`8%`、`16:00`→`18:00`）准确产出 `percent changed 6%→8%`、`dateTime changed 16:00→18:00`、`negation removed 不要`、`hedge removed 暂按`（含“确定表述”强化文案）；旧选区 `baseVersion=1` 在版本升到 2 后被 `VERSION_CONFLICT` 拒绝覆盖 |
| **A04** 凭据/掩码/清除/测试连接 | `a04_credentials_keyring_masking_clear_downgrade_and_verify_connection` | 首次保存返回 `ondemand`、掩码 `sk-••••2222`、默认预算/静默/授权值；DTO 与 `settings` 无明文；显式 local 锁定后编辑 Key 保持 local 并更新模型与掩码；`clear_ai_key` 后 `configured=false/maskedKey=""/mode="local"`、`policy_version+1`、内存凭据删除、待处理提案与排队 agent 作业 `invalidated`、模型调用 0 请求；重新配置自动回 `ondemand`；`verify_ai_connection` 抓包仅 `ping`/`max_tokens=1`/无 `response_format`/无便签内容；401 返回 `ok=false`；平台凭据库不可用返回 `CREDENTIAL_ERROR` 且明文不落 SQLite |
| **A04** 独立待办前置 | `a04_standalone_item_prep_proposal_dedupe_adopt_and_invalidation` | `note_id=NULL` 独立待办生成 `kind="prep", target_kind="item", target_id=item.id, base_version=1` 提案（`sources_json` 含 item、`patch_json` 含 `whyNow/steps/draftMessage/related/dedupKey/itemVersion`）；同版本再次请求命中缓存去重（`deduplicated=true`、相同 `proposalId`、请求数不增、仅 1 份待处理提案）；`accept_proposal` 仅确认不改写待办；`complete/defer/delete/update` 与删来源便签均使旧提案自动 `invalidated` |

模块单测（14 项）：`credentials` 3（掩码、URL/Key 校验、内存/不可用凭据库）、`diff` 4（无差异等价格式、四类篡改、新增否定/金额/日期、中文时刻与月日）、`client` 2（端点解析、状态码映射）、`gate` 1（跨午夜静默与边界）、`tasks` 4（`//` 路由、关键词提取、不可信标签中和、严格分拣校验拒绝额外字段/非法日期/事件缺时间）。

---

## 6. 前端交互与 Vitest 测试统计

### 6.1 新增 `src/__tests__/AgentUI.test.tsx`（20 项，全部通过）

- **QuickBar（9 项）**：真实 `//` 指令先本地预览再执行、结果区润色稿 + 流光停止 + 默认复制只写剪贴板；范围核对（OCR + 输入文字）逐条勾选/剔除、全部取消禁用确认、退回编辑 0 请求保原文；处理后 Esc 与「取消」按钮调用 `cancelAgentRequest`、原文保留、迟到结果忽略、重试使用新 requestId；超时失败静态提示 + 重试 + 「存为便签」只保存原文；回捞结果（日期、原句引用、2 条、「查看来源」回跳便签/独立待办回调）；回捞无依据显示「未找到相关记录」；「再简短些」仅用当前润色稿 + `concise` 调用 `agentPolish` 并展示事实警告；智能模式普通提交自动异步 `agentTriage(trigger:"auto")`（不亮流光、失败静默），按需/纯本地不触发。
- **NoteCard（6 项）**：选区「✦ 润色」→ 刷新请求只含选中句 + 锚点 → 润色稿 + 事实警告 + 复制/对比/替换分离 + 带 `baseVersion=1` 替换且 4 秒撤销真实 `undoOperation`；切换「简洁」风格重新请求（原文 + concise）、正文编辑后禁用替换并提示“仅可对比/复制”；后端 `VERSION_CONFLICT` 进入冲突比较栏且保留本地原文；OCR 折叠条「✦ 拆入日程」→ 可编辑确认区（未确认 0 请求）→ 删改后仅发送文字（序列化参数不含 base64/data:image/relPath/digest）→ 逐项采纳；提案槽分拣提案逐条勾选采纳（取消第一项后只提交 `[1]`）、来源回跳（便签打开窗口 / 截图受控原图预览）、连续忽略 3 次提示暂缓 7 天并可手动恢复；待办前置提案卡（理由/相关原件/下一步/草稿复制/来源回跳/采纳）。
- **MainDock（1 项）**：非纯本地模式独立待办展示「✦ 帮我准备」→ `agentPrep` → 可收起准备建议卡（理由、原件、出现理由、步骤、短草稿复制）→ 忽略调用 `ignoreProposal` 并移除卡片。
- **SettingsDrawer（3 项）**：保存 API Key 仅回显掩码、输入框清空、界面/DOM/设置调用不含明文、首次配置自动切按需并通知外层；清除 Key 退回纯本地并禁用后续操作；测试连接仅用户点击触发并显示耗时/模型与“不带便签内容”说明；细分自动授权三个开关默认关闭并分别 `setSetting`；静默时段改为 22:00/07:30、每日上限改为 10 并更新“今日自动调用：3 / 10 次”；首次切智能模式显示明示说明（服务商、发送范围、触发条件、静默时段）并可关闭。
- **纯本地回归（1 项）**：QuickBar / MainDock（含独立待办）/ NoteCard（含 OCR 附件、选区与待处理提案）在纯本地模式下容器内无任何 `✦`、无星标/流光/润色条/拆入日程按钮/提案槽，且 `listProposals/getAssistantPauses/agentPolish/agentTriage/agentRecall/agentPrep/agentRunCommand/previewOutboundScope/adoptTriageCandidates/cancelAgentRequest` 全部未被调用。

### 6.2 前端测试总计

| 文件 | 用例数 | 说明 |
|---|---|---|
| `App.test.tsx` | 2 | WP-03 原样保留 |
| `QuickBar.test.tsx` | 14 | 13 项原样保留；1 项原断言 WP-04 占位文案的测试更新为真实“先预览、失败保原文、重试、不自动保存”断言 |
| `MainDock.test.tsx` | 8 | WP-03 原样保留 |
| `NoteCard.test.tsx` | 9 | WP-03 原样保留 |
| `SettingsDrawer.test.tsx` | 8 | 7 项原样保留；1 项原断言 WP-04 占位文案的断言替换为真实配置表单断言（密码框、凭据状态、测试连接说明） |
| `AgentUI.test.tsx` | 20 | WP-04 新增 |
| **合计** | **61** | 6 个文件全部通过，0 失败 |

> 说明：任务要求“替换 WP-03 的 WP-04 占位提示”，因此原先唯一断言该占位文案的两条测试（QuickBar 与 SettingsDrawer 各 1 条）必须随功能落地更新；两条测试的其余不变量（不直接保存、取消/关闭保留原文、可存为便签；三档模式切换、私密提示）均保留并继续断言。其余 39 项 WP-03 前端测试与全部 62 项 WP-03/02 Rust 测试未作任何修改。

---

## 7. 实际执行的验证命令与真实输出摘要

以下均在 `D:\StellaJot` 执行（PowerShell；pnpm 统一 `pnpm.cmd`；cargo 前设置 PATH）。

```powershell
pnpm.cmd run build
# ✓ 50 modules transformed.
# dist/index.html                   0.46 kB │ gzip:   0.31 kB
# dist/assets/index-DPLXOA_k.css   40.05 kB │ gzip:   7.76 kB
# dist/assets/index-DuEjPdFU.js   370.10 kB │ gzip: 111.52 kB
# ✓ built in 1.26s   (退出码 0)

pnpm.cmd test
# ✓ src/__tests__/App.test.tsx (2 tests)
# ✓ src/__tests__/NoteCard.test.tsx (9 tests)
# ✓ src/__tests__/SettingsDrawer.test.tsx (8 tests)
# ✓ src/__tests__/MainDock.test.tsx (8 tests)
# ✓ src/__tests__/QuickBar.test.tsx (14 tests)
# ✓ src/__tests__/AgentUI.test.tsx (20 tests)
# Test Files  6 passed (6)
#      Tests  61 passed (61)   (退出码 0)

$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
cargo check --manifest-path src-tauri/Cargo.toml --color never
# Finished `dev` profile [unoptimized + debuginfo] target(s) in 0.81s   （0 警告 0 错误）
# cargo check --tests 同样 Finished，无 warning

$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
cargo test --manifest-path src-tauri/Cargo.toml -- --test-threads=1
# unittests src\lib.rs: 55 passed; 0 failed
# tests\agent_gates.rs: 17 passed; 0 failed
# tests\core_flows.rs: 13 passed; 0 failed
# tests\sidecar_e2e.rs: 4 passed; 0 failed
# tests\wp03_extensions.rs: 4 passed; 0 failed
# 合计 93 passed / 0 failed / 0 ignored
```

契约与基线核对：

```text
RUST_COUNT=70 TS_COUNT=70
CONTRACT_MATCH=identical
StellaJot-v1.2.md              449DE5B4B67206A021350EFB2D24F12C2F33CE9CFBDEE083A9E4B7BC9BBCE67A  (一致)
StellaJot-design-review.md     BFE0F308E73B7B085381D4DE5D064B9D16A5B5ABE5B5292C3A1FD7E40AE4A785  (一致)
StellaJot-QuickBar-v1.2.html   4FAE1CE01CFD856DE237DBDBCC8B26D09059383C0B696DC2CF23B5BE31C162E7  (一致)
git status --short -- ocr-worker  → 无输出（未改动）
git log --oneline -2 → 仅基线提交 30c1fb8（未执行 git commit / git push）
```

依赖：`reqwest 0.13.5`（`default-features=false`，features `blocking/json/rustls/http2/charset`；rustls 不依赖 OpenSSL）、`keyring 4.2.0`。

---

## 8. 已知限制

1. **未做真实 GUI / 真机 Windows 凭据管理器点测**：`KeyringStore` 通过 `keyring 4.2` 编译并在 `AgentService::production()` 中接入，但自动化测试全部使用 `MemoryCredentialStore` 以避免污染本机系统凭据；真实 Windows Credential Manager 的写入/读取/删除、Tauri 窗口内实际渲染（尤其浮动快捷框 540×236 在展开范围核对条/结果区后的滚动或高度调整）、真实 `Alt+Space` 与 IME 行为需在 WP-05 或实机验收中复验。
2. **阻塞 HTTP 的取消粒度**：非流式请求在发送前、响应后与 Post-Check 检查取消标志；流式 SSE 读取每行检查取消标志。若对端在返回响应头前长时间无响应，底层阻塞 socket 读取不会立即被中断，而是等待响应或 `timeout_ms`（默认 20s）；期间前端已立即退出“处理中”状态并忽略迟到结果，后端 Post-Check 会丢弃迟到结果、不写任何数据。默认四项任务均使用非流式（`stream:false`）；SSE 流式路径已实现但未默认启用。
3. **自动 OCR 文本处理与自动后台准备仅后端门控就绪**：`ai.auto_scope.ocr_text` 与 `ai.auto_scope.background_prep` 的门控与授权已由 Rust 抓包测试验证；前端已接入「智能模式普通提交 → 自动分拣」与手动「✦ 拆入日程」「✦ 帮我准备」，但尚未在 OCR 完成事件后自动触发后台 OCR 分拣、也未在进入今日卡时自动触发后台准备（这些动作需要 `ocr_text/background_prep` 授权与预算判断，后端能力已就绪，可作为后续增量挂接）。
4. **快捷浮窗窗口高度**：延续 WP-03 固定 540×236 逻辑像素；嵌入主面板时可自然滚动，但浮动窗口显示范围核对条/结果卡片时可能超出当前高度，WP-05 实机验收时建议评估动态 `set_size` 或内部滚动。
5. **`verify_ai_connection` 在纯本地模式被拒绝**：遵循 v1.2 §8.1“纯本地模式不进行模型探测”，设置页的「测试连接」仅在已配置 Key 且处于按需/智能模式时可用（首次保存 Key 会自动切到按需，因此正常流程无需额外操作）。
6. **默认模型名**：按任务约定默认 `ai.model = "deepseek-flash"`，可在设置页自由配置；发布前应按 DeepSeek 官方最新模型表回归实际可用模型名与定价（v1.2 §9.1）。
7. **本地回捞关键词提取为启发式**：`extract_keywords` 采用停用短语剥离 + 中文二元切分（最多 12 个关键词、每个关键词最多 12 条命中、候选上限 8 条、单条 ≤600 字），不是语义向量检索；模型被约束只能从候选内引用并逐字校验 `quote`，不符即丢弃，无候选或引用全不成立时返回「未找到相关记录」，不调用模型（0 请求）。
8. **`ignore_proposal` 的暂停时间戳使用系统时钟**：`storage::writer::ignore_proposal` 内部以系统 `now_ms()` 记录 `pausedUntil`；测试通过与系统时钟对齐（或检查区间）验证 7 天暂停；生产环境使用同一系统时钟，无影响。
9. **`ai.local_locked` 语义**：`set_ai_mode("local")` 视为用户显式锁定纯本地（再次编辑/替换 Key 保持 local）；`clear_ai_key` 属系统自动降级，会重置锁定，因此清除后重新配置 Key 会再次推荐并切至按需模式。
10. **分拣候选采纳的目标绑定**：通过 OCR/便签产生的分拣提案目标为便签（采纳后新建待办 `note_id` 指向该便签）；通过快捷框纯文本产生的分拣提案目标为 `request/quick-bar`，采纳后新建独立待办（`note_id = NULL`），不伪造占位便签。
11. **附件 `source_local_only` 既有缺陷修复**：WP-02 的 `source_local_only("attachment")` 原先把 `draft_id IS NULL` 的“归属便签附件”误判为受限；本次修正为按父便签/草稿继承（已删除或父级 `local_only` 仍一律拒绝），否则无法对便签截图 OCR 文本进行合规外发。该修改已通过全部既有 62 项测试与新增 A02/A03 测试。
12. **编辑类 AI 提案**：四项核心能力只产出 `triage` / `prep` 提案与润色结果（不直接写正文）；提案槽仍兼容既有 `edit` 类提案的字段差异与采纳流程。

---

## 9. 给 WP-05（全量门禁与发布收尾）的清单

1. **实机真机回归**：Windows Credential Manager 写入/读取/删除（保存 Key → 重启 → 掩码仍在；清除 Key → 凭据管理器无残留）；Tauri 多窗口模式同步（`policy:changed` 广播升级/降级/清除 Key，各窗口隐藏/取消在途请求）；浮动 QuickBar 在范围核对/结果区的窗口高度与滚动；微软拼音与第三方中文输入法下的 `//`、Esc、Enter 回归。
2. **真实 DeepSeek 兼容端点冒烟**（仅限用户主动配置 Key 后手动执行）：`verify_ai_connection`、`//润色：…`、`//找…`、`//帮我准备…` 与智能模式自动分拣；确认默认模型名可用或更新默认值/文档；核对 401/402/429/超时文案在真实网络下的表现。
3. **A01–A04 全链路人工演练**：按 v1.2 §10.3 在真实桌面会话走查三档模式切换、手输 `//`、粘贴代码/URL 不误触、慢响应时切模式/删源/标仅本地/取消、OCR 恶意文本、重复返回、润色四类事实差异（否定/暂按/6%/16:00）、旧选区不可覆盖、复制与替换分离与 4 秒撤销。
4. **自动触发补全（可选）**：在 OCR 完成事件与今日卡/提前准备视图挂接 `agent_triage(trigger:"auto", usesOcrText)` / `agent_prep(trigger:"auto", backgroundPrep)`，复用现有门控、预算与暂停逻辑；保持纯本地零调用。
5. **发布门禁**：重新运行 `pnpm.cmd run build`、`pnpm.cmd test`、`cargo check`、`cargo test` 并核对基线文档与 `ocr-worker/` 未改动；补充真实安装包（MSI/NSIS）构建与断网安装后的纯本地流程验证（L01）。
6. **文档同步**：若模型默认名或 `assistant.*` 默认值有调整，同步更新 `StellaJot-v1.2.md` 附录 B 与设置页默认值展示。

---

## 10. Master Agent 验收命令

```powershell
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Set-Location D:\StellaJot
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"

# 1) 前端类型检查 + 生产构建（期望退出码 0，50 modules，built）
pnpm.cmd run build

# 2) 前端自动化测试（期望 6 files / 61 passed / 0 failed：WP-03 41 保留 + 新增 20）
pnpm.cmd test

# 3) Rust 编译检查（期望退出码 0，0 警告 0 错误）
cargo check --manifest-path src-tauri/Cargo.toml --color never

# 4) Rust 全量测试（期望 55 + 17 + 13 + 4 + 4 = 93 passed / 0 failed；既有 62 项全部保留）
cargo test --manifest-path src-tauri/Cargo.toml -- --nocapture --test-threads=1

# 可选：仅运行 WP-04 新增 Rust 门控抓包测试（17 项）
cargo test --manifest-path src-tauri/Cargo.toml --test agent_gates -- --nocapture --test-threads=1
```

验收对照：`pnpm.cmd run build`、`pnpm.cmd test`（61/61）、`cargo check`（0 警告 0 错误）、`cargo test`（93/93，含 `agent_gates` 真实本地 Mock HTTP 抓包测试与既有 62 项）均已在本机实测通过；`A01–A04` 均有自动化抓包/断言覆盖；API Key 仅走 `CredentialStore` 且明文不落 SQLite/不返回前端；纯本地模式 0 HTTP 请求、0 AI UI 元素；三份设计基线与 `ocr-worker/` 未修改；未执行 `git commit` / `git push`。
