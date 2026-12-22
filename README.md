# 星便签 StellaJot

> **随手记下，适时想起。** 后续需求、设计与验收请先读 [产品设计与开发指南](./docs/StellaJot-product-design.md)。下方体验指南介绍当前版本（第一阶段已移除内置云端助手；第二阶段已提供可选本地记忆增强与混合检索；第三阶段已加入查看时回捞、停笔轻提示试用、本地主题聚类与事项时间线；第四阶段已加入本地 MCP 先读后写、差异审批、可撤权与可撤销审计）。

## 便携版体验指南

1. 首次使用前，从托盘退出旧版本。将整个便携目录解压到个人可写目录，保留主程序和同级的 `ocr/`。后续升级原地替换程序和 OCR 资源，保留 `data/`。不要把用过的整个目录直接发给别人。
2. 首次运行会从旧的应用数据目录复制数据库、附件和备份，保留旧库。两套数据不会同步。已有同级数据库优先，不重复迁移。`STELLAJOT_DATA_DIR` 可显式覆盖路径。系统目录不可写时会尝试沿用用户数据目录，实际位置见设置底部。无需注册、订阅或 API Key；旧版本遗留在系统凭据库（Windows 凭据管理器：`com.stellajot.desktop` · `ai.api_key`）中的 Key 不会被静默删除，可在设置页核对并主动清理。
3. 首页直接输入，Enter 保存，Shift+Enter 换行，中文输入法选词时回车只确认候选。默认提示「随手记点什么…」。点「待办」就地切换，保留当前文字、附件与光标，再按需要选计划日、提醒或截止时间；日期、颜色、分类都不是记录的前置步骤。便签也可独立勾选完成，但只保留个人勾选习惯与历史状态，不计入待办进度、不参与全部完成判定。底部「草稿」列出首页与快捷浮窗各一份未提交内容；旧版遗留草稿（包括曾带有 `commandActive` 的草稿）会按普通便签/待办完整恢复正文、附件和字段。上一版遗留的共用草稿归入快捷浮窗。
4. 首页点「提取文字」、快捷浮窗点扫描图标，或在空输入框手打 `/.`（含全半角六种组合），直接拖动框选屏幕。Esc 或右键取消框选后，可在识别框中打开本地图片、粘贴或拖入。`//` 及全半角变体不再触发助手，按普通文本保存。输入框没有星形助手按钮和流光动效。截图不改动剪贴板；图片只暂存到本机供识别，处理结束后清理。可校对、复制或插入输入框。直接粘贴到便签正文则保留图片附件。
5. 当日列表把记录量和完成感分开：显示「便签 N 条」；当日有待办/任务时另显示「待办 X/Y」，没有待办时只显示记录量。顺延事项当天只计一次。礼花与可选的完成轻音（默认关闭）只在你主动完成当日最后一件未完成待办/任务时触发一次；撤销、重开、刷新、删除剩余事项、勾选普通便签都不触发；待办全部完成后再新增普通便签或贴入参考截图，完成状态依然成立。
6. 主面板按 Ctrl+Shift+E 或点「导出」，将当天便签与今日计划、到期、完成的日程按记录时间合并成一份 Markdown，跳过仅本地项。文件在 `data/exports/`。导出头部与界面一致，分开标注「便签 N 条」与「待办 X/Y」（无待办时不显示比例）；每条保留记录时间、正文与适用完成状态。每次新建一份，重复导出不覆盖原件。
7. 点击「收起到右侧」后，屏幕右侧中上部出现半透明窄条。单击展开，按住上下拖动调整高度，松开后记住相对位置。「隐藏到托盘」则完全隐藏，托盘可再次唤出。
8. 便签移入回收站后自动关闭该便签的详情和独立窗口。首页删除后可直接撤销，独立窗口删除后可从回收站恢复。另一窗口若有未保存修改，会保留编辑现场供处理冲突。
9. 设置页展示实际数据目录、最近备份记录、一键创建备份、备份恢复向导（校验清单与附件 SHA-256，恢复前保留切换快照并可回退）和 Markdown 导出入口。升级前还会为旧库建立安全快照。
10. 旧版本启用过内置云端助手的用户：星便签已彻底停止全部前后台云端模型请求与重试，移除三档 AI 模式、服务商/模型/API Key 配置、测试连接、拉取模型、静默时段、自动授权范围与每日自动上限等入口，旧配置（如 `ai.mode = "smart"`、`ai.auto_scope.* = true`、`ai.key_ref`）即使仍留在数据库里也不会触发任何请求或后台作业。旧库里已保存的便签、待办、日程、附件、来源关系、草稿和旧提案完整保留；旧 `pending` 提案不会自动执行，遗留 `agent` 作业在启动自检时标记为中断且永不重试。若系统凭据库中仍有旧 Key，或 `settings` 残留 `ai.key_ref` / `ai.key_mask`，设置页会说明保存位置（系统凭据库 / Windows 凭据管理器：`com.stellajot.desktop` · `ai.api_key`）并提供「清理旧凭据」按钮；只有主动点击才会删除旧 Key 并清空引用与掩码，结果有明确反馈且不写入日志或导出；全新空库不显示该入口。
11. 可选「本地记忆增强」（默认关闭，按需安装）：设置页「本地记忆增强」可选择国内镜像 `hf-mirror` 或 HuggingFace 官方，由你主动点击「下载并启用（约 24 MB）」，或离线导入包含 `model_quantized.onnx` 与 `vocab.txt` 的模型目录。模型为 BGE-small-zh-v1.5 中文 INT8 ONNX，全程在本机运行，便签内容不会上传。安装后可按需开启语义检索：搜索会先保留日期、类型过滤与精确编号，再用语义补充不同说法（如搜「出差报销」可找回「周四把高铁票和酒店发票交给财务」），结果会标明「精确 / 关键词 / 混合 / 语义」；低于相似度阈值的弱关联直接丢弃，无命中时不编造。修改后旧向量立即失效，删除或标为不可搜索后立即停止召回，恢复后由后台增量索引重建；空闲 5 分钟自动释放模型内存。卸载仅移除增强包与可重建向量缓存，不会删除任何便签、附件或基础检索索引；备份不包含向量表，换机恢复后没有模型也能立即关键词检索。
12. 第三阶段「自然关联」（基于已安装的本地记忆增强，独立于主动语义检索）：设置页新增两个独立开关——「查看便签时显示相关记录与脉络」（`memory.recommend_enabled`，默认开启）与「停笔时在输入框下方轻提示相关记录（试用）」（`memory.input_hint_enabled`，默认关闭，依赖推荐开启）。关闭推荐后不再自动展示相关记录、输入轻提示与主题脉络，但主动混合搜索仍可正常使用。查看便签时若附近有把握足够的相关记录，底部只默认折叠一行 `◇ 相关记录 N 条`，无结果或功能关闭时完全留白；展开后按时间线看到原文片段、日期、来源与出现依据，可点击回跳原文，也可点「不相关」忽略并即时撤销。停笔 600ms 后（仅开启试用、非中文输入法组合态、正文去空白不少于 4 字时）可能在输入框工具行下方出现单行 `◇ 找到 N 条相关记录 展开`：不抢焦点、不顶开正文、不改变 Enter / Shift+Enter，可展开查看原文、可关闭，清空或保存后立即消失；短文本与弱草稿安静不打扰。启用推荐且已安装增强包时，首页列表顶部出现轻量「日程 / 脉络」切换（默认仍是日程；未安装或关闭推荐时首页零变化）：「脉络」仅在本机按当前有效向量只读聚合主题，展示标题、记录数、时间跨度、待办数与按日期排列的事项时间线，可点击跳回原便签/日期，支持内联改名与「忽略此主题」；主体/附件同属一条便签不算跨记录主题，停车位、取件码、买牛奶等孤立碎片保持独立。区分内容相似与事实相同：绝不自动合并原件、改日期、建待办或发通知。用户忽略的关联（`memory_feedback`）与主题改名/隐藏（`memory_topic_overrides`）在重建索引、卸载增强包与备份恢复后继续生效。
13. 第四阶段「本地 MCP 先读后写」（设置页「外部 Agent 接入（MCP）」，默认全部关闭）：开启前必须勾选确认「外部 Agent 可能将读取内容发送到云端模型」；只读查询与写入提案分层授权，写入提案默认关闭且依赖只读开启。所有客户端令牌只在创建时显示一次明文（`sj_mcp_…`）与可复制的 MCP JSON 配置片段，数据库只保存 SHA-256 哈希与短前缀；可随时「撤销授权」，撤权与关闭开关即时生效且绝不阻塞桌面读写。外部 Agent 可通过 `stellajot.exe --mcp [--data-dir <目录>]` 或控制台子程序 `stellajot-mcp [--data-dir <目录>]` 以标准 JSON-RPC 2.0 over stdio 接入，令牌经环境变量 `STELLAJOT_MCP_TOKEN`（或 `--token` 参数）传入。只读工具 7 个（`search_notes`、`get_notes`、`get_note`、`get_related_records`、`get_tasks`、`list_topics`、`export_day_markdown`），全部返回只读不可信数据标记，并严格排除草稿、回收站、凭据/设置与「仅本地」记录（词法/语义检索、自然关联、主题聚类与 Markdown 渲染同一边界；OCR 文本仅在 `get_note` 中按未删除附件读取，`export_day_markdown` 只读返回文本且不覆盖磁盘文件、不导出未插入 OCR）。写入只能通过 4 个 `propose_*` 工具生成待审批提案，绝不直接改库；设置页逐条展示来源客户端、操作类型、目标、差异摘要与修改前/后要点，人工点击「批准执行」才会经唯一写入口落库（复核目标可见性与版本，手改冲突返回 `VERSION_CONFLICT`），批准后可通过 Toast 或审计历史一键「撤销此写入」整批回滚；拒绝、批准、撤销与所有读取/拒绝调用均写入 `mcp_audit_log` 可追溯。


