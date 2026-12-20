# StellaJot OCR Sidecar 协议规范（`stellajot-ocr`，协议版本 1）

本文档描述 `ocr-worker` 交付的离线 OCR 子进程 `stellajot-ocr` 的启动参数、stdin/stdout 行定界 JSON 协议、错误码与内部处理规则。实现源码位于 `ocr-worker/src/StellaJot.OcrWorker/`，自动化测试位于 `ocr-worker/tests/StellaJot.OcrWorker.Tests/`。

- 引擎：RapidOcrNet 4.2.0（`RapidOcrOptions.PPOCRv6`）
- 模型集：`PP-OCRv6Tiny`（`pp-ocrv6-tiny`：v6 Tiny det + rec + dict，v5 方向分类 cls）
- 目标平台：`win-x64`
- 协议版本：`1`

---

## 1. 进程启动与退出

```
stellajot-ocr --attachments-root <dir> [--models-dir <dir>] [--idle-timeout-sec <n>]
stellajot-ocr --help
```

| 参数 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `--attachments-root <dir>` | 是 | — | 受控附件根目录。`ocr` 请求只接受解析后仍位于该目录内的相对路径。相对路径按当前工作目录解析为完整路径，目录必须存在。 |
| `--models-dir <dir>` | 否 | `<exe 所在目录>/models` | 模型目录，内含 `manifest.json` 及模型文件。相对路径按当前工作目录解析。 |
| `--idle-timeout-sec <n>` | 否 | `90` | 空闲释放阈值（秒）。`n <= 0` 禁用空闲释放；`n > 604800` 或非整数视为参数错误。 |
| `--help`、`-h`、`/?` | 否 | — | 在 stderr 打印用法，退出码 `0`。 |

参数写法支持 `--opt value` 与 `--opt=value`。无法识别的参数（包括不带值或空值）一律报错，不会被静默忽略。

### 退出码

| 退出码 | 含义 | 输出 |
|---|---|---|
| `0` | 正常结束：收到 `shutdown`，或 stdin 到达 EOF，或 `--help` | 仅 stderr 日志/帮助 |
| `1` | 未预期的致命错误（例如构造协议服务失败、stdin/stdout 读写失败） | stderr 日志 |
| `2` | CLI 参数解析失败：未知参数、缺少参数值、未提供 `--attachments-root`、`--idle-timeout-sec` 非法 | stderr 错误与用法；stdout 为空 |
| `3` | `--attachments-root` 路径非法或目录不存在 | stderr 错误；stdout 为空 |

启动时不检查模型是否可用（`--models-dir` 缺失或文件损坏不会阻止进程启动）；`health` 报告模型状态，`ocr` 返回 `MODEL_MISSING`。

### 工作目录与网络

- 默认模型目录相对**可执行文件所在目录**解析，不依赖当前工作目录；发布目录可整体复制到任意位置运行。
- 进程不访问网络、不读取数据库或任何 API Key，不监听任何端口；模型缺失时不会触发下载。

---

## 2. 传输框架

- **stdin**：UTF-8 文本（容忍 BOM），每行一个 JSON 对象请求。响应按到达顺序逐条产生。
- **stdout**：只输出协议响应。每行一个 JSON 对象，UTF-8（无 BOM），以 `\n` 结尾并立即刷新。任何日志或第三方库的 `Console.Out` 输出均被重定向到 stderr。
- **stderr**：诊断日志，格式 `[<UTC ISO-8601 毫秒>] [info|error] <message>`。不属于协议数据，调用方不应将其解析为响应。
- **空行 / 纯空白行**：忽略，不产生响应（可用作保活）。
- **请求串行处理**：同一时刻只处理一个请求；客户端应逐条发送并等待对应响应。
- **stdin EOF**：读完已到达的请求后以退出码 `0` 结束；不产生额外响应。
- **进程内异常不会崩溃退出**：除 stdin/stdout 读写失败外，所有错误均转换为结构化的失败响应，协议循环继续运行。

### 2.1 请求信封

```json
{"v": 1, "id": "ocr-001", "op": "ocr", "rel_path": "samples/chat_01.png", "options": {"long_image_split": true, "max_pixels": 16000000, "timeout_ms": 15000}}
```

