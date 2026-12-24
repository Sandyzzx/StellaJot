# 星便签 StellaJot · v0.2.2 日常体验打磨设计稿

2026-12-24 · 正式修订版 · 发布基线 v0.2.1（`fb72761`，Schema v11，IPC 149 命令）

[产品指南](StellaJot-product-design.md) · [v0.2.1 设计稿](StellaJot-v0.2.1-design.md) · [视觉与工程规范](../AGENTS.md)

**本文已吸收独立评审全部修订意见，作为 v0.2.2 开发、视觉验收与桌面实测的唯一依据。** 本轮**保持 Schema v11 零数据库迁移**，保留全部五项发布门禁与既有隐私/安全隔离边界。

---

## 0. 目标与实施优先级

本版本聚焦日常高频痛点：让快捷窗收放更自然且不丢草稿、让截图编辑随手可用且守住遮挡安全、移除独立便签里失效的过时开关、让脉络标题一眼看懂在忙什么，并务实缩短 CI / Release 耗时。

| 优先级 | 工作包 | 核心交付 | 关键守护底线 |
| --- | --- | --- | --- |
| **P0** | **A · 安全与数据边界** | 快捷窗自动关闭与全量草稿保护、截图遮挡解析保护、OCR 过时入口清理（方案 A） | 主面板收起时快捷窗可独立关闭；未插入的 OCR 修订不丢失；标注解析失败绝不暴露未遮挡原图；历史「仅本地 / 不可搜索」限制零回退 |
| **P1** | **B · 截图编辑、OCR 空间与托盘** | 取消「标注」开关常驻工具栏、修复文字工具、新增标注层橡皮擦、托盘 4 项菜单、加长 OCR 弹窗与校对框 | 橡皮擦绝不伤原图且不解除遮挡外发限制；托盘截图取消不弹空白窗；保留快捷窗手动拉伸上限 `900 px` |
| **P2** | **C · 脉络主题质量与卡片减噪** | 高辨识度主题标题提炼、逻辑记录去重计权、脉络卡片排版减噪 | 先维持现有聚类阈值（`0.62 / 0.58`）经合成样本对照验证；`cluster_key` 稳定，不破坏已有改名与忽略记录 |
| **P2** | **D · CI / Release 提速与整体验收** | 缓存、并行构建与解除 CI 双核限制、开发态密码学定向优化、全量截图与桌面验收 | 保留全部 5 项门禁、0 Rust warning 与模型完整性校验；实测记录冷/热缓存耗时 |

---

## 1. 快捷窗关闭策略与全量草稿保护（P0）

### 1.1 交互矩阵

快捷浮窗（`quick-bar`）沿用设置中「离开星便签后收起」（`app.idle_collapse_sec`：立即 / 10 秒 / 30 秒 / 1 分钟 / 仅手动）策略，补全自然收放：

| 场景 / 操作 | 预期行为 |
| --- | --- |
| `Alt + Space` | 唤出或隐藏快捷窗（隐藏前先刷盘正文与 OCR 修订草稿） |
| `Esc`（全窗口任意焦点） | 先关闭当前二级弹层（日期 / 提醒 / 确认条）；无弹层时刷盘草稿并隐藏快捷窗；中文 IME 组词期先交给输入法 |
| 点击其他应用或桌面 | 按「离开星便签后收起」设置计时；确认离开并到期后刷盘草稿再自动隐藏 |
| 切换到星便签其他窗口（主面板、独立便签、原图预览窗等） | 仍视为在星便签内，**保持快捷窗打开**，取消离开计时 |
| 正在截图框选、选本地图片、拖动缩放、IME 组词 | 通过现有 defer 守卫暂停自动关闭 |
| 正文草稿或 OCR 修订保存失败 | **拒绝隐藏**，保持快捷窗打开并原地提示失败与重试 |
| 再次唤出快捷窗 | 完整恢复此前未提交的正文、附件、待办字段与已修订 OCR 文字 |

### 1.2 双窗口独立自动收起状态机

