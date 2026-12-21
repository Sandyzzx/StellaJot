# WP-06 交付报告：真机反馈 6 项集中打磨

- 日期：2026-12-20
- 工作包：WP-06（真机反馈 6 项集中打磨）
- 基线依据：[`StellaJot-v1.2.md`](../StellaJot-v1.2.md)、[`StellaJot-design-review.md`](../StellaJot-design-review.md)、[`StellaJot-QuickBar-v1.2.html`](../StellaJot-QuickBar-v1.2.html)、[`docs/wp05-release-report.md`](wp05-release-report.md)
- 本报告：`docs/wp06-polish-report.md`
- 所有构建、测试、体积与 OCR 基准数据均来自本机真实运行（Windows 11 AMD64，.NET 10.0.404，rustc/cargo 1.100.1，Node 24 / pnpm 10.34.9，Python 3.14.10 + Pillow 13.0.0）；未执行 `git commit` / `git push`。

---

## 0. 结论摘要

| 项目 | 实测结果 |
|---|---|
| 一键全量门禁 `scripts/verify-all.ps1` | **退出码 0，`ALL_GATES_PASSED`**：.NET **78** 项 + 前端 Vitest **69** 项 + Rust **112** 项全部通过；`cargo check --all-targets` **0 警告**；IPC 契约 **79 / 79 / 79** 完全一致；三份设计基线 SHA-256 与 `ocr-worker/models/manifest.json` + 4 个模型文件 SHA-256 全部匹配 |
| 首页极简重构 + 单一随手记槽 | 顶栏单行化并支持 `data-tauri-drag-region` 拖拽；保留 4 个克制图标（搜索 / 新建便签 / 设置 / 收起到右侧）+ 轻柔「隐藏到托盘」按钮；无边框 7 天周日历条；仅 1 条嵌入式 QuickBar + 轻量「记便签 / 加待办」切换；去卡片化内容流与悬停/聚焦浮现操作条 |
| 右侧桌面停靠与真正缩边 | `main-dock` 默认无边框 / 不占任务栏 / 320 宽 / 右侧停靠；启动按工作区右侧停靠（有有效历史几何则多屏 Clamp 恢复）；`dock_collapse_right` 原生缩为 **14×132** 贴右边缘拉手条并置顶、`dock_expand_right` 恢复 320×工作区高度并还原置顶；前端拉手点击或悬停 **160 ms** 展开；新增 5 个命令 + 2 项 Rust 几何单元测试 |
| 关闭到托盘无反应修复 | `main-dock` 的 `CloseRequested` 改为 `prevent_close()` + 持久化 + 隐藏；托盘左键单击 / 左键双击 / 右键「显示主面板」统一调用 `show_main_dock`（窗口缺失时按相同配置重建、缩边态自动展开、取消最小化并短暂置顶置前）；托盘「退出」优雅关闭 OCR 子进程后 `exit(0)` |
| OpenCode Go 连通与模型获取 | 端点解析支持 `/zen/go/v1`、`/zen/go`、`/inference/go/openai/v1`、`api.deepseek.com`、自定义兼容地址与 `/chat/completions`、`/v1`、`/models` 形态；`opencode.ai`（含子域）自动附加 `x-opencode-session: stellajot-<uuid>`；`verify_ai_connection` 支持表单覆盖参数并在显式点击时解除纯本地误拦；探测 `max_tokens=16` 且兼容 `reasoning_content`；`map_status_error` 提取上游 `error.message`（截断 160 字 + Key 脱敏）；新增 `list_models` / `list_ai_models`；设置页新增服务商预设、获取模型列表下拉、未保存表单测试连接 |
| 新应用图标 | `scripts/generate-icons.py`（2048px 超采样 + Lanczos）生成圆角矩形靛紫渐变星标，覆盖 PNG / 多尺寸 ICO / ICNS / Square*Logo / StoreLogo；Release EXE 资源与窗口图标实测已更新（提取 32×32 图标目视核对） |
| Release 大幅瘦身（实测） | 可部署总体积 **132.34 MiB → 48.23 MiB（-63.56%）**：`stellajot.exe` 20.82 → **10.51 MiB（-49.54%）**；`ocr/` 207 文件 111.52 → **9 文件 37.72 MiB（-66.18%）**；OCR 子进程改用 **Native AOT**（4.62 MB 原生 exe，0 裁剪/AOT 警告），27 样本基准指标与瘦身前完全一致（严格 CER 0.26% / 内容 CER 0.05% / Key 命中 100%），冷启动 727.8 → **149.9 ms** |
| 离线 OCR 质量与全测试 | .NET 78 项（含 17 黑盒 E2E；另将 AOT exe 替换进测试输出目录复跑 78 项亦全过）；Rust 真实 sidecar E2E 4/4；`tests/ocr/run_benchmark.py` 27/27 样本全部完成且指标 0 退化 |

---

## 1. 需求 1 · 首页极简重构

### 1.1 改动明细

