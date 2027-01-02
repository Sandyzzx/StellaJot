<div align="center">

<img src="./src-tauri/icons/128x128.png" width="76" height="76" alt="StellaJot Icon" />

# 星便签（StellaJot）

**随手记录，连接智能。**

一款免费开源、轻量的本地优先桌面便签，为日常记录而生，为 AI 协作而设计。

> [!IMPORTANT]
> 当前 `msstore` 分支是 **Microsoft Store（MSIX）发行分支**：应用内自更新已按商店规则禁用，版本更新由 Microsoft Store 自动管理，数据写入 `LocalState` 沙盒目录。GitHub / AtomGit 便携发行分支为 `main`。

<sub>简体中文 · [English](./README.en.md)</sub>

<br />

[![Release](https://img.shields.io/github/v/release/Sandyzzx/StellaJot?style=flat-square&color=5B55D6&label=Latest)](https://github.com/Sandyzzx/StellaJot/releases/latest)
[![Platform](https://img.shields.io/badge/Windows-10%2F11%20x64-261F43?style=flat-square)](#快速开始)
[![Local First](https://img.shields.io/badge/100%25-完全本地离线-0F766E?style=flat-square)](#隐私安全与数据主权)
[![Stack](https://img.shields.io/badge/Tauri%202-Rust%20%2B%20React-334155?style=flat-square)](#从源码构建)
[![MCP](https://img.shields.io/badge/MCP-按需接入%20AI%20助手-6D28D9?style=flat-square)](./docs/MCP.md)
[![License](https://img.shields.io/badge/License-MIT-64748B?style=flat-square)](./LICENSE)

<br />

[下载使用](#快速开始) &nbsp;·&nbsp; [界面预览](#界面预览) &nbsp;·&nbsp; [核心能力](#核心能力) &nbsp;·&nbsp; [隐私与安全](#隐私安全与数据主权) &nbsp;·&nbsp; [连接 AI 助手 (MCP)](#连接你的-ai-助手mcp可选) &nbsp;·&nbsp; [更新日志](./CHANGELOG.md)

</div>

---

## 界面预览

<div align="center">

<table>
  <tr>
    <td align="center" valign="top" width="33%">
      <img src="./docs/screenshots/showcase-home-porcelain.png" width="230" alt="星便签日程主页 · 白瓷默认主题" /><br />
      <sub><b>日程主页 · 白瓷</b><br />周历打点、提醒进度与 5 行优雅折叠</sub>
    </td>
    <td align="center" valign="top" width="33%">
      <img src="./docs/screenshots/showcase-reminders-dusk.png" width="230" alt="星便签提醒中心 · 暮紫主题" /><br />
      <sub><b>提醒中心 · 暮紫</b><br />自然语言建提醒、重复规则与多档推迟</sub>
    </td>
    <td align="center" valign="top" width="33%">
      <img src="./docs/screenshots/showcase-private-vault.png" width="230" alt="独立加密私密空间 · 白瓷主题" /><br />
      <sub><b>独立加密私密空间</b><br />加密缩略图、双击标注与离区清屏</sub>
    </td>
  </tr>
</table>

</div>

---

## 核心能力

工作时，你常常只想随手记下一句话、截一张图、定一个提醒——不想建文件、不想起标题、不想整理文件夹，也不想把日常琐事上传云端。

<table>
  <tr>
    <td valign="top" width="50%">
      <h4>贴边常驻，随呼随走</h4>
      贴合屏幕边缘常驻，点一下收成半透明窄条不挡视野；支持全局 <code>Alt + Space</code>（可自定义录制）随时呼出快捷浮窗，记完回车就走，离开应用自动保存草稿并悄悄收边。
    </td>
    <td valign="top" width="50%">
      <h4>按日程流转，支持重复提醒</h4>
      7 天周历有记录打点、月历一键跳转、「近 7 天」集中总览；支持每天 / 工作日 / 每周 / 每月重复提醒，普通便签与待办分开统计，跨日顺延开关各自独立。
    </td>
  </tr>
  <tr>
    <td valign="top" width="50%">
      <h4>离线截图识字与随手标注</h4>
      随包内置离线 OCR（PP-OCRv6 Tiny），截图文字自动可搜索；双击任意普通或私密截图即可放大查看、标注、打码与擦除，打码后不可逆阻断原始识别文字外发。
    </td>
    <td valign="top" width="50%">
      <h4>便签与笔记融合，离线懂语义</h4>
      日常随手记归「便签」，沉淀知识归「笔记」（<code>全部笔记 / # 标签 / ✦ 脉络</code>）；内置中文语义模型（BGE-small-zh-v1.5 INT8）自动回捞关联碎片，支持双向来源关联、标签批量管理与手动拖拽排序。
    </td>
  </tr>
  <tr>
    <td valign="top" width="50%">
      <h4>真正隔离的加密私密空间</h4>
      Argon2id + AES-256-GCM 独立加密正文与图片附件，支持恢复密钥、加密截图双击放大标注与独立回收站；快捷浮窗支持 X25519 公钥锁定态免解锁直接写入，查看与检索严格要求解锁。
    </td>
    <td valign="top" width="50%">
      <h4>轻量常驻，一键便携更新</h4>
      窗口按需创建、OCR 与语义模型空闲 90 秒彻底释放内存；单文件 ZIP 备份与整库 Markdown 导出可自选保存目录，支持 GitHub Releases 应用内 Ed25519 验签更新，永不触碰个人数据。
    </td>
  </tr>
  <tr>
    <td valign="top" width="50%">
      <h4>离线语音输入与录音转文字</h4>
      内置 SenseVoice-Small INT8 + sherpa-onnx，支持最长 120 分钟流式录音与 128 MiB 本地音频导入，可同时录制麦克风与系统声音，全程本机转写不上传。
    </td>
    <td valign="top" width="50%">
      <h4>提醒中心与宽窗工作台</h4>
      统一提醒中心支持自然语言建提醒、重复规则、10 分钟后快捷推迟与强提醒常驻；主面板可一键展开 1280 px 宽窗（左侧 62 px 导航轨 + 双栏工作台），默认白瓷主题。
    </td>
  </tr>
  <tr>
    <td valign="top" width="50%">
      <h4>截图与查看细节</h4>
      截图默认隐藏星便签自身窗口（可在设置关闭），完成后自动恢复；原图查看支持复制图片与拖拽调整大小，OCR 识别文字随弹窗高度自适应滚动。
    </td>
    <td valign="top" width="50%">
      <h4>克制的桌面交互</h4>
      贴边收成窄条、全局热键呼出快捷浮窗、锁定态免解锁加密写入私密空间；离开自动保存草稿，界面支持简体中文 / English 即时切换，全程无账号、无遥测、无云端依赖。
    </td>
  </tr>
</table>

---

## 快速开始

### 1. 下载即用（Windows 10 / 11 x64 便携版）

1. 前往 **[GitHub Releases](https://github.com/Sandyzzx/StellaJot/releases/latest)** 下载最新 `StellaJot-v*-Windows-x64.zip`。
2. 解压到个人可写目录（例如 `D:\Apps\StellaJot\`），保持压缩包内的 `stellajot.exe`、`ocr/`、`memory-pack/` 与 `version.json` 结构完整。
3. 双击 `stellajot.exe` 直接运行——**免安装、免注册、免联网配置**。

> [!TIP]
> **无损升级**：打开「设置 → 数据 → 检查更新」即可完成带 Ed25519 数字签名校验的应用内更新；也可先从托盘完全退出旧版，覆盖新包程序文件并**保留原有 `data/` 目录**。

> [!NOTE]
> **国内镜像**：如果访问 GitHub 较慢，可从 **[AtomGit 国内镜像](https://atomgit.com/Sandyzzx/StellaJot/releases)** 下载同一版本安装包与签名更新清单。

> [!NOTE]
> **Microsoft Store MSIX**：商店合规 `StellaJot-v*-Windows-x64.msix`、Partner Center 上传用 `*.msixupload` 与独立校验和由独立的 `msstore` 分支构建；`main` 分支 Release 仅面向 GitHub / AtomGit 便携版发行。

### 2. 常用顺手操作

| 想做什么 | 操作方式 |
| --- | --- |
| 随时速记 | 按 `Alt + Space` 呼出快捷浮窗（可在设置中自定义快捷键，或右键托盘「新建便签」） |
| 保存 / 换行 / 收起 | `Enter` 保存，`Shift + Enter` 或 `Ctrl + Enter` 换行，`Esc` 收起并保留草稿 |
| 清单与网址 | 行首输入 `[] ` 自动转为可勾选清单；网址支持 `Ctrl + 单击` 或右键菜单打开/复制 |
| 截图识字与标注 | 工具栏「截图」或托盘「截图」框选识别；**双击**任意便签或私密截图放大与编辑标注 |
| 免解锁写入私密 | `Alt + Space` 快捷浮窗点亮锁图标，直接加密写入私密空间（查看/编辑需在「私密」页解锁） |
| 标签与整理笔记 | 输入 `#标签 + 空格` 自动转为结构化标签；在「笔记 → # 标签」中可管理重命名/批量删标签或勾选多条便签一键整理为正式笔记 |
| 手动拖拽排序 | 悬停未完成便签或正式笔记左侧即可拖拽调整顺序（支持单步撤销） |
| 置顶极简便利贴 | 便签 `⋯` 菜单弹出独立窗口，可切换置顶极简贴纸或 640 px 居中长文笔记态 |
| 截图与查看 | 截图默认隐藏星便签窗口（可在设置中关闭）；原图查看支持复制图片、拖拽调整大小与 OCR 文字滚动阅读 |
| 导出与备份 | 首页「导出今日」导出当日 Markdown；「设置 → 数据」支持整库导出与单文件 ZIP 备份，点击后弹出文件夹选择框 |

---

## 隐私、安全与数据主权

> [!NOTE]
> **100% 本地优先，零云端依赖**：所有便签、待办、截图与索引均保存在本机 `data/` 目录，无账号、无遥测、无云同步；应用内自动检查更新默认关闭，由你主动决定是否联网。

- **端到端隔离的私密空间**：私密正文、草稿、加密图片与回收站独立存储，绝不进入普通搜索、OCR、语义向量、公开导出或任何 MCP 接口；切离即清 DOM，收边 / 隐藏 / 锁屏 / 退出 / 空闲超时立即清零内存密钥并销毁加密预览窗。
- **锁定态安全写入**：快捷浮窗使用仅存公钥的 X25519 + SHA-256 + AES-256-GCM 匿名封印机制写入私密空间，不解锁会话、不暴露任何已有私密记录。
- **随时可带走的数据**：支持每日自动单文件 ZIP 备份（含加密密文完整性校验，跨机可无损恢复）与纯 Markdown + 原图整库导出。

---

## 连接你的 AI 助手（MCP，可选）

星便签本身不内置云端聊天，但提供标准 **本地 MCP** 服务，可按需把普通便签安全地接入 **Claude Desktop、Cursor、Codex、T3 Code** 等本地 AI 助手：

- **默认完全关闭**，读取与写入权限两档独立控制；
- 支持客户端独立授权、修改权限、轮换令牌与即时撤权；
- **私密空间、未发送草稿、回收站与已遮挡截图原始 OCR 永不对 MCP 开放**。

👉 完整配置步骤、客户端管理与工具列表：**[本地 MCP 接入指南](./docs/MCP.md)**

---

## 从源码构建

<details>
<summary>展开查看环境要求、构建命令与项目结构（开发者）</summary>

### 环境要求（Windows 10 / 11 x64）

- **Rust** 1.88+（MSVC 工具链）
- **Node.js** 20+ 与 **pnpm** 10
- **.NET SDK** 10（离线 OCR 子进程）
- **WebView2 Runtime**（Windows 11 默认内置）

### 本地开发与验收

```powershell
# 1. 安装前端依赖
pnpm.cmd install --frozen-lockfile

# 2. 发布离线 OCR 子进程并校验模型
dotnet publish ocr-worker/src/StellaJot.OcrWorker/StellaJot.OcrWorker.csproj -c Release -r win-x64 --self-contained true -o ocr-worker/publish/win-x64
powershell -ExecutionPolicy Bypass -File scripts\prepare-release-ocr.ps1

# 3. 准备并校验本地语义模型
powershell -ExecutionPolicy Bypass -File scripts\prepare-release-memory.ps1

# 4. 启动开发态桌面应用
pnpm.cmd run tauri dev
```

```powershell
# 全量 5 道门禁校验（.NET + 前端 + Rust 0 警告 + IPC 契约 + 基线与模型完整性）
powershell -ExecutionPolicy Bypass -File scripts\verify-all.ps1

# 生成真实渲染视觉验收截图（输出至 tmp/ui-verify/）
node scripts/capture-ui.mjs

# 打包 Windows x64 便携版（完整包 + 增量主程序包）
powershell -ExecutionPolicy Bypass -File scripts\package-portable.ps1
```

### 目录结构

```text
StellaJot/
├─ crates/
│  └─ stellajot-core/   跨平台纯 Rust 领域核心（SQLite Schema、私密空间、日程、语义检索、MCP、ZIP 备份）
├─ src/                 React 19 + TypeScript 前端界面（Windows / HarmonyOS 共用）
├─ src-tauri/           Windows Tauri 2 桌面壳（窗口、托盘、截屏、快捷键、自更新与 IPC 桥接）
├─ ocr-worker/          .NET 10 离线截图文字识别子进程（Windows）
├─ ohos-app/            HarmonyOS NEXT 原生壳实验工程（ArkTS + ArkWeb + N-API）
├─ scripts/             资源准备、全量门禁、视觉验收截图与便携打包脚本
└─ docs/                文档索引（docs/README.md）、MCP 指南、产品与设计文档
```

</details>

---

## 相关文档与开源协议

- [文档总览](./docs/README.md) · [本地 MCP 接入指南](./docs/MCP.md) · [产品设计指南](./docs/StellaJot-product-design.md) · [隐私说明](./PRIVACY.md) · [更新日志](./CHANGELOG.md)
- 本项目基于 [MIT License](./LICENSE) 开源，欢迎提交 Issue 或 Pull Request；如果星便签对你有帮助，也欢迎点一个 Star ⭐。

<div align="center">

<br />

<sub>Made with care by <a href="https://github.com/Sandyzzx"><b>Sandyzzx</b></a> · <i>For my Stella</i></sub>

</div>
