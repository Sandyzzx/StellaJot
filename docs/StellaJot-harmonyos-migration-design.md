# 星便签 StellaJot · 鸿蒙（HarmonyOS NEXT / 鸿蒙电脑）迁移技术方案

> **版本基线**：StellaJot `v0.3.0`（`8e2137d`，Schema v12，171 条 IPC 命令，约 3.67 万行 Rust + React 19 前端）  
> **目标平台**：HarmonyOS NEXT（API 12+ / 5.0+），覆盖 **鸿蒙电脑（PC / 2in1）** 与 **鸿蒙手机 / 平板**（ARM64 `arm64-v8a` 主目标）  
> **核心原则**：最大化复用纯 Rust 领域核与现有 UI 资产；保留 **100% 本地离线** 与 **Windows ↔ 鸿蒙跨端单文件 ZIP 备份字节级互通**；严格遵守鸿蒙 Stage 模型、沙箱与 AppGallery 审核红线。

---

## 1. 现状可移植性审计（基于 `v0.3.0`）

对当前仓库进行全量依赖与平台耦合扫描，StellaJot `v0.3.0` 的跨平台基础非常理想：

### 1.1 前端层（`src/`）—— 99.5% 已与 Tauri 解耦
- 全仓仅 **3 个文件**直接导入 `@tauri-apps/*`：
  - `src/ipc/client.ts`（`invoke`、`listen`，且已内置 `setRuntimeApi` / `setEventSubscriber` 抽象入口）
  - `src/windows/ImageViewer.tsx`（仅 `getCurrentWindow().destroy()`）
  - `src/windows/NoteCard.tsx`（仅 `getCurrentWindow()`）
- 全部业务组件、Bento 柔雾云母样式、星夜/暮紫四套主题、7 天周历与月历、重复提醒选择器、私密空间面板、双层截图标注 Canvas 均为纯 React 19 + CSS + Web 标准 API。
- 现有 `320×780` 与 `440×780` 窄栏双尺寸验收体系天然匹配鸿蒙手机竖屏、折叠屏单半屏与鸿蒙 PC 侧边多窗。

### 1.2 后端层（`src-tauri/src/`，~36,700 行）—— ~70% 为纯跨平台 Rust 核心
| 类别 | 模块与规模 | 平台耦合度 | 迁移策略 |
| --- | --- | --- | --- |
| **纯领域核心（~24,500 行）** | `storage/*`（~11,000 行）、`vault/mod.rs`（2,355 行）、`schedule/*` + `scheduler.rs`（~3,250 行）、`memory/*`（~4,300 行）、`mcp/*`（~4,550 行） | 几乎零 Win32 依赖（仅 `memory/embedder.rs` 依赖 `ort` 动态库、`mcp/server.rs` 1 处条件编译） | 抽离为独立 crate `crates/stellajot-core`，直接交叉编译至 Rust Tier-2 目标 `aarch64-unknown-linux-ohos` |
| **Windows 专属壳层（~10,900 行）** | `window/mod.rs`（4,954 行）、`updater/mod.rs`（2,270 行）、`ocr/*`（1,150 行）、`capture.rs`（648 行）、`platform_win.rs`（389 行）、`credentials.rs`（345 行）、`autostart.rs`（318 行）、`sound.rs`（163 行） | 强绑定 Win32 API / WebView2 / 注册表 / WinHTTP / `.NET ocr-worker` | 鸿蒙侧由 ArkTS 原生 Kit 替代或按合规要求移除（如自研更新器、`.NET` OCR 子进程） |

---

## 2. 总体架构选型

### 2.1 三条路线对比与选型结论

| 方案 | 技术栈 | 代码复用率 | 优势 | 风险与代价 | 结论 |
| --- | --- | --- | --- | --- | --- |
| **方案 A（推荐）** | **共享 `stellajot-core`（Rust + `ohos-rs` N-API） + ArkTS 原生壳 + `ArkWeb` 离线承载现有 React 19 UI + 原生系统入口（卡片/实况窗/小艺意图/提醒/拍照/语音/OCR）** | **~85%** | 上手最快；171 条业务契约、加密格式、标注画布、暗色主题全部复用；离线本地包天然免疫弱网白屏审核问题；高频系统入口保持 100% 原生质感 | 需严谨实现 `WebSchemeHandler`、异步握手桥与大图片二进制流通道；Web 列表动效略逊纯 ArkUI | **首选（M0→M2 主力方案）** |
| **方案 B（远期演进）** | 共享 `stellajot-core`（`ohos-rs`） + 原生 ArkUI（ArkTS）渐进替换高频页 | ~55%–75% | 对齐《便单》等鸿蒙原生标杆的 120Hz 列表丝滑度与更低渲染内存 | 需维护部分双端视图；标注画布等复杂交互不宜过早重写 | **M3+ 渐进演进（仅替换今日流/新建等高频屏，内核零重写）** |
| **方案 C** | 魔改社区非官方 Tauri v2 OHOS 分支 | ~90% | 表面改动最少 | Tauri 上游无官方鸿蒙支持；Stage 模型生命周期、HAP 签名与 AppGallery 审核不可控 | **不采纳** |

