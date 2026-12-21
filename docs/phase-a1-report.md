# 星便签 StellaJot A.1 实施报告

日期：2026-12-21　·　对应设计：`docs/StellaJot-A1-design.md` 第 1–8 节

> 在现有 v1.3 阶段 A 源码基线上直接实施，未改动已批准设计文档、OCR worker、基线文档或现有 portable 发布包；未执行 commit、push、reset、clean，也未触碰真实用户数据、真实启动项或用户正在运行的实例。所有自动化与布局检查均使用隔离临时目录/临时浏览器配置。

## 桌面复验

使用独立数据目录、模拟便签和隔离的 WebView2 配置，保留原有进程和旧版便携目录。

- 在 Windows 250% 缩放下，320 逻辑像素侧栏实测 800 像素宽。助手开启时，快捷窗在 440×96 和 320×96 两种尺寸下，五个色点与保存、日历、助手仍为同一行。通过 Windows UI Automation 在 320 宽度逐个调用四色和无色按钮，五个按钮的物理高度均为 45 像素，顶部坐标一致。
- 用 v2 测试库启动并重开，升级至 v4，核对正文、已完成项、回收站、旧草稿、仅本地标记、外键及附件。迁移前快照只有一份，内容与原库相符。静默启动、再次启动唤回、关闭回到拉手和延时收边通过。
- 首轮实测发现独立提醒窗缺少事件权限，到点只出现空卡片。已增加仅限该窗口的监听和取消监听权限，窗口恢复可见时也从本地补读。重复回执只计一次。新增测试覆盖重新可见、重复回执和系统拒收后重试。
- 收起弹窗时改用与显示配套的 Windows 原生接口，避免框架缓存的窗口状态与实际状态不一致。动画帧只用 `cancelAnimationFrame` 清理，防止相同编号的倒计时被取消。
- [独立提醒窗回归测试](../tests/windows/reminder_smoke.py) 使用临时库和专用 WebView2 配置。它检查三个同时到期的事项是否共用一个置顶窗、是否保持前台焦点、是否有三条窗口回执、是否按时消失，以及重启是否重复提醒。运行期间将鼠标留在提醒窗以外，悬停会暂停计时。
- 修复前该测试在 19 秒后仍检测到窗口。最终包三条提醒均在到点后 99 ms 写入窗口回执，前台焦点不变，15.10 秒后自动收起，重启没有重复。另一次操作测试逐条选择稍后、完成、关闭并核对数据库，只有第二项完成，第一项截止时间保持不变，三项处理结束后窗口消失。

### 本地试用包

Windows x64 便携开发版 `0.1.1-dev`，构建提交基线 `30c1fb8`，包含未提交修改。ZIP 22.71 MiB，解压后 48.89 MiB。已校验 ZIP 完整性、11 个文件与本地目录逐字节相符、4 个 OCR 模型文件散列正确，未打包用户数据。包内 OCR 在三个新进程中各识别同一张中文测试图两次，六次均返回预期关键词。

ZIP SHA-256 为 `5fdd8680ebe1364aa5c0be4211a43c1bdd2e7de9c3f7aae57dec9c62431d2bfd`。

## 验收结论

- 前端构建通过（`tsc --noEmit && vite build`），Vitest **11 个文件 136 项全部通过**（基线 113 + 新增 A.1 覆盖 22 项 + NoteCard 旧用例拆分 1 项，含改写后的旧断言）。
- Rust `cargo check --all-targets` **0 warning**；`cargo test -- --test-threads=1` **162 项全部通过**（基线 155 + 新增 7 项）。
- OCR .NET Release 构建与测试 **78 项全部通过**（未改动 OCR 源码与模型）。
- IPC 契约 **109 / 109** 完全一致（新增 11 个命令）。
- `scripts/verify-all.ps1` 全门禁输出 `ALL_GATES_PASSED`。
- 额外使用真实 Chromium 内核（Edge Headless + DevTools Protocol，临时 profile，注入隔离的 Tauri IPC 模拟数据）对实际布局做了 **17 项** 检查，全部通过（320/360/440 等，详见第三节）。
- 统一版本来源已验证：当前 HEAD `30c1fb8`、提交总数 1、工作区脏，构建值与 Windows 文件属性为 `0.1.1-dev`；设置页/命令显示 `0.1.1（开发版 · 30c1fb8）`。没有为版本号提交任何东西。

