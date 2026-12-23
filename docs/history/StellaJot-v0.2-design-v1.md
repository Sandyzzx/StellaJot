# 星便签 StellaJot · v0.2 产品与技术设计稿

**随手记下，适时想起；长文从容、标注顺手、私密真锁、个人 Agent 真好用。**

2026-12-23 · 初稿 v1（已归档，不用于实施） · 承接 [产品设计与开发指南](../StellaJot-product-design.md) 与 `v0.1.11` 开源基线

> 本设计稿覆盖 v0.2 的五个演进方向：**长便签支持**、**截图放大窗简易编辑**、**独立加密私密空间**、**MCP 个人 Agent 模式优化**、**GitHub Release 自动化发版**。所有新增能力仍严格服从 [StellaJot-product-design.md](../StellaJot-product-design.md) 的八条产品原则与冲突优先级：**原件与用户授权 > 保存/提醒/找回可靠 > 减少打断 > 扩展能力**。

---

## 0. 当前基线与本次目标

在 `v0.1.11`（Schema v7）中，星便签已完成：
- 纯本地记录/日程/提醒/备份恢复闭环、双顺延开关（待办默认开 / 便签默认关）；
- 离线 OCR（PP-OCRv6 Tiny）与随包内置的本地语义记忆（BGE-small-zh-v1.5 INT8，开箱默认启用）；
- 自然关联（查看回捞、停笔轻提示试用、本地主题脉络）；
- 本地 MCP v1（7 只读 + 4 单条写入提案，标准 JSON-RPC 2.0 over stdio）；
- 双击截图独立大尺寸原图预览窗（`img-preview`）、单文件 Markdown 导出（`星便签.md`）、4 标签极简设置与 MIT 开源。

v0.2 解决实机长期使用中浮现的 5 类核心痛点：

| 痛点 | v0.2 目标体验 |
| --- | --- |
| 长便签全文摊开挤爆 320px 侧栏 | 列表超过 5 行自动折叠渐隐，按需就地展开或一键进宽幅独立窗读写 |
| 截图看清后想随手圈重点/打码/写字 | 独立看图窗内置微信风格轻量画板，一键复制发人或保留原图保存标注 |
| 敏感私密记录明文存库且混在日常里 | 截图按钮右侧 `🔒` 一键入独立加密「私密空间」，不按天露面、不进任何索引、密文随备份走 |
| 个人 Agent 调 MCP 轮次碎、算错日期、审批繁琐 | 面向个人 Agent 重构聚合工具、相对日期、批量整理提案卡与 `resources`/`prompts`，权限收敛为「只读 / 写入」 |
| 开源后仍需本机手工打包上传 | GitHub Actions 自动跑全量门禁，推 `v*` Tag 一键构建并发布便携版 + `SHA256SUMS.txt` |

---

## 1. 长便签支持（列表折叠 + 渐进展开 + 独立大窗）

### 1.1 交互设计

不引入“普通便签 / 文档模式”的双重概念，依然是一个输入框随手记下；系统根据内容长度自动切换呈现方式：

1. **主面板列表阅读态（320px 侧栏）**
   - **触发阈值**：正文渲染超过 **5 行**（或纯文本长度超过 **200 字**且包含换行/多句）。短便签（≤ 5 行）保持现有样式，零额外元素。
   - **视觉呈现**：正文限制最大 5 行显示（`line-clamp: 5` + 底部柔和背景渐隐遮罩）；若首行非空且长度 ≤ 32 字且后续有换行，首行自动以 `font-weight: 600` 呈现，自然形成“标题感”而不强迫填标题。
   - **底部操作条**：截断卡片底部显示单行极简动作：`展开全文（共 N 字）` · `独立窗打开 ↗`；展开后变为 `收起` · `独立窗打开 ↗`。
   - **点击语义**：点击「展开全文」仅切换折叠态，不误入编辑；点击正文其余区域进入编辑态（已有逻辑不变）。