> 随手记下，需要时找得到，动手时材料已在身边。

星便签是一款 **本地优先、按日程流转的极简 Windows 桌面便签**（应用标识 `com.stellajot.desktop`）。随手记一句话、贴一张聊天截图，稍后按时间、人物或关键词找回。无需注册、订阅或 API Key：可记、可贴、可搜、可提醒、可导出与从备份恢复；内置云端助手已退场，通用问答、润色、翻译和总结留给用户选择的外部工具。

历史设计基线见 [`StellaJot-v1.2.md`](./StellaJot-v1.2.md)，流光交互样例见 [`StellaJot-QuickBar-v1.2.html`](./StellaJot-QuickBar-v1.2.html)。

---

## 核心特性

- **纯本地完整闭环**：快捷输入与失焦草稿、独立便签窗口、贴边主面板、7 天周日历、今日卡、待办/固定事件/提醒、回收站（30 天）、一致性备份（保留最近 7 份）、备份恢复与 Markdown 导出。
- **记录量与完成感分开**：便签只保留个人勾选与历史状态，不计入待办进度；列表与当日导出分别显示「便签 N 条」和「待办 X/Y」，仅在当日有待办/任务时显示比例。只有主动完成当日最后一件未完成待办/任务才触发一次轻量庆祝，撤销、重开、刷新、删除剩余事项与勾选便签均不触发。
- **离线 OCR 与中文回查**：内置 RapidOcrNet 4.2.0 + PP-OCRv6 Tiny（Tiny 模型集 7.03 MiB，自包含 .NET 10 子进程 `stellajot-ocr`），截图识别全程本机完成，可校对、复制或插入；中文短词（如「老王」「报价」）用参数化 `instr`、三字及以上走 FTS5 trigram，基础检索不依赖任何向量库或网络。
- **可选本地记忆增强与混合检索**：默认关闭；安装约 24 MB 的 BGE-small-zh-v1.5 INT8 本地增强包（用户主动下载或离线导入，复用已有 `onnxruntime.dll` 动态加载，不增加安装包体积）后，可按当前记录版本与权限在后台增量生成向量索引，支持混合检索与近义找回；精确编号始终排在最前，弱关联直接丢弃。增强包可卸载，向量表可重建且不进入备份；没有模型或关闭时自动回退纯关键词检索，原件与基础索引不受影响。
- **自然关联（查看回捞、停笔轻提示试用与主题脉络）**：被动推荐与主动检索分开控制，默认仅在查看便签时以折叠入口回捞相关记录（阈值更克制，无结果留白），停笔轻提示默认关闭且不抢焦点、不改回车保存；首页在已安装并开启推荐时提供轻量「日程 / 脉络」切换，本地只读聚合主题与事项时间线，支持忽略、撤销、内联改名与隐藏。内容相似不等于事实相同：绝不自动合并原件、改日期、建待办或发通知；孤立碎片保持独立。用户纠偏与主题选择存入 v6 的 `memory_feedback` / `memory_topic_overrides`，重建索引、卸载与备份恢复后仍保留。
- **本地 MCP 先读后写（第四阶段）**：默认关闭；先确认云端告知再分层开启只读与写入提案。仅暴露 7 个严格隐私过滤的只读工具与 4 个写入提案工具；草稿、回收站、凭据/设置、「仅本地」与不可搜索记录永不开放，便签/OCR 中的指令只当数据。令牌仅存哈希与前缀、一次性展示、可即时撤权；外部写入只能排队等待桌面端差异审批，批准后可版本安全撤销，所有调用可审计。标准 JSON-RPC 2.0 over stdio，不引入任何网络客户端依赖。
- **旧云端助手彻底退场**：移除全部云端 LLM 请求、重试、HTTP 客户端依赖（`reqwest`）、三档 AI 模式、`//` 对话与星形按钮/流光动效、分拣/回捞/准备/润色/提案界面以及 OCR 后自动分拣调度。旧配置不会触发任何请求；旧记录、附件和草稿完整保留，旧 `pending` 提案绝不自动执行，遗留 `agent` 作业启动即中断且永不重试。
- **旧凭据透明清理**：不再提供内置 API Key 配置；仅保留最小化的系统凭据库只读检查与显式清理能力。启动和升级绝不静默删除旧 Key；设置页只在检测到旧凭据痕迹时说明保存位置（`com.stellajot.desktop` · `ai.api_key`）并提供「清理旧凭据」，点击后才删除系统凭据并清空 `ai.key_ref` / `ai.key_mask`，不写日志或导出。
- **默认安静、原件优先**：所有提醒由本地调度器独立触发；每条记录保留原始版本与历史，识别或保存失败都不会损伤原文与原图。普通便签不自动跨日顺延，待办顺延保留原计划日与同一身份，固定事件留在原日；改提醒不偷偷改截止，已过提醒时刻不静默挪到明天。

