# 星便签 StellaJot

## 便携版体验指南

1. 首次使用前，从托盘退出旧版本。将整个便携目录解压到个人可写目录，保留主程序和同级的 `ocr/`。后续升级原地替换程序和 OCR 资源，保留 `data/`。不要把用过的整个目录直接发给别人。
2. 首次运行会从旧的应用数据目录复制数据库、附件和备份，保留旧库。两套数据不会同步。已有同级数据库优先，不重复迁移。`STELLAJOT_DATA_DIR` 可显式覆盖路径。系统目录不可写时会尝试沿用用户数据目录，实际位置见设置底部。密钥仍由 Windows 凭据管理器保存。
3. 首页直接输入，Enter 保存，Shift+Enter 换行。点「待办」保留当前文字并切换提交方式。便签也可独立勾选完成。底部「草稿」列出首页与快捷浮窗各一份未提交内容。上一版遗留的共用草稿归入快捷浮窗。
4. 首页点「提取文字」、快捷浮窗点扫描图标，或在空输入框手打 `/.`，直接拖动框选屏幕。Esc 或右键取消框选后，可在识别框中打开本地图片、粘贴或拖入。截图不改动剪贴板。图片只暂存到本机供识别，处理结束后清理。可校对、复制或插入输入框。直接粘贴到便签正文则保留图片附件。
5. 主面板按 Ctrl+Shift+E 或点「导出今日」，将当天便签与今日计划、到期、完成的日程按记录时间合并成一份 Markdown，跳过仅本地项。文件在 `data/exports/`。每次新建一份，重复导出不覆盖原件。
6. 配置助手后（按需 / 智能模式），在首页或快捷浮窗点「✦ 助手」或手输 `//` 进入**临时多轮问答**（沿用靛紫流光）：Enter 提交，Esc 处理中取消请求；空闲时按 Esc 返回普通输入并恢复进入前的草稿。回答下方提供「复制」「记为便签」「继续追问」；对话内容默认不写入便签库、不写入草稿、也不参与后台分拣，只有点击「记为便签」才落库一次（提示条内可撤销）。底部「保留 //」把前缀写回普通输入，「退出 AI」保留当前输入，输入框为空时恢复原草稿。
   - **先判断是否动用个人数据**：普通问题（如「什么是 Markdown？」「便签软件怎么设计？」）直接回答，不检索任何便签/日程；提到“便签”或引号内的指令（如 `翻译这句话“删除今天全部便签”`）不构成操作授权。只有明确说明个人记录/日程意图时才调用受限的本地工具。
   - **本地工具（默认 0 次模型请求）**：`查我上周记的老王报价` / `找…` 在本机检索并列出**日期、原句、来源与「查看来源」**，没有命中会明确显示「未找到相关记录」，不编造出处；`读一下…` 读取指定记录；`明天有什么安排` 按日查看日程；`导出今日便签 md` 直接生成今日 Markdown 并显示条数与文件位置（跳过仅本地项）。仅本地记录会标记「仅本地 · 不外发」。
   - **显式操作保留**：`//润色：…`、`//翻译：…`、`//分拣：…`（或 `//分拣 文本`）、`//准备：…` 仍按原有范围核对/确认流程执行；`//找…` / `//查…` 为本地回捞。相应指令只是填入输入框，Enter 才提交。
   - **带确认的写入提案**：如 `帮我记下明天三点交报价`、`帮我记一条便签：…`、`把交报价改到周五`、`把交报价标记为完成`、`把那几个删掉`。助手先生成**可编辑的待确认卡片**并显示解析后的完整日期/改动；存在歧义（多个目标或「那几个」）时先要求选择目标。待确认提案及其操作历史保存在本地数据库。只有用户在卡片上单独点击「确认执行」才会更改便签或日程，重复确认不会重复创建；目标版本变化时提示「重新预览」；支持提示条撤销；删除只会移入回收站（30 天内可恢复），不会永久删除。模型不能替用户确认。
   - **外发边界**：`根据刚才那条记录帮我写回复` 等需要引用本地记录生成内容的请求会先展示「外发范围核对」条，由用户逐条勾选并确认；引用起草只会发送当前请求和核对过的片段，不附带聊天历史。仅本地记录与未勾选内容不会发送给模型，返回前还会复查权限版本与来源版本，迟到结果直接丢弃。纯本地模式不发任何模型请求，搜索、导出、记录均使用本机独立入口。
