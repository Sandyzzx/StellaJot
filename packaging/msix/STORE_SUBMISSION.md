# StellaJot Windows MSIX & Microsoft Store 上架清单

## 1. 本地构建与侧载验证

> 需要本机安装 Windows 10/11 SDK（含 `MakeAppx.exe` 与 `SignTool.exe`）。

```powershell
# 1) 生成/补全 MSIX Store 规范磁贴资源
python scripts\generate-icons.py

# 2) 构建 Store 合规 MSIX 包（自动启用 --features custom-protocol,msix-store，禁用应用内自更新）
powershell -ExecutionPolicy Bypass -File scripts\package-msix.ps1 `
  -PackageName "Sandyzzx.StellaJot" `
  -Publisher "CN=YOUR-PARTNER-CENTER-PUBLISHER-ID" `
  -PublisherDisplayName "Sandyzzx"

# 3) 本地自签名侧载冒烟测试（可选）
powershell -ExecutionPolicy Bypass -File scripts\package-msix.ps1 -SelfSign
```

## 2. Microsoft Store 合规核对表

- [x] **Policy 10.2.7（禁止应用内自更新）**：`msix-store` 编译开关 + 运行时 `GetCurrentPackageFullName` 双重检测；设置页自动隐藏「检查更新 / 下载加速镜像」并提示「由 Microsoft Store 自动管理」；Rust `updater` 命令返回拦截错误。
- [x] **Policy 10.2.1（禁止运行时下载可执行代码）**：不从网络下载 `.dll`/`.exe`；仅允许用户按需导入离线数据模型文件（`.onnx` / `tokens.txt`）。
- [x] **LocalState 沙盒数据目录**：MSIX 打包态自动使用 `app_local_data_dir()`（`%LOCALAPPDATA%\Packages\<PFN>\LocalState`），不尝试写入只读安装目录。
- [x] **开机自启动与 CLI 别名**：清单声明 `uap5:StartupTask`（默认关闭）与 `uap5:AppExecutionAlias`（`stellajot.exe` 用于本地 MCP stdio 接入）。
- [x] **隐私政策 URL（Policy 10.5.1）**：提交 Partner Center 时填写 `https://github.com/Sandyzzx/StellaJot/blob/main/PRIVACY.md`。

## 3. Partner Center `runFullTrust` 审核说明模板（英文）

提交 Microsoft Store 审核时，在 **Submission → Notes for certification** 栏可直接复制粘贴以下说明：

```text
StellaJot is a local-first desktop sticky-notes and productivity application packaged as a Win32/Tauri MSIX app.

Justification for rescap:runFullTrust:
1. Global hotkey (Alt+Space) and desktop edge-docking sidebar: requires Win32 RegisterHotKey / window positioning APIs to summon the quick-capture bar from any desktop workspace.
2. Offline screen region capture & local OCR/ASR: captures user-selected screen regions using Win32 desktop graphics APIs and runs bundled local PaddleOCR / ONNX engines fully offline without uploading any data.
3. Local MCP stdio server (opt-in, disabled by default): exposes an AppExecutionAlias (stellajot.exe) so local AI assistants authorized by the user can query non-private notes over standard I/O.

Compliance notes:
- In-app self-update is completely disabled in this Microsoft Store MSIX package (updates are handled exclusively by Microsoft Store).
- All user notes, audio recordings, and AES-256-GCM encrypted private vault data stay 100% on the local device inside LocalState.
- No executable binaries or DLLs are downloaded at runtime.
```
