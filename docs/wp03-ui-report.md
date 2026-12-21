# WP-03 交付报告：纯本地桌面端完整闭环（多窗口 / 托盘 / 靛紫流光 QuickBar / MainDock / NoteCard / 设置与回收站）

- 日期：2026-12-20
- 工作包：WP-03（星便签 StellaJot 前端完整桌面 UI + Rust 桌面壳与存储/窗口小扩展）
- 基线依据：[`StellaJot-v1.2.md`](../StellaJot-v1.2.md)（§2/§3/§4/§5/§6.2/§8.2/§9.2/§9.3）、[`StellaJot-QuickBar-v1.2.html`](../StellaJot-QuickBar-v1.2.html)、[`docs/wp02-core-report.md`](wp02-core-report.md)
- 上游交付：WP-01 离线 OCR sidecar、WP-02 Rust 核心（53 项基线 Rust 测试）
- 本报告：`docs/wp03-ui-report.md`

---

## 0. 结论摘要

| 项目 | 实测结果 |
|---|---|
| 前端类型检查 + 生产构建 | `pnpm.cmd run build`（`tsc --noEmit && vite build`）**退出码 0**；48 modules transformed，`✓ built in 1.40s`；产物 `dist/index.html`、`dist/assets/index-CpuqVa2I.css`（32.01 kB / gzip 6.60 kB）、`dist/assets/index-DAv8Xy-J.js`（321.18 kB / gzip 98.20 kB） |
| 前端自动化测试 | `pnpm.cmd test`（`vitest run`）**退出码 0，5 个测试文件 / 41 项全部通过，0 失败**（App 2、QuickBar 14、MainDock 8、NoteCard 9、SettingsDrawer + TrashModal 8） |
| Rust 编译检查 | `cargo check --manifest-path src-tauri/Cargo.toml --color never` **退出码 0，0 错误 0 警告**（含新托盘图标、全局快捷键插件、窗口模块与 12 个新命令） |
| Rust 自动化测试 | `cargo test --manifest-path src-tauri/Cargo.toml -- --nocapture --test-threads=1` **退出码 0，62 项通过 / 0 失败 / 0 忽略**：库内单测 41（含新增 window 4 + util Base64 1）、`core_flows.rs` 13、`sidecar_e2e.rs` 4、新增 `wp03_extensions.rs` 4；**WP-02 基线 53 项全部保留并通过** |
| IPC 契约一致性 | 脚本核对 `lib.rs::generate_handler!` 与 `src/ipc/client.ts` 的 `call("...")`：**56 / 56 一一对应，无缺失无多余**（原 44 项 + 新增 12 项） |
| 10k 中文检索基线 | 本次最终测试运行真实计时：`seed=1053ms`；短词“老王” min=32ms / P50=33ms / P95=35ms；长词“确认报价” min=29ms / P50=31ms / P95=34ms（阈值 P95 ≤ 150ms，继续通过） |
| 真实 OCR sidecar E2E | 真实运行 `ocr-worker/publish/win-x64/stellajot-ocr.exe`：health `RapidOcrNet 4.2.0 / PP-OCRv6Tiny / pp-ocrv6-tiny / models_ok=true / loaded=false`；识别写回 `applied=true elapsed_ms=763`；5 个中文检索词全部命中；`unload -> true`；坏图/已删附件用例通过 |
| 受控预览安全边界 | `read_attachment_preview(attachment_id)` 只按附件 ID 查库；拒绝不存在、附件已删除、便签已删除、草稿已丢弃；不接收任意文件路径；`canonicalize` 后校验仍在受控附件根目录下 |
| 最小权限 | `capabilities/default.json` 仅窗口 `["main-dock","quick-bar","note-win-*"]` + `["core:default"]`；未授予任何 fs/shell/dialog/global-shortcut JS 权限（快捷键由 Rust 原生层注册，前端不直接调用插件） |
| 基线与工程纪律 | 三份设计基线 SHA-256 与 WP-02 记录一致；`ocr-worker/` 未改动（`git status` 无条目）；未执行 `git commit` / `git push` |

---

## 1. 变更文件清单

### 1.1 Rust 与 Tauri 壳（`src-tauri/`）

