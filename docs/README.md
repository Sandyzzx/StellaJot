# StellaJot 文档总览与治理索引

本目录集中维护 **星便签（StellaJot）** 的用户文档、架构设计文档与历史验收归档。文档分为三个层级：**锁定基线（只读）**、**现行活跃文档** 与 **历史归档**。

---

## 一、锁定基线文档（仓库根目录 · SHA-256 校验保护，禁止修改）

以下 3 份文档受 `scripts/verify-all.ps1` 的 SHA-256 门禁强制锁定，**任何改动均禁止修改**：

| 文件 | 说明 |
| --- | --- |
| [../StellaJot-v1.2.md](../StellaJot-v1.2.md) | 早期产品与架构锁定基线 |
| [../StellaJot-design-review.md](../StellaJot-design-review.md) | 基线设计评审记录 |
| [../StellaJot-QuickBar-v1.2.html](../StellaJot-QuickBar-v1.2.html) | 快捷浮窗基线交互原型 |

---

## 二、现行活跃文档（持续维护，与主线代码同步）

| 文档 | 面向读者 | 维护范围 |
| --- | --- | --- |
| [../README.md](../README.md) | 用户 / 开发者 | 项目概览、快速上手、隐私声明、构建说明与目录结构 |
| [../README.en.md](../README.en.md) | Global users | English README mirror (features, quick start, privacy, build) |
| [../CHANGELOG.md](../CHANGELOG.md) | 用户 / 开发者 | 各版本发布记录与 `[Unreleased]` 演进日志 |
| [../AGENTS.md](../AGENTS.md) | 开发与验收代理 | 视觉验收截图规范、IPC 三端契约一致性与发布门禁规则 |
| [MCP.md](./MCP.md) | 用户 / Agent 集成者 | 本地 MCP 安全边界、配置步骤、客户端管理与全部 21 项工具清单 |
| [StellaJot-product-design.md](./StellaJot-product-design.md) | 产品 / 设计 / 开发 | 产品长期定位、八条原则与核心决策边界 |
| [StellaJot-notes-fusion-design.md](./StellaJot-notes-fusion-design.md) | 产品 / 设计 / 开发 | 便签与笔记融合设计（双态窗口、Markdown、标签、双向来源关联与 v0.4.1–v0.4.4 落地演进） |
| [StellaJot-v0.5-roadmap-design.md](./StellaJot-v0.5-roadmap-design.md) | 产品 / 设计 / 开发 | `v0.5.0` 四大主线架构设计（AtomGit 国内镜像、120 分钟/128 MiB 语音转文字、MSIX 微软商店、鸿蒙折叠屏上架） |
| [StellaJot-harmonyos-migration-design.md](./StellaJot-harmonyos-migration-design.md) | 跨端开发 | HarmonyOS NEXT / 鸿蒙电脑迁移架构与 `crates/stellajot-core` 复用方案 |

---

## 三、历史设计文档与阶段验收归档（只读追溯）

以下文档记录了各里程碑的历史设计与验收结论，仅作研发追溯与合规审计参考；如与现行行为不一致，以**现行活跃文档**与代码实现为准：

### 里程碑设计与评审
- `StellaJot-v1.3-design.md` · `StellaJot-A1-design.md` · `StellaJot-A2-design.md` · `StellaJot-A3-design.md`
- `StellaJot-v0.2-design.md` / `StellaJot-v0.2-review.md`
- `StellaJot-v0.2.1-design.md` / `StellaJot-v0.2.1-review.md`
- `StellaJot-v0.2.2-design.md`
- `StellaJot-v0.3-design.md` / `StellaJot-v0.3-review.md`
- `docs/history/`：`StellaJot-v0.2-design-v1.md`、`StellaJot-v0.2.1-design-v1.md`、`StellaJot-v0.3-design-v1.md`

### 阶段验收与早期提案报告
- Phase A 系列：`phase-a-report.md`、`phase-a1-report.md`、`StellaJot-A2-report.md`、`StellaJot-A3-report.md`
- WP 工作包系列：`wp01-ocr-report.md`、`wp02-core-report.md`、`wp03-ui-report.md`、`wp04-agent-report.md`、`wp05-release-report.md`、`wp06-polish-report.md`
- 已退役内置云端助手历史提案：`assistant-tools-proposal.md`、`assistant-tools-phase1-report.md`

---

## 四、静态截图资产（`docs/screenshots/`）

`docs/screenshots/` 仅保留被 `README.md`、`docs/MCP.md` 或历史设计稿实际引用的脱敏截图，禁止存放未引用过期大图或包含真实私密信息的图片：

- **README 展示**：`showcase-home-porcelain.png`、`showcase-reminders-dusk.png`、`showcase-private-vault.png`、`private-vault.png`
- **MCP 指南**：`settings-mcp.png`、`settings-mcp-off.png`
- **历史设计稿引用**：`drafts-view.png`、`trash-view.png`
