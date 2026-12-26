import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsDrawer } from "../windows/SettingsDrawer";
import type { McpStatus } from "../ipc/types";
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
      version: "0.2.0",
      baseVersion: "0.2.0",
      dirty: false,
      commit: "abc1234",
      commitCount: 10,
      display: "0.2.0（abc1234）",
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

describe("P3 个人 Agent 接入（MCP v2）：两档极简权限开关与客户端授权", () => {
  it("D1：无首次云端说明确认框，直接开启允许读取与允许写入；无审批卡与操作历史/撤销界面；支持创建与撤权", async () => {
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
      async (_op: string, enabled: boolean, readEnabled: boolean, writeEnabled: boolean) => {
        status = {
          ...status,
          enabled: enabled && readEnabled,
          readEnabled: enabled && readEnabled,
          writeEnabled: enabled && readEnabled && writeEnabled,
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
    });
    const user = userEvent.setup();
    const clipboardWrite = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValue(undefined);
    render(<SettingsDrawer open onClose={() => undefined} />);
    await user.click(screen.getByRole("tab", { name: "高级" }));
    const section = await screen.findByRole("region", { name: "连接 AI 助手（MCP）" });
    await waitFor(() => expect(mocks.getMcpStatus).toHaveBeenCalled());
    await waitFor(() => expect(section).toHaveTextContent("未开启"));
    await user.click(within(section).getByRole("button", { name: "管理连接 AI 助手" }));

    // 极简约束：无首次云端说明勾选框、无待审批卡片、无最近调用记录与撤销写入按钮
    expect(
      within(section).queryByLabelText("我已了解外部 Agent 可能将读取内容发送到云端模型"),
    ).toBeNull();
    expect(within(section).queryByLabelText("待审批写入提案")).toBeNull();
    expect(within(section).queryByLabelText("MCP 调用与操作历史")).toBeNull();
    expect(within(section).queryByRole("button", { name: "撤销此写入" })).toBeNull();

    // 「允许读取」直接可点，不需先勾选说明；「允许写入」依赖读取默认禁用
    const readToggle = within(section).getByLabelText("允许读取") as HTMLInputElement;
    const writeToggle = within(section).getByLabelText("允许写入") as HTMLInputElement;
    expect(readToggle.checked).toBe(false);
    expect(readToggle.disabled).toBe(false);
    expect(writeToggle.checked).toBe(false);
    expect(writeToggle.disabled).toBe(true);

    // 直接开启读取
    await user.click(readToggle);
    await waitFor(() =>
      expect(setMcpPolicy).toHaveBeenCalledWith(expect.any(String), true, true, false),
    );
    await waitFor(() => expect(readToggle.checked).toBe(true));
    expect(writeToggle.disabled).toBe(false);

    // 开启写入（直接操作，无需审批）
    await user.click(writeToggle);
    await waitFor(() =>
      expect(setMcpPolicy).toHaveBeenLastCalledWith(expect.any(String), true, true, true),
    );
    await waitFor(() => expect(writeToggle.checked).toBe(true));
    expect(section).toHaveTextContent("只读 + 写入");

    // 创建客户端：一次性展示明文令牌与配置片段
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
    await user.click(within(created).getByRole("button", { name: "复制配置片段" }));
    await waitFor(() => expect(clipboardWrite).toHaveBeenCalledWith(configJson));

    // 撤权立即生效
    const clientList = within(section).getByLabelText("已授权 MCP 客户端");
    const clientRow = within(clientList).getByText("Claude Desktop").closest("li") as HTMLElement;
    expect(clientRow).toHaveTextContent("只读 + 写入");
    await user.click(within(clientRow).getByRole("button", { name: "取消授权" }));
    await waitFor(() =>
      expect(revokeMcpClient).toHaveBeenCalledWith(expect.any(String), "client-new"),
    );
    await waitFor(() => {
      const refreshedRow = within(within(section).getByLabelText("已授权 MCP 客户端"))
        .getByText("Claude Desktop")
        .closest("li") as HTMLElement;
      expect(refreshedRow).toHaveTextContent("已取消授权");
      expect(within(refreshedRow).getByRole("button", { name: "恢复授权" })).toBeInTheDocument();
    });

    // 关闭读取同时关闭写入；重新开启读取不自动恢复写入
    await user.click(readToggle);
    await waitFor(() =>
      expect(setMcpPolicy).toHaveBeenLastCalledWith(expect.any(String), false, false, false),
    );
    await waitFor(() => expect(readToggle.checked).toBe(false));
    expect(writeToggle.checked).toBe(false);
    expect(writeToggle.disabled).toBe(true);

    await user.click(readToggle);
    await waitFor(() =>
      expect(setMcpPolicy).toHaveBeenLastCalledWith(expect.any(String), true, true, false),
    );
    await waitFor(() => expect(readToggle.checked).toBe(true));
    expect(writeToggle.checked).toBe(false);
  });
});