---

## 一、实际完成内容

### 1. 标签色点与工具行布局（重点）

- 新增共享 [ColorPicker](../src/components/ColorPicker.tsx)：无色 + 全部四种标签色**始终常显、同排、不折叠进菜单**，默认顺序无色/珊瑚红/薄荷绿/雾蓝/杏黄，完全跟随设置 `notes.colors` 的顺序与改名；选中加外环（`aria-pressed` + `selected`）；点击无色清除；长名称/自定义 `#标签` 通过 `title`、`aria-label`（颜色 + #标签显示模式下含 `#名称`）与键盘聚焦读屏提供，不把文字塞进工具行。
- 接入位置：
  - 快捷浮窗与首页新建（[QuickBar.tsx](../src/windows/QuickBar.tsx)，同一组件）；
  - 卡片原位编辑（[InlineNoteEditor.tsx](../src/components/InlineNoteEditor.tsx)）；
  - 独立窗（[NoteCard.tsx](../src/windows/NoteCard.tsx)，由 `App.tsx` 传入 `colorConfig`；旧色额外保留虚线旧色标记，不重解释历史颜色）。
- 阅读态保留 `ColorMark` 的「仅颜色 / 颜色 + #标签」显示、旧色映射、按颜色排序（`lib/colors.ts` 与 `MainDock.tsx` 原有逻辑保留）。
- 按实际容器宽度测量（`useElementWidth` + `ResizeObserver`，`toolbarDensity`）收紧间距并切换带提示图标：
  - 宽：显示「待办」「截图」「今天」「助手」文字；
  - 紧凑：待办/截图/日期/助手改图标 + `title`/`aria-label`/`data-tip` 提示；
  - 更紧：内联编辑「归属日期」移入「更多」菜单，收起/保存使用带提示图标；
  - CSS `flex-wrap: nowrap` 之外，真实浏览器逐个核对子项边界、滚动宽度与垂直换行，无溢出、裁切、横向滚动或挤走保存按钮。
- 工具行顺序统一为「待办、截图 + ▾、色点组、弹性留白、日期、助手星标（仅非纯本地模式）、保存回车图标」；助手星标提示「输入 // 唤醒 AI」，截图提示「输入 /. 截图」，小三角提示「选择本地图片」。

### 2. 快捷窗/首页统一精简、去重与原地编辑

