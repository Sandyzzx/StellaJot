# 星便签 StellaJot · HarmonyOS NEXT / 鸿蒙电脑客户端（`ohos-app/`）

本目录为标准 **HarmonyOS NEXT（API 12+ / 5.0+）Stage 模型**工程，与 Windows 桌面版共享同一套纯 Rust 领域核心（`crates/stellajot-core`）与离线 React 19 UI 资源，支持手机、折叠屏、平板与鸿蒙电脑（`2in1`）。

## 架构与已集成原生能力

- **共享 Rust 领域核心（`crates/stellajot-core` + `crates/stellajot-ohos-napi`）**
  - SQLite（Schema v13，含音频附件 `media_kind` / `duration_ms`）、FTS5 全文检索、重复提醒规则、Argon2id + AES-256-GCM + X25519 免解锁私密盲写、Windows ↔ 鸿蒙字节级互通单文件 ZIP 备份。
- **离线 ArkWeb 承载（`bridge/ArkWebBridge.ets` + `pages/Index.ets`）**
  - `WebSchemeHandler` 拦截 `https://stellajot.local/` 离线加载 `resources/rawfile/webapp/`（**0 网络请求启动**）；
  - `/__media/<scope>/<id>` 零 Base64 二进制流直出（私密图片绑定当前解锁会话令牌并强制 `Cache-Control: no-store`，切后台/锁定瞬间失效）；
  - `bridge:ready` ↔ `bridge:ack` 双向握手 + 递增 `requestId` 异步响应。
- **鸿蒙系统级原生扩展（`ets/services/` + `ets/widgets/`）**
  - **免权限拍照与文档扫描**：`CameraScanService.ets`（`@kit.CameraKit` `cameraPicker` 零相机权限 + 私密沙箱 `saveUri` 隔离不进公有相册）。
  - **端侧离线 OCR**：`OcrService.ets`（`@kit.CoreVisionKit` `textRecognition` 消费队列并回写 `stellajot-core`）。
  - **离线语音速记与录音转文字**：`VoiceService.ets`（`AudioCapturer` 16 kHz PCM + `@kit.CoreSpeechKit` `online: 0` 纯离线转写，私密录音严禁回退云端）。
  - **4 种尺寸桌面万能卡片**：`Widget1x1QuickCard`、`Widget2x2QuickCard`、`Widget2x4TodayCard`（桌面直接勾选待办，幂等 `operationId`）、`Widget4x4AgendaCard`（事件驱动刷新、零私密内容泄露）。
  - **实况窗（Live View Kit）**：`LiveWindowService.ets`（录音计时与临近提醒胶囊，私密录音强制脱敏）。
  - **小艺意图（Intents Kit）**：`IntentService.ets`（`CreateNoteIntent` 与免解锁 X25519 `QuickPrivateCaptureIntent`）。
  - **后台代理提醒与防截屏**：`ReminderService.ets`（`reminderAgentManager`）、`EntryAbility.ets`（切后台自动锁私密 + `setWindowPrivacyMode`）与 `EntryBackupAbility.ets`（系统换机克隆）。

---

## 本地一键构建与真机签名运行（已在 DevEco Studio 26.0.1.450 + HarmonyOS NDK 实测通过）

1. **一键全量构建 `.hap`**（自动探测本机 DevEco Studio，依次构建离线前端包 → 交叉编译 `aarch64-unknown-linux-ohos` Rust 核心静态库 → CMake 链接 `libstellajot_core.so` → `ohpm` + `hvigorw assembleHap`）：
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\build-ohos-hap.ps1 -BuildMode release
   ```
   输出产物位于：`ohos-app\entry\build\default\outputs\default\entry-default-unsigned.hap`（约 10 MB，内含 `libs/arm64-v8a/libstellajot_core.so`、`ets/modules.abc`、`ets/widgets.abc` 与 `resources/rawfile/webapp/`）。
2. **真机签名与安装**：
   - 使用 **DevEco Studio 26.0.1+** 打开 `ohos-app/` 目录；
   - 在 `File -> Project Structure -> Signing Configs` 登录正式 HarmonyOS 开发者账号配置自动签名（**勿混用 OpenHarmony 开源签名**）；
   - 连接 ARM64 鸿蒙真机（手机 / 平板 / 鸿蒙电脑）或启动本地模拟器，点击 **Run** 即可自动签发并安装 `.hap`。

## 真机必测验收清单

- [ ] 断网冷启动零白屏，主页/近 7 天/私密/设置流畅交互；
- [ ] 导入 Windows `v0.3.0` / `v0.3.1` 导出的单文件 ZIP 备份，普通便签与加密私密空间无损还原；
- [ ] 无相机权限触发拍照并离线 OCR 识别入库；私密拍照不出现在系统相册；
- [ ] 端侧离线语音转文字 + 录音回放 + 实况窗挂起（私密录音实况窗仅显示脱敏文案）；
- [ ] 添加 1×1 / 2×2 / 2×4 / 4×4 桌面万能卡片，验证桌面直接勾选待办与一键私密盲写；
- [ ] 唤起小艺触发 `CreateNoteIntent` 与 `QuickPrivateCaptureIntent`；
- [ ] 进入私密空间触发系统防截屏，切后台/锁屏自动锁定清屏。