| 路径 | 类型 | 说明 |
|---|---|---|
| `src-tauri/Cargo.toml` | 修改 | 启用 `tauri` 的 `tray-icon` 特性；新增 `tauri-plugin-global-shortcut = "2"`（Rust 原生层注册 `Alt+Space`） |
| `src-tauri/Cargo.lock` | 更新 | 锁定 `tauri-plugin-global-shortcut 2.4.1`、`global-hotkey 0.8.0`、`tray-icon 0.27.0` 等实际依赖 |
| `src-tauri/src/window/mod.rs` | **新增** | 多窗口与托盘运行时：纯函数 `clamp_geometry_to_work_area`、`MonitorDescriptor / WindowGeometry / ClampedGeometry / ShortcutStatus`、`window_states` 持久化（`Database::save_window_state/get_window_state/list_window_states`）、快捷框预创建/定位/唤起、独立便签窗口、置顶、恢复所有窗口到主屏、单一系统托盘与菜单、Alt+Space 注册与冲突状态、窗口移动/缩放/失焦事件持久化、4 项窗口单测 |
| `src-tauri/src/lib.rs` | 修改 | 注册 `window` 模块与 `tauri-plugin-global-shortcut` 插件；`AppState.shortcut` 保存快捷键状态；setup 中初始化托盘、预创建隐藏快捷框、注册 `Alt+Space`（失败只记录状态不阻塞）、启动时恢复窗口；`on_window_event` 持久化与快捷框失焦隐藏；`generate_handler!` 注册 12 个新命令 |
| `src-tauri/src/commands/mod.rs` | 修改 | 新增 `add_attachment_bytes`、`read_attachment_preview`、`list_backups`、`save_window_state`、`get_window_state`、`list_window_states`、`toggle_quick_bar`、`hide_quick_bar`、`open_note_window`、`set_window_always_on_top`、`restore_windows_to_primary`、`get_shortcut_status` |
| `src-tauri/src/storage/attachments.rs` | 修改 | `MAX_ATTACHMENT_BYTES = 64 MiB`；`AttachmentStore::add_from_base64` + `decode_base64_upload`（支持标准 base64 与 `data:<mime>;base64,`，拒绝空内容/非法字符/超限）；`mime_type_for_rel_path` 扩展名白名单；`Database::read_attachment_preview`（按 ID 查库 + 归属未删校验 + canonicalize 根目录边界 + data URL） |
| `src-tauri/src/storage/backup.rs` | 修改 | `create_backup` 读取 `settings["data.backup_keep"]`（clamp 1..=30，缺省 7）替代固定 7；新增 `Database::list_backups(backup_root?) -> Vec<BackupEntry>`（读取清单、时间/大小/附件数/便签数/待办数，按创建时间倒序） |
| `src-tauri/src/storage/models.rs` | 修改 | 新增 `BackupEntry`、`AttachmentPreview`、`WindowState` 及 `WINDOW_STATE_COLS` / `window_state_from_row` |
| `src-tauri/src/util.rs` | 修改 | 纯 Rust `base64_encode` / `base64_decode`（无新增 base64 crate；忽略 ASCII 空白、严格校验填充与非法字符）+ 1 项单测 |
| `src-tauri/tests/wp03_extensions.rs` | **新增** | 4 项集成测试：`add_attachment_bytes` 落盘/OCR 入队/预览回读/幂等重放/非法入参；`read_attachment_preview` 拒绝已删便签/已丢弃草稿/不存在 ID；`data.backup_keep=2` 保留策略与 `list_backups`；窗口限幅函数的共享测试 |
| `src-tauri/tauri.conf.json` | 修改 | 主窗口 label 改为 `main-dock`、URL `index.html#main-dock`、默认 360×780（min 320×520，可缩放）；前端仍为 `../dist` |
| `src-tauri/capabilities/default.json` | 修改 | 窗口限定为 `["main-dock","quick-bar","note-win-*"]`；权限仅 `["core:default"]`；说明文字注明最小权限原则 |

### 1.2 前端（`src/` 与构建配置）