- **默认尺寸**：快捷浮窗默认改为 **440 × 96** 逻辑像素（`window/mod.rs` 常量、`tauri.conf.json`、`QuickBar` 默认高度 96；最小 320 × 96；手动定高仍保留）。
- **不透明背景**：首页、浮动快捷窗、独立窗、卡片、设置抽屉全部使用实色主题底色并移除 `backdrop-filter` 透视（真实浏览器核对 `backdrop-filter: none` 且背景色为对应面板色），避免背后窗口文字透出。
- **截图入口唯一**：移除了旧快捷窗 entry 内重复的截图/菜单按钮、重复渲染的共享菜单及旧提示文案；快捷窗、首页、内联编辑、独立窗各只有一个「截图」主按钮（直接 `capture_region` 框选）和一个「▾」热区（直接打开本地文件选择器，不再弹出含重复项的菜单）；两者各自可聚焦、可独立点击；取消不清空正文/光标。
- **普通态精简**：隐藏完整日期框、铅笔装饰、常驻键位说明、AI 模式说明与重复状态提示；日期只显示相对标签（今天/明天/昨天/`M 月 D 日`/跨年补年份），点击才展开日期面板；工具行不换行。
- **原地单正文**：
  - [MainDock.tsx](../src/windows/MainDock.tsx) 的卡片编辑不再在原文下方追加第二份正文，而是在正文同一位置替换为无边框 `InlineNoteEditor`；保留左侧完成框占位与卡片细描边；编辑时原阅读正文不再渲染；切换卡片/B 卡只保留一张编辑中卡片。
  - 内联编辑器工具行为「全部色点、截图 ▾、日期、更多 ⋯、收起、保存」；「放弃修改」「删除」收进更多菜单；日期面板不参与工具行排版；保留附件、OCR 校对与撤销插入。
  - [NoteCard.tsx](../src/windows/NoteCard.tsx) 独立窗改为草稿式编辑 + 原地阅读：输入只写 `edit:<id>` 草稿，不逐键写回便签；`Enter`/`Ctrl+Enter`/保存按钮提交后原地恢复阅读并短暂显示「已保存 撤销」（支持真实 `undoBatch`）；`Shift+Enter` 换行；`Esc`/失焦/收起进入阅读态显示上次保存正文并标记「草稿」，再次点击恢复未提交修改；版本冲突、删除、另存、冲突比较栏保留。
- **键盘与输入法**：
  - 统一普通新建、内联编辑、独立窗：`Enter` 保存（兼容 `Ctrl+Enter`），`Shift+Enter` 换行；OCR 校对/日期/色点/更多菜单内 `Enter` 只作用于当前控件。
  - `compositionstart/end` + `isComposing` + `keyCode 229` 守卫；长按回车 `repeat` 守卫；内联编辑加入同步 `savingRef` 防重复点击提交；空白无附件不提交；失败原位保留并提示重试。
  - Esc 层级：先关闭当前日期/提醒/时间/更多弹层（焦点在弹层内也生效），再处理助手取消/退出或收起保留草稿。
- **助手**：保留 `//` 全半角唤醒、对话/取消/范围核对、写操作提案、OCR/选区润色、退出恢复原稿与纯本地降级；助手可用时星标常显在工具行，纯本地完全隐藏；进入对话才显示靛紫细边与退出入口。
- **保存反馈**：成功时在清空后的输入框占位区原地显示「已保存　撤销」5 秒（不增加工具行高度、不覆盖新文字）；新输入开始即让位；仍保留 5 秒空闲自动收起逻辑（仅浮窗），主侧栏保持可见；保存导致移出当日时在首页输入区显示「已移到明天　撤销」。
- **草稿可靠性**：新增 [emergencyDraft.ts](../src/lib/emergencyDraft.ts)；快捷窗与内联编辑落草稿失败时写入本机应急暂存并原位提示、不收起/不丢字，重新打开可恢复；截图/本地文件选择器/提醒/设置/同应用窗口切换期间不误收。

### 3. 提醒全链路（独立置顶提醒小窗）

- **数据与迁移（SQLite schema v4）**：
  - `items.remind_offset_min` 持久化相对提醒偏移（0=准时，-10/-30/-60 等；相对提醒随 `due_at` 移动，自定义绝对时间保持不变）；`CreateItemInput`/`ItemPatch` 支持设置/清除偏移与提醒。
  - 新表 `reminder_events`（唯一键 `item_id:remind_at`，状态 `pending/displayed/dismissed/viewed/snoozed/completed/invalidated`，展示次数、首次展示时间、回执来源、失败类别）替代“扫描即写已触发”的旧设置表。
  - v4 迁移新增 `window.theme`（旧 `window.appearance=dark` 迁移为暮紫，其余星夜奶黄）、`reminders.sound_enabled`，并把旧 `app.idle_collapse_sec` 的 `0` 与 `"manual"` 迁移为明确 `"manual"`。