2. **原位编辑与独立大窗分流**
   - 原位编辑框（`InlineNoteEditor.tsx`）保持随内容自动伸长，但对长便签封顶 `45vh` 允许内部滚动，并在工具行右侧固定提供 **`独立大窗 ↗`** 按钮；若当前有未保存草稿，先 `flushDraft()` 再打开独立便签窗，确保零丢字、无冲突。
   - **独立便签窗升级**（`NoteCard.tsx` + `window/mod.rs`）：
     - 默认尺寸从 `344 × 436` 调整为适合长文阅读与编辑的 **`520 × 640`**（`min_inner_size: 320 × 280`），并持久化用户上次调整的独立窗宽/高（`window_states` 中键 `note-win-default`）。
     - 独立窗顶部提供轻量 **`编辑 / 预览`** 切换（预览态支持常见 Markdown 排版：标题、列表、复选框、引用、行内代码与代码块，不引入重型编辑器，原件仍是纯文本）。

3. **检索与本地语义适配**
   - **搜索摘要**：关键词或语义命中长便签时，结果卡展示**以首个命中词为中心的上下文摘录**（约 80–120 字），点击回跳后在主面板自动展开对应长便签或打开独立窗。
   - **长文向量化保护**：`BGE-small-zh-v1.5` 最大上下文为 512 token；对超过 400 字的便签，在 `src-tauri/src/memory/mod.rs` 中切分为最多 3 段重叠窗口（头段 + 中段 + 尾段），分别编码后求均值再 L2 归一化，避免长便签后半段完全无法被语义召回。

---

## 2. 截图放大查看后的简易编辑（参考微信，原件优先）

在现有独立原图预览窗（[ImageViewer.tsx](../../src/windows/ImageViewer.tsx)）中直接集成轻量标注画板，**默认处于纯净查看态，点击任意标注工具即时进入标注态**。

### 2.1 工具栏设计（底部居中悬浮，克制 6 项）

| 工具 | 行为与参数 |
| --- | --- |
| `✏️ 画笔` | 自由手绘，支持 3 档线宽（细 2px / 中 4px / 粗 8px）与 4 种高对比色（红 `#E53935` / 黄 `#FBC02D` / 蓝 `#1E88E5` / 绿 `#43A047`） |
| `▭ 矩形` | 拖动框选重点区域，同用上述线宽与颜色 |
| `➔ 箭头` | 拖动绘制带实心箭头的直线指向 |
| `T 文字` | 点击画布就地弹出透明无框输入框，自动换行，支持选字号（小/中/大）与颜色；未保存前可拖拽移动或双击重编辑 |
| `▦ 马赛克` | 局部像素块模糊涂抹（支持粗/中两档笔刷），方便分享截图前一键遮盖手机号、账号、金额 |
| `↩ 撤销 / ↪ 重做` | 基于矢量操作栈（`AnnotationOp[]`），支持 `Ctrl+Z` / `Ctrl+Y`，每笔独立可撤 |

### 2.2 动作与「原件优先」保存策略

工具栏右侧提供 3 个明确动作：

1. **`复制图片`（最高频）**：在离屏 `<canvas>` 上按原图真实分辨率（1:1 像素，不因窗口缩放变糊）合成标注层并写入系统剪贴板（PNG），弹出轻量 Toast「已复制标注图片」，**不改本地原件**。
2. **`保存标注`**：
   - **铁律：绝不覆盖或破坏原始截图文件（`attachments.rel_path`）**。
   - Schema 升级（v8）为 `attachments` 表新增两列：
     - `annotated_rel_path TEXT`（指向 `attachments/annotated/<uuid>.png`）
     - `annotations_json TEXT`（保存矢量标注栈 JSON，便于后续再次打开继续微调）
   - 保存后：卡片封面图、原图查看窗与 Markdown 导出优先展示标注图；查看窗顶部显示 **`还原原图`** 按钮（清除 `annotated_rel_path` 与标注记录，1 秒恢复干净原件，支持撤销）。
   - **OCR 始终读取原始 `rel_path`**，不受红框、箭头、涂抹文字干扰；修改标注不会触发误 OCR 或污染检索词。