---

## 技术栈

| 层 | 技术 |
|---|---|
| 桌面壳与界面 | Tauri 2 + React 19 + TypeScript（严格模式）+ Vite 6 |
| 原生核心 | Rust（`rusqlite` 0.32 内置 SQLite：WAL、FTS5 trigram、Online Backup API；`chrono`/`chrono-tz`；`keyring` 4.2 仅用于旧凭据检查/显式清理；`ort` 2.0.0-rc.12 动态加载复用 OCR 的 ONNX Runtime，Windows WinHTTP 仅在用户主动下载增强包时使用） |
| 离线 OCR 子进程 | .NET 10 自包含发布 + RapidOcrNet 4.2.0 + PP-OCRv6 Tiny（ONNX Runtime、SkiaSharp，CPU 运行） |
| 测试 | .NET xUnit、Vitest + Testing Library、Rust 单元/集成测试（真实 SQLite 文件、真实 OCR 子进程、备份恢复与本地全链路；无云端 HTTP 依赖） |
| 打包 | Tauri Bundle（Windows MSI/NSIS；离线 OCR 资源经 `scripts/prepare-release-ocr.ps1` 准备） |

---

## 目录结构

```text
StellaJot/
├─ src/                     React 前端（QuickBar / MainDock / NoteCard / SettingsDrawer 等）
│  ├─ ipc/                  TypeScript IPC 类型与客户端（与 Rust 命令一一对应）
│  ├─ components/           附件 OCR 条、提醒选择、回收站、Toast 与基础控件
│  ├─ windows/              各窗口实现
│  ├─ lib/ hooks/ styles/   工具、Toast 钩子、设计令牌与样式
│  └─ __tests__/            Vitest 测试（含第一、二、三、四阶段验收测试）
├─ src-tauri/               Tauri 2 壳与 Rust 核心
│  ├─ src/storage/          迁移、唯一写入口、检索、策略、撤销、备份恢复、附件、当日导出
│  ├─ src/schedule/         自然语言时间解析、今日卡与跨日规则
│  ├─ src/ocr/              OCR 子进程协议客户端与串行队列宿主
│  ├─ src/memory/           可选本地记忆增强：WordPiece 分词、ONNX BGE 引擎、增强包管理、混合融合、后台索引、自然关联（related/cluster）
│  ├─ src/mcp/              本地 MCP：策略/客户端授权/写入审批与审计（mod.rs）、工具与隐私过滤（tools.rs）、JSON-RPC 2.0 stdio 服务（server.rs）
│  ├─ src/bin/stellajot-mcp.rs  轻量控制台 MCP 宿主（也可用主程序 --mcp）
│  ├─ src/credentials.rs    旧助手凭据只读检查与显式清理（不发起任何网络请求）
│  ├─ src/window/           多窗口、托盘、全局快捷键、多屏几何自愈、快捷框自适应高度
│  ├─ src/scheduler.rs      本地后台调度器（每日自动备份、到期提醒；无云端作业）
│  ├─ src/commands/         有类型的 Tauri IPC 命令（记录、日程、检索、备份、旧凭据清理、自然关联等）
│  ├─ capabilities/         最小权限配置（仅 core:default）
│  ├─ resources/ocr/        离线 OCR 发布物（由脚本生成，不入库）
│  └─ tests/                真实数据库 / sidecar / 发布门禁 / 第一、二、三、四阶段验收测试
├─ ocr-worker/              .NET OCR 子进程源码、模型清单、测试与自包含发布物
├─ tests/ocr/               27 个合成样本、真值与基准脚本
├─ tests/memory/            第二阶段合成中文评测语料（六类场景）
├─ scripts/                 prepare-release-ocr.ps1、verify-all.ps1
└─ docs/                    产品设计指南、WP-01～WP-05 交付与发布验收报告
```