| 文件 | 改动 |
|---|---|
| `src/windows/MainDock.tsx` | ① 顶栏改为单行 `dock-top`（`data-tauri-drag-region`）：左侧紧凑月份标题 `monthLabel(selectedDay)` + 非今天时极轻「今天」按钮（可见文字「今天」，`aria-label="回今天"`）；右侧 4 个图标按钮（`中文搜索` / `新建便签` / `设置` / `收起到右侧`）+ 轻柔关闭（`隐藏到托盘`），移除「快捷输入 / 浮窗 / 回收站 / 新建便签大按钮 / AI 模式胶囊」；② 移除 `inlineQuick` 开关，主面板只保留一条常驻嵌入式 `<QuickBar embedded />`，并用 `compose-switch` 提供轻量「记便签 / 加待办」切换（选择「加待办」时同一槽位显示单行输入 + 添加按钮，添加成功自动回到「记便签」）；③ 移除「以选中日为基准查看便签与日程」「已过 4:00 整理时刻」说明条/胶囊，移除独立 `quick-todo-form`；④ 底栏新增极轻文字入口：当前模式灰字 + 「回收站」（另保留设置抽屉「打开回收站」）；⑤ 收起到右侧 / 隐藏到托盘 / 缩边拉手事件逻辑（详见需求 2） |
| `src/styles/app.css` | 重写主面板相关样式：单行顶栏与 `.icon-btn`、无外框日历条（选中日柔和圆角高亮、`3px` 静默事项圆点、弱化切周箭头）、`.compose-slot` / `.compose-switch` / `.todo-slot-form`、嵌入 QuickBar 淡底轻描边、`.dock-tabs` 轻文字下划线切换、去卡片化 `.note-row` / `.resident-card` / `.today-item`（淡底、极细分割线、适度行距）、行内操作按钮默认 `opacity: 0` 仅在 `:hover` / `:focus-within` 柔和浮现（`@media (hover: none)` 下常显，DOM 始终存在且可键盘访问）、`.dock-foot` 底部极轻文字入口、`.model-field` 设置页模型行样式 |
| `src/styles/tokens.css` | 未改动（继续沿用三份设计基线令牌） |

### 1.2 受影响测试同步调整与新增

- `src/__tests__/MainDock.test.tsx`（8 项全部通过）：
  - 顶栏「今天」按钮改为非今天时出现（`aria-label="回今天"`），切日后再点击回今天；今天时不再显示该按钮。
  - 今日视图断言移除「已过 4:00 整理时刻」，并新增反向断言：页面不出现「整理时刻」与「以选中日为基准查看便签与日程」。
  - 独立待办新建路径改为：切到「加待办」→ 填写「独立待办标题」→ 点击「添加待办」→ 断言 `createItem` 参数与回到「记便签」。
  - 内联快捷输入/收起测试重写为：嵌入式 QuickBar 默认常驻且无「快捷输入」开关、顶栏 5 个按钮 `aria-label` 精确断言、底部「回收站」存在、收起到右侧 → 拉手态 → 点击展开 → 再次收起 → 悬停 160ms 自动展开 → 隐藏到托盘调用 `hideMainDock`。
  - 事件订阅断言增加 `dock:collapsed`，并验证事件驱动进入/退出拉手态。
- `src/__tests__/Wp06.test.tsx`（新增 2 项）：设置页 OpenCode Go 预设 / 获取模型列表 / 未保存表单测试连接成功与失败路径。

---

## 2. 需求 2 · 停靠桌面右侧与真正缩边

### 2.1 配置与启动摆放

- `src-tauri/tauri.conf.json`：`main-dock` 改为 `width: 320`、`height: 780`、`minWidth: 12`、`minHeight: 96`（保证原生可缩为 14px 拉手）、`decorations: false`、`skipTaskbar: true`、`center: false`、`resizable: true`。
- `src-tauri/src/window/mod.rs` 新增纯函数与常量：
  - `MAIN_DOCK_WIDTH = 320`、`DOCK_COLLAPSED_WIDTH = 14`、`DOCK_COLLAPSED_HEIGHT = 132`（`12..=16` 区间）、`dock_right_rect`、`dock_expand_rect`、`dock_collapsed_rect`、`is_collapsed_dock_width`、`dock_initial_geometry`。
  - `dock_initial_geometry`：`window_states` 中存在有效历史几何（有限且宽高 ≥ 100 逻辑像素）→ 交由 `clamp_geometry_to_work_area` 多屏安全恢复；否则默认停靠主显示器（或首个可用屏）工作区最右侧：`x = work.x + work.width - 320`、`y = work.y`、`height = work.height`、宽 `320`。
- `src-tauri/src/lib.rs::setup` 在 `app.manage(state)` 后调用 `window::setup_main_dock(&handle)`；成功/失败仅记录日志不阻塞启动。
- 单元测试：`window::tests::dock_right_rect_and_collapse_geometry_stick_to_work_area_edges`、`dock_initial_geometry_defaults_right_and_clamps_stored_multi_monitor`（覆盖主屏、负坐标副屏、窄工作区、已拔出显示器回退、缩边垃圾几何回退、无显示器描述）。

### 2.2 原生缩边 / 展开命令与事件

- `src-tauri/src/window/mod.rs`：
  - `dock_collapse_right(app)`：记录当前展开宽度与 `was_always_on_top`，应用 `14×132`（垂直居中、紧贴当前屏右边缘）几何，`set_always_on_top(true)`、`show()`，写入缩边标志并 `emit("dock:collapsed", true)`。
  - `dock_expand_right(app)`：按 `dock_expand_rect` 恢复右侧停靠（默认宽 320、高占满工作区、右边缘贴齐），`show()` / `unminimize()` / 还原 `always_on_top` / `set_focus()`，清除缩边标志、`emit("dock:collapsed", false)` 并持久化展开几何。
  - `toggle_dock_collapsed`、`dock_is_collapsed`、`hide_main_dock`。
  - `MAIN_DOCK_LAYOUT_BUSY` / `MAIN_DOCK_COLLAPSED` 双重保护：程序化缩放与缩边态期间 `handle_window_event` 与 `persist_window_geometry` 均跳过写入，保证 `window_states` 永不记录 14px 拉手几何。
