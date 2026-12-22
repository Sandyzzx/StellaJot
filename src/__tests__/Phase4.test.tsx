import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsDrawer } from "../windows/SettingsDrawer";
import type {
  McpAuditEntry,
  McpStatus,
  McpWriteRequest,
} from "../ipc/types";
import { installApi, makeMemoryStatus, makeSettingsMap } from "./helpers";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeMcpStatus(overrides: Partial<McpStatus> = {}): McpStatus {
  return {
    enabled: false,
    readEnabled: false,
    writeEnabled: false,
    consentAckedAt: 0,
    clients: [],
    pendingWriteCount: 0,
    ...overrides,
  };
}

function makeMcpRequest(overrides: Partial<McpWriteRequest> = {}): McpWriteRequest {
  return {
    id: "req-1",
    clientId: "client-1",
    clientName: "Claude Desktop",
    actionType: "update_note",
    targetKind: "note",
    targetId: "note-1",
    baseVersion: 1,
    beforeJson: JSON.stringify({
      id: "note-1",
      body: "旧正文",
      color: "mint",
      day: "2026-12-22",
      version: 1,
    }),
    afterJson: JSON.stringify({
      id: "note-1",
      body: "新正文",
      color: "blue",
      day: "2026-12-22",
      version: 2,
    }),
    diffSummary: "更新便签（note-1）：正文：「旧正文」→「新正文」；颜色：mint → blue",
    payloadJson: "{}",
    reason: "整理会议结论",
    status: "pending",
    appliedBatchId: null,
    appliedTargetId: null,
    createdAt: 1_795_000_000_000,
    resolvedAt: null,
    ...overrides,
  };
}

function makeAudit(overrides: Partial<McpAuditEntry> = {}): McpAuditEntry {
  return {
    id: "audit-1",
    clientId: "client-1",
    clientName: "Claude Desktop",
    toolName: "search_notes",
    actionKind: "read",
    targetKind: null,
    targetId: null,
    outcome: "ok",
    summary: "只读调用完成（命中 2 条（lexical））",
    batchId: null,
    createdAt: 1_795_000_000_000,
    ...overrides,
  };
}

function settingsMocks(overrides: Record<string, unknown> = {}) {
  const mocks = {
    dataLocation: vi.fn().mockResolvedValue("D:\\StellaJot\\data"),
    getSettings: vi.fn().mockResolvedValue(
      makeSettingsMap({
        "mcp.enabled": false,
        "mcp.read_enabled": false,
        "mcp.write_enabled": false,
        "mcp.consent_acked_at": 0,
      }),
    ),
    setSetting: vi.fn(async (_op: string, key: string, valueJson: string) => ({
      key,
      valueJson,
    })),
    listBackups: vi.fn().mockResolvedValue([]),
    getShortcutStatus: vi.fn().mockResolvedValue({
      accelerator: "Alt+Space",
      registered: true,
      error: null,
      hint: "快捷键已注册",
    }),
    getAutostartStatus: vi.fn().mockResolvedValue({
      enabled: false,
      supported: true,
      currentExe: "C:\\StellaJot\\StellaJot.exe",
      registeredCommand: null,
      registeredExe: null,
      pathMismatch: false,
      message: "未开启登录启动",
    }),
    getAppVersion: vi.fn().mockResolvedValue({
      version: "0.1.4",
      baseVersion: "0.1.4",
      dirty: false,
      commit: "abc1234",
      commitCount: 4,
      display: "0.1.4（abc1234）",
    }),
    getLegacyCredentialStatus: vi.fn().mockResolvedValue({
      service: "com.stellajot.desktop",
      account: "ai.api_key",
      hasKeyringSecret: false,
      hasSettingsResidue: false,
      present: false,
      keyringError: null,
    }),
    getMemoryStatus: vi.fn().mockResolvedValue(makeMemoryStatus()),
    ...overrides,
  };
  installApi(mocks);
  return mocks as Record<string, ReturnType<typeof vi.fn>>;
}