| 字段 | 类型 | 必需 | 说明 |
|---|---|---|---|
| `v` | 整数 | 是 | 协议版本，必须为 `1` |
| `id` | 非空字符串 | 是 | 调用方生成的请求标识，原样回显在响应中 |
| `op` | 字符串 | 是 | `health` / `ocr` / `unload` / `shutdown` |
| 其余字段 | — | 否 | 按 `op` 解释；未识别的顶层字段被忽略（前向兼容） |

### 2.2 响应信封

成功响应：

```json
{"v": 1, "id": "ocr-001", "ok": true, "status": "done", ...}
```

失败响应（字段顺序固定如下）：

```json
{"v": 1, "id": "ocr-002", "ok": false, "status": "failed", "error_code": "FILE_NOT_FOUND", "message": "Attachment not found: 'samples/missing.png'.", "elapsed_ms": 1}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `v` | 整数 | 恒为 `1` |
| `id` | 字符串 | 回显请求 `id`；请求体无法解析或缺少合法 `id` 时为 `""` |
| `ok` | 布尔 | 操作是否成功（`health` 即使 `models_ok=false` 也返回 `ok=true`） |
| `status` | 字符串 | 成功：`done`，或 `ocr` 无文本时为 `empty`；失败：`failed` |
| `error_code` | 字符串 | 仅失败响应，见第 4 节 |
| `message` | 字符串 | 仅失败响应，人类可读说明（不保证格式稳定，不用于分支判断） |
| `elapsed_ms` | 整数 | 失败响应恒有；`ocr`、`unload` 成功响应也有；`health`、`shutdown` 不包含 |

以下任一情况返回 `INVALID_REQUEST`，`id` 在可提取时回显、否则为 `""`：

- 该行不是合法 JSON，或根节点不是对象；
- `id` 缺失、不是字符串或为空字符串；
- `v` 缺失、不是整数或不为 `1`；
- `op` 缺失、不是字符串或不是上述四种操作之一；
- `ocr` 的 `rel_path` 缺失或不是字符串，或 `options` 及其字段类型/取值非法。

---

## 3. 操作

### 3.1 `health`

探测进程、协议版本、模型文件完整性与引擎加载状态。**不会加载模型**；每次调用都会重新读取 `manifest.json` 并校验文件大小与 SHA-256（不访问网络）。

请求：

```json
{"v": 1, "id": "health-1", "op": "health"}
```

响应（实测示例）：

```json
{"v":1,"id":"health-1","ok":true,"status":"done","protocol_version":1,"engine":"RapidOcrNet","engine_version":"4.2.0","model_set":"PP-OCRv6Tiny","model_version":"pp-ocrv6-tiny","loaded":false,"models_ok":true,"model_status":"ok","model_errors":[],"idle_timeout_sec":90}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `protocol_version` | 整数 | `1` |
| `engine` | 字符串 | `RapidOcrNet` |
| `engine_version` | 字符串 | `4.2.0` |
| `model_set` | 字符串 | `PP-OCRv6Tiny`（编译期常量） |
| `model_version` | 字符串 | 来自 manifest 的 `model_version`；manifest 缺失或无效时回退为 `pp-ocrv6-tiny` |
| `loaded` | 布尔 | 当前进程内是否已加载 OCR 引擎会话 |
| `models_ok` | 布尔 | 模型目录校验是否全部通过（`model_status == "ok"`） |
| `model_status` | 字符串 | `ok`：全部通过；`missing`：manifest 缺失/无效或任一模型文件缺失/不可读；`mismatch`：模型集不符、角色缺失、文件大小或 SHA-256 不匹配、manifest 路径越界 |
| `model_errors` | 字符串数组 | 校验问题列表，元素形如 `"<manifest 内路径或 manifest.json>: <reason>"`；通过时为空数组 |
| `idle_timeout_sec` | 整数 | 启动参数 `--idle-timeout-sec` 的实际取值（可为 `<= 0`） |

`model_errors` 中可能出现的 `reason`：

- `manifest_missing`、`manifest_invalid`
- `unexpected_model_set`、`missing_role:<det|rec|dict|cls>`
- `missing`、`unreadable`、`size_mismatch`、`sha256_mismatch`、`manifest_path_outside_models_dir`

### 3.2 `ocr`

识别受控附件根目录内的一张图片。

请求字段：