- Tauri 命令（`src-tauri/src/commands/mod.rs` + `lib.rs` 注册）：`dock_collapse_right`、`dock_expand_right`、`toggle_dock_collapsed`、`get_dock_collapsed`、`hide_main_dock`。
- 前端：
  - `MainDock` 挂载时调用 `get_dock_collapsed` 并订阅 `dock:collapsed`（`events.onDockCollapsed`）；`dockCollapsed === true` 时渲染 `role="region" aria-label="主面板已收起"` 的整条 `.dock-edge-handle`（左侧圆角 8px、右侧贴边、半透明底 `color-mix`、柔和左向量阴影、`‹` 展开箭头，页面 HTML/body 背景透明，`data-dock-collapsed="true"`）。
  - 拉手点击立即展开；`onMouseEnter` 启动 160 ms 定时器防误触，`onMouseLeave` 取消；顶栏「收起到右侧」随时缩回。
  - `src/ipc/types.ts` 增加 `AiModelsResult`、`DomainEventName` 增加 `dock:collapsed`；`src/ipc/client.ts` 增加 `hideMainDock` / `dockCollapseRight` / `dockExpandRight` / `toggleDockCollapsed` / `getDockCollapsed` 与 `events.onDockCollapsed`。

---

## 3. 需求 3 · 修复「关闭后托盘还有图标，但点了没有反应」

- 根因：旧实现在 `main-dock` 的关闭请求上未拦截，窗口被销毁；托盘回调只对已存在的 `main-dock` 执行 `show/unminimize/set_focus`，找不到窗口时静默无操作。
- 修复（`src-tauri/src/window/mod.rs`）：
  1. `handle_window_event` 拦截 `main-dock` 的 `WindowEvent::CloseRequested { api, .. }`：`api.prevent_close()` → 持久化几何（非缩边态）→ `window.hide()`，窗口永不销毁。
  2. 统一 `show_main_dock(app: &AppHandle) -> Result<()>`：
     - 窗口不存在时用 `WebviewWindowBuilder::new(app, "main-dock", WebviewUrl::App("index.html#main-dock"))` 以相同无边框 / 320×780 / 最小 12×96 / 不占任务栏配置重建，并调用 `setup_main_dock` 重新右侧停靠；
     - 缩边态自动 `dock_expand_right`；
     - `unminimize()` → `show()` → 若原本非置顶则短暂 `set_always_on_top(true)` + `set_focus()` + 还原 `false`，否则直接 `set_focus()`，确保被遮挡时仍置前。
  3. `setup_tray`：左键单击（`Click { Left, Up }`）、左键双击（`DoubleClick { Left }`）与右键菜单 `tray-show-main` 全部调用 `show_main_dock(app)`。
  4. `tray-quit`：先置 `AppState::shutdown` 并 `state.ocr.shutdown()` 优雅关闭 OCR 子进程，再 `app.exit(0)`。
  5. 新增 `hide_main_dock` 命令供无边框顶栏「隐藏到托盘」按钮调用（缩边态不覆盖展开几何）。

---

## 4. 需求 4 · OpenCode Go 连通与「获取模型列表」

### 4.1 端点解析与请求头（`src-tauri/src/agent/client.rs`）

| Base URL 输入 | `resolve_chat_endpoint` | `resolve_models_endpoint` |
|---|---|---|
| `https://opencode.ai/zen/go/v1` | `.../zen/go/v1/chat/completions` | `.../zen/go/v1/models` |
| `https://opencode.ai/zen/go` | `.../zen/go/v1/chat/completions` | `.../zen/go/v1/models` |
| `https://opencode.ai/inference/go/openai/v1` | `.../openai/v1/chat/completions` | `.../openai/v1/models` |
| `https://opencode.ai/inference/go` | `.../go/v1/chat/completions` | `.../go/v1/models` |
| `https://api.deepseek.com` | `.../v1/chat/completions` | `.../v1/models` |
| `.../v1` | `<base>/chat/completions` | `<base>/models` |
| `.../chat/completions` | 原样 | 替换为 `<root>/models` |
| `.../models` | 替换为 `<root>/chat/completions` | 原样 |
| 任意自定义 `http(s)` 根地址 | `<base>/v1/chat/completions` | `<base>/v1/models` |

- `opencode_session_header(endpoint)`：仅当 host 为 `opencode.ai` 或其子域时返回 `("x-opencode-session", "stellajot-<uuid-v4>")`，无任何敏感信息；`complete()` 与 `list_models()` 都经 `apply_auth_and_session_headers` 自动附加。
- `map_status_error(status, body, api_key)`：
  - 提取上游 JSON `error.message`（兼容 `error` 字符串、`message`、`detail`、`error.code`）；
  - 脱敏：精确替换本次 Key 为 `[已脱敏]`，并兜底把任何 `sk-...` 令牌片段替换为 `[已脱敏]`；
  - 压缩换行后截断前 160 字（超出加 `…`），拼接到固定状态码文案后，例如「模型服务鉴权失败（HTTP 401），请检查 API Key：invalid key」。
  - 非 JSON 响应不会臆造摘要。
- 非流式响应解析：`choices[0].message.content` 非空优先，否则回退 `reasoning_content`，二者均空才判 `AGENT_INVALID_RESPONSE`；SSE 流式读取同样兼容 `delta.reasoning_content`。

