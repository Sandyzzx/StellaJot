<div align="center">

# 星便签 StellaJot

**随手记下，适时想起。**

一款 **本地优先、按日程流转、开箱即用** 的极简 Windows 桌面便签。

[![Platform](https://img.shields.io/badge/Platform-Windows%2010%2F11%20x64-261F43?style=flat-square)](#快速开始)
[![Local First](https://img.shields.io/badge/Privacy-100%25%20Local--First-183D39?style=flat-square)](#隐私与数据主权)
[![License](https://img.shields.io/badge/License-MIT-5C6BC0?style=flat-square)](./LICENSE)

<br />

![星便签主面板、快捷浮窗、本地语义检索与设置界面](./docs/screenshots/hero-overview.png)

</div>

---

## 为什么做星便签？

很多时候，我们在电脑前只是想随手记下一句话、截一张聊天或白板图、顺手定一个提醒——不需要新建文档、不用起标题、不用选文件夹，也不想把日常琐事上传到云端。

**星便签（StellaJot）** 为此而生：

- **零门槛记录**：贴边主面板与全局 `Alt + Space` 快捷浮窗随时呼出，Enter 即保存；未写完失焦自动进草稿，不怕丢字。
- **按日程自然流转**：7 天周历直觉切换；**记录量与待办进度分离**（`便签 N 条 · 待办 X/Y`），记灵感不会破坏「今日待办全清」的完成感。支持独立控制「未完成待办带到今天（默认开）」与「未完成便签带到今天（默认关）」。
- **离线截图 OCR，双击看大图**：内置 **PP-OCRv6 Tiny** 离线识别，框选屏幕或粘贴图片即可提取文字、校对或插入正文；即使不插入正文，已保存截图的识别文字也会自动参与搜索与语义找回。双击任意截图即可在独立大窗口中滚轮缩放查看原图。
- **随包内置本地语义记忆，开箱即用**：内置量化中文语义模型（**BGE-small-zh-v1.5 INT8**），无需手动下载、无需 API Key，全程离线运行。搜索「出差报销」可直接找回「周四把高铁票和酒店发票交给财务」；查看便签时安静折叠展示相关记录，首页提供轻量「日程 / 脉络」本地主题时间线。
- **默认安静、原件优先**：无内置云端 AI 对话与自动打扰；所有数据存在本机 SQLite 与附件目录，每日自动一致性备份（保留最近 7 份），删除进入 30 天回收站，支持一键导出合并的单文件 Markdown（`星便签.md`）。
- **可控开放给外部 Agent（本地 MCP）**：默认完全关闭；开启后以标准 stdio JSON-RPC 2.0 暴露给 Claude Desktop / Cursor / Codex 等外部工具。遵循 **先读后写、严格隐私边界、差异审批、可撤权、可撤销审计**。

![本地语义记忆开箱即用与 MCP 先读后写差异审批](./docs/screenshots/memory-and-mcp.png)

---

## 快速开始

### 下载便携版（推荐）

1. 前往 [Releases](../../releases) 下载最新 `StellaJot-v*-Windows-x64.zip`。
2. 解压到个人可写目录（例如 `D:\Apps\StellaJot\`），保持目录内的 `stellajot.exe`、`ocr/` 与 `memory-pack/` 在同一级。
3. 双击 `stellajot.exe` 即可开始使用——**无需安装、无需注册、无需联网下载模型**。

> **升级方式**：从系统托盘退出旧版本，用新压缩包覆盖 `stellajot.exe`、`ocr/`、`memory-pack/` 与 `version.json`，**保留原有 `data/` 目录**即可自动无损迁移。

### 常用快捷键与顺手操作

| 操作 | 方式 |
|---|---|
| 唤起 / 隐藏快捷浮窗 | 全局 `Alt + Space`（若与其他软件冲突，可在托盘菜单点击「快捷输入」） |
| 保存 / 换行 | `Enter` 保存，`Ctrl + Enter` 或 `Shift + Enter` 换行（中文输入法选词回车不误触发） |
| 截图提取文字（OCR） | 点击输入框旁的「截图」按钮直接框选（也可选择本地图片） |
| 放大查看截图 | **双击**任意便签封面图或附件缩略图，打开独立大窗（滚轮缩放，双击切换 `适应 / 1:1`，`Esc` 关闭） |
| 导出今日 Markdown | 主面板按 `Ctrl + Shift + E` 或点顶部「导出」（写入 `data/exports/`） |
| 导出全部 Markdown | 设置 → 数据 → 导出纯 Markdown（合并生成单个 `星便签.md` + 同级 `attachments/`） |
| 靠边隐藏 | 点击主面板右上角「收起」，屏幕右侧留下随主题配色的半透明窄条；按住可上下拖动位置 |

---

## 隐私与数据主权

- **100% 本地优先**：所有便签、待办、截图、OCR 文字与语义向量仅存于本机 `data/` 目录（`STELLAJOT_DATA_DIR` 可自定义路径）。无账号体系、无云同步、无遥测、无内置云端模型请求。
- **透明可控的「仅本地」标记**：标为「仅本地」的便签/待办/截图默认不进入当日导出、不进入全量 Markdown 导出，也**永不**对外部 MCP 开放。
- **备份与可恢复**：每日首次修改自动生成一致性备份，恢复前校验数据库完整性与附件 SHA-256，并自动保留切换前快照；向量索引可随时重建且不占用备份体积。
- **本地 MCP 安全边界**：
  - 默认关闭；开启前必须明确确认「外部 Agent 可能将读取内容发往云端模型」。
  - 草稿、回收站、系统设置与「仅本地」记录彻底隔离，永不暴露。
  - 令牌仅存 SHA-256 哈希，创建时仅展示一次明文，支持随时单客户端撤权。
  - 外部写入只能提交待审批提案，必须由你在设置页核对修改前后差异并点击「批准执行」，且支持一键整批撤销。

---

## 本地 MCP 接入（可选）

开启「设置 → 接入 → 启用本地只读查询」并创建授权客户端后，软件会自动生成可直接粘贴的 JSON 配置片段（支持 `stellajot.exe --mcp` 或轻量控制台入口 `stellajot-mcp.exe`）：

```json
{
  "mcpServers": {
    "stellajot": {
      "command": "D:\\Apps\\StellaJot\\stellajot.exe",
      "args": ["--mcp"],
      "env": {
        "STELLAJOT_MCP_TOKEN": "sj_mcp_..."
      }
    }
  }
}
```

- **只读工具（7 个）**：`search_notes`（支持混合语义）、`get_notes`、`get_note`、`get_related_records`、`get_tasks`、`list_topics`、`export_day_markdown`
- **受控写入提案工具（4 个）**：`propose_create_note`、`propose_update_note`、`propose_create_task`、`propose_complete_task`（只入待审批队列，绝不直接落库）

---

## 从源码构建（开发者）

<details>
<summary>展开环境要求、构建步骤、测试门禁与架构目录</summary>

### 环境要求（Windows 10/11 x64）

- **Rust** 1.88+（MSVC 工具链 + VS 2022 Build Tools）
- **Node.js** 20+ 与 **pnpm** 10
- **.NET SDK** 10（用于构建离线 OCR 子进程 `ocr-worker`）
- **WebView2 Runtime**（Windows 11 默认自带）

### 安装与启动

```powershell
# 1) 安装前端依赖
pnpm.cmd install --frozen-lockfile

# 2) 构建并准备离线 OCR 资源（输出到 src-tauri/resources/ocr）
dotnet publish ocr-worker/src/StellaJot.OcrWorker/StellaJot.OcrWorker.csproj -c Release -r win-x64 --self-contained true -o ocr-worker/publish/win-x64
powershell -ExecutionPolicy Bypass -File scripts\prepare-release-ocr.ps1

# 3) 准备随包本地语义模型（BGE-small-zh-v1.5 INT8，自动校验 SHA-256）
powershell -ExecutionPolicy Bypass -File scripts\prepare-release-memory.ps1

# 4) 启动开发态应用
pnpm.cmd run tauri dev
```

### 全量测试门禁与便携版打包

```powershell
# 运行 5 项全量门禁（.NET OCR 78 测 + 前端构建与 Vitest + Rust 零警告与单测 + IPC 契约一致性 + 模型校验）
powershell -ExecutionPolicy Bypass -File scripts\verify-all.ps1

# 打包 Windows x64 便携版（输出至 portable/StellaJot-v0.1.<commits>-Windows-x64.zip）
powershell -ExecutionPolicy Bypass -File scripts\package-portable.ps1
```

### 技术栈与核心目录

| 层级 | 技术 |
|---|---|
| 桌面壳与界面 | Tauri 2 + React 19 + TypeScript + Vite 6 |
| 原生核心 | Rust + `rusqlite`（SQLite WAL / FTS5 trigram / Online Backup）+ `ort`（动态复用 ONNX Runtime） |
| 离线 OCR | .NET 10 自包含子进程 + RapidOcrNet + PP-OCRv6 Tiny |
| 本地语义记忆 | BGE-small-zh-v1.5 INT8（WordPiece 分词 + 512 维向量混合检索 + 本地主题聚类） |

```text
StellaJot/
├─ src/                     React 桌面窗口（MainDock / QuickBar / NoteCard / ImageViewer / SettingsDrawer）
├─ src-tauri/               Tauri 2 与 Rust 核心（storage / schedule / ocr / memory / mcp / window）
├─ ocr-worker/              .NET 10 离线 OCR 子进程与模型清单
├─ scripts/                 资源准备、全量门禁与便携版打包脚本
└─ docs/                    产品设计与开发指南、截图与阶段交付报告
```

</details>

---

## 文档与开源协议

- [产品设计与开发指南](./docs/StellaJot-product-design.md)
- 本项目基于 [MIT License](./LICENSE) 开源。欢迎提交 Issue 或 Pull Request！
