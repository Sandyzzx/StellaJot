# WP-01 离线 OCR 子进程（StellaJot OCR Sidecar）交付报告

- 日期：2026-12-20
- 工作包：WP-01（RapidOcrNet 4.2.0 + PP-OCRv6 Tiny 离线 OCR 子进程）
- 原始基准数据：[`tests/ocr/benchmark_results.json`](../tests/ocr/benchmark_results.json)（`generated_at_utc: 2026-12-20T06:19:18+00:00`）
- 协议规范：[`ocr-worker/PROTOCOL.md`](../ocr-worker/PROTOCOL.md)
- 模型清单：[`ocr-worker/models/manifest.json`](../ocr-worker/models/manifest.json)

---

## 0. 结论摘要

| 项目 | 结果 |
|---|---|
| 构建与测试 | `dotnet build` 0 警告 0 错误；`dotnet test -c Release` **77 通过 / 0 失败 / 0 跳过**（约 18 s），含 17 个黑盒 E2E |
| 离线发布 | `ocr-worker/publish/win-x64` 自包含发布成功：**111.52 MiB**（207 个文件），其中模型 7.03 MiB（仅 4 个模型文件 + manifest，无冗余 v5 det/rec/dict） |
| 独立运行 | 把发布目录整目录复制到临时目录、在无关工作目录下启动，`health` 与 27 个样本全部成功（`shutdown` 退出码 0） |
| 模型清单 | 4 个模型文件大小与 SHA-256 均与 manifest 一致，并与 ModelScope RapidOCR v3.10.0 上游一致 |
| Native AOT | **未通过，受本机工具链阻塞**：IL 裁剪成功但原生链接失败（`Platform linker not found`，本机无 MSVC C++ 生成工具 / `link.exe` / `vswhere.exe`）；同时存在 `System.Text.Json` 反射序列化的 IL2026/IL3050 警告。当前支持路径为常规自包含发布 |
| 基准质量（27 个合成样本，6123 字符） | 严格 CER **0.26%**；折叠全半角标点后的内容 CER **0.05%**（仅 3 个字符级内容错误）；严格漏行率 2.83%，内容漏行率 0.43%；关键字段完全匹配 **257/257 = 100%**，全部 6 个字段组均为 100% |
| 基准性能（单次运行） | 冷启动（spawn→health）727.8 ms；首张图 1065.7 ms；热识别墙钟 P50 449.2 ms / P95 2692.6 ms（非长图 P50 431.8 / P95 612.1 ms）；工作集峰值 822.89 MiB，`unload` 后 139.17 MiB |
| 试用门槛 | 常规清晰截图关键字段完全匹配率 ≥ 95%：**达到**（100%）；高风险字段组 < 90% 告警：**无**。但样本为受控合成截图（27 张），不替代基线 §6.3 的 ≥100 张多样化样本与 Tiny/Small 对照 |

---

## 1. 环境与范围

### 1.1 实测环境

| 项 | 值 |
|---|---|
| 操作系统 | Windows 11（`Windows-11-10.0.26320-SP0`），AMD64 |
| 处理器 | AMD64 Family 23 Model 1 Stepping 1，16 个逻辑处理器 |
| .NET SDK | 10.0.404 |
| Python | 3.14.10（Pillow 用于合成样本与基准脚本） |
| Node.js | v24.22.3 |
| 原生工具链 | 无 Visual Studio / MSVC C++ 生成工具：`link.exe` 不在 PATH；`vswhere.exe` 与 `Microsoft Visual Studio` 安装目录均不存在 |
| 推理设备 | CPU（未配置或使用 GPU 执行提供程序） |

### 1.2 范围

本工作包交付：

1. .NET 10 离线 OCR 子进程 `stellajot-ocr`（RapidOcrNet 4.2.0，PP-OCRv6 Tiny 模型集，自定义模型路径）；
2. 模型清单 `ocr-worker/models/manifest.json` 与 4 个离线模型文件；
3. 行定界 JSON 协议规范 `ocr-worker/PROTOCOL.md`；
4. xUnit 单元/集成/黑盒 E2E 测试（77 个用例）；
5. 自包含发布 `ocr-worker/publish/win-x64` 与 Native AOT 可行性探测；
6. 27 个合成样本生成器、真值文件、一键基准脚本与基准结果；
7. `.gitignore` 与本报告。

基线文档 `StellaJot-v1.2.md`、`StellaJot-design-review.md`、`StellaJot-QuickBar-v1.2.html` 未做任何修改。

---

## 2. 交付物清单

| 路径 | 说明 |
|---|---|
| `ocr-worker/StellaJot.OcrWorker.sln` | 解决方案（worker + tests） |
| `ocr-worker/src/StellaJot.OcrWorker/StellaJot.OcrWorker.csproj` | `net10.0`、`win-x64`、`AssemblyName=stellajot-ocr`；引用 `RapidOcrNet 4.2.0`；把 `models/**` 复制到输出/发布的 `models/`；`PruneBundledV5ModelsBuild/Publish` 目标删除 RapidOcrNet 自动带入的 v5 det/rec/拉丁字典 |
| `ocr-worker/src/StellaJot.OcrWorker/Program.cs` | 入口：先捕获原始 stdout 仅供协议写出（UTF-8 无 BOM、`\n`），再把 `Console.Out` 重定向到 stderr；CLI 退出码映射 |
| `ocr-worker/src/StellaJot.OcrWorker/CliOptions.cs` | 启动参数解析与用法文本 |
| `ocr-worker/src/StellaJot.OcrWorker/Protocol/ProtocolMessages.cs` | 响应 DTO、`System.Text.Json` 字段名映射 |
| `ocr-worker/src/StellaJot.OcrWorker/Protocol/ProtocolServer.cs` | stdin/stdout 协议循环、请求校验、超时、空闲计时器、错误映射 |
| `ocr-worker/src/StellaJot.OcrWorker/Ocr/OcrEngine.cs` | 模型校验→`RapidOcrModelSet.PPOCRv6Tiny` 自定义路径→`InitModels(set, 0)`→`Detect(..., RapidOcrOptions.PPOCRv6)`；加载/卸载/空闲释放/分块识别 |
| `ocr-worker/src/StellaJot.OcrWorker/Ocr/LongImagePlanner.cs` | 长图判定与等距重叠分块计划 |
| `ocr-worker/src/StellaJot.OcrWorker/Ocr/LineDeduplicator.cs` | 切缝行剔除、跨块去重、阅读顺序排序（含表格行分组） |
| `ocr-worker/src/StellaJot.OcrWorker/Ocr/PathGuard.cs` | 受控附件根目录路径守卫（含符号链接/联接点解析） |
| `ocr-worker/src/StellaJot.OcrWorker/Ocr/ImageLoader.cs` | 编码大小/像素上限、SkiaSharp 解码、白底不透明 BGRA 归一化、条带裁剪 |
| `ocr-worker/src/StellaJot.OcrWorker/Ocr/OcrException.cs` | 8 个协议错误码常量与异常类型 |
| `ocr-worker/src/StellaJot.OcrWorker/Ocr/OcrLine.cs` | 行模型与几何辅助属性 |
| `ocr-worker/src/StellaJot.OcrWorker/Models/ModelVerifier.cs` | manifest 结构、角色、路径、字节数、SHA-256 校验 |
| `ocr-worker/models/manifest.json` | 模型清单（schema v1，4 个文件） |
| `ocr-worker/models/v6/PP-OCRv6_det_tiny.onnx` 等 4 个模型文件 | 离线模型载荷（见第 3 节） |
| `ocr-worker/PROTOCOL.md` | 协议规范（CLI、帧格式、操作、错误码、路径/图片/长图规则、模型校验、生命周期、集成提示） |
| `ocr-worker/tests/StellaJot.OcrWorker.Tests/` | xUnit 测试工程（详见第 6 节） |
| `ocr-worker/publish/win-x64/` | 自包含发布目录（111.52 MiB，207 个文件） |
| `tests/ocr/generate_samples.py` | 27 个合成样本 + `ground_truth.json` 生成器（确定性绘制，无随机数） |
| `tests/ocr/samples/*.png` | 27 个合成样本（合计 3,404,209 字节） |
| `tests/ocr/ground_truth.json` | 真值：逐行文本、关键字段分组、尺寸、缩放 |
| `tests/ocr/run_benchmark.py` | 一键基准脚本（可选隔离复制发布目录、计时、内存、CER/漏行/关键字段评分） |
| `tests/ocr/benchmark_results.json` | 基准原始结果（逐样本 + 聚合 + 环境信息） |
| `tests/ocr/benchmark_worker_stderr.log` | 基准运行期间 worker 的 stderr 日志（4 行） |
| `docs/wp01-ocr-report.md` | 本报告 |
| `.gitignore` | 忽略 `bin/`、`obj/`、`ocr-worker/publish/`、`TestResults/`、`*.user`、`.vs/`、`__pycache__/`、`*.pyc`、`.pytest_cache/`、`*.tmp` |