- **扫描 / 展示 / 处置分离**（[scheduler.rs](../src-tauri/src/scheduler.rs)）：
  - 扫描只入队 `pending`；不写已展示。
  - 提醒窗内容渲染且可见后前端调用 `reminder_ack_display`，才转 `displayed` 并记录首次展示/次数/回执日志；重启不会重复响铃，但 `pending` 不会漏。
  - 展示前与每次刷新重新校验：已完成、删除、改期的旧事件自动 `invalidated` 并收走弹窗；`update_item`/`complete_item`/`delete_item`/`snooze_reminder` 在事务内结束对应旧事件。
  - 同一事项同一提醒时间去重（含重启）；稍后把 `remind_at` 设为当前+分钟并清偏移、只改下一次提醒，不动截止/计划日/完成状态。
  - 提醒线程改为按最近未来到期时刻唤醒（写事务 `after_write` 非阻塞唤醒通道）+ 最长 5 秒低频补查；新建/修改/取消/唤醒后重新计算。
  - 提醒窗显示失败/未回执：短暂重试 3 次（约 0.7s 间隔），仍失败调用系统通知兜底（Windows 托盘气泡，`Shell_NotifyIconW`）。只有系统接受通知请求后才记录 `receipt=system_fallback`。两种渠道均不可用时保留 pending，30 秒后重试，新到期的事项无需等待。系统接受请求不代表用户一定看到通知。
  - 诊断日志 `<data>/logs/diagnostics.jsonl` 仅写匿名 `ref`（SHA-256 短哈希）、计划时间、阶段、状态与失败类别，不写正文、标题、事项 ID 或原始键。
- **独立提醒窗**（[window/mod.rs](../src-tauri/src/window/mod.rs)、[commands/mod.rs](../src-tauri/src/commands/mod.rs)、[ReminderWindow.tsx](../src/components/ReminderWindow.tsx)）：
  - 独立 Tauri 窗口 `reminder`（路由 `#reminder`），约 **308 × 140**，底部右侧距边缘 16px；按侧栏所属显示器优先，断屏回主屏；纯函数避让已展开侧栏与可见快捷浮窗；工作区天然避开任务栏。
  - 使用 Win32 `ShowWindow(SW_SHOWNOACTIVATE)` + `SetWindowPos(HWND_TOPMOST, SWP_NOACTIVATE)` 置顶显示，不抢键盘焦点、不移动光标、不展开侧栏；展开列表时高度 360 并重新避让。
  - 顶行奶黄铃铛 +「星便签 · 15:00 提醒 / N 条提醒」+ 关闭；正文最多三行；次行显示截止或错过时长；底部「10 分钟后提醒」「完成」；点正文通过 `reminder_locate` 标记已查看、展开主面板并定位原便签/待办。
  - 同一批只出一张汇总卡、只响一次；多于一条可「展开 N 条」逐条稍后/完成；「关闭」只标记 dismissed，待办未完成且同一时刻不再打扰。
  - 上浮 6px + 淡入 180ms、铃铛摇一次；减少动效时禁用；音效为约 0.4 秒柔和双音（Rust `PlaySoundW` 内存 WAV，遵守系统静音与输出设备，不调用任何音量写入接口，不循环，无音频设备静默跳过照常显示）；设置可关闭音效/试听。
  - 停留 15 秒，悬停或键盘聚焦暂停并保留剩余时间；超时收起，未处理事件保持 `displayed`。主面板拉手显示未处理小圆点，展开后显示「未处理提醒 (N)」入口，支持完成/10 分钟后提醒/查看来源/关闭直到处理。
  - 锁屏检测（Windows `OpenInputDesktop`）期间隐藏提醒窗不显示正文；解锁/睡眠恢复后补查，期间错过多条合并为一张含「已错过」摘要的汇总卡。
  - 任意设置变更（主题/提醒音效/颜色/AI 等）广播 `policy:changed`，所有窗口即时同步。