3. **`Esc` / 关闭保护**：若有未保存的标注修改，轻提示「放弃本次标注 / 保存后关闭 / 继续编辑」，防止误碰丢画。

### 2.3 新增 IPC 命令（2 个）

- `save_attachment_annotation(operation_id, attachment_id, base_version, png_base64, annotations_json) -> Attachment`
- `clear_attachment_annotation(operation_id, attachment_id, base_version) -> Attachment`
- `read_attachment_preview` 增加可选参数 `prefer_original?: boolean`（编辑画板加载底图时始终取干净原图 + `annotations_json` 叠加，保证可二次编辑与精准打码）。

---

## 3. 独立加密「私密空间」

### 3.1 核心产品定型

- **独立空间，不按天显示**：私密便签总量通常不大，彻底从主面板 7 天日历与今日列表中移除（不显示条数、不显示占位遮罩），做到真正的防肩窥与界面极简。
- **开关位置（按约定）**：在主面板与快捷浮窗工具栏中，紧贴 **`截图 ▾` 右侧**放置 `🔒` 小锁图标按钮（固定宽度 `26px`，不挤占 320px 窄窗正文区）：
  - 未点亮：普通便签；
  - 点亮高亮：本条将保存进「私密空间」（保存成功后自动复原为未点亮，防止下一条误记成私密；快捷浮窗/主面板下方给出 1 行无敏感词反馈「已加密存入私密空间」）。
- **底部栏入口**：主面板底部栏提供「私密」入口（与草稿、回收站、设置并列），点击验证口令后打开「私密空间」抽屉/视图；已有普通便签也可在 `⋯` 菜单中「移入私密空间」。

### 3.2 加密架构与「锁定时也能随手记」

为兼顾**真加密**与**星便签「随手可记、不打断心流」**的核心体验，采用 **混合信封加密（Hybrid Envelope Encryption）**：

1. **首次初始化私密空间**
   - 用户设置本地口令（支持数字 PIN 或任意密码，至少 6 位）。
   - 客户端生成随机 256-bit **主数据密钥 `VMK`（Vault Master Key）** 与一对 **X25519 密钥对 `(vault_pub, vault_priv)`**。
   - 使用 **Argon2id**（合理内存/迭代参数）从用户口令派生 `KEK_pwd`，用 **AES-256-GCM** 加密 `VMK + vault_priv` 存入 `vault_meta` 表。
   - 同时生成一份高熵 **恢复密钥（Recovery Key，如 24 字符分组码）**，独立派生 `KEK_rec` 加密另一份 `VMK + vault_priv` 副本；界面一次性展示恢复密钥并要求用户确认抄存（明确告知：无云端服务器，遗忘口令且丢失恢复密钥无法找回）。
   - 公钥 `vault_pub` 明文存于 `vault_meta`（仅能加密、绝不能解密）。

2. **锁定时也能随手记入（零中断）**
   - 用户平时点亮 `🔒` 写一条私密便签（或贴一张私密截图）按 Enter 时：
     - **即使私密空间当前处于锁定状态，也不弹窗索要密码！**
     - 后端为该条记录生成一次性随机 256-bit `record_key`，用 `AES-256-GCM` 加密正文（及附件字节写入 `.enc` 文件），再用 `vault_pub`（X25519 + HKDF-SHA256 + AES-256-GCM Sealed Box）封装 `record_key` 后落库。
     - 落库完成后立刻擦除（`zeroize`）内存中的明文与 `record_key`。

3. **解锁、查看与自动上锁**
   - 打开「私密空间」输入口令 → 解出 `VMK + vault_priv` 驻留受保护内存（`zeroize::Zeroizing`）→ 仅在内存解密展示私密便签与私密截图。
   - **自动上锁**：以下任一事件立即清空内存密钥并关闭私密视图：
     - 用户手动点击「立即锁定」；
     - 主面板收起到右侧或隐藏到托盘；
     - 超过空闲时长未操作（默认 **3 分钟**，可在私密空间内调整为 1 / 3 / 10 分钟）；
     - 进程退出或系统锁屏。