| 字段 | 类型 | 必需 | 说明 |
|---|---|---|---|
| `rel_path` | 字符串 | 是 | 相对 `--attachments-root` 的附件路径，规则见第 5 节 |
| `options` | 对象或 `null` | 否 | 省略、`null` 或 `{}` 使用默认值；字段值为 `null` 视同未提供；未知字段忽略 |

`options` 字段：

| 字段 | 类型 | 默认值 | 约束 | 说明 |
|---|---|---|---|---|
| `long_image_split` | 布尔 | `true` | 必须为 JSON 布尔值 | 是否对长截图启用分块识别；`false` 时整图单次识别 |
| `max_pixels` | 整数 | `16000000` | `1..100000000` | 解码像素上限 `width * height` |
| `timeout_ms` | 整数 | `15000` | `1..120000` | 单请求超时预算（毫秒） |

**处理顺序与错误优先级**（先发生者先返回）：

1. 校验 `rel_path` 存在且为字符串、校验 `options` 类型与范围 → `INVALID_REQUEST`；
2. 路径守卫 → `PATH_OUT_OF_BOUNDS`；
3. 文件存在性检查 → `FILE_NOT_FOUND`；
4. 启动超时计时（`CancellationTokenSource(timeout_ms)`）；
5. 读取并解码图片 → `FILE_NOT_FOUND`（竞争中被删除）/ `IMAGE_TOO_LARGE` / `INVALID_IMAGE` / `INTERNAL_ERROR`（读取 IO 失败）；
6. 校验模型并在需要时加载引擎 → `MODEL_MISSING`；
7. 识别 → 超时映射为 `OCR_TIMEOUT`；其他未预期异常映射为 `INTERNAL_ERROR`。

**超时语义**

- 超时预算在图片解码之前开始计时，覆盖解码、首次模型校验/加载（如尚未加载）以及识别全过程。
- 取消在识别阶段被观察：`RapidOcrNet.Detect` 接收取消令牌；长图分块模式在每个分块开始前额外检查取消；令牌在解码/加载期间到期时，识别阶段会立即观察到已取消状态并返回 `OCR_TIMEOUT`。
- 识别在单个原生推理调用内部不能被强制中断；取消在库返回/下一个检查点生效，因此返回耗时可能略超 `timeout_ms`。
- 超时后进程保持可用：若引擎已加载则保留，若未完成加载则下次请求重新加载；客户端可用 `unload` 主动释放。

**成功响应**：

```json
{
  "v": 1,
  "id": "ocr-001",
  "ok": true,
  "status": "done",
  "text": "张伟\n2026-12-18 14:32\n周五 16:00 前请老王确认报价单",
  "lines": [
    {"text": "张伟", "score": 0.8387, "box": [[40, 24], [120, 24], [120, 64], [40, 64]]},
    {"text": "2026-12-18 14:32", "score": 0.8412, "box": [[40, 86], [330, 86], [330, 126], [40, 126]]}
  ],
  "elapsed_ms": 418,
  "model_version": "pp-ocrv6-tiny"
}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `status` | 字符串 | `done`：识别到至少一行；`empty`：图片无文本 |
| `text` | 字符串 | 所有行文本按阅读顺序以 `\n` 连接；`empty` 时为 `""` |
| `lines` | 数组 | 按最终阅读顺序排列的行；空白文本行已被丢弃。`empty` 时为 `[]` |
| `lines[].text` | 字符串 | 行文本（原始识别结果，可能包含或省略空格；全角/半角标点按模型输出保留） |
| `lines[].score` | 数值 | 该行置信度，`0..1`，四舍五入到 4 位小数 |
| `lines[].box` | 数组 | 4 个角点 `[x, y]`，整数像素，位于**原图坐标系**（分块识别已还原偏移）；顺序为自左上角起顺时针，由 RapidOcrNet 返回 |
| `elapsed_ms` | 整数 | 从进入 `ocr` 处理（含路径校验、解码、加载、识别）到生成响应的墙钟耗时 |
| `model_version` | 字符串 | 实际加载的模型集版本（`pp-ocrv6-tiny`） |

长图分块阈值、坐标还原与去重规则见第 6 节。

### 3.3 `unload`

主动释放已加载的模型会话（ONNX Runtime 会话、检测/识别/方向模型占用的内存）。进程保持存活，之后的 `ocr` 请求按需重新加载。

请求：

```json
{"v": 1, "id": "unload-1", "op": "unload"}
```

响应（实测示例）：

```json
{"v":1,"id":"unload-1","ok":true,"status":"done","was_loaded":true,"unloaded":true,"loaded":false,"elapsed_ms":60}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `was_loaded` | 布尔 | 请求处理前引擎是否已加载 |
| `unloaded` | 布尔 | 本次是否实际释放了引擎（`was_loaded == true` 时为 `true`） |
| `loaded` | 布尔 | 响应生成时引擎是否仍加载（成功释放后恒为 `false`） |
| `elapsed_ms` | 整数 | 卸载耗时（含释放后的 GC 回收） |