### 4. 待办提醒独立选择 UI

- 新建待办（快捷窗/首页）点「待办」只增加一行「今天　截止时间　＋提醒」：
  - 日期/时间点开小浮层选择；仅计划日也能保存；提醒默认关闭；空时间不再自动补 09:00。
  - 新组件 [ReminderPicker.tsx](../src/components/ReminderPicker.tsx)：仅计划日时今天可选「10 分钟后」「1 小时后」，可自定义绝对时间；有截止时间时提供「准时/提前 10 分钟/提前 30 分钟/提前 1 小时/自定义…」；始终显示绝对日期与时刻预览（如「今天 15:20 提醒 · 15:30 截止」）；相对选择随截止时间保存偏移，自定义保持绝对。
  - 选到过去时间明确标明「这个时间已经过去」，只提供「现在提醒 / 重新选择 / 不提醒」；提交前再次检查，绝不静默写入过去时间或默认推到明天。
- 已保存待办卡片常态显示下一次提醒（铃铛/时间按钮），点击直接打开同一选择器修改下一次提醒，无需重新创建待办；写回 `remindAt`/`remindOffsetMin`。

### 5. 侧栏、收边、设置与四主题

- **侧栏**：默认宽度 360 → **320**（新装/无历史几何）；已有 `window_states` 宽度保留（无法判定是否手调时优先保留旧宽度）；仍可手动拉宽至 520；设置新增「恢复推荐宽度（320）」（命令 `reset_dock_width`，清除手调记忆并持久化）。
- **收边**：
  - 新增独立值 `app.idle_collapse_sec="instant"`（「立即（0 秒）」）；旧数字 `0` 与 `"manual"` 仍只表示仅手动，迁移为 `"manual"`；默认新装仍为 30 秒。
  - 看门狗 100ms 循环，主窗口失焦后 30ms 立即复核；立即模式在点击桌面/其他应用/Alt+Tab 后 200ms 内收边，不拦截点击；鼠标移出但仍在输入不收起；同应用窗口（快捷窗/独立窗/提醒窗）聚焦、设置/日期/提醒面板、文件选择器、截图、编辑/组词/菜单/阻塞均不误收。
  - 即收不触发正式保存；快捷窗/内联编辑只落草稿，失败有本机应急暂存、原位提示与重新打开恢复。
- **设置抽屉**（[SettingsDrawer.tsx](../src/windows/SettingsDrawer.tsx)）：
  - 顶栏固定，左侧「设置」，右侧版本号与 × 关闭（34×34 热区）；仅中间 `.settings-body` 内部滚动；Esc 关闭；短屏/滚动到底仍可一键退出（真实浏览器 320×560 核对）。
  - 新增四主题单选（星夜奶黄默认 / 松绿 / 雾蓝 / 暮紫深色），实时同步所有窗口；主题色与便签标签完全独立。
  - 空闲收边选项「立即（0 秒）/10 秒/30 秒/1 分钟/仅手动」；提醒音效开关与「试听提醒音」；减少动效保留；「恢复推荐宽度」；程序版本区展示完整构建值。
- **四主题**（新 [a1.css](../src/styles/a1.css)）：
  - 星夜奶黄：面板 `#FFFDF8`、主文字 `#261F43`、主操作 `#392E61`、提醒高光 `#FFE095`（默认）；
  - 松绿：`#F7FBF9 / #183D39 / #196555 / #D3EFE0`；
  - 雾蓝：`#FAFCFF / #293D5B / #345884 / #D8E9FF`；
  - 暮紫深色：`#26233A / #F4EFFC / #FFE095 / #FFE095`，奶黄主按钮使用深紫字 `#261F43`。
  - 同步作用于首页、快捷浮窗、独立窗、提醒窗与设置，实色不透明底防止透字；AI 保持靛紫细边与柔光，普通编辑仅静态边框。

