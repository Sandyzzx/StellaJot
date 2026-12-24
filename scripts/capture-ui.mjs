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

      const longText20 = Array.from({ length: 12 }, (_, i) => "第 " + (i + 1) + " 行：合成长便签排版验收文本，用于验证 5 行折叠渐隐与展开全文操作条在 320px / 440px 侧栏下清晰且不撑破卡片。").join("\\n");
      const longText6 = "第一行：本周设计评审纪要摘要\\n第二行：确认长便签 5 行折叠规则\\n第三行：私密空间离区即清前端 DOM\\n第四行：MCP 写入自动刷新可见视图\\n第五行：授权客户端支持四项完整管理\\n第六行：超出五行时显示展开全文按钮";
      const completedLong = "已完成归档长记录第一行：整理季度目标\\n第二行：核对所有视觉截图与间距\\n第三行：验证离线备份恢复链路\\n第四行：确认所有门禁测试全部通过\\n第五行：更新 README 和 CHANGELOG\\n第六行：发布前最终复查清单";

      const notes = [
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
          id: "t-1",
          title: "已删除的临时会议记录：确认下周排期与设计验收顺序，保留 30 天内可随时恢复。",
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
          body: "私密合成记录示例：家庭年度预算复盘要点，仅存于加密空间。",
          color: "blue",
          version: 1,
          createdAt: NOW - 86400000,
          updatedAt: NOW - 3600000,
          deletedAt: null,
          attachments: [],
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
        { key: "app.theme", valueJson: JSON.stringify("light") },
        { key: "app.tz", valueJson: JSON.stringify("Asia/Shanghai") },
        { key: "app.idle_collapse_sec", valueJson: JSON.stringify("manual") },
        { key: "schedule.day_start_hour", valueJson: JSON.stringify(4) },
        { key: "memory.enabled", valueJson: JSON.stringify(false) },
      ];

      const listeners = new Map();
      let cbSeq = 1;
      const callbacks = new Map();

      window.__TAURI_INTERNALS__ = {
        metadata: {
          currentWindow: { label: "main-dock" },
          currentWebview: { windowLabel: "main-dock", label: "main-dock" },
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
              return { schemaVersion: 11, noteCount: notes.length, itemCount: 0, pendingProposalCount: 0, settings };
            case "get_settings":
              return settings;
            case "get_external_content_revision":
              return { dbGeneration: 1, revision: 0 };
            case "query_today_view":
              return {
                today: TODAY,
                nowMs: NOW,
                tz: "Asia/Shanghai",
                rolloverHour: 4,
                carryOverEnabled: false,
                isAfterRollover: true,
                events: [],
                planned: [],
                dueToday: [],
                prep: [],
                pastIncomplete: [],
                completedToday: [],
              };
            case "list_notes":
              return notes;
            case "list_day_notes":
              return notes;
            case "list_items":
              return [];
            case "list_drafts":
              return drafts;
            case "get_draft":
              return null;
            case "list_attachments":
              if (args.noteId === "n-long-expand") {
                return [{ id: "att-1", noteId: "n-long-expand", draftId: null, relPath: "sample-note.png", mimeType: "image/png", sizeBytes: 1200, ocrStatus: "done", ocrText: "示例截图", ocrExternalBlocked: false, version: 1, createdAt: NOW }];
              }
              return [];
            case "read_attachment_preview":
              return { id: args.id || "att-1", relPath: "sample-note.png", mimeType: "image/png", dataUrl: TINY_IMG };
            case "list_trash":
              return trash;
            case "reminder_unhandled":
              return [];
            case "reminder_pending":
              return [];
            case "get_dock_collapsed":
              return false;
            case "dock_report_activity":
              return null;
            case "get_memory_status":
              return { enabled: false, installed: false, packVersion: null, indexReady: false, indexedChunks: 0 };
            case "get_app_version":
              return { version: "0.2.1-dev.local", baseVersion: "0.2.1", commit: "local", commitCount: 1, dirty: true, display: "0.2.1 开发版" };
            case "get_autostart_status":
              return { supported: true, enabled: false };
            case "get_shortcut_status":
              return { quickBar: "Alt+Shift+S", registered: true };
            case "data_location":
              return { dataDir: "C:\\\\Temp\\\\StellaJot-Demo", dbPath: "C:\\\\Temp\\\\StellaJot-Demo\\\\stellajot.db", portable: false };
            case "list_backups":
              return [];
            case "get_legacy_credential_status":
              return { hasCredentials: false, items: [] };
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
                initialized: true,
                unlocked: Boolean(SCENARIO.vaultUnlocked),
                vaultId: "vault-demo",
                vaultVersion: 1,
                sessionToken: SCENARIO.vaultUnlocked ? 1 : 0,
                idleTimeoutMin: 3,
              };
            case "vault_list_notes":
              return args.includeTrash ? privateTrash : privateNotes;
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
    await cdp.send("Page.navigate", { url: `${baseUrl}/?s=${encodeURIComponent(outFile)}` });
    // Wait for MainDock tabs to actually render
    await cdp.eval(`(async () => {
      for (let i = 0; i < 40; i++) {
        if (document.querySelector(".dock-foot")) return true;
        await new Promise(r => setTimeout(r, 100));
      }
      return false;
    })()`);
    await sleep(300);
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

    // 02 私密锁定态
    await captureScenario(cdp, url, "02-private-locked-320.png", 320, 780, { vaultUnlocked: false }, clickTab("私密"));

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

    // 05 草稿（多来源 + 空态）
    await captureScenario(cdp, url, "05-drafts-view-320.png", 320, 780, {}, clickTab("草稿"));
    await captureScenario(cdp, url, "05b-drafts-empty-320.png", 320, 780, { emptyDrafts: true }, clickTab("草稿"));

    // 06 回收站
    await captureScenario(cdp, url, "06-trash-view-320.png", 320, 780, {}, clickTab("回收站"));

    // 07 设置 -> 接入（MCP 客户端四项管理 + 修改展开态）
    const openMcpAndEdit = `(async () => {
      const settingsBtn = document.querySelector('button[aria-label="设置"]');
      if (settingsBtn) settingsBtn.click();
      for (let i = 0; i < 30; i++) {
        const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
        const mcpTab = tabs.find(t => t.textContent && t.textContent.trim() === "接入");
        if (mcpTab) { mcpTab.click(); break; }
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

    // 07b 设置 -> 接入（全局已关闭 + 已取消授权状态）
    const openMcpGlobalOff = `(async () => {
      const settingsBtn = document.querySelector('button[aria-label="设置"]');
      if (settingsBtn) settingsBtn.click();
      for (let i = 0; i < 30; i++) {
        const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
        const mcpTab = tabs.find(t => t.textContent && t.textContent.trim() === "接入");
        if (mcpTab) { mcpTab.click(); break; }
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