---

## 3. 模型清单、来源与许可

全部模型来自 ModelScope `RapidAI/RapidOCR` 标签 `v3.10.0`，下载后逐一核对 SHA-256 与上游清单一致。运行时只读取本地文件，任何情况下不会联网下载模型。四个文件均为 Apache-2.0；RapidOcrNet 为 Apache-2.0；RapidOCR 再分发为 Apache-2.0；PaddleOCR PP-OCRv6 / PP-OCRv5 模型为 Apache-2.0。

| 角色 | 相对路径 | 字节数 | SHA-256 | 来源（ModelScope `RapidAI/RapidOCR` `v3.10.0`） |
|---|---|---|---|---|
| det | `v6/PP-OCRv6_det_tiny.onnx` | 1,829,618 | `f42c0fbd294d95eac1a550e131b277dac97462c8025fa4b6c3cec1b7894bd3d5` | `onnx/PP-OCRv6/det/PP-OCRv6_det_tiny.onnx` |
| rec | `v6/PP-OCRv6_rec_tiny.onnx` | 4,489,813 | `e16e242de5937ad92609223f19bc2aff3727ee40b095f996907c24749bad251b` | `onnx/PP-OCRv6/rec/PP-OCRv6_rec_tiny.onnx` |
| dict | `v6/ppocrv6_tiny_dict.txt` | 27,156 | `c5cbe34ef40c29c4df07ed012bf96569cb69a2d2a01a07027e9f13cb832bd9cd` | `paddle/PP-OCRv6/rec/PP-OCRv6_rec_tiny/ppocrv6_tiny_dict.txt` |
| cls | `v5/ch_PP-LCNet_x0_25_textline_ori_cls_mobile.onnx` | 1,018,508 | `54379ae5174d026780215fc748a7f31910dee36818e63d49e17dc598ecc82df7` | `onnx/PP-OCRv5/cls/ch_PP-LCNet_x0_25_textline_ori_cls_mobile.onnx` |

- 4 个模型文件合计 7,365,095 字节；加 `manifest.json`（2,258 字节）后模型目录为 7,367,353 字节（**7.03 MiB**）。
- manifest 字段：`schema_version=1`、`engine={RapidOcrNet, 4.2.0, Apache-2.0}`、`model_set=PP-OCRv6Tiny`、`model_version=pp-ocrv6-tiny`、`options_preset=PPOCRv6`、`target_arch=win-x64`、`license_summary`，以及每个文件的 `role/path/bytes/sha256/source_url/license/description`。
- 初始化使用 `RapidOcrModelSet.PPOCRv6Tiny with { DetModelPath, RecModelPath, KeysPath, ClsModelPath }` 指向 manifest 声明路径，`InitModels(set, 0)`，推理使用 `RapidOcrOptions.PPOCRv6`（显式 Tiny + v6 预处理参数，不使用默认系列或指向 Small 的 `PPOCRv6` 预设）。
- RapidOcrNet NuGet 包会自动带入未使用的 v5 检测/识别/拉丁字典文件；`csproj` 在 `CopyModelsBuild`/`CopyModelsPublish` 之后删除 `models/v5/ch_PP-OCRv5_mobile_det.onnx`、`models/v5/latin_PP-OCRv5_rec_mobile_infer.onnx`、`models/v5/ppocrv5_latin_dict.txt`。已在 Debug 输出与 Release 发布目录核实：发布目录 `models/` 下只有 `manifest.json` 与上表 4 个文件，共 5 个文件。

---

## 4. 实现要点

- **CLI**：`--attachments-root` 必填（缺失/非法退出码 2，目录不存在退出码 3）；`--models-dir` 可选，默认 `<exe 目录>/models`；`--idle-timeout-sec` 默认 90（`<=0` 禁用）。未知参数报错退出码 2，不会被忽略。
- **协议**：stdin/stdout 行定界 JSON，一行一请求一响应；空行忽略；stdout 仅承载协议 JSON，所有日志改走 stderr（含第三方库误用 `Console.Out` 的输出）；每条请求独立构造响应，失败不终止进程。详见 `PROTOCOL.md`。
- **路径守卫**：拒绝绝对路径、盘符、UNC、`:`（含 NTFS 数据流）、任意 `..` 段、NUL、Windows 非法文件名字符；逐段解析重解析点（符号链接/目录联接）并验证最终目标位于根目录内；不存在的根内路径交由存在性检查返回 `FILE_NOT_FOUND`。
- **图片加载**：编码文件上限 64 MiB；先按图片头校验 `width*height <= max_pixels`（默认 16,000,000）再完整解码；解码后统一合成到白底不透明 BGRA；深色模式直接识别（实测无需反色）。`timeout_ms`（默认 15,000，范围 1..120,000）在解码前开始计时。
- **长图分块**：`height > 2200 && height/width > 2.2` 时按 1600 px 块高、200 px 重叠（步长 1400）等距铺开切块；每块识别后加回 `offsetY` 还原到原图坐标；内部切缝 ±2 px 内的截断行剔除（首块顶部、末块底部保留）；跨块按“垂直邻近 + 水平重叠 + 文本相等或（长度均 ≥4 且归一化相似度 ≥0.75）”去重，同分保留先到者、新高分需超出 0.005 才替换；最终按视觉行分组排序（行内 y 中心差 ≤ `max(8 px, 0.5×较高行高)` 归同一行，行内按 x 升序）。
- **模型校验**：每次 `health` 与每次 `ocr` 加载前校验 manifest（`schema_version=1`、`model_set=PP-OCRv6Tiny`、`det/rec/dict/cls` 四角色齐全、路径不出模型目录、字节数与 SHA-256 一致）；校验失败 `health.models_ok=false`，`ocr` 返回 `MODEL_MISSING`。
- **空闲释放**：仅 `idle_timeout_sec > 0` 启用计时器（周期 `clamp(idle*1000/4, 100, 1000)` ms）；活动时间在成功加载及每次识别开始/结束时刷新；到期后非阻塞释放会话并 GC；进程存活，下次 `ocr` 按需重载。