| 路径 | 类型 | 说明 |
|---|---|---|
| `package.json` / `pnpm-lock.yaml` | 修改 | 新增 `"test": "vitest run"`；devDependencies：`vitest 3.2.7`、`jsdom 31.3.0`、`@testing-library/react 16.3.3`、`@testing-library/dom 10.4.2`、`@testing-library/user-event 14.6.15`、`@testing-library/jest-dom 6.6.3` |
| `vitest.config.ts` | **新增** | jsdom 环境、React 插件、`src/__tests__/setup.ts`、clear/restore mocks |
| `src/ipc/types.ts` | 修改 | 新增 `AttachmentPreview`、`BackupEntry`、`WindowState`、`WindowGeometry`、`ClampedGeometry`、`RestoredWindow`、`ShortcutStatus` |
| `src/ipc/client.ts` | 修改 | 新增 12 个类型化方法；导出 `setRuntimeApi` / `setEventSubscriber` / `resetRuntime` 与动态 `api` 门面，支持 Vitest/jsdom 注入自定义 API 与事件订阅，生产环境始终走真实 Tauri `invoke`/`listen` |
| `src/App.tsx` | 重写 | 按 `window.location.hash` 路由 `#quick-bar` / `#note/<id>` / 默认 `main-dock`；加载设置（`ai.mode`、`window.appearance`、`window.reduce_motion`、`window.ai_orbit_seconds`）；应用 `data-theme` 与 `data-reduce-motion` 到 `<html>`；订阅 `policy:changed` 并在窗口 `focus` / `visibilitychange` 时重读设置，保证模式跨窗口生效 |
| `src/main.tsx` | 修改 | 引入 `styles/tokens.css` 与 `styles/app.css`（移除旧的 WP-02 联调 `styles.css`） |
| `src/styles/tokens.css` | **新增** | 浅/暗双套设计令牌：4 套便签纸色（暖象牙 `#FCF9F0`/`#23262E`、雾灰、浅绿、淡杏）、快捷框底色 `#FFFEFA`/`#25252E`、正文 `#1C1E24`/`#ECEEF2`、辅助字 `#626977`/`#B5B5C4`、靛紫底线 `#C4C3F4`/`#5C568E`、光峰 `#665CF1`/`#AAA4FF`、字体族、圆角 16/10/6、180ms 过渡、`prefers-reduced-motion`、`[data-reduce-motion="true"]`、`forced-colors: active` |
| `src/styles/app.css` | **新增** | 全部组件与窗口样式（流光关键帧、快捷框、主面板、便签编辑器、冲突栏、截图与 OCR、原图查看器行框叠加、提案槽 26px、设置抽屉、回收站、收起态窄条、Toast、响应式） |
| `src/components/OrbitRim.tsx` | **新增** | 忠实还原样例的 SVG 圆角矩形单段流光：16px 圆角内缩 1px、`pathLength=100`、6.4s（可配置 `window.ai_orbit_seconds`）`stroke-dashoffset -18 → -118` 匀速顺时针；2 层柔光（3.8/2.4px）+ 22 层主光（1.6px、`15*i/22` 渐短前亮后长）；`pointer-events: none`；`document.hidden` 暂停；退出 AI / 纯本地 / 减少动效不渲染弧光层并保留静态边线 |
| `src/components/ToastBanner.tsx` | **新增** | 4 秒 Toast + 单个撤销动作按钮 + 关闭按钮 |
| `src/components/ConflictBanner.tsx` | **新增** | 并排对比「你的当前输入」与「数据库最新版本（vN）」；三个操作按钮「保留我的并覆盖保存」「放弃本地采用最新」「另存为新便签」 |
| `src/components/AttachmentStrip.tsx` | **新增** | 限高 110px 缩略图、OCR 状态、默认折叠条「已提取文字 · 展开 · 复制 · 重新识别」、人工修订（`updateOcrText`）、失败重试与手动录入、原图模态查看器与 `linesJson` 多边形行框叠加、点击文字行高亮 |
| `src/components/SearchPanel.tsx` | **新增** | 中文混合搜索：来源类型筛选（全部/便签/待办/截图 OCR）、起止日期、命中片段/类型角标/原始日期/耗时/精确标记、点击命中回调 |
| `src/components/TrashModal.tsx` | **新增** | 回收站列表（便签/待办/附件、删除时间、到期时间与剩余天数）、单条恢复、清理过期项、带数量提示与二次确认的清空回收站 |
| `src/windows/QuickBar.tsx` | **新增** | 三档模式与 `//` 唤醒、IME 组合态保护、Esc/空 Backspace 退出 AI、普通态 Esc 仅隐藏、按原文输入、时间候选条、草稿 300ms/1s/失焦/窗口失焦/卸载刷盘、截图粘贴/拖放/导入挂载草稿、提交/附带创建/丢弃草稿、4 秒撤销 Toast、WP-04 原地提示（不联网） |
| `src/windows/MainDock.tsx` | **新增** | 顶部工具栏与内联快捷录入、7 天周日历（事项圆点、上一周/下一周/回今天、切日便签/日程/完成历史）、今日视图六分区（空分区省略、往日未完成 `原计划 · 逾期` 与整理时刻提示、已完成默认折叠）、完成/改期（仅调整计划日提示）/删除/撤销、快速独立待办、常驻视图、搜索视图与命中定位（便签/待办/截图原图）、事件订阅与可见性刷新、贴边收起/展开 |
| `src/windows/NoteCard.tsx` | **新增** | 标题/正文编辑、300ms/1s/失焦/窗口失焦刷盘与保存状态、版本/撤销冲突比较、纸色 4 套/仅本地/可搜索/置顶/弹为独立窗口/删除到回收站、截图粘贴/拖放/文件选择与 OCR 刷新、底部 26px 提案槽（纯本地不渲染、不请求）、模式降级即时隐藏 |
| `src/windows/SettingsDrawer.tsx` | **新增** | 5 分组：日程与提醒、截图与检索（OCR 健康检查/释放/重建索引）、个人助手（三档单选 `setAiMode` + 私密提示 + WP-04 说明）、数据与备份（保留数、创建/列表/恢复向导/导出 Markdown 默认不含仅本地/回收站入口）、外观与快捷键（浅/暗/系统、减少动效、快捷键状态与错误提示、恢复所有窗口到主屏） |
| `src/lib/format.ts` / `src/lib/errors.ts` | **新增** | 本地日历日期/周计算与格式化；错误文案、IPC 错误码判断、剪贴板图片提取、FileReader data URL、`undoOperation(operationId)`（`getBatchForOperation` + `undoBatch`） |
| `src/hooks/useToast.ts` | **新增** | 4 秒自动消失 / 可配置时长 / 单动作 Toast 状态钩子 |
| `src/styles.css` | 删除 | 旧 WP-02 联调壳子样式，已被 `styles/tokens.css` + `styles/app.css` 替代 |

### 1.3 测试（`src/__tests__/`）

| 路径 | 用例数 | 覆盖重点 |
|---|---|---|
| `setup.ts` / `helpers.ts` | — | jest-dom、Testing Library cleanup、`matchMedia` polyfill、`resetRuntime`、动态 API/事件注入与 DTO 工厂 |
| `App.test.tsx` | 2 | hash 三类路由解析；设置应用暗色/减少动效令牌；纯本地模式无 AI 元素；hash 切换快捷框与独立便签窗口路由 |
| `QuickBar.test.tsx` | 14 | 纯本地隐藏星标/流光/AI 按钮且 `//` 原样保存；按需三档手输 `//` 唤醒流光、Esc 保留文本、空框 Backspace 退出；智能模式指令提交显示 WP-04 提示、取消与存为便签；按原文输入与重新唤醒；粘贴 `// 注释` / `https://` / 粘贴恰好 `//` 不误触；IME `isComposing` / keyCode 229 不提交；减少动效隐藏弧光保留星标；普通态 Esc 隐藏保留草稿；`Ctrl+V` 贴图挂载草稿；4 秒撤销 Toast 真实 `getBatchForOperation` + `undoBatch`；4 秒自动消失；丢弃草稿才调用 `deleteDraft`；300ms 防抖草稿 → `commitDraftToNote`；本地时间候选条与一键附带创建 |
| `MainDock.test.tsx` | 8 | 7 天周日历/圆点/切日便签与完成历史/上一周/下一周/回今天；今日视图分组、`isCarryover`、“原计划 · 逾期”、整理时刻提示、空分区省略、已完成默认折叠；完成与 4 秒撤销；改期提示“仅调整计划日，不改变截止时间”与删除撤销、快速独立待办；搜索来源/日期筛选、耗时、点击命中打开便签/待办定位/原图预览；内联快捷录入（纯本地）与贴边收起/展开；五类事件订阅与 `visibilitychange` 重新拉取；常驻视图、独立窗口与新建常驻便签（`day: null`） |
| `NoteCard.test.tsx` | 9 | 自动保存状态 未保存 → 已保存 与失焦刷盘；`VERSION_CONFLICT` 保留本地草稿、并排显示数据库 vN 三个操作并可覆盖保存；放弃本地采用最新与另存为新便签；OCR 折叠条展开修订与原图查看器行框高亮；粘贴截图 `addAttachmentBytes` + `runOcrJobs`；纯本地不请求/不渲染提案槽；按需模式 26px 提案槽展开差异并采纳（撤销 Toast）；`UNDO_CONFLICT` 弹出冲突比较栏；独立窗口置顶与弹为独立窗口 |
| `SettingsDrawer.test.tsx` | 8 | 三档 AI 模式单选 `setAiMode` 与私密提示；OCR 健康诊断（引擎版本/PP-OCRv6Tiny/models_ok/耗时）、释放内存、重建索引；日程/OCR/外观/减少动效 `setSetting`；备份列表/立即备份/恢复向导/导出默认 `includeLocalOnly=false`（勾选后 true）/回收站入口；快捷键冲突错误提示与恢复所有窗口；回收站单条恢复、清理过期、清空二次确认（`purgeTrash(op, true)`）、空态禁用 |