### 2.2 跨平台统一目标架构

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                        前端 UI（React 19 + TypeScript）                      │
│   src/windows/* · src/components/* · src/styles/*（Windows / 鸿蒙共用一套）   │
│                                  │                                         │
│                      src/platform/bridge.ts（统一桥接层）                     │
└──────────────────┬───────────────────────────────────┬─────────────────────┘
                   │ Tauri IPC                         │ ArkWeb WebSchemeHandler
                   │                                   │ + 异步 Bridge (requestId)
┌──────────────────▼───────────────┐   ┌───────────────▼─────────────────────┐
│   Windows 桌面壳（src-tauri/）     │   │   HarmonyOS 原生壳（ohos-app/）      │
│ · Tauri 2 / WebView2 / 托盘收边   │   │ · Stage UIAbility / Window Kit      │
│ · Win32 截屏 / 快捷键 / 自更新     │   │ · Core Vision / Core Speech Kit     │
│ · .NET RapidOcrNet 子进程         │   │ · CameraPicker / DocumentScanner    │
│ · ort (onnxruntime.dll)          │   │ · reminderAgentManager / 实况窗     │
│                                  │   │ · FormKit 万能卡片 / Intents 小艺   │
│                                  │   │ · MindSpore Lite / 隐私防截屏窗     │
└──────────────────┬───────────────┘   └───────────────┬─────────────────────┘
                   │ 直接依赖                           │ ohos-rs (napi-ohos)
                   │                                   │ libstellajot_core.so
                   └───────────────┬───────────────────┘
                                   ▼
┌────────────────────────────────────────────────────────────────────────────┐
│               共享领域核：crates/stellajot-core（纯 Rust，零 OS 壳依赖）       │
│  · SQLite (rusqlite bundled, Schema v12, FTS5 trigram, WAL)                │
│  · 独立加密私密空间（Argon2id + AES-256-GCM + X25519 SJPS1 盲写）             │
│  · 日程解析 / 周历月历 / 重复提醒规则引擎 / 撤销栈 / 回收站                    │
│  · 混合检索 / 分段向量 / 主题聚类（通过 EmbedderBackend trait 解耦推理引擎）    │
│  · 单文件 ZIP 备份恢复（Windows ↔ 鸿蒙字节级完全互通） / Markdown 导出         │
│  · 本地 MCP 核心协议（鸿蒙 PC 可选开启）                                       │
└────────────────────────────────────────────────────────────────────────────┘
```

---

## 3. 仓库解耦与 Workspace 拆分设计（M0）

M0 阶段在当前仓库内完成**零功能破坏**的结构拆分，保证 Windows 端 5 道门禁（`scripts\verify-all.ps1`）始终 `ALL_GATES_PASSED`。

### 3.1 目标 Cargo Workspace 结构

```text
StellaJot/
├─ Cargo.toml                     # Cargo Workspace 根清单
├─ crates/
│  ├─ stellajot-core/             # 纯跨平台领域核（无 tauri、无 windows-sys）
│  │  ├─ Cargo.toml               # features: ["ort-backend", "mcp"]
│  │  └─ src/
│  │     ├─ lib.rs                # CoreContext（db / vault / memory / scheduler）
│  │     ├─ dispatch.rs           # 统一 JSON 命令分发器（供 N-API 零胶水复用）
│  │     ├─ ports.rs              # 平台端口 Trait（EventSink / OcrBackend / EmbedderBackend）
│  │     ├─ storage/              # 迁自 src-tauri/src/storage/
│  │     ├─ vault/                # 迁自 src-tauri/src/vault/
│  │     ├─ schedule/             # 迁自 src-tauri/src/schedule/
│  │     ├─ scheduler.rs          # 迁自 src-tauri/src/scheduler.rs
│  │     ├─ memory/               # 迁自 src-tauri/src/memory/
│  │     ├─ mcp/                  # 迁自 src-tauri/src/mcp/
│  │     ├─ error.rs / util.rs
│  └─ stellajot-ohos-napi/        # 鸿蒙 N-API 封装（ohos-rs / napi-ohos，产 libstellajot_core.so）
├─ src-tauri/                     # Windows 桌面壳（仅留 Tauri 命令壳、window、capture、updater、ocr、sound、autostart）
├─ src/                           # 共用 React 19 前端
│  └─ platform/bridge.ts          # 统一平台桥接 + 能力探测（capabilities）
└─ ohos-app/                      # DevEco Studio 鸿蒙工程（Stage 模型，M1 创建）
```

### 3.2 关键 Trait 端口抽象（`crates/stellajot-core/src/ports.rs`）

1. **`CoreEventSink`**：替代直接调用 `tauri::AppHandle::emit`，用于向宿主推送领域事件（`vault:locked`、`vault:changed`、`vault:attachment-changed`、`ocr:done`、`reminder:changed`、`external:db-changed`）。
2. **`EmbedderBackend`**：从 `memory/embedder.rs` 抽离文本向量编码接口：
   - Windows 实现：`OrtEmbedder`（位于 `#[cfg(feature = "ort-backend")]`，沿用 `ort` + `onnxruntime.dll`）；
   - HarmonyOS 实现：`MindSporeEmbedder`（调用 MindSpore Lite C NDK 加载 `bge-small-zh-v1.5.ms`，或先以 `NoopEmbedder` 降级至纯 FTS5 trigram）。
3. **`OcrSink` / 外部 OCR 队列协议**：
   - 将附件入队（`queued`）与写回（`apply_ocr_result`）保留在 `stellajot-core`；
   - Windows 由后台线程驱动 `.NET ocr-worker` 消费；
   - HarmonyOS 在 `CoreEventSink` 发出 `ocr:queued` 后，由 ArkTS 侧拉取待识别附件文件路径，调用系统 **Core Vision Kit** 离线识别并回写 `apply_ocr_result`。
4. **统一 JSON 命令分发器（`dispatch.rs`）**：
   - 将约 112 条纯领域命令注册为 `dispatch(ctx, cmd: &str, args_json: &str) -> Result<String>`；
   - `stellajot-ohos-napi` 只需导出极少数 N-API 函数（`init(filesDir, cacheDir)`、`invokeAsync(cmd, argsJson)`、`subscribeEvents(cb)`、`readMediaBlob(kind, id, preferOriginal)`、`shutdown()`），避免手写和维护上百个 N-API 绑定。

### 3.3 前端平台桥接层（`src/platform/bridge.ts`）

将全仓仅存的 3 处 `@tauri-apps/*` 导入全部收敛至 `src/platform/bridge.ts`：

```ts
export interface PlatformCapabilities {
  platform: "windows" | "harmonyos-pc" | "harmonyos-mobile" | "web";
  supportsEdgeDock: boolean;        // Windows: true; OHOS: false
  supportsGlobalHotkey: boolean;    // Windows: true; OHOS PC: 视权限; 手机: false
  supportsMultiWindow: boolean;     // Windows / OHOS PC: true; 手机: false（改用页内全屏覆盖层）
  supportsInAppUpdater: boolean;    // Windows: true; OHOS: false（走 AppGallery）
  supportsAutostart: boolean;       // Windows: true; OHOS: false
  supportsMcp: boolean;             // Windows: true; OHOS PC: 可选; 手机: false
  supportsScreenCapture: boolean;   // Windows: true; OHOS PC: screenshot.pick; 手机: false
  supportsCameraCapture: boolean;   // OHOS 手机/平板: CameraPicker + DocumentScanner
  supportsVoiceInput: boolean;      // OHOS: Core Speech Kit 离线转写 + 录音附件
  supportsWidgets: boolean;         // OHOS: FormExtensionAbility 万能卡片（1×1/2×2/2×4/4×4）
  supportsLiveWindow: boolean;      // OHOS: Live View Kit 实况窗（录音中/临近提醒）
  supportsXiaoyiIntents: boolean;   // OHOS: Intents Kit 小艺语音直达与私密盲写
  supportsPrivacyWindow: boolean;   // OHOS: true（系统防截屏）
}
```

- `ImageViewer.tsx` 与 `NoteCard.tsx` 不再直接调用 `getCurrentWindow().destroy()`，改为调用 `platformBridge.closeCurrentSurface()`（桌面多窗销毁窗口，移动端关闭全屏弹层）。
- 设置页（`SettingsDrawer.tsx`）根据 `capabilities` 自动隐藏 Windows 专属项（开机自启、边缘收边、应用内更新器、旧版凭据清理），展示鸿蒙专属项（如系统防截屏、生物识别快捷解锁、万能卡片说明）。

---

## 4. 171 条 IPC 命令全量映射矩阵

将 `v0.3.0` 现有 171 条 IPC 命令按归属拆分为 4 类：

| 分类 | 数量 | 代表命令 | 鸿蒙实现方式 |
| --- | ---: | --- | --- |
| **A. Rust Core 直通** | ~112 | 便签/待办/重复提醒 CRUD、`query_today_view`、`list_marked_days`、`parse_time`、草稿、附件元数据与标注落盘、全文/混合检索、关联与主题脉络、撤销、回收站、ZIP 备份/校验/恢复、Markdown 导出、私密空间全部 20+ 命令（含 `vault_quick_create_note`）、MCP 状态与工具 | 通过 `stellajot-ohos-napi` 的 `invokeAsync(cmd, argsJson)` 直通 `stellajot-core`，**零重复逻辑** |
| **B. ArkTS 原生替代** | ~26 + 新增移动端能力 | 原有：`trigger_ocr` / `run_ocr_jobs` / `ocr_scratch` / `ocr_health`、`capture_region`、`copy_image_to_clipboard`、`pick_backup_path`、`open_in_explorer`、`open_external_url`、`play_reminder_sound`、`open_attachment_preview_window`、`vault_open_image_preview`、`open_note_window`、`reminder_*`<br>新增移动端：`capture_photo` / `scan_document`、`voice_start` / `voice_stop` / `voice_play`、`widget_sync_all`、`live_window_start` / `live_window_update` / `live_window_stop`、`intent_handle_capture` | 由 ArkTS 调用对应鸿蒙 Kit（Core Vision Kit、`CameraPicker`、`DocumentScanner`、`Core Speech Kit`、`AudioCapturer`/`AVPlayer`、`@ohos.screenshot.pick`、`pasteboard`、`DocumentViewPicker`、`Want`、`reminderAgentManager`、`FormKit`、`Live View Kit`、`Intents Kit`、`Window Kit`） |
| **C. 平台差异适配** | ~18 | `toggle_quick_bar` / `hide_quick_bar` / `resize_quick_bar`、`save_window_state` / `set_window_always_on_top`、`get_shortcut_status` / `set_quick_bar_shortcut`、`dock_*`（可见态与聚焦保护） | 鸿蒙 PC 通过 `SubWindow` / 自由多窗与 `inputConsumer`（优雅降级）实现；手机/平板映射为页内视图、全屏 Sheet 与桌面万能卡片 |
| **D. Windows 专属（OHOS 静态兜底）** | ~15 | `updater_*`（5 条）、`get_autostart_status` / `set_autostart`、`dock_move_handle` / `reset_dock_*`、`quick_bar_transform_start`、`get_legacy_credential_status` / `clear_legacy_credentials` | 鸿蒙桥接层返回无害默认值或 `UNSUPPORTED_ON_PLATFORM`，前端依据 `capabilities` 隐藏对应设置入口 |

---

## 5. ArkWeb 离线承载与防踩坑通信协议

综合一线鸿蒙混合开发踩坑经验，ArkWeb 桥接层必须内置以下 5 项硬性设计：

### 5.1 离线资源加载（`WebSchemeHandler`，消除白屏与 CORS）
- Vite 构建产物（`dist/`，需配置 `base: "./"`）打包进 `ohos-app/entry/src/main/resources/rawfile/webapp/`。
- ArkTS 使用 API 12+ **`WebSchemeHandler`** 拦截虚拟来源 `https://stellajot.local/`，从 `resourceManager.getRawFileContentSync` 读取静态文件并按扩展名设置严格 `Content-Type`（`.html` / `.js` / `.css` / `.svg` / `.png` / `.woff2`），未知路径回退 `index.html`。
- 应用全程 **0 网络请求**即可启动，彻底满足 AppGallery 无网/弱网审核要求。

### 5.2 双向握手 + `requestId` 异步通信协议
为彻底避免首屏注入丢包、重复注册 OOM 与并发串响应：
1. **双向握手**：`Web` 挂载前通过 `WebMessagePort`（优先）或 `registerJavaScriptProxy` 注入 `window.__STELLAJOT_OHOS__`；前端初始化完成后发送 `{ type: "bridge:ready" }`，原生确认就绪后才开始派发首屏业务请求（握手前请求进入内存队列缓冲）。
2. **唯一请求号**：每条异步调用携带递增 `requestId`（`{ requestId, cmd, args }`），ArkTS / Rust 异步完成后按同一 `requestId` 回传 `{ requestId, ok, data, error }`，彻底杜绝并发乱序串响应。
3. **成对生命周期清理**：`UIAbility` / 页面销毁时必须成对调用 `deleteJavaScriptRegister` 并释放 `WebMessagePort`，防止页面重建导致内存泄漏。
4. **切后台即停轮询**：ArkTS 监听 `onBackground` / `onForeground`，通知前端暂停非必要定时刷新；若私密空间已解锁，切后台/锁屏直接触发 Rust `vault.lock()` 并广播 `vault:locked` 清屏。

### 5.3 大图片与加密图片零 Base64 阻塞通道
- 避免将 1600px / 4K 原图反复 Base64 编码穿越 JS Proxy。
- 复用 `WebSchemeHandler` 拦截 `https://stellajot.local/__media/<scope>/<id>?token=<ephemeral_token>&orig=<0|1>`：
  - 普通图片：由 Rust `stellajot-core` 直接读取文件字节流返回 `ArrayBuffer`；
  - 私密图片：仅在解锁态签发绑定当前 `session_token` 的短时随机令牌，由 Rust 在内存解密后直接回传字节流；**锁定瞬间令牌立即作废**，响应头强制 `Cache-Control: no-store`，禁止 ArkWeb 落盘缓存任何私密明文图片。

---

## 6. 鸿蒙原生子系统集成设计

### 6.1 离线 OCR：Core Vision Kit 替代 `.NET ocr-worker`
- **收益**：直接省去 `.NET 10` 自包含运行时与 4 个 PP-OCRv6 ONNX 模型（安装包立减 ~35 MB，消除 110 MiB 子进程内存与跨进程管道开销）。
- **链路**：
  1. 普通附件落盘后，`stellajot-core` 将 `ocr_status` 置为 `queued` 并触发事件；
  2. ArkTS 消费队列，通过 `@kit.ImageKit` 解码为 `PixelMap`，调用 `@kit.CoreVisionKit` 的 `textRecognition.recognizeText(visionInfo)` 纯离线提取文字；
  3. ArkTS 将识别结果调用 `stellajot-core` 的 `apply_ocr_result(attachmentId, version, rawText)` 写回 SQLite 并更新 FTS5 与语义索引队列；
  4. **隐私铁律不变**：私密空间附件、已打码遮挡（`ocr_external_blocked`）截图的外发拦截语义与 Windows 端完全一致。

### 6.2 本地语义记忆：BGE-small-zh-v1.5 + MindSpore Lite
- **模型转换**：将现有 `BGE-small-zh-v1.5` INT8 ONNX 通过 MindSpore Lite 转换工具离线转为 `.ms` 格式（FP16 / INT8），随包或按需内置，保留现有 WordPiece 分词（`memory/tokenizer.rs`）、384-token 滑动分段（`memory/chunking.rs`）与混合排序/聚类逻辑。
- **推理与回收**：通过 MindSpore Lite C NDK（`NNRT` 委派麒麟 NPU / CPU）在 `EmbedderBackend` 中执行推理；沿用 `v0.3.0` 的 **90 秒空闲卸载策略**释放模型句柄。
- **分级交付**：M1 可先启用纯 FTS5 trigram 关键词检索零依赖上线，M2 接入 MindSpore Lite 补齐语义检索与主题脉络。

### 6.3 定时与重复提醒：`reminderAgentManager`
- 放弃桌面端每 5 秒轮询的后台常驻线程。
- 每次新增/修改/完成/跳过/延迟带提醒的待办或重复日程后，由 `stellajot-core` 的 `schedule/repeat.rs` 计算最近待触发的提醒时刻，ArkTS 侧同步调用 **`@kit.BackgroundTasksKit` 的 `reminderAgentManager.publishReminder`** 登记系统代理提醒（需要 `ohos.permission.PUBLISH_AGENT_REMINDER`），取消/完成时同步 `cancelReminder`。
- 即使应用进程被系统回收，系统代理仍准点弹出提醒通知并带回跳参数（`wantAgent`）精准定位到对应待办。

### 6.4 独立加密私密空间与安全增强
- **密码学 100% 兼容 Windows**：沿用 `vault/mod.rs` 的 Argon2id（`m=19456 KiB, t=2, p=1`）+ AES-256-GCM + X25519 盲写封印（`SJPS1`），无平台锁死。
- **系统级防截屏**：进入私密页或打开私密图片标注时，ArkTS 调用 `windowClass.setWindowPrivacyMode(true)`（声明 `ohos.permission.PRIVACY_WINDOW`，无权限时降级提示但不崩溃），离开私密页立即恢复 `false`。
- **生命周期自动锁定**：监听 `UIAbility` `onBackground`、系统锁屏事件及空闲超时（1 / 3 / 10 分钟），立即调用 `vault.lock()` 清零内存中 `Zeroizing<[u8; 32]>` 并广播 `vault:locked` 清屏。
- **可选生物识别快捷解锁（M2+）**：通过 `User Authentication Kit` + `HUKS` 仅做本机快捷解封口令封装，**绝不改变磁盘 DEK 封装格式**，确保跨机恢复仍只依赖独立口令或恢复密钥。

### 6.5 手机端与系统级核心体验（拍照扫文档 · 语音录音转文字 · 万能卡片 · 实况窗 · 小艺意图）

手机端没有桌面边缘常驻条与 `Alt + Space` 物理快捷键，**拍照、语音（含录音转文字）、桌面万能卡片、实况窗与小艺意图**是决定鸿蒙端「随手记下、适时想起」体验上限的五大原生入口，全部采用 100% 纯原生 ArkTS/ArkUI 一等公民实现：

#### A. 免权限拍照与文档扫描（`CameraPicker` + `DocumentScanner`）
- **常规随手拍（零相机权限）**：调用 `@ohos.multimedia.cameraPicker`（`cameraPicker.pick`），**无需申请 `ohos.permission.CAMERA`**，系统托管对焦与确认界面，拍完返回 URI 后立即拷贝进应用沙箱并自动走 Core Vision Kit 离线 OCR，大幅提升隐私合规与 AppGallery 过审率。
- **纸质文档 / 发票 / 白板扫描**：集成 `@kit.VisionKit` 的 **`DocumentScanner`** 控件，开箱自带自动切边、透视矫正、去阴影与文字对比度增强，输出高清图片附件并无缝衔接离线 OCR 与标注画布。
- **私密拍照安全边界**：在私密空间或免解锁私密盲写态下拍照时，显式传入应用沙箱私有临时路径作为 `saveUri`（**禁止写入系统公共相册**）；拍摄返回后由 `stellajot-core` 立即以 `SJPV1` / `SJPS1` 加密落盘至 `private_attachments/<uuid>.enc` 并删除临时明文，绝不触发 OCR。

#### B. 语音速记、保留录音与离线录音转文字（`Core Speech Kit` + `AudioCapturer`）
采用「**实时流式转文字 + 可选保留原声附件**」双模式，兼顾速记效率与会议/灵感回放：
- **模式 1 · 随手语音速记（边说边上屏）**：
  - 权限：按需动态申请 `ohos.permission.MICROPHONE`（拒绝时优雅降级为纯文字输入，不阻断主流程）。
  - 采集与识别：使用 `AudioCapturer` 采集 16 kHz PCM 音频流，实时送入 **`@kit.CoreSpeechKit`（`speechRecognizer`，优先端侧离线模式 `online: 0`）**，支持短语音（≤60 秒速记）与长语音（会议/备忘）两种模式，识别结果流式写入输入框，停顿即成文并自动触发本地时间解析（如“明天下午三点提醒我交报告”）。
- **模式 2 · 保留录音附件 + 离线转写（可回放、可搜索）**：
  - **Schema v13 跨端兼容扩展**：在 `stellajot-core` 统一扩展 `attachments`（与 `private_attachments` 元数据），新增 `media_kind = 'image' | 'audio'`、`duration_ms` 与转写字段（复用既有 `ocr_raw` / `ocr_edited` 校对与 FTS5/语义检索链路，或独立 `transcript_raw` / `transcript_edited`）；
  - 采集 PCM 同步编码为紧凑 `m4a`（AAC）落盘至 `attachments/<uuid>.m4a`，同时将 PCM 流送入 `speechRecognizer` 离线转写；
  - 卡片内直接呈现紧凑音频波形/时长播放条（通过 `AVPlayer` 或 `__media` 二进制流播放）+ 折叠转写文本，支持展开校对、插入正文与全文/语义检索；
  - **跨端兼容**：Windows 端同步升级 Schema v13 后，导入鸿蒙单文件 ZIP 备份即可原生回放录音并检索转写文字。
- **私密语音铁律**：私密模式下的语音转写**严格限定纯端侧离线引擎（`online: 0`）**，音频原件以 AES-256-GCM / X25519 加密落盘，绝不上传云端、绝不进普通检索或 MCP；若设备端侧离线语音模型不可用，仅加密保存原声并明确提示，**严禁静默降级到在线云端识别**。
- **调试注意**：端侧 NPU 离线语音能力不支持模拟器，必须在 ARM64 真机上完成识别准确率、长语音内存与打断恢复（来电/切后台）测试。

#### C. 桌面万能卡片体系（`FormExtensionAbility`）
桌面万能卡片是手机端的「贴边常驻 + 快捷浮窗」，设计 **4 种尺寸的纯原生 ArkTS 卡片**，围绕「看一眼就做完，尽量不打开 App」原则打造：
1. **1×1 极速单点卡**：紧凑占一格图标位，支持用户二选一配置为「一键语音/文字速记」或「🔒 一键私密盲写」，适合桌面空间紧凑的高频用户。
2. **2×2 极速记录卡**：顶部显示今日待办进度环（如 `1/3`），下方 4 个大热区直达入口——**写一句** / **语音转文字** / **拍照扫文档** / **🔒 私密盲写**（通过 `postCardAction({ action: 'router', params: { launchAction } })` 秒开对应输入态）。
3. **2×4 今日待办交互卡**：展示今日与已过期前 3–4 条待办及提醒时刻，支持**在桌面直接勾选完成**——点击勾选框通过 `postCardAction({ action: 'call' | 'message' })` 携带唯一 `operationId` 唤醒后台调用 `stellajot-core` 的 `complete_item`（500 ms 防连点 + Rust 侧 `operationId` 幂等防重放），落盘后立即 `formProvider.updateForm(formId, ...)` 刷新卡片。
4. **4×4 日程与速记综合卡**（适配大屏手机、折叠屏与平板）：上方直接勾选待办 + 预览最近 1 条普通便签，底部常驻「写一句 / 语音 / 拍照 / 🔒 私密」快捷条。
- **卡片工程性能约束（吸收鸿蒙原生标杆经验）**：
  - **扁平布局 + 局部状态**：卡片内优先使用 `RelativeContainer` 与轻量 SVG 图标控制视图层级，绑定 `@LocalStorageProp` 做到勾选/计数局部刷新，杜绝整卡重绘闪烁；
  - **纯事件驱动刷新**：严禁在卡片中依赖高频定时刷新（规避鸿蒙电量与刷新配额限制）；仅在用户桌面交互、主应用写库变更、提醒触发及每日 04:00 跨日整理时，统一遍历持久化 `formId` 触发 `formProvider.updateForm`。
- **卡片隐私与生命周期铁律**：
  - **零私密泄露**：任何桌面卡片**绝不展示**私密便签正文、条数、缩略图或语音摘要，仅提供一个「🔒 私密盲写」写入入口；
  - **持久化防回收**：卡片进程随时会被系统回收，所有 `formId` 与展示快照必须落盘，严禁仅存内存。

#### D. 实况窗（Live View Kit）—— 后台录音态与临近提醒胶囊
借鉴鸿蒙原生效率应用把进行中状态挂到状态栏/锁屏胶囊的做法，星便签不做番茄钟，但用 **Live View Kit** 承接两类强时效场景：
1. **长语音录音转写中**：用户切到其他应用边看资料边口述备忘时，状态栏/锁屏实况窗实时显示录音计时与「停止并保存」快捷操作，避免切走忘记正在录音。
2. **临近到点关键提醒**：距到期前 5 分钟（或已触发未处理）的高优先待办可挂起实况窗卡片，锁屏/状态栏一键点选「完成」或「延迟 15 分钟」，回写 `stellajot-core` 并同步刷新桌面卡片。
- **实况窗隐私铁律**：私密模式录音时，实况窗与锁屏胶囊**强制只展示脱敏固定文案**（如 `星便签 · 加密录音中 00:42`），绝不展示转写文本、标题或摘要；私密便签本身不产生实况窗提醒。

#### E. 小艺意图接入（Intents Kit）—— 零点击语音直达与私密盲写
通过鸿蒙 **Intents Kit** 声明标准与自定义快捷意图，把星便签接入小艺语音与系统建议：
- **自然语言速记意图（`CreateNoteIntent`）**：用户直接对小艺说「用星便签记一条明天下午三点交周报」，后台拉起意图扩展，直接交由 `stellajot-core` 完成本地中文时间解析（`parse_time`）、写入 SQLite、登记 `reminderAgentManager` 并刷新桌面卡片。
- **免解锁私密盲写意图（`QuickPrivateCaptureIntent`）**：用户对小艺说「用星便签私密记录……」，后台直接调用 `v0.3.0` 已落地的 **X25519 封印盲写命令（`vault_quick_create_note`）**，全程无需解锁私密空间即可密文落盘，只向小艺返回固定脱敏回执（`已加密存入私密空间`）。
- **隐私红线**：绝不向小艺开放任何读取/检索私密空间的意图接口；若用户仅需纯离线隐私保护，可关闭小艺意图授权，改用本地 `Core Speech Kit`（`online: 0`）或 1×1 桌面盲写卡。

### 6.6 跨端数据互通与系统换机迁移
- **单文件 ZIP 备份互通**：使用 `DocumentViewPicker` 导入/导出 `星便签备份-YYYYMMDD-HHMMSS.zip`，与 Windows 端（Schema v12/v13）完全互认，含普通便签、重复待办、图片标注、语音附件与私密密文（零明文清单）。
- **系统级数据迁移**：实现 `BackupExtensionAbility`，支持华为云备份与鸿蒙设备换机无缝克隆。

### 6.7 鸿蒙竞品对标与纯 ArkUI 渐进替换边界（以《便单》为例）

参考鸿蒙原生效率标杆 **《便单》（Biandan）**（纯 ArkTS/ArkUI Stage 重写、6 种交互卡片、实况窗、小艺自然语言、`continueAbility` 流转、华为云同步与鸿蒙 PC 原生多栏适配），明确星便签的**差异化定位**与 **ArkWeb → 纯 ArkUI 分层边界**：

#### A. 产品差异化矩阵（不做第二个 GTD，强化本地优先与隐私壁垒）
| 维度 | 《便单》（Biandan） | 星便签（StellaJot）差异化壁垒 |
| --- | --- | --- |
| **生态与数据主权** | 强绑定华为账号与华为云空间，跨 Windows / 非华为生态较弱 | **100% 本地优先、零账号零云依赖**；Windows ↔ 鸿蒙单文件 ZIP 备份字节级互通 |
| **核心心智** | 结构化 GTD / 四象限 / 番茄钟（重任务规划） | **极简日程碎片流 + 截图离线 OCR/双层标注 + 本地 BGE 语义记忆**（重随手记、好找回） |
| **隐私安全** | 常规应用锁与云端同步 | **Argon2id + AES-256-GCM + X25519 免解锁盲写** + 鸿蒙防截屏窗口，形成强安全壁垒 |
| **开放能力** | 封闭于华为生态 | 桌面端/鸿蒙 PC 可选本地 **MCP 接入**，数据完全归用户掌控 |

#### B. ArkWeb vs 纯 ArkUI 渐进替换边界（避免全量重写，把原生体验用在刀刃上）
因为 100% 业务规则、SQLite、检索与加密都已下沉至共享 `crates/stellajot-core`，前端界面层可按**频率与性价比**做清晰分层，无需一次全量重写：

| 界面 / 能力分层 | M1–M2 承载方式 | M3+ 演进策略 | 原因 |
| --- | --- | --- | --- |
| **系统级高频入口**（1×1/2×2/2×4/4×4 万能卡片、实况窗、小艺意图、拍照/扫描、语音录写浮层、系统提醒） | **100% 纯原生 ArkTS / ArkUI** | 持续纯原生 | 决定用户每天 80% 瞬时触达的第一印象，且系统 Extension 必须原生 |
| **应用内高频核心屏**（今日便签流、底部/顶部快速新建栏、近 7 天列表） | 离线 `ArkWeb`（复用现有 React 19 UI 快速交付） | **按需渐进替换为纯 ArkUI**（`LazyForEach` + 120Hz 原生回弹） | 若真机实测列表跟手度或冷启动仍需向《便单》靠拢，可只替换这 2–3 个高频屏，Rust 核心与数据契约零改动 |
| **重交互 / 低频复杂页**（双层截图标注 Canvas、月历管理、设置抽屉、记忆脉络、回收站、私密空间管理） | 离线 `ArkWeb` | **长期保留复用** | 双层标注画布与 4 套主题 CSS 细节复杂度高，跨端复用收益远高于重写成本 |

---

## 7. Rust 交叉编译与鸿蒙工程构建细节

### 7.1 工具链与依赖配置
```bash
# 安装 Rust OHOS 目标（ARM64 为主，可选 x86_64 用于部分模拟器）
rustup target add aarch64-unknown-linux-ohos
```

- **N-API 绑定**：使用 `ohos-rs`（`napi-ohos` + `napi-derive-ohos` + `ohrs` CLI），自动编译 `libstellajot_core.so` 到 `ohos-app/entry/libs/arm64-v8a/` 并生成 `index.d.ts`。
- **`rusqlite(bundled)` 交叉编译**：在构建脚本中设置 `CC_aarch64_unknown_linux_ohos` / `AR_aarch64_unknown_linux_ohos` 与 `--sysroot` 指向 HarmonyOS NDK LLVM 工具链，确保内置 `sqlite3.c`（含 FTS5 trigram）干净编译。
- **线程与运行时约束**：不在 Rust 中开启大规格 Tokio 线程池（限制 1–2 个工作线程或直接使用 `napi-ohos` AsyncTask / `ohos-ffrt` 派发阻塞数据库与加解密任务，防止与系统 FFRT 调度冲突）。
- **日志与沙箱**：
  - 引入 `ohos_hilog_sys` 重定向错误/诊断日志到 `HiLog`（绝不记录明文正文、口令、恢复密钥与令牌）；
  - Rust 初始化必须接收 ArkTS 传入的 `context.filesDir` 与 `context.cacheDir`，严禁硬编码相对或绝对路径。
- **`.so` 体积裁剪**：沿用并强化 `[profile.release]`（`opt-level = "z"`、`lto = "thin"`、`codegen-units = 1`、`strip = true`、`panic = "abort"`）。

### 7.2 证书、调试与合规红线清单
- **真机与证书**：商用鸿蒙手机/平板/PC 调试必须使用 **HarmonyOS 正式开发者证书与 Profile**，不得混用 OpenHarmony 开源签名；尽早在 ARM64 真机（含 PC 与折叠屏）验证。
- **ACL 受限权限降级策略**：
  - `ohos.permission.FLOAT_VIEW`（全局悬浮窗）、`statusBarExtensionAbility`（状态栏托盘）、底层全局键盘钩子属于受限 ACL 权限；**核心可用流程禁止强依赖 ACL 权限**。
  - PC 端区域截屏优先使用免高阶权限的 `@ohos.screenshot.pick`；多实例下权限申请收口为全局单例，避免重复弹框。
- **AppGallery 审核自查**：
  - 彻底移除自更新下载替换逻辑；
  - 隐私政策首次启动规范弹窗，所有敏感权限（相册、相机、提醒、防截屏）按需触发并写清用途文案；
  - 断网环境下全功能可用、零白屏。

---

## 8. 分阶段实施路线图与验收门禁

| 阶段 | 核心交付物 | 预计工作量 | 验收门禁（Done 定义） |
| --- | --- | --- | --- |
| **M0：跨平台解耦（当前仓库）** | Cargo Workspace 拆分 `crates/stellajot-core`；抽离 `CoreEventSink` / `EmbedderBackend` / `dispatch.rs`；前端 `src/platform/bridge.ts` 收敛全部 3 处 Tauri 导入 | 2–3 天 | 1. Windows `scripts\verify-all.ps1` `ALL_GATES_PASSED`（0 警告、216 Rust + 235 前端 + 78 OCR 测试全绿）；<br>2. `cargo check -p stellajot-core --no-default-features` 零 Tauri / 零 Win32 依赖通过 |
| **M1：HarmonyOS MVP 真机跑通** | `crates/stellajot-ohos-napi` 编译 `arm64-v8a` `.so`；`ohos-app/` Stage 工程；`ArkWeb` + `WebSchemeHandler` + 双向握手异步桥 + `__media` 二进制图片流；`DocumentViewPicker` ZIP 备份互通 | 5–7 天 | 1. ARM64 真机离线冷启动无白屏；<br>2. 便签/待办/月历/近 7 天/重复提醒/截图标注/私密空间（含盲写）全链路可用；<br>3. Windows `v0.3.0` ZIP 备份导入鸿蒙无损恢复（含私密密文解锁可读） |
| **M2：鸿蒙原生核心体验（拍照 / 语音 / 卡片 / 实况窗 / 小艺 / 离线 AI）** | `CameraPicker` 免权限拍照 + `DocumentScanner` 文档扫描；`Core Vision Kit` 离线 OCR；`AudioCapturer` + `Core Speech Kit` 离线语音速记/录音附件（Schema v13）；**1×1 / 2×2 / 2×4 / 4×4 桌面万能卡片**（事件驱动刷新 + 桌面直接勾选待办 + 一键语音/拍照/私密盲写）；**Live View Kit 实况窗**（录音计时与临近提醒胶囊）；**Intents Kit 小艺意图**（语音速记 + 免解锁 X25519 私密盲写）；`reminderAgentManager` 后台代理提醒；MindSpore Lite BGE 语义检索；`setWindowPrivacyMode` 防截屏；`BackupExtensionAbility` | 9–13 天 | 1. 无相机权限完成拍照与文档扫描，断网完成 OCR 识别与检索；<br>2. 真机离线完成短/长语音转文字、录音回放、实况窗切后台控录与全文检索，私密语音绝不外发云端且实况窗完全脱敏；<br>3. 2×4 卡片桌面直接勾选待办、1×1/2×2 卡片与小艺意图直达普通速记/私密盲写，卡片与小艺回执零私密明文泄露；<br>4. 杀后台准点触发系统代理提醒，切后台/锁屏自动锁定私密空间并开启防截屏 |
| **M3：一多精修、纯 ArkUI 高频页评估与上架准备** | 鸿蒙 PC（自由多窗、多栏布局、`screenshot.pick`、键鼠悬停与右键菜单、可选本地 MCP）与手机/平板（沉浸状态栏、触控热区、系统分享接入）适配；按需启动高频屏（今日流/快速新建）纯 ArkUI 渐进替换评估；隐私合规与权限降级全检；AppGallery HAP/APP 打包 | 5–7 天 | 1. 鸿蒙 PC 与手机/折叠屏真机矩阵验收通过；<br>2. 拒绝全部可选权限后核心记录功能仍 100% 可用且零崩溃；<br>3. 通过 DevEco Profiler 内存/120Hz 帧率基线与 AppGallery 合规检查 |

---

## 9. 决策确认点（开工前需拍板）

1. **首发形态优先级**：M1/M2 先以 **鸿蒙电脑（PC）** 还是 **鸿蒙手机/平板** 为主验收真机？（两者共用同一套 `stellajot-core` 与 `ohos-app/`，仅影响首发交互与卡片/多窗优先级。）
2. **语义模型随包策略**：鸿蒙版 HAP 是否随包内置转换后的 BGE `.ms` 模型（约 23 MB，开箱即用），还是 M1 先发纯 FTS5 轻量包、M2 再接入 MindSpore Lite？
3. **立即行动项**：是否现在就在当前仓库启动 **M0（抽离 `crates/stellajot-core` 与 `src/platform/bridge.ts`）**？M0 不需要本机安装 DevEco Studio，且可在 Windows 现有门禁下完整验证。