---

## 5. 离线发布与 Native AOT 可行性

### 5.1 自包含发布（支持路径）

命令（在 `ocr-worker/` 下执行）：

```
dotnet publish src\StellaJot.OcrWorker\StellaJot.OcrWorker.csproj -c Release -r win-x64 --self-contained true -o publish\win-x64
```

发布目录 `ocr-worker/publish/win-x64` 实测构成：

| 组成 | 字节数 | MiB | 占比 | 说明 |
|---|---:|---:|---:|---|
| 模型（`models/`，含 manifest） | 7,367,353 | 7.03 | 6.3% | 4 个模型文件 + manifest.json |
| 运行库与原生/托管库 | 109,282,438 | 104.22 | 93.5% | .NET 10 运行时、ONNX Runtime、SkiaSharp 等 |
| 应用文件 | 285,438 | 0.27 | 0.2% | `stellajot-ocr.exe` 162,304；`.dll` 62,976；`.deps.json` 32,757；`.pdb` 26,920；`.runtimeconfig.json` 481 |
| **合计（207 个文件）** | **116,935,229** | **111.52** | 100% | |

最大的非模型文件：`onnxruntime.dll` 15.40 MiB、`System.Private.CoreLib.dll` 15.29 MiB、`libSkiaSharp.dll` 10.86 MiB、`System.Private.Xml.dll` 7.43 MiB、`coreclr.dll` 4.40 MiB、`System.Linq.Expressions.dll` 3.47 MiB、`System.Data.Common.dll` 2.64 MiB、`System.Security.Cryptography.dll` 2.43 MiB。整包体积显著高于基线提到的早期估计（15–25 MB），其中 93.5% 来自 .NET 运行时与原生库；如需压缩安装包，可在 WP-02 评估裁剪组件或单文件压缩，本工作包未修改运行时组成。

**独立/离线运行验证**

- `tests/ocr/run_benchmark.py` 默认把整个 `publish/win-x64` 复制到系统临时目录（校验复制后总字节数与原目录一致），以独立临时目录为当前工作目录启动副本 exe，并通过 `--models-dir <副本 exe 目录>/models` 运行；`health` 返回 `models_ok=true`，27 个样本全部 `ok=true`，`shutdown` 后退出码 0，stderr 仅 4 行 `[info]` 日志（见 `tests/ocr/benchmark_worker_stderr.log`）。这证明发布目录自包含、可整体搬迁，且不依赖工作目录。
- 源码审计：worker 源码中无 `HttpClient`、`WebRequest`、`Socket`、`WebSocket` 等网络调用，也无任何下载逻辑；RapidOcrNet 只从传入的本地路径加载 ONNX 与字典文件；模型缺失返回 `MODEL_MISSING`。
- **验证边界（如实说明）**：当前会话无管理员权限，未通过防火墙规则或断网环境强制切断网络做隔离测试；上述"离线"结论依据是源码无网络调用路径 + 发布目录独立复制运行成功。正式发布前建议在断网机器或 CI 网络隔离环境中复跑 `python tests\ocr\run_benchmark.py` 作为最终确认。

### 5.2 Native AOT 探测（未通过，环境阻塞）

探测命令（输出到系统临时目录，不影响发布目录）：

```
dotnet publish src\StellaJot.OcrWorker\StellaJot.OcrWorker.csproj -c Release -r win-x64 -p:PublishAot=true -o %TEMP%\stellajot-aot-publish
```

实测结果（退出码 1）：

1. **IL 裁剪阶段通过**，但产生 12 条 `IL2026`/`IL3050` 警告，全部来自 `ProtocolServer.cs` 的 `JsonSerializer.Serialize<T>`（4 处）与 `ModelVerifier.cs` 的 `JsonSerializer.Deserialize<T>`（1 处），提示反射式 `System.Text.Json` 在裁剪/AOT 下可能需要 `JsonSerializerContext` 源生成。
2. **原生链接阶段失败**，原始错误：

```
C:\Users\Sandy\.nuget\packages\microsoft.dotnet.ilcompiler\10.0.15\build\Microsoft.NETCore.Native.Windows.targets(142,5): error : Platform linker not found. Ensure you have all the required prerequisites documented at https://aka.ms/nativeaot-prerequisites, in particular the Desktop Development for C++ workload in Visual Studio. For ARM64 development also install C++ ARM64 build tools.
```

本机确认不存在 `link.exe`（PATH 无）、`vswhere.exe` 及 Visual Studio 安装目录，且当前会话无管理员权限，无法在本机安装 MSVC C++ 生成工具完成链接。

**结论与建议**

- Native AOT **在本机无法完成验证**，未产出可运行的 AOT 二进制；失败原因是环境缺 MSVC 链接器，不能据此断言 RapidOcrNet / ONNX Runtime / SkiaSharp 在完整工具链下一定不可 AOT（它们包含原生 DLL，理论上可在原生链接阶段作为动态依赖或静态库处理，但尚未实测）。
- 若后续要推进 AOT：需在装有 VS Build Tools（Desktop development with C++）的构建机/CI 上重试；先为 `ProtocolServer`/`ModelVerifier` 的 JSON 序列化补 `JsonSerializerContext` 源生成以消除 IL2026/IL3050；并验证 RapidOcrNet 4.2.0 及其 ONNX Runtime / SkiaSharp 原生依赖的 AOT 兼容性。若第三方原生库不兼容，应回退自包含发布或仅对自有代码评估裁剪。
- WP-01 建议：**以常规自包含发布（111.52 MiB）作为 WP-02 集成与验收基线**；AOT 作为后续体积优化探索，不阻塞 WP-02。

---

## 6. 自动化测试

命令与结果：

```
dotnet build ocr-worker\StellaJot.OcrWorker.sln -c Release
dotnet test  ocr-worker\StellaJot.OcrWorker.sln -c Release
```