---

## 2. 窗口与前端架构

### 2.1 窗口路由（同一前端包）

`tauri.conf.json` 的主窗口 `main-dock`（360×780）与 Rust 创建的 `quick-bar`（预创建隐藏、540×236、`decorations:false`、`skip_taskbar(true)`、`always_on_top(true)`）、`note-win-<id>`（300×420、`skip_taskbar(true)`、支持置顶）都加载同一前端包，仅 URL hash 不同：

- `index.html#main-dock`（及空 hash）→ `App` 渲染 `MainDock`
- `index.html#quick-bar` → `App` 渲染 `QuickBar`
- `index.html#note/<noteId>` → `App` 渲染独立 `NoteCard`

`resolveRoute` 同时支持 `#quick-bar`、`#note/...` 与默认主面板，监听 `hashchange`。Tauri 的 `WebviewUrl::App("index.html#...")` 经 `Url::join` 保留 fragment。

### 2.2 托盘、快捷键与最小权限

- **单一托盘**：`window::setup_tray` 创建唯一 `stellajot-tray` 托盘图标，菜单项为「显示主面板」「快捷输入」「恢复窗口到主屏」「新建常驻便签」「退出」；左键点击恢复主面板；托盘「新建常驻便签」经 `Database::create_note` 创建 `day = null` 便签并打开独立窗口。
- **全局快捷键**：`tauri-plugin-global-shortcut = "2"` 在 Rust 原生层注册 `Alt+Space`，按下时调用 `toggle_quick_bar`。注册冲突（如被其他应用占用）不会 panic 或阻塞启动：失败原因写入 `AppState.shortcut`，`get_shortcut_status` 暴露给设置页；设置页显示“未注册”与错误提示，托盘菜单「快捷输入」始终可用。前端不直接调用插件 JS API，因此 `capabilities/default.json` 不授予任何 `global-shortcut:*` 权限，仅保留 `core:default`；窗口列表限定 `main-dock`、`quick-bar`、`note-win-*`，未授予 fs/shell/dialog 权限。
- **快捷框定位**：`toggle_quick_bar` 使用鼠标所在显示器工作区（无鼠标位置时用主屏）：水平居中、距工作区顶部约 22%，宽度最多 540 逻辑像素并保证两侧至少 16px；每次唤起重新定位；失焦（`WindowEvent::Focused(false)`）自动隐藏，前端窗口 `blur`/`visibilitychange` 立即刷草稿；Esc 同样仅隐藏并保留草稿。
- **独立便签窗口**：`open_note_window` 校验便签存在且未删除（入库校验）与 ID 字符安全，label 为 `note-win-<id>`；已存在则显示、取消最小化并置顶；`set_window_always_on_top` 切换置顶。

### 2.3 窗口几何持久化与多屏安全限幅

纯函数 `clamp_geometry_to_work_area(geometry, available_monitors, primary_monitor)`（`src-tauri/src/window/mod.rs`）：

1. 原显示器 ID 仍在可用列表 → 保留原屏，将宽高限制到工作区大小，位置夹到 `[workArea.x, workArea.x + workArea.width - width]` 与对应 Y 区间；支持负坐标屏（如左侧副屏 `x = -1920`）。
2. 原显示器已拔出/不可用 → 回退主显示器（或 `is_primary`/首个可用屏），尺寸限幅并**居中**到主屏工作区，`adjusted = true`。
3. 没有任何显示器信息 → 原样返回（`adjusted = false`），不崩溃。

持久化：`window_states(label PRIMARY KEY, monitor_id, geometry_json, view_json, updated_at)` UPSERT；窗口移动/缩放事件节流 600ms 写回几何；失焦写回；`restore_windows_to_primary` 对每个窗口限幅、应用 `set_position/set_size`，并同步写回 `window_states`。快捷框不参与主屏恢复（重新定位到鼠标屏）。启动时调用一次窗口恢复，使休眠/拔屏/DPI 变化后的窗口落回安全区。命令 `save_window_state` / `get_window_state` / `list_window_states` 对前端与测试开放。

### 2.4 前端 IPC 运行时注入

`src/ipc/client.ts` 保留 56 个方法与 Rust `generate_handler!` 一一对应；生产环境 `activeApi = tauriApi`。测试通过 `setRuntimeApi(overrides)` 注入局部 mock，通过 `setEventSubscriber` 注入领域事件订阅器，`resetRuntime()` 还原；`api` 是动态代理门面，组件无需感知 mock。`events.onNoteChanged/onItemChanged/onOcrDone/onProposalChanged/onPolicyChanged` 统一走当前订阅器。

### 2.5 视觉与动效

