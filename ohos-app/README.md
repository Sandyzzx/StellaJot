# 星便签 StellaJot · HarmonyOS NEXT 手机/折叠屏客户端（`ohos-app/`）

本目录为标准 **HarmonyOS NEXT（API 12+ / 5.0+）Stage 模型**工程，与 Windows 桌面版共享同一套纯 Rust 领域核心（`crates/stellajot-core`）与离线 React 19 UI 资源。

> **v0.5.0 首发聚焦策略**：`module.json5` 收敛 `deviceTypes: ["phone"]`，原生覆盖直板手机与**折叠屏外屏/展开内屏**（通过 `display.on('foldStatusChange')` 与 `windowSizeChange` 自适应单栏/双栏），避免尚未在真机实测的平板/2in1 形态触发 AppGallery 驳回；同时保持**零 `ohos.permission.INTERNET` 权限**，满足华为应用市场「纯本地单机 APP」免 ICP/APP 备案要求。

## 架构与已集成原生能力

- **共享 Rust 领域核心（`crates/stellajot-core` + `crates/stellajot-ohos-napi`）**
  - SQLite（Schema v14，含音频附件 `media_kind` / `duration_ms`、128 MiB 流式音频导入、便签/笔记融合、标签管理与拖拽排序）、FTS5 全文检索、重复提醒规则、Argon2id + AES-256-GCM + X25519 免解锁私密盲写、Windows ↔ 鸿蒙字节级互通单文件 ZIP 备份。
- **离线 ArkWeb 承载（`bridge/ArkWebBridge.ets` + `pages/Index.ets`）**
  - `WebSchemeHandler` 拦截 `https://stellajot.local/` 离线加载 `resources/rawfile/webapp/`（**0 网络请求启动**）；
  - `/__media/<scope>/<id>` 零 Base64 二进制流直出（私密图片绑定当前解锁会话令牌并强制 `Cache-Control: no-store`，切后台/锁定瞬间失效）；
  - `bridge:ready` ↔ `bridge:ack` 双向握手 + 递增 `requestId` 异步响应；
  - 监听折叠态与窗口尺寸变化（`ohos:viewport-changed`），折叠屏展开态自动切换舒适双栏阅读。
- **鸿蒙系统级原生扩展（`ets/services/` + `ets/widgets/`）**
  - **120 分钟流式离线语音速记与转文字**：`VoiceService.ets`（`AudioCapturer` 16 kHz PCM 直接流式写入沙盒临时 WAV 文件，零内存积压；`@kit.CoreSpeechKit` `online: 0` 超过 9 分钟自动无感续接分段转写，私密录音严禁回退云端）。
  - **免权限拍照与文档扫描**：`CameraScanService.ets`（`@kit.CameraKit` `cameraPicker` 零相机权限 + 私密沙箱 `saveUri` 隔离不进公有相册）。
  - **端侧离线 OCR**：`OcrService.ets`（`@kit.CoreVisionKit` `textRecognition` 消费队列并回写 `stellajot-core`）。
  - **4 种尺寸桌面万能卡片**：`Widget1x1QuickCard`、`Widget2x2QuickCard`、`Widget2x4TodayCard`、`Widget4x4AgendaCard`（事件驱动刷新、零私密内容泄露）。
  - **实况窗（Live View Kit）**：`LiveWindowService.ets`（录音计时与临近提醒胶囊，私密录音强制脱敏）。
  - **小艺意图（Intents Kit）**：`IntentService.ets`（`CreateNoteIntent` 与免解锁 X25519 `QuickPrivateCaptureIntent`）。
  - **后台代理提醒与防截屏**：`ReminderService.ets`、`EntryAbility.ets`（切后台自动锁私密 + `setWindowPrivacyMode`）与 `EntryBackupAbility.ets`（系统换机克隆）。

---

## 本地一键构建与折叠屏真机签名运行

1. **一键全量构建 `.hap`**（自动探测本机 DevEco Studio，依次构建离线前端包 → 交叉编译 `aarch64-unknown-linux-ohos` Rust 核心静态库 → CMake 链接 `libstellajot_core.so` → `ohpm` + `hvigorw assembleHap`）：
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\build-ohos-hap.ps1 -BuildMode release
   ```
   输出产物位于：`ohos-app\entry\build\default\outputs\default\entry-default-unsigned.hap`。
2. **折叠屏真机调试与 AppGallery 上架签发**：
   - 使用 **DevEco Studio 26.0.1+** 打开 `ohos-app/` 目录；
   - 在 **AppGallery Connect (AGC)** 创建应用、申请正式发布证书（`.cer`）与 Profile（`.p7b`），并在 `File -> Project Structure -> Signing Configs` 配置正式签名；
   - 连接鸿蒙折叠屏真机（开启开发者模式与 USB 调试）点击 **Run** 实机测试；
   - 发布上架前使用 `Build -> Build Hap(s)/APP(s) -> Build APP(s)` 生成正式 `.app` 包上传至 AGC，隐私政策 URL 填写 `https://github.com/Sandyzzx/StellaJot/blob/main/PRIVACY.md`。

## 折叠屏真机必测验收清单

- [ ] 断网冷启动零白屏，外屏单栏与展开内屏双栏平滑切换（开合折叠屏无重载丢草稿）；
- [ ] 导入 Windows 端导出的单文件 ZIP 备份，普通便签、正式笔记与加密私密空间无损还原；
- [ ] 离线语音录音（短录 + 超过 10 分钟长录分段续接）、流式保存音频附件与实况窗挂起（私密录音实况窗仅显示脱敏文案）；
- [ ] 无相机权限触发拍照并离线 OCR 识别入库；私密拍照不出现在系统相册；
- [ ] 添加桌面万能卡片并验证桌面勾选待办与一键私密盲写；
- [ ] 进入私密空间触发系统防截屏，切后台/合盖/锁屏自动锁定清屏。