结果：**失败 0，通过 77，跳过 0，总计 77**，耗时约 18 s（Release，2026-12-20）。测试工程引用 worker 工程并禁用并行，E2E 启动真实 `stellajot-ocr.exe`（测试输出目录中带 `models/`），使用临时附件根目录和真实 stdin/stdout 管道。

| 测试文件 | 用例数 | 覆盖内容 |
|---|---:|---|
| `LineDeduplicatorTests.cs` | 11 | 同块/跨块重复保留高分、不同文本同排保留、不同行相似文本保留、短数值 token（`6%`/`8%`）不误合并、阅读顺序（含表格行内 y 抖动分组：`项目/数量单价/金额/备注` 按行内 x 排序）、空白行跳过、切缝行剔除（首块顶端/末块底端保留）、Levenshtein/相似度/归一化 |
| `LongImagePlannerTests.cs` | 18（3 Facts + 15 InlineData） | 分块阈值边界：`(900,2201)` 拆、`(1080,2200)` 不拆（高度需严格大于 2200）、`(1080,3200)` 拆、`(1500,3000)` 宽高比 2.0 不拆、`(1080,3400)` 禁用开关不拆；多组高度的分块计划完整覆盖、首末块贴边、重叠 ≥200、块高 ≤1600、无缝隙/无越界 |
| `PathGuardTests.cs` | 29（7 Facts + 22 InlineData） | 合法嵌套路径、正斜杠/反斜杠/混合分隔符；拒绝空白、NUL、`..`（含混合斜杠与"看似回到根内"的 `sub/../sub`）、绝对路径、盘符、盘符相对、UNC、`/`/`\` 开头、非法文件名字符、NTFS 数据流；符号链接/目录联接逃逸拒绝；根内不存在路径交由后续 `FILE_NOT_FOUND` |
| `ManifestTests.cs` | 2 | 仓库 `ocr-worker/models/manifest.json` 与模型文件完整性（schema、角色、路径边界、字节数、SHA-256）；发布/输出 `models/` **仅含** manifest + 4 个模型文件（不存在 v5 det/rec/dict） |
| `E2E/BlackBoxTests.cs` | 17 | 真实进程黑盒：默认 `models/` 下 `health` 字段、中文+中英混排 OCR 关键业务词与行框/分数、纯白图 `status=empty`、损坏字节 `INVALID_IMAGE`、11 种路径逃逸 `PATH_OUT_OF_BOUNDS` 且进程存活、文件不存在 `FILE_NOT_FOUND`、`max_pixels=100` 触发 `IMAGE_TOO_LARGE`、未知 `op`/错误版本/非法 JSON/非法 options/缺 `rel_path` → `INVALID_REQUEST` 且进程存活、空模型目录 `health.models_ok=false` + `ocr` 返回 `MODEL_MISSING`、篡改模型 1 字节 → `health.model_status=mismatch` + `MODEL_MISSING`（含 `sha256_mismatch`）、3400 px 长图 3 块精确行数/首末行/无重复/阅读顺序、`long_image_split=false` 单块识别、OCR→unload→health→重载→unload→幂等 unload、`timeout_ms=1` 返回 `OCR_TIMEOUT` 且后续请求恢复成功、`--idle-timeout-sec 1` 自动释放并重载、`shutdown` 应答并退出码 0、stdin EOF 退出码 0 且 stdout 为空、CLI 缺少/非法 `--attachments-root` 与未知参数退出码 2/3 且 stdout 为空 |

测试资产：`E2E/TestImages.cs` 用 SkiaSharp 现场绘制 16:00 截止/税率暂按 6% 等中文与混排测试图、长图、纯白图；`E2E/WorkerProcess.cs` 封装进程启动与行读写；`E2E/TempDir.cs` 提供隔离临时目录。

---

## 7. 27 样本合成基准

### 7.1 样本集

由 `tests/ocr/generate_samples.py` 使用 Pillow 与系统字体 Microsoft YaHei（`msyh.ttc` / `msyhbd.ttc`）确定性绘制，生成 27 张 PNG 与逐行真值 `tests/ocr/ground_truth.json`。生成器会自检：每个关键字段子串必须出现在对应样本的真值文本中；非报价单类别要求真值行互不重复（报价单因数量为 1 时单价=金额允许合法重复值）。`run_benchmark.py` 在真值缺失时会自动重新生成。

| 类别 | 数量 | 覆盖内容 | 样本尺寸 |
|---|---:|---|---|
| `chat` 微信聊天截图 | 6 | 联系人/群名、日期时间、中英混排（Meeting、deadline、OK、PPT）、金额、百分比、限定语（暂按/未确认/不要） | 900×718 |
| `notice` 系统/群通知 | 6 | 系统通知、群公告、账单订阅、日程提醒；缩放 1.0 / 1.25 / 1.5 各 2 张 | 900×562、1125×635、1350×762 |
| `quote` 报价单/表格 | 5 | 多列多行表格、标题/日期/联系人、合计/税率/折扣行、备注 | 1040×698 |
| `dark` 深色模式界面 | 5 | 深色卡片、浅色文字、低对比提示；验证无需反色 | 900×860 / 900×780 / 900×860 / 900×820 / 900×800 |
| `long` 纵向长截图 | 5 | 连续长列表、跨分块边界行；计划分块数为 2/3/3/3/3 | 900×3000、1080×3200、900×3600、1080×3900、900×4200 |
| **合计** | **27** | 真值共 460 行、6123 个非空白字符；关键字段 257 个 | 图像 3,404,209 字节 |

### 7.2 评测口径

- **归一化**：去掉所有空白字符并转小写（`normalize`）。
- **严格 CER**：`Levenshtein(真值全文, 实测全文) / 真值字符数`，按类别与总体做微平均；连接全文时不额外插入分隔符，因此也反映行顺序变化。**全角/半角标点视为不同字符**（模型实际输出如此）。
- **内容 CER**：在严格归一化基础上再折叠全角标点为半角（`：→:`、`（→(`、`）→)`、`？→?`、`，→,`、`。→.`、`；→;`、`！→!`），用于区分"标点宽度/格式差异"与"真正的错字/漏字"。两者同时报告，不使用内容 CER 替代严格 CER。
- **行召回 / 漏行率**：真值某行归一化后若不是实测全文（归一化后）的连续子串，即计为漏行。严格口径使用 `normalize`，内容口径使用折叠标点后的文本。因为空白被去掉，只有标点宽度差异的行在严格口径下会算"漏行"，但内容口径下命中。
- **关键字段完全匹配率**：真值 `key_fields` 中每个字段（人名 `name`、日期 `date`、时间 `time`、金额 `amount`、百分号 `percent`、限定语 `qualifier`）归一化后必须作为连续子串出现在实测全文中；按字段组、类别、总体统计命中数 / 总数。
- **耗时**：基准脚本作为客户端测得的墙钟时间（写 stdin 到读到完整 JSON 响应，含 IPC 与 JSON 解析）；同时记录 worker 自报的 `elapsed_ms`。

### 7.3 质量结果

**按类别汇总**（数据来自 `benchmark_results.json` 的 `metrics`）：

| 类别 | 样本 | 真值字符 | 严格 CER | 内容 CER | 严格漏行率 | 内容漏行率 | 关键字段 | 人名 | 日期 | 时间 | 金额 | 百分号 | 限定语 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| chat | 6 | 614 | 0.65% | 0.00% | 9.52% (4/42) | 0.00% | 47/47 = 100% | 100% | 100% | 100% | 100% | 100% | 100% |
| notice | 6 | 625 | 1.12% | 0.00% | 15.62% (5/32) | 0.00% | 36/36 = 100% | 100% | 100% | 100% | 100% | 100% | 100% |
| quote | 5 | 825 | 0.48% | 0.36% | 1.99% (3/151) | 1.32% (2/151) | 65/65 = 100% | 100% | 100% | n/a | 100% | 100% | 100% |
| dark | 5 | 453 | 0.22% | 0.00% | 3.23% (1/31) | 0.00% | 34/34 = 100% | 100% | 100% | 100% | 100% | 100% | 100% |
| long | 5 | 3606 | 0.00% | 0.00% | 0.00% (0/204) | 0.00% | 75/75 = 100% | 100% | 100% | 100% | 100% | 100% | 100% |
| **总体** | **27** | **6123** | **0.26%** | **0.05%** | **2.83% (13/460)** | **0.43% (2/460)** | **257/257 = 100%** | **100%** | **100%** | **100%** | **100%** | **100%** | **100%** |

> quote 类别没有时间字段（真值 `time` 为空），因此时间组在 quote 行为 `n/a`，不计入总体分母；总体各字段组：人名 40/40、日期 30/30、时间 36/36、金额 54/54、百分号 36/36、限定语 61/61。

编辑数分解（总体 6123 字符）：严格编辑 16 = 格式差异 13 + 内容差异 3；内容 CER = 3 / 6123 = 0.049%。全部 27 个样本 `ok=true`、`status="done"`，模型版本均为 `pp-ocrv6-tiny`。

**逐样本结果**（`行数` 为实测/真值；`严格编辑` 为严格 CER 对应编辑数；`内容编辑` 为折叠全半角标点后的编辑数）：

| 样本 | 类别 | 尺寸 | 缩放 | 行数 | 严格编辑 | 内容编辑 | 墙钟耗时 ms |
|---|---|---|---:|---:|---:|---:|---:|
| chat_01 | chat | 900×718 | — | 7/7 | 1 | 0 | 1065.7 |
| chat_02 | chat | 900×718 | — | 7/7 | 1 | 0 | 378.9 |
| chat_03 | chat | 900×718 | — | 7/7 | 0 | 0 | 357.9 |
| chat_04 | chat | 900×718 | — | 7/7 | 0 | 0 | 416.9 |
| chat_05 | chat | 900×718 | — | 7/7 | 1 | 0 | 395.6 |
| chat_06 | chat | 900×718 | — | 7/7 | 1 | 0 | 356.2 |
| notice_01 | notice | 900×562 | 1.00 | 6/6 | 4 | 0 | 431.8 |
| notice_02 | notice | 900×562 | 1.00 | 6/6 | 1 | 0 | 445.3 |
| notice_03 | notice | 1125×635 | 1.25 | 5/5 | 0 | 0 | 451.1 |
| notice_04 | notice | 1125×635 | 1.25 | 5/5 | 1 | 0 | 447.4 |
| notice_05 | notice | 1350×762 | 1.50 | 5/5 | 0 | 0 | 453.5 |
| notice_06 | notice | 1350×762 | 1.50 | 5/5 | 1 | 0 | 504.7 |
| quote_01 | quote | 1040×698 | — | 28/29 | 0 | 0 | 612.1 |
| quote_02 | quote | 1040×698 | — | 30/31 | 2 | 1 | 617.1 |
| quote_03 | quote | 1040×698 | — | 30/31 | 0 | 0 | 605.3 |
| quote_04 | quote | 1040×698 | — | 28/29 | 1 | 1 | 492.1 |
| quote_05 | quote | 1040×698 | — | 29/31 | 1 | 1 | 486.2 |
| dark_01 | dark | 900×860 | — | 6/6 | 0 | 0 | 343.5 |
| dark_02 | dark | 900×780 | — | 6/6 | 1 | 0 | 334.1 |
| dark_03 | dark | 900×860 | — | 8/8 | 0 | 0 | 376.2 |
| dark_04 | dark | 900×820 | — | 6/6 | 0 | 0 | 345.4 |
| dark_05 | dark | 900×800 | — | 5/5 | 0 | 0 | 316.6 |
| long_01 | long | 900×3000 | — | 34/34 | 0 | 0 | 1594.0 |
| long_02 | long | 1080×3200 | — | 36/36 | 0 | 0 | 2924.4 |
| long_03 | long | 900×3600 | — | 41/41 | 0 | 0 | 2480.5 |
| long_04 | long | 1080×3900 | — | 45/45 | 0 | 0 | 2763.3 |
| long_05 | long | 900×4200 | — | 48/48 | 0 | 0 | 2334.8 |

模型逐行置信度（`lines[].score`）：全部样本均值范围 0.8144（long_01）～0.8951（notice_06）；单行最低 0.7126（quote_03），单样本最低行分最高为 notice_06 的 0.8899。分数未经概率校准，仅作质量参考。

### 7.4 不完美样本与错误归因

27 个样本中 15 个完全无严格编辑（严格 CER = 0），12 个存在严格编辑。逐项核对结果如下（`benchmark_results.json` 的 `failures` 与 `samples[].actual_lines`）：

**A. 格式差异 13 处（不改变文字内容）**

OCR 模型对全角标点的输出与真值字体排版不一致，识别成半角 ASCII 标点：

| 差异 | 次数 | 出现样本 |
|---|---:|---|
| 全角冒号 `：` → 半角 `:` | 7 | chat_01（备注）、notice_01（事项、金额）、notice_02（地点）、notice_04（当前套餐）、notice_06（会议链接）、quote_02（备注） |
| 全角括号 `（ ）` → 半角 `( )` | 2 | notice_01（事项的税率括注，左右括号各 1 处） |
| 全角问号 `？` → 半角 `?` | 4 | chat_02、chat_05、chat_06、dark_02 |

此外 OCR 经常增删中英文/数字之间的空格（如 `周五 16:00 前` → `周五16:00 前`、`2026-12-18 09:00` → `2026-12-1809:00`、`税率 6%` → `税率 6%`/`6%` 相邻空格变化）。由于评测归一化会去掉全部空白，这些不计入 CER；但它们解释了严格漏行（13 行）中的全部 11 行标点宽度差异行，也提醒 WP-02 的字段提取与索引不要依赖空格。

> 注：notice_01 的 4 处严格编辑全部是标点宽度（冒号 2 + 括号 2），内容 CER 为 0；其严格 CER 3.92% 是 4/102 造成的类别内最高值，不代表内容识别错误。

**B. 内容差异 3 处（3 个字符）**

| 样本 | 真值 | 实测 | 说明 |
|---|---|---|---|
| quote_02 | 机械键盘 | 机械**鍵**盘 | "键"被识别为繁体同形字"鍵"（1 字符替换） |
| quote_04 | 合计 | 合**計** | "计"被识别为繁体"計"（1 字符替换） |
| quote_05 | 表格第 1 行数量 `3` | （未输出该单元格） | 第一行 `干线运输 / 3 / 1,150.00 / 3,450.00 / 暂按此价` 中数量列 `3` 未出现在实测文本中（1 字符删除）；金额、单价等关键字段仍全部命中 |

**C. 表格表头合并与行数差异（不丢关键字段）**

- 全部 5 个 quote 样本中，相邻表头"数量"和"单价"被检测器合并为一个文本块 `数量单价`，因此实测行数比真值少 1：quote_01 28/29、quote_02 30/31、quote_03 30/31、quote_04 28/29。该合并对文本内容无字符级影响（字符仍全部存在），也不影响关键字段匹配，但若下游按列位置/行数解析表格，需要意识到分隔检测可能合并相邻列。
- quote_05 为 29/31：表头合并（−1）加上 A 项第一行数量 `3` 未输出（−1）。
- 其余 22 个样本实测行数与真值完全一致（chat 7/7、notice 5–6 行、dark 除 dark_03 为 8/8 外均为 5–6 行、long 34–48 行）。
- 严格口径 13 个"漏行"中：11 个是标点宽度差异导致（见 A），2 个是内容错误导致（quote_02 机械键盘、quote_04 合计，见 B）。折叠标点后的内容漏行率为 0.43%（2/460），即没有任何一整行文本完全缺失。
- 长图 5 个样本（2/3/3/3/3 块）全部 204 行 0 编辑、0 漏行、0 重复，首末行与每行顺序均与真值一致；配合 E2E 3400 px 长图用例（36 行精确匹配、相邻行中心严格递增），可确认分块、坐标还原、切缝剔除、重叠去重和阅读顺序在合成样本上工作正常。

### 7.5 性能、内存与体积

**测量方法**：`tests/ocr/run_benchmark.py` 把 `ocr-worker/publish/win-x64` 复制到临时目录（复制前后总字节数一致性校验），以临时目录为工作目录启动副本 `stellajot-ocr.exe --attachments-root D:\StellaJot\tests\ocr --models-dir <副本>\models`，单客户端串行请求。每个样本在发出请求前记录单调时钟，收到完整响应行后停止；每张图响应后通过 `GetProcessMemoryInfo` 读取工作集。全部样本使用 `options={long_image_split:true, max_pixels:16000000, timeout_ms:30000}`。测量为单次运行（非多轮统计），耗时随机器负载/预热状态波动属正常。

**耗时**（`timings`）：

| 指标 | 值 |
|---|---:|
| 冷启动（spawn → 收到 `health` 响应） | 727.8 ms |
| 首次 `health` 往返（含进程启动） | 681.3 ms |
| 首张图冷 OCR（chat_01，含引擎校验/加载 + 解码 + 识别，墙钟） | 1065.7 ms（worker 自报 `elapsed_ms` 1045 ms） |
| 热 OCR 墙钟（n=26）最小 / 均值 / P50 / P95 / 最大 | 316.6 / 817.9 / 449.2 / 2692.6 / 2924.4 ms |
| 热 OCR worker `elapsed_ms`（n=26）P50 / P95 | 448.0 / 2690.5 ms |
| 热 OCR 非长图（n=21）墙钟 P50 / P95 | 431.8 / 612.1 ms |

**分类别墙钟耗时**（`by_category_wall_ms`，含各类别首样本）：

| 类别 | 样本 | 均值 ms | P50 ms | P95 ms |
|---|---:|---:|---:|---:|
| chat | 6 | 495.2 | 387.2 | 903.5 |
| notice | 6 | 455.6 | 449.2 | 491.9 |
| quote | 5 | 562.6 | 605.3 | 616.1 |
| dark | 5 | 343.2 | 343.5 | 370.0 |
| long | 5 | 2419.4 | 2480.5 | 2892.2 |

P95（2692.6 ms）由 5 张 3000–4200 px 长图（1594.0–2924.4 ms）主导；单块 900–1350 px 截图稳定在约 0.32–0.62 s。chat 类别 P95 903.5 ms 受该类别首张即全局首张冷启动样本 chat_01 影响。

**内存**（`memory`，MiB）：

| 时点 | 工作集 |
|---|---:|
| `health` 后（进程启动，模型未加载） | 29.86 |
| 各样本响应后采样最大值 | 741.17 |
| 全部样本完成、`unload` 前 | 714.82 |
| OS 记录的峰值工作集（`PeakWorkingSetSize`） | 822.89 |
| `unload` 后静置 1.5 s | 139.17 |

- `unload` 应答：`was_loaded=true, unloaded=true, loaded=false, elapsed_ms=60`；客户端测得往返 64.7 ms。相对卸载前工作集下降约 80.5%，相对 OS 峰值下降约 83.1%；剩余约 139 MiB 为 .NET 运行时、JIT、原生库映射与 GC 保留堆，进程仍存活，下一次 `ocr` 重新加载模型。
- `shutdown` 应答 `ok=true, shutting_down=true`，随后进程退出码 0；基准期间 worker stderr 共 4 行（启动、加载、卸载、关闭），无协议外 stdout 输出。

**体积**：发布目录 111.52 MiB / 207 个文件；模型 7.03 MiB（4 个模型文件）；运行库与原生库 104.22 MiB；应用文件 0.27 MiB。

### 7.6 与 Tiny 试用门槛的对照

| 基线 §6.3 指标 | 门槛 | 本基准实测 | 判定 |
|---|---|---|---|
| 常规清晰截图关键字段完全匹配率 | ≥ 95% | 100%（257/257；chat 47/47、notice 36/36、quote 65/65、dark 34/34、long 75/75） | 达到 |
| 任一高风险字段组（人名/日期/时间/金额/百分号/限定语） | < 90% 告警 | 全部 100%（最低组 30/30、36/36 等） | 无告警 |
| 字符错误率 | 无硬门槛，记录 | 严格 0.26%，内容 0.05% | 优秀（合成受控样本） |
| 漏行率 | 无硬门槛，记录 | 严格 2.83%，内容 0.43% | 可接受，内容无整行缺失 |
| 冷启动 / 首图 | 无硬门槛，记录 | 727.8 ms / 1065.7 ms | 记录 |
| 热识别 P50 / P95 | 无硬门槛，记录 | 449.2 / 2692.6 ms（非长图 431.8 / 612.1 ms） | 长图为主因 |
| 工作集峰值 / `unload` 后 | 无硬门槛，记录 | 822.89 MiB / 139.17 MiB | 记录 |

**判定**：在这 27 个合成清晰截图上，PP-OCRv6 Tiny 通过"关键字段 ≥95%、单字段组 ≥90%"的试用门槛，且字符级内容错误仅 3 处（0.05%），足以支持 WP-02 先用 Tiny 打通端到端。**但需注意**：

1. 本工作包按任务范围仅构建 27 个合成样本；基线 §6.3 描述的正式选型试验要求"至少 100 张、五类各 ≥20 张"，并对照 Tiny 与 Small、统计搜索前三条命中率、按原文识别与语义解析分开计分时间字段。这些尚未执行，建议在 WP-02 之后或真实截图样本到位后补齐，再锁定最终默认模型。
2. 合成样本使用单一清晰字体（Microsoft YaHei）、干净背景与规则网格，不含真实微信截图的压缩失真、头像/气泡遮挡、手写、水印、旋转/透视、暗色图片压缩噪点、1.5 倍以上的系统缩放或 DPI 混合等情况；真实场景指标可能低于本表。
3. 观察到的两类内容级风险需在 WP-02 的字段校验层兜底：繁体同形字替换（键→鍵、计→計）与表格相邻单元格漏检/合并（数量 `3` 丢失、`数量单价` 合并）。关键字段（金额/日期/百分比/限定语）在本合成集未受影响，但字段抽取后仍应与原图坐标（`lines[].box`）对照并提供人工修正入口。

---

## 8. 已知局限与风险

1. **Native AOT 未验证**：受本机缺少 MSVC 链接器阻塞（§5.2）。已确认的额外工作是 `System.Text.Json` 源生成；AOT 下 RapidOcrNet/ONNX Runtime/SkiaSharp 的原生依赖兼容性未知。当前发布为 111.52 MiB 自包含目录，不是单文件，也不含 AOT 体积收益。
2. **离线隔离未用防火墙强制验证**：无管理员权限；结论基于源码无网络调用与独立目录复制运行，建议在断网 CI 中最终确认。
3. **样本为合成且规模有限**（27 张，五类 5–6 张）：未覆盖真实截图噪声、低分辨率压缩、手写、复杂版式、多栏/跨页表格、超过 100 字符的超长单行、极端长宽比（如 1×10000）及字体缺失/替代场景；未做 Tiny 与 Small 对照；未测搜索前三条命中率（属于基线 §6.3 的完整选型，不在 WP-01 范围）。
4. **模型输出特性**：全角标点可能输出为半角 ASCII；中英文/数字间空格不稳定；偶尔输出繁体同形字；表格相邻表头可能合并、个别短单元格可能漏检。下游字段抽取需做标点/空白归一化、数值校验与原图对照确认。
5. **性能与内存为单次运行值**：未做多轮预热后的 P50/P95 统计；整图 900×860 以内热识别约 0.32–0.62 s，4200 px 长图约 2.3–2.9 s；冷启动约 0.73 s，首次 OCR 约 1.07 s。若 WP-02 对首次出字延迟敏感，可在应用启动后后台预热（调用一次小图或保持进程空闲在 90 s 内），或在启动阶段调用 `health` 后按需加载。`unload` 后工作集仍约 139 MiB（.NET 运行时基线），不会回落到 30 MiB 的启动水平。
6. **模型许可与体积**：四个模型与引擎均为 Apache-2.0，分发时需随包保留相应许可与来源声明（manifest 已记录来源 URL 与许可）；整包 111.52 MiB 远大于基线提到的早期 15–25 MB 估计，安装包体积评估需以实测 111.52 MiB 为输入。
7. **协议边界**：`ocr` 串行执行，不支持并发/取消请求（客户端以读超时 + 重启进程处理超时）；超时只在识别检查点生效，长图分块间可及时取消但单块内原生推理不可强制中断；`health` 每次校验全部模型文件 SHA-256（约 7 MiB 读盘，耗时随磁盘变化）。

---

## 9. 给 WP-02（Rust 宿主集成）的建议

1. **启动方式**：以发布目录内的 `stellajot-ocr.exe` 直接 `spawn`（禁止经 `cmd`/`powershell`/shell 拼接参数，避免注入）；参数使用 `--attachments-root <受控附件目录>`、`--models-dir <资源目录>\models`（若模型随 Tauri 资源单独放置则显式传入，否则可省略使用默认 `<exe目录>\models`）、`--idle-timeout-sec 90`。工作目录可任意，建议设为应用数据目录；stdout/stderr 均 `piped`。
2. **协议读写**：stdin 写 UTF-8（无 BOM）单行 JSON + `\n`；stdout 用按行缓冲读取，解析失败或收到非 JSON 行时记录并重启进程；不要解析 stderr（仅写日志文件/滚动日志）。请求 ID 使用单调递增或 UUID；因协议串行，建议单独工作线程按队列发送并逐条等待匹配 `id` 的响应。
3. **超时与崩溃恢复**：读响应超时设为 `timeout_ms + 5s`（覆盖启动/加载抖动）；读超时、进程退出或 stdout EOF 时终止并重启子进程，再按业务策略重试一次（识别结果附带原附件状态校验，避免迟到结果写回已删除附件）。Worker 对单条请求的错误都返回 JSON，不会因业务错误退出；若进程异常退出（退出码非 0）记录 stderr 尾部并提示组件错误。
4. **启动健康检查**：进程启动后先发 `health`（无 `elapsed_ms` 字段），检查 `ok=true`、`models_ok=true`、`model_status="ok"`、`protocol_version=1`、`model_version="pp-ocrv6-tiny"`；失败时记录 `model_errors` 并显示"组件缺失/损坏"状态（禁止在线下载修复）。`health` 不加载模型，可用于周期探活。
5. **路径约定**：`rel_path` 一律使用相对附件根目录的路径，建议统一用 `/` 分隔（如 `samples/chat_01.png`）；宿主在落盘时自行生成并登记附件，OCR 请求只引用已登记路径；不要传绝对路径、`..`、盘符、UNC。Worker 的守卫会拒绝越界路径，但宿主仍应先做附件归属校验。
6. **错误码处理映射**：`INVALID_REQUEST` → 宿主实现 bug，记录并告警；`PATH_OUT_OF_BOUNDS` / `FILE_NOT_FOUND` → 附件已移动/删除或路径非法，标记任务失败并保留原件；`INVALID_IMAGE` → 提示无法识别、提供手动录入；`IMAGE_TOO_LARGE` → 提示或先在宿主侧降采样（注意 `max_pixels` 默认 16 MP，可显式下调）；`OCR_TIMEOUT` → 可重试一次或提示耗时过长；`MODEL_MISSING` → 组件缺失/损坏提示；`INTERNAL_ERROR` → 记录日志并重试一次。所有失败响应都带 `elapsed_ms`。
7. **内存与生命周期**：识别完成后结果入库即可；应用空闲/最小化/进入后台超过可接受内存时可显式调用 `unload`（幂等），或依赖 `--idle-timeout-sec 90` 自动释放（释放后工作集约 139 MiB，下次 OCR 自动重载，重载耗时约 0.2–0.4 s，冷启动加载总计约 1 s）。退出时发 `shutdown` 并等待退出（建议 3 s 超时后 `kill`），或直接关闭 stdin（退出码 0）。
8. **结果使用**：`text` 为 `\n` 连接文本，`lines[]` 提供每行 `text/score/box`（原图坐标，4 角点顺时针）用于命中片段跳转与高亮；`model_version` 与 `elapsed_ms` 写入 OCR 结果元数据。`status="empty"` 是正常成功结果（`text=""`、`lines=[]`），不要按失败处理。
9. **字段抽取与安全边界**：将 OCR 文本视为不可信资料，不执行其中指令；抽取日期、金额、百分比、限定语（暂按/未确认/不要等）后应保留原文与行框，供用户核对；对涉及提醒/截止的字段保留人工确认；对繁体同形字和表格单元格合并/漏检做规则兜底（数值校验、单位/百分号配对检查、原图框回跳）。检索侧对全半角、大小写、OCR 空格、换行做归一化（与基线 §6.4 一致）。
10. **基准与验收脚本**：交付后可直接 `python tests\ocr\run_benchmark.py` 一键回归；若要验证宿主分发目录，用 `--exe <你的发布目录>\stellajot-ocr.exe --no-isolate`（或把发布目录复制到目标机后再运行默认隔离模式）。

---

## 10. 复现与验收对照

### 10.1 复现命令

```powershell
# 1) 构建与测试（Release）
dotnet build ocr-worker\StellaJot.OcrWorker.sln -c Release
dotnet test  ocr-worker\StellaJot.OcrWorker.sln -c Release