### 4.2 `verify_ai_connection` 与 `list_ai_models`

- `AgentService::verify_ai_connection(&db)`（无参包装）保留原语义：纯本地模式返回 `POLICY_DENIED`、0 请求（既有 `agent_gates` 与 `release_gates` 断言 100% 兼容）。
- 新增 `AgentService::verify_ai_connection_with(db, base_url?, model?, api_key?)`：
  - 未传/空字段回退数据库设置 + 系统凭据库；任意非空表单覆盖参数即视为「用户主动点击」，即使当前为纯本地也允许仅含固定 `ping` 的探测（0 便签正文、0 待办、0 历史、0 截图）；无任何 Key 时仍 `POLICY_DENIED`。
  - 探测请求：`max_tokens = 16`、`temperature = 0.0`、`json_mode = false`、固定 system「connectivity probe」+ user `ping`。
- 新增 `DeepSeekClient::list_models(base_url, api_key)` 与 `AgentService::list_ai_models(db, base_url?, api_key?)`：
  - `GET <models_endpoint>`，仅带 `Authorization: Bearer <key>`（opencode.ai 附加会话头），0 请求体、0 便签/历史/OCR 数据；
  - 解析 `{ "data": [{ "id": ... }] }`、`{ "models": [...] }`、顶层数组（元素支持字符串或 `id`/`name`/`model` 字段），`BTreeSet` 去重并按字典序排序；
  - 返回 `AiModelsResult { models, endpoint, latencyMs }`；纯本地模式同样允许（设置页显式点击 + 有 Key）。
- Tauri 命令：`commands::verify_ai_connection(base_url?, model?, api_key?)`、`commands::list_ai_models(base_url?, api_key?)`（`spawn_blocking`）。

### 4.3 设置页（`src/windows/SettingsDrawer.tsx`）

- 服务商下拉预设：`DeepSeek 官方（api.deepseek.com）`、`OpenCode Go（opencode.ai/zen/go/v1）`、`自定义 OpenAI 兼容`；切换预设自动填入对应 Base URL（自定义保留用户输入便于编辑），并清空旧模型候选。
- 模型名输入旁新增「获取模型列表」按钮：调用 `api.listAiModels(当前 Base URL, 当前表单 Key 或 undefined)`；成功后展示耗时/端点说明并渲染「可用模型」下拉，选中自动填入模型名，仍支持自由手输；失败展示真实上游错误摘要且不影响表单。
- 「测试连接」按钮改为 `(!aiConfigured && !aiKeyInput.trim())` 才禁用；点击携带当前表单（含尚未保存）的 Base URL、模型名、API Key；成功显示耗时与模型，失败显示 `连接失败（耗时 ms · HTTP 状态 · 模型）：脱敏上游详情`。纯本地 + 未配置 Key 时两个主动探测按钮仍禁用。
- `src/ipc/types.ts` 新增 `AiModelsResult`；`src/ipc/client.ts` 更新 `verifyAiConnection(baseUrl?, model?, apiKey?)` 并新增 `listAiModels(baseUrl?, apiKey?)`。

### 4.4 测试覆盖（Rust 真实 Mock HTTP + 前端）

- `agent/client.rs` 单元测试 6 项：端点矩阵、opencode 会话头 host 判定、上游错误提取/脱敏/160 字截断、模型列表三种 JSON 形态、以及 `opencode_host_requests_attach_session_header_over_mock_http`（真实本地 TCP Mock HTTP + `resolve("opencode.ai")`，实际抓包验证 `GET /zen/go/v1/models`、`POST /zen/go/v1/chat/completions` 均携带 `Authorization: Bearer ...` 与 `x-opencode-session: stellajot-...`）。
- `src-tauri/tests/agent_gates.rs` 新增 4 项 + 既有断言更新：
  - `wp06_verify_connection_with_form_overrides_bypasses_local_false_block`（纯本地无参仍 0 请求拒绝；显式表单覆盖放行；路径 `/zen/go/v1/chat/completions`；`max_tokens=16`；Key 不出现在请求体）；
  - `wp06_verify_connection_accepts_reasoning_content_and_reports_redacted_upstream_error`；
  - `wp06_list_ai_models_gets_zen_go_models_sorted_deduped_and_never_carries_notes`（纯本地 + 显式点击可用；`GET` 空请求体；去重排序；错误摘要脱敏；清空 Key 后 0 请求）；
  - `wp06_list_ai_models_also_supports_models_and_array_response_shapes`；
  - 既有 `a04_credentials_keyring_masking_clear_downgrade_and_verify_connection` 中探测 `max_tokens` 断言由 `1` 更新为 `16`。
- 前端 `src/__tests__/Wp06.test.tsx`（2 项）覆盖服务商预设、未保存表单 Key 获取模型列表、下拉选中与自由手输、测试连接传参顺序、失败错误展示与明文 Key 不回显。

### 4.5 OpenCode Go 使用说明（真机）

1. 打开「设置 → 个人助手 → 模型服务与系统凭据」。
2. 「服务商」选择 **OpenCode Go**，Base URL 自动填入 `https://opencode.ai/zen/go/v1`（也兼容 `https://opencode.ai/zen/go`、`https://opencode.ai/inference/go/openai/v1` 或自定义地址）。
3. 在 API Key 输入框粘贴 Key（不必先保存/切模式），点击 **获取模型列表**，在「可用模型」下拉选择模型（或继续手输）。
4. 点击 **测试连接**：只发送固定 `ping`（`max_tokens=16`），返回真实耗时/状态码/脱敏后的上游错误；确认后点击 **保存配置**（Key 仅写入 Windows 凭据管理器）。
5. 说明：本机自动化通过本地 Mock HTTP 抓包与单元测试验证了端点拼接、`x-opencode-session` 请求头、模型解析与错误脱敏；**未使用真实 OpenCode Go Key 访问外网端点**，真实账号连通性需用户按上述步骤点一次「获取模型列表 / 测试连接」完成冒烟。