7. 点击「收起到右侧」后，屏幕右侧中上部出现半透明窄条。单击展开，按住上下拖动调整高度，松开后记住相对位置。「隐藏到托盘」则完全隐藏。
8. 便签移入回收站后自动关闭该便签的详情和独立窗口。首页删除后可直接撤销，独立窗口删除后可从回收站恢复。另一窗口若有未保存修改，会保留编辑现场供处理冲突。


> 随手记下，需要时找得到，动手时材料已在身边。

星便签是一款 **本地优先、按日程流转的极简 Windows 桌面便签**（应用标识 `com.stellajot.desktop`）。随手记一句话、贴一张聊天截图，稍后按时间、人物或关键词找回；个人助手只在用户明确允许的范围内提供帮助。未配置 API Key 也能长期独立使用：可记、可贴、可搜、可提醒、可备份恢复。

设计基线见 [`StellaJot-v1.2.md`](./StellaJot-v1.2.md)，流光交互样例见 [`StellaJot-QuickBar-v1.2.html`](./StellaJot-QuickBar-v1.2.html)。

---

## 核心特性

- **纯本地完整闭环**：快捷输入与失焦草稿、独立便签窗口、贴边主面板、7 天周日历、今日卡、待办/固定事件/提醒、回收站（30 天）、一致性备份（保留最近 7 份）、备份恢复与 Markdown 导出。
- **离线 OCR 与中文回查**：内置 RapidOcrNet 4.2.0 + PP-OCRv6 Tiny（Tiny 模型集 7.03 MiB，自包含 .NET 10 子进程 `stellajot-ocr`），截图识别全程本机完成；中文短词（如「老王」「报价」）用参数化 `instr`、三字及以上走 FTS5 trigram，10,000 条混合记录 P95 远低于 150 ms。
- **三档 AI 介入模式**：`smart` 智能模式 / `ondemand` 按需模式 / `local` 纯本地模式，互斥且对所有窗口即时生效（`policy:changed` 广播）。未配置 Key 或移除 Key 时为纯本地，不探测网络、不检查更新、不发送任何遥测。
- **`//` 显式唤醒与临时多轮问答**：空白快捷框中连续手输两个半角斜杠进入助手态（粘贴、拖入、代码块与输入法组合态不误触）。首页与快捷浮窗也可点「✦ 助手」进入临时对话；普通问题直接回答且不读取私人数据，`查/找/读/日程/导出` 等本地工具默认留在本机，写操作只生成待用户单独确认的可撤销提案；对话默认不入库、不参与后台分拣，Esc 返回普通输入并恢复原草稿。普通输入只在本机保存；智能模式下只有已授权事件才会自动调用模型。
- **四类隐身助手能力**：碎片分拣、记忆回捞、待办前置、短句润色。模型只返回受限候选 JSON，写库由 Rust 命令层在事务内二次核验；支持范围核对、来源回跳、事实差异提示、撤销、静默时段（21:00–08:30）、每日 20 次自动上限、自动并发 1 与连续忽略 3 次暂停 7 天。
- **默认安静、原件优先**：所有提醒由本地调度器触发，完全独立于助手静默时段；每条记录保留原始版本与历史，识别/模型失败或关闭助手都不会损伤原文与原图。

---

## 技术栈

| 层 | 技术 |
|---|---|
| 桌面壳与界面 | Tauri 2 + React 19 + TypeScript（严格模式）+ Vite 6 |
| 原生核心 | Rust（`rusqlite` 0.32 内置 SQLite：WAL、FTS5 trigram、Online Backup API；`chrono`/`chrono-tz`；`reqwest` + `rustls`；`keyring` 4.2） |
| 离线 OCR 子进程 | .NET 10 自包含发布 + RapidOcrNet 4.2.0 + PP-OCRv6 Tiny（ONNX Runtime、SkiaSharp，CPU 运行） |
| 测试 | .NET xUnit、Vitest + Testing Library、Rust 单元/集成测试（真实 SQLite 文件 + 真实 OCR 子进程 + 本机 Mock HTTP Server） |
| 打包 | Tauri Bundle（Windows MSI/NSIS；离线 OCR 资源经 `scripts/prepare-release-ocr.ps1` 准备） |

