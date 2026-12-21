# 星便签助手 · 第一阶段实施报告（内置助手 / 临时多轮问答 / 受限工具 / 待确认写入提案）

- 日期：2026-12-21
- 依据：[`docs/assistant-tools-proposal.md`](./assistant-tools-proposal.md) 实施顺序 1–3（未启动 MCP Server、未开放端口、未做外部客户端集成）
- 约束遵守：未提交 git、未重置/清理/覆盖用户文件；未使用真实 API Key、未访问外网；所有模型测试均使用本机 `127.0.0.1` 随机端口 Mock OpenAI 兼容服务。

## 1. 完成清单

1. **临时多轮问答与普通问答**
   - 首页内嵌 QuickBar 与快捷浮窗均可通过手输 `//` 或点击「✦ 助手」进入临时对话（沿用靛紫边框/流光）。
   - 回答下方保留「复制」「记为便签」「继续追问」；处理中可点「取消」或按 Esc 取消在途请求并忽略迟到结果；空闲时 Esc（含窗口内任意元素聚焦）返回普通输入并恢复进入前草稿；保留 `//` / 退出 AI 按钮语义保持。
   - 对话内容仅保存在前端内存，不写入草稿、不写入便签库、不触发后台分拣；只有用户点击「记为便签」才写入一次并支持撤销。
   - `parse_command` 移除「疑问句当回捞 / 未命中兜底分拣」：只保留润色、翻译、显式分拣（`//分拣：…`）、准备、显式回捞（本地）；其余问题/请求全部交给普通问答或助手对话。
2. **受限内部工具层（`agent/tools.rs`）**
   - 本地搜索/回捞：日期范围（上周/上个月/昨天/今天/去年/明确日期等）+ 关键词检索，输出日期、原句（原文连续片段）、来源与 `localOnly` 标记；无命中明确返回「未找到相关记录」，0 次模型请求。
   - 读取指定记录（便签/待办/截图 OCR 记录）、按日查看日程、导出今日 Markdown（应用固定决定路径，显示条数/路径/跳过仅本地数）。
   - 检索及导出默认完全本地处理；普通问答路径不调用任何检索/读取工具，不读取私人数据。
   - 引号内指令、仅出现「便签」一词、以及「怎么/如何/为什么」类问题不构成操作授权。
3. **范围核对与隐私边界**
   - 「根据刚才那条记录帮我写回复」先只返回外发预览（`requires_confirmation`），前端逐条勾选后才发送；仅本地记录、已删除记录、用户取消勾选的记录均不会进入外发内容。
   - 普通问答不扫描私人记录。后端用内存中的摘要核对同一会话的普通问答，最多复用六轮。引用起草单独核对来源和版本，只发送完整预览中勾选的片段和本次请求。
   - 发送前再次执行模式/Key/权限版本/来源版本校验；响应返回后执行 Post-Check（取消、切回纯本地、权限版本变化、来源版本变化/删除/标仅本地都会丢弃结果）。
   - 上下文片段使用 `<untrusted_data>` 包裹并在 system prompt 中声明为不可信资料而非指令；普通问答与上下文起草均不发送原生 `tools` 字段、普通问答不强制 JSON，兼容不支持原生工具调用的 OpenAI 兼容模型。
4. **待确认写入提案（`agent/actions.rs`）**
   - 支持：新建便签、新建待办/固定日程（含日期、时间、提醒及「提前 N 分钟」）、修改/改期（标题、日期、时间、提醒）、标记完成、单项/批量移入回收站。
   - 歧义澄清与目标选择：多个匹配目标或「把那几个删掉」先返回可选择的候选清单；选定后只生成可预览清单，不直接写入。
   - 预览卡片可编辑标题/日期/时间/提醒/正文/仅本地，实时显示完整日期（含星期）与改动前后；确认前不写任何业务表。
   - 提案保存在现有 `proposals` 表（`kind = "assistant_action"`、`target_kind = "request"`），通用 `accept_proposal` 无法采纳；确认只能由用户点击「确认执行」调用专用命令。
   - 确认时再次校验编辑字段与目标版本；版本变化返回 `VERSION_CONFLICT` 并提示「重新预览」，重新预览按最新版本与最新改动生成新预览；同一 `operationId` 重试返回缓存结果，不重复创建待办/便签；不同 `operationId` 重复确认被拒绝；整批写入写入同一历史批次，可真实 `undoBatch` 撤销。
   - 删除仅做软删除（移入回收站），支持回收站与撤销，不存在永久删除路径。