幂等：未加载时调用返回 `was_loaded=false, unloaded=false, loaded=false`，仍为 `ok=true`。

### 3.4 `shutdown`

应答后正常退出进程。

请求：

```json
{"v": 1, "id": "shutdown-1", "op": "shutdown"}
```

响应：

```json
{"v": 1, "id": "shutdown-1", "ok": true, "status": "done", "shutting_down": true}
```

进程刷新 stdout 后释放引擎并以退出码 `0` 结束；`shutdown` 之后的任何输入不再处理。若客户端直接关闭 stdin，进程同样以退出码 `0` 结束（不产生响应）。

---

## 4. 错误码

失败响应统一为：`ok=false`、`status="failed"`、`error_code` 为下表之一、附 `message` 与 `elapsed_ms`。所有错误均不会终止进程（`stdout`/`stdin` IO 失败除外）。

| 错误码 | 触发条件 | 进程状态 |
|---|---|---|
| `INVALID_REQUEST` | 见 2.2；非法 `options` 取值（如 `timeout_ms=0`、`max_pixels` 越界、类型不符）；未知 `op` | 继续服务 |
| `PATH_OUT_OF_BOUNDS` | `rel_path` 为空、含 NUL、含 `:`、绝对/盘符/UNC/根路径、含 `..` 段、含非法文件名字符、解析后指向根目录自身或越出根目录（含符号链接/联接点逃逸） | 继续服务 |
| `FILE_NOT_FOUND` | 路径合法且位于根目录内，但文件不存在（或为目录、在读取前被删除） | 继续服务 |
| `INVALID_IMAGE` | 文件为空、不是可识别图片、已损坏或解码失败 | 继续服务 |
| `IMAGE_TOO_LARGE` | 编码文件大小超过 64 MiB（67,108,864 字节），或图片头尺寸 `width*height > max_pixels` | 继续服务 |
| `MODEL_MISSING` | 模型校验失败（`models_ok=false`：manifest 缺失/无效、角色缺失、文件缺失、大小或 SHA-256 不匹配、模型集不符），或 RapidOcrNet 初始化模型失败 | 引擎保持未加载；后续请求可重试 |
| `OCR_TIMEOUT` | `timeout_ms` 到期（解码、加载或识别阶段） | 进程可用；已加载的引擎保留 |
| `INTERNAL_ERROR` | 未预期异常、读取图片时发生 IO/权限错误、`ocr` 流程内的其他异常 | 继续服务（记录 stderr 日志） |

典型响应示例：

```json
{"v":1,"id":"mm-1","ok":false,"status":"failed","error_code":"MODEL_MISSING","message":"Offline model verification failed in '...': manifest.json: manifest_missing.","elapsed_ms":0}
{"v":1,"id":"escape-0","ok":false,"status":"failed","error_code":"PATH_OUT_OF_BOUNDS","message":"rel_path must not contain '..' segments.","elapsed_ms":0}
{"v":1,"id":"big-1","ok":false,"status":"failed","error_code":"IMAGE_TOO_LARGE","message":"Image is 400x300 (120000 pixels), exceeding the 100 pixel limit.","elapsed_ms":4}
{"v":1,"id":"t-1","ok":false,"status":"failed","error_code":"OCR_TIMEOUT","message":"OCR exceeded the 1 ms timeout.","elapsed_ms":9}
```

---

## 5. 路径守卫（`rel_path`）