---

## 5. 需求 5 · 圆角矩形 AI 星标应用图标

- 新增 `scripts/generate-icons.py`（Python 3.14 + Pillow 13.0.0）：
  - 2048px 主画布超采样，最后按目标尺寸直接 Lanczos 缩小；圆角矩形占画布 88%（留 6% 呼吸边距），圆角半径 = 22% × 矩形边长；
  - 对角线渐变 `#726AF8`（左上）→ `#5049C8`（右下），叠加约 1.8% 内缩的白色极淡高光描边（α=46）；
  - 星标复用 `StellaJot-QuickBar-v1.2.html` / `QuickBar.tsx` 的 24×24 viewBox 几何：主四芒星（三次贝塞尔路径）与右上伴星（二次贝塞尔路径）按 48/32 段采样成多边形，暖白 `#FFFEFA`。
- 已覆盖生成：`32x32.png`、`64x64.png`、`128x128.png`、`128x128@2x.png`、`icon.png`（512）、`source.png`（1024）、`icon.ico`（16/24/32/48/64/128/256 七个尺寸）、`icon.icns`（icp4–icp6 + ic07–ic14，10 个 PNG 分块）、`StoreLogo.png`、`Square30/44/71/89/107/142/150/284/310Logo.png`。
- 验证：`resource.rc` 第 32512 号 ICON 指向 `icons/icon.ico`；用 `System.Drawing.Icon.ExtractAssociatedIcon` 从最终 `stellajot.exe` 提取 32×32 图标并目视核对为新的靛紫圆角星标；托盘与窗口图标复用 Tauri `default_window_icon`（由同一 `icon.ico` 生成）。

---

## 6. 需求 6 · Release 大幅瘦身

### 6.1 Rust Release 配置（`src-tauri/Cargo.toml`）

```toml
[profile.release]
opt-level = "s"
lto = "thin"
codegen-units = 1
strip = true
panic = "abort"
```

实测 `stellajot.exe`：**21,836,288 字节（20.82 MiB）→ 11,018,240 字节（10.51 MiB）**，减少 10,818,048 字节（-49.54%）。最终 Release 由 `pnpm.cmd exec tauri build --no-bundle` 产出（Tauri CLI 实际执行 `cargo build --bins --features tauri/custom-protocol --release`）；`build/stellajot/70ec4cf9d9e826bc/run/stdout` 无 `cargo:rustc-cfg=dev`，`out/tauri-codegen-assets/` 含最新内嵌前端资源（含最终 `index-B4secrj1.js` 对应哈希），确认不是 `cfg(dev)` 构建。

### 6.2 `.NET ocr-worker` Source Generation

- `Protocol/ProtocolMessages.cs`：新增 `ProtocolJsonContext : JsonSerializerContext`，注册 `OcrSuccessResponse` / `FailureResponse` / `HealthResponse` / `UnloadResponse` / `ShutdownResponse`；`ProtocolServer.cs` 改为 `JsonSerializer.Serialize(response, ProtocolJsonContext.Default.*)`，移除运行时反射序列化选项与 `UnsafeRelaxedJsonEscaping` 依赖（JSON 语义等价，测试与基准全部解析验证）。
- `Models/ModelVerifier.cs`：新增 `ModelManifestJsonContext`（`PropertyNameCaseInsensitive`、`ReadCommentHandling.Skip`、`AllowTrailingCommas`），`JsonSerializer.Deserialize(fs, ModelManifestJsonContext.Default.ModelManifest)`。
- `dotnet publish` 实测 0 警告、无 IL2026 / IL3050。

### 6.3 方案实测对比（同一机、同一最终源码）

| 方案 | 命令要点 | 产物文件数 | 总体积（字节 / MiB） | 冷启动（spawn→health） | 首次图片 OCR（墙钟） | 27 样本指标 | 结论 |
|---|---|---:|---:|---:|---:|---|---|
| **瘦身前**（WP-01/05 自包含 JIT 发布） | `dotnet publish -c Release -r win-x64 --self-contained true` | 207 | 116,935,249 / 111.52 | 727.8 ms | 1065.7 ms | 严格 CER 0.26% / 内容 CER 0.05% / Key 100% | 基线 |
| **方案 A**（Trim partial + 单文件压缩，原生库外置） | `PublishTrimmed=true`, `TrimMode=partial`, `PublishSingleFile=true`, `EnableCompressionInSingleFile=true`, `IncludeNativeLibrariesForSelfExtract=false`, `DebugType=none`, `DebugSymbols=false` | 11（实测时尚未含 `.lib` 剔除；剔除后 9 文件 / 46,518,898 B） | 46,523,336 / 44.37 | 692.1 ms | 951.6 ms | 与基线完全一致 | 可行；`TrimMode=full` 实测字节数相同（46,523,336） |
| **方案 B（采用）**（Native AOT） | `PublishAot=true`, `StripSymbols=true`, `DebugType=none`, `DebugSymbols=false`（已写入 csproj Release 条件属性） | **9** | **39,552,921 / 37.72** | **149.9 ms** | **676.2 ms** | **与基线完全一致** | **择优采用**：最小（比方案 A 再少 6.97 MB）、启动最快（冷启动约 1/5） |
| 方案 B 验证 | 将 AOT exe（连同 3 个原生 DLL）临时替换进 `.NET` 测试输出目录后 `dotnet test -c Release --no-build` | — | — | — | — | **78/78 通过** | 17 项黑盒 E2E 对 AOT exe 全过 |