### 6. 版本号与构建来源

- `src-tauri/build.rs` 统一计算：
  - 版本号 `0.1.<git rev-list --count HEAD>`（完整历史，浅克隆直接报错提示 `git fetch --unshallow`）；
  - 脏工作区（`git status --porcelain` 非空）标记 `-dev` 预发布与「开发版」展示；
  - 通过合并 `TAURI_CONFIG` 注入 Tauri 配置（Windows exe 文件版本/产品版本、Tauri context），并输出 `STELLAJOT_*` 编译常量供命令与设置页读取。
- 新增命令 `get_app_version`，设置顶栏与「程序版本」区展示同一构建值；当前构建实测 Windows 文件属性 `FileVersion/ProductVersion = 0.1.1-dev`，命令返回 `0.1.1（开发版 · 30c1fb8）`。
- 新增 [package-portable.ps1](../scripts/package-portable.ps1)：与 build.rs 使用同一提交计数/脏标记规则，构建并输出 `portable/StellaJot-v<version>-Windows-x64/`、同名 zip 与 `version.json`；默认拒绝覆盖已有发布目录或压缩包。验收使用独立 Release 目录，启用 custom-protocol 内嵌前端资源，核对 exe 版本和模型散列后再打包。

---

## 二、自动化测试证据

| 检查 | 结果 |
| --- | --- |
| `pnpm run build`（`tsc --noEmit && vite build`） | 通过，0 类型错误，生成 `dist/` |
| `pnpm test`（Vitest） | **11 个测试文件、136 项全部通过**（基线 113 项 + 新增 22 项 + 旧用例拆分 1 项，含改写后的旧断言） |
| `cargo check --manifest-path src-tauri/Cargo.toml --all-targets --color never` | 通过，**0 warning** |
| `cargo test --manifest-path src-tauri/Cargo.toml -- --test-threads=1` | **162 项全部通过**：lib 92、agent_gates 22、assistant_chat 21、core_flows 13、release_gates 5、sidecar_e2e 5、wp03_extensions 4 |
| `scripts/verify-all.ps1` | **ALL_GATES_PASSED**：OCR 78 项、前端 136 项、Rust 162 项、IPC **109/109**、基线及 OCR 模型校验通过 |
| Windows 文件属性抽验（debug 构建） | `FileVersion=0.1.1-dev`、`ProductVersion=0.1.1-dev`、`ProductName=StellaJot`，与构建提交数/脏标记一致 |

新增/更新的关键自动化覆盖：

- Rust：提醒持久化队列（pending → ack → displayed → 重启/去重/关闭保留待办）、相对提醒随截止移动与自定义绝对保持、改期/完成/删除后旧事件回收、提醒窗失败兜底与未处理入口、匿名诊断日志字段不含正文/事项 ID；v4 迁移（reminder_events、相对偏移、“0”→manual、dark→dusk）；`IdleCollapseMode` 立即/旧手动兼容与内部交互不误收；提醒窗 308×140 位置与避让侧栏/浮窗/负坐标屏；构建版本 0.1.x 规则；短音效 WAV 时长/无音量写入。
- 前端（新 `src/__tests__/A1.test.tsx` 22 项 + 更新既有测试）：色点常显顺序/长名称/选中/清除；默认 96 高；唯一截图入口与小三角直达本地选图；相对日期/跨年/日期面板；框内「已保存 撤销」与新输入让位；落草稿失败原位提示与本机恢复；待办单行/仅计划日提醒/相对偏移/过去时间警告；内联编辑单正文、Enter 保存/Shift+Enter/IME/Esc 草稿/移日提示；独立窗配置色板/Enter 阅读；提醒窗回执后才展示、同批只响一次、汇总/展开逐条、10 分钟后提醒、关闭、定位、改期删除自动收起、停留暂停；主面板拉手圆点与未处理入口；已保存待办铃铛改提醒；四主题/立即收边/提醒音效/版本/推荐宽度/Esc 关闭；App `#reminder` 路由与主题回退。