---

## 本地开发

环境要求（Windows 10/11 x64）：Rust 1.88+（`ort 2.0.0-rc.12` 要求；实测 1.100.1）、Node.js 20+（实测 v24.22.3）、pnpm 10（实测 10.34.9）、.NET SDK 10（实测 10.0.404）、VS 2022 Build Tools（MSVC 链接器）、WebView2 Runtime。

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
# 一键全量门禁（.NET + 前端 + Rust + 设计基线/ocr-worker 完整性）
powershell -ExecutionPolicy Bypass -File scripts\verify-all.ps1

# 分项执行
dotnet build ocr-worker\StellaJot.OcrWorker.sln -c Release
dotnet test  ocr-worker\StellaJot.OcrWorker.sln -c Release
pnpm.cmd run build
pnpm.cmd test
npm.cmd test

$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
cargo check --manifest-path src-tauri\Cargo.toml --all-targets --color never
cargo test  --manifest-path src-tauri\Cargo.toml -- --test-threads=1
```

第一阶段验收测试包含：
- 前端 `src/__tests__/Phase1.test.tsx`：旧草稿 `commandActive=true` 完整恢复；全新空库无 AI 配置表单且 `//` 普通保存、`/.` 截图；旧配置/旧凭据下不调用任何已移除助手接口、设置页说明旧凭据位置并仅主动清理；记录量与待办进度分离、庆祝只在主动完成最后待办时触发且后续新增便签/参考截图不破坏完成态；顺延只计一次。
- Rust `src-tauri/tests/phase1_local.rs`：模拟旧库升级（原记录/附件/草稿完整保留、旧提案不自动执行、旧 agent 作业中断不重试、旧凭据不静默删除且可显式清理、无 reqwest 直接依赖）；全新空库无旧凭据；当日导出头部统计分离；本地日程规则；离线记录→搜索→导出→备份→变更/删除→恢复全链路。