- 双套浅/暗令牌（`data-theme="light|dark"`），跟随系统时由 `matchMedia` 解析；`data-reduce-motion` 同时受设置与系统 `prefers-reduced-motion` 影响；`forced-colors` 与减弱动效媒体查询在 `tokens.css` 中显式覆盖。
- `OrbitRim` 与交互样例一致：SVG 圆角矩形 `pathLength=100`、内缩 1px 的 15px 圆角矩形（16px 外圆角）、静态底线 + 22 层主光（宽 1.6px、发亮区约 15%）+ 2 层柔光（3.8px/2.4px、最大 8% 不透明度），`stroke-dashoffset` 由 `-18` 到 `-118` 匀速 6.4s（读取 `window.ai_orbit_seconds`），`pointer-events: none`。`active=false`、纯本地、`document.hidden` 或减少动效时不渲染 `.orbit-arc`；`busy` 时改用 `--violet` 并保持匀速。
- 交互边框颜色、字体、圆角与 180ms 过渡均按 §4.2。靛紫仅用于 AI 指示（星标、流光、AI 提示、提案标签、焦点环），普通选中态使用中性色。

### 2.6 QuickBar 规则实现要点

- **IME 铁律**：`compositionstart/end` 维护 `composingRef`；`keydown` 检查 `composingRef`、`nativeEvent.isComposing` 与 `keyCode === 229`，组合期间不提交、不退出、不识别 `//`；组合期间 `onChange` 更新可见输入文本但不写草稿（防抖 effect 跳过，`compositionend` 后经 `composeTick` 重新调度）。
- **`//` 识别**：仅当 `aiMode !== "local"`、当前非指令态、未在组合、非抑制行、先前输入值为单斜杠 `/`、当前值为 `//`、`inputType` 为 `insertText`（或无 inputType 的兼容环境）且 `data` 为 `/`（或无 data 兼容）时触发；随后清空前缀、切换星标与流光。粘贴（`insertFromPaste`/`insertFromDrop`）、`// 注释`、`https://...`、正文中间 `//` 均不触发。`按原文输入` 还原 `//` 并置 `suppressAuto`，清空本行后恢复自动识别。`Esc` 退出 AI 保留文本；空框 `Backspace` 退出 AI；空指令 Enter 不发送。
- **AI 指令态提交**：仅显示 `个人助手模型调用将在 WP-04 接入，原文已保留` 原地提示与「存为便签」「取消」，不发起任何模型/网络请求，不虚构回答。
- **普通记录 + 时间候选**：普通文本输入防抖 350ms 调 `api.parseTime`，展示候选（类型、日期、时刻、截止/提醒、是否“需核对”及 reason）；可 Enter 直接保存便签，或点「附带创建」在同一操作流内保存便签并创建关联待办/事件（两次操作均可撤销）。
- **草稿与贴图**：300ms 防抖 + 最长 1s 刷盘 + 失焦/窗口失焦/卸载刷新；`saveDraft(ownerKey:"quick-bar", contextJson:{commandActive, aiMode})` 保存指令态；恢复草稿时若当前为纯本地则不恢复指令态。粘贴/拖入/导入图片先本地 `FileReader` 预览（限高 110px、显示“正在保存…”），再 `saveDraft` 确保草稿存在，调用 `addAttachmentBytes({draftId})`，随后 `runOcrJobs`；失败保留缩略图与错误提示。提交时有草稿用 `commitDraftToNote` 原子转存与迁移附件，否则 `createNote`；成功后 4 秒 Toast「已保存 · 撤销」，撤销通过 `getBatchForOperation` + `undoBatch` 真实回滚（含附带创建项）。普通态 Esc 仅隐藏/失焦并刷新草稿；仅明确点击「丢弃草稿」才 `deleteDraft`。

### 2.7 MainDock / NoteCard / SettingsDrawer / TrashModal

- **MainDock**：工具栏月份 + 回今天、快捷输入（主窗口内联 `QuickBar embedded`，不调用浮窗隐藏命令）、浮窗入口、搜索切换、回收站、设置、新建便签、收起；收起态显示带展开按钮的窄条。7 天周日历以周一为一周起点，选中日所在周显示 7 天，圆点来自当日便签的 `day` 与待办/事件的 `planDay/dueDay/originalDay/startsAt`；切非今日显示当日便签、计划/截止/事件与完成历史；今日按固定事件 → 今日截止 → 今日计划 → 提前准备 → 往日未完成 → 今日已完成排序，空组不渲染；「往日未完成」与任何 `isCarryover`/逾期项显示 `原计划 YYYY-MM-DD · 逾期 N 天`，头部与 `pastIncomplete` 显示“已过/尚未到 H:00 整理时刻”。完成/改期/删除/新建待办均刷新并用 Toast 撤销；改期编辑器明确提示“仅调整计划日，不改变截止时间”。搜索命中：便签打开 `NoteCard` 抽屉；待办无便签时显示定位卡、有便签时打开对应便签；截图 OCR 命中用 `readAttachmentPreview` 打开原图预览弹层。事件订阅 `note:changed/item:changed/ocr:done/proposal:changed/policy:changed`，并在 `visibilitychange` 可见时重拉。
- **NoteCard**：标题/正文分别受控；保存状态 `未保存 / 正在保存… / 已保存 / 保存失败（保留原文+重试）/ 版本冲突 · 已保留你的输入`；300ms/1s/失焦/窗口失焦/卸载刷盘。`VERSION_CONFLICT` 不覆盖本地，拉取最新便签并用 `ConflictBanner` 并排比较，三按钮分别执行“以最新版本号提交本地内容”“采用最新并重置基线”“`createNote` 另存并切换当前编辑目标”；`undoBatch` 的 `UNDO_CONFLICT` 同样进入比较栏。OCR 粘贴/拖放/文件导入挂载到当前便签并刷新附件；`AttachmentStrip` 渲染状态与折叠条，原图查看器叠加行框。提案槽仅在非纯本地且存在 `pending` 提案时渲染 26px 折叠条，展开显示理由与字段前后差异，采纳支持撤销，模式切到纯本地立即清空隐藏。
- **SettingsDrawer**：5 分组，所有设置经 `setSetting` 持久化为 JSON；三档模式经 `setAiMode` 并通知外层（`App` 立即更新全局模式与所有已挂载窗口；其他窗口在 `policy:changed`/焦点/可见性时同步）。OCR 健康检查展示引擎、版本、`modelSet`、`modelVersion`、`models_ok`、加载状态、耗时与错误；释放与重建索引显示结果。备份区支持配置 `data.backup_keep`（1–30）、创建备份、列出已有备份、恢复向导（填写备份目录与非活动目标目录，展示快照目录并提示重启切换）与 Markdown 导出（警告明文风险，`包含仅本地记录` 默认不勾选）。外观与快捷键区提供外观三选、减少动效三态、快捷键状态/冲突提示与“恢复所有窗口到主屏”。
- **TrashModal**：仅当打开时拉取 `listTrash`；显示来源角标、删除时间、到期时间与剩余天数；单条「恢复」；「清理过期项」（`purgeTrash(op, false)`）；「清空回收站」先显示含明确数量（`entries.length`）与不可撤销说明的二次确认框，确认后才调用 `purgeTrash(op, true)`。