---

## 三、真实布局核验（非 jsdom）

除 jsdom 单元测试外，使用 **Microsoft Edge 160 Headless（Chromium 内核）+ DevTools Protocol** 打开最终 `dist/`，在临时浏览器 profile 中通过 `Page.addScriptToEvaluateOnNewDocument` 注入隔离的 Tauri IPC 模拟数据（不连接真实数据库、模型、凭据或用户实例），在真实排版引擎中测量元素外接矩形/滚动尺寸/计算样式。脚本位于临时目录，不代表产品代码。

检查结果：**17 / 17 通过**：

| 场景 | 视口/条件 | 核对项 |
| --- | --- | --- |
| 首页输入工具行 | 320×780、360×780、440×780；助手开启、超长自定义标签名、1 条便签 | 工具行实际宽度 291/331/411，滚动宽度=客户宽度；5 个色点全部可见（紧凑 18px、宽 20px）且均在工具行边界内；保存按钮在最右且未挤出；子项同一行不换行（中点 y 唯一）；唯一截图按钮；宽档显示「今天」；助手星标存在 |
| 卡片内联编辑工具行 | 320/360/440；12 条便签触发列表滚动条、长标签 | 编辑卡内只有 1 个编辑正文、无重复阅读正文（该卡片内 `.note-body-text=0`）、编辑器本体边框 0px/透明背景；工具行宽度 230/270/350，滚动宽度=客户宽度、无换行/越界；5 个色点全部可见；320/360 窄档日期移入更多菜单（菜单含日期输入 + 放弃修改 + 删除且不超出视口） |
| 浮动快捷窗 | 440×96、320×96；助手开启、长标签 | 窗口/卡片高度 76/74，`scrollHeight <= clientHeight`；两行内容均在卡片内；背景 `rgb(255,253,248)` 不透明、`backdrop-filter: none`；工具行无溢出/无换行、5 色点全可见、保存可用 |
| 待办单行与提醒浮层 | 320×420 浮动窗 | 「今天 / 截止时间 / ＋提醒」三个 chip 同排且无横向滚动；展开提醒面板后包含「10 分钟后」「1 小时后」「自定义…」，面板在卡片内且工具行未受挤压 |
| 设置抽屉 | 320×560；滚动前后 | 抽屉 `overflow: hidden`；顶栏 top=1 滚动前后不变（固定）；关闭按钮 34×34 且在滚动到底后仍位于视口内；内容区 `scrollHeight 3973 > clientHeight 491` 仅内部滚动；四主题单选项齐全；版本顶栏显示；程序版本区存在 |
| 独立提醒窗 | 308×140；单条与同批 3 条 | 卡片 308×140，`scrollHeight <= clientHeight`、无横向溢出；标题/正文/次行/展开/底部按钮/关闭全部在卡片内；背景 `rgb(255,253,248)`、铃铛奶黄 `rgb(255,224,149)`；按钮含「10 分钟后提醒」「完成」 |
| 四主题 | 360×700；星夜奶黄/松绿/雾蓝/暮紫 | `data-palette`、`data-theme`、面板背景/文字色/主按钮色/提醒高亮与设计表一致；暮紫为深色且保存按钮为奶黄底深色字 |

> 说明：jsdom 只验证逻辑与 DOM 结构，不能证明布局；以上为真实 Chromium 排版引擎实测。但它仍不等于真实 Tauri WebView2 窗口（含系统 DPI 缩放、系统滚动条样式、真实字体差异），最终仍需在 Windows 真机走查。

---

## 四、尚未覆盖的实机情形