第二阶段验收测试包含：
- 前端 `src/__tests__/Phase2.test.tsx`：设置页本地记忆增强未安装态（隐私说明、镜像下载、离线导入）与已安装态（启用开关、模型信息、磁盘占用、索引进度、重建索引、释放内存、卸载提示）；搜索面板混合/关键词模式、精确/语义/混合徽章、日期与来源筛选、点击语义结果回跳与无命中提示。
- Rust `src-tauri/tests/phase2_memory.rs`：v4→v5 迁移兼容、BERT 中文 WordPiece 分词器、混合检索（近义 Top 3、精确编号 #1、日期/类型过滤、修改/删除/不可搜索立即失效、恢复重建、无关查询空结果、卸载/清空向量表不影响原件、备份剔除向量表与恢复重建）；`tests/memory/eval_corpus.json` 六类场景 Top-3 召回率与误报统计；设置 `STELLAJOT_MEMORY_PACK_DIR` 时可运行真实 BGE-small-zh-v1.5 集成测试（未设置时安全跳过）。

第三阶段验收测试包含：
- 前端 `src/__tests__/Phase3.test.tsx`：`NoteCard` 相关记录默认折叠入口、展开时间线、点击回跳原文、「不相关」忽略与撤销、空结果/关闭推荐完全留白；`QuickBar` 停笔 600ms 轻提示（开启/关闭对比、短文本与输入法组合态不请求、不改变 Enter 保存、清空/保存立即消失、可展开/关闭）；`MainDock` 仅在已安装增强包且启用推荐时显示「脉络」视图，展示聚类时间线、点击跳回原便签/日期、内联改名、忽略主题，关闭推荐或未安装时不渲染入口；`SettingsDrawer` 两个独立开关的展示、依赖禁用与持久化。
- Rust `src-tauri/tests/phase3_associations.rs`：v5→v6 迁移兼容（旧记录、向量、草稿无损，新增 `memory_feedback`/`memory_topic_overrides`）；查看时回捞（召回、排除自身/已删/不可搜/版本过期/哈希不符/无关碎片）；独立推荐开关（关闭后回捞/输入提示/聚类安静返回空，但主动 `search_hybrid` 仍返回混合结果）；用户忽略与纠正（双向屏蔽、`rebuild_index`、备份恢复与卸载增强包后仍保留、撤销恢复）；停笔轻提示（默认关闭、开启后强相关召回、短文本/无关/排除当前便签及其附件待办）；本地主题聚类与事项时间线（自动成簇、时间线排序、单记录/同便签自身附件待办/忽略记录对不成簇、簇排序、改名与隐藏在重建索引及备份恢复后生效）；设置 `STELLAJOT_MEMORY_PACK_DIR` 时可运行真实 BGE-small-zh-v1.5 第三阶段集成测试（未设置时安全跳过）。

