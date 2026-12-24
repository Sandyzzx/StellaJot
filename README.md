<div align="center">

# ✨ 星便签 StellaJot

**随手记下，适时想起。**

一款 **完全离线、按日程流转、开箱即用** 的极简 Windows 桌面便签。

[![Platform](https://img.shields.io/badge/Windows-10%2F11%20x64-261F43?style=flat-square)](#快速开始)
[![Local First](https://img.shields.io/badge/100%25-本地离线-183D39?style=flat-square)](#隐私与备份)
[![MCP](https://img.shields.io/badge/MCP-按需接入%20AI%20助手-5954CF?style=flat-square)](./docs/MCP.md)
[![License](https://img.shields.io/badge/License-MIT-6C757D?style=flat-square)](./LICENSE)

<br />

<table>
  <tr>
    <td align="center" valign="top">
      <img src="./docs/screenshots/home-schedule.png" width="210" alt="首页日程与长便签折叠" /><br />
      <sub><b>日程主页</b> · 随手记与长文折叠</sub>
    </td>
    <td align="center" valign="top">
      <img src="./docs/screenshots/topics-view.png" width="210" alt="本地主题脉络" /><br />
      <sub><b>主题脉络</b> · 自动串联相关记忆</sub>
    </td>
    <td align="center" valign="top">
      <img src="./docs/screenshots/private-vault.png" width="210" alt="独立加密私密空间" /><br />
      <sub><b>私密空间</b> · 独立口令加密存放</sub>
    </td>
  </tr>
  <tr>
    <td colspan="3" align="center">
      <img src="./docs/screenshots/image-editor.png" width="640" alt="截图放大查看、文字标注、马赛克遮挡与橡皮擦" /><br />
      <sub><b>截图放大与随手标注</b> · 矩形、箭头、画笔、文字、马赛克、遮挡与橡皮擦（保留原图随时可还原）</sub>
    </td>
  </tr>
</table>

</div>

---

## 它适合什么场景？

工作时，你常常只想随手记下一句话、截一张聊天或文档图、定一个下午的提醒——不想新建文件、不想起标题、不想整理文件夹，也不想把日常琐事上传到云端。

**星便签（StellaJot）** 为此而做：

- **随时唤出，用完就收**：右侧贴边常驻，点一下收成一条半透明窄边不挡屏幕；全局 `Alt + Space` 随时呼出快捷浮窗，记完回车就走，切去别的应用会自动帮你保存草稿并悄悄收起。
- **按日程自然流转**：7 天周历直觉切换；普通便签与待办进度分开统计，不再让随手记变成未完成焦虑。支持分别开关「未完成待办带到今天（默认开）」与「未完成便签带到今天（默认关）」。
- **长便签轻松读，大窗接力写**：长内容在侧栏自动优雅折叠，原地展开不遮挡，也可以随时弹出独立大窗继续写，切来切去不丢字。
- **离线截图识字与随手标注**：开箱自带离线文字识别，截图文字自动可搜索；双击任意截图直接放大查看并编辑（矩形、箭头、画笔、文字、马赛克、实色遮挡与橡皮擦），打码后的敏感截图绝不会向外泄露原始识别文字。
- **离线懂语义的个人记忆**：内置本地中文语义模型，不用联网、不用下载额外组件。换一种说法也能找回以前的便签和截图，查看便签时静静回捞相关旧记录，并自动聚合成「脉络」时间线。
- **独立的加密私密空间**：敏感想法、重要记录可放进独立口令保护的私密空间（带恢复密钥、加密图片附件与独立回收站）。切离页面立即清屏隐藏，锁屏、收边或离开片刻自动上锁。
- **单文件备份与一键便携更新**：数据全部保存在本机文件夹里，支持单文件 ZIP 备份与整库导出 Markdown；需要升级时可在「设置 → 数据」里一键检查并更新，全程不碰你的个人数据。

---

## 快速开始

### 1. 下载即用（Windows 10 / 11 x64 便携版）

1. 前往 [Releases](../../releases) 下载最新 `StellaJot-v*-Windows-x64.zip`。
2. 解压到个人可写目录（例如 `D:\Apps\StellaJot\`），保持压缩包内的目录结构完整。
3. 双击 `stellajot.exe` 直接使用——**免安装、免注册、免联网配置**。

> **如何升级**：打开「设置 → 数据 → 检查更新」可直接完成应用内更新（带数字签名校验，仅更新程序或按需全量更新）；也可从托盘退出旧版后，覆盖新包里的程序文件并**保留原有 `data/` 目录**。

### 2. 顺手操作一览

| 想做什么 | 怎么做 |
| --- | --- |
| 随时速记 | 按 `Alt + Space` 呼出快捷浮窗（或右键托盘点「新建便签」） |
| 保存与换行 | `Enter` 保存，`Shift + Enter` 或 `Ctrl + Enter` 换行，`Esc` 收起并保留草稿 |
| 截图并提取文字 | 点击工具栏「截图」按钮（或右键托盘点「截图」），框选后自动识别文字 |
| 放大与标注截图 | **双击**任意便签截图打开大窗，滚轮缩放，底部直接画框、加字、打码或擦除 |
| 记录私密内容 | 点击输入框旁的锁图标，或切换顶部「私密」标签 |
| 导出 Markdown | 首页点「导出」生成当日记录；「设置 → 数据」可整库导出为单个 Markdown 文件 |
| 贴边隐藏 | 点击右上角收起按钮，屏幕右侧留下半透明窄条，按住可上下拖动位置 |

---

## 隐私与备份

- **100% 本地优先**：你的所有便签、待办、截图与记忆索引都只存在本机 `data/` 目录中。没有账号体系、没有云同步、没有数据上报，默认也不会主动联网（自动检查更新默认关闭，由你决定是否开启）。
- **严格的隐私隔离**：私密空间、未发送草稿、回收站以及已打码遮挡的截图原始识别文字，绝不会混入普通搜索、公开导出或任何外部工具读取范围。
- **随时可带走**：每天首次修改自动生成单文件 ZIP 备份（默认保留最近 7 份），也可以随时整库导出为纯 Markdown 文本和原始图片。

---

## 连接你的 AI 助手（MCP，可选）

星便签本身不内置云端聊天，但支持通过 **本地 MCP** 按需把普通便签安全地接给 **Claude Desktop、Cursor、Codex、T3 Code** 等外部 AI 助手——默认完全关闭，读写权限分开控制，可随时暂停、修改或撤销授权，私密空间与草稿永不开放。

👉 查看完整的配置步骤、客户端管理与工具列表：**[本地 MCP 接入指南](./docs/MCP.md)**

---

## 从源码构建（开发者）

<details>
<summary>展开查看环境要求、构建命令与目录结构</summary>

### 环境要求（Windows 10 / 11 x64）

- **Rust** 1.88+（MSVC 工具链）
- **Node.js** 20+ 与 **pnpm** 10
- **.NET SDK** 10（离线 OCR 子进程）
- **WebView2 Runtime**（Windows 11 默认内置）

### 本地开发与测试

```powershell
# 1. 安装前端依赖
pnpm.cmd install --frozen-lockfile

# 2. 构建离线 OCR 资源
dotnet publish ocr-worker/src/StellaJot.OcrWorker/StellaJot.OcrWorker.csproj -c Release -r win-x64 --self-contained true -o ocr-worker/publish/win-x64
powershell -ExecutionPolicy Bypass -File scripts\prepare-release-ocr.ps1

# 3. 准备本地语义模型（自动校验哈希）
powershell -ExecutionPolicy Bypass -File scripts\prepare-release-memory.ps1

# 4. 启动开发态桌面应用
pnpm.cmd run tauri dev
```

```powershell
# 运行全量自动化验证（.NET + 前端 + Rust + 契约 + 模型校验）
powershell -ExecutionPolicy Bypass -File scripts\verify-all.ps1

# 生成真实渲染视觉验收截图（输出至 tmp/ui-verify/）
node scripts/capture-ui.mjs

# 打包 Windows x64 便携版（完整包 + 增量主程序包）
powershell -ExecutionPolicy Bypass -File scripts\package-portable.ps1
```

### 目录概览

```text
StellaJot/
├─ src/            React + TypeScript 桌面界面
├─ src-tauri/      Tauri 2 与 Rust 本地核心（存储、日程、记忆检索、私密空间、MCP、自动更新）
├─ ocr-worker/     .NET 10 离线截图文字识别子进程
├─ scripts/        资源准备、全量验证、视觉截图与便携打包脚本
└─ docs/           使用文档、MCP 接入指南、设计文档与截图
```

</details>

---

## 相关文档与协议

- [本地 MCP 接入指南](./docs/MCP.md)
- [产品设计指南](./docs/StellaJot-product-design.md)
- [更新日志](./CHANGELOG.md)
- 本项目基于 [MIT License](./LICENSE) 开源，欢迎提 Issue 或 Pull Request。