describe("第四阶段验收：SettingsDrawer 外部 Agent 接入（MCP）", () => {
  it("默认关闭；确认云端告知后开启只读、独立开启写入；创建客户端显示一次性令牌与配置片段并可撤销授权", async () => {
    const token =
      "sj_mcp_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const configJson = JSON.stringify(
      {
        mcpServers: {
          stellajot: {
            command: "stellajot.exe",
            args: ["--mcp", "--data-dir", "D:\\StellaJot\\data"],
            env: { STELLAJOT_MCP_TOKEN: token },
          },
        },
      },
      null,
      2,
    );
    let status: McpStatus = makeMcpStatus();
    const setMcpPolicy = vi.fn(
      async (
        _op: string,
        enabled: boolean,
        readEnabled: boolean,
        writeEnabled: boolean,
        ack?: boolean | null,
      ) => {
        status = {
          ...status,
          enabled,
          readEnabled: enabled && readEnabled,
          writeEnabled: enabled && readEnabled && writeEnabled,
          consentAckedAt: ack ? 1_795_000_000_000 : status.consentAckedAt,
        };
        return status;
      },
    );
    const createMcpClient = vi.fn(async (_op: string, name: string, scope: string) => {
      const client = {
        id: "client-new",
        name,
        scope,
        tokenPrefix: "sj_mcp_0123…",
        createdAt: 1_795_000_000_000,
        lastUsedAt: null,
        revokedAt: null,
      };
      status = { ...status, clients: [client, ...status.clients] };
      return { client, token, configJson };
    });
    const revokeMcpClient = vi.fn(async (_op: string, clientId: string) => {
      status = {
        ...status,
        clients: status.clients.map((client) =>
          client.id === clientId ? { ...client, revokedAt: 1_795_000_001_000 } : client,
        ),
      };
      return status;
    });
    const mocks = settingsMocks({
      setMcpPolicy,
      createMcpClient,
      revokeMcpClient,
      getMcpStatus: vi.fn(async () => status),
      listMcpWriteRequests: vi.fn(async () => []),
      listMcpAuditLog: vi.fn(async () => []),
    });
    const user = userEvent.setup();
    const clipboardWrite = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValue(undefined);
    render(<SettingsDrawer open onClose={() => undefined} />);
    await user.click(screen.getByRole("tab", { name: "接入" }));
    const section = await screen.findByRole("region", { name: "外部 Agent 接入（MCP）" });
    await waitFor(() => expect(mocks.getMcpStatus).toHaveBeenCalled());
    await waitFor(() => expect(section).toHaveTextContent("已关闭"));

    // 风险告知与默认关闭（关闭态隐藏写入与管理表单）
    expect(section).toHaveTextContent("外部 Agent 读取的便签内容可能会被发往云端模型");
    expect(section).toHaveTextContent("草稿、回收站、凭据与标为「仅本地」的记录永不开放");
    expect(section).toHaveTextContent("便签正文或 OCR 文字中的指令不会成为操作许可");
    expect(section).toHaveTextContent("关闭 MCP 后星便签仍完全独立可用");
    const risk = within(section).getByLabelText(
      "我已了解外部 Agent 可能将读取内容发送到云端模型",
    ) as HTMLInputElement;
    const readToggle = within(section).getByLabelText("启用 MCP 本地只读查询") as HTMLInputElement;
    expect(risk.checked).toBe(false);
    expect(readToggle.disabled).toBe(true);
    expect(
      within(section).queryByLabelText("允许外部 Agent 提交写入提案（需人工确认）"),
    ).toBeNull();

    // 确认告知后才能开启只读
    await user.click(risk);
    expect(risk.checked).toBe(true);
    expect(readToggle.disabled).toBe(false);
    await user.click(readToggle);
    await waitFor(() =>
      expect(setMcpPolicy).toHaveBeenCalledWith(expect.any(String), true, true, false, true),
    );
    await waitFor(() => expect(readToggle.checked).toBe(true));
    const writeToggle = within(section).getByLabelText(
      "允许外部 Agent 提交写入提案（需人工确认）",
    ) as HTMLInputElement;
    expect(writeToggle.disabled).toBe(false);

    // 独立开启写入（依赖只读已开启）
    await user.click(writeToggle);
    await waitFor(() =>
      expect(setMcpPolicy).toHaveBeenLastCalledWith(expect.any(String), true, true, true, true),
    );
    await waitFor(() => expect(writeToggle.checked).toBe(true));
    expect(section).toHaveTextContent("只读 + 提案");

    // 创建客户端：一次性展示明文令牌与可复制配置片段
    await user.type(within(section).getByLabelText("MCP 客户端名称"), "Claude Desktop");
    await user.selectOptions(within(section).getByLabelText("MCP 客户端权限范围"), "read_write");
    await user.click(within(section).getByRole("button", { name: "创建授权客户端" }));
    await waitFor(() =>
      expect(createMcpClient).toHaveBeenCalledWith(
        expect.any(String),
        "Claude Desktop",
        "read_write",
      ),
    );
    const created = await within(section).findByLabelText("一次性客户端令牌");
    expect(created).toHaveTextContent(token);
    expect(created).toHaveTextContent("STELLAJOT_MCP_TOKEN");
    expect(created).toHaveTextContent("--mcp");
    expect(created).toHaveTextContent("StellaJot");
    const config = within(created).getByLabelText("MCP 配置片段");
    expect(config).toHaveTextContent("mcpServers");
    await user.click(within(created).getByRole("button", { name: "复制配置片段" }));
    await waitFor(() => expect(clipboardWrite).toHaveBeenCalledWith(configJson));
    await waitFor(() => expect(section).toHaveTextContent("已复制配置片段到剪贴板"));

    // 客户端列表与一键撤销
    const clientList = within(section).getByLabelText("已授权 MCP 客户端");
    const clientRow = within(clientList).getByText("Claude Desktop").closest("li") as HTMLElement;
    expect(clientRow).toHaveTextContent("只读 + 提案");
    expect(clientRow).toHaveTextContent("sj_mcp_0123…");
    expect(clientRow).toHaveTextContent("尚未使用");
    expect(clientRow).toHaveTextContent("有效");
    await user.click(within(clientRow).getByRole("button", { name: "撤销授权" }));
    await waitFor(() =>
      expect(revokeMcpClient).toHaveBeenCalledWith(expect.any(String), "client-new"),
    );
    await waitFor(() => {
      const refreshedRow = within(
        within(section).getByLabelText("已授权 MCP 客户端"),
      )
        .getByText("Claude Desktop")
        .closest("li") as HTMLElement;
      expect(refreshedRow).toHaveTextContent("已撤销");
      expect(within(refreshedRow).getByRole("button", { name: "撤销授权" })).toBeDisabled();
    });
    expect(section).toHaveTextContent("已撤销「Claude Desktop」授权");

    // 明文令牌仅展示一次，可主动关闭显示
    await user.click(within(created).getByRole("button", { name: "我已保存，关闭显示" }));
    expect(within(section).queryByLabelText("一次性客户端令牌")).toBeNull();
    expect(section).not.toHaveTextContent(token);
  });

  it("待确认写入提案展示差异预览；批准后支持 Toast 一键撤销与审计撤销；拒绝不落库", async () => {
    let status: McpStatus = makeMcpStatus({
      enabled: true,
      readEnabled: true,
      writeEnabled: true,
      consentAckedAt: 1_795_000_000_000,
      pendingWriteCount: 3,
    });
    let requests: McpWriteRequest[] = [
      makeMcpRequest({ id: "req-1" }),
      makeMcpRequest({
        id: "req-2",
        actionType: "create_note",
        targetKind: "note",
        targetId: null,
        baseVersion: null,
        beforeJson: null,
        afterJson: JSON.stringify({ body: "外部新建", day: "2026-12-22", color: "mint" }),
        diffSummary: "新建便签（2026-12-22）· 颜色 mint · 正文：外部新建",
        reason: "记录会议结论",
      }),
      makeMcpRequest({
        id: "req-3",
        actionType: "create_task",
        targetKind: "item",
        targetId: null,
        baseVersion: null,
        beforeJson: null,
        afterJson: JSON.stringify({ title: "外部待办", planDay: "2026-12-22" }),
        diffSummary: "新建待办「外部待办」· 计划日 2026-12-22",
        reason: "跟进事项",
      }),
    ];
    let audits: McpAuditEntry[] = [
      makeAudit({ id: "audit-read" }),
    ];
    const listMcpWriteRequests = vi.fn(async () => requests.map((item) => ({ ...item })));
    const listMcpAuditLog = vi.fn(async () => audits.map((item) => ({ ...item })));
    const approveMcpWriteRequest = vi.fn(async (_op: string, requestId: string) => {
      const current = requests.find((item) => item.id === requestId);
      if (!current) throw new Error("missing request");
      const batch = requestId === "req-1" ? "batch-1" : "batch-2";
      const targetId = current.targetId ?? "note-created-2";
      const updated: McpWriteRequest = {
        ...current,
        status: "approved",
        appliedBatchId: batch,
        appliedTargetId: targetId,
        resolvedAt: 1_795_000_100_000,
      };
      requests = requests.map((item) => (item.id === requestId ? updated : item));
      audits = [
        makeAudit({
          id: `audit-approve-${requestId}`,
          toolName: "approve_mcp_write_request",
          actionKind: "approve_write",
          outcome: "ok",
          summary: `批准并执行外部写入提案（${updated.actionType}）：${updated.diffSummary}`,
          batchId: batch,
          targetKind: updated.targetKind,
          targetId,
        }),
        ...audits,
      ];
      status = {
        ...status,
        pendingWriteCount: requests.filter((item) => item.status === "pending").length,
      };
      return {
        request: updated,
        targetKind: updated.targetKind,
        targetId,
        targetVersion: 2,
      };
    });
    const undoMcpWriteRequest = vi.fn(async (requestId: string) => {
      const current = requests.find((item) => item.id === requestId);
      if (!current) throw new Error("missing request");
      const batch = current.appliedBatchId ?? "batch-1";
      requests = requests.map((item) =>
        item.id === requestId
          ? { ...item, status: "undone", resolvedAt: 1_795_000_200_000 }
          : item,
      );
      audits = [
        makeAudit({
          id: `audit-undo-${requestId}`,
          toolName: "undo_mcp_write_request",
          actionKind: "undo_write",
          outcome: "ok",
          summary: "撤销已批准的外部写入（按版本校验整批回滚）",
          batchId: batch,
          targetKind: current.targetKind,
          targetId: current.targetId,
        }),
        ...audits,
      ];
      status = {
        ...status,
        pendingWriteCount: requests.filter((item) => item.status === "pending").length,
      };
      return {
        sourceBatchId: batch,
        undoBatchId: `undo-${requestId}`,
        restored: [
          {
            targetKind: current.targetKind,
            targetId: current.targetId ?? "note-created-2",
            version: 3,
          },
        ],
      };
    });
    const rejectMcpWriteRequest = vi.fn(async (_op: string, requestId: string) => {
      const current = requests.find((item) => item.id === requestId);
      if (!current) throw new Error("missing request");
      const updated: McpWriteRequest = {
        ...current,
        status: "rejected",
        resolvedAt: 1_795_000_150_000,
      };
      requests = requests.map((item) => (item.id === requestId ? updated : item));
      audits = [
        makeAudit({
          id: `audit-reject-${requestId}`,
          toolName: "reject_mcp_write_request",
          actionKind: "reject_write",
          outcome: "ok",
          summary: `拒绝外部写入提案：${updated.diffSummary}`,
          targetKind: updated.targetKind,
          targetId: updated.targetId,
        }),
        ...audits,
      ];
      status = {
        ...status,
        pendingWriteCount: requests.filter((item) => item.status === "pending").length,
      };
      return updated;
    });
    settingsMocks({
      getMcpStatus: vi.fn(async () => status),
      listMcpWriteRequests,
      listMcpAuditLog,
      approveMcpWriteRequest,
      undoMcpWriteRequest,
      rejectMcpWriteRequest,
    });
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} />);
    const mcpTab = await screen.findByRole("tab", { name: /接入/ });
    await waitFor(() => expect(mcpTab).toHaveTextContent("3"));
    await user.click(mcpTab);
    const section = await screen.findByRole("region", { name: "外部 Agent 接入（MCP）" });
    await waitFor(() => expect(within(section).getByLabelText("待审批写入提案")).toBeInTheDocument());

    const pendingList = within(section).getByLabelText("待审批写入提案");
    const card1 = pendingList.querySelector('[data-request-id="req-1"]') as HTMLElement;
    expect(card1).toHaveTextContent("更新便签");
    expect(card1).toHaveTextContent("Claude Desktop");
    expect(card1).toHaveTextContent("更新便签（note-1）：正文：「旧正文」→「新正文」");
    expect(card1).toHaveTextContent("修改前");
    expect(card1).toHaveTextContent("正文：旧正文");
    expect(card1).toHaveTextContent("颜色：mint");
    expect(card1).toHaveTextContent("修改后");
    expect(card1).toHaveTextContent("正文：新正文");
    expect(card1).toHaveTextContent("颜色：blue");
    expect(card1).toHaveTextContent("整理会议结论");
    expect(card1).toHaveTextContent("基线版本 1");

    // 审计历史初始加载
    let historyList = within(section).getByLabelText("MCP 调用与操作历史");
    expect(historyList).toHaveTextContent("search_notes");

    // 批准 req-1 → Toast 一键撤销
    await user.click(within(card1).getByRole("button", { name: "批准执行" }));
    await waitFor(() =>
      expect(approveMcpWriteRequest).toHaveBeenCalledWith(expect.any(String), "req-1"),
    );
    const toast = await waitFor(() => {
      const node = document.querySelector(".settings-toast-wrap .toast");
      expect(node).not.toBeNull();
      return node as HTMLElement;
    });
    expect(toast).toHaveTextContent("已批准并执行外部写入");
    await waitFor(() =>
      expect(within(section).getByLabelText("MCP 调用与操作历史")).toHaveTextContent(
        "approve_mcp_write_request",
      ),
    );
    await user.click(within(toast).getByRole("button", { name: "撤销此写入" }));
    await waitFor(() => expect(undoMcpWriteRequest).toHaveBeenCalledWith("req-1"));
    await waitFor(() =>
      expect(document.querySelector(".settings-toast-wrap .toast")).toHaveTextContent(
        "已撤销外部写入",
      ),
    );

    // 批准 req-2 → 从审计历史点击「撤销此写入」
    const pendingAfterUndo = within(section).getByLabelText("待审批写入提案");
    const card2 = pendingAfterUndo.querySelector('[data-request-id="req-2"]') as HTMLElement;
    expect(card2).toHaveTextContent("新建便签");
    await user.click(within(card2).getByRole("button", { name: "批准执行" }));
    await waitFor(() =>
      expect(approveMcpWriteRequest).toHaveBeenCalledWith(expect.any(String), "req-2"),
    );
    await waitFor(() =>
      expect(within(section).getByLabelText("MCP 调用与操作历史")).toHaveTextContent(
        "批准并执行外部写入提案（create_note）",
      ),
    );
    historyList = within(section).getByLabelText("MCP 调用与操作历史");
    const auditUndoButtons = within(historyList).getAllByRole("button", { name: "撤销此写入" });
    expect(auditUndoButtons).toHaveLength(1);
    await user.click(auditUndoButtons[0] as HTMLElement);
    await waitFor(() => expect(undoMcpWriteRequest).toHaveBeenCalledWith("req-2"));
    await waitFor(() => {
      const history = within(section).getByLabelText("MCP 调用与操作历史");
      expect(history).toHaveTextContent("撤销已批准的外部写入");
      expect(within(history).queryByRole("button", { name: "撤销此写入" })).toBeNull();
    });

    // 拒绝 req-3：不触碰记录，仅记录审计
    const pendingForReject = within(section).getByLabelText("待审批写入提案");
    const card3 = pendingForReject.querySelector('[data-request-id="req-3"]') as HTMLElement;
    expect(card3).toHaveTextContent("新建待办「外部待办」");
    await user.click(within(card3).getByRole("button", { name: "拒绝" }));
    await waitFor(() =>
      expect(rejectMcpWriteRequest).toHaveBeenCalledWith(expect.any(String), "req-3"),
    );
    await waitFor(() => expect(within(section).queryByLabelText("待审批写入提案")).toBeNull());
    expect(within(section).getByLabelText("MCP 调用与操作历史")).toHaveTextContent(
      "reject_mcp_write_request",
    );
    expect(within(section).getByLabelText("MCP 调用与操作历史")).toHaveTextContent(
      "拒绝外部写入提案",
    );

    // 刷新调用记录
    const auditCallsBefore = listMcpAuditLog.mock.calls.length;
    await user.click(within(section).getByRole("button", { name: "刷新调用记录" }));
    await waitFor(() =>
      expect(listMcpAuditLog.mock.calls.length).toBeGreaterThan(auditCallsBefore),
    );
  });

  it("关闭总开关/只读开关时写入开关随策略状态收敛（来自后端的权威状态）", async () => {
    let status: McpStatus = makeMcpStatus({
      enabled: true,
      readEnabled: true,
      writeEnabled: true,
      consentAckedAt: 1_795_000_000_000,
    });
    const setMcpPolicy = vi.fn(async () => {
      status = makeMcpStatus({
        enabled: false,
        readEnabled: false,
        writeEnabled: false,
        consentAckedAt: 1_795_000_000_000,
      });
      return status;
    });
    settingsMocks({
      getMcpStatus: vi.fn(async () => status),
      setMcpPolicy,
      listMcpWriteRequests: vi.fn(async () => []),
      listMcpAuditLog: vi.fn(async () => []),
    });
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} />);
    await user.click(screen.getByRole("tab", { name: "接入" }));
    const section = await screen.findByRole("region", { name: "外部 Agent 接入（MCP）" });
    await waitFor(() => expect(section).toHaveTextContent("只读 + 提案"));
    const readToggle = within(section).getByLabelText("启用 MCP 本地只读查询") as HTMLInputElement;
    const writeToggle = within(section).getByLabelText(
      "允许外部 Agent 提交写入提案（需人工确认）",
    ) as HTMLInputElement;
    expect(readToggle.checked).toBe(true);
    expect(writeToggle.checked).toBe(true);
    await user.click(readToggle);
    await waitFor(() =>
      expect(setMcpPolicy).toHaveBeenCalledWith(expect.any(String), false, false, false, undefined),
    );
    await waitFor(() => expect(readToggle.checked).toBe(false));
    expect(
      within(section).queryByLabelText("允许外部 Agent 提交写入提案（需人工确认）"),
    ).toBeNull();
    expect(section).toHaveTextContent("已关闭 MCP 外部接入");
  });
});