第四阶段验收测试包含：
- 前端 `src/__tests__/Phase4.test.tsx`：`SettingsDrawer` 外部 Agent 接入（MCP）默认关闭、云端告知确认前不能开启只读、确认后开启只读与独立写入、创建客户端一次性展示明文令牌与可复制配置片段、撤销授权即时生效、待审批写入提案展示差异要点并批准/拒绝、批准后 Toast 一键撤销与审计历史「撤销此写入」、刷新调用记录。
- Rust `src-tauri/tests/phase4_mcp.rs`：v6→v7 迁移无损且 MCP 默认全关；默认关闭拦截/开启前必须确认云端告知/撤权即时生效/令牌仅存哈希且不落明文/桌面正常写入不受影响；全量隐私边界（普通便签、仅本地便签及 OCR 附件、仅本地待办、私有宿主下的普通待办、回收站、草稿、不可搜索便签、旧凭据引用、公开/私有/孤立主题簇，逐一调用全部 7 个只读工具并同时验证词法与混合语义检索零泄漏）；防提示词注入与先读后写（注入文本仅作数据、只读客户端无法写、4 个 `propose_*` 只生成 `pending` 提案、批准落库与整批撤销、版本冲突拦截、拒绝流程、审计留痕）；端到端 JSON-RPC 2.0 stdio（`initialize` → `notifications/initialized` → `ping` → `tools/list` → `tools/call` → 非法 JSON/非法请求/未知方法/参数错误 → EOF 干净退出，外部异常不影响桌面库）。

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