### 3.3 铁律隔离矩阵

| 子系统 | 私密便签行为 |
| --- | --- |
| 主面板日历 / 今日列表 / 已完成 | **完全隐藏**，不计入「便签 N 条」 |
| 草稿箱 | 点亮 `🔒` 的未提交草稿**不落明文草稿表**（离开时丢弃或仅在解锁态受控暂存），绝不把私密半成品留在普通 `drafts` 表 |
| 关键词索引（`search_docs` / `search_fts`） | **绝不写入** |
| 语义向量（`memory_vectors`）、查看回捞、停笔轻提示、主题脉络 | **绝不参与** |
| 截图 OCR | 私密便签下的截图**不自动触发 OCR 落库**，也不写入检索索引 |
| 回收站 | 删除私密便签仅保留在「私密空间内可恢复」或直接安全彻底删除，绝不暴露到公开回收站 |
| **本地 MCP** | **彻底隔离、永不开放**（见第 4.1 节风险评估） |

### 3.4 没有索引怎么找？

在解锁后的「私密空间」内提供三种足够顺手的查找方式：
1. **私密空间内纯内存实时筛选**：顶部搜索框仅对当前已解密载入内存的私密便签做实时子串匹配（支持大小写/全半角归一化），**绝不写磁盘索引**，上锁即彻底清除。
2. **时间线倒序 + 颜色筛选**：保留每条私密便签的创建日期与 4 色标签，支持按颜色点一键过滤。
3. **支持移出/转普通**：解锁后可单条选择「转为普通便签」（解密写入 `notes` 并自动补建检索与向量索引）。

### 3.5 备份与导出策略

- **一致性备份（`create_backup`）**：**自动完整包含** `vault_meta`、`private_notes`、`private_attachments` 表与 `attachments/private/*.enc` 加密文件。因为磁盘上全程为密文，备份文件天然加密安全，换机恢复后用原口令（或恢复密钥）即可完整找回。
- **当日导出 & 全量 Markdown 导出（`星便签.md`）**：**永远跳过私密空间**（不输出内容、不输出条数）。
- **私密空间单独导出**：仅在解锁后的私密空间内提供「导出私密记录」入口，二次输入口令确认后，可选择导出为**独立明文 Markdown**（强警告提示妥善保管）或**加密归档包**。

### 3.6 存储表结构（Schema v9）

```sql
CREATE TABLE vault_meta (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  kdf_salt BLOB NOT NULL,
  kdf_params_json TEXT NOT NULL,
  public_key BLOB NOT NULL,
  wrapped_master_pwd BLOB NOT NULL,      -- nonce || ciphertext(VMK || privkey)
  wrapped_master_recovery BLOB NOT NULL, -- 恢复密钥封装副本
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE private_notes (
  id TEXT PRIMARY KEY NOT NULL,
  wrapped_key BLOB NOT NULL,             -- Sealed Box 封装的 record_key
  nonce BLOB NOT NULL,
  ciphertext BLOB NOT NULL,              -- AES-256-GCM 密文（JSON: body, color, originalDay）
  color TEXT NOT NULL DEFAULT 'none',    -- 非敏感筛选色点（可选设为 none）
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);

CREATE TABLE private_attachments (
  id TEXT PRIMARY KEY NOT NULL,
  private_note_id TEXT NOT NULL REFERENCES private_notes(id) ON DELETE CASCADE,
  wrapped_key BLOB NOT NULL,
  nonce BLOB NOT NULL,
  rel_path TEXT NOT NULL,                -- attachments/private/<id>.enc
  mime_type TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
```

---

## 4. MCP 工具面向「个人 Agent 模式」优化（MCP v2）

### 4.1 安全边界确认：为什么本地可信环境下私密便签仍不对 MCP 开放？

