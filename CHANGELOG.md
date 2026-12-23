# Changelog

All notable changes to **StellaJot (星便签)** are documented in this file.

## [Unreleased] - v0.2

### P1a — 统一输入、长便签阅读与 CI
- **统一正文按键**：首页、快捷浮窗、原位编辑与独立便签窗统一 `Enter` 保存、`Ctrl+Enter` / `Shift+Enter` 换行、`Esc` 收起保留草稿。
- **退役斜杠指令**：`//`、`/.`、`/。` 及全半角变体全部按普通文本保留，截图统一走工具栏按钮。
- **长便签折叠与独立大窗**：列表按实际排版超过 5 行自动折叠渐隐，支持就地展开/收起与长文独立大窗（默认 `520 × 640` 并记住手动尺寸），原位编辑最高 `45vh` 内部滚动。
- **可确认草稿交接**：修复草稿保存失败返回旧值的隐患，侧栏切独立大窗采用带 `handoffId` 回执的 3 步交接，防止双写或覆盖已有脏改。
- **干净环境 CI**：新增 `.github/workflows/ci.yml` 在 `windows-latest` 自动执行 5 项全量门禁。

### P1b — 长文连续分段语义检索与统一发版体系
- **Schema v8 连续分段向量索引**：新增 `memory_vector_chunks` 表与 `strategy_version` 策略版本，384 token 窗口 / 48 token 重叠连续覆盖长文首中尾并记录精确 UTF-8/UTF-16 原文区间；旧索引升级自动增量补建，不进入备份。
- **按记录去重与命中段落定位**：混合检索按最高相关段给逻辑记录排序，单条长文只占一条结果并直接展示命中段落摘要。
- **统一 Tag / `-dev.<commit>` 版本规则与自动发版**：正式发布仅接受严格 `vX.Y.Z` Tag，开发构建采用 `<base>-dev.<commit>`；新增 `.github/workflows/release.yml` 自动生成 Draft Release 与 `SHA256SUMS.txt`。

## [0.1.11] - 2026-12-22
- 双击截图打开独立大尺寸原图预览窗（滚轮缩放、拖动、`适应 / 1:1`、`Esc` 关闭）。
- 本地语义模型（BGE-small-zh-v1.5 INT8）随便携包内置并开箱默认启用。
- 全量 Markdown 导出合并为单个 `星便签.md`，加固 Windows 文件名与只读位清理。
- 4 标签极简设置界面、双顺延开关（待办默认开 / 便签默认关）、MIT 开源协议与实景截图 README。