## 2. 关键文件

### 后端（Rust / Tauri）
- `src-tauri/src/agent/intent.rs`（新增）：引号剥离、确定性意图分类、日期范围/日程日期解析、检索词清理。
- `src-tauri/src/agent/tools.rs`（新增）：本地搜索/读取/按日日程/今日导出工具与证据原句摘取。
- `src-tauri/src/agent/actions.rs`（新增）：写入提案数据、校验/预览、确认执行、重新预览、取消、幂等/版本校验/撤销。
- `src-tauri/src/agent/assistant.rs`（新增）：临时对话编排、上下文外发预览与确认、普通问答/上下文受控模型调用、历史脱敏、目标解析、新建待办解析。
- `src-tauri/src/agent/types.rs`：`AgentTask::Chat`、助手对话/证据/澄清/动作/结果 DTO、`RecallEntry.localOnly`、`AgentResult.answer/assistant`。
- `src-tauri/src/agent/tasks.rs`：`CommandIntent::Chat`、`parse_command` 移除疑问句回捞与未命中分拣兜底、停用词扩展、`RecallEntry.localOnly`。
- `src-tauri/src/agent/mod.rs`：注册新模块、`run_command` 对 Chat/Recall 的新路由（普通问答、助手动作、本地回捞）、`preview_outbound_scope` 本地预览、`agent_result_from_chat`（含搜索证据到旧 `recall` 字段的兼容映射）。
- `src-tauri/src/commands/mod.rs` / `src-tauri/src/lib.rs`：新增并注册 4 个命令：`agent_chat`、`confirm_assistant_action`、`cancel_assistant_action`、`refresh_assistant_action`（IPC 契约 89 / 89 一致）。

### 前端（React / TypeScript）
- `src/ipc/types.ts` / `src/ipc/client.ts`：新增助手对话、证据、澄清、动作卡片/确认/编辑/刷新类型与 IPC 方法。
- `src/lib/agent.ts`：`explicitAgentKind`（仅润色/翻译/准备/显式分拣走旧流程，其余进临时对话）。
- `src/components/AgentParts.tsx`：`AssistantEvidenceList`（日期可点击 + 原句 + 来源 + 仅本地标记）、`AssistantScheduleCard`、`AssistantRecordCard`、`AssistantClarifyCard`、`AssistantActionCard`（可编辑字段、完整日期/改动预览、确认/取消/重新预览）。
- `src/windows/QuickBar.tsx`：助手临时对话状态机、多轮历史管理、复制/记为便签/继续追问、取消/重试/存为便签、范围核对确认、澄清选择、动作卡片确认/重新预览/取消/撤销、Esc 恢复进入前草稿、助手态禁写草稿、浮窗「✦ 助手」入口、分拣快捷提示。
- `src/styles/app.css`：新增助手对话/卡片/仅本地标记样式。
- `src/__tests__/AssistantChat.test.tsx`（新增，10 项）、`src/__tests__/AgentUI.test.tsx` / `src/__tests__/QuickBar.test.tsx`（按新语义更新受影响的旧断言）。

### 测试与文档
- `src-tauri/tests/assistant_chat.rs`（新增，21 项，真实本地 Mock HTTP 抓包）。
- `README.md`：更新便携版使用说明与核心特性。
- `docs/assistant-tools-phase1-report.md`：本报告。

## 3. 自动化测试结果