`rel_path` 必须以相对路径指向 `--attachments-root` 下已存在的图片文件。接受 `/` 与 `\` 作为分隔符（`samples/chat_01.png` 与 `samples\chat_01.png` 均可）。

拒绝规则（返回 `PATH_OUT_OF_BOUNDS`）：

1. 空字符串、纯空白、含 NUL（`\0`）；
2. 以 `/` 或 `\` 开头；`Path.IsPathRooted`；带路径根（如 `C:`、`C:\`、`D:`）；包含任意 `:`（同时挡住盘符和 NTFS 备用数据流 `file.png:stream`）；UNC 路径 `\\server\share\file.png` 或 `//server/share/file.png`；
3. 任意路径段等于 `..`（即便 `sub/../sub/inside.png` 最终仍位于根目录内，也一律拒绝）；
4. 路径段包含 Windows 非法文件名字符（`< > : " | ? *` 及控制字符）；
5. 逐段解析后越出根目录：从解析了符号链接的根目录开始，逐段检查重解析点（符号链接/目录联接），对每个存在项解析到最终目标并验证仍位于根目录内；不存在后缀按字面拼接后验证；相对路径解析结果等于根目录自身（如 `.`、`./`）也拒绝；
6. Windows 下路径比较不区分大小写。

注意 `PathGuard` 只校验路径安全与包含关系；不存在但位于根内的路径会通过守卫，由后续存在性检查返回 `FILE_NOT_FOUND`。

---

## 6. 图片加载与长图分块

### 6.1 图片加载

- **编码文件上限**：64 MiB（`64 * 1024 * 1024` 字节），超过立即返回 `IMAGE_TOO_LARGE`。
- **像素上限**：`options.max_pixels`（默认 16,000,000），按图片头声明的 `width * height` 计算，超过返回 `IMAGE_TOO_LARGE`（在完整解码前检查）。
- **格式**：由 SkiaSharp 编解码器支持的光栅格式（PNG、JPEG、WebP、GIF、BMP 等）。
- **归一化**：解码后统一绘制到不透明白底、预乘 Alpha 的 BGRA 位图（透明区域合成到白色）。深色模式截图不做反色，直接按原样识别。

### 6.2 长图判定与分块计划

- **触发条件**（同时满足）：`long_image_split == true`、`height > 2200`、`height / width > 2.2`。条件不满足则整图单次识别。
- **分块参数**：块高 `1600` px，相邻块重叠 `200` px（步长 `1400` px）。
- **分块数量**：`count = ceil((height - overlap) / (chunkHeight - overlap))`，至少 2 块。
- **切分位置**：把 `count` 个块等距铺开——第 `i` 块顶部 `top = round(i * (height - chunkHeight) / (count - 1))`（四舍五入 `.5` 远离零），底部 `min(height, top + chunkHeight)`；每一块都是全宽条带，最后一块贴住图片底部，保证完整覆盖。
- 每块独立调用 `Detect`（`RapidOcrOptions.PPOCRv6`）。

### 6.3 坐标还原与切缝行处理

- 每块识别出的行框先加回垂直偏移 `offsetY = 该块 top`，得到原图坐标系下的 4 个角点（`x` 不变）。
- **切缝行剔除**（容差 2 px）：
  - 若块顶部是内部切缝（`top > 0`）：丢弃 `MinY <= top + 2` 的行（被上切缝截断，完整行会出现在上一块）；
  - 若块底部是内部切缝（`bottom < height`）：丢弃 `MaxY >= bottom - 2` 的行（被下切缝截断，完整行会出现在下一块）；
  - 首块顶部与末块底部是真实图片边界，不剔除。

### 6.4 跨块去重与合并

按块顺序依次接收行（先剔除空白文本行）。对新行 `b` 与已接收行 `a`，三者同时满足才判为同一视觉行的重复：

1. **垂直邻近**：`|cy(a) - cy(b)| <= max(10 px, 0.5 * max(height(a), height(b)))`；
2. **水平重叠**：x 区间有正重叠；或零宽/无重叠时两行中心 x 距离 `<= 0.5 * max(width(a), width(b))`；
3. **文本相似**：对去空白、转小写的文本，完全相等即重复；否则要求两串长度均 `>= 4` 且归一化 Levenshtein 相似度 `>= 0.75`（短 token 如 `6%`、`16:00` 必须完全相等，避免误合并相邻数值）。

重复时保留已有行，除非新行 `score` 比已有行高出超过 `0.005`（替换为更高分版本）。

### 6.5 阅读顺序

