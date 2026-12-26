import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComposerAttachments } from "../components/ComposerAttachments";
import { TrashPanel } from "../components/TrashModal";
import { IpcError, resetRuntime, setRuntimeApi } from "../ipc/client";
import type { Attachment } from "../ipc/types";
import { defaultColorConfig } from "../lib/colors";
import { formatCalendarDay, formatDateRange, formatStamp } from "../lib/format";
import { QuickBar } from "../windows/QuickBar";
import { SettingsDrawer } from "../windows/SettingsDrawer";

afterEach(() => {
  vi.restoreAllMocks();
  resetRuntime();
});

describe("v0.2.4 统一时间表达（§1.4）", () => {
  const now = new Date(2026, 11, 25, 14, 0, 0);

  it("归属日明确且同日只显示时刻，跨日补相对日，跨年补年份", () => {
    const todayTs = new Date(2026, 11, 25, 9, 5, 0).getTime();
    const yesterdayTs = new Date(2026, 11, 24, 15, 21, 0).getTime();
    const prevYearTs = new Date(2025, 11, 21, 8, 0, 0).getTime();

    expect(formatStamp(todayTs, { now, context: "day-card", cardDay: "2026-12-25" })).toBe("09:05");
    expect(formatStamp(yesterdayTs, { now, context: "day-card", cardDay: "2026-12-25" })).toBe(
      "昨天 15:21",
    );
    expect(formatStamp(prevYearTs, { now, context: "list" })).toBe("2025年12月21日 08:00");
    expect(formatCalendarDay("2025-12-21", now)).toBe("2025年12月21日");
  });

  it("日期区间：同月省去重复月份，跨年标明两端年份", () => {
    expect(formatDateRange("2026-12-21", "2026-12-24", now)).toBe("12月21日–24日");
    expect(formatDateRange("2026-12-28", "2027-01-03", now)).toBe(
      "2026年12月28日–2027年1月3日",
    );
  });
});