- 真实全局 Alt+Space 冲突、手动拖动与拉伸、100% 和 150% 缩放、跨屏和断屏恢复。快捷窗验收直接显示隔离实例的窗口，未占用用户的系统快捷键。
- 使用中文输入法时的候选选择，系统文件选择器、Alt+Tab 和其他应用切换时立即收边的时序。
- 系统休眠和锁屏、系统通知被拒收、音频设备缺失或静音、实际扬声器的听感。提醒桌面验收使用应用内关闭音效的测试配置。
- 未修改真实用户数据，未执行登录启动项变更、Git 提交或推送。

---

## 五、可复现步骤

```powershell
# 仓库根目录 D:\StellaJot；PowerShell 中确保 Cargo 在 PATH（按需）
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
$env:CARGO_BUILD_JOBS = '2'

# 1. 前端类型检查/构建 + Vitest
pnpm.cmd run build
pnpm.cmd test

# 2. Rust 0 warning 检查 + 全部测试（单线程）
cargo check --manifest-path src-tauri\Cargo.toml --all-targets --color never
cargo test  --manifest-path src-tauri\Cargo.toml --color never -- --test-threads=1

# 3. 全门禁（OCR 78 + 前端 136 + Rust 162 + IPC 109 + 基线/模型）
pwsh -NoProfile -File scripts\verify-all.ps1

# 4. 版本与文件属性抽验（不生成发布包）
cargo build --manifest-path src-tauri\Cargo.toml --bin stellajot --color never
(Get-Item src-tauri\target\debug\stellajot.exe).VersionInfo |
  Select-Object FileVersion, ProductVersion, ProductName
# 当前脏工作区预期 0.1.1-dev；干净提交预期 0.1.<git rev-list --count HEAD>

# 5. 最终发布打包（由验收方在干净提交上执行；脚本默认拒绝覆盖已有包）
pwsh -NoProfile -File scripts\package-portable.ps1

# Windows 桌面复验，Python 3.10+，路径按实际打包版本调整
python tests\windows\reminder_smoke.py portable\StellaJot-v0.1.1-dev-Windows-x64\stellajot.exe

# 6. 真实布局复测（可选）：先 pnpm run build 与 pnpm exec vite preview --port 4173
#    用 Edge Headless remote-debugging + 隔离 IPC 模拟脚本在 320/360/440 等视口测量；
#    本次 17 项检查全部通过，脚本位于临时目录，未纳入产品源码。
```

---

## 六、主要改动文件

- Rust：`src-tauri/build.rs`、`Cargo.toml`、`tauri.conf.json`、`src/lib.rs`、`src/sound.rs`（新增）、`src/scheduler.rs`、`src/commands/mod.rs`、`src/window/mod.rs`、`src/storage/{migrations.rs,models.rs,mod.rs,writer.rs}`、`src/agent/{actions.rs,tasks.rs}`、`tests/core_flows.rs`、`tests/wp03_extensions.rs`。
- 前端：`src/App.tsx`、`src/main.tsx`、`src/ipc/{types.ts,client.ts}`、`src/lib/{format.ts,useContainerWidth.ts(新增),emergencyDraft.ts(新增)}`、`src/components/{ColorPicker.tsx(新增),ReminderPicker.tsx(新增),ReminderWindow.tsx(新增),InlineNoteEditor.tsx}`、`src/windows/{QuickBar.tsx,MainDock.tsx,NoteCard.tsx,SettingsDrawer.tsx}`、`src/styles/a1.css`（新增）。
- 测试：`src/__tests__/A1.test.tsx`（新增 22 项）及更新 `QuickBar/MainDock/NoteCard/SettingsDrawer/StageA/Wp05/AgentUI` 测试。
- 脚本/报告：`scripts/package-portable.ps1`（新增）、`docs/phase-a1-report.md`（本文件）。
- 未改动：`docs/StellaJot-A1-design.md`、`StellaJot-v1.2.md`、`StellaJot-design-review.md`、`StellaJot-QuickBar-v1.2.html`、`ocr-worker/`、`portable/` 现有发布物。