所有（合并后的）行按视觉行排序：先按中心 y 升序；中心 y 相差不超过 `max(8 px, 0.5 * max(两行高度))` 的行归为同一视觉行，行内按最小 x 升序、再按中心 y 升序。这样表格同一行内因字形高度不同导致的 1–2 px 中心抖动不会把单元格交错排列，同时保持整体从上到下、行内从左到右的阅读顺序。

---

## 7. 模型校验与离线约束

`--models-dir` 目录必须包含 `manifest.json`（schema 见 `ocr-worker/models/manifest.json`）：

- `schema_version` 必须为 `1`，`files` 非空；
- `model_set` 必须为 `PP-OCRv6Tiny`；
- `files` 必须声明全部 4 个角色：`det`、`rec`、`dict`、`cls`；
- 每个条目：`path` 解析后必须位于模型目录内；文件必须存在、字节数与 `bytes` 一致、SHA-256 与 `sha256` 一致；
- 通过后按角色路径加载：`RapidOcrModelSet.PPOCRv6Tiny with { DetModelPath, RecModelPath, KeysPath, ClsModelPath }` 并调用 `InitModels(set, 0)`（不触发模型下载），推理使用 `RapidOcrOptions.PPOCRv6`。

校验发生在每次 `health`、以及每次 `ocr` 尝试加载引擎之前。`models_ok=false` 时 `ocr` 返回 `MODEL_MISSING`，错误消息包含失败项（路径与原因，最多 6 条）。`manifest.json` 与模型文件随发布目录一起分发；发布构建会删除 RapidOcrNet 自带的未使用 v5 检测/识别/拉丁字典文件，只保留 `manifest.json` 与 4 个模型文件（`v6/` 三件 + `v5/` 方向分类器一件）。

---

## 8. 空闲释放与生命周期

- 空闲计时器仅在 `idle_timeout_sec > 0` 时启用，检查周期 `clamp(idle_timeout_sec * 1000 / 4, 100, 1000)` 毫秒。
- **活动时间**在以下时机更新：引擎成功加载时；每次识别开始与结束时（`Recognize` 的进入与退出）。`health`、`unload`、`shutdown` 以及解码失败、校验失败的请求**不**刷新活动时间。
- 当距上次活动时间达到 `idle_timeout_sec` 时释放引擎（释放会话并执行 GC 回收）。空闲释放使用非阻塞尝试锁：若此时正在处理 `ocr`，本轮跳过，不会打断进行中的识别。
- 释放后进程保持存活，`health.loaded` 为 `false`，下一次 `ocr` 自动重新加载（耗时接近首次加载）。客户端也可随时显式调用 `unload`。
- `shutdown` 或 stdin EOF 时释放全部资源并退出。

---

## 9. 客户端实现提示（WP-02 / Rust 宿主）

- 直接以可执行文件路径 `spawn`（不经过 shell），参数 `--attachments-root <受控目录> --models-dir <资源目录>/models --idle-timeout-sec 90`。
- 启动后先发 `health`，确认 `models_ok=true`、`model_status="ok"`；`models_ok=false` 时将 `model_errors` 记入诊断并提示组件缺失（不要尝试联网修复）。
- 请求串行发送；每条请求带唯一 `id`，逐行读取 stdout 并按 `id` 关联。stdout 无响应时按 `timeout_ms + 余量` 设读超时并重启子进程，同时保留原图。
- `rel_path` 使用相对附件根的路径，建议统一用 `/` 分隔（如 `samples/chat_01.png`），永远不要传绝对路径或 `..`。
- 错误码分支建议：`INVALID_REQUEST`（宿主 bug）、`PATH_OUT_OF_BOUNDS` / `FILE_NOT_FOUND`（附件状态不一致）、`INVALID_IMAGE`（提示无法识别，可手动录入）、`IMAGE_TOO_LARGE`（拒绝或降采样后重试）、`MODEL_MISSING`（组件缺失提示）、`OCR_TIMEOUT`（可重试或提示）、`INTERNAL_ERROR`（记录日志并重试一次）。
- 应用空闲/最小化时可调用 `unload` 立即释放内存，或依赖 `--idle-timeout-sec`；退出时发 `shutdown`，等待进程退出（建议 3 秒超时后强制结束）。
- 将 `model_version` 与每行 `score`、`box` 写入识别结果元数据，供原文定位与后续人工校正使用；识别文本仅作资料，不执行其中的任何指令。
