#!/usr/bin/env node
/**
 * StellaJot UI 真实渲染截图脚本（零新增 npm 依赖）
 * - 使用本机 Microsoft Edge headless + CDP（Node 原生 WebSocket）
 * - 仅加载 dist/ 静态构建，通过 Page.addScriptToEvaluateOnNewDocument 注入合成隔离 mock
 * - 绝不污染生产行为，绝不包含真实私密记录、口令、恢复密钥或可用令牌
 * - 输出 PNG 至 tmp/ui-verify/
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const DIST_DIR = path.join(ROOT, "dist");
const OUT_DIR = path.join(ROOT, "tmp", "ui-verify");
const EDGE_PATH = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
  ".woff2": "font/woff2",
};

function startStaticServer(dir) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const reqPath = (req.url || "/").split("?")[0];
      let filePath = path.join(dir, reqPath === "/" ? "index.html" : reqPath);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(dir, "index.html");
      }
      const ext = path.extname(filePath);
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJson(url, retries = 30) {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch {
      // wait for Edge CDP
    }
    await sleep(150);
  }
  throw new Error(`Failed to fetch ${url}`);
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    });
  }
  async open() {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", reject, { once: true });
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Eval error: ${res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }
  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

function buildMockInitScript(scenario) {
  const scenarioJson = JSON.stringify(scenario);
  return `
    (() => {
      const SCENARIO = ${scenarioJson};
      const NOW = Date.now();
      const d = new Date();
      const TODAY = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");

      const TINY_IMG = "data:image/svg+xml;base64," + btoa('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" rx="8" fill="#dbeafe"/><circle cx="40" cy="30" r="10" fill="#60a5fa"/><path d="M12 68 L48 38 L78 60 L96 46 L112 68 Z" fill="#93c5fd"/></svg>');
      const DEMO_IMG = "data:image/svg+xml;base64," + btoa('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400"><rect width="640" height="400" fill="#f8fafc"/><rect x="0" y="0" width="640" height="58" fill="#dbeafe"/><text x="28" y="37" font-family="Segoe UI, sans-serif" font-size="22" font-weight="700" fill="#1e3a8a">StellaJot Demo Receipt (synthetic)</text><rect x="28" y="86" width="584" height="2" fill="#cbd5e1"/><text x="28" y="130" font-family="Segoe UI, sans-serif" font-size="18" fill="#334155">Order No: 2026-1224-DEMO</text><text x="28" y="168" font-family="Segoe UI, sans-serif" font-size="18" fill="#334155">Customer: Synthetic Sample Only</text><text x="28" y="206" font-family="Segoe UI, sans-serif" font-size="18" fill="#334155">Amount: 1280.00 CNY</text><text x="28" y="244" font-family="Segoe UI, sans-serif" font-size="18" fill="#334155">Card: 0000 0000 0000 0000 (placeholder)</text><rect x="28" y="282" width="200" height="64" rx="10" fill="#bfdbfe"/><text x="48" y="320" font-family="Segoe UI, sans-serif" font-size="18" font-weight="600" fill="#1d4ed8">Paid / Demo</text><rect x="260" y="282" width="352" height="64" rx="10" fill="#e2e8f0"/><text x="282" y="320" font-family="Segoe UI, sans-serif" font-size="16" fill="#475569">Generated for visual verification</text></svg>');
      const LONG_OCR_TEXT = "合成报销单据文字样本\\n第一行：差旅报销单据核对清单\\n第二行：交通费票据 1280 元\\n第三行：住宿费发票 860 元\\n第四行：请于周五前提交财务\\n第五行：附件与原图仅在本机保存\\n第六行：所有内容均为隔离合成样本";

      const longText20 = Array.from({ length: 12 }, (_, i) => "第 " + (i + 1) + " 行：合成长便签排版验收文本，用于验证 5 行折叠渐隐与展开全文操作条在 320px / 440px 侧栏下清晰且不撑破卡片。").join("\\n");
      const longText6 = "第一行：本周设计评审纪要摘要\\n第二行：确认长便签 5 行折叠规则\\n第三行：私密空间离区即清前端 DOM\\n第四行：MCP 写入自动刷新可见视图\\n第五行：授权客户端支持四项完整管理\\n第六行：超出五行时显示展开全文按钮";
      const completedLong = "已完成归档长记录第一行：整理季度目标\\n第二行：核对所有视觉截图与间距\\n第三行：验证离线备份恢复链路\\n第四行：确认所有门禁测试全部通过\\n第五行：更新 README 和 CHANGELOG\\n第六行：发布前最终复查清单";

      const notes = [
        ...(SCENARIO.v030Samples ? [{
          id: "n-v030-checklist",
          title: "",
          body: "发布前核对清单\\n- [x] 完成 v0.3.0 后端回归测试\\n- [ ] 检查月历与重复提醒截图\\n- [ ] 查看文档 https://example.com/stellajot-guide",
          day: TODAY,
          color: "blue",
          localOnly: false,
          searchable: true,
          version: 1,
          createdAt: NOW - 1200000,
          updatedAt: NOW - 600000,
          deletedAt: null,
        }] : []),
        {
          id: "n-short",
          title: "下午茶记得带充电器",
          body: "下午 3 点产品同步会，记得带 HDMI 转接头和笔记本充电器。",
          day: TODAY,
          color: "amber",
          localOnly: false,
          searchable: true,
          version: 1,
          createdAt: NOW - 3600000,
          updatedAt: NOW - 1800000,
          deletedAt: null,
        },
        {
          id: "n-long-fold",
          title: "长便签折叠对照",
          body: longText20,
          day: TODAY,
          color: "blue",
          localOnly: false,
          searchable: true,
          version: 2,
          createdAt: NOW - 7200000,
          updatedAt: NOW - 900000,
          deletedAt: null,
        },
        {
          id: "n-long-expand",
          title: "六行折叠对照",
          body: longText6,
          day: TODAY,
          color: "mint",
          localOnly: false,
          searchable: true,
          version: 1,
          createdAt: NOW - 10800000,
          updatedAt: NOW - 600000,
          deletedAt: null,
          coverId: "att-1",
        },
        {
          id: "n-done-long",
          title: "已完成长记录",
          body: completedLong,
          day: TODAY,
          color: "none",
          localOnly: false,
          searchable: true,
          version: 1,
          createdAt: NOW - 14400000,
          updatedAt: NOW - 300000,
          completedAt: NOW - 200000,
          deletedAt: null,
        },
      ];

      const drafts = SCENARIO.emptyDrafts ? [] : [
        {
          id: "d-1",
          ownerKey: "new:dock:" + TODAY,
          body: "准备明天评审要演示的三个重点场景：长文 5 行折叠、私密空间统一入口、MCP 外部写入即时刷新。",
          contextJson: JSON.stringify({ day: TODAY, color: "blue" }),
          localOnly: false,
          version: 1,
          updatedAt: NOW - 120000,
        },
        {
          id: "d-2",
          ownerKey: "new:quick:" + TODAY,
          body: "从快捷浮窗记到一半的灵感：支持键盘快速返回日程。",
          contextJson: JSON.stringify({ day: TODAY, color: "amber" }),
          localOnly: false,
          version: 1,
          updatedAt: NOW - 480000,
        },
        {
          id: "d-3",
          ownerKey: "edit:n-short",
          body: "下午 3 点产品同步会，记得带 HDMI 转接头（已补充议程截图）",
          contextJson: JSON.stringify({ day: TODAY, color: "mint" }),
          localOnly: false,
          version: 2,
          updatedAt: NOW - 900000,
        },
      ];

      const trash = [
        {
          targetKind: "note",
          id: "t-formal-1",
          title: "星便签架构重构笔记（已删正式笔记示例）",
          pinnedToLibrary: true,
          deletedAt: NOW - 1800000,
          expiresAt: NOW + 30 * 86400000,
        },
        {
          targetKind: "note",
          id: "t-1",
          title: "已删除的临时会议记录：确认下周排期与设计验收顺序，保留 30 天内可随时恢复。",
          pinnedToLibrary: false,
          deletedAt: NOW - 86400000,
          expiresAt: NOW + 29 * 86400000,
        },
        {
          targetKind: "item",
          id: "t-2",
          title: "核对旧版本导出文档",
          deletedAt: NOW - 2 * 86400000,
          expiresAt: NOW + 28 * 86400000,
        },
      ];

      const privateNotes = [
        {
          id: "p-1",
          body: "私密合成记录示例：家庭年度预算复盘要点\\n- [x] 核对年度固定支出\\n- [ ] 归档凭证截图（双击下方缩略图可放大标注）",
          color: "blue",
          version: 1,
          createdAt: NOW - 86400000,
          updatedAt: NOW - 3600000,
          deletedAt: null,
          attachments: [
            {
              id: "patt-demo-1",
              noteId: "p-1",
              draftOwnerKey: null,
              originalName: "private-demo-receipt.png",
              mimeType: "image/png",
              sizeBytes: 4096,
              createdAt: NOW - 3600000,
              version: 2,
              hasAnnotation: true,
            },
          ],
        },
        {
          id: "p-2",
          body: "私密长文示例：\\n第二行：验证私密卡片复用主页排版且不展示独立窗打开\\n第三行：所有搜索仅在本地内存筛选\\n第四行：切离私密页立即卸载前端 DOM\\n第五行：支持按记录 ID 加密保存编辑草稿\\n第六行：超出五行同样可展开和收起",
          color: "amber",
          version: 1,
          createdAt: NOW - 172800000,
          updatedAt: NOW - 7200000,
          deletedAt: null,
          attachments: [],
        },
      ];

      const privateTrash = [
        {
          id: "pt-1",
          body: "已移入私密回收站的合成条目，可恢复或彻底清空。",
          color: "none",
          version: 2,
          createdAt: NOW - 200000000,
          updatedAt: NOW - 86400000,
          deletedAt: NOW - 3600000,
          attachments: [],
        },
      ];

      const mcpStatus = {
        enabled: SCENARIO.mcpGlobalOff ? false : true,
        readEnabled: SCENARIO.mcpGlobalOff ? false : true,
        writeEnabled: SCENARIO.mcpGlobalOff ? false : true,
        consentAckedAt: NOW - 86400000,
        pendingWriteCount: 0,
        clients: [
          {
            id: "c-rw",
            name: "Claude Desktop（主力读写）",
            scope: "read_write",
            tokenPrefix: "sj_mcp_a1b2…",
            createdAt: NOW - 5 * 86400000,
            lastUsedAt: NOW - 600000,
            revokedAt: null,
          },
          {
            id: "c-ro",
            name: "Cursor（只读检索）",
            scope: "read",
            tokenPrefix: "sj_mcp_c3d4…",
            createdAt: NOW - 4 * 86400000,
            lastUsedAt: NOW - 3600000,
            revokedAt: null,
          },
          {
            id: "c-rev",
            name: "旧笔记本助手（已暂停）",
            scope: "read_write",
            tokenPrefix: "sj_mcp_e5f6…",
            createdAt: NOW - 10 * 86400000,
            lastUsedAt: NOW - 3 * 86400000,
            revokedAt: NOW - 86400000,
          },
        ],
      };

      const settings = [
        { key: "window.theme", valueJson: JSON.stringify(SCENARIO.theme || "starry") },
        { key: "app.language", valueJson: JSON.stringify(SCENARIO.language || "zh-CN") },
        { key: "app.theme", valueJson: JSON.stringify(SCENARIO.theme === "dusk" ? "dark" : "light") },
        { key: "app.tz", valueJson: JSON.stringify("Asia/Shanghai") },
        { key: "app.idle_collapse_sec", valueJson: JSON.stringify("manual") },
        { key: "schedule.day_start_hour", valueJson: JSON.stringify(4) },
        { key: "memory.enabled", valueJson: JSON.stringify(Boolean(SCENARIO.memoryOn)) },
        { key: "memory.recommend_enabled", valueJson: JSON.stringify(Boolean(SCENARIO.memoryOn)) },
        { key: "memory.input_hint_enabled", valueJson: JSON.stringify(false) },
        { key: "updater.auto_check", valueJson: JSON.stringify(Boolean(SCENARIO.updaterAutoCheck)) },
        { key: "updater.mirror_prefix", valueJson: JSON.stringify("") },
        { key: "notes.expanded_keep_tint", valueJson: JSON.stringify(Boolean(SCENARIO.expandedKeepTint)) },
      ];

      const clusterTimeline = (items) => items.map((item, index) => ({
        sourceKind: item.kind || "note",
        sourceId: item.id || ("n-" + index),
        noteId: item.kind && item.kind !== "note" ? "n-short" : (item.id || ("n-" + index)),
        title: item.title,
        snippet: item.snippet || item.title,
        date: item.date,
        createdAt: NOW - (index + 1) * 3600000,
        status: item.status ?? null,
      }));
      const memoryClusters = SCENARIO.memoryOn ? [
        {
          clusterKey: "topic-demo-mcp",
          title: "星便签 · MCP 接入",
          recordCount: 6,
          todoCount: 1,
          firstDate: "2026-12-21",
          latestDate: "2026-12-24",
          latestUpdatedAt: NOW - 600000,
          timeline: clusterTimeline([
            { id: "n-short", date: "2026-12-21", title: "确认 MCP 接入范围", snippet: "只读检索与写入提案分开授权" },
            { id: "n-long-expand", date: "2026-12-23", title: "MCP 客户端联调", snippet: "核对授权列表与审计记录" },
            { kind: "item", id: "it-demo", date: "2026-12-24", title: "整理 MCP 接入说明", snippet: "补充桌面端策略开关", status: "open" },
          ]),
        },
        {
          clusterKey: "topic-demo-annual",
          title: "年度工作总结",
          recordCount: 4,
          todoCount: 0,
          firstDate: "2026-12-18",
          latestDate: "2026-12-23",
          latestUpdatedAt: NOW - 1200000,
          timeline: clusterTimeline([
            { id: "n-done-long", date: "2026-12-18", title: "年度工作总结提纲", snippet: "梳理年度重点成果与数据" },
            { id: "n-long-fold", date: "2026-12-23", title: "年度数据核对", snippet: "核对各部门汇总口径" },
          ]),
        },
        {
          clusterKey: "topic-demo-travel",
          title: "差旅报销 · 发票",
          recordCount: 3,
          todoCount: 2,
          firstDate: "2026-12-10",
          latestDate: "2026-12-15",
          latestUpdatedAt: NOW - 3600000,
          timeline: clusterTimeline([
            { id: "n-short", date: "2026-12-10", title: "差旅报销票据整理", snippet: "交通与住宿发票分类" },
            { kind: "item", id: "it-demo-2", date: "2026-12-15", title: "提交差旅报销", snippet: "周五前交财务", status: "open" },
          ]),
        },
      ] : [];

      const demoNote = SCENARIO.note || null;
      const demoAttachments = SCENARIO.attachments || [];
      const demoPreview = (id, preferOriginal) => {
        if (SCENARIO.previews) {
          const exact = SCENARIO.previews[(id || "att-1") + (preferOriginal ? ":orig" : "")];
          if (exact) return exact;
          const fallback = SCENARIO.previews[id || "att-1"];
          if (fallback) {
            return preferOriginal && fallback.originalDataUrl
              ? { ...fallback, dataUrl: fallback.originalDataUrl }
              : fallback;
          }
        }
        return null;
      };

      const listeners = new Map();
      let cbSeq = 1;
      const callbacks = new Map();
      window.__MOCK_EMIT__ = (eventName, payload) => {
        for (const entry of listeners.values()) {
          if (entry.event === eventName) {
            const cb = callbacks.get(entry.handler);
            if (cb && typeof cb.fn === "function") {
              cb.fn({ event: eventName, payload });
            }
          }
        }
      };

      const ROUTE_HASH = String(SCENARIO.hash || "");
      if (SCENARIO.platformOverride) {
        window.__STELLAJOT_PLATFORM_OVERRIDE__ = SCENARIO.platformOverride;
      }
      const WINDOW_LABEL = ROUTE_HASH.startsWith("note/")
        ? "note-win-" + ROUTE_HASH.slice(5).split("?")[0]
        : ROUTE_HASH.startsWith("quick-bar") ? "quick-bar" : "main-dock";

      window.__TAURI_INTERNALS__ = {
        metadata: {
          currentWindow: { label: WINDOW_LABEL },
          currentWebview: { windowLabel: WINDOW_LABEL, label: WINDOW_LABEL },
        },
        transformCallback: (fn, once) => {
          const id = cbSeq++;
          callbacks.set(id, { fn, once });
          return id;
        },
        unregisterCallback: (id) => {
          callbacks.delete(id);
        },
        invoke: async (cmd, args = {}) => {
          switch (cmd) {
            case "plugin:event|listen": {
              const id = cbSeq++;
              listeners.set(id, { event: args.event, handler: args.handler });
              return id;
            }
            case "plugin:event|unlisten":
              listeners.delete(args.eventId);
              return null;
            case "plugin:window|get_all_windows":
              return [{ label: "main-dock" }];
            case "get_bootstrap":
              return { schemaVersion: 12, noteCount: notes.length, itemCount: SCENARIO.v030Samples ? 2 : 0, pendingProposalCount: 0, settings };
            case "get_settings":
              return settings;
            case "get_external_content_revision":
              return { dbGeneration: 1, revision: 0 };
            case "list_marked_days": {
              const marks = [];
              const base = new Date();
              for (const offset of [-4, -2, -1, 0, 2, 5]) {
                const dt = new Date(base.getFullYear(), base.getMonth(), base.getDate() + offset);
                const iso = dt.getFullYear() + "-" + String(dt.getMonth() + 1).padStart(2, "0") + "-" + String(dt.getDate()).padStart(2, "0");
                marks.push({ day: iso, hasContent: true, hasOpenTodo: offset >= 0 });
              }
              return marks;
            }
            case "set_shortcut_recording":
              return true;
            case "set_quick_bar_shortcut":
              return { accelerator: args.accelerator || "Ctrl+Alt+N", registered: true, error: null, hint: null };
            case "preview_recurring_series":
              return { seriesId: "ser-demo-1", activeCount: 1, historyCount: 4 };
            case "query_today_view": {
              if (SCENARIO.confettiDemo) {
                const done = Boolean(window.__CONFETTI_DEMO_DONE__);
                const demoItem = {
                  id: "it-confetti-last",
                  noteId: null,
                  kind: "todo",
                  title: "完成今日最后一项待办",
                  originalDay: TODAY,
                  planDay: TODAY,
                  startsAt: null,
                  endsAt: null,
                  dueDay: null,
                  dueAt: null,
                  remindAt: null,
                  remindOffsetMin: null,
                  tz: "Asia/Shanghai",
                  status: done ? "done" : "open",
                  completedAt: done ? NOW : null,
                  manualDefers: 0,
                  seriesId: null,
                  occurrenceKey: null,
                  repeatRule: null,
                  previousMissed: false,
                  localOnly: false,
                  searchable: true,
                  version: done ? 2 : 1,
                  createdAt: NOW - 3600000,
                  updatedAt: NOW,
                  deletedAt: null,
                };
                const entry = {
                  item: demoItem,
                  isCarryover: false,
                  overdueDays: 0,
                  originalPlanDay: TODAY,
                };
                return {
                  today: TODAY,
                  nowMs: NOW,
                  tz: "Asia/Shanghai",
                  rolloverHour: 4,
                  carryOverEnabled: false,
                  isAfterRollover: true,
                  events: [],
                  planned: done ? [] : [entry],
                  dueToday: [],
                  prep: [],
                  pastIncomplete: [],
                  completedToday: done ? [entry] : [],
                };
              }
              const v030Planned = SCENARIO.v030Samples ? [
                {
                  item: {
                    id: "it-rec-daily",
                    noteId: null,
                    kind: "todo",
                    title: "晨间站会与进度同步",
                    originalDay: TODAY,
                    planDay: TODAY,
                    startsAt: null,
                    endsAt: null,
                    dueDay: null,
                    dueAt: null,
                    remindAt: NOW + 3600000,
                    remindOffsetMin: null,
                    tz: "Asia/Shanghai",
                    status: "open",
                    completedAt: null,
                    manualDefers: 0,
                    seriesId: "ser-demo-1",
                    occurrenceKey: TODAY + "T09:00",
                    repeatRule: { freq: "weekly", byWeekday: [1, 3, 5], localTime: "09:00", tz: "Asia/Shanghai" },
                    previousMissed: true,
                    localOnly: false,
                    searchable: true,
                    version: 3,
                    createdAt: NOW - 86400000,
                    updatedAt: NOW - 300000,
                    deletedAt: null,
                  },
                  isCarryover: false,
                  overdueDays: 0,
                  originalPlanDay: TODAY,
                },
                {
                  item: {
                    id: "it-rec-monthly",
                    noteId: null,
                    kind: "todo",
                    title: "核对月度账单与发票",
                    originalDay: TODAY,
                    planDay: TODAY,
                    startsAt: null,
                    endsAt: null,
                    dueDay: null,
                    dueAt: null,
                    remindAt: NOW + 7200000,
                    remindOffsetMin: null,
                    tz: "Asia/Shanghai",
                    status: "open",
                    completedAt: null,
                    manualDefers: 0,
                    seriesId: "ser-demo-2",
                    occurrenceKey: TODAY + "T18:00",
                    repeatRule: { freq: "monthly", byMonthday: 31, localTime: "18:00", tz: "Asia/Shanghai" },
                    previousMissed: false,
                    localOnly: false,
                    searchable: true,
                    version: 1,
                    createdAt: NOW - 3600000,
                    updatedAt: NOW - 3600000,
                    deletedAt: null,
                  },
                  isCarryover: false,
                  overdueDays: 0,
                  originalPlanDay: TODAY,
                },
              ] : [];
              return {
                today: TODAY,
                nowMs: NOW,
                tz: "Asia/Shanghai",
                rolloverHour: 4,
                carryOverEnabled: false,
                isAfterRollover: true,
                events: [],
                planned: v030Planned,
                dueToday: [],
                prep: [],
                pastIncomplete: [],
                completedToday: [],
              };
            }
            case "complete_item": {
              window.__CONFETTI_DEMO_DONE__ = true;
              return {
                id: args.id || "it-confetti-last",
                noteId: null,
                kind: "todo",
                title: "完成今日最后一项待办",
                originalDay: TODAY,
                planDay: TODAY,
                startsAt: null,
                endsAt: null,
                dueDay: null,
                dueAt: null,
                remindAt: null,
                remindOffsetMin: null,
                tz: "Asia/Shanghai",
                status: "done",
                completedAt: NOW,
                manualDefers: 0,
                seriesId: null,
                occurrenceKey: null,
                repeatRule: null,
                previousMissed: false,
                localOnly: false,
                searchable: true,
                version: (args.version || 1) + 1,
                createdAt: NOW - 3600000,
                updatedAt: NOW,
                deletedAt: null,
              };
            }
            case "play_completion_sound":
              return true;
            case "list_notes":
              return demoNote ? [demoNote, ...notes] : notes;
            case "list_library_notes": {
              const libNotes = SCENARIO.libraryNotes || [
                {
                  id: "lib-arch",
                  title: "星便签 v0.4 融合架构笔记",
                  body: "## 核心原则\\n- [x] 单一记录源，不做割裂双系统\\n- [x] 零冲突 #标签 自动吸收为胶囊\\n- [ ] 完成鸿蒙双栏宽屏适配\\n\\n> 入口永远只有极速便签，按需生长为长文笔记。",
                  day: TODAY,
                  color: "blue",
                  pinnedToLibrary: true,
                  tags: ["架构设计", "鸿蒙迁移"],
                  localOnly: false,
                  searchable: true,
                  version: 2,
                  createdAt: NOW - 7200000,
                  updatedAt: NOW - 1200000,
                  deletedAt: null,
                  completedAt: null,
                  legacyResident: false,
                  legacyResidentAt: null,
                  legacyTitle: null,
                  coverId: null,
                },
                {
                  id: "lib-ohos",
                  title: "HarmonyOS NEXT 真机打包备忘",
                  body: "DevEco 26.0.1.450 + ARM64 N-API 静态库已验证通过。\\n\\u0060\\u0060\\u0060bash\\nscripts/build-ohos-hap.ps1 -BuildMode release\\n\\u0060\\u0060\\u0060",
                  day: TODAY,
                  color: "green",
                  pinnedToLibrary: true,
                  tags: ["鸿蒙迁移"],
                  localOnly: false,
                  searchable: true,
                  version: 1,
                  createdAt: NOW - 86400000,
                  updatedAt: NOW - 3600000,
                  deletedAt: null,
                  completedAt: null,
                  legacyResident: false,
                  legacyResidentAt: null,
                  legacyTitle: null,
                  coverId: null,
                },
                {
                  id: "lib-stream-1",
                  title: "",
                  body: "下午测试 320px 侧栏下五个导航标签的紧凑排布，确认不换行、不截断。",
                  day: TODAY,
                  color: "amber",
                  pinnedToLibrary: false,
                  tags: ["架构设计", "视觉验收"],
                  localOnly: false,
                  searchable: true,
                  version: 1,
                  createdAt: NOW - 10800000,
                  updatedAt: NOW - 10800000,
                  deletedAt: null,
                  completedAt: null,
                  legacyResident: false,
                  legacyResidentAt: null,
                  legacyTitle: null,
                  coverId: null,
                },
              ];
              let filtered = libNotes.slice();
              const kind = args && args.kind;
              if (kind === "note" || (!kind && args && args.onlyPinned)) {
                filtered = filtered.filter((n) => n.pinnedToLibrary);
              } else if (kind === "sticky") {
                filtered = filtered.filter((n) => !n.pinnedToLibrary);
              }
              if (args && args.tag) {
                filtered = filtered.filter((n) => Array.isArray(n.tags) && n.tags.includes(args.tag));
              }
              const offset = (args && args.offset) || 0;
              const limit = (args && args.limit) || 100;
              return filtered.slice(offset, offset + limit);
            }
            case "list_note_sources":
              return [
                {
                  id: "src-demo-1",
                  title: "",
                  snippet: "私密截图双击后偶发卡顿排查记录",
                  day: TODAY,
                  pinnedToLibrary: false,
                  createdAt: NOW - 7200_000,
                  updatedAt: NOW - 7200_000,
                  linkedAt: NOW - 1800_000,
                },
                {
                  id: "src-demo-2",
                  title: "",
                  snippet: "OCR 首次加载内存占用优化思路",
                  day: TODAY,
                  pinnedToLibrary: false,
                  createdAt: NOW - 5400_000,
                  updatedAt: NOW - 5400_000,
                  linkedAt: NOW - 1800_000,
                },
              ];
            case "list_derived_notes":
              return [
                {
                  noteId: "lib-arch",
                  noteTitle: "星便签 v0.4 融合架构笔记",
                  sourceNoteId: "lib-stream-1",
                  createdAt: NOW - 1800_000,
                },
              ];
            case "reorder_notes":
              return [];
            case "delete_tags":
              return { updatedNotes: 2, affectedTags: (args && args.tags) || [] };
            case "rename_tag":
              return { updatedNotes: 2, affectedTags: [(args && args.oldTag) || "", (args && args.newTag) || ""] };
            case "list_tags":
              return [
                { tag: "架构设计", count: 4 },
                { tag: "鸿蒙迁移", count: 3 },
                { tag: "视觉验收", count: 2 },
              ];
            case "draft_note_from_selection":
              return {
                id: "drafted-1",
                title: (args && args.title) || "整理笔记",
                body: "## 整理初稿\\n\\n已汇总所选便签。",
                day: TODAY,
                color: "none",
                pinnedToLibrary: true,
                tags: ["架构设计"],
                localOnly: false,
                searchable: true,
                version: 1,
                createdAt: NOW,
                updatedAt: NOW,
                deletedAt: null,
                completedAt: null,
                legacyResident: false,
                legacyResidentAt: null,
                legacyTitle: null,
                coverId: null,
              };
            case "list_day_notes":
              return demoNote ? [demoNote, ...notes] : notes;
            case "get_note": {
              if (demoNote && (args.id === demoNote.id || !args.id)) return demoNote;
              if (SCENARIO.libraryNotes) {
                const lf = SCENARIO.libraryNotes.find((item) => item.id === args.id);
                if (lf) return lf;
              }
              const found = notes.find((item) => item.id === args.id);
              return found || demoNote || notes[0];
            }
            case "list_items": {
              if (!SCENARIO.v030Samples) return [];
              const isoOffset = (delta) => {
                const dt = new Date(d.getFullYear(), d.getMonth(), d.getDate() + delta);
                return dt.getFullYear() + "-" + String(dt.getMonth() + 1).padStart(2, "0") + "-" + String(dt.getDate()).padStart(2, "0");
              };
              return [
                {
                  id: "up-overdue",
                  noteId: null,
                  kind: "todo",
                  title: "补交上季度差旅发票",
                  originalDay: isoOffset(-1),
                  planDay: isoOffset(-1),
                  startsAt: null,
                  endsAt: null,
                  dueDay: isoOffset(-1),
                  dueAt: null,
                  remindAt: null,
                  remindOffsetMin: null,
                  tz: "Asia/Shanghai",
                  status: "open",
                  completedAt: null,
                  manualDefers: 0,
                  seriesId: null,
                  occurrenceKey: null,
                  repeatRule: null,
                  previousMissed: false,
                  localOnly: false,
                  searchable: true,
                  version: 1,
                  createdAt: NOW - 86400000,
                  updatedAt: NOW - 86400000,
                  deletedAt: null,
                },
                {
                  id: "up-today",
                  noteId: null,
                  kind: "todo",
                  title: "晨间站会与进度同步",
                  originalDay: TODAY,
                  planDay: TODAY,
                  startsAt: null,
                  endsAt: null,
                  dueDay: null,
                  dueAt: null,
                  remindAt: NOW + 3600000,
                  remindOffsetMin: null,
                  tz: "Asia/Shanghai",
                  status: "open",
                  completedAt: null,
                  manualDefers: 0,
                  seriesId: "ser-demo-1",
                  occurrenceKey: TODAY + "T09:00",
                  repeatRule: { freq: "weekly", byWeekday: [1, 3, 5], localTime: "09:00", tz: "Asia/Shanghai" },
                  previousMissed: false,
                  localOnly: false,
                  searchable: true,
                  version: 1,
                  createdAt: NOW - 3600000,
                  updatedAt: NOW - 3600000,
                  deletedAt: null,
                },
                {
                  id: "up-tomorrow",
                  noteId: null,
                  kind: "todo",
                  title: "准备产品版本评审演示材料",
                  originalDay: isoOffset(1),
                  planDay: isoOffset(1),
                  startsAt: null,
                  endsAt: null,
                  dueDay: isoOffset(1),
                  dueAt: null,
                  remindAt: NOW + 90000000,
                  remindOffsetMin: null,
                  tz: "Asia/Shanghai",
                  status: "open",
                  completedAt: null,
                  manualDefers: 0,
                  seriesId: null,
                  occurrenceKey: null,
                  repeatRule: null,
                  previousMissed: false,
                  localOnly: false,
                  searchable: true,
                  version: 1,
                  createdAt: NOW - 1800000,
                  updatedAt: NOW - 1800000,
                  deletedAt: null,
                },
                {
                  id: "up-day3",
                  noteId: null,
                  kind: "todo",
                  title: "核对下周客户拜访行程与资料",
                  originalDay: isoOffset(3),
                  planDay: isoOffset(3),
                  startsAt: null,
                  endsAt: null,
                  dueDay: null,
                  dueAt: null,
                  remindAt: null,
                  remindOffsetMin: null,
                  tz: "Asia/Shanghai",
                  status: "open",
                  completedAt: null,
                  manualDefers: 0,
                  seriesId: null,
                  occurrenceKey: null,
                  repeatRule: null,
                  previousMissed: false,
                  localOnly: false,
                  searchable: true,
                  version: 1,
                  createdAt: NOW - 1200000,
                  updatedAt: NOW - 1200000,
                  deletedAt: null,
                },
              ];
            }
            case "list_drafts":
              return drafts;
            case "get_draft":
              if (SCENARIO.draft) {
                const owner = String(args.ownerKey || "");
                if (!SCENARIO.draftOwnerKey || owner.includes("quick")) return SCENARIO.draft;
              }
              return null;
            case "save_draft":
              return SCENARIO.draft || drafts[0] || null;
            case "delete_draft":
              return null;
            case "list_attachments": {
              const byNote = String(args.noteId || "");
              const byDraft = String(args.draftId || "");
              const fromScenario = demoAttachments.filter((item) =>
                (byNote && item.noteId === byNote) || (byDraft && item.draftId === byDraft),
              );
              if (fromScenario.length > 0) return fromScenario;
              if (args.noteId === "n-long-expand") {
                return [{ id: "att-1", noteId: "n-long-expand", draftId: null, relPath: "sample-note.png", mimeType: "image/png", sizeBytes: 1200, ocrStatus: "done", ocrText: "示例截图", ocrExternalBlocked: false, version: 1, createdAt: NOW }];
              }
              return [];
            }
            case "read_attachment_preview": {
              const preview = demoPreview(args.attachmentId || args.id, Boolean(args.preferOriginal));
              if (preview) return preview;
              return { id: args.attachmentId || args.id || "att-1", relPath: "sample-note.png", mimeType: "image/png", dataUrl: TINY_IMG };
            }
            case "list_trash":
              return trash;
            case "list_trash_page":
              return {
                entries: trash,
                total: SCENARIO.trashTotal ?? trash.length,
                nextCursor: SCENARIO.trashTotal && SCENARIO.trashTotal > trash.length ? "cursor-demo" : null,
                listVersion: "ver-demo",
              };
            case "preview_purge_trash": {
              const totalCount = SCENARIO.trashTotal ?? trash.length;
              const notesCount = totalCount > 2 ? totalCount - 1 : 1;
              return {
                purgeAll: Boolean(args.purgeAll),
                notes: notesCount,
                items: 1,
                attachments: 0,
                total: totalCount,
                protectedNotes: 0,
                protectedItems: 1,
                protectedAttachments: 0,
                confirmationDigest: "demo-digest",
              };
            }
            case "reminder_unhandled":
              return SCENARIO.v051RemindersDemo ? [{
                key: "unhandled-urgent-1",
                remindAt: NOW - 15 * 60000,
                overdueMs: 15 * 60000,
                missed: true,
                state: "displayed",
                displayCount: 1,
                displayedAt: NOW - 15 * 60000,
                item: {
                  id: "it-urgent-1",
                  noteId: null,
                  kind: "todo",
                  title: "核对季度报销发票",
                  originalDay: TODAY,
                  planDay: TODAY,
                  startsAt: null,
                  endsAt: null,
                  dueDay: null,
                  dueAt: null,
                  remindAt: NOW - 15 * 60000,
                  remindOffsetMin: null,
                  tz: "Asia/Shanghai",
                  status: "open",
                  completedAt: null,
                  manualDefers: 0,
                  seriesId: null,
                  occurrenceKey: null,
                  repeatRule: null,
                  previousMissed: false,
                  urgent: true,
                  localOnly: false,
                  searchable: true,
                  version: 1,
                  createdAt: NOW - 3600000,
                  updatedAt: NOW - 1800000,
                  deletedAt: null,
                },
              }] : [];
            case "reminder_pending":
              return SCENARIO.hash === "reminder" ? [{
                key: "sample-reminder", remindAt: NOW, overdueMs: 0, missed: false,
                state: "pending", displayCount: 0, displayedAt: null,
                item: {
                  id: "sample-todo",
                  title: SCENARIO.urgentReminder ? "季度汇报会议（重要）" : "核对出差报销单",
                  kind: "todo",
                  remindAt: NOW,
                  planDay: TODAY,
                  urgent: Boolean(SCENARIO.urgentReminder),
                  repeatRule: SCENARIO.urgentReminder ? { freq: "weekly", interval: 1, byWeekday: [2], localTime: "15:00", tz: "Asia/Shanghai" } : null,
                }
              }] : [];
            case "get_dock_collapsed":
              return Boolean(SCENARIO.collapsed);
            case "get_dock_edge":
              return "right";
            case "set_window_always_on_top":
              return Boolean(args.onTop);
            case "purge_trash_entry":
              return { notes: 1, items: 0, attachments: 0, protectedItems: 0, filesPendingCleanup: 0 };
            case "dock_report_activity":
              return null;
            case "get_memory_status":
              if (SCENARIO.memoryOn) {
                return {
                  installed: true,
                  enabled: true,
                  modelId: "bge-small-zh-v1.5-int8",
                  modelName: "BGE-small-zh-v1.5 INT8",
                  dim: 512,
                  packDir: "C:\\\\Temp\\\\StellaJot-Demo\\\\memory-pack",
                  packBytes: 24600000,
                  packSource: "bundled",
                  installedAt: NOW - 86400000,
                  indexed: 4,
                  total: 4,
                  pending: 0,
                  indexing: false,
                  loaded: false,
                  state: "idle",
                  lastError: null,
                  ocrBusy: false,
                  recommendEnabled: true,
                  inputHintEnabled: false,
                };
              }
              return { enabled: false, installed: false, packVersion: null, indexReady: false, indexedChunks: 0 };
            case "list_memory_clusters":
              return { enabled: Boolean(SCENARIO.memoryOn), clusters: memoryClusters, mutedCount: 0 };
            case "update_memory_cluster":
              return true;
            case "resize_quick_bar":
              return 380;
            case "run_ocr_jobs":
              return [];
            case "parse_time":
              return { input: "", normalizedText: "", hasExplicitDate: false, hasExplicitTime: false, candidates: [] };
            case "today_ms":
              return NOW;
            case "get_app_version":
              return { version: "0.5.0-dev.local", baseVersion: "0.5.0", commit: "local", commitCount: 1, dirty: true, display: "0.5.0 开发版", isPackagedStore: Boolean(SCENARIO.isPackagedStore) };
            case "voice_get_status":
              return {
                supported: true,
                packInstalled: Boolean(SCENARIO.voicePackReady),
                runtimeAvailable: Boolean(SCENARIO.voicePackReady),
                modelId: "sensevoice-small-int8",
                packDir: "C:\\\\Temp\\\\StellaJot-Demo\\\\voice-pack",
                recording: false,
                paused: false,
                mode: null,
                isPrivate: false,
                durationMs: 0,
                maxDurationMs: 120 * 60 * 1000,
                message: null,
              };
            case "voice_start_recording":
              return {
                supported: true,
                packInstalled: true,
                runtimeAvailable: true,
                modelId: "sensevoice-small-int8",
                packDir: "C:\\\\Temp\\\\StellaJot-Demo\\\\voice-pack",
                recording: true,
                paused: false,
                mode: "long",
                isPrivate: false,
                durationMs: 15000,
                maxDurationMs: 120 * 60 * 1000,
                message: null,
              };
            case "voice_start_test":
              return {
                supported: true,
                packInstalled: true,
                runtimeAvailable: true,
                modelId: "sensevoice-small-int8",
                packDir: "C:\\\\Temp\\\\StellaJot-Demo\\\\voice-pack",
                recording: true,
                paused: false,
                mode: "test",
                inputSource: (args && args.inputSource) || "mic",
                isPrivate: false,
                durationMs: 0,
                maxDurationMs: 10000,
                message: null,
              };
            case "voice_stop_test":
              return {
                durationMs: 3600,
                peakLevel: 0.48,
                hasSignal: true,
                inputSource: "mic",
                dataUrl:
                  "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAESsAACJWAAACABAAZGF0YQAAAAA=",
                message: "已检测到有效声音，点击下方即可试听回放",
              };
            case "voice_pause_recording":
              return { supported: true, packInstalled: true, runtimeAvailable: true, modelId: "sensevoice-small-int8", packDir: null, recording: true, paused: true, mode: "long", isPrivate: false, durationMs: 15000, maxDurationMs: 120 * 60 * 1000, message: null };
            case "voice_resume_recording":
            case "voice_cancel_recording":
              return { supported: true, packInstalled: true, runtimeAvailable: true, modelId: "sensevoice-small-int8", packDir: null, recording: false, paused: false, mode: null, isPrivate: false, durationMs: 0, maxDurationMs: 120 * 60 * 1000, message: null };
            case "voice_stop_recording":
              return { durationMs: 15000, transcript: "明天上午十点同步评审", offlineEngineUsed: true, savedAudio: false, attachment: null, tempFilePath: null, message: null };
            case "voice_import_audio_file":
            case "voice_transcribe_attachment":
              return null;
            case "voice_import_pack_dir":
            case "voice_uninstall_pack":
              return { supported: true, packInstalled: true, runtimeAvailable: true, modelId: "sensevoice-small-int8", packDir: "C:\\\\Temp\\\\StellaJot-Demo\\\\voice-pack", recording: false, paused: false, mode: null, isPrivate: false, durationMs: 0, maxDurationMs: 120 * 60 * 1000, message: null };
            case "packs_cancel_download":
              return true;
            case "packs_get_status":
            case "packs_download":
            case "packs_select_dir":
            case "packs_set_enabled":
            case "packs_remove": {
              const ocrEnabled = SCENARIO.ocrEnabled !== false;
              const memEnabled = Boolean(SCENARIO.memoryOn);
              const voiceInstalled = SCENARIO.voicePackReady !== false;
              const voiceEnabled = voiceInstalled && SCENARIO.voiceEnabled !== false;
              return [
                {
                  id: "ocr",
                  name: "离线截图 OCR（PP-OCRv6 Tiny）",
                  description: "本地截图文字识别与搜索建索引",
                  installed: true,
                  enabled: ocrEnabled,
                  bundled: true,
                  runtimeReady: true,
                  modelReady: true,
                  approxSizeLabel: "约 38 MB",
                  installedBytes: 16800000,
                  installDir: "C:\\\\Temp\\\\StellaJot-Demo\\\\ocr",
                  source: "bundled",
                  canRemove: false,
                },
                {
                  id: "memory",
                  name: "本地语义记忆（BGE-small-zh INT8）",
                  description: "离线语义检索与相关记录回捞",
                  installed: true,
                  enabled: memEnabled,
                  bundled: true,
                  runtimeReady: true,
                  modelReady: true,
                  approxSizeLabel: "约 23 MB",
                  installedBytes: 24120382,
                  installDir: "C:\\\\Temp\\\\StellaJot-Demo\\\\memory-pack",
                  source: "bundled",
                  canRemove: false,
                },
                {
                  id: "voice",
                  name: "离线语音转文字（SenseVoice-Small INT8）",
                  description: "120 分钟本地录音与多语种纯离线转写",
                  installed: voiceInstalled,
                  enabled: voiceEnabled,
                  bundled: false,
                  runtimeReady: voiceInstalled,
                  modelReady: voiceInstalled,
                  approxSizeLabel: "约 245 MB",
                  installedBytes: voiceInstalled ? 256000000 : 0,
                  installDir: voiceInstalled ? "C:\\\\Temp\\\\StellaJot-Demo\\\\voice-pack" : null,
                  source: voiceInstalled ? "downloaded" : null,
                  canRemove: voiceInstalled,
                },
              ];
            }
            case "get_autostart_status":
              return { supported: true, enabled: false };
            case "get_shortcut_status":
              return SCENARIO.shortcutError
                ? { accelerator: "Alt+Shift+S", registered: false, error: "快捷键已被其他程序占用，请更换组合", hint: "可点击「修改」选择推荐热键" }
                : { accelerator: "Alt+Shift+S", registered: true, error: null, hint: null };
            case "data_location":
              return "C:\\\\Temp\\\\StellaJot-Demo\\\\data";
            case "list_backups":
              return [];
            case "get_legacy_credential_status":
              return { hasCredentials: false, items: [] };
            case "updater_get_status":
              return SCENARIO.updaterStatus || {
                phase: "idle",
                currentVersion: "0.2.1",
                available: false,
                version: null,
                publishedAt: null,
                notes: null,
                packageKind: null,
                packageBytes: null,
                downloadedBytes: 0,
                totalBytes: null,
                ready: false,
                devBuild: false,
                installDirWritable: true,
                canApply: true,
                message: null,
                releaseUrl: "https://github.com/Sandyzzx/StellaJot/releases/latest",
              };
            case "updater_check":
            case "updater_download":
            case "updater_cancel_download":
            case "updater_apply_and_restart":
              return SCENARIO.updaterStatus || null;
            case "ocr_health":
              return { available: true, running: false, modelLoaded: false };
            case "get_mcp_status":
              return mcpStatus;
            case "list_mcp_audit_log":
              return [];
            case "list_mcp_write_requests":
              return [];
            case "vault_status":
              return {
                initialized: SCENARIO.vaultUninitialized ? false : true,
                unlocked: Boolean(SCENARIO.vaultUnlocked),
                canBlindWrite: SCENARIO.vaultUninitialized ? false : true,
                vaultId: "vault-demo",
                vaultVersion: 1,
                sessionToken: SCENARIO.vaultUnlocked ? 1 : 0,
                idleTimeoutMin: 3,
              };
            case "vault_quick_create_note":
              return { id: "pv-quick-demo", createdAt: Date.now(), sealed: !SCENARIO.vaultUnlocked };
            case "vault_list_notes":
              return args.includeTrash ? privateTrash : privateNotes;
            case "vault_read_attachment_preview":
              return {
                id: args.attachmentId || "patt-demo-1",
                originalName: "private-demo-receipt.png",
                mimeType: "image/svg+xml",
                dataUrl: TINY_IMG,
                version: 2,
                hasAnnotation: true,
                annotationsJson: JSON.stringify({ version: 1, ops: [] }),
              };
            case "vault_open_image_preview":
              return "img-preview-vault";
            case "vault_get_draft":
              return null;
            default:
              return null;
          }
        },
      };
    })();
  `;
}

async function captureScenario(cdp, baseUrl, outFile, width, height, scenario, afterLoadFn) {
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const { identifier } = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: buildMockInitScript(scenario),
  });
  try {
    await cdp.send("Page.navigate", { url: "about:blank" });
    await sleep(100);
    const hash = scenario.hash ? `#/${scenario.hash}` : "";
    await cdp.send("Page.navigate", { url: `${baseUrl}/?s=${encodeURIComponent(outFile)}${hash}` });
    // Wait for the routed page root to actually render
    await cdp.eval(`(async () => {
      for (let i = 0; i < 60; i++) {
        if (document.querySelector(${JSON.stringify(scenario.waitSelector || ".dock-top")})) return true;
        await new Promise(r => setTimeout(r, 100));
      }
      return false;
    })()`);
    await sleep(350);
    let debugState = "";
    if (afterLoadFn) {
      debugState = String((await cdp.eval(afterLoadFn)) ?? "");
      await sleep(350);
    }
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
    const fullPath = path.join(OUT_DIR, outFile);
    fs.writeFileSync(fullPath, Buffer.from(data, "base64"));
    const size = Buffer.from(data, "base64").length;
    console.log(`Captured: ${outFile} (${width}x${height}, ${size} bytes) ${debugState}`);
  } finally {
    await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }).catch(() => {});
  }
}

async function main() {
  if (!fs.existsSync(DIST_DIR)) {
    throw new Error("dist/ does not exist. Run pnpm.cmd run build first.");
  }
  if (!fs.existsSync(EDGE_PATH)) {
    throw new Error(`Microsoft Edge not found at ${EDGE_PATH}`);
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const { server, url } = await startStaticServer(DIST_DIR);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "stellajot-cdp-"));

  const edge = spawn(
    EDGE_PATH,
    [
      "--headless=new",
      "--disable-gpu",
      "--disable-gpu-sandbox",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );

  let wsBase = null;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for Edge CDP")), 15000);
    let buf = "";
    edge.stderr.on("data", (chunk) => {
      buf += String(chunk);
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        wsBase = m[1];
        resolve();
      }
    });
    edge.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  const port = new URL(wsBase).port;
  const targets = await fetchJson(`http://127.0.0.1:${port}/json/list`);
  const pageTarget = targets.find((t) => t.type === "page") || targets[0];
  const cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");

  const clickTab = (label) => `
    (async () => {
      for (let i = 0; i < 30; i++) {
        const btns = Array.from(document.querySelectorAll("button"));
        const target = btns.find(b => b.textContent && b.textContent.trim().startsWith(${JSON.stringify(label)}));
        if (target) { target.click(); return "clicked:" + target.textContent.trim(); }
        await new Promise(r => setTimeout(r, 100));
      }
      return "not-found:" + ${JSON.stringify(label)};
    })()
  `;

  const nowDate = new Date();
  const NOW = Date.now();
  const TODAY = `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, "0")}-${String(nowDate.getDate()).padStart(2, "0")}`;
  const DEMO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400"><rect width="640" height="400" fill="#f8fafc"/><rect x="0" y="0" width="640" height="58" fill="#dbeafe"/><text x="28" y="37" font-family="Segoe UI, sans-serif" font-size="22" font-weight="700" fill="#1e3a8a">StellaJot Demo Receipt (synthetic)</text><rect x="28" y="86" width="584" height="2" fill="#cbd5e1"/><text x="28" y="130" font-family="Segoe UI, sans-serif" font-size="18" fill="#334155">Order No: 2026-1224-DEMO</text><text x="28" y="168" font-family="Segoe UI, sans-serif" font-size="18" fill="#334155">Customer: Synthetic Sample Only</text><text x="28" y="206" font-family="Segoe UI, sans-serif" font-size="18" fill="#334155">Amount: 1280.00 CNY</text><text x="28" y="244" font-family="Segoe UI, sans-serif" font-size="18" fill="#334155">Card: 0000 0000 0000 0000 (placeholder)</text><rect x="28" y="282" width="200" height="64" rx="10" fill="#bfdbfe"/><text x="48" y="320" font-family="Segoe UI, sans-serif" font-size="18" font-weight="600" fill="#1d4ed8">Paid / Demo</text><rect x="260" y="282" width="352" height="64" rx="10" fill="#e2e8f0"/><text x="282" y="320" font-family="Segoe UI, sans-serif" font-size="16" fill="#475569">Generated for visual verification</text></svg>';
  const DEMO_IMG = "data:image/svg+xml;base64," + Buffer.from(DEMO_SVG).toString("base64");
  const LONG_OCR_TEXT = "合成报销单据文字样本\n第一行：差旅报销单据核对清单\n第二行：交通费票据 1280 元\n第三行：住宿费发票 860 元\n第四行：请于周五前提交财务\n第五行：附件与原图仅在本机保存\n第六行：所有内容均为隔离合成样本";
  const demoPreview = (overrides = {}) => ({
    mimeType: "image/svg+xml",
    dataUrl: DEMO_IMG,
    relPath: "2026/12/demo-receipt.png",
    version: 2,
    hasAnnotation: false,
    annotationsJson: null,
    ocrExternalBlocked: false,
    ...overrides,
  });
  const waitForCanvas = `for (let i = 0; i < 50; i++) { if (document.querySelector(".img-viewer-canvas")) break; await new Promise(r => setTimeout(r, 100)); }`;
  const clickToolButton = (label) => `
    (async () => {
      ${waitForCanvas}
      const btn = Array.from(document.querySelectorAll('.img-annotator-toolbar button')).find(b => b.textContent && b.textContent.trim() === ${JSON.stringify(label)});
      if (btn) btn.click();
      await new Promise(r => setTimeout(r, 150));
      return btn ? "tool:" + ${JSON.stringify(label)} : "tool-missing:" + ${JSON.stringify(label)};
    })()
  `;

  try {
    // 01 日程（含 5 行折叠 + 展开对比 + 短便签 + 含图/已完成长文）
    await captureScenario(
      cdp, url, "01-home-schedule-320.png", 320, 780, {},
      `(async () => {
        for (let i = 0; i < 20; i++) {
          const expBtns = Array.from(document.querySelectorAll(".long-note-btn")).filter(b => b.textContent.includes("展开全文"));
          if (expBtns.length > 0) {
            const targetBtn = expBtns[1] || expBtns[0];
            const cardBody = targetBtn.closest(".long-note-wrap")?.querySelector(".note-body-text");
            const beforeH = cardBody ? Math.round(cardBody.getBoundingClientRect().height) : 0;
            targetBtn.click();
            await new Promise(r => setTimeout(r, 150));
            const afterH = cardBody ? Math.round(cardBody.getBoundingClientRect().height) : 0;
            const hasClamp = cardBody ? cardBody.classList.contains("note-body-clamp") : null;
            return "expanded=" + expBtns.length + " beforeH=" + beforeH + " afterH=" + afterH + " hasClamp=" + hasClamp;
          }
          await new Promise(r => setTimeout(r, 100));
        }
        return "no-expand-btns";
      })()`,
    );
    await captureScenario(cdp, url, "01-home-schedule-440.png", 440, 780, {});

    // 02 私密锁定态 & 首次设置独立口令
    await captureScenario(cdp, url, "02-private-locked-320.png", 320, 780, { vaultUnlocked: false }, clickTab("私密"));
    await captureScenario(cdp, url, "02b-private-init-320.png", 320, 780, { vaultUninitialized: true, vaultUnlocked: false }, clickTab("私密"));

    // 03 私密解锁态
    await captureScenario(cdp, url, "03-private-unlocked-320.png", 320, 780, { vaultUnlocked: true }, clickTab("私密"));
    await captureScenario(cdp, url, "03-private-unlocked-440.png", 440, 780, { vaultUnlocked: true }, clickTab("私密"));

    // 04 私密管理 & 私密回收站
    await captureScenario(
      cdp, url, "04-private-manage-320.png", 320, 780, { vaultUnlocked: true },
      `(async () => {
        const tabs = Array.from(document.querySelectorAll("button"));
        const p = tabs.find(b => b.textContent && b.textContent.trim() === "私密");
        if (p) p.click();
        for (let i = 0; i < 30; i++) {
          const btn = document.querySelector('button[aria-label="私密管理"]');
          if (btn) { btn.click(); return "opened-private-manage"; }
          await new Promise(r => setTimeout(r, 100));
        }
        return "missing-private-manage";
      })()`,
    );
    await captureScenario(
      cdp, url, "04b-private-trash-320.png", 320, 780, { vaultUnlocked: true },
      `(async () => {
        const tabs = Array.from(document.querySelectorAll("button"));
        const p = tabs.find(b => b.textContent && b.textContent.trim() === "私密");
        if (p) p.click();
        for (let i = 0; i < 30; i++) {
          const btn = document.querySelector('button[aria-label="私密回收站"]');
          if (btn) { btn.click(); return "opened-private-trash"; }
          await new Promise(r => setTimeout(r, 100));
        }
        return "missing-private-trash";
      })()`,
    );

    // 05 草稿（多来源 + 空态，从设置一级快捷卡片直达）
    const openSettingsQuick = (title) => `(async () => {
      const s = document.querySelector('button[aria-label="设置"]');
      if (s) s.click();
      for (let i = 0; i < 30; i++) {
        const card = Array.from(document.querySelectorAll(".settings-quick-card")).find(c => c.textContent && c.textContent.includes(${JSON.stringify(title)}));
        if (card) { card.click(); return "quick:" + ${JSON.stringify(title)}; }
        await new Promise(r => setTimeout(r, 80));
      }
      return "quick-missing:" + ${JSON.stringify(title)};
    })()`;
    await captureScenario(cdp, url, "05-drafts-view-320.png", 320, 780, {}, openSettingsQuick("草稿箱"));
    await captureScenario(cdp, url, "05b-drafts-empty-320.png", 320, 780, { emptyDrafts: true }, openSettingsQuick("草稿箱"));

    // 06 回收站 + 清空确认预览
    await captureScenario(cdp, url, "06-trash-view-320.png", 320, 780, {}, openSettingsQuick("回收站"));
    await captureScenario(
      cdp, url, "06b-trash-confirm-320.png", 320, 780, { trashTotal: 101 },
      `(async () => {
        const s = document.querySelector('button[aria-label="设置"]');
        if (s) s.click();
        for (let i = 0; i < 30; i++) {
          const card = Array.from(document.querySelectorAll(".settings-quick-card")).find(c => c.textContent && c.textContent.includes("回收站"));
          if (card) { card.click(); break; }
          await new Promise(r => setTimeout(r, 80));
        }
        for (let i = 0; i < 30; i++) {
          const btn = Array.from(document.querySelectorAll("button")).find(b => b.textContent && b.textContent.trim() === "清空回收站");
          if (btn && !btn.disabled) { btn.click(); break; }
          await new Promise(r => setTimeout(r, 100));
        }
        await new Promise(r => setTimeout(r, 200));
        return document.querySelector('[role="alertdialog"]') ? "trash-confirm-opened" : "trash-confirm-missing";
      })()`,
    );

    // 07 设置 -> 高级 -> 连接 AI 助手（收起摘要 + 展开客户端四项管理与修改）
    const openAdvancedCollapsed = `(async () => {
      const settingsBtn = document.querySelector('button[aria-label="设置"]');
      if (settingsBtn) settingsBtn.click();
      for (let i = 0; i < 30; i++) {
        const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
        const advTab = tabs.find(t => t.textContent && t.textContent.trim() === "高级");
        if (advTab) { advTab.click(); await new Promise(r => setTimeout(r, 200)); return "advanced-collapsed"; }
        await new Promise(r => setTimeout(r, 100));
      }
      return "advanced-missing";
    })()`;
    await captureScenario(cdp, url, "07d-settings-advanced-320.png", 320, 780, {}, openAdvancedCollapsed);
    const openMemory = `(async () => {
      await ${openAdvancedCollapsed};
      document.querySelector('button[aria-label="管理本地记忆"]')?.click();
      await new Promise(r => setTimeout(r, 200));
      const grid = document.querySelector(".memory-status-grid");
      if (!grid) return "memory-missing";
      grid.closest("details").open = true;
      grid.scrollIntoView({block:"center"});
      return "memory-status";
    })()`;
    for (const width of [320, 440]) {
      await captureScenario(cdp, url, `07e-memory-${width}.png`, width, 780, { memoryOn: true }, openMemory);
    }
    await captureScenario(cdp, url, "07f-search-320.png", 320, 780, { memoryOn: true },
      `document.querySelector('button[title="搜索"]')?.click()`);
    await captureScenario(cdp, url, "07g-reminder.png", 308, 140,
      { hash: "reminder", waitSelector: ".reminder-primary-line" });
    await captureScenario(cdp, url, "07h-quick.png", 440, 96,
      { hash: "quick-bar", waitSelector: ".quickbar-input" });
    const activateQuickPrivate = `(async () => {
      for (let i = 0; i < 30; i++) {
        const btn = document.querySelector('.vault-lock-btn');
        if (btn) { btn.click(); break; }
        await new Promise(r => setTimeout(r, 80));
      }
      await new Promise(r => setTimeout(r, 250));
      const ta = document.querySelector('.quickbar-input');
      const pressed = document.querySelector('.vault-lock-btn')?.getAttribute('aria-pressed');
      return 'quick-private:pressed=' + pressed + ',placeholder=' + (ta?.getAttribute('placeholder') || '');
    })()`;
    await captureScenario(
      cdp,
      url,
      "07i-quick-private-440.png",
      440,
      104,
      { hash: "quick-bar", waitSelector: ".quickbar-input", vaultUnlocked: false },
      activateQuickPrivate,
    );
    await captureScenario(
      cdp,
      url,
      "07j-quick-private-uninit-440.png",
      440,
      144,
      { hash: "quick-bar", waitSelector: ".quickbar-input", vaultUninitialized: true },
      activateQuickPrivate,
    );

    const openMcpAndEdit = `(async () => {
      const settingsBtn = document.querySelector('button[aria-label="设置"]');
      if (settingsBtn) settingsBtn.click();
      for (let i = 0; i < 30; i++) {
        const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
        const advTab = tabs.find(t => t.textContent && t.textContent.trim() === "高级");
        if (advTab) { advTab.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 30; i++) {
        const manageBtn = document.querySelector('button[aria-label="管理连接 AI 助手"]');
        if (manageBtn) { manageBtn.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 30; i++) {
        const details = document.querySelector(".sj-fold-inline");
        if (details) {
          details.setAttribute("open", "");
          const editBtns = Array.from(document.querySelectorAll(".mcp-client-actions button")).filter(b => b.textContent.trim() === "修改");
          if (editBtns[0]) { editBtns[0].click(); return "mcp-edit-opened"; }
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "mcp-edit-missing";
    })()`;
    await captureScenario(cdp, url, "07-settings-mcp-320.png", 320, 780, {}, openMcpAndEdit);
    await captureScenario(cdp, url, "07-settings-mcp-440.png", 440, 780, {}, openMcpAndEdit);

    // 07b 设置 -> 高级 -> 连接 AI 助手（全局已关闭 + 已取消授权状态）
    const openMcpGlobalOff = `(async () => {
      const settingsBtn = document.querySelector('button[aria-label="设置"]');
      if (settingsBtn) settingsBtn.click();
      for (let i = 0; i < 30; i++) {
        const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
        const advTab = tabs.find(t => t.textContent && t.textContent.trim() === "高级");
        if (advTab) { advTab.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 30; i++) {
        const manageBtn = document.querySelector('button[aria-label="管理连接 AI 助手"]');
        if (manageBtn) { manageBtn.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 30; i++) {
        const details = document.querySelector(".sj-fold-inline");
        if (details) { details.setAttribute("open", ""); return "mcp-global-off-opened"; }
        await new Promise(r => setTimeout(r, 100));
      }
      return "mcp-global-off-missing";
    })()`;
    await captureScenario(cdp, url, "07b-settings-mcp-revoked-320.png", 320, 780, { mcpGlobalOff: true }, openMcpGlobalOff);

    // 07c 设置 -> 高级 -> 连接 AI 助手（最后一个已授权客户端展开「⋯」更多菜单）
    const openMcpLastMoreMenu = `(async () => {
      const settingsBtn = document.querySelector('button[aria-label="设置"]');
      if (settingsBtn) settingsBtn.click();
      for (let i = 0; i < 30; i++) {
        const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
        const advTab = tabs.find(t => t.textContent && t.textContent.trim() === "高级");
        if (advTab) { advTab.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 30; i++) {
        const manageBtn = document.querySelector('button[aria-label="管理连接 AI 助手"]');
        if (manageBtn) { manageBtn.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 30; i++) {
        const details = document.querySelector(".sj-fold-inline");
        if (details) {
          details.setAttribute("open", "");
          const moreBtns = Array.from(document.querySelectorAll(".mcp-more-btn"));
          const lastBtn = moreBtns[moreBtns.length - 1];
          if (lastBtn) {
            lastBtn.scrollIntoView({ block: "end" });
            lastBtn.click();
            await new Promise(r => setTimeout(r, 150));
            return "mcp-more-menu-opened:" + moreBtns.length;
          }
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "mcp-more-menu-missing";
    })()`;
    await captureScenario(cdp, url, "07c-settings-mcp-menu-320.png", 320, 780, {}, openMcpLastMoreMenu);
    await captureScenario(cdp, url, "07c-settings-mcp-menu-440.png", 440, 780, {}, openMcpLastMoreMenu);

    // 08 v0.4.3 笔记 → ✦ 脉络（三平级直达，展开含整理为笔记/转为 #标签）
    const openTopicsExpanded = `(async () => {
      for (let i = 0; i < 40; i++) {
        const tab = Array.from(document.querySelectorAll('[role="tab"]')).find(t => t.textContent && t.textContent.trim() === "笔记");
        if (tab) { tab.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 40; i++) {
        const sub = Array.from(document.querySelectorAll('.notes-subtab')).find(t => t.textContent && t.textContent.includes("脉络"));
        if (sub) { sub.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 40; i++) {
        const card = document.querySelector('.topic-card');
        if (card) {
          const toggle = card.querySelector('.topic-toggle');
          if (toggle) toggle.click();
          await new Promise(r => setTimeout(r, 180));
          return "topics-expanded:" + (document.querySelectorAll('.topic-card').length);
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "topics-missing";
    })()`;
    await captureScenario(cdp, url, "08-topics-320.png", 320, 780, { memoryOn: true }, openTopicsExpanded);
    await captureScenario(cdp, url, "08-topics-440.png", 440, 780, { memoryOn: true }, openTopicsExpanded);
    const openTopicsMenu = `(async () => {
      for (let i = 0; i < 40; i++) {
        const tab = Array.from(document.querySelectorAll('[role="tab"]')).find(t => t.textContent && t.textContent.trim() === "笔记");
        if (tab) { tab.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 40; i++) {
        const sub = Array.from(document.querySelectorAll('.notes-subtab')).find(t => t.textContent && t.textContent.includes("脉络"));
        if (sub) { sub.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 40; i++) {
        const btn = document.querySelector('.topic-more-btn');
        if (btn) { btn.click(); await new Promise(r => setTimeout(r, 150)); return "topic-menu-opened"; }
        await new Promise(r => setTimeout(r, 100));
      }
      return "topic-menu-missing";
    })()`;
    await captureScenario(cdp, url, "08b-topics-menu-320.png", 320, 780, { memoryOn: true }, openTopicsMenu);

    // 09 v0.2.2 截图编辑窗：默认抓手 / 文字工具输入态 / 橡皮擦局部擦除态 / 解析失败只读保护态
    const basePreview = demoPreview();
    await captureScenario(
      cdp,
      url,
      "09-image-pan-900.png",
      900,
      620,
      {
        hash: "image/att-edit",
        waitSelector: ".img-viewer-window",
        previews: { "att-edit": basePreview, "att-edit:orig": basePreview },
      },
      `(async () => { ${waitForCanvas} return document.querySelector(".img-viewer-canvas") ? "canvas-ready" : "canvas-missing"; })()`,
    );
    await captureScenario(
      cdp,
      url,
      "09b-image-text-900.png",
      900,
      620,
      {
        hash: "image/att-edit",
        waitSelector: ".img-viewer-window",
        previews: { "att-edit": basePreview, "att-edit:orig": basePreview },
      },
      `(async () => {
        ${waitForCanvas}
        const btn = Array.from(document.querySelectorAll('.img-annotator-toolbar button')).find(b => b.textContent && b.textContent.trim() === "文字");
        if (btn) btn.click();
        await new Promise(r => setTimeout(r, 150));
        const canvas = document.querySelector('.img-viewer-canvas');
        if (!canvas) return "no-canvas";
        const rect = canvas.getBoundingClientRect();
        canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: rect.left + rect.width * 0.24, clientY: rect.top + rect.height * 0.36, button: 0, pointerId: 1 }));
        await new Promise(r => setTimeout(r, 220));
        const input = document.querySelector('.img-annotator-text-pop input');
        if (!input) return "no-text-input";
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(input, "会议要点：周五前确认");
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise(r => setTimeout(r, 220));
        return "text-input-ready";
      })()`,
    );
    const eraserOps = [
      { kind: "redact", color: "#111827", x: 300, y: 120, w: 280, h: 74 },
      { kind: "mosaic", blockSize: 18, x: 300, y: 214, w: 280, h: 74 },
      { kind: "eraser", width: 26, points: [[312, 150], [380, 166], [460, 148], [560, 160]] },
    ];
    const eraserPreview = demoPreview({
      hasAnnotation: true,
      annotationsJson: JSON.stringify({ version: 1, ops: eraserOps }),
      version: 3,
    });
    await captureScenario(
      cdp,
      url,
      "09c-image-eraser-900.png",
      900,
      620,
      {
        hash: "image/att-eraser",
        waitSelector: ".img-viewer-window",
        previews: { "att-eraser": eraserPreview, "att-eraser:orig": demoPreview() },
      },
      clickToolButton("橡皮擦"),
    );
    const lockedPreview = demoPreview({
      hasAnnotation: true,
      annotationsJson: '{"version":1,"ops":[{"kind":"redact",',
      version: 3,
    });
    await captureScenario(
      cdp,
      url,
      "09d-image-locked-900.png",
      900,
      620,
      {
        hash: "image/att-locked",
        waitSelector: ".img-viewer-window",
        previews: { "att-locked": lockedPreview },
      },
      `(async () => {
        for (let i = 0; i < 40; i++) {
          if (document.querySelector('.img-viewer-lock-banner')) return "lock-banner-visible";
          await new Promise(r => setTimeout(r, 100));
        }
        return "lock-banner-missing";
      })()`,
    );
    await captureScenario(
      cdp,
      url,
      "09e-image-vault-900.png",
      900,
      620,
      {
        hash: "image/vault:patt-demo-1",
        waitSelector: ".img-viewer-window",
        vaultUnlocked: true,
      },
      `(async () => { ${waitForCanvas} return document.querySelector(".img-viewer-canvas") ? "vault-canvas-ready" : "vault-canvas-missing"; })()`,
    );

    // 10 v0.2.2 独立便签窗：移除过时开关 + 历史只读提示 + 加长 OCR 校对框
    const standaloneNote = {
      id: "n-standalone",
      title: "",
      body: "合成独立便签：周五前核对差旅报销单据，交通与住宿发票分类整理后交财务。",
      day: TODAY,
      color: "amber",
      localOnly: true,
      searchable: false,
      version: 2,
      createdAt: NOW - 86400000,
      updatedAt: NOW - 3600000,
      deletedAt: null,
    };
    const noteAttachment = {
      id: "att-note-ocr",
      noteId: "n-standalone",
      draftId: null,
      relPath: "2026/12/receipt-demo.png",
      digest: "b".repeat(64),
      ocrStatus: "done",
      ocrRaw: LONG_OCR_TEXT,
      ocrEdited: null,
      linesJson: null,
      modelVersion: "pp-ocrv6-tiny",
      version: 2,
      createdAt: NOW - 3600000,
      deletedAt: null,
    };
    await captureScenario(
      cdp,
      url,
      "10-note-standalone-ocr-440.png",
      440,
      780,
      {
        hash: "note/n-standalone",
        waitSelector: ".note-card",
        note: standaloneNote,
        attachments: [noteAttachment],
        previews: { "att-note-ocr": { mimeType: "image/svg+xml", dataUrl: DEMO_IMG, relPath: noteAttachment.relPath } },
      },
      `(async () => {
        for (let i = 0; i < 50; i++) {
          const btn = Array.from(document.querySelectorAll('.attachment-strip button')).find(b => b.textContent && b.textContent.trim() === "展开");
          if (btn) { btn.click(); break; }
          await new Promise(r => setTimeout(r, 100));
        }
        await new Promise(r => setTimeout(r, 300));
        const ta = document.querySelector('.ocr-editor textarea');
        return ta ? "ocr-rows=" + ta.getAttribute('rows') + " height=" + Math.round(ta.getBoundingClientRect().height) : "ocr-editor-missing";
      })()`,
    );

    // 11 v0.2.2 快捷浮窗：展开「提取文字」后的加长 OCR 校对框与整体比例
    const quickDraft = {
      id: "draft-demo-ocr",
      ownerKey: "new:quick:" + TODAY,
      body: "整理差旅报销材料",
      contextJson: JSON.stringify({ day: TODAY, color: "amber" }),
      localOnly: false,
      version: 1,
      updatedAt: NOW - 120000,
    };
    const quickAttachment = {
      id: "att-draft-ocr",
      noteId: null,
      draftId: "draft-demo-ocr",
      relPath: "receipt-demo.png",
      digest: "c".repeat(64),
      ocrStatus: "done",
      ocrRaw: LONG_OCR_TEXT,
      ocrEdited: null,
      linesJson: null,
      modelVersion: "pp-ocrv6-tiny",
      version: 2,
      createdAt: NOW - 120000,
      deletedAt: null,
    };
    await captureScenario(
      cdp,
      url,
      "11-quickbar-ocr-440.png",
      440,
      450,
      {
        hash: "quick-bar",
        waitSelector: ".quickbar-screen",
        draft: quickDraft,
        attachments: [quickAttachment],
        previews: { "att-draft-ocr": { mimeType: "image/svg+xml", dataUrl: DEMO_IMG, relPath: quickAttachment.relPath } },
      },
      `(async () => {
        for (let i = 0; i < 50; i++) {
          const btn = Array.from(document.querySelectorAll('.composer-attachments button')).find(b => b.textContent && b.textContent.trim() === "提取文字");
          if (btn) { btn.click(); break; }
          await new Promise(r => setTimeout(r, 100));
        }
        await new Promise(r => setTimeout(r, 350));
        const ta = document.querySelector('.ocr-editor textarea');
        return ta ? "quick-ocr-rows=" + ta.getAttribute('rows') + " height=" + Math.round(ta.getBoundingClientRect().height) : "quick-ocr-missing";
      })()`,
    );

    // 12 v0.2.2 设置 -> 数据 -> 关于与数据目录：应用更新发现新版 / 已就绪状态
    const updaterAvailableStatus = {
      phase: "available",
      currentVersion: "0.2.1",
      available: true,
      version: "0.2.2",
      publishedAt: "2026-12-24T08:00:00.000Z",
      notes:
        "快捷浮窗自动收起与草稿保护更可靠\n截图标注新增橡皮擦与文字工具\n脉络卡片标题更清晰，减少视觉干扰",
      packageKind: "core",
      packageBytes: 5347737,
      downloadedBytes: 0,
      totalBytes: 5347737,
      ready: false,
      devBuild: false,
      installDirWritable: true,
      canApply: true,
      message: null,
      releaseUrl: "https://github.com/Sandyzzx/StellaJot/releases/latest",
    };
    const updaterReadyStatus = {
      ...updaterAvailableStatus,
      phase: "ready",
      packageKind: "full",
      packageBytes: 41104179,
      downloadedBytes: 41104179,
      totalBytes: 41104179,
      ready: true,
      notes:
        "完整更新 v0.2.2：含离线 OCR 与本地记忆增强模型\n快捷浮窗、截图编辑与脉络卡片体验改进",
    };
    const openUpdaterAbout = (clickCheck, expectedText) => `(async () => {
      const settingsBtn = document.querySelector('button[aria-label="设置"]');
      if (settingsBtn) settingsBtn.click();
      for (let i = 0; i < 40; i++) {
        const tab = Array.from(document.querySelectorAll('[role="tab"]')).find(t => t.textContent && t.textContent.trim() === "数据");
        if (tab) { tab.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 40; i++) {
        const btn = document.querySelector('button[aria-label="检查更新"]');
        if (btn) { ${clickCheck ? "btn.click();" : ""} break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 60; i++) {
        const el = document.querySelector('.updater-status');
        if (el && el.textContent && el.textContent.includes(${JSON.stringify(expectedText)})) {
          const details = el.closest('details');
          (details || el).scrollIntoView({ block: "start" });
          await new Promise(r => setTimeout(r, 250));
          return "updater-visible:" + Math.round(el.getBoundingClientRect().height);
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "updater-status-missing";
    })()`;
    await captureScenario(
      cdp,
      url,
      "12-settings-updater-320.png",
      320,
      780,
      { updaterStatus: updaterAvailableStatus },
      openUpdaterAbout(true, "发现新版本"),
    );
    await captureScenario(
      cdp,
      url,
      "12b-settings-updater-440.png",
      440,
      780,
      { updaterStatus: updaterReadyStatus },
      openUpdaterAbout(false, "更新已就绪"),
    );

    // 13 v0.3.0 主页：清单进度/勾选 + 网址高亮 + 重复待办（↻ 每周一、三、五 + 上次未完成）+ 周历菱形打点
    await captureScenario(
      cdp,
      url,
      "13-v030-schedule-320.png",
      320,
      780,
      { v030Samples: true },
    );
    await captureScenario(
      cdp,
      url,
      "13b-v030-schedule-440.png",
      440,
      780,
      { v030Samples: true },
    );

    // 14 v0.3.0 月历弹出面板（320 & 440）
    const openMonthCal = `(async () => {
      for (let i = 0; i < 40; i++) {
        const btn = document.querySelector('.month-cal-trigger');
        if (btn) { btn.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 40; i++) {
        if (document.querySelector('.month-cal-popover')) {
          await new Promise(r => setTimeout(r, 200));
          return "month-cal-open";
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "month-cal-missing";
    })()`;
    await captureScenario(cdp, url, "14-v030-month-cal-320.png", 320, 780, { v030Samples: true }, openMonthCal);
    await captureScenario(cdp, url, "14b-v030-month-cal-440.png", 440, 780, { v030Samples: true }, openMonthCal);

    // 15 v0.3.0 重复提醒选择器展开态（320 & 440）
    const openRepeatPicker = `(async () => {
      for (let i = 0; i < 40; i++) {
        const bell = document.querySelector('.a3-bell-btn');
        if (bell) { bell.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 40; i++) {
        const sec = document.querySelector('.reminder-repeat-section');
        if (sec) {
          sec.scrollIntoView({ block: "center" });
          await new Promise(r => setTimeout(r, 200));
          return "repeat-picker-open";
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "repeat-picker-missing";
    })()`;
    await captureScenario(cdp, url, "15-v030-recurring-picker-320.png", 320, 780, { v030Samples: true }, openRepeatPicker);
    await captureScenario(cdp, url, "15b-v030-recurring-picker-440.png", 440, 780, { v030Samples: true }, openRepeatPicker);

    // 16 v0.3.0 设置 → 常规：自定义快捷热键（含冲突提示与录制面板）
    const openHotkeySettings = `(async () => {
      const settingsBtn = document.querySelector('button[aria-label="设置"]');
      if (settingsBtn) settingsBtn.click();
      for (let i = 0; i < 40; i++) {
        const kbd = document.querySelector('.sj-kbd');
        if (kbd) {
          const btn = kbd.parentElement && kbd.parentElement.querySelector('button');
          if (btn) btn.click();
          await new Promise(r => setTimeout(r, 220));
          return document.querySelector('.shortcut-recorder') ? "hotkey-recorder-open" : "hotkey-visible";
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "hotkey-missing";
    })()`;
    await captureScenario(cdp, url, "16-v030-settings-hotkey-320.png", 320, 780, { shortcutError: true }, openHotkeySettings);

    // 17 v0.3.0 链接右键菜单（替代 WebView2 原生菜单：在浏览器中打开 / 复制链接）
    const openLinkCtxMenu = `(async () => {
      for (let i = 0; i < 40; i++) {
        const link = document.querySelector('.note-inline-url');
        if (link) {
          const rect = link.getBoundingClientRect();
          link.dispatchEvent(new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            clientX: Math.round(rect.left + 20),
            clientY: Math.round(rect.bottom + 2),
          }));
          await new Promise(r => setTimeout(r, 200));
          return document.querySelector('.note-url-context-menu') ? "link-ctx-menu-open" : "link-ctx-menu-missing";
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "link-missing";
    })()`;
    await captureScenario(cdp, url, "17-v030-link-context-menu-320.png", 320, 780, { v030Samples: true }, openLinkCtxMenu);

    // 18 提醒汇总视图（320 & 440）
    const openUpcoming7 = `(async () => {
      for (let i = 0; i < 40; i++) {
        const btn = Array.from(document.querySelectorAll('.dock-nav-tab')).find(b => b.textContent && b.textContent.includes("提醒"));
        if (btn) { btn.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 40; i++) {
        if (document.querySelector('.upcoming-group')) {
          await new Promise(r => setTimeout(r, 200));
          return "upcoming-ready";
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "upcoming-missing";
    })()`;
    await captureScenario(cdp, url, "18-upcoming-7days-320.png", 320, 780, { v030Samples: true }, openUpcoming7);
    await captureScenario(cdp, url, "18b-upcoming-7days-440.png", 440, 780, { v030Samples: true }, openUpcoming7);

    // 19 原位编辑工具栏（退役「更多」「收起」，补上「删除」）
    const openInlineEdit = `(async () => {
      for (let i = 0; i < 40; i++) {
        const card = document.querySelector('.note-card-main');
        if (card) { card.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 40; i++) {
        const del = document.querySelector('.inline-editor-tools .delete-btn');
        if (del) {
          await new Promise(r => setTimeout(r, 220));
          const hasMore = Boolean(document.querySelector('.inline-editor-tools .more-btn'));
          const hasCollapse = Boolean(document.querySelector('.inline-editor-tools .collapse-btn'));
          return "inline-edit:del=true,more=" + hasMore + ",collapse=" + hasCollapse;
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "inline-edit-missing";
    })()`;
    await captureScenario(cdp, url, "19-inline-editor-delete-320.png", 320, 780, {}, openInlineEdit);

    // 20 独立便签窗：选用颜色底色 + 已保存置顶精简模式（仅 置顶 + × 两按钮）
    const pinAndSaveNote = `(async () => {
      for (let i = 0; i < 40; i++) {
        const pin = document.querySelector('button[aria-label="置顶"]');
        if (pin) { pin.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 40; i++) {
        const card = document.querySelector('.note-card.is-minimal-pinned');
        if (card) {
          await new Promise(r => setTimeout(r, 200));
          const btns = card.querySelectorAll('.note-topbar-actions button').length;
          return "minimal-pinned:btns=" + btns;
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "minimal-pinned-missing";
    })()`;
    await captureScenario(
      cdp,
      url,
      "20-note-pinned-minimal-440.png",
      440,
      360,
      {
        hash: "note/n-standalone",
        waitSelector: ".note-card",
        note: standaloneNote,
      },
      pinAndSaveNote,
    );

    // 21 回收站单条彻底删除（免二次确认直接可见）
    const openTrashSingleDelete = `(async () => {
      const s = document.querySelector('button[aria-label="设置"]');
      if (s) s.click();
      for (let i = 0; i < 30; i++) {
        const card = Array.from(document.querySelectorAll('.settings-quick-card')).find(c => c.textContent && c.textContent.includes("回收站"));
        if (card) { card.click(); break; }
        await new Promise(r => setTimeout(r, 80));
      }
      for (let i = 0; i < 40; i++) {
        const del = Array.from(document.querySelectorAll('.trash-entry-actions button')).find(b => b.textContent && b.textContent.trim() === "彻底删除");
        if (del) {
          await new Promise(r => setTimeout(r, 200));
          return "trash-single-direct-ready";
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "trash-single-missing";
    })()`;
    await captureScenario(cdp, url, "21-trash-single-delete-320.png", 320, 780, {}, openTrashSingleDelete);

    // 22 草稿点击「继续编辑」直接恢复到输入框并聚焦
    const restoreDraftAndVerify = `(async () => {
      const s = document.querySelector('button[aria-label="设置"]');
      if (s) s.click();
      for (let i = 0; i < 30; i++) {
        const card = Array.from(document.querySelectorAll('.settings-quick-card')).find(c => c.textContent && c.textContent.includes("草稿箱"));
        if (card) { card.click(); break; }
        await new Promise(r => setTimeout(r, 80));
      }
      for (let i = 0; i < 40; i++) {
        const cont = Array.from(document.querySelectorAll('.dock-panel-root button')).find(b => b.textContent && b.textContent.trim() === "继续编辑");
        if (cont) {
          cont.click();
          break;
        }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 40; i++) {
        const ta = document.querySelector('.compose-slot textarea.quickbar-input');
        if (ta && ta.value && ta.value.includes("准备明天评审")) {
          await new Promise(r => setTimeout(r, 200));
          return "draft-restored:len=" + ta.value.length + ",focused=" + (document.activeElement === ta);
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "draft-restore-missing";
    })()`;
    await captureScenario(cdp, url, "22-draft-restored-320.png", 320, 780, {}, restoreDraftAndVerify);

    // 23 私密空间点击卡片原位编辑（验证无额外右侧滑条、含截图/清单/色点/删除/保存与淡彩底色）
    const openPrivateInlineEdit = `(async () => {
      const tab = Array.from(document.querySelectorAll('[role="tab"]')).find(t => t.textContent && t.textContent.trim() === "私密");
      if (tab) tab.click();
      for (let i = 0; i < 40; i++) {
        const card = document.querySelector('.vault-card-list .note-card-main');
        if (card) { card.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 40; i++) {
        const ta = document.querySelector('.vault-inline-editor textarea');
        if (ta) {
          await new Promise(r => setTimeout(r, 220));
          return "private-inline-edit:overflow=" + getComputedStyle(ta).overflowY;
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "private-inline-edit-missing";
    })()`;
    await captureScenario(cdp, url, "23-private-inline-edit-320.png", 320, 780, { vaultUnlocked: true }, openPrivateInlineEdit);

    // 24 P2 暗色主题「暮紫」视觉验收门禁（主页 / 设置常规 / 私密锁定）
    await captureScenario(cdp, url, "24-dark-home-320.png", 320, 780, { theme: "dusk", v030Samples: true });
    const openDarkSettings = `(async () => {
      const settingsBtn = document.querySelector('button[aria-label="设置"]');
      if (settingsBtn) settingsBtn.click();
      for (let i = 0; i < 40; i++) {
        if (document.querySelector('.sj-themes')) {
          await new Promise(r => setTimeout(r, 220));
          return "dark-settings-open";
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "dark-settings-missing";
    })()`;
    await captureScenario(cdp, url, "24b-dark-settings-320.png", 320, 780, { theme: "dusk" }, openDarkSettings);
    await captureScenario(cdp, url, "24c-dark-private-locked-320.png", 320, 780, { theme: "dusk", vaultLocked: true }, clickTab("私密"));
    // 25 HarmonyOS 移动端设置页（默认白瓷 + 设置页最顶部直达草稿箱/回收站 + 鸿蒙原生能力卡片）
    await captureScenario(
      cdp,
      url,
      "25-ohos-mobile-settings-320.png",
      320,
      780,
      { platformOverride: "harmonyos-mobile", theme: "porcelain" },
      `(async () => {
        for (let i = 0; i < 40; i++) {
          const btn = document.querySelector('.mobile-top-icon-btn[aria-label="设置"], .dock-settings-btn');
          if (btn) { btn.click(); break; }
          await new Promise(r => setTimeout(r, 80));
        }
        for (let i = 0; i < 40; i++) {
          if (document.querySelector('.settings-drawer')) {
            await new Promise(r => setTimeout(r, 260));
            const hasQuick = !!document.querySelector('.mobile-settings-quick-row');
            return 'ohos-settings-open:hasQuick=' + hasQuick;
          }
          await new Promise(r => setTimeout(r, 80));
        }
        return 'ohos-settings-missing';
      })()`,
    );

    // 25b 鸿蒙折叠屏外屏（380×840 方案 B 悬浮录入胶囊 + 默认白瓷 + 顶部 4 分段切换）
    await captureScenario(
      cdp,
      url,
      "25b-ohos-fold-outer-380.png",
      380,
      840,
      { platformOverride: "harmonyos-mobile", theme: "porcelain" },
      `(async () => {
        await new Promise(r => setTimeout(r, 350));
        const hasCollapse = !!document.querySelector('button[aria-label="收起到右侧"]');
        const hasCapsule = !!document.querySelector('.mobile-capture-capsule');
        const palette = document.documentElement.dataset.themePalette || '';
        return 'ohos-outer:hasCollapse=' + hasCollapse + ',capsule=' + hasCapsule + ',palette=' + palette;
      })()`,
    );

    // 25c 鸿蒙折叠屏展开内屏（720×780 左侧 64px 导轨 + 笔记双栏自动释放）
    await captureScenario(
      cdp,
      url,
      "25c-ohos-fold-expanded-720.png",
      720,
      780,
      { platformOverride: "harmonyos-mobile", theme: "porcelain" },
      `(async () => {
        for (let i = 0; i < 40; i++) {
          const btn = Array.from(document.querySelectorAll('.mobile-rail-item, .dock-nav-tab')).find(b => b.textContent && b.textContent.trim() === "笔记");
          if (btn) { btn.click(); break; }
          await new Promise(r => setTimeout(r, 80));
        }
        for (let i = 0; i < 40; i++) {
          const card = document.querySelector('.library-note-card');
          if (card) { card.click(); break; }
          await new Promise(r => setTimeout(r, 80));
        }
        await new Promise(r => setTimeout(r, 350));
        const studio = !!document.querySelector('.notes-library-pane-studio .note-card');
        const rail = !!document.querySelector('.mobile-nav-rail');
        return 'ohos-expanded:dualPane=' + studio + ',rail=' + rail;
      })()`,
    );

    // 26 v0.4.0 桌面置顶贴纸态（有标题放入 29px 顶栏 vs 无标题顶栏留白不重复）
    const stickyTitledNote = {
      id: "n-sticky-titled",
      title: "下午架构评审清单",
      body: "- [x] 核对 Schema v14 标签索引\n- [ ] 确认桌面贴纸 1px 柔和描边\n- [ ] 检查 720×700 长文笔记居中版心\n\n```rust\nlet schema_version = 14;\n```",
      day: "2026-12-27",
      color: "blue",
      pinnedToLibrary: true,
      tags: ["架构设计"],
      localOnly: false,
      searchable: true,
      version: 2,
      createdAt: Date.now() - 3600000,
      updatedAt: Date.now() - 600000,
      deletedAt: null,
      completedAt: null,
      legacyResident: false,
      legacyResidentAt: null,
      legacyTitle: null,
      coverId: null,
    };
    await captureScenario(
      cdp,
      url,
      "26-sticky-titled-300.png",
      300,
      260,
      {
        hash: "note/n-sticky-titled?pinned=1&read=1",
        waitSelector: ".note-card.is-minimal-pinned",
        note: stickyTitledNote,
        attachments: [
          {
            id: "att-sticky-demo",
            noteId: "n-sticky-titled",
            draftId: null,
            relPath: "sticky-demo.png",
            mimeType: "image/png",
            sizeBytes: 2048,
            ocrStatus: "done",
            ocrRaw: "不应显示在桌面贴纸上的识别文字",
            ocrEdited: null,
            linesJson: null,
            modelVersion: "PP-OCRv6Tiny",
            annotatedRelPath: "attachments/sticky-demo.ann.png",
            ocrExternalBlocked: false,
            version: 1,
            createdAt: Date.now() - 10000,
          },
        ],
      },
    );

    const stickyUntitledNote = {
      ...stickyTitledNote,
      id: "n-sticky-untitled",
      title: "",
      color: "amber",
      body: "下班顺手买牛奶和全麦吐司\n- [ ] 顺路取门口快递\n- [ ] 记得给绿植浇水",
    };
    await captureScenario(
      cdp,
      url,
      "26b-sticky-untitled-300.png",
      300,
      260,
      {
        hash: "note/n-sticky-untitled?pinned=1&read=1",
        waitSelector: ".note-card.is-minimal-pinned",
        note: stickyUntitledNote,
      },
    );

    // 27 v0.4.0 放大长文笔记态（720×700 浅色纸白 / 暮紫深色 / 向下滚动吸顶标题）
    const studioLongNote = {
      id: "n-studio-long",
      title: "星便签 v0.4 便签与笔记融合设计",
      body: [
        "## 一、单一记录源与渐进生长",
        "保持星便签 **0.5 秒极速记下、按日程流转、100% 本地优先** 的轻盈感，不强迫用户在记录前选择「便签还是笔记」。",
        "",
        "> 入口永远只有极速便签；按需打下 `#标签` 进入专题流，点开放大窗或标星 `★` 自然沉淀为常驻长笔记。",
        "",
        "## 二、关键验收清单",
        "- [x] Schema v14 增量迁移（`pinned_to_library` + `note_tags` 索引表）",
        "- [x] 零冲突 `#标签` 语法：自动跳过 `# 标题`、代码块、URL 与 `#5B62F6` 色值",
        "- [ ] 桌面贴纸态与放大长文笔记态真机视觉复核",
        "",
        "## 三、核心命令参考",
        "```powershell",
        "powershell -ExecutionPolicy Bypass -File scripts\\verify-all.ps1",
        "powershell -ExecutionPolicy Bypass -File scripts\\build-ohos-hap.ps1 -BuildMode release",
        "```",
        "",
        "## 四、跨端形态对照",
        "| 终端形态 | 主视图 | 笔记编辑态 |",
        "| --- | --- | --- |",
        "| Windows 桌面 | 320px 右侧停靠栏 | 720×700 居中白纸 / 300×260 贴纸 |",
        "| 鸿蒙手机 | 日程 / 笔记 / 私密 | 全屏沉浸式纸面写作台 |",
        "| 鸿蒙平板 / PC | 宽屏双栏（左专题 + 右长文） | 原生多窗并排 |",
        "",
        "## 五、后续演进观察",
        "继续观察本地 BGE-small-zh-v1.5 语义回捞在时间衰减策略下的精准度，确保跨季度历史碎片自然分簇，不出现黑盒误归类。",
        "",
        "补充说明：长文滚过顶部大标题后，42px 吸顶顶栏左侧平滑淡入单行缩略标题，读 3000 字长文也不迷路。",
      ].join("\n"),
      day: "2026-12-27",
      color: "blue",
      pinnedToLibrary: true,
      tags: ["架构设计", "鸿蒙迁移", "v0.4"],
      localOnly: false,
      searchable: true,
      version: 3,
      createdAt: Date.now() - 7200000,
      updatedAt: Date.now() - 300000,
      deletedAt: null,
      completedAt: null,
      legacyResident: false,
      legacyResidentAt: null,
      legacyTitle: null,
      coverId: null,
    };

    await captureScenario(
      cdp,
      url,
      "27-note-studio-light-720.png",
      720,
      700,
      {
        hash: "note/n-studio-long?read=1",
        waitSelector: ".note-card.is-studio",
        note: studioLongNote,
      },
    );
    await captureScenario(
      cdp,
      url,
      "27b-note-studio-dark-720.png",
      720,
      700,
      {
        theme: "dusk",
        hash: "note/n-studio-long?read=1",
        waitSelector: ".note-card.is-studio",
        note: studioLongNote,
      },
    );
    const scrollStudioPastTitle = `(async () => {
      for (let i = 0; i < 40; i++) {
        const sc = document.querySelector('.note-studio-scroll');
        if (sc) {
          sc.scrollTop = 220;
          sc.dispatchEvent(new Event('scroll'));
          await new Promise(r => setTimeout(r, 250));
          const vis = Boolean(document.querySelector('.note-sticky-scroll-title.is-visible'));
          return "studio-scrolled:stickyTitle=" + vis;
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "studio-scroll-missing";
    })()`;
    await captureScenario(
      cdp,
      url,
      "27c-note-studio-scrolled-720.png",
      720,
      700,
      {
        hash: "note/n-studio-long?read=1",
        waitSelector: ".note-card.is-studio",
        note: studioLongNote,
      },
      scrollStudioPastTitle,
    );
    await captureScenario(
      cdp,
      url,
      "27d-note-studio-narrow-420.png",
      420,
      620,
      {
        hash: "note/n-studio-long?read=1",
        waitSelector: ".note-card.is-studio",
        note: studioLongNote,
      },
    );
    const openStudioSources = `(async () => {
      for (let i = 0; i < 40; i++) {
        const toggle = document.querySelector('.note-sources-toggle');
        const sc = document.querySelector('.note-studio-scroll');
        if (toggle && sc) {
          toggle.click();
          await new Promise(r => setTimeout(r, 150));
          sc.scrollTop = sc.scrollHeight;
          sc.dispatchEvent(new Event('scroll'));
          await new Promise(r => setTimeout(r, 200));
          return "studio-sources-open:" + document.querySelectorAll('.note-source-item').length;
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "studio-sources-missing";
    })()`;
    await captureScenario(
      cdp,
      url,
      "27e-note-studio-sources-720.png",
      720,
      700,
      {
        hash: "note/n-studio-long?read=1",
        waitSelector: ".note-card.is-studio",
        note: studioLongNote,
      },
      openStudioSources,
    );

    const openStudioTagSuggest = `(async () => {
      for (let i = 0; i < 40; i++) {
        const ta = document.querySelector('textarea.note-body-input');
        if (ta) {
          ta.focus();
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
          const next = ta.value + '\\n补充验收要点 #';
          setter.call(ta, next);
          ta.setSelectionRange(next.length, next.length);
          ta.dispatchEvent(new Event('input', { bubbles: true }));
          break;
        }
        await new Promise(r => setTimeout(r, 80));
      }
      for (let i = 0; i < 40; i++) {
        const bar = document.querySelector('.quickbar-tag-suggest.in-note-studio');
        if (bar) {
          const chips = bar.querySelectorAll('.quickbar-tag-suggest-chip').length;
          return 'studio-tag-suggest:chips=' + chips;
        }
        await new Promise(r => setTimeout(r, 80));
      }
      return 'studio-tag-suggest-missing';
    })()`;
    await captureScenario(
      cdp,
      url,
      "27f-note-studio-tag-suggest-720.png",
      720,
      700,
      {
        hash: "note/n-studio-long",
        waitSelector: ".note-card.is-studio",
        note: { ...studioLongNote, tags: ["v0.4"] },
      },
      openStudioTagSuggest,
    );

    // 28 v0.4.0 主面板「笔记 / 专题流」视图（320px 窄栏 + 960px 鸿蒙平板/PC 双栏）
    const openNotesTab = `(async () => {
      for (let i = 0; i < 40; i++) {
        const btn = Array.from(document.querySelectorAll('.dock-nav-tab')).find(b => b.textContent && b.textContent.trim() === "笔记");
        if (btn) { btn.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 40; i++) {
        if (document.querySelector('.library-note-card')) {
          await new Promise(r => setTimeout(r, 220));
          return "notes-tab-ready";
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "notes-tab-missing";
    })()`;
    await captureScenario(cdp, url, "28-notes-library-320.png", 320, 780, {}, openNotesTab);
    const openManualTopics = `(async () => {
      for (let i = 0; i < 40; i++) {
        const btn = Array.from(document.querySelectorAll('.dock-nav-tab')).find(b => b.textContent && b.textContent.trim() === "笔记");
        if (btn) { btn.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 40; i++) {
        const sub = Array.from(document.querySelectorAll('.notes-subtab')).find(t => t.textContent && t.textContent.includes("标签"));
        if (sub) { sub.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 40; i++) {
        const chip = Array.from(document.querySelectorAll('.notes-tag-chip')).find(c => c.textContent && c.textContent.includes("#架构设计"));
        if (chip) { chip.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 40; i++) {
        if (document.querySelector('.sticky-provenance-link')) {
          await new Promise(r => setTimeout(r, 220));
          return "tags-cross-ready";
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "tags-cross-missing";
    })()`;
    await captureScenario(cdp, url, "28c-notes-manual-topics-320.png", 320, 780, { memoryOn: true }, openManualTopics);
    const openTagManage = `(async () => {
      for (let i = 0; i < 40; i++) {
        const btn = Array.from(document.querySelectorAll('.dock-nav-tab')).find(b => b.textContent && b.textContent.trim() === "笔记");
        if (btn) { btn.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 40; i++) {
        const sub = Array.from(document.querySelectorAll('.notes-subtab')).find(t => t.textContent && t.textContent.includes("标签"));
        if (sub) { sub.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 40; i++) {
        const manageBtn = document.querySelector('.tag-manage-toggle');
        if (manageBtn) {
          manageBtn.click();
          await new Promise(r => setTimeout(r, 200));
          const cb = document.querySelector('.tag-manage-panel input[type="checkbox"]');
          if (cb) cb.click();
          await new Promise(r => setTimeout(r, 150));
          return "tag-manage-ready:" + document.querySelectorAll('.tag-manage-row').length;
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "tag-manage-missing";
    })()`;
    await captureScenario(cdp, url, "28d-tag-manage-320.png", 320, 780, { memoryOn: true }, openTagManage);
    const openNotesWide = `(async () => {
      for (let i = 0; i < 40; i++) {
        const btn = Array.from(document.querySelectorAll('[role="tab"]')).find(b => b.textContent && b.textContent.trim() === "笔记");
        if (btn) { btn.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 40; i++) {
        const card = document.querySelector('.library-note-card');
        if (card) {
          card.click();
          await new Promise(r => setTimeout(r, 300));
          return "notes-wide-ready";
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "notes-wide-missing";
    })()`;
    await captureScenario(
      cdp,
      url,
      "28b-notes-library-wide-960.png",
      960,
      720,
      { note: studioLongNote },
      openNotesWide,
    );

    // 29 方案 A · 极简白瓷流（porcelain）：纯白背景、去卡片外框、3px 左侧色条、折叠/展开输入栏与设置四色卡
    const blurComposer = `(async () => {
      if (document.activeElement && typeof document.activeElement.blur === "function") {
        document.activeElement.blur();
      }
      await new Promise(r => setTimeout(r, 260));
      const tools = document.querySelector('.bento-compose-bottom .composer-tools');
      return "porcelain-idle:toolsH=" + (tools ? Math.round(tools.getBoundingClientRect().height) : -1);
    })()`;
    const focusComposer = `(async () => {
      const ta = document.querySelector('.bento-compose-bottom .quickbar-input');
      if (ta) {
        ta.focus();
        await new Promise(r => setTimeout(r, 260));
      }
      const tools = document.querySelector('.bento-compose-bottom .composer-tools');
      return "porcelain-focused:toolsH=" + (tools ? Math.round(tools.getBoundingClientRect().height) : -1);
    })()`;
    await captureScenario(cdp, url, "29-porcelain-home-320.png", 320, 780, { theme: "porcelain", v030Samples: true }, blurComposer);
    await captureScenario(cdp, url, "29b-porcelain-home-focused-320.png", 320, 780, { theme: "porcelain", v030Samples: true }, focusComposer);
    await captureScenario(cdp, url, "29c-porcelain-home-440.png", 440, 780, { theme: "porcelain", v030Samples: true }, blurComposer);
    await captureScenario(cdp, url, "29d-porcelain-settings-320.png", 320, 780, { theme: "porcelain" }, openDarkSettings);
    await captureScenario(cdp, url, "29e-porcelain-notes-320.png", 320, 780, { theme: "porcelain", memoryOn: true }, openNotesTab);
    await captureScenario(
      cdp,
      url,
      "29f-porcelain-collapsed-320.png",
      320,
      780,
      { theme: "porcelain", collapsed: true, waitSelector: ".dock-edge-handle" },
      `(async () => {
        const dock = document.querySelector('.main-dock');
        const bg = dock ? getComputedStyle(dock).backgroundColor : 'missing';
        return "porcelain-collapsed:bg=" + bg;
      })()`,
    );

    // 30 v0.5.0 离线语音录音条、语音拆分菜单与统一离线引擎包（含下载进度条）
    const openVoiceBar = `(async () => {
      for (let i = 0; i < 40; i++) {
        const mic = document.querySelector('.bento-compose-bottom button[aria-label="语音输入"]');
        if (mic) {
          mic.click();
          await new Promise(r => setTimeout(r, 260));
          return document.querySelector('.voice-rec-bar') ? "voice-bar-ready" : "voice-bar-missing";
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "mic-missing";
    })()`;
    const openVoiceSplitMenu = `(async () => {
      for (let i = 0; i < 40; i++) {
        const caret = document.querySelector('.bento-compose-bottom button[aria-label="更多语音方式"]');
        if (caret) {
          caret.click();
          await new Promise(r => setTimeout(r, 240));
          return document.querySelector('.voice-menu') ? "voice-menu-ready" : "voice-menu-missing";
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "voice-caret-missing";
    })()`;
    const openSettingsPacks = `(async () => {
      for (let i = 0; i < 40; i++) {
        const btn = document.querySelector('button[aria-label="设置"]');
        if (btn) { btn.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 40; i++) {
        const tab = Array.from(document.querySelectorAll('[role="tab"]')).find(b => b.textContent && b.textContent.trim() === "高级");
        if (tab) { tab.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 40; i++) {
        const list = document.querySelector('ul[aria-label="离线引擎列表"]');
        if (list) {
          await new Promise(r => setTimeout(r, 180));
          if (typeof window.__MOCK_EMIT__ === "function") {
            window.__MOCK_EMIT__("packs:progress", {
              packId: "voice",
              phase: "downloading",
              fileName: "model.int8.onnx",
              downloadedBytes: 158000000,
              totalBytes: 245000000,
              percent: 64,
              message: "正在下载 model.int8.onnx…",
            });
            await new Promise(r => setTimeout(r, 160));
          }
          return document.querySelector('.pack-progress') ? "packs-progress-ready" : "packs-no-progress";
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "packs-settings-missing";
    })()`;
    const openSettingsPacksReady = `(async () => {
      for (let i = 0; i < 40; i++) {
        const btn = document.querySelector('button[aria-label="设置"]');
        if (btn) { btn.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 40; i++) {
        const tab = Array.from(document.querySelectorAll('[role="tab"]')).find(b => b.textContent && b.textContent.trim() === "高级");
        if (tab) { tab.click(); break; }
        await new Promise(r => setTimeout(r, 100));
      }
      for (let i = 0; i < 40; i++) {
        const sel = document.querySelector('select[aria-label="录音来源"]');
        if (sel) {
          sel.value = "mic_and_system";
          sel.dispatchEvent(new Event("change", { bubbles: true }));
          sel.scrollIntoView({ block: "center" });
          await new Promise(r => setTimeout(r, 180));
          return "voice-source-ready:" + sel.value;
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "voice-source-missing";
    })()`;
    await captureScenario(cdp, url, "30-v050-voice-bar-320.png", 320, 780, { voicePackReady: true }, openVoiceBar);
    await captureScenario(cdp, url, "30c-v050-settings-packs-320.png", 320, 780, { voicePackReady: false, memoryOn: false }, openSettingsPacks);
    await captureScenario(cdp, url, "30f-v051-voice-source-settings-320.png", 320, 780, { voicePackReady: true, memoryOn: true }, openSettingsPacksReady);
    await captureScenario(cdp, url, "30f-v051-voice-source-settings-440.png", 440, 780, { voicePackReady: true, memoryOn: true }, openSettingsPacksReady);
    await captureScenario(
      cdp,
      url,
      "30g-v051-mic-test-active-320.png",
      320,
      780,
      { voicePackReady: true, memoryOn: true },
      `(async () => {
        for (let i = 0; i < 40; i++) {
          const btn = document.querySelector('button[aria-label="设置"]');
          if (btn) { btn.click(); break; }
          await new Promise(r => setTimeout(r, 80));
        }
        for (let i = 0; i < 40; i++) {
          const tab = Array.from(document.querySelectorAll('[role="tab"]')).find(b => b.textContent && b.textContent.trim() === "高级");
          if (tab) { tab.click(); break; }
          await new Promise(r => setTimeout(r, 80));
        }
        for (let i = 0; i < 40; i++) {
          const btn = document.querySelector('button[aria-label="测试麦克风"]');
          if (btn) {
            btn.click();
            await new Promise(r => setTimeout(r, 140));
            if (typeof window.__MOCK_EMIT__ === "function") {
              window.__MOCK_EMIT__("voice:level", {
                level: 0.62,
                durationMs: 3200,
                maxDurationMs: 10000,
                paused: false,
                mode: "test",
                isPrivate: false,
              });
            }
            await new Promise(r => setTimeout(r, 120));
            const box = document.querySelector('.voice-test-box');
            if (box) box.scrollIntoView({ block: 'center' });
            return box ? "mic-test-live-ready" : "mic-test-box-missing";
          }
          await new Promise(r => setTimeout(r, 80));
        }
        return "mic-test-btn-missing";
      })()`,
    );
    await captureScenario(
      cdp,
      url,
      "30h-v051-mic-test-result-320.png",
      320,
      780,
      { voicePackReady: true, memoryOn: true },
      `(async () => {
        for (let i = 0; i < 40; i++) {
          const btn = document.querySelector('button[aria-label="设置"]');
          if (btn) { btn.click(); break; }
          await new Promise(r => setTimeout(r, 80));
        }
        for (let i = 0; i < 40; i++) {
          const tab = Array.from(document.querySelectorAll('[role="tab"]')).find(b => b.textContent && b.textContent.trim() === "高级");
          if (tab) { tab.click(); break; }
          await new Promise(r => setTimeout(r, 80));
        }
        for (let i = 0; i < 40; i++) {
          const btn = document.querySelector('button[aria-label="测试麦克风"]');
          if (btn) {
            btn.click();
            await new Promise(r => setTimeout(r, 120));
            const stop = document.querySelector('button[aria-label="停止并试听测试录音"]');
            if (stop) stop.click();
            await new Promise(r => setTimeout(r, 180));
            const res = document.querySelector('.voice-test-result');
            if (res) res.scrollIntoView({ block: 'center' });
            return res ? "mic-test-result-ready" : "mic-test-result-missing";
          }
          await new Promise(r => setTimeout(r, 80));
        }
        return "mic-test-btn-missing";
      })()`,
    );
    await captureScenario(cdp, url, "30d-v050-voice-split-menu-320.png", 320, 780, { voicePackReady: true }, openVoiceSplitMenu);
    await captureScenario(
      cdp,
      url,
      "30e-v050-engines-disabled-320.png",
      320,
      780,
      { voicePackReady: false, ocrEnabled: false, memoryOn: false },
      `(async () => {
        await new Promise(r => setTimeout(r, 200));
        const mic = document.querySelector('button[aria-label="语音输入"]');
        return "disabled-state:hasMic=" + Boolean(mic);
      })()`,
    );

    const triggerConfettiAt = (delayMs) => `(async () => {
      for (let i = 0; i < 40; i++) {
        const cb = document.querySelector('input[type="checkbox"][aria-label="完成 完成今日最后一项待办"]');
        if (cb) {
          cb.click();
          for (let j = 0; j < 40; j++) {
            const stage = document.querySelector('[data-testid="completion-confetti"]');
            if (stage) {
              await new Promise(r => setTimeout(r, ${delayMs}));
              const hasCanvas = Boolean(stage.querySelector('canvas.dock-confetti-canvas'));
              return "confetti-canvas:" + hasCanvas + ",count=" + stage.getAttribute("data-piece-count");
            }
            await new Promise(r => setTimeout(r, 30));
          }
          return "confetti-missing";
        }
        await new Promise(r => setTimeout(r, 80));
      }
      return "checkbox-missing";
    })()`;
    await captureScenario(cdp, url, "31-confetti-launch-320.png", 320, 780, { theme: "porcelain", confettiDemo: true }, triggerConfettiAt(260));
    await captureScenario(cdp, url, "31b-confetti-apex-320.png", 320, 780, { theme: "porcelain", confettiDemo: true }, triggerConfettiAt(760));
    await captureScenario(cdp, url, "31c-confetti-fall-440.png", 440, 780, { theme: "dusk", confettiDemo: true }, triggerConfettiAt(1350));

    // v0.5.1 重塑版提醒中心（320 白瓷 + 440 暮紫，含自然语言识别胶囊、强提醒待处理与多档推迟菜单）
    const openV051RemindersCenter = `(async () => {
      for (let i = 0; i < 40; i++) {
        const btn = Array.from(document.querySelectorAll('.dock-nav-tab')).find(b => b.textContent && b.textContent.includes("提醒"));
        if (btn) { btn.click(); break; }
        await new Promise(r => setTimeout(r, 80));
      }
      for (let i = 0; i < 40; i++) {
        const input = document.querySelector('.rc-quick-input');
        if (input) {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(input, "明早9点 交报销单");
          input.dispatchEvent(new Event('input', { bubbles: true }));
          await new Promise(r => setTimeout(r, 200));
          const caret = document.querySelector('.rc-snooze-caret');
          if (caret) caret.click();
          await new Promise(r => setTimeout(r, 180));
          return "rc-ready:nlp=" + Boolean(document.querySelector('.rc-nlp-chip')) + ",snooze=" + Boolean(document.querySelector('.rc-snooze-menu'));
        }
        await new Promise(r => setTimeout(r, 80));
      }
      return "rc-missing";
    })()`;
    await captureScenario(cdp, url, "32-v051-reminders-center-320.png", 320, 780, { theme: "porcelain", v030Samples: true, v051RemindersDemo: true }, openV051RemindersCenter);
    await captureScenario(cdp, url, "32b-v051-reminders-center-440.png", 440, 780, { theme: "dusk", v030Samples: true, v051RemindersDemo: true }, openV051RemindersCenter);
    const openRemindersShowcase = `(async () => {
      for (let i = 0; i < 40; i++) {
        const btn = Array.from(document.querySelectorAll('.dock-nav-tab')).find(b => b.textContent && b.textContent.includes("提醒"));
        if (btn) { btn.click(); break; }
        await new Promise(r => setTimeout(r, 80));
      }
      for (let i = 0; i < 40; i++) {
        const input = document.querySelector('.rc-quick-input');
        if (input) {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(input, "明早9点 交报销单");
          input.dispatchEvent(new Event('input', { bubbles: true }));
          await new Promise(r => setTimeout(r, 220));
          return "showcase-reminders:nlp=" + Boolean(document.querySelector('.rc-nlp-chip'));
        }
        await new Promise(r => setTimeout(r, 80));
      }
      return "showcase-reminders:missing";
    })()`;
    await captureScenario(
      cdp,
      url,
      "32g-v052-reminders-showcase-440.png",
      440,
      780,
      { theme: "dusk", v030Samples: true, v051RemindersDemo: true },
      openRemindersShowcase,
    );
    await captureScenario(
      cdp,
      url,
      "32d-v051-urgent-reminder-win.png",
      320,
      230,
      { hash: "reminder", urgentReminder: true, waitSelector: ".reminder-primary-line" },
      `(async () => {
        for (let i = 0; i < 30; i++) {
          const caret = document.querySelector('.reminder-snooze-caret');
          if (caret) {
            caret.click();
            await new Promise(r => setTimeout(r, 160));
            return "urgent-win:menu=" + Boolean(document.querySelector('.reminder-snooze-menu'));
          }
          await new Promise(r => setTimeout(r, 60));
        }
        return "urgent-win-missing";
      })()`,
    );
    await captureScenario(
      cdp,
      url,
      "32c-v051-voice-play-pill-440.png",
      440,
      540,
      {
        hash: "note/n-voice-demo",
        note: {
          id: "n-voice-demo",
          title: "语音会议备忘",
          body: "明天上午九点前把报价单和发票整理发给财务。",
          day: "2026-12-29",
          color: "none",
          localOnly: false,
          searchable: true,
          version: 1,
          createdAt: Date.now() - 600000,
          updatedAt: Date.now() - 600000,
          deletedAt: null,
        },
        attachments: [
          {
            id: "att-voice-demo",
            noteId: "n-voice-demo",
            draftId: null,
            relPath: "2026/12/voice-memo.wav",
            digest: "v".repeat(64),
            ocrStatus: "done",
            ocrRaw: "明天上午九点前把报价单和发票整理发给财务。",
            ocrEdited: null,
            linesJson: null,
            modelVersion: "sensevoice-small-int8",
            version: 1,
            createdAt: Date.now() - 600000,
            deletedAt: null,
            mediaKind: "audio",
            durationMs: 14000,
          },
        ],
        previews: {
          "att-voice-demo": {
            mimeType: "audio/wav",
            dataUrl: "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAESsAACJWAAACABAAZGF0YQAAAAA=",
            relPath: "2026/12/voice-memo.wav",
            version: 1,
          },
        },
        waitSelector: ".audio-play-pill",
      },
      `(async () => {
        for (let i = 0; i < 30; i++) {
          const pill = document.querySelector('.audio-play-pill');
          if (pill) {
            pill.scrollIntoView({ block: 'center' });
            await new Promise(r => setTimeout(r, 150));
            return "audio-pill-visible";
          }
          await new Promise(r => setTimeout(r, 60));
        }
        return "audio-pill-missing";
      })()`,
    );
    await captureScenario(
      cdp,
      url,
      "32e-v051-composer-audio-320.png",
      320,
      260,
      {
        hash: "quick-bar",
        voicePackReady: true,
        waitSelector: ".composer-attachment.is-audio",
        draft: {
          id: "draft-audio-320",
          ownerKey: "new:quick-bar:2026-12-29",
          body: "已录好会议纪要，稍后整理发群里。",
          contextJson: "{}",
          localOnly: false,
          version: 1,
          updatedAt: Date.now(),
        },
        attachments: [
          {
            id: "att-audio-320",
            noteId: null,
            draftId: "draft-audio-320",
            relPath: "2026/12/meeting-memo.wav",
            digest: "a".repeat(64),
            ocrStatus: "done",
            ocrRaw: "已录好会议纪要，稍后整理发群里。",
            ocrEdited: null,
            linesJson: null,
            modelVersion: "sensevoice-small-int8",
            version: 1,
            createdAt: Date.now(),
            deletedAt: null,
            mediaKind: "audio",
            durationMs: 24000,
          },
        ],
        previews: {
          "att-audio-320": {
            mimeType: "audio/wav",
            dataUrl: "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAESsAACJWAAACABAAZGF0YQAAAAA=",
            relPath: "2026/12/meeting-memo.wav",
            version: 1,
          },
        },
      },
      `(async () => {
        await new Promise(r => setTimeout(r, 180));
        const pill = document.querySelector('.composer-attachment.is-audio .audio-play-pill');
        const del = document.querySelector('.composer-attachment.is-audio .composer-att-delete-btn');
        const btn = document.querySelector('.composer-attachment.is-audio .ocr-extract-btn');
        if (!pill || !del || !btn) return "composer-audio-missing";
        const pr = pill.getBoundingClientRect();
        const dr = del.getBoundingClientRect();
        const br = btn.getBoundingClientRect();
        const overlapDelBtn = !(dr.right <= br.left || br.right <= dr.left || dr.bottom <= br.top || br.bottom <= dr.top);
        const overlapPillDel = !(pr.right <= dr.left || dr.right <= pr.left || pr.bottom <= dr.top || dr.bottom <= pr.top);
        return "composer-audio:overlapDelBtn=" + overlapDelBtn + ",overlapPillDel=" + overlapPillDel;
      })()`,
    );
    await captureScenario(
      cdp,
      url,
      "32f-v051-insert-undo-320.png",
      320,
      300,
      {
        hash: "quick-bar",
        voicePackReady: true,
        waitSelector: ".composer-attachment.is-audio",
        draft: {
          id: "draft-insert-undo-320",
          ownerKey: "new:quick-bar:2026-12-30",
          body: "",
          contextJson: "{}",
          localOnly: false,
          version: 1,
          updatedAt: Date.now(),
        },
        attachments: [
          {
            id: "att-insert-undo-320",
            noteId: null,
            draftId: "draft-insert-undo-320",
            relPath: "2026/12/meeting-poem.wav",
            digest: "b".repeat(64),
            ocrStatus: "done",
            ocrRaw: "醉翁之意不在酒，在乎山水之间也。李白乘舟将欲行，忽闻岸上踏歌声。",
            ocrEdited: null,
            linesJson: null,
            modelVersion: "sensevoice-small-int8",
            version: 1,
            createdAt: Date.now(),
            deletedAt: null,
            mediaKind: "audio",
            durationMs: 11000,
          },
        ],
        previews: {
          "att-insert-undo-320": {
            mimeType: "audio/wav",
            dataUrl: "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAESsAACJWAAACABAAZGF0YQAAAAA=",
            relPath: "2026/12/meeting-poem.wav",
            version: 1,
          },
        },
      },
      `(async () => {
        for (let i = 0; i < 30; i++) {
          const btn = document.querySelector('.composer-attachment.is-audio .ocr-extract-btn');
          if (btn) { btn.click(); break; }
          await new Promise(r => setTimeout(r, 80));
        }
        for (let i = 0; i < 30; i++) {
          const ins = Array.from(document.querySelectorAll('.ocr-editor-actions button')).find(b => b.textContent && b.textContent.includes("插入"));
          if (ins) { ins.click(); break; }
          await new Promise(r => setTimeout(r, 80));
        }
        await new Promise(r => setTimeout(r, 200));
        const ta = document.querySelector('.quickbar-input');
        const fb = document.querySelector('.entry .saved-feedback.insert-feedback-inline');
        if (!ta || !fb) return "insert-undo-missing:ta=" + Boolean(ta) + ",fb=" + Boolean(fb);
        const tr = ta.getBoundingClientRect();
        const fr = fb.getBoundingClientRect();
        const overlap = !(tr.bottom <= fr.top + 1 || fr.bottom <= tr.top + 1);
        return "insert-undo:overlapTextarea=" + overlap + ",taBottom=" + Math.round(tr.bottom) + ",fbTop=" + Math.round(fr.top);
      })()`,
    );

    // v0.5.2：设置新增「截图时隐藏星便签窗口」默认开启；导出今日文案与可复制/可调整大小的原图查看弹窗
    const openCaptureHideSetting = `(async () => {
      const settingsBtn = document.querySelector('button[aria-label="设置"]');
      if (settingsBtn) settingsBtn.click();
      for (let i = 0; i < 40; i++) {
        const toggle = document.querySelector('input[aria-label="截图时隐藏星便签窗口"]');
        if (toggle) {
          toggle.scrollIntoView({ block: "center" });
          await new Promise(r => setTimeout(r, 180));
          return "capture-hide-toggle:checked=" + toggle.checked;
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return "capture-hide-toggle:missing";
    })()`;
    await captureScenario(
      cdp,
      url,
      "33-v052-settings-capture-hide-320.png",
      320,
      780,
      { theme: "porcelain", v030Samples: true },
      openCaptureHideSetting,
    );
    await captureScenario(
      cdp,
      url,
      "33a-v052-settings-capture-hide-440.png",
      440,
      780,
      { theme: "porcelain", v030Samples: true },
      openCaptureHideSetting,
    );
    await captureScenario(
      cdp,
      url,
      "33b-v052-export-today-menu-320.png",
      320,
      780,
      { theme: "porcelain", v030Samples: true },
      `(async () => {
        for (let i = 0; i < 40; i++) {
          const btn = document.querySelector('button[aria-label="列表更多操作"]');
          if (btn) { btn.click(); break; }
          await new Promise(r => setTimeout(r, 80));
        }
        await new Promise(r => setTimeout(r, 150));
        const item = Array.from(document.querySelectorAll('[role="menuitem"]')).find(el => el.textContent && el.textContent.trim() === "导出今日");
        return item ? "export-menu:today-label-ok" : "export-menu:missing";
      })()`,
    );
    const previewLines = Array.from({ length: 16 }, (_, i) => ({
      text: `第 ${i + 1} 行：合成 OCR 识别文字，用于验证大量文字时原图查看弹窗可调整大小并完整滚动阅读。`,
      score: 0.96,
      box: [[20, 10 + i * 26], [620, 10 + i * 26], [620, 32 + i * 26], [20, 32 + i * 26]],
    }));
    const previewDraft = {
      id: "draft-preview-lines",
      ownerKey: "new:quick:" + TODAY,
      body: "查看截图原图与识别文字",
      contextJson: JSON.stringify({ day: TODAY, color: "none" }),
      localOnly: false,
      version: 1,
      updatedAt: NOW,
    };
    const previewAttachment = {
      id: "att-preview-lines",
      noteId: null,
      draftId: previewDraft.id,
      relPath: "receipt-preview.png",
      digest: "d".repeat(64),
      ocrStatus: "done",
      ocrRaw: previewLines.map(l => l.text).join("\n"),
      ocrEdited: null,
      linesJson: JSON.stringify(previewLines),
      modelVersion: "pp-ocrv6-tiny",
      version: 1,
      createdAt: NOW,
      deletedAt: null,
    };
    for (const [name, width, height] of [
      ["33c-v052-image-preview-copy-320.png", 320, 640],
      ["33d-v052-image-preview-copy-440.png", 440, 680],
    ]) {
      await captureScenario(
        cdp,
        url,
        name,
        width,
        height,
        {
          hash: "quick-bar",
          waitSelector: ".quickbar-screen",
          draft: previewDraft,
          attachments: [previewAttachment],
          previews: {
            "att-preview-lines": {
              mimeType: "image/svg+xml",
              dataUrl: DEMO_IMG,
              relPath: previewAttachment.relPath,
            },
          },
        },
        `(async () => {
          for (let i = 0; i < 50; i++) {
            const thumb = document.querySelector('button.composer-thumb');
            if (thumb) { thumb.click(); break; }
            await new Promise(r => setTimeout(r, 80));
          }
          for (let i = 0; i < 50; i++) {
            const modal = document.querySelector('.image-viewer');
            if (modal) {
              const copy = Array.from(modal.querySelectorAll('button')).find(b => b.textContent && b.textContent.trim() === "复制图片");
              const rect = modal.getBoundingClientRect();
              return "preview-modal:copy=" + Boolean(copy) + ",lines=" + modal.querySelectorAll('.viewer-lines li').length + ",w=" + Math.round(rect.width) + ",h=" + Math.round(rect.height);
            }
            await new Promise(r => setTimeout(r, 80));
          }
          return "preview-modal:missing";
        })()`,
      );
    }

    // v0.6.0：English UI smoke capture（主面板 / 设置 / 快捷浮窗 / 提醒中心）
    await captureScenario(
      cdp,
      url,
      "34-en-home-320.png",
      320,
      780,
      { theme: "porcelain", v030Samples: true, v051RemindersDemo: true, language: "en-US" },
    );
    await captureScenario(
      cdp,
      url,
      "34a-en-settings-320.png",
      320,
      780,
      { theme: "porcelain", v030Samples: true, language: "en-US" },
      `(async () => {
        for (let i = 0; i < 40; i++) {
          const btn = document.querySelector('.dock-settings-btn, button[aria-label="Settings"]');
          if (btn) { btn.click(); break; }
          await new Promise(r => setTimeout(r, 80));
        }
        for (let i = 0; i < 40; i++) {
          if (document.querySelector('.settings-drawer')) {
            await new Promise(r => setTimeout(r, 220));
            return "en-settings-open:" + document.documentElement.lang;
          }
          await new Promise(r => setTimeout(r, 100));
        }
        return "en-settings-missing";
      })()`,
    );
    await captureScenario(
      cdp,
      url,
      "34b-en-quickbar-440.png",
      440,
      420,
      { hash: "quick-bar", waitSelector: ".quickbar-screen", language: "en-US" },
    );
    await captureScenario(
      cdp,
      url,
      "34c-en-reminders-320.png",
      320,
      780,
      { theme: "porcelain", v030Samples: true, v051RemindersDemo: true, language: "en-US" },
      `(async () => {
        for (let i = 0; i < 40; i++) {
          const tabs = document.querySelectorAll('.dock-nav-tab');
          if (tabs.length > 1) { tabs[1].click(); break; }
          await new Promise(r => setTimeout(r, 80));
        }
        for (let i = 0; i < 40; i++) {
          const input = document.querySelector('.rc-quick-input');
          if (input) {
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(input, "Tomorrow 9am submit report");
            input.dispatchEvent(new Event('input', { bubbles: true }));
            await new Promise(r => setTimeout(r, 220));
            return "en-reminders-ready:" + document.documentElement.lang;
          }
          await new Promise(r => setTimeout(r, 80));
        }
        return "en-reminders-missing";
      })()`,
    );

    await captureScenario(
      cdp,
      url,
      "34d-en-notes-320.png",
      320,
      780,
      { theme: "porcelain", v030Samples: true, memoryOn: true, language: "en-US" },
      `(async () => {
        for (let i = 0; i < 40; i++) {
          const tabs = document.querySelectorAll('.dock-nav-tab');
          if (tabs.length > 2) { tabs[2].click(); break; }
          await new Promise(r => setTimeout(r, 80));
        }
        for (let i = 0; i < 40; i++) {
          if (document.querySelector('.library-note-card')) {
            await new Promise(r => setTimeout(r, 220));
            return "en-notes-ready";
          }
          await new Promise(r => setTimeout(r, 100));
        }
        return "en-notes-missing";
      })()`,
    );
    await captureScenario(
      cdp,
      url,
      "34e-en-vault-locked-320.png",
      320,
      780,
      { theme: "porcelain", vaultUnlocked: false, language: "en-US" },
      `(async () => {
        for (let i = 0; i < 40; i++) {
          const tabs = document.querySelectorAll('.dock-nav-tab');
          if (tabs.length > 3) { tabs[3].click(); break; }
          await new Promise(r => setTimeout(r, 80));
        }
        for (let i = 0; i < 40; i++) {
          if (document.querySelector('.vault-lock-screen, .vault-panel, .vault-card')) {
            await new Promise(r => setTimeout(r, 220));
            return "en-vault-ready";
          }
          await new Promise(r => setTimeout(r, 100));
        }
        return "en-vault-missing";
      })()`,
    );

    console.log("ALL_SCREENSHOTS_DONE");
  } finally {
    cdp.close();
    edge.kill("SIGKILL");
    server.close();
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup error
    }
  }
}

main().catch((err) => {
  console.error("CAPTURE_FAILED:", err);
  process.exit(1);
});
