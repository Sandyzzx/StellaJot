<div align="center">

# 星便签 StellaJot

**随手记下，适时想起。**

一款 **本地优先、按日程流转、开箱即用** 的极简 Windows 桌面便签。

[![Platform](https://img.shields.io/badge/Platform-Windows%2010%2F11%20x64-261F43?style=flat-square)](#快速开始)
[![Local First](https://img.shields.io/badge/Privacy-100%25%20Local--First-183D39?style=flat-square)](#隐私与数据主权)
[![License](https://img.shields.io/badge/License-MIT-5C6BC0?style=flat-square)](./LICENSE)

<br />

<table>
  <tr>
    <td align="center"><img src="./docs/screenshots/home-schedule.png" width="220" alt="首页日程与长便签 5 行折叠" /><br /><sub>日程与长便签 5 行折叠</sub></td>
    <td align="center"><img src="./docs/screenshots/private-vault.png" width="220" alt="独立加密私密空间" /><br /><sub>独立加密私密空间</sub></td>
    <td align="center"><img src="./docs/screenshots/drafts-view.png" width="220" alt="主页同款草稿视图" /><br /><sub>草稿视图</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="./docs/screenshots/trash-view.png" width="220" alt="主页同款回收站视图" /><br /><sub>回收站视图</sub></td>
    <td align="center"><img src="./docs/screenshots/settings-mcp.png" width="220" alt="设置页 MCP 两档开关与客户端修改编辑态" /><br /><sub>MCP 授权管理（读写与修改）</sub></td>
    <td align="center"><img src="./docs/screenshots/settings-mcp-off.png" width="220" alt="设置页 MCP 全局关闭与已取消授权状态" /><br /><sub>MCP 全局关闭与恢复授权</sub></td>
  </tr>
</table>

</div>

---

## 为什么做星便签？

很多时候，我们在电脑前只是想随手记下一句话、截一张聊天或白板图、顺手定一个提醒——不需要新建文档、不用起标题、不用选文件夹，也不想把日常琐事上传到云端。

**星便签（StellaJot）** 为此而生：

- **零门槛记录与统一视图**：贴边主面板与全局 `Alt + Space` 快捷浮窗随时呼出。顶部固定 **`日程 | [脉络] | 私密`**，底部固定 **`草稿 | 回收站 | 设置`**，五大内容视图全部在主面板内无缝切换、无遮罩弹窗、共用统一的 `.a3-card` 卡片排版。
- **长便签轻松读、大窗接力写**：列表按真实排版超过 5 行自动折叠渐隐，支持原地展开全文与收起（`收起` 完整恢复，不截断）以及独立大尺寸便签窗；侧栏原位编辑与独立窗间采用带回执的草稿交接，不丢字不双写。
- **按日程自然流转**：7 天周历直觉切换；**记录量与待办进度分离**（`便签 N 条 · 待办 X/Y`），支持独立控制「未完成待办带到今天（默认开）」与「未完成便签带到今天（默认关）」。
- **离线截图 OCR 与安全标注**：内置 **PP-OCRv6 Tiny** 离线识别；双击任意截图打开独立大窗滚轮缩放查看，并支持 **矩形、圆圈、箭头、自由画笔、马赛克、实色遮挡与文字标注**（保留纯净原图可随时还原）。**一旦存在马赛克或实色遮挡，自动阻断外部 MCP 对该附件原始 OCR 的读取，导出也不回退泄露原图。**
- **长文连续分段语义记忆，开箱即用**：随包内置量化中文语义模型（**BGE-small-zh-v1.5 INT8**），全程离线运行。按 384 token 窗口 / 48 token 重叠连续覆盖长文首中尾，混合检索按记录去重并直接定位命中段落摘要；查看便签时安静折叠相关记录，首页提供轻量「脉络」主题时间线。
- **独立加密私密空间**：采用 **Argon2id + AES-256-GCM** 信封加密（独立口令 + 高熵恢复密钥 + 可验证口令重生成恢复密钥）。支持加密草稿（按新建与记录 ID 独立隔离）、加密图片附件与私密回收站。切离私密页**立即卸载前端 DOM 并清空恢复密钥/明文**，后端会话在空闲超时（1 / 3 / 10 分钟，默认 3 分钟）或手动锁定/收边/隐藏托盘/系统锁屏/退出时立即清零。
- **可控开放给外部 Agent（本地 MCP v2）**：默认完全关闭，以标准 stdio JSON-RPC 2.0 接入 Claude Desktop / Cursor / Codex / T3 Code 等工具。采用极简两档全局开关（**允许读取 / 允许写入**）、客户端四项完整管理（**取消 / 恢复 / 修改含可选轮换令牌 / 删除**）以及 **跨进程内容修订自动刷新**（外部写入后桌面自动更新，纯读取不刷新列表）。

---

## 快速开始

### 下载便携版（推荐）

1. 前往 [Releases](../../releases) 下载最新 `StellaJot-v*-Windows-x64.zip`（发布前请核对同页 `SHA256SUMS.txt`）。
2. 解压到个人可写目录（例如 `D:\Apps\StellaJot\`），保持目录内的 `stellajot.exe`、`ocr/` 与 `memory-pack/` 在同一级。
3. 双击 `stellajot.exe` 即可开始使用——**无需安装、无需注册、无需联网下载模型**。

> **升级方式**：从系统托盘完全退出旧版本，用新压缩包覆盖 `stellajot.exe`、`ocr/`、`memory-pack/` 与 `version.json`，**保留原有 `data/` 目录**即可自动无损迁移至最新数据结构（Schema v11）。

### 常用快捷键与顺手操作

| 操作 | 方式 |
|---|---|
| 唤起 / 隐藏快捷浮窗 | 全局 `Alt + Space`（若与其他软件冲突，可在托盘菜单点击「快捷输入」） |
| 统一保存 / 换行 | 所有正文框统一 `Enter` 保存，`Ctrl + Enter` 或 `Shift + Enter` 换行，`Esc` 收起保留草稿（中文输入法选词回车不误触发） |
| 截图提取文字（OCR） | 点击输入框旁的「截图」按钮直接框选（也可选择本地图片）；`//`、`/.`、`/。` 按普通文本保留 |
| 查看与标注截图 | **双击**任意便签封面图或附件缩略图打开独立大窗（滚轮缩放，双击切换 `适应 / 1:1`，支持画图与遮挡标注，`Esc` 关闭） |
| 新建 / 查看私密便签 | 点击输入框右侧锁图标直接进入主面板「私密」新建页（原普通草稿留在普通区），或点击顶部「私密」选项卡 |
| 导出今日 Markdown | 主面板点击「导出」（写入 `data/exports/`） |
| 导出全部 Markdown | 设置 → 数据 → 导出纯 Markdown（合并生成单个 `星便签.md` + 同级 `attachments/`） |
| 靠边隐藏 | 点击主面板右上角「收起」，屏幕右侧留下随主题配色的半透明窄条；按住可上下拖动位置 |

---

## 隐私与数据主权

- **100% 本地优先**：所有便签、待办、截图、OCR 文字与语义向量仅存于本机 `data/` 目录（`STELLAJOT_DATA_DIR` 可自定义路径）。无账号体系、无云同步、无遥测、无内置云端模型请求。
- **彻底隔离的隐私边界**：
  - **私密空间**（无论锁定还是解锁）、草稿、回收站、系统设置、「仅本地」记录与「不可搜索」记录及其附件/派生数据**永不**对普通列表、搜索索引、公开导出或任何外部 MCP 工具开放。
  - 截图添加马赛克或实色遮挡后，原始 OCR 立即停止向 MCP 暴露。
- **单文件 ZIP 备份与换机恢复**：
  - 每日首次修改自动生成单文件 ZIP 备份（`星便签备份-YYYYMMDD-HHMMSS.zip`，保留最近 7 份，兼容恢复旧版目录备份），换机或整库恢复前校验完整性并保留可回退快照。
  - **重要说明**：备份 ZIP 中的**普通资料未额外加密**；**私密空间内容与私密附件保持独立强加密**，恢复历史备份时仍需使用该份备份生成时有效的口令或恢复密钥解锁。
- **本地 MCP 安全边界**：
  - 默认全部关闭，开启「允许读取」后再按需开启「允许写入」（关闭读取同步停写，重开读取不自动恢复写入）。
  - 令牌仅存 SHA-256 哈希，创建或轮换时明文仅展示一次；支持随时 **取消授权（可恢复）、恢复授权、修改权限/名称/轮换令牌、删除授权（不可恢复，保留审计名称）**。
  - 已连接的 stdio 客户端在读取返回前与写入事务提交前（`BEGIN IMMEDIATE`）均实时复核最新授权状态与令牌哈希，撤权立即生效。

---

## 本地 MCP 接入（可选）

打开「设置 → 接入」，按需开启「允许读取」或「允许写入」并创建客户端授权后，界面会展示一次性明文令牌与可直接复制的 JSON 配置片段（便携版优先使用 `stellajot.exe --mcp`；以下仅展示占位令牌）：

```json
{
  "mcpServers": {
    "stellajot": {
      "command": "D:\\Apps\\StellaJot\\stellajot.exe",
      "args": ["--mcp"],
      "env": {
        "STELLAJOT_MCP_TOKEN": "<在此填入创建时显示的一次性令牌>"
      }
    }
  }
}
```

- **只读工具（9 个）**：`search_notes`（词法 + 分段语义混合检索）、`get_notes`、`get_note`、`get_related_records`、`get_tasks`、`list_topics`、`export_day_markdown`、`get_today_briefing`、`get_topic_dossier`（16 KiB 分批游标）
- **授权内直接写入工具（10 个）**：`create_note`、`update_note`、`delete_note`、`create_task`、`update_task`、`complete_task`、`reopen_task`、`delete_task`、`delete_attachment`、`update_attachment_ocr`（支持 `today` / `yesterday` / `tomorrow` / `+Nd` / `-Nd` 相对日期；写入后桌面主进程通过内部内容修订号自动刷新可见视图，纯读取不触发列表重载）

---

## 从源码构建（开发者）

<details>
<summary>展开环境要求、构建步骤、版本规则、测试门禁与架构目录</summary>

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

### 全量门禁、视觉截图验收与打包

```powershell
# 运行 5 项全量门禁（.NET OCR 78 测 + 前端构建与 Vitest + Rust 零警告与单测 + IPC 契约一致性 + 模型校验）
powershell -ExecutionPolicy Bypass -File scripts\verify-all.ps1

# 生成隔离合成数据下的真实渲染验收截图（输出至 tmp/ui-verify/）
node scripts/capture-ui.mjs

# 打包 Windows x64 便携版（开发构建为 <base>-dev.<shortsha>；正式发布使用严格 vX.Y.Z 标签）
powershell -ExecutionPolicy Bypass -File scripts\package-portable.ps1
```

### 技术栈与核心目录

| 层级 | 技术 |
|---|---|
| 桌面壳与界面 | Tauri 2 + React 19 + TypeScript + Vite 6 |
| 原生核心 | Rust + `rusqlite`（SQLite WAL / FTS5 trigram / Online Backup）+ `ort`（ONNX Runtime）+ `argon2` / `aes-gcm` |
| 离线 OCR | .NET 10 自包含子进程 + RapidOcrNet + PP-OCRv6 Tiny |
| 本地语义记忆 | BGE-small-zh-v1.5 INT8（384 token 连续分段 + 512 维向量混合检索 + 本地主题聚类） |

```text
StellaJot/
├─ src/                     React 桌面窗口与组件（MainDock / QuickBar / NoteCard / ImageViewer / PrivateVaultPanel / Drafts / Trash / SettingsDrawer）
├─ src-tauri/               Tauri 2 与 Rust 核心（storage / schedule / ocr / memory / mcp / vault / window）
├─ ocr-worker/              .NET 10 离线 OCR 子进程与模型清单
├─ scripts/                 资源准备、全量门禁、截图验收（capture-ui.mjs）与便携版打包脚本
└─ docs/                    产品指南、各版本设计/评审记录与实景截图
```

</details>

---

## 文档与开源协议

- [产品设计与开发指南](./docs/StellaJot-product-design.md)
- [v0.2.1 体验精修与统一视图设计稿](./docs/StellaJot-v0.2.1-design.md)
- [更新日志](./CHANGELOG.md)
- 本项目基于 [MIT License](./LICENSE) 开源。欢迎提交 Issue 或 Pull Request！