- `StellaJot.OcrWorker.csproj` 已固化：
  - `Release` 配置：`PublishAot=true`、`StripSymbols=true`、`DebugType=none`、`DebugSymbols=false`、`EnableUnsafeBinaryFormatterSerialization=false`；
  - `PruneUnneededPublishArtifacts`（`AfterTargets="Publish"`）：删除 `**\*.pdb`、`**\*.lib`、`createdump.exe`、`mscordbi.dll`、`mscordaccore*.dll`、`Microsoft.DiaSymReader.Native.amd64.dll`（AOT 下不生成这些文件，目标对其缺失为无害 no-op；方案 A 下实测剔除 `onnxruntime*.lib` 等）。
- 最终发布目录 `ocr-worker/publish/win-x64/`（`dotnet publish ... -c Release -r win-x64 --self-contained true -o ocr-worker\publish\win-x64`，复现两次 exe SHA-256 一致）：

| 文件 | 字节数 | MiB |
|---|---:|---:|
| `stellajot-ocr.exe`（Native AOT） | 4,623,360 | 4.41 |
| `onnxruntime.dll` | 16,149,344 | 15.40 |
| `libSkiaSharp.dll` | 11,391,008 | 10.86 |
| `onnxruntime_providers_shared.dll` | 21,856 | 0.02 |
| `models/`（`manifest.json` + 4 个模型文件） | 7,367,353 | 7.03 |
| **合计（9 文件）** | **39,552,921** | **37.72** |

- 模型文件与 `manifest.json` 未改动：`scripts/verify-all.ps1` 继续逐项核验 4 个模型文件字节数与 SHA-256 与 manifest 一致；`scripts/prepare-release-ocr.ps1` 校验后复制 9 文件（37.72 MiB）到 `src-tauri/resources/ocr/`，Release 输出 `src-tauri/target/release/ocr/` 同样为 9 文件 39,552,921 字节。
- `scripts/verify-all.ps1` 第 5 步已同步修改：移除旧的「`ocr-worker` git status 必须干净」检查（本包合法修改了 `ocr-worker` 源码与 csproj），保留并打印「manifest + 4 个模型文件 size + SHA-256 校验通过」；三份设计基线 SHA-256 校验保持不变。
- 最终 `run_benchmark.py`（隔离复制发布目录到临时目录运行，scripts 输出 `tests/ocr/benchmark_results.json`）关键结果：
  - 27/27 样本完成，`protocol.all_ok=true`，退出码 0；严格 CER **0.26%**、内容 CER **0.05%**、Key 命中 **257/257 = 100%**、缺失行率 2.83%（内容缺失 0.43%）与瘦身前基线逐项相同；
  - 冷启动 **149.9 ms**（基线 727.8 ms）；首次图片 OCR **676.2 ms**（worker 675 ms，基线 1065.7 ms）；热 OCR 墙钟 P50/P95 = 417.5 / 2733.0 ms（非长图 408.7 / 463.9 ms）；
  - 峰值工作集 737.72 MB，卸载后 98.14 MB；发布目录统计 37.72 MB（models 7.03 / runtime+libs 26.29 / app 4.41）。

### 6.4 瘦身前后可部署体积对比（真实测量）

| 组成 | 瘦身前 | 瘦身后 | 变化 |
|---|---:|---:|---:|
| `src-tauri/target/release/stellajot.exe` | 21,836,288 B / 20.82 MiB | 11,018,240 B / 10.51 MiB | -10,818,048 B（**-49.54%**） |
| 离线 OCR 资源 `ocr/` | 207 文件 / 116,935,249 B / 111.52 MiB | 9 文件 / 39,552,921 B / 37.72 MiB | -77,382,328 B（**-66.18%**），文件数 -198 |
| **可部署合计（exe + `ocr/`）** | **208 文件 / 138,771,537 B / 132.34 MiB** | **10 文件 / 50,571,161 B / 48.23 MiB** | **-88,200,376 B（-63.56%）** |
| 其中 OCR 模型（不含可减） | 5 文件 / 7,367,353 B / 7.03 MiB | 5 文件 / 7,367,353 B / 7.03 MiB | 0（未改动） |
| 其中 OCR 运行时/应用 | 202 文件 / 109,567,896 B / 104.49 MiB | 4 文件 / 32,185,568 B / 30.69 MiB | -77,382,328 B（-70.62%） |

---

## 7. 验收命令与真实结果