---

## 3. 新增 IPC 命令清单（12 项；总契约 56/56）

| 命令 | 前端方法 | 入参（camelCase） | 返回 |
|---|---|---|---|
| `add_attachment_bytes` | `api.addAttachmentBytes` | `operationId, owner, fileName, base64Data` | `Attachment` |
| `read_attachment_preview` | `api.readAttachmentPreview` | `attachmentId` | `AttachmentPreview { mimeType, dataUrl, relPath }` |
| `list_backups` | `api.listBackups` | `backupRoot?` | `BackupEntry[]` |
| `save_window_state` | `api.saveWindowState` | `label, monitorId, geometryJson, viewJson` | `WindowState` |
| `get_window_state` | `api.getWindowState` | `label` | `WindowState \| null` |
| `list_window_states` | `api.listWindowStates` | — | `WindowState[]` |
| `toggle_quick_bar` | `api.toggleQuickBar` | — | `boolean`（切换后是否可见） |
| `hide_quick_bar` | `api.hideQuickBar` | — | `void` |
| `open_note_window` | `api.openNoteWindow` | `noteId, alwaysOnTop?` | `string`（窗口 label） |
| `set_window_always_on_top` | `api.setWindowAlwaysOnTop` | `label, onTop` | `boolean` |
| `restore_windows_to_primary` | `api.restoreWindowsToPrimary` | — | `RestoredWindow[]` |
| `get_shortcut_status` | `api.getShortcutStatus` | — | `ShortcutStatus { accelerator, registered, error, hint }` |

原有 `get_batch_for_operation` 保持兼容，并被前端 `undoOperation` 用于所有「撤销」Toast。

### 3.1 `add_attachment_bytes` / `read_attachment_preview` 安全细节

- `add_attachment_bytes`：`base64Data` 支持标准基础 Base64 或 `data:<mime>;base64,<payload>`；预检查编码长度，解码后拒绝空字节与 >64 MiB；非法字符/错误填充返回 `VALIDATION_ERROR`；扩展名取自经清理的 `fileName` 或 MIME 白名单；复用 `AttachmentStore`：写 `.tmp/<uuid>.part` → 长度校验 → 原子改名到 `attachments/YYYY/MM/<uuid>.<ext>` → 事务登记 `attachments` 行、检索投影（空）与 OCR 作业入队（`list_pending_ocr_jobs` 可立即看到 queued 作业）；事务失败时删除已落盘文件。
- `read_attachment_preview`：仅接受 `attachmentId`。依次校验：附件行存在且 `deleted_at IS NULL`；归属便签存在且未删除（或归属草稿存在）；`AttachmentStore::root().canonicalize()` 后要求目标文件 canonicalize 路径仍位于根目录内；再读取文件生成 `data:<mime>;base64,...`。不存在/已删除/已丢弃草稿/缺失文件统一 `NOT_FOUND`，不泄露磁盘绝对路径。

### 3.2 备份保留数与列表

- `create_backup` 读取 `settings["data.backup_keep"]`，clamp 到 `1..=30`（缺省 7），传给 `prune_backups`；新增测试设置 2 后连续创建 5 份，验证仅保留最新 2 份且 `retained = 2`。
- `list_backups` 遍历 `backup-*` 且含 `backup_manifest.json` 的目录，忽略损坏目录；返回 `backupDir, createdAt, schemaVersion, attachmentCount, noteCount, itemCount, totalBytes`（数据库文件 + 清单中附件字节数），按 `createdAt` 倒序；目录不存在返回空数组。

---

## 4. 实测命令与真实输出

以下均在 `D:\StellaJot` 执行（PowerShell；pnpm 统一用 `pnpm.cmd`；cargo 前按约定设置 PATH）。

### 4.1 前端构建

```powershell
pnpm.cmd run build
```

```text
> stellajot@0.1.0 build D:\StellaJot
> tsc --noEmit && vite build

vite v6.4.6 building for production...
✓ 48 modules transformed.
dist/index.html                   0.46 kB │ gzip:  0.31 kB
dist/assets/index-CpuqVa2I.css   32.01 kB │ gzip:  6.60 kB
dist/assets/index-DAv8Xy-J.js   321.18 kB │ gzip: 98.20 kB
✓ built in 1.40s
BUILD_EXIT=0
```

### 4.2 前端自动化测试

```powershell
pnpm.cmd test
```