---

## 目录结构

```text
StellaJot/
├─ src/                     React 前端（QuickBar / MainDock / NoteCard / SettingsDrawer 等）
│  ├─ ipc/                  TypeScript IPC 类型与客户端（与 Rust 命令一一对应）
│  ├─ components/           流光边框、范围核对、提案卡、附件 OCR 条、回收站、Toast
│  ├─ windows/              各窗口实现
│  ├─ lib/ hooks/ styles/   工具、Toast 钩子、设计令牌与样式
│  └─ __tests__/            Vitest 测试
├─ src-tauri/               Tauri 2 壳与 Rust 核心
│  ├─ src/storage/          迁移、唯一写入口、检索、策略、撤销、备份恢复、附件
│  ├─ src/schedule/         自然语言时间解析、今日卡与跨日规则
│  ├─ src/ocr/              OCR 子进程协议客户端与串行队列宿主
│  ├─ src/agent/            助手内核（凭据、门控、DeepSeek 兼容客户端、差异、四类任务）
│  ├─ src/window/           多窗口、托盘、全局快捷键、多屏几何自愈、快捷框自适应高度
│  ├─ src/scheduler.rs      本地后台调度器（每日自动备份、到期提醒、OCR 自动分拣挂接）
│  ├─ src/commands/         有类型的 Tauri IPC 命令（73 个）
│  ├─ capabilities/         最小权限配置（仅 core:default）
│  ├─ resources/ocr/        离线 OCR 发布物（由脚本生成，不入库）
│  └─ tests/                真实数据库 / sidecar / 助手门控 / 发布门禁测试
├─ ocr-worker/              .NET OCR 子进程源码、模型清单、测试与自包含发布物
├─ tests/ocr/               27 个合成样本、真值与基准脚本
├─ scripts/                 prepare-release-ocr.ps1、verify-all.ps1
└─ docs/                    WP-01～WP-05 交付与发布验收报告
```

---

## 本地开发

环境要求（Windows 10/11 x64）：Rust 1.77+（实测 1.100.1）、Node.js 20+（实测 v24.22.3）、pnpm 10（实测 10.34.9）、.NET SDK 10（实测 10.0.404）、VS 2022 Build Tools（MSVC 链接器）、WebView2 Runtime。

```powershell
# 1) 安装前端依赖
pnpm.cmd install --frozen-lockfile

# 2) 首次检出或 OCR 更新后，在仓库根目录发布 Windows x64 自包含程序，再准备 Tauri 资源
dotnet publish ocr-worker/src/StellaJot.OcrWorker/StellaJot.OcrWorker.csproj -c Release -r win-x64 --self-contained true -o ocr-worker/publish/win-x64
if ($LASTEXITCODE -ne 0) { throw "OCR 发布失败" }
powershell -ExecutionPolicy Bypass -File scripts\prepare-release-ocr.ps1

# 3) 开发态启动桌面应用
pnpm.cmd run tauri dev
```

> 本机约定：每次调用 `cargo`/`rustc`/`rustup` 前先执行 `$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"`；PowerShell 下 pnpm 统一使用 `pnpm.cmd`。

---

## 测试与门禁

```powershell
# 一键全量门禁（.NET + 前端 + Rust + IPC 契约 + 设计基线/ocr-worker 完整性）
powershell -ExecutionPolicy Bypass -File scripts\verify-all.ps1

# 分项执行
dotnet build ocr-worker\StellaJot.OcrWorker.sln -c Release
dotnet test  ocr-worker\StellaJot.OcrWorker.sln -c Release
pnpm.cmd run build
pnpm.cmd test

$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
cargo check --manifest-path src-tauri\Cargo.toml --all-targets --color never
cargo test  --manifest-path src-tauri\Cargo.toml -- --test-threads=1
```

WP-05 历史基线（2026-12-20）：.NET **78** 项、前端 Vitest **67** 项、Rust **102** 项全部通过；IPC 契约 **73 / 73** 一致；`cargo check --all-targets` 0 警告。发布门禁与 Release 实测见 [`docs/wp05-release-report.md`](./docs/wp05-release-report.md)。