即便 MCP Server 仅在本机 stdio 运行、客户端为你本人信任的个人 Agent，开放 MCP 读取私密便签依然存在 4 项实质风险：
1. **云端外发与明文日志留存**：绝大多数桌面个人 Agent 背后调用云端模型，工具返回会直接离开本机；即使使用纯本地模型（如 Ollama），宿主通常也会把 tool result 明文写入本地对话历史（JSONL / SQLite），绕过本地加密与自动上锁。
2. **间接提示词注入导致跨工具外泄**：个人 Agent 常同时连接浏览器、邮件、终端、GitHub 等工具，读取外部不可信网页/文档时可能被诱导调用私密读取并借其他工具带出。
3. **无意“串台”引用**：让 Agent 整理周报、起草回复时，私密信息容易被顺手揉进对外文本。
4. **破坏加密本身**：MCP 是独立子进程，若无需口令即可读取私密内容，等同于将解密能力暴露给任何可拿到本机 MCP Token 的脚本。

**结论**：**私密空间（`private_notes` / `private_attachments`）永不对 MCP 开放**。偶尔需要 Agent 处理某条私密信息时，在私密空间解锁后手动复制该条粘贴进对话，保持最小单次暴露面。

### 4.2 设置页权限模型简化

在「设置 → 接入」中保持极简清晰的两级授权开关：
- **只读权限**（默认关闭；开启前需勾选确认「外部 Agent 可能将读取内容发送到云端模型」）。
- **写入权限**（默认关闭；依赖只读开启）：
  - **默认模式（推荐）**：外部写入生成待审批提案（支持单条与批量打包），用户在桌面端一张卡片内一键「批准所选」并支持一键整批撤销。
  - **可选扩展位（留待实机体验后决定）**：后续若高频使用确需更少点击，可在写入开关下增加子选项「允许受信任客户端直接新建待办/便签（仍记审计、支持一键撤销；修改与完成仍须审批）」，默认保持关闭。
- **桌面端安静提醒**：当有待审批的外部写入提案时，主面板底部「设置」按钮显示小红点徽章，点击直接切到「接入」页顶部待审批区。

### 4.3 面向个人 Agent 的工具集重构（高密度、低轮次、省 Token）

在完全向后兼容 v1 全部 7 个只读工具与 4 个写入提案工具的基础上，新增面向个人助理场景的核心工具与增强能力：

#### A. 新增 2 个高密度只读聚合工具
1. **`get_today_briefing`**
   - **入参**：`day?: string`（默认 `today`）、`recentDays?: number`（默认 `3`，范围 `0..14`）、`includeTopics?: boolean`（默认 `true`）。
   - **返回**：一次返回 `{ today, timezone, rolloverHour, summary, notes, tasksToday, carryoverTasks, upcomingDue, recentNotes?, activeTopics? }`。
   - **价值**：个人 Agent 回答“今天有什么安排、有哪些欠账、最近在忙什么”从 4–6 次调用压缩为 **1 次**。
2. **`get_topic_dossier`**
   - **入参**：`query?: string`、`topicKey?: string`（二选一）、`includeOcr?: boolean`（默认 `true`）、`limit?: number`（默认 `15`，最大 `30`）。
   - **返回**：复用意图/混合语义检索与本地主题聚类，按时间线打包返回相关便签全文、关联截图 OCR 摘要（仅非仅本地、未删除）、以及相关未完成/已完成待办。
   - **价值**：写周报、会前拉背景材料、跟进某项目进展一步拉齐。

#### B. 现有读取工具的人性化增强
- **相对日期解析**：`get_notes`、`get_tasks`、`search_notes`、`export_day_markdown`、`propose_create_note`、`propose_create_task` 的日期参数全面支持 `today`、`yesterday`、`tomorrow`、`+Nd`、`-Nd`（按本机 `app.tz` 与 `schedule.rollover_hour` 精确换算，彻底避免 Agent 算错跨日日期）。
- **`search_notes` 增加 `includeBody?: boolean`**（默认 `false`）：当命中数较少（如 `limit <= 10`）时，Agent 可直接拿到完整正文，无需再循环调用 N 次 `get_note`。
- **压缩 Token 噪音**：把每条记录中重复的长段 `dataNotice` 文本收敛到顶层 `dataIsUntrusted: true` 与 `initialize.instructions`，显著降低上下文开销。