```powershell
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Set-Location D:\StellaJot
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"

# 1) 一键全量门禁 -> ALL_GATES_PASSED
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\verify-all.ps1
#   .NET 78 通过 / 0 失败；Vitest 8 文件 69 通过 / 0 失败；
#   cargo check --all-targets 0 警告；cargo test 112 通过 / 0 失败；
#   IPC RUST_HANDLER=79 RUST_DEFINED=79 TS_CLIENT=79 MATCH=identical；
#   设计基线 3 份 SHA-256 匹配；manifest verified: 4 model files match size + sha256

# 2) 生成图标（可选复跑，结果确定）
python scripts\generate-icons.py
#   [icons] OK -> D:\StellaJot\src-tauri\icons

# 3) 发布 OCR（Native AOT）并准备 Release 资源
dotnet publish ocr-worker\src\StellaJot.OcrWorker\StellaJot.OcrWorker.csproj -c Release -r win-x64 --self-contained true -o ocr-worker\publish\win-x64
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\prepare-release-ocr.ps1
#   [prepare-release-ocr] OK: verified 4 model files; copied 9 files (37.72 MiB)

# 4) OCR 27 样本基准（确认 0 退化）
python tests\ocr\run_benchmark.py
#   OVERALL 27 strict CER 0.26% / content CER 0.05% / keyMatch 100%
#   publish dir total: 37.72 MB; cold start 149.9 ms; shutdown exit code 0

# 5) 生产 Release 构建（必须放在最后，避免 cargo test --release 覆盖为测试特性构建）
pnpm.cmd exec tauri build --no-bundle
#   Built application at: D:\StellaJot\src-tauri\target\release\stellajot.exe
#   11,018,240 B / sha256 DF949AD3FE3B02D793535CDDF4AE8F14A2E6B1AE1BDAA4CD9E6A9E5E6641F3BC
#   同级 ocr/：9 文件 39,552,921 B；stellajot-ocr.exe sha256 C6FFA30F5B3F60BBE4E88E78764A21399190F70F4037AE3C5E5E6CBC9C996892

# 6) Rust Release OCR E2E（若在步骤 5 之后执行，会因 cargo test 编译 bins 覆盖 release exe；
#    本包在最终步骤 5 之前完成该验证，随后以最终 tauri build 恢复生产 exe）
cargo test --manifest-path src-tauri\Cargo.toml --release --test sidecar_e2e -- --nocapture --test-threads=1
#   test result: ok. 4 passed; 0 failed (1.80s)
#   ocr job: applied=true elapsed_ms=646 batch_ms=647; search hits 全部 attachment_hit=true; unload -> true
```

### 7.1 三端测试明细（真实）

| 端 | 命令 | 结果 | 构成 |
|---|---|---|---|
| .NET `ocr-worker` | `dotnet test ocr-worker\StellaJot.OcrWorker.sln -c Release --no-build` | **78 通过 / 0 失败 / 0 跳过**（约 16 s） | WP-01 基线 78 项保持；另临时替换 AOT exe 进入测试输出目录复跑 78 项亦全部通过 |
| 前端 Vitest | `pnpm.cmd test` | **8 文件 / 69 通过 / 0 失败** | App 2、QuickBar 14、MainDock 8（4 项因极简重构同步更新）、NoteCard 9、SettingsDrawer 8、AgentUI 20、Wp05 6、**Wp06 2（新增）** |
| Rust | `cargo test --manifest-path src-tauri\Cargo.toml -- --test-threads=1` | **112 通过 / 0 失败** | 库单元测试 65（含新增 window 几何 2 + agent::client 4）、`agent_gates` 21（新增 WP-06 4）、`core_flows` 13、`release_gates` 5、`sidecar_e2e` 4、`wp03_extensions` 4 |
| **合计** | — | **259 项全部通过** | — |

### 7.2 最终文件哈希

| 文件 | 字节数 | SHA-256 |
|---|---:|---|
| `src-tauri/target/release/stellajot.exe` | 11,018,240 | `DF949AD3FE3B02D793535CDDF4AE8F14A2E6B1AE1BDAA4CD9E6A9E5E6641F3BC` |
| `ocr-worker/publish/win-x64/stellajot-ocr.exe`（与 `src-tauri/resources/ocr/`、`src-tauri/target/release/ocr/` 相同） | 4,623,360 | `C6FFA30F5B3F60BBE4E88E78764A21399190F70F4037AE3C5E5E6CBC9C996892` |

---

## 8. 变更文件清单

### 8.1 前端

| 路径 | 类型 | 说明 |
|---|---|---|
| `src/windows/MainDock.tsx` | 修改 | 极简顶栏（拖拽 + 5 图标）、内嵌唯一 QuickBar + 「记便签 / 加待办」、底部回收站轻入口、右侧缩边拉手态（点击 / 悬停 160ms）、`dock:collapsed` 订阅、移除旧 `inlineQuick` / 独立待办表单 / 说明条 / 模式胶囊 |
| `src/styles/app.css` | 修改 | 主面板极简纸感样式、去卡片化、悬停/聚焦浮现操作、缩边拉手、模型行样式、提醒横幅微调 |
| `src/windows/SettingsDrawer.tsx` | 修改 | 服务商预设下拉、获取模型列表按钮 + 可选模型下拉、未保存表单测试连接、失败耗时/状态码展示 |
| `src/ipc/types.ts` | 修改 | 新增 `AiModelsResult`、`DomainEventName` 增加 `dock:collapsed` |
| `src/ipc/client.ts` | 修改 | 新增 5 个停靠命令 + `listAiModels`；`verifyAiConnection` 支持表单参数；`events.onDockCollapsed` |
| `src/__tests__/MainDock.test.tsx` | 修改 | 同步极简重构断言 + 缩边拉手/悬停/托盘隐藏测试 |
| `src/__tests__/Wp06.test.tsx` | **新增** | 2 项设置页服务商预设 / 模型列表 / 测试连接测试 |

### 8.2 Rust / Tauri

