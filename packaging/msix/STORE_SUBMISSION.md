# StellaJot Windows MSIX & Microsoft Store 上架清单

## 1. 本地构建与侧载验证

> 需要本机安装 Windows 10/11 SDK（含 `MakeAppx.exe` 与 `SignTool.exe`）。

```powershell
# 1) 生成/补全 MSIX Store 规范磁贴资源
python scripts\generate-icons.py

# 2) 正式发行构建（要求干净工作区，且 vX.Y.Z 标签指向 HEAD）
powershell -ExecutionPolicy Bypass -File scripts\package-msix.ps1 `
  -ReleaseTag v0.7.0 `
  -PackageName "YOUR-PARTNER-CENTER-PACKAGE-NAME" `
  -Publisher "CN=YOUR-PARTNER-CENTER-PUBLISHER-ID" `
  -PublisherDisplayName "Sandyzzx" `
  -DisplayName "星便签" `
  -ShortName "星便签"

# 或仅校验暂存目录与清单（不调用 MakeAppx）
powershell -ExecutionPolicy Bypass -File scripts\package-msix.ps1 -StageOnly -SkipBuild

# 3) 本地自签名侧载冒烟测试（可选；需手动信任生成的测试证书）
powershell -ExecutionPolicy Bypass -File scripts\package-msix.ps1 -SelfSign
```

构建产物输出到 `portable/`：

- `StellaJot-v<version>-Windows-x64.msix`：Store 合规 MSIX 包（自动启用 `--features custom-protocol,msix-store`，禁用应用内自更新）。
- `StellaJot-v<version>-Windows-x64.msixupload`：Partner Center 上传用容器（根目录包含同名 `.msix`）。
- `StellaJot-v<version>-Windows-x64.msix.SHA256SUMS.txt`：上述两个产物的 SHA-256 校验和。
- 暂存目录 `portable/msix-stage-v<version>/` 保留完整包内容，便于本地复核与 WACK 检查。

脚本会在打包前逐项校验 OCR 模型清单 SHA-256、BGE 本地记忆模型、SenseVoice 语音模型与 sherpa-onnx 运行库完整性，并拒绝任何 `.db` / 日志混入包内。

> **显示名称必须与 Partner Center 预留名称一致**：`Package/Properties/DisplayName` 与 `uap:VisualElements DisplayName` 使用 `-DisplayName`（默认 `星便签`），`ShortName` 使用 `-ShortName`；若出现“清单使用了你未保留的显示名称”验证错误，请改为 Partner Center → 管理应用名称 中预留的显示名称后重新打包。

## 2. 分支分工与自动发行

- **`main` 分支**：GitHub / AtomGit 便携发行分支，`release.yml` 负责生成便携 ZIP、Ed25519 更新清单并同步 AtomGit，应用内自更新保持可用。
- **`msstore` 分支**：Microsoft Store（MSIX）发行分支，应用内自更新按商店规则禁用，数据写入 `LocalState`，由 `.github/workflows/msstore-release.yml` 构建 MSIX / MSIXUPLOAD 并可选提交 Partner Center。

在 `msstore` 分支运行 **Actions → Microsoft Store Release → Run workflow** 即可构建商店包（`submit` 勾选时自动调用 `msstore publish`）。上架 Partner Center 前，在仓库 **Settings → Secrets and variables → Actions → Variables** 配置商店预留身份：

| Variable | 示例 | 说明 |
| --- | --- | --- |
| `MSSTORE_PACKAGE_NAME` | `12345Publisher.StellaJot` | Partner Center → 产品管理 → 应用身份中的 **Package/Identity name** |
| `MSSTORE_PUBLISHER` | `CN=00000000-0000-0000-0000-000000000000` | Partner Center → 应用身份中的 **Publisher**（含 `CN=`） |
| `MSSTORE_PUBLISHER_DISPLAY_NAME` | `Sandyzzx` | 发布者显示名 |
| `MSSTORE_PRODUCT_ID` | `9NXXXXXX` | Partner Center 中的 Store Product ID（用于自动提交工作流） |

未配置时默认使用本地开发身份 `Sandyzzx.StellaJot` / `CN=Sandyzzx`，仅用于本地冒烟与验证，不能直接通过商店身份校验。

### 自动提交到 Microsoft Store（可选）

在 `msstore` 分支手动运行 **Microsoft Store Release** 并勾选 `submit` 时，工作流会构建 `.msixupload` 并调用 `msstore publish` 提交 Partner Center。需要配置以下 GitHub Actions Secrets 与 Variable：

- Secrets：`AZURE_AD_TENANT_ID`、`AZURE_AD_APPLICATION_CLIENT_ID`、`AZURE_AD_APPLICATION_SECRET`、`SELLER_ID`
- Variable：`MSSTORE_PRODUCT_ID`

提交前需在 Partner Center 完成开发者注册、预留应用名称并授予 Entra ID 应用 **Manager** 角色。也可在本地手动执行：

```powershell
msstore reconfigure --tenantId $env:TENANT_ID --sellerId $env:SELLER_ID --clientId $env:CLIENT_ID --clientSecret $env:CLIENT_SECRET
msstore publish "portable\StellaJot-v0.7.0-Windows-x64.msixupload" -id "<Store Product ID>"
```

> 商店版包无需本地商业证书签名；通过认证后由 Microsoft Store 统一签名。`.msixupload` 与 `.msix` 均可上传 Partner Center，推荐使用 `.msixupload`。

## 3. Microsoft Store 合规核对表

- [x] **Policy 10.2.7（禁止应用内自更新）**：`msix-store` 编译开关 + 运行时 `GetCurrentPackageFullName` 双重检测；设置页自动隐藏「检查更新 / 下载加速镜像」并提示「由 Microsoft Store 自动管理」；Rust `updater` 命令返回拦截错误。
- [x] **Policy 10.2.1（禁止运行时下载可执行代码）**：不从网络下载 `.dll`/`.exe`；仅允许用户按需导入离线数据模型文件（`.onnx` / `tokens.txt`）。
- [x] **LocalState 沙盒数据目录**：MSIX 打包态通过 `GetCurrentPackageFamilyName` 定位并自动使用 `%LOCALAPPDATA%\Packages\<PFN>\LocalState`，不写入只读安装目录；未注册为包时回退到通用本地数据目录。
- [x] **开机自启动与 CLI 别名**：清单声明 `uap5:StartupTask`（默认关闭）与 `uap5:AppExecutionAlias`（`stellajot.exe` 用于本地 MCP stdio 接入）。
- [x] **隐私政策 URL（Policy 10.5.1）**：提交 Partner Center 时填写 `https://github.com/Sandyzzx/StellaJot/blob/main/PRIVACY.md`。
- [x] **完整离线引擎内置**：OCR / BGE 记忆模型 / SenseVoice 语音模型与 sherpa-onnx 运行库均随 MSIX 内置，无需运行时下载。

## 4. Partner Center `runFullTrust` 审核说明模板（英文）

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
