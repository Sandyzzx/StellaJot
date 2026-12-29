# 星便签（StellaJot）隐私政策 / Privacy Policy

生效日期 / Effective Date: 2026-12-29  
开发者 / Developer: Sandyzzx (<https://github.com/Sandyzzx/StellaJot>)

---

## 中文说明（本地优先 · 零数据上传）

星便签（StellaJot）是一款严格 **本地优先（Local-First）** 的桌面与移动便签应用。我们尊重并保护您的隐私：

1. **所有内容仅保存在您的设备本地**  
   您的普通便签、长文笔记、待办日程、截图附件、本地音频录音、OCR 识别文本、语义向量索引以及 AES-256-GCM 加密私密空间，**全部存储在您本机的本地数据目录中**。星便签不设有中心化云端服务器，不会将您的任何笔记内容、图片、录音、使用行为或设备标识上传至开发者或任何第三方。

2. **麦克风与本地音频权限（`microphone`）**  
   当您主动点击「语音输入」时，应用仅在本地采集麦克风音频，并通过本机离线语音模型（SenseVoice-Small INT8 或系统本地语音引擎）在设备端完成转写。音频数据与转写结果不会发送至任何远程服务器。

3. **联网行为说明**  
   - **Microsoft Store（MSIX）版本**：应用内自更新器已禁用，版本更新由 Microsoft Store 统一管理。除您主动触发「打开外部链接」或手动在设置中下载开源离线模型包（用户显式操作）外，应用不主动发起后台联网请求。
   - **便携版（GitHub / AtomGit）**：仅在您主动点击「检查更新」或开启「启动时安静检查更新」时，向公开仓库拉取经 Ed25519 签名的版本清单，绝不附带任何用户数据或设备指纹。
   - **鸿蒙单机版（HarmonyOS）**：未申请 `ohos.permission.INTERNET` 网络权限，在操作系统层面保证完全离线运行。

4. **本地 MCP 外部 AI 助手接入（默认关闭）**  
   仅当您在「设置 → 高级 → 连接 AI 助手（MCP）」中显式开启并创建客户端授权令牌后，本机授权的 AI 客户端方可按您配置的权限范围访问普通可见记录。私密空间、草稿、回收站始终严格隔离不可访问。

5. **联系我们**  
   如对隐私政策有任何疑问，请通过 GitHub Issues 联系开发者：<https://github.com/Sandyzzx/StellaJot/issues>

---

## English Summary (Local-First · Zero Telemetry)

StellaJot is a strictly **local-first** desktop and mobile note-taking application.

1. **Local-Only Storage**: All notes, schedules, screenshots, audio recordings, offline OCR/ASR transcripts, local semantic embeddings, and AES-256-GCM encrypted private vault records are stored exclusively on your device. StellaJot collects **zero** telemetry, analytics, crash dumps, or personal data, and operates no cloud backend.
2. **Microphone Access**: Microphone capture is activated only upon explicit user action ("Voice Input"). Audio is processed entirely on-device using local offline models and is never transmitted over the network.
3. **Network Activity**: The Microsoft Store (MSIX) build disables in-app self-updates (updates are managed by Microsoft Store) and makes no background network requests. Optional offline model downloads or opening external links occur strictly upon explicit user action.
4. **Local MCP Integration (Opt-In, Disabled by Default)**: External local AI clients can only access explicitly authorized non-private records after the user enables MCP and issues a local token in Settings. Encrypted private vault records, drafts, and trash are never exposed.
5. **Contact**: For privacy inquiries, open an issue at <https://github.com/Sandyzzx/StellaJot/issues>.