```text
 Test Files  5 passed (5)
      Tests  41 passed (41)
   Start at  16:52:25
   Duration  6.89s (transform 827ms, setup 4.47s, collect 2.34s, tests 8.53s, environment 10.68s, prepare 1.65s)
TEST_EXIT=0
```

### 4.3 Rust 编译检查

```powershell
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
cargo check --manifest-path src-tauri/Cargo.toml --color never
```

```text
    Finished `dev` profile [unoptimized + debuginfo] target(s) in 0.67s
CHECK_EXIT=0
```

（首次全量检查输出 `Checking stellajot v0.1.0 (D:\StellaJot\src-tauri)` → `Finished dev profile ... in 11.61s`，无任何 warning/error。）

### 4.4 Rust 完整测试

```powershell
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
cargo test --manifest-path src-tauri/Cargo.toml -- --nocapture --test-threads=1
```

```text
running 41 tests
test result: ok. 41 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 3.51s
running 0 tests
test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
running 13 tests
test result: ok. 13 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 1.03s
running 4 tests
test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 2.24s
running 4 tests
test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.31s
running 0 tests
test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
TEST_EXIT=0
```

- 库内 41 项 = WP-02 基线 36 项（含 Master Agent 新增的 `storage::search::tests::ranking_prefers_exact_then_title_then_body_and_newer_date` 与 `get_batch_for_operation` 相关能力）+ `window::tests` 4 项 + `util::tests::base64_roundtrip_and_rejects_invalid_input` 1 项。
- `core_flows.rs` 13 项与 `sidecar_e2e.rs` 4 项全部保留通过；新增 `wp03_extensions.rs` 4 项通过。
- 10,000 条检索基准真实计时：`seed=1053ms, 短词“老王”(2字) min=32ms P50=33ms P95=35ms; 长词“确认报价”(4字) min=29ms P50=31ms P95=34ms`。
- 真实 sidecar：`[E2E] ocr job: applied=true elapsed_ms=763 batch_ms=763 reason=None`；`[E2E] unload -> true`；`[R01] restore empty: attachments=3 snapshot=...`。识别耗时随模型首次加载与机器负载波动，与 WP-02 记录范围一致。

### 4.5 契约核对与基线保护

```text
RUST_COUNT=56 TS_COUNT=56   # 无差异项（Compare-Object 输出为空）
StellaJot-v1.2.md              449DE5B4B67206A021350EFB2D24F12C2F33CE9CFBDEE083A9E4B7BC9BBCE67A  (一致)
StellaJot-design-review.md     BFE0F308E73B7B085381D4DE5D064B9D16A5B5ABE5B5292C3A1FD7E40AE4A785  (一致)
StellaJot-QuickBar-v1.2.html   4FAE1CE01CFD856DE237DBDBCC8B26D09059383C0B696DC2CF23B5BE31C162E7  (一致)
git log --oneline -2: 30c1fb8 chore: initialize StellaJot baseline (v1.2 design docs and WP-01 OCR worker)
```

`git status --short` 仅显示基线 `.gitignore` 修改与本工作包/前序工作包的未跟踪文件（`src/`、`src-tauri/`、`docs/`、配置文件）；三份基线设计文档与 `ocr-worker/` 无变更，未创建任何提交。

---

## 5. 已知局限

1. **未做交互式真机 GUI 点测**：本环境通过 `tsc`、Vite 生产构建、jsdom + Testing Library 组件测试、Rust 编译与单元/集成测试验证；没有运行 `tauri dev` / `tauri build` 人工点测真实系统托盘、Alt+Space 热键、多显示器拔插、Win 11 微软拼音/第三方输入法、Windows WebView2 渲染与独立窗口置顶。相关 Tauri 代码通过 `cargo check` 编译验证，纯逻辑由单测覆盖，但应在实机按 L02/V01 复验。
2. **Alt+Space 冲突后的自定义重绑定未做成可编辑 UI**：当前默认注册 `Alt+Space`，冲突时在 `AppState.shortcut` 记录错误、设置页显示“未注册 + 原因 + 自行调整/关闭冲突快捷键或改用托盘「快捷输入」”；未新增运行时可改键命令，需解决占用后重启应用。托盘入口始终可用。
3. **快捷框窗口高度**：Rust 预创建窗口为 540×236 逻辑像素，正文输入框内部最高 144px 滚动；不是设计稿的 52px 自动自适应窗口高度（未接窗口内容尺寸监听/动态 `set_size`）。
4. **OCR 队列推进方式**：与 WP-02 相同，没有常驻后台调度线程；前端在 `addAttachmentBytes` / 提交 / 重新识别后调用 `run_ocr_jobs` 推进队列。应用冷启动后若存在孤立 queued 作业，需要 UI 触发或后续调度器消费；`ocr.auto_enabled` 只保存设置并展示，后端仍按现有入队逻辑处理，关闭自动识别时不抑制已入队作业。
5. **定时任务/自动备份未实现**：`create_backup` 由设置页按钮手动触发；规范中“每日首次持久化变更后自动备份”“回收站到期自动清理”仍由后续调度器或手动按钮（「清理过期项」）完成。保留数设置 `data.backup_keep` 已真实生效。
6. **恢复向导不切换当前进程数据目录**：`restore_backup` 只接受非活动目标目录；设置页展示目标目录、校验错误与 `pre-restore-*` 快照，提示重启并在下次启动前通过 `STELLAJOT_DATA_DIR`/启动器切换数据目录，未实现应用内改配置并自动重启。
7. **无真实模型调用**：按任务边界，AI 指令态提交仅显示“个人助手模型调用将在 WP-04 接入，原文已保留”，不发起网络请求、不虚构回答；设置页模型服务商/密钥凭据区域为说明占位。
8. **快捷框/NoteCard 的自动保存与附件并发**：前端使用串行 Promise 链减少并发写冲突；仍保留后端 `baseVersion` 校验，真正并发冲突通过冲突比较栏处理。附件导入失败时保留本地缩略图与错误提示，需用户重新选择/粘贴；没有自动重试队列。
9. **搜索/摘要与附件预览体积**：`read_attachment_preview` 将整张受控原图编码为 data URL 返回前端（64 MiB 上限），大图预览的内存占用会较高；未做缩略图缓存或分块加载。Markdown 导出仍为单向产物（无导入器）。
10. **输入法组合态**：逻辑层严格按 `compositionstart/end`、`isComposing`、`keyCode 229` 阻断，但真实微软拼音/第三方输入法的选词边界仍必须在 Windows 真机回归（对应验收 L02）。