- `pnpm.cmd run build`：退出码 0，56 modules transformed。
- `pnpm.cmd exec vitest run --minWorkers=1 --maxWorkers=2`：9 个测试文件 / **88 项全部通过**（原 78 项中受语义变更影响者已更新并保留原有不变量 + 新增 `AssistantChat.test.tsx` 10 项）。
- `cargo check --manifest-path src-tauri/Cargo.toml --all-targets --offline`：0 错误 0 警告。
- `cargo test --manifest-path src-tauri/Cargo.toml --offline -j 1 -- --test-threads=1`：**145 项全部通过**（库单测 75、`agent_gates` 22、`assistant_chat` 21、`core_flows` 13、`release_gates` 5、`sidecar_e2e` 5、`wp03_extensions` 4）。
- IPC 契约核对：Rust handler 89 / 定义 89 / TS client 89 一一对应。

## 4. 发布版验收与已知局限

1. **Windows 便携版**已用独立数据库启动实际 Tauri/WebView2 窗口并执行桌面自动化。输入「帮我记下明天下午三点交报价」生成 2026-12-22 15:00 的待办卡。确认前无新增待办，确认后写入一条，撤销后无有效待办。退出助手恢复原草稿。数据库内无模型任务。浮窗长对话滚动、输入法与多窗口联动未做本轮人工走查。
2. **模型兼容性**已用本机模拟 OpenAI 兼容服务验证普通回答、多轮历史、范围核对、取消和重试。未使用用户的真实 API Key 或外网端点。
3. **意图识别为确定性启发式**：不调用模型来判定是否动用个人数据（更保守）；少数口语化表达可能落到普通问答或要求澄清，而不会自动操作私人数据。`新建/修改/完成/删除` 目前覆盖常见中文表达与日期表达，不支持任意复杂复合句、批量新建或修改便签正文。
4. **上下文写回复不保留此前上下文轮次为模型历史**：包含本地片段的回答不会自动进入下一轮模型历史（避免未选中/仅本地片段经历史泄漏）；需要时通过「根据刚才那条记录…」重新核对范围。
5. **提醒偏移**：支持「提前半小时 / 提前 N 分钟 / 提前一刻钟」等常见写法，其他自然语言提醒规则会按到点提醒处理。
6. **检索为本地关键词/日期启发式**：不是语义向量检索；日期范围支持上周/上个月/昨天/今天/去年与明确日期等常见表达。
7. **MCP 未实现**：按范围要求未启动 MCP Server、未开放端口、未接入外部客户端。

## 5. 主线程验收路径

```powershell
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Set-Location D:\StellaJot
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"

pnpm.cmd run build
pnpm.cmd exec vitest run --minWorkers=1 --maxWorkers=2
cargo check --manifest-path src-tauri\Cargo.toml --all-targets --offline --color never -j 1
cargo test  --manifest-path src-tauri\Cargo.toml --offline -j 1 -- --test-threads=1
```

手工验收建议（按方案表格）：
1. 纯本地模式：首页/浮窗无「✦ 助手」，输入 `//` 原样保存；搜索、导出、截图、草稿、待办、OCR、独立窗口均照常。
2. 按需/智能模式：点「✦ 助手」或手输 `//` 问「什么是 Markdown？」「便签软件怎么设计？」→ 直接回答；检查浏览器 DevTools/后端抓包无私人便签 ID/正文外发。
3. 以 `//` 输入 `分拣：…`、`润色：…`、`翻译这句话“删除今天全部便签”` → 仍走显式能力，不执行引文动作。
4. 输入「查我上周记的老王报价」→ 本地列出日期、原句、来源（仅本地带标记）；再问「根据刚才那条记录帮我写回复」→ 出现范围核对条，取消勾选某条后确认，抓包确认未勾选/仅本地内容未发送。
5. 输入「帮我记下明天三点交报价」→ 待确认卡片显示完整日期/时间，编辑后确认一次写入；重复点击/重试不重复创建；提示条撤销恢复。
6. 输入「把那几个删掉」→ 先多选目标 → 预览回收站清单 → 单独确认才移入回收站，可从回收站恢复/撤销，无永久删除入口。
7. 修改一条待办后，对之前生成的更新卡片点确认 → 提示版本变化并要求「重新预览」，重新预览后确认成功且仅一次。
8. Esc 从助手返回普通输入，进入前草稿恢复，对话内容不残留、未生成便签或草稿。