describe("v0.2.4 识字单开关与常显删除撤销（§1.2）", () => {
  it("展开 OCR 后只有顶部单开关「收起文字」，操作行无重复收起，删除后 5 秒内可撤销", async () => {
    const attachment: Attachment = {
      id: "att-1",
      noteId: null,
      draftId: "draft-1",
      relPath: "2026/12/demo.png",
      digest: "abc",
      ocrStatus: "done",
      ocrRaw: "第一行识别文字",
      ocrEdited: null,
      linesJson: null,
      modelVersion: "v1",
      version: 2,
      createdAt: Date.now(),
      deletedAt: null,
      annotatedRelPath: null,
      annotationsJson: null,
      ocrExternalBlocked: false,
    };
    const deleteAttachment = vi.fn().mockResolvedValue(undefined);
    const getBatchForOperation = vi.fn().mockResolvedValue("batch-del-1");
    const undoBatch = vi.fn().mockResolvedValue({
      sourceBatchId: "batch-del-1",
      undoBatchId: "undo-1",
      restored: [],
    });
    const onChanged = vi.fn().mockResolvedValue(undefined);

    setRuntimeApi({
      readAttachmentPreview: vi.fn().mockResolvedValue({
        mimeType: "image/png",
        dataUrl: "data:image/png;base64,AA==",
        relPath: attachment.relPath,
      }),
      deleteAttachment,
      getBatchForOperation,
      undoBatch,
    });

    const user = userEvent.setup();
    render(
      <ComposerAttachments
        items={[
          {
            key: "att-1",
            status: "saved",
            name: "demo.png",
            dataUrl: "data:image/png;base64,AA==",
            attachment,
          },
        ]}
        contextKey="draft-1"
        onChanged={onChanged}
        onInsertText={vi.fn()}
      />,
    );

    const toggle = screen.getByRole("button", { name: "提取文字" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await user.click(toggle);
    expect(screen.getByRole("button", { name: "收起文字" })).toHaveAttribute("aria-expanded", "true");
    // 操作行不再重复出现「收起」按钮
    expect(screen.queryByRole("button", { name: "收起" })).toBeNull();
    expect(screen.getByRole("button", { name: "插入全部" })).toBeInTheDocument();

    // 常显删除按钮
    const delBtn = screen.getByRole("button", { name: "删除图片 demo.png" });
    await user.click(delBtn);
    await waitFor(() => expect(deleteAttachment).toHaveBeenCalledWith(expect.any(String), "att-1", 2));
    expect(await screen.findByText(/已删除图片「demo\.png」/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "撤销" }));
    await waitFor(() => expect(undoBatch).toHaveBeenCalledWith("batch-del-1"));
  });
});

describe("v0.2.4 主页与快捷浮窗工具行（§2.1）", () => {
  it("主页嵌入态移除重复锁图标，独立快捷浮窗保留锁图标；截图小三角菜单支持 Esc 归还焦点", async () => {
    setRuntimeApi({
      getDraft: vi.fn().mockResolvedValue(null),
      listAttachments: vi.fn().mockResolvedValue([]),
    });

    const { unmount } = render(
      <QuickBar embedded defaultDay="2026-12-25" colorConfig={defaultColorConfig()} />,
    );
    await screen.findByPlaceholderText("随手记点什么…");
    expect(screen.queryByRole("button", { name: "新建私密便签" })).toBeNull();
    unmount();

    const user = userEvent.setup();
    render(<QuickBar defaultDay="2026-12-25" colorConfig={defaultColorConfig()} />);
    await screen.findByPlaceholderText("随手记点什么…");
    expect(screen.getByRole("button", { name: "新建私密便签" })).toBeInTheDocument();

    const caret = screen.getByRole("button", { name: "更多截图方式" });
    await user.click(caret);
    expect(screen.getByRole("menu", { name: "截图与图片选项" })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(caret).toHaveFocus();
  });
});

describe("v0.2.4 回收站分页与变更重验（§1.6）", () => {
  it("支持加载下一页与 TRASH_CHANGED 冲突时刷新预览重新确认", async () => {
    const now = Date.now();
    const listTrashPage = vi
      .fn()
      .mockResolvedValueOnce({
        entries: [
          {
            targetKind: "note",
            id: "n-1",
            title: "第一页条目",
            deletedAt: now - 1000,
            expiresAt: now + 29 * 86_400_000,
          },
        ],
        total: 2,
        nextCursor: "cursor-1",
        listVersion: "v1",
      })
      .mockResolvedValueOnce({
        entries: [
          {
            targetKind: "note",
            id: "n-2",
            title: "第二页条目",
            deletedAt: now - 2000,
            expiresAt: now + 29 * 86_400_000,
          },
        ],
        total: 2,
        nextCursor: null,
        listVersion: "v1",
      })
      .mockResolvedValue({
        entries: [
          {
            targetKind: "note",
            id: "n-1",
            title: "第一页条目",
            deletedAt: now - 1000,
            expiresAt: now + 29 * 86_400_000,
          },
        ],
        total: 3,
        nextCursor: "cursor-2",
        listVersion: "v2",
      });

    const previewPurgeTrash = vi
      .fn()
      .mockResolvedValueOnce({
        purgeAll: true,
        notes: 2,
        items: 0,
        attachments: 0,
        total: 2,
        protectedNotes: 0,
        protectedItems: 1,
        protectedAttachments: 0,
        confirmationDigest: "digest-stale",
      })
      .mockResolvedValueOnce({
        purgeAll: true,
        notes: 3,
        items: 0,
        attachments: 0,
        total: 3,
        protectedNotes: 0,
        protectedItems: 1,
        protectedAttachments: 0,
        confirmationDigest: "digest-fresh",
      });

    const purgeTrash = vi
      .fn()
      .mockRejectedValueOnce(
        new IpcError({
          code: "TRASH_CHANGED",
          message: "回收站内容已变化",
          currentVersion: null,
          details: null,
        }),
      )
      .mockResolvedValueOnce({
        notes: 3,
        items: 0,
        attachments: 0,
        filesRemoved: 0,
      });

    setRuntimeApi({
      listTrashPage,
      previewPurgeTrash,
      purgeTrash,
    });

    const user = userEvent.setup();
    render(<TrashPanel active />);
    expect(await screen.findByText("回收站 · 共 2 项")).toBeInTheDocument();
    expect(screen.getByText("已显示 1 / 2 项")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "加载更多" }));
    expect(await screen.findByText("第二页条目")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "清空回收站" }));
    const confirm1 = await screen.findByRole("alertdialog", { name: "确认清空回收站" });
    expect(confirm1).toHaveTextContent("受保护记录");
    await user.click(within(confirm1).getByRole("button", { name: "确认清空" }));

    expect(await screen.findByText(/回收站内容已变化，已刷新最新范围/)).toBeInTheDocument();
    const confirm2 = await screen.findByRole("alertdialog", { name: "确认清空回收站" });
    expect(confirm2).toHaveTextContent("3");
    await user.click(within(confirm2).getByRole("button", { name: "确认清空" }));
    await waitFor(() =>
      expect(purgeTrash).toHaveBeenLastCalledWith(expect.any(String), true, "digest-fresh"),
    );
  });
});