---

## 6. 给 WP-04（个人助手接入）的挂接点

| 位置 | 现成接口/状态 | WP-04 建议接法 |
|---|---|---|
| `src/windows/QuickBar.tsx` 的 `handleKeyDown` / `handleSubmitClick` | `aiModeRef`、`activeRef`（AI 指令态）、`aiNotice`、`setAiNotice(true)` 分支、`submitPlain()` | 在 `activeRef && aiMode !== "local"` 的提交点，用真实 agent 命令替换 `setAiNotice(true)`；提交前按 §3.2 先保存原文/指令草稿（当前草稿机制已把 `contextJson.commandActive` 存盘），支持“处理中/取消/失败保留原文+重试+存为便签”，保持空指令 Enter 不发送与组合态保护。 |
| `src/ipc/client.ts` | 56 个命令与 `setRuntimeApi` 注入；`events` 五类领域事件 | 新增 WP-04 agent 命令时同步 `types.ts` 与 `client.ts`；组件测试可直接注入 mock；新增事件按 `DomainEventName` 扩展并沿用极简载荷 `{id, version, kind}`。 |
| `src/windows/NoteCard.tsx` 的提案槽（`.proposal-slot` / `ProposalRows`） | `listProposals("pending","note",id)`、字段差异渲染、`acceptProposal` / `ignoreProposal`、采纳后 4 秒撤销（`getBatchForOperation` + `undoBatch`）、冲突比较与另存、纯本地隐藏 | WP-04 只需把 agent 产出的提案写入 `proposals` 并通过 `proposal:changed` 广播；提案的 `patchJson` 字段白名单与 NoteCard 显示字段已对齐（`title/body/day/color/localOnly/searchable` 等，可扩展映射 `FIELD_LABELS`）。撤销冲突走 `ConflictBanner`。 |
| Rust `policy` 模块（WP-02 已有） | `ai.mode`、`policy_version`、`assert_external_allowed`、`source_local_only`、降级作废 agent 作业与 pending 提案、`set_ai_mode` | WP-04 在模型请求前统一调用现有策略断言；外发前检查目标/选区/附件/来源的 `local_only`；失败/超时保留原文不写部分结果；历史不自动补发。 |
| Rust `jobs` 表与 `enqueue_agent_job` | agent 作业去重、策略失效、启动中断 `APP_RESTARTED` | WP-04 增加 agent 队列消费/预算/静默时段（21:00–08:30）与每日自动调用上限（当前 `assistant.*` 默认值已在设置表）；显式指令与用户提醒不受静默时段影响。 |
| `src/windows/SettingsDrawer.tsx` 个人助手分组 | 三档单选真实调用 `setAiMode`、模式说明、`私密/仅本地便签禁止 AI 访问` 提示 | WP-04 在该分组增加服务商、掩码凭据状态、连接验证（仅用户主动点击、不带便签内容）与授权范围开关（历史/OCR 文本/后台准备默认关闭）；凭据仅由 Rust 原生层写入系统凭据存储，前端只拿引用/掩码。 |
| `src/App.tsx` 设置同步 | 启动/焦点/可见性/`policy:changed` 重读 `getSettings`，`data-*` 令牌即时应用 | WP-04 新增 `ai.*` 设置后沿用 `policy:changed` 或焦点重读即可；如需更强实时性，可在 Rust `set_ai_mode` 升级/切换时也广播策略事件（WP-03 未改 WP-02 的“仅降级广播”语义）。 |
| 快捷框底部的提案/结果区域 | QuickBar 目前只有正文、附件、候选条、Toast、`ai-notice` | 可按 §3.2 扩展“需核对范围（选中文字/OCR 文本/已选 N 条）”、处理中/取消、结果复制/查看来源/采纳/忽略；流光已支持 `busy` 状态与 `document.hidden` 暂停。 |

---

## 7. Master Agent 验收命令

```powershell
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Set-Location D:\StellaJot
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"

# 1) 前端类型检查 + 生产构建（期望退出码 0，48 modules，built）
pnpm.cmd run build

# 2) 前端自动化测试（期望 5 files / 41 passed / 0 failed）
pnpm.cmd test

# 3) Rust 编译检查（期望退出码 0，0 警告 0 错误）
cargo check --manifest-path src-tauri/Cargo.toml --color never

# 4) Rust 全量测试（期望 41 + 13 + 4 + 4 = 62 passed / 0 failed）
cargo test --manifest-path src-tauri/Cargo.toml -- --nocapture --test-threads=1

# 可选：仅运行 WP-03 新增 Rust 测试
cargo test --manifest-path src-tauri/Cargo.toml --test wp03_extensions -- --nocapture --test-threads=1
```

验收对照：`pnpm.cmd run build`、`pnpm.cmd test`、`cargo check`（0 警告 0 错误）、`cargo test`（全部通过，基线 53 项保留）均已在本机实测通过；设计基线与 `ocr-worker/` 未修改；未执行 `git commit` / `git push`。