| 路径 | 类型 | 说明 |
|---|---|---|
| `src-tauri/src/window/mod.rs` | 修改 | 右侧停靠/缩边纯函数与常量、`setup_main_dock`、`dock_collapse_right` / `dock_expand_right` / `toggle_dock_collapsed` / `dock_is_collapsed` / `hide_main_dock` / `show_main_dock`、`CloseRequested` 拦截、托盘单击/双击/菜单恢复、退出时关闭 OCR、2 项单元测试 |
| `src-tauri/src/lib.rs` | 修改 | `setup` 调用 `setup_main_dock`；注册 6 个新命令（共 79） |
| `src-tauri/src/commands/mod.rs` | 修改 | 新增 `dock_collapse_right` / `dock_expand_right` / `toggle_dock_collapsed` / `get_dock_collapsed` / `hide_main_dock` / `list_ai_models`；`verify_ai_connection` 增加可选覆盖参数 |
| `src-tauri/src/agent/client.rs` | 修改 | 端点解析、`opencode_session_header`、`map_status_error` 摘要/脱敏/截断、`reasoning_content` 兼容、`list_models`、`parse_model_ids`、测试注入 `test_resolve` 及 6 项单元测试 |
| `src-tauri/src/agent/mod.rs` | 修改 | `verify_ai_connection_with`、`list_ai_models`、导出 `resolve_models_endpoint` |
| `src-tauri/src/agent/types.rs` | 修改 | 新增 `AiModelsResult` |
| `src-tauri/tests/agent_gates.rs` | 修改 | 更新 `max_tokens` 断言为 16；新增 4 项 WP-06 测试 |
| `src-tauri/tauri.conf.json` | 修改 | `main-dock` 无边框/不占任务栏/320 宽/`center:false`/最小 12×96 |
| `src-tauri/Cargo.toml` | 修改 | 新增 `[profile.release]` 瘦身配置 |
| `src-tauri/build.rs` | 修改 | 注释说明资源刷新（触发重新复制清理旧 `ocr/`） |

### 8.3 OCR / 图标 / 脚本 / 文档

| 路径 | 类型 | 说明 |
|---|---|---|
| `ocr-worker/src/StellaJot.OcrWorker/Protocol/ProtocolMessages.cs` | 修改 | `ProtocolJsonContext` 源生成 |
| `ocr-worker/src/StellaJot.OcrWorker/Protocol/ProtocolServer.cs` | 修改 | 使用源生成上下文序列化 |
| `ocr-worker/src/StellaJot.OcrWorker/Models/ModelVerifier.cs` | 修改 | `ModelManifestJsonContext` 源生成 |
| `ocr-worker/src/StellaJot.OcrWorker/StellaJot.OcrWorker.csproj` | 修改 | Release Native AOT / strip / 无调试符号 + `PruneUnneededPublishArtifacts` 目标 |
| `ocr-worker/models/`（`manifest.json` + 4 个模型文件） | **未改动** | SHA-256 与字节数经门禁校验 |
| `scripts/generate-icons.py` | **新增** | 超采样圆角矩形靛紫星标生成器 |
| `src-tauri/icons/*` | 修改 | 32/64/128/256/512 PNG、`icon.ico`（7 尺寸）、`icon.icns`、StoreLogo、Square*Logo、`source.png` |
| `scripts/verify-all.ps1` | 修改 | 第 5 步移除 `ocr-worker` git 洁净检查，保留基线 + 模型 manifest/SHA-256 校验 |
| `tests/ocr/benchmark_results.json`、`tests/ocr/benchmark_worker_stderr.log` | 修改 | 最终 AOT 发布版本 27 样本基准真实输出 |
| `docs/wp06-polish-report.md` | **新增** | 本报告 |

未改动：`StellaJot-v1.2.md`、`StellaJot-design-review.md`、`StellaJot-QuickBar-v1.2.html`、`ocr-worker/models/**`。未执行 `git commit` / `git push`。

---

## 9. 已知边界与需真机人工确认项

1. **真实桌面交互**：Tauri 窗口事件、托盘单击/双击/菜单、无边框拖拽、多显示器 DPI、WebView2 实际渲染以真实桌面运行 click-through 为准；自动化已覆盖纯几何函数、命令/IPC 契约、前端事件与组件逻辑，但 jsdom 不能替代真实 WebView2/托盘。
2. **真实 OpenCode Go 账号**：本机无用户 Key，未访问外网 `opencode.ai`；已通过真实本地 Mock HTTP 抓包验证路径与请求头，请用户按 §4.5 用真实 Key 点「获取模型列表 / 测试连接」做最后冒烟。
3. **AOT 验证方式**：78 项 .NET 测试默认针对 Release JIT 构建；本包额外把 AOT `stellajot-ocr.exe` 与其 3 个原生 DLL 临时替换进测试输出目录后复跑 `dotnet test --no-build`，78 项（含 17 项黑盒 E2E）全过；Rust `sidecar_e2e` 4 项直接使用 `ocr-worker/publish/win-x64` 的 AOT exe 并通过。
4. **`cargo test --release` 副作用**：Tauri 集成测试会用测试特性重新编译并覆盖 `target/release/stellajot.exe`（失去 `custom-protocol` 内嵌前端）。因此验收时请以最后的 `pnpm.cmd exec tauri build --no-bundle` 产物为准；本报告 §7 的最终 exe 哈希与内嵌资源检查均来自该命令的最后一次运行。
5. **安装包（MSI/NSIS）**：本包验收命令为 `tauri build --no-bundle`，未验证 WiX/NSIS 安装包（环境限制同 WP-05）；可部署形态为 `stellajot.exe` + 同级 `ocr/`（9 文件）。