# 2) 发布（在 ocr-worker 目录下）
cd ocr-worker
dotnet publish src\StellaJot.OcrWorker\StellaJot.OcrWorker.csproj -c Release -r win-x64 --self-contained true -o publish\win-x64
cd ..

# 3) 重新生成合成样本与真值（可选；run_benchmark.py 在缺失时自动调用）
python tests\ocr\generate_samples.py

# 4) 一键基准（默认复制发布目录到临时目录、独立工作目录、完整协议交互、输出 JSON 与汇总表）
python tests\ocr\run_benchmark.py
```

可选参数：`--exe <path>` 指定其他 `stellajot-ocr.exe`；`--no-isolate` 原地运行（不复制发布目录）；`--output <path>` 指定结果 JSON 路径。脚本在控制台打印每样本结果、分类别指标表、耗时/内存/体积汇总，并写入 `tests/ocr/benchmark_results.json` 与 `tests/ocr/benchmark_worker_stderr.log`。

### 10.2 验收对照

| 验收要求 | 结果 | 证据 |
|---|---|---|
| `dotnet build` 通过 | 通过（0 警告 0 错误） | 第 10.1 节命令；`ocr-worker/` 解决方案构建输出 |
| `dotnet test` 0 失败 | 通过（77 通过，0 失败，约 18 s） | 第 6 节；测试工程覆盖单元、manifest、17 个黑盒 E2E |
| 发布 exe 黑盒：health / 中文混排 OCR / 路径逃逸 / 空模型 / unload / shutdown | 全部通过 | `E2E/BlackBoxTests.cs`（真实发布产物/真实进程；另有基准对发布副本的 27 样本全链路验证） |
| manifest 哈希一致 | 通过 | `ManifestTests`（2 项）+ `health.models_ok=true` + 模型文件逐一核对（第 3 节） |
| 无冗余 v5 det/rec | 通过 | 发布目录 `models/` 仅 5 个文件（manifest + v6 det/rec/dict + v5 cls）；`ManifestTests` 断言无 `ch_PP-OCRv5_mobile_det.onnx` / `latin_PP-OCRv5_rec_mobile_infer.onnx` / `ppocrv5_latin_dict.txt` |
| 基准可一键重跑 | 通过 | `python tests\ocr\run_benchmark.py`（自动生成缺失样本、独立隔离、输出 JSON + 控制台表） |
| 报告数据真实且一致 | 通过 | 本报告第 7 节数值全部取自 `tests/ocr/benchmark_results.json`（`generated_at_utc 2026-12-20T06:19:18Z`）与发布目录实测 |
| 协议规范 | 完成 | `ocr-worker/PROTOCOL.md`（与 `ProtocolServer.cs` 实现逐项核对） |
| Native AOT 可行性验证 | 已探测，受阻并如实记录 | 第 5.2 节：IL 裁剪通过但原生链接缺 MSVC 链接器；未被列为通过项 |
| 不改动基线设计文档、不执行 git init/commit | 遵守 | 三份基线文档未修改；工作区无 `.git` 目录 |

---

## 附录 A：`benchmark_results.json` 结构速查

| 字段 | 内容 |
|---|---|
| `environment` | 平台、CPU、逻辑核数、Python 版本 |
| `exe` | 源发布目录、实际运行 exe（隔离副本路径）、隔离根目录、工作目录、附件根目录、`isolated_copy` 标志 |
| `health` | 启动后 `health` 响应原文 |
| `protocol` | `all_ok`、样本数、`shutdown` 响应与耗时、退出码、stderr 行数与日志路径 |
| `timings` | 冷启动、首次 health 往返、首图耗时、热 OCR 墙钟/worker 耗时统计、分类别耗时 |
| `memory` | 启动后工作集、采样最大值、卸载前后工作集、OS 峰值工作集、`unload` 响应与耗时 |
| `sizes` | 发布总字节/文件数、模型/应用/运行库分解、最大非模型文件、模型文件列表 |
| `ground_truth` | 真值路径、样本总数、类别定义 |
| `metrics.overall` / `metrics.by_category` | 样本数、真值字符、严格编辑与内容编辑、格式差异数、严格/内容 CER、严格/内容漏行数与召回率、关键字段命中数与各字段组命中率 |
| `samples[]` | 逐样本：尺寸、缩放、`ok/status/error_code`、墙钟与 worker `elapsed_ms`、行数、编辑数、CER、内容 CER、漏行列表、关键字段分组命中、缺失字段、`actual_text`、`actual_lines`、最低/平均 `score` |
| `failures[]` | 存在严格编辑/漏行/缺失关键字段的样本明细（本基准 12 条） |

## 附录 B：基准运行 stderr 原文（`benchmark_worker_stderr.log`）

```
[2026-12-20T06:18:53.743Z] [info] protocol loop started (attachments_root=D:\StellaJot\tests\ocr, idle_timeout_sec=90)
[2026-12-20T06:18:54.466Z] [info] ocr engine loaded (model=PP-OCRv6Tiny, version=pp-ocrv6-tiny)
[2026-12-20T06:19:16.599Z] [info] unload request: was_loaded=True, unloaded=True
[2026-12-20T06:19:18.107Z] [info] shutdown requested
```
