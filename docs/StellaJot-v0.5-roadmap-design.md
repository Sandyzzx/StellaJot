# 星便签 StellaJot · `v0.5.0` 架构与发布路线设计文档

> **版本定位**：`v0.5.0`（基于 `v0.4.0` Schema v16、179 条 IPC、`crates/stellajot-core` 跨平台核与 Windows / HarmonyOS 双端架构）  
> **四大目标**：
> 1. **AtomGit 国内更新镜像**（GitHub → AtomGit 全自动镜像 + Ed25519 验签 + 国内优先自动回退）；
> 2. **语音输入与本地录音转文字**（120 分钟长录音、128 MiB 音频专属上限、Windows `SenseVoice-Small INT8 + Silero VAD` 离线引擎、鸿蒙 `CoreSpeechKit` 离线引擎、零 OOM 流式管线）；
> 3. **Windows MSIX 打包与上架 Microsoft Store**（商店合规零自更新、`LocalState` 沙箱、`StartupTask`、`AppExecutionAlias` 保留 MCP）；
> 4. **鸿蒙折叠屏版（`deviceTypes: ["phone"]`）开发与上架华为应用市场**（零 `INTERNET` 权限纯离线免备案、折叠态内外双屏响应式、v0.4/v0.5 N-API 全量对齐）。
>
> **基线红线**：严格不修改 3 份 SHA-256 锁定基线文档；私密空间绝对离线加密、不进入搜索/BGE/MCP、锁定即停止采集并清屏销毁。

---

## 一、独立架构复审（开工前堵死的 6 个工程隐患）

在正式编码前，针对四条主线逐一完成对抗式复审，确认以下 6 项硬约束纳入架构底线：

1. **禁止大音频走 Base64 JSON IPC（防 OOM）**：128 MiB 音频转 Base64 会膨胀至 ~171 MiB 字符串，经 WebView2 JSON 序列化反序列化瞬时峰值可达 600–800 MiB。**对策**：音频导入与录音落盘一律采用路径流式接口（`add_attachment_from_path`），分块 64 KiB 边读边算 SHA-256；前端回放采用本地流式媒资通道（支持 HTTP `Range` 拖动），严禁拼接 `data:audio/...;base64`。
2. **120 分钟长录音必须压缩流式写盘**：16 kHz / 16-bit 单声道未压缩 WAV 录满 120 分钟高达 230.4 MiB（超出 128 MiB 上限）。**对策**：Windows 侧与鸿蒙侧均采用边录边编码流式写盘至 `<data_dir>/.voice-tmp/`——主格式为 **AAC `.m4a`（48 kbps，120 分钟 ≈ 43 MiB）** 或 **Opus `.ogg`（32 kbps，120 分钟 ≈ 29 MiB）**，异常中断可恢复草稿；不把整段 PCM 攒在内存里。
3. **MSIX Store Policy 10.2.1 严禁运行时下载可执行 DLL**：微软商店允许按需下载**纯数据模型文件**（`.onnx`、`tokens.txt`），但禁止运行后从网络下载 `.dll`/`.exe` 动态加载。**对策**：`sherpa-onnx` 原生推理运行库随主包静态/内置分发（约 2–3 MB 压缩增量），仅将 ~230 MB 的 `SenseVoice-Small INT8` + `Silero VAD` 纯模型数据文件作为按需增强包下载至 `<data_dir>/voice-pack/`。
4. **MSIX Store Policy 10.2.7 严禁商店版内置自更新，且不能破坏 IPC 三方一致门禁**：商店版通过 Win32 `GetCurrentPackageFullName` 或编译特性 `msix-store` 自动识别为打包态，保持 179+ IPC 命令签名完整注册以维持三方一致门禁，但 `supportsInAppUpdater` 返回 `false`、前端隐藏更新卡片、后端对更新指令返回清晰只读提示。
5. **AtomGit 匿名直链可达性校验**：AtomGit 网页端附件链接有时受前端跳转/鉴权影响，同步工作流必须在生成并签名 `latest-cn.json` 后执行**无 Cookie 匿名 HTTP `HEAD/GET` 探活**；客户端默认 `updater.source = "auto"`（国内源优先，超时或不可达静默回退 GitHub 官方源），确保任一镜像异常均不影响更新可用性。
6. **鸿蒙首版精准声明 `deviceTypes: ["phone"]` + 零 `INTERNET` 权限**：基于仅持有鸿蒙折叠屏真机（无平板/鸿蒙 PC）的客观条件，首版收敛至 `"phone"`（华为官方覆盖直板手机 + 全系折叠屏内外双屏），避免未实测平板/PC 被拒审；同时保持零 `ohos.permission.INTERNET` 声明，在 AGC 按「单机 APP」提审免工信部 APP 备案。