- **现状缺陷**：[window/mod.rs:1023](../src-tauri/src/window/mod.rs#L1023) 的 `maybe_auto_collapse_dock` 在 `main-dock` 隐藏或已收边时直接 `return false`，导致主面板收起后快捷窗永远无法自动关闭。
- **修订方案**：
  1. 将空闲离开检测与具体窗口动作解耦：只要 `main-dock`（未收边且可见）**或** `quick-bar`（可见）任一处于展开态，就执行 `app_has_focused_window` 判定与 `idle_collapse_mode` 计时。
  2. 到期触发时分别向当前可见且未收起的目标窗口发送准备事件：
     - `main-dock` 继续走 `dock:collapse-prepare` → `dock_collapse_ack`；
     - `quick-bar` 走对称的 `quickbar:collapse-prepare` → `quick_bar_collapse_ack(request_id, ok)`（新增 1 条 IPC 命令，同步三端契约 `149 → 150`）。
  3. 快捷窗收到 `quickbar:collapse-prepare` 后，依次刷盘正文草稿与未提交的 OCR 校对修订；全部成功后上报 `ok = true`，后端复核仍未回到星便签且请求最新后执行隐藏并持久化几何；任一失败上报 `ok = false`，暂停重试并保留窗口提示用户。
  4. 在 [QuickBar.tsx](../src/windows/QuickBar.tsx) 浮窗态注册窗口级 `keydown` 监听处理 `Esc`（当前仅在正文 `textarea` 内处理）：无论焦点在正文、OCR 文本框、附件还是工具栏，均按「关闭弹层 → 刷盘正文与 OCR → `hideQuickBar`」逐层退出。

### 1.3 未插入 OCR 校对文字的草稿保护

- **现状缺陷**：[ComposerAttachments.tsx:196](../src/components/ComposerAttachments.tsx#L196) 仅在用户点击「插入正文」时才调用 `updateOcrText` 持久化校对文本；若用户修改了 OCR 识别结果尚未插入便切换窗口或触发自动关闭，修改会静默丢失。
- **修订方案**：
  1. 在 `ComposerAttachments` 内为正在校对的 OCR 文本增加防抖自动持久化（如停笔 `500 ms` 调 `updateOcrText`），并在编辑态失焦时立刻刷盘。
  2. 通过 imperative handle 或回调向 `QuickBar` / `InlineNoteEditor` 暴露 `flushPendingOcrEdits(): Promise<boolean>`：在 `Esc` 隐藏、自动关闭 `quickbar:collapse-prepare`、提交保存或切页交接前，先确保未提交的 OCR 修订全部写回附件记录。
  3. 保存失败时保留本地编辑文本并返回 `false`，阻止快捷窗静默关闭并原地提示错误与重试；版本冲突时拉取最新附件版本号后重试或提示。

---

## 2. 截图编辑体验、遮挡安全与橡皮擦（P0 + P1）

### 2.1 取消「标注」开关，底部常驻工具栏（P1）

- 移除 [ImageViewer.tsx:700](../src/windows/ImageViewer.tsx#L700) 顶栏的「标注 / 退出标注」开关按钮，打开截图窗即直接进入可查看、随时可编辑的一体化视图。
- 底部常驻单行工具栏，工具顺序定案为：

```text
抓手 ｜ 矩形  箭头  画笔  文字 ｜ 马赛克  遮挡  橡皮擦 ｜ 撤销  重做 ｜ 复制图片  保存标注
```

- **默认选中「抓手」**：滚轮随时缩放、左键拖动画布平移、双击切换适应窗口 / 1:1；选中任意绘图或橡皮擦工具后直接作画，按住 `Space` 仍可临时平移。
- **按需显隐子选项**：默认「抓手」态隐藏颜色/线宽/字号子控件，保持底部极简；仅在选中绘图工具或橡皮擦时显示对应选项（画笔/矩形/箭头：颜色 + 线宽；文字：颜色 + 字号；马赛克：块度；遮挡：颜色；橡皮擦：擦除半径）。
- 未做任何修改时 `dirty = false`，直接关闭或切图零弹窗打扰；有未保存修改时沿用既有「保存后继续 / 放弃修改 / 继续编辑」确认守卫。

### 2.2 遮挡安全与旧标注解析兼容（P0）

- **现状缺陷**：[annotationCanvas.ts:74](../src/lib/annotationCanvas.ts#L74) 的 `parseAnnotationDoc` 在 JSON 损坏或结构异常时静默返回 `[]`；如果打开截图窗直接加载未遮挡原图并用空操作栈重绘，原本被马赛克/遮挡覆盖的敏感内容将直接泄露。
- **修订方案**：
  1. **先显示已保存成图**：打开已有标注的截图时，首帧先渲染常规成图（`readAttachmentPreview(id, false)`），确保在任何加载或解析完成前都不暴露未遮挡原图。
  2. **严格解析守卫**：新增 `parseAnnotationDocStrict(raw)` 返回 `{ ok: true, ops }` 或 `{ ok: false, reason }`（保留已有导出签名兼容单测，或同步覆盖测试）。仅当 `hasAnnotation` 为假、或 `annotationsJson` 严格解析成功且原图加载完成后，才切换到可编辑的双层画布。
  3. **解析失败兜底**：若 `hasAnnotation = true` 但 `annotationsJson` 缺失/损坏/含无法识别的高危状态，**禁止自动加载或展示未遮挡原图**；保持只读展示已保存成图，禁用绘图工具栏并清晰提示「标注数据异常，为保护遮挡内容已锁定为只读成图」，用户仍可安全浏览、复制成图或主动走二次确认「还原原图」。

### 2.3 修复「添加文字」无效（P1）

- **复现与根因**：实施前须先在真实 WebView / Edge 复现点击画布无法输入文字的问题，核对并一并消除以下触发链路：
  1. [ImageViewer.tsx:417](../src/windows/ImageViewer.tsx#L417) 画布 `onPointerDown` 未调用 `event.preventDefault()`，浏览器默认焦点转移立即触发新挂载 `<input>` 的 `onBlur={commitTextDraft}`，导致空输入框闪现一帧即销毁；
  2. 输入期间点击底部颜色圆点或拖动字号滑块也会触发 `onBlur` 提前结束输入；
  3. 原实现未拦截中文 IME 组词期间的 `Enter`（`event.isComposing` / `compositionstart`）。
- **修复要求**：
  - 点击画布定位文字输入点时阻止默认焦点转移，聚焦内联输入框；
  - 移除会误杀输入态的裸 `onBlur` 提交，改为：按 `Enter`（非 IME 组词态）、点击输入框旁 `✓`、点击画布其他区域或切换工具时提交文字；按 `Esc` 取消当前输入；
  - 输入期间点击颜色或调整字号**不结束输入**，输入框文字颜色与字号实时同步预览。

### 2.4 新增「橡皮擦」（仅擦除标注层，绝不伤原图）（P1）

- **双层合成模型**（[annotationCanvas.ts](../src/lib/annotationCanvas.ts)）：
  - `AnnotationTool` 扩展 `"pan"`（抓手，仅视图工具）与 `"eraser"`；`AnnotationOp` 新增：
    ```ts
    | { kind: "eraser"; width: number; points: [number, number][] }
    ```
  - 渲染管线拆分为 **底图层（只读纯净原图）** + **离屏透明标注层画布**：
    1. 所有绘图操作（`brush` / `rect` / `arrow` / `text` / `redact`）均绘制在透明标注层；
    2. `mosaic` 从原图（或当前底图+已有标注合成快照）采样像素后将马赛克块画入透明标注层；
    3. `eraser` 在透明标注层上以 `globalCompositeOperation = "destination-out"` + `lineCap = "round"` + `lineJoin = "round"` 局部擦除轨迹；
    4. 最终把原图绘制到主画布，再将透明标注层完整叠合其上。
- **行为与安全约束**：
  - 支持连续拖动擦除、撤销/重做（`Ctrl+Z` / `Ctrl+Y`）、持久化写入 `annotationsJson` 并在重新打开后继续编辑与再次擦除；
  - **绝不擦伤底图原图**，无任何标注时使用橡皮擦保持原图完整；
  - **遮挡后 OCR 外发限制不可逆**：即使使用橡皮擦擦除部分或全部马赛克/遮挡，后端既有的 `ocr_external_blocked` 保护标记仍保持生效，不因擦除操作重新放开历史原始 OCR 外发（只有明确执行「还原原图」且走既有还原逻辑时才按既有规则处理）。

---

## 3. 清理独立便签 / OCR 界面的过时入口（方案 A · P0）

- **界面清理**：移除 [NoteCard.tsx:1379-1394](../src/windows/NoteCard.tsx#L1379-L1394) 中的「仅本地（不参与云端/导出）」与「可搜索」两个复选框，消除失效交互与普通区未加密「仅本地」带来的安全误导。
- **历史数据只读提示与完整兼容**：
  1. 后端数据库 `notes.local_only`、`notes.searchable` 字段、索引过滤、MCP 访问隔离与导出跳过规则**全部原样保留**；
  2. 独立便签 `NoteCard` 与主面板卡片继续对历史 `localOnly = true` 的记录展示只读「仅本地」角标；对历史 `searchable = false` 的记录在 `NoteCard` 状态区展示只读提示「不参与搜索」，让用户知情但不提供已废弃的切换开关；
  3. 私密空间的独立加密存储与隔离机制不受任何影响。
- **冲突副本权限继承修复**：修正 [InlineNoteEditor.tsx:912,921](../src/components/InlineNoteEditor.tsx#L912-L921) 中冲突后「另存为新便签」流程写死 `searchable: true` 的问题，改为继承 `baseNoteRef.current.searchable`（与 `localOnly` 一致）；普通编辑保存路径本就不覆盖 `searchable`，保持不变。

---

## 4. 托盘右键菜单与 OCR 校对空间（P1）

### 4.1 托盘右键菜单精简为四项

修改 [window/mod.rs:2903](../src-tauri/src/window/mod.rs#L2903) `setup_tray`，菜单结构固定为：

```text
  新建便签
  截图
  打开主面板
  ───────────
  退出星便签
```

- **新建便签**：唤起并聚焦快捷浮窗正文框（已打开时直接置前聚焦，**不再像旧版 `toggle_quick_bar` 那样误切关闭**）。
- **截图**：先直接进入区域截图框选（**不预先弹出空白快捷窗**）。框选成功后将截图写入快捷窗草稿并显示聚焦快捷窗（且不打断自动 OCR）；**用户按 `Esc` 或右键取消框选时，恢复操作前的窗口状态，绝不弹出空白快捷窗**。
- **打开主面板**：调用 `show_main_dock` 展开并聚焦右侧主面板（自动处理收边拉手态与多屏位置自愈）。托盘左键单击/双击维持打开主面板。
- **退出星便签**：显式锁定清零私密会话（`state.vault.lock()`）、置位 `shutdown`、停止 OCR 子进程并安全退出。
- 「恢复所有窗口到主屏」继续保留在「设置 → 数据 → 窗口与布局重置」。

### 4.2 OCR 弹窗与校对文本框加长

同时覆盖 [ComposerAttachments.tsx:385](../src/components/ComposerAttachments.tsx#L385)（快捷窗与主页编辑态）以及 [AttachmentStrip.tsx:308](../src/components/AttachmentStrip.tsx#L308)（独立便签窗内正常校对与识别失败手动录入两处 `rows={3}`）：

| 控件 / 窗口 | 目标尺寸与行为 |
| --- | --- |
| OCR 校对文本框初始高度 | `min-height: 184px`（约 8 行），支持手动纵向拉伸（`resize: vertical`） |
| 快捷窗内 OCR 校对框自动伸展上限 | 按内容自适应增长，最高 `380px`（超出内部滚动） |
| 主面板内嵌态 OCR 校对框自动伸展上限 | 按内容自适应增长，最高 `260px` |
| 独立便签窗 OCR 校对框 | 初始 `184px`，随内容自适应至最高 `320px` |
| 快捷窗展开「提取文字」自动伸展上限 | 工作区高度的 `75%`，最高 `720px`；收起「提取文字」后平滑恢复原高度 |
| 快捷窗手动调整高度上限 | **保持既有 `900px` 不降级**（`QUICK_BAR_MAX_HEIGHT = 900`） |

展开或编辑 OCR 文本导致内容增高时，主动通知 [QuickBar.tsx](../src/windows/QuickBar.tsx) 触发 `syncQuickBarHeight()`；在自动伸展模式下受 `min(720, floor(work_height * 0.75))` 限幅，不覆盖用户手动拉高到更大尺寸（最高 `900px`）的能力。

---

## 5. 脉络主题质量与卡片减噪（P2）

### 5.1 标题提炼优先于改阈值

- **现状根因**：[cluster.rs:97](../src-tauri/src/memory/cluster.rs#L97) 直接截取代表记录首行前 18 字，常得到半截句子且抓不住核心事务；同时 [cluster.rs:151](../src-tauri/src/memory/cluster.rs#L151) 的 `deterministic_cluster_key` 由前 5 个中心成员决定，贸然大幅收紧阈值会改变簇成员并导致用户既有的 `memory_topic_overrides` 改名和隐藏记录失效。
- **修订方案**：
  1. **先维持现有聚类阈值**（`CLUSTER_THRESHOLD = 0.62`，`CLUSTER_AVG_LINK_THRESHOLD = 0.58`），建立覆盖多场景的合成中文样本对照集（工作项目、技术专题、报销/财务、碎片干扰、已有改名/隐藏回归），确认标题与分簇效果后再决定是否需要微调阈值。
  2. **按独立逻辑记录去重计权**：统计候选词/短语频次时，同一便签及其附件、关联待办归并到同一个 `logical_owner` 计 1 次文档频次，防止单条带多张截图的长便签刷票主导主题名。
  3. **多级离线标题提炼算法**（纯 Rust，零网络、零额外模型，确定性输出）：
     - **预处理清洗**：剔除 URL、日期时间前缀（如 `12月21日`、`2026-12-22`、`下午3点`）、Markdown/列表符号及高频口语停用词（「今天/明天/记得/需要/关于/一下/已经/准备/目前/测试/检查」等）。
     - **实体与短语优先**：优先抽取跨 ≥2 条独立逻辑记录共现的**产品名 / 项目名 / 专有名词 / 英文缩写**（保留 `MCP`、`OCR`、`CI`、`API`、`BGE` 等有意义的 2–4 字短词，**不强制凑够 4 字**）以及中文核心名词短语（2–6 字）。
     - **标题组合规则**：
       - 若存在 1 个明确核心主体 + 1 个高频焦点词，组合成 **`主体 · 焦点`**（例：`星便签 · MCP 接入`、`差旅报销 · 发票`），总长控制在 2–14 字；
       - 若只有 1 个高区分度完整主题词，直接使用该主题词（例：`年度工作总结`、`MCP`）；
       - 若簇内为纯近义词无字面共现（缺乏可靠共现词），则对中心代表记录做停用词与时间前缀清洗，选取第一个**完整短分句**（在标点边界截断，避免拦腰截断半句话）。
  4. **兼容性回归**：保证对既有稳定簇的 `cluster_key` 保持不变，验证用户已有的自定义改名与忽略记录继续生效。

### 5.2 脉络卡片视觉减噪

修改 [MainDock.tsx](../src/windows/MainDock.tsx) 脉络视图与 [phase3.css](../src/styles/phase3.css)：

```text
 星便签 · MCP 接入                  ⋯  ›
 12月21日 — 12月24日 · 6 条

 年度工作总结                       ⋯  ›
 12月18日 — 12月23日 · 4 条
```

- 主题标题加粗突出为单行主视觉，时间跨度、记录条数与待办数降为单行浅灰副标；
- 「改名」「忽略此主题」收纳至右侧 `⋯` 更多菜单（`320 px` 窄窗下绝不挤压标题宽度，且无障碍标签保留完整名称）；
- 点击整行展开/收起按日期升序排列的清晰时间线，可一键跳回原便签或日期。

---

## 6. CI / Release 务实提速（P2）

### 6.1 现实边界与三步优化

客观说明：当前五项门禁中 Rust 测试使用 `dev` 构建，Release 打包使用 `release` 构建，二者不能共享全部已编译目标文件；此外 [ci.yml:50](../.github/workflows/ci.yml#L50) 中 Rust `tauri_build` 与 `sidecar_e2e` 依赖已发布的 `src-tauri/resources/ocr/`，拆分并行 Job 时必须显式保证资源准备顺序或产物传递。

按三步务实推进（**保留全部 5 项门禁、0 Rust warning 与全部模型 SHA-256 校验**）：

1. **引入精准缓存**（[ci.yml](../.github/workflows/ci.yml)、[release.yml](../.github/workflows/release.yml)）：
   - Rust：`Swatinem/rust-cache@v2`（`workspaces: "src-tauri -> target"`）缓存 Cargo registry 与编译产物；
   - .NET：`actions/cache@v4` 缓存 `~/.nuget/packages`（按 `ocr-worker/**/*.csproj` 哈希）；
   - Release BGE 模型：`actions/cache@v4` 缓存 `src-tauri/resources/memory-pack`（按 [prepare-release-memory.ps1](../scripts/prepare-release-memory.ps1) 清单哈希），命中后仍强制跑 SHA-256 校验。
2. **合理并行与解除 CI 双核限制**：
   - 在 [package-portable.ps1:22](../scripts/package-portable.ps1#L22) 中仅在本地未设置 `CARGO_BUILD_JOBS` 且非 CI 环境（`!$env:CI`）时默认限为 `2`，在 GitHub Actions runner 上释放全部逻辑核；
   - 在 `ci.yml` 中将可独立验证的前端构建 + Vitest + 基线校验与 `.NET OCR 构建/发布/测试` 并行执行，`.NET OCR` 发布产物准备完毕后进入 Rust `cargo check` + `cargo test` + IPC 契约校验（避免重复发布 OCR，也确保 `sidecar_e2e` 使用真实 sidecar）。
3. **开发/测试态定向编译优化**（[src-tauri/Cargo.toml](../src-tauri/Cargo.toml)）：
   - 为 `dev`（含 `cargo test`）profile 添加：
     ```toml
     [profile.dev.package.argon2]
     opt-level = 3

     [profile.dev.package.aes-gcm]
     opt-level = 3
     ```
   - 仅影响开发与测试态运行速度，**零算法与安全参数变更，不影响 Release 产物**。

### 6.2 提速验收口径

- 不预设拍脑袋的虚高百分比；实际合并后分别记录并对比 **冷缓存首跑** 与 **热缓存复跑** 的 CI / Release 真实耗时。

---

## 7. 契约、测试与视觉验收清单

### 7.1 IPC 与数据契约

- **数据库 Schema**：保持 **Schema v11**，零迁移脚本变更。
- **IPC 契约**：预计新增 `quick_bar_collapse_ack`（`149 → 150`），须同步更新 `src-tauri/src/commands/mod.rs`、`src-tauri/src/lib.rs`、`src/ipc/client.ts` 与 `src/ipc/types.ts`，门禁 4/5 必须 `MATCH=identical`。

### 7.2 自动化测试补充

- **Rust 单元测试 / 集成测试**：
  - `window/mod.rs`：主面板已收起时快捷窗独立自动关闭判定；切到星便签其他窗口取消关闭；托盘退出清零私密会话；
  - `memory/cluster.rs`：逻辑记录去重计权、中英混合/专有名词/短词（`MCP`、`OCR`、`CI`）/无共现代表短句标题提炼，以及 `cluster_key` 稳定性与历史改名/忽略保持回归。
- **前端 Vitest**：
  - `QuickBar.test.tsx` / `StageA.test.tsx`：全窗 `Esc` 逐层关闭、`quickbar:collapse-prepare` 刷盘正文与未插入 OCR 校对文本、刷盘失败阻断关闭、展开「提取文字」高度伸展与收起回缩；
  - `ImageViewer.test.tsx`：无「标注」开关常驻工具栏、默认抓手、文字工具（含 IME 组词与输入中改色/改字号）、橡皮擦双层合成与撤销重做、损坏 `annotationsJson` 拒绝暴露原图；
  - `NoteCard.test.tsx` / `InlineNoteEditor`：移除「仅本地 / 可搜索」复选框、历史记录只读角标/提示保留、冲突另存副本继承 `searchable` 与 `localOnly`；
  - `AttachmentStrip.test.tsx`：加长 OCR 校对框渲染；
  - `Phase3.test.tsx`：脉络卡片减噪排版与更多菜单改名/忽略交互。

### 7.3 视觉验收与真实桌面专项验收（遵循 `AGENTS.md`）

1. **逐图视觉验收**（`node scripts/capture-ui.mjs`，必须逐张打开检查，不合格即返工）：
   - `320 × 780` 与 `440 × 780`：脉络新卡片排版（标题突出 + 副标 + 更多菜单 + 展开时间线）；
   - 截图编辑窗：默认抓手态（底部简洁工具栏无多余选项）、选中文字工具输入态、选中橡皮擦局部擦除态、解析失败只读保护提示态；
   - 独立便签窗：已移除过时开关 + 历史只读提示 + 加长 OCR 校对框；
   - 快捷浮窗：展开「提取文字」加长后的整体比例与工具行对齐。
2. **真实桌面专项验收**（无头截图不可替代，交付时单独汇报实测或明确列为待验收）：
   - 快捷窗在主面板收起/展开两种状态下的失焦自动关闭、`Esc` 关闭与跨窗切换保活；
   - 托盘 4 项右键菜单（尤其是「截图」框选成功带图弹出与取消恢复原窗、「新建便签」重复点击不误关）；
   - 截图窗真实 WebView 文字输入（含中文输入法组词）与橡皮擦手感；
   - Windows 125% / 150% 缩放下各弹窗比例。
3. **发布门禁**：改动完成后必须通过 `powershell -ExecutionPolicy Bypass -File scripts\verify-all.ps1`（`ALL_GATES_PASSED`，0 Rust warning，基线文档 SHA-256 全部匹配）。