#### C. 新增 2 个个人助理写入协作工具
1. **`propose_batch_actions`**
   - **入参**：`title: string`（如「从今日会议记录提取 3 条待办」）、`reason?: string`、`actions: Array<CreateNote | UpdateNote | CreateTask | CompleteTask>`（单批最多 20 项）。
   - **行为**：在 `mcp_write_requests` 中作为同一 `group_id`（或 `action_type = 'batch'`）的**聚合提案卡**入队；用户在桌面端可逐项勾选/取消，点击一次「批准所选」原子执行并共享同一个 `batchId`，支持一键整批撤销。
2. **`list_my_proposals`**
   - **入参**：`status?: "pending" | "approved" | "rejected" | "all"`、`limit?: number`（默认 `20`）。
   - **行为**：仅返回当前鉴权客户端自己提交的提案状态与摘要，避免 Agent 重复提交同类提案。

#### D. 补齐 MCP 标准 `resources` 与 `prompts`（`src-tauri/src/mcp/server.rs`）

在 `initialize.capabilities` 中启用 `resources` 与 `prompts`：

- **只读 `resources`（支持宿主 `@` 直接挂载上下文）**：
  - `stellajot://today` — 今日简报 JSON（等价 `get_today_briefing(today)`）
  - `stellajot://tasks/open` — 全部未完成公开待办与顺延项
  - `stellajot://topics` — 当前本地活跃主题与时间线摘要
- **内置个人助理 `prompts`（标准工作流模板）**：
  - `daily-briefing` — 晨间梳理：读取今日简报，输出优先级建议与提醒核对；
  - `evening-review` — 晚间复盘：总结今日产出、未完成项顺延建议，并给出整理提案；
  - `triage-today` — 碎片整理：扫描今日便签，提取明确行动项并调用 `propose_batch_actions` 提交待办提案；
  - `prepare-topic`（参数 `topic`）— 事项备料：调用 `get_topic_dossier` 输出按时间线的决策脉络与待跟进清单。

---

## 5. GitHub Release 自动化发布与开源工程配套

### 5.1 `.github/workflows/ci.yml`（持续集成门禁）
- **触发**：`push` 到 `main`、所有 `pull_request`。
- **环境**：`windows-latest`（安装 Node 20 + pnpm 10 + .NET 10 + Rust stable）。
- **步骤**：
  1. `dotnet publish ocr-worker/...` + `scripts/prepare-release-ocr.ps1`；
  2. 运行 [scripts/verify-all.ps1](../../scripts/verify-all.ps1)（完整执行 .NET 78 测、前端构建 + Vitest、Rust 0 warning + 全量单测、IPC 契约一致性、设计基线与 OCR 模型 SHA-256 校验）。

### 5.2 `.github/workflows/release.yml`（Tag 自动发版）
- **触发**：推送 `v*` Tag（如 `v0.2.0`）或手动 `workflow_dispatch`。
- **步骤**：
  1. `actions/checkout@v4` with `fetch-depth: 0`（保证 `git rev-list --count HEAD` 版本号正确）；
  2. 发布离线 OCR 子进程并校验 4 个 OCR 模型 SHA-256；
  3. 执行 `scripts/prepare-release-memory.ps1 -Mirror huggingface`（GitHub Runner 高速下载并严格按 [memory-pack-manifest.json](../../src-tauri/memory-pack-manifest.json) 校验 `model_quantized.onnx` 与 `vocab.txt` SHA-256）；
  4. 执行 `scripts/verify-all.ps1`（发布前必过门禁）；
  5. 执行 [scripts/package-portable.ps1](../../scripts/package-portable.ps1) 生成免装便携压缩包（内置 `stellajot.exe` + `ocr/` + `memory-pack/` + `version.json`），并生成 `SHA256SUMS.txt`；
  6. 使用 `softprops/action-gh-release` 自动创建 Release（默认开启 `draft: true` 便于人工核对发布说明后一键公开），附带：
     - `StellaJot-v<version>-Windows-x64.zip`
     - `SHA256SUMS.txt`
     - 升级说明与未签名应用 SmartScreen 首次运行指引。