---

## 二、Phase 1 · AtomGit 国内更新镜像与多源更新器

### 2.1 更新源策略（`updater.source`）
在现有 [src-tauri/src/updater/mod.rs](file:///D:/StellaJot/src-tauri/src/updater/mod.rs) 基础上新增持久化设置键 `updater.source`，保留既有 `updater.mirror_prefix` 兼容：

| 模式值 | 界面文案 | 检查与下载行为 |
| --- | --- | --- |
| `"auto"`（默认） | `自动（国内优先）` | 先请求 AtomGit 镜像 `latest-cn.json` + `latest-cn.json.sig`（连接/首字节快速超时）；任一失败自动回退 GitHub 官方 `latest.json` + `.sig` |
| `"atomgit"` | `AtomGit（国内高速）` | 仅走 AtomGit 国内镜像（适合纯国内网络环境） |
| `"github"` | `GitHub（官方源）` | 仅走 GitHub Releases 官方源 |
| `"custom"` | `自定义镜像前缀` | 沿用现有 `updater.mirror_prefix`（要求 `https://`，兼容历史自定义反代用户） |

> **安全不变式**：不论命中哪一来源，均强制通过内置公钥 `UPDATER_PUBLIC_KEY_HEX` 校验 `latest*.json.sig`（128 位小写 hex Ed25519 严验签），下载 ZIP 后二次核验字节数与 SHA-256；校验失败直接拒绝。

### 2.2 自动化双源镜像流水线
- 新增脚本 `scripts/sync-atomgit-release.mjs`（零外部依赖，纯 Node.js 22 内置 `fetch` + `crypto`）：
  1. 从 GitHub Releases API 拉取目标 Tag 的元数据与 5 个资产；
  2. 调用 AtomGit OpenAPI v5（`https://api.atomgit.com/api/v5/repos/{owner}/{repo}/releases`）创建或复用对应 Release 并上传 `StellaJot-vX.Y.Z-Windows-x64.zip`、`stellajot-core-vX.Y.Z-Windows-x64.zip`、`SHA256SUMS.txt`；
  3. 探测并提取 AtomGit 附件公开直链，调用 `generate-updater-manifest.mjs` 生成指向 AtomGit 附件的 `latest-cn.json` 与同私钥签出的 `latest-cn.json.sig`，同步写入 AtomGit Release 与 `updater-mirror` 分支（供稳定 `raw` 端点匿名直拉）；
  4. 执行匿名无鉴权探活校验（确认 `latest-cn.json` / `.sig` / 附件直链均可无登录下载且 Ed25519 验签为 `true`）。
- 新增工作流 `.github/workflows/sync-atomgit-release.yml`：监听 `release: [published]` 并支持 `workflow_dispatch` 手动补推任意历史 Tag。

---

## 三、Phase 2 · 语音输入与本地录音转文字（120 分钟 / 128 MiB）

### 3.1 统一业务规则与容量上限
| 维度 | 规范 |
| --- | --- |
| **图片附件上限** | 维持 **64 MiB**（`MAX_IMAGE_ATTACHMENT_BYTES`） |
| **音频附件上限** | 放宽至 **128 MiB**（`MAX_AUDIO_ATTACHMENT_BYTES`） |
| **语音速记模式** | 单次上限 **60 秒**（支持静音 3 秒自动结束），VAD 实时断句出字插入光标；默认仅插文字，支持一键勾选「同时保留原声」 |
| **长录音模式** | 单条上限 **120 分钟（7,200 秒）**，支持暂停/继续、实时音量波形与计时；边录边压缩流式落盘（`.m4a` 48 kbps，120 分钟 ≈ 43 MiB；无 AAC 编码器时自动降级 `.ogg`/`.wav` 并给出时长预估提示） |
| **本地音频导入格式** | **Windows**：`.wav`、`.m4a`、`.mp3`、`.aac`、`.flac`、`.ogg`、`.webm`、`.wma`（系统 Media Foundation 零体积主解码 + 纯 Rust `symphonia` 兜底 `.ogg/.webm`）<br>**鸿蒙**：`.m4a`、`.mp3`、`.wav`、`.aac`、`.flac`、`.ogg`、`.amr`（`@kit.MediaKit` 原生解码） |
| **转写文本与检索** | 与 OCR 共享 `ocr_status` / `ocr_text` 检索管线（音频在 UI 显示为「语音转写」），结果自动进入 FTS5 + BGE 语义检索，支持展开校对与一键「插入正文」 |
| **私密空间红线** | 私密录音强制纯离线引擎、绝不回退云端；音频分块 AES-256-GCM 加密落盘至 `private_attachments/<uuid>.enc`，锁定/锁屏/切后台立即终止录音并清零内存缓冲；转写文本永不进普通搜索/BGE/MCP |

### 3.2 流式存储与离线 ASR 架构（Windows）
1. **流式附件入库与回放**：
   - `crates/stellajot-core/src/storage/attachments.rs`：
     - 扩展识别 `.flac` / `.wma` / `.amr` 音频扩展名与 MIME；
     - 新增 `add_from_file_path(db, op_id, owner, path, duration_ms)` 流式校验大小（图片 ≤ 64 MiB，音频 ≤ 128 MiB）、分块计算 SHA-256 并落盘，彻底规避大音频 Base64 内存峰值；
     - `attachment_file_path` / 流式媒资读取接口供前端 `<audio>` 直接播放与拖动进度条。
2. **采集与转码模块（`src-tauri/src/voice/`）**：
   - 麦克风采集：`cpal` 16 kHz 单声道实时流 → 实时计算 RMS 电平推送前端波形事件 `voice:level` → 同步写盘至 `<data_dir>/.voice-tmp/<session>.m4a`（或 WAV）+ 喂给 Silero VAD 做语音活动切段；
   - 文件导入解码：Windows Media Foundation `IMFSourceReader`（兜底 `symphonia`）统一输出 `16 kHz / 16-bit / mono` PCM 临时流，供 ASR 队列消费后立即删除。
3. **离线识别引擎（SenseVoice-Small INT8 + Silero VAD）**：
   - **推理库随包内置**（满足 MSIX 商店 Policy 10.2.1，约 2–3 MB 压缩增量），**纯模型数据文件按需下载**至 `<data_dir>/voice-pack/sensevoice-small-int8/`（`model.int8.onnx` ~228 MB、`tokens.txt`、`silero_vad.onnx` ~2 MB、`pack_meta.json`）；
   - 下载源优先走 **AtomGit / ModelScope 国内直链**（备源 HuggingFace），支持离线导入目录、SHA-256 严格校验与一键卸载；
   - **空闲 90 秒自动卸载模型实例**释放内存，保持常驻轻量化。
4. **鸿蒙侧语音长录续接**：
   - 改造 [VoiceService.ets](file:///D:/StellaJot/ohos-app/entry/src/main/ets/services/VoiceService.ets)：将内存 `pcmChunks` 改为边录边流式写入沙箱临时文件（支持 120 分钟零内存膨胀），并在 `CoreSpeechKit` 单会话接近 9 分钟的停顿点自动无缝续接下一识别会话，保持连续出字。

---

## 四、Phase 3 · Windows MSIX 打包与 Microsoft Store 上架

### 4.1 商店态运行时自适应（`is_msix_packaged()`）
在 `src-tauri/src/platform_win.rs` 新增 Win32 `GetCurrentPackageFullName` 探测（叠加编译特性 `cfg(feature = "msix-store")`）：
- **数据目录**：MSIX 下强制使用 `app_local_data_dir()`（由系统自动映射至 `AppData\Local\Packages\<PFN>\LocalState`），绝不尝试在只读 `WindowsApps` 目录建 `data/`；
- **关闭应用内自更新**：`supportsInAppUpdater = false`，设置页自动隐藏「检查更新 / 自动更新 / 更新源」区块；后端更新命令返回只读提示（保留全部 IPC 签名以通过三方一致门禁）；
- **开机自启**：MSIX 下改用 `<uap5:StartupTask>` WinRT API，便携版维持现行 HKCU `Run` 注册表；
- **保留 MCP 命令行能力**：在 `AppxManifest.xml` 中注册 `<uap5:AppExecutionAlias Alias="stellajot.exe" />`，外部 Agent 可继续通过 `stellajot.exe --mcp` 接入。

### 4.2 打包与过审清单
- 新增 `packaging/msix/AppxManifest.xml.template`（声明 `rescap:runFullTrust`、`uap5:StartupTask`、`uap5:AppExecutionAlias`、`microphone` 设备能力与标准磁贴图标）；
- 扩展 `scripts/generate-icons.py` 补全 Store 所需 `44/50/71/150/310` px 透明底与缩放图标；
- 新增 `scripts/package-msix.ps1` 调用 Windows SDK `MakeAppx.exe` 生成 `.msix`（内嵌 `stellajot.exe`、`ocr/`、`memory-pack/`、`sherpa-onnx` 推理库），支持本地自签侧载与 **WACK（Windows App Certification Kit）** 验证；
- 仓库新增公开 `PRIVACY.md` 作为商店隐私政策页链接，并提供英文 `runFullTrust` 审核说明模板。

---

## 五、Phase 4 · 鸿蒙折叠屏版开发与华为应用市场上架

### 5.1 设备与合规策略
- [ohos-app/entry/src/main/module.json5](file:///D:/StellaJot/ohos-app/entry/src/main/module.json5)：首版 `deviceTypes` 收敛为 **`["phone"]`**（完整覆盖直板手机与折叠屏内外双屏），避免未实测平板/PC 遭审核退回；
- 维持 **零 `ohos.permission.INTERNET` 声明**，在华为 AGC 勾选 **「单机 APP」** 走免工信部 APP 备案通道；隐私政策采用 AGC 免费托管链接。

### 5.2 折叠屏专项适配与 v0.4/v0.5 对齐
1. **折叠态与安全区实时桥接**：
   - `EntryAbility.ets` / `Index.ets` 监听 `display.on('foldStatusChange')` 与 `windowSizeChange`，向 ArkWeb 推送 `ohos:viewport-changed`（含 `foldStatus: folded | expanded | half-folded`、`widthVp`、`heightVp`、`safeTop`、`safeBottom`）；
   - CSS 响应式细化：外屏（`≤ 420px`）沿用 320px 精细窄栏排版；展开态近方形大屏（`≥ 620px`）自动释放左列表右详情/长文双栏布局并避让中轴折痕区与底部手势条；悬停半折态保障输入区不跨折痕。
2. **核心与 UI 全量同步**：
   - 补齐 `crates/stellajot-core/src/dispatch.rs` 与 `crates/stellajot-ohos-napi` 的 v0.4.0–v0.5.0 命令集（笔记库、标签重命名/批量删除、双向来源关联、手动拖拽排序、128 MiB 流式音频与语音转写）；
   - 前端 `QuickBar` / `InlineNoteEditor` / `PrivateVaultModal` 接入拍照扫文档与语音输入/长录音按钮；
   - 运行 `scripts/build-ohos-hap.ps1` 重新产出对齐 `v0.5.0` 的 ARM64 `libstellajot_core.so` 与 `.hap`，在折叠屏真机逐项验收后经 AGC 正式签名打包 `.app` 提交审核。

---

## 六、分阶段验收门禁

| 阶段 | 代码与产物 | 验收门禁 |
| --- | --- | --- |
| **Phase 1** | AtomGit 多源更新器 + `sync-atomgit-release.mjs` + 设置页更新源 UI | `verify-all.ps1` 全绿（0 警告）+ 新增更新源回退/验签单测 + 设置页截图复核 |
| **Phase 2** | 128 MiB 流式音频 + 120 分钟录音 + SenseVoice/VAD 离线转文字 + 前端语音 UI | `verify-all.ps1` 全绿 + 大文件流式/私密加密录音/转写单测 + 语音录音态截图复核 |
| **Phase 3** | MSIX 沙箱适配 + `package-msix.ps1` + `PRIVACY.md` + 图标集 | `verify-all.ps1` 全绿 + 本地 `MakeAppx` 生成 `.msix` 并侧载验证无自更新入口 |
| **Phase 4** | 鸿蒙 `deviceTypes: ["phone"]` + 折叠态监听 + N-API 对齐 + `.hap` 重建 | `build-ohos-hap.ps1` 构建通过 + 折叠屏真机内外屏开合/拍照/语音/卡片/私密防截屏实测 |