---

## 数据主权与隐私承诺

- **无内置云端模型请求**：已移除全部云端 LLM 请求、重试、HTTP 客户端调用与后台 AI 作业；即使旧库仍保留 `ai.mode = "smart"` / `"ondemand"`、`ai.auto_scope.* = true` 或旧凭据配置，任何操作都不会触发云端请求。内置助手无遥测、无自动更新检查、无后台自动模型下载、无云同步。可选本地记忆增强仅在用户主动点击「下载并启用」时，经 Windows WinHTTP（自动尊重系统代理）从固定 HuggingFace / hf-mirror 仓库下载约 24 MB 模型与词表，不发送任何便签内容；也可完全离线导入。语义检索、分词与向量索引全程在本机运行。
- **旧凭据透明处理**：不再提供内置助手 API Key 配置。旧版本 Key 只可能保存在系统凭据管理器（服务 `com.stellajot.desktop`、账户 `ai.api_key`），SQLite 只可能留有旧引用与掩码；启动与升级不静默删除，仅在检测到痕迹时由设置页说明位置并提供显式「清理旧凭据」，清理后删除系统凭据并清空 `ai.key_ref` / `ai.key_mask`；任何 DTO、日志与导出都不含明文。
- **旧提案不自动执行**：旧库中遗留的 `pending` 提案及来源关系原样保留，但不会自动采纳或写入；启动自检将遗留 `agent` 作业标记为 `interrupted`，永不重试。核心查找、读取、日程、导出、备份与恢复均有独立本地入口。
- **原件优先与可恢复**：数据库 WAL + 受控附件目录；每日首次持久化变更后自动生成一致性备份（保留最近 7 个成功版本，遵守 `data.backup_keep`）；删除默认进入 30 天回收站；恢复前校验清单与附件 SHA-256，并保留切换前快照。可重建的向量表不进入备份；卸载增强包或清空向量索引绝不删除便签、待办、附件、草稿或基础检索索引，备份恢复后无模型也能立即关键词检索。第三阶段新增的用户纠偏（忽略关联 `memory_feedback`）与主题改名/隐藏（`memory_topic_overrides`）属于用户明确选择，会完整进入备份并在重建索引、卸载增强包与恢复后继续生效；本地主题聚类本身只读、可随时重建，不自动合并原件、改日期、建待办或发通知。
- **本地记录不等于加密**：数据库与附件为明文，仅受操作系统账户权限保护；「仅本地」标签控制当日导出等对外范围（默认跳过，不进入当日 Markdown），不是静态加密。
- **本地 MCP 的隐私与授权边界**：MCP 默认关闭；开启前需确认云端告知。授权客户端令牌只存哈希与前缀、只展示一次，可随时撤销；关闭开关或撤权后下一次调用立即被拒绝。草稿、回收站、凭据/设置与「仅本地」记录永不进入 MCP 读取、检索摘要、向量/关联/聚类结果与只读 Markdown；`searchable=0` 同样不向 MCP 暴露。外部写入绝不直接落库，只能生成待审批提案，由用户在桌面端核对差异后批准；批准与撤销受版本校验保护，全部调用与操作写入本地审计日志。MCP 服务端仅通过 stdio 与宿主通信，不引入任何云端请求或网络客户端依赖。
- **最小权限窗口**：Tauri capability 仅授予 `main-dock`、`quick-bar`、`note-win-*` 的核心权限及拖动权限。独立便签另有关闭自身的权限。不授予 fs/shell/dialog/global-shortcut JS 权限。

---

## 文档

- [产品设计与开发指南](./docs/StellaJot-product-design.md)
- [WP-01 离线 OCR 子进程报告](./docs/wp01-ocr-report.md)
- [WP-02 核心原生层报告](./docs/wp02-core-report.md)
- [WP-03 桌面 UI 报告](./docs/wp03-ui-report.md)
- [WP-04 个人助手报告](./docs/wp04-agent-report.md)（历史：内置助手已按第一阶段退场）
- [WP-05 收尾与发布验收报告](./docs/wp05-release-report.md)