### 5.3 开源协作配套与延伸规划
- 根目录补齐 `CHANGELOG.md`、`.github/ISSUE_TEMPLATE/bug_report.md`、`.github/ISSUE_TEMPLATE/feature_request.md`。
- **延伸扩展（低优先级、独立插件化）**：针对从「好用便签」等旧工具迁入的用户，后续可在「设置 → 数据」增加纯本地导入向导（支持读取 Excel `.xlsx` / `.txt` 导出文件，预览条数与日期后批量写入星便签，不污染核心代码）。

---

## 6. 分批实施计划与验收标准

按风险隔离与即时收益划分为 4 个独立可发布批次，每批均须通过 `scripts/verify-all.ps1` 五项全量门禁（0 warning、IPC 100% 一致）：

| 批次 | 范围 | Schema | 核心验收标准 |
| --- | --- | --- | --- |
| **P1** | GitHub Release/CI 工作流 + 长便签折叠与独立大窗编辑（含长文分段向量化） | v7（无变更） | 1) CI/Release YAML 语法与本地打包脚本联调通过；2) >5 行便签自动折行并可展开/收起，独立窗默认 `520×640` 支持 `编辑/预览` 切换与草稿无缝衔接；3) 长文尾部关键词可被语义召回 |
| **P2** | 截图独立大窗简易标注（画笔/框/箭头/文字/马赛克 + 复制 + 保原图保存/还原） | **v8**（`attachments` 增 2 列） | 1) 6 项标注工具与 `Ctrl+Z`/`Ctrl+Y` 正常；2) `复制图片` 输出 1:1 清晰 PNG；3) `保存标注` 绝不覆盖原图，点「还原原图」无损恢复；4) OCR 仍以干净原图识别且不因标注重跑污染索引 |
| **P3** | MCP 个人 Agent 模式 v2（聚合读取、相对日期、批量提案审批卡、`resources`/`prompts`、红点提示） | v8（`mcp_write_requests` 兼容批组） | 1) `get_today_briefing` / `get_topic_dossier` 一次返回并严守隐私边界；2) `today`/`-7d` 按本地时区与整理时刻准确解析；3) `propose_batch_actions` 支持桌面端逐项勾选一键批准与整批撤销；4) `resources/list`、`resources/read`、`prompts/list`、`prompts/get` 符合 MCP 规范 |
| **P4** | 独立加密「私密空间」（`🔒` 开关、Argon2id + AES-256-GCM + X25519 Sealed Box、内存检索、密文备份） | **v9**（新增 3 张私密表） | 1) 锁定态点 `🔒` 可直接写入且磁盘全密文；2) 私密便签与附件在主面板、FTS5、向量表、回捞、脉络、公开导出、回收站、MCP 中 100% 零出现；3) 正确口令与恢复密钥均可解锁、自动上锁清空内存；4) 一致性备份与恢复完整保留密文私密数据 |

---

## 7. 待确认小项（进入对应批次前确认即可）

- **P3（MCP 写入模式）**：默认采用「批量审批卡一键批 + 一键撤」；若你希望同时在设置中提供「允许受信任客户端直接新建待办/便签（可撤销）」的可选开关，进入 P3 前确认开启即可。
- **P4（私密空间口令体验）**：默认仅使用本地独立口令 + 恢复密钥（跨机器恢复完全一致，零平台绑定）；后续如有需要可再叠加 Windows Hello 便捷解锁作为口令缓存层。