describe("v0.2.4 设置三标签与完整权限披露（§3）", () => {
  it("一级收敛为常规/数据/高级，高级页收起态展示全局授权状态与客户端数，展开后完整披露删除与附件删除权限", async () => {
    setRuntimeApi({
      getSettings: vi.fn().mockResolvedValue([]),
      getLegacyCredentialStatus: vi.fn().mockResolvedValue({
        service: "com.stellajot.desktop",
        account: "ai.api_key",
        hasKeyringSecret: false,
        hasSettingsResidue: false,
        present: false,
        keyringError: null,
      }),
      getAutostartStatus: vi.fn().mockResolvedValue({
        enabled: false,
        supported: true,
        pathMismatch: false,
        message: "",
      }),
      getShortcutStatus: vi.fn().mockResolvedValue({
        accelerator: "Alt+Space",
        registered: true,
        error: null,
        hint: "",
      }),
      getMemoryStatus: vi.fn().mockResolvedValue({
        installed: true,
        enabled: true,
        indexing: false,
        ocrBusy: false,
        indexed: 12,
        total: 12,
        pending: 0,
        packSource: "bundled",
        modelName: "BGE-small-zh-v1.5 INT8",
        diskBytes: 24_000_000,
        lastError: null,
      }),
      getMcpStatus: vi.fn().mockResolvedValue({
        enabled: true,
        readEnabled: true,
        writeEnabled: true,
        consentAckedAt: Date.now(),
        pendingWriteCount: 0,
        clients: [
          {
            id: "c1",
            name: "Claude Desktop",
            scope: "read_write",
            tokenPrefix: "sj_mcp_1234",
            createdAt: Date.now(),
            lastUsedAt: null,
            revokedAt: null,
          },
        ],
      }),
      listBackups: vi.fn().mockResolvedValue([]),
      dataLocation: vi.fn().mockResolvedValue("C:\\Demo\\data"),
    });

    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={vi.fn()} />);
    const tabs = await screen.findAllByRole("tab");
    expect(tabs.map((t) => t.textContent?.trim())).toEqual(["常规", "数据", "高级"]);

    await user.click(screen.getByRole("tab", { name: "高级" }));
    const mcpSection = await screen.findByRole("region", { name: "连接 AI 助手（MCP）" });
    await waitFor(() => expect(mcpSection).toHaveTextContent("可写"));
    expect(mcpSection).toHaveTextContent("已授权 1 个客户端");

    await user.click(within(mcpSection).getByRole("button", { name: "管理连接 AI 助手" }));
    expect(mcpSection).toHaveTextContent("删除附件");
    expect(mcpSection).toHaveTextContent("删除可见便签和待办");
    expect(mcpSection).toHaveTextContent("被遮挡保护的图片不提供原始识别文字");
  });
});