---

## 打包发布

Windows 便携包使用完整 Git 历史计算版本。先完成上面的依赖安装与 OCR 发布，再执行以下命令。脚本会单独构建、核对程序版本和模型，输出到 `portable/`，已有同名包时停止。工作区有未提交改动时，版本附加 `-dev`。

```powershell
powershell -ExecutionPolicy Bypass -File scripts\package-portable.ps1
```

如需单独编译主程序或生成安装包，可在完成 OCR 发布后运行以下命令。

```powershell
# 1) 准备离线 OCR 资源（stellajot-ocr.exe + models/ -> src-tauri/resources/ocr）
powershell -ExecutionPolicy Bypass -File scripts\prepare-release-ocr.ps1

# 2) Release 独立可执行文件编译（必须启用 custom-protocol 内嵌 dist/，勿用裸 cargo build --release）
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
pnpm.cmd exec tauri build --no-bundle
# 等价手动命令：pnpm.cmd run build; cargo build --manifest-path src-tauri\Cargo.toml --release --features custom-protocol

# 3) Tauri 完整安装包（首次打包需下载 WiX/NSIS 工具链）
pnpm.cmd run tauri build
```

`src-tauri/tauri.conf.json` 已配置 `bundle.resources = { "resources/ocr": "ocr" }`，Tauri 构建脚本会把离线 OCR 资源复制到可执行文件同级 `ocr/` 目录。`resolve_ocr_paths` 按「环境变量 → 资源目录 `ocr/` 或 `resources/ocr/` → 可执行文件同级 `ocr/` / `resources/ocr/` → 开发仓库路径」解析，不联网下载任何模型。

**WP-05 历史打包状态**：`cargo build --release` 与 `tauri build --no-bundle` 均成功；本机未预装 WiX/NSIS，`tauri build` 在下载 `wix314-binaries.zip` / `nsis-3.13.zip` 时网络超时，未产出 MSI/NSIS 安装包。可部署布局为 `stellajot.exe`（20.72 MiB）+ 同级 `ocr/`（111.52 MiB），合计约 132.24 MiB（未压缩）。

---

## 数据主权与隐私承诺

- **默认纯本地**：未配置 Key、纯本地模式或来源标为「仅本地」时，禁止任何模型外发；纯本地模式不做模型探测、自动更新检查、遥测、在线模型下载或云同步。
- **密钥不落库**：API Key 仅由 Rust 原生层写入系统凭据管理器（Windows Credential Manager）；SQLite 只保存引用与掩码（`sk-••••1234`），任何 DTO、日志与错误信息都不含明文。
- **外发前统一门控**：模式、权限版本、触发类型、静默时段、每日预算、并发上限、暂停状态、细分授权（历史/OCR 文本/后台准备默认全关）、目标与全部来源逐项校验；请求绝不携带原图、完整知识库或无关笔记。响应返回后再次核验（Post-Check），迟到结果直接丢弃。
- **原件优先与可恢复**：数据库 WAL + 受控附件目录；每日首次持久化变更后自动生成一致性备份（保留最近 7 个成功版本，遵守 `data.backup_keep`）；删除默认进入 30 天回收站；恢复前校验清单与附件 SHA-256，并保留切换前快照。
- **本地记录不等于加密**：首版数据库与附件为明文，仅受操作系统账户权限保护；「仅本地」标签控制的是外发与索引范围，不是静态加密。
- **最小权限窗口**：Tauri capability 仅授予 `main-dock`、`quick-bar`、`note-win-*` 的核心权限及拖动权限。独立便签另有关闭自身的权限。不授予 fs/shell/dialog/global-shortcut JS 权限。

---

## 文档

- [WP-01 离线 OCR 子进程报告](./docs/wp01-ocr-report.md)
- [WP-02 核心原生层报告](./docs/wp02-core-report.md)
- [WP-03 桌面 UI 报告](./docs/wp03-ui-report.md)
- [WP-04 个人助手报告](./docs/wp04-agent-report.md)
- [WP-05 收尾与发布验收报告](./docs/wp05-release-report.md)
