import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { SettingsDrawer } from "../windows/SettingsDrawer";
import { installApi, makeOcrHealth, makeSettingsMap } from "./helpers";
import { TrashModal } from "../components/TrashModal";

function setupSettingsMocks(overrides: Record<string, unknown> = {}) {
  const backupEntry = {
    backupDir: "D:\\StellaJot\\backups\\backup-20261220-160000-abcd1234",
    createdAt: 1_795_000_000_000,
    schemaVersion: 1,
    attachmentCount: 3,
    noteCount: 5,
    itemCount: 4,
    totalBytes: 204_800,
  };
  const mocks = {
    getSettings: vi.fn().mockResolvedValue(
      makeSettingsMap({
        "ai.mode": "ondemand",
        "ocr.auto_enabled": true,
        "schedule.rollover_hour": 4,
        "schedule.carry_over_enabled": true,
        "schedule.prep_enabled": false,
        "window.appearance": "system",
        "window.reduce_motion": "system",
      }),
    ),
    setSetting: vi.fn().mockImplementation(async (_op: string, key: string, valueJson: string) => ({
      key,
      valueJson,
    })),
    getLegacyCredentialStatus: vi.fn().mockResolvedValue({
      service: "com.stellajot.desktop",
      account: "ai.api_key",
      hasKeyringSecret: false,
      hasSettingsResidue: false,
      present: false,
      keyringError: null,
    }),
    clearLegacyCredentials: vi.fn().mockResolvedValue({
      service: "com.stellajot.desktop",
      account: "ai.api_key",
      hasKeyringSecret: false,
      hasSettingsResidue: false,
      present: false,
      keyringError: null,
    }),
    ocrHealth: vi.fn().mockResolvedValue(makeOcrHealth({ elapsedMs: 12 })),
    ocrUnload: vi.fn().mockResolvedValue(true),
    rebuildSearchIndex: vi.fn().mockResolvedValue(42),
    listBackups: vi.fn().mockResolvedValue([backupEntry]),
    createBackup: vi.fn().mockResolvedValue({
      backupDir: "D:\\StellaJot\\backups\\backup-new",
      createdAt: 1_795_000_500_000,
      schemaVersion: 1,
      attachmentCount: 3,
      totalBytes: 300_000,
      retained: 2,
    }),
    restoreBackup: vi.fn().mockResolvedValue({
      restoredFrom: "D:\\StellaJot\\backups\\backup-20261220-160000-abcd1234",
      targetDataDir: "D:\\RestoreTarget",
      snapshotDir: "D:\\RestoreTarget\\pre-restore-20261220-161000",
      schemaVersion: 1,
      attachmentCount: 3,
    }),
    exportMarkdown: vi.fn().mockResolvedValue({
      exportDir: "D:\\StellaJot-export",
      notes: 2,
      attachments: 1,
      files: 3,
      includedLocalOnly: false,
    }),
    getShortcutStatus: vi.fn().mockResolvedValue({
      accelerator: "Alt+Space",
      registered: true,
      error: null,
      hint: "默认 Alt+Space 唤起快捷输入",
    }),
    restoreWindowsToPrimary: vi.fn().mockResolvedValue([
      { label: "main-dock", geometry: { monitorId: "primary", x: 100, y: 100, width: 360, height: 780, adjusted: true } },
      { label: "note-win-1", geometry: { monitorId: "primary", x: 200, y: 120, width: 300, height: 420, adjusted: true } },
    ]),
    ...overrides,
  };
  installApi(mocks);
  return mocks;
}

describe("SettingsDrawer 设置抽屉", () => {
  it("全新空库：不显示旧凭据入口，也无三档 AI 模式与模型配置表单", async () => {
    const mocks = setupSettingsMocks();
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} />);
    await waitFor(() => expect(mocks.getSettings).toHaveBeenCalled());
    await waitFor(() => expect(mocks.getLegacyCredentialStatus).toHaveBeenCalled());

    expect(screen.queryByRole("radio", { name: "按需模式（推荐）" })).toBeNull();
    expect(screen.queryByRole("radio", { name: "智能模式" })).toBeNull();
    expect(screen.queryByRole("radio", { name: "纯本地模式" })).toBeNull();
    expect(screen.queryByLabelText("API Key")).toBeNull();
    expect(screen.queryByLabelText("服务商")).toBeNull();
    expect(screen.queryByLabelText("Base URL")).toBeNull();
    expect(screen.queryByLabelText("模型名")).toBeNull();
    expect(screen.queryByRole("button", { name: "测试连接" })).toBeNull();
    expect(screen.queryByRole("button", { name: "获取模型列表" })).toBeNull();
    expect(screen.queryByText(/静默开始/)).toBeNull();
    expect(screen.queryByText(/每日自动调用上限/)).toBeNull();
    expect(screen.queryByRole("region", { name: "旧助手凭据" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "旧助手凭据" })).toBeNull();
    expect(screen.queryByRole("button", { name: "清理旧凭据" })).toBeNull();

    // 其他设置仍正常可操作（切到「记忆」标签切换自动离线 OCR）
    await user.click(screen.getByRole("tab", { name: "高级" }));
    await user.click(screen.getByLabelText("自动离线 OCR"));
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(expect.any(String), "ocr.auto_enabled", "false"),
    );
  });

  it("旧凭据存在时说明系统凭据库保存位置，仅用户主动点击才清理并给出反馈", async () => {
    const legacy = {
      service: "com.stellajot.desktop",
      account: "ai.api_key",
      hasKeyringSecret: true,
      hasSettingsResidue: true,
      present: true,
      keyringError: null,
    };
    const cleared = {
      service: "com.stellajot.desktop",
      account: "ai.api_key",
      hasKeyringSecret: false,
      hasSettingsResidue: false,
      present: false,
      keyringError: null,
    };
    const mocks = setupSettingsMocks({
      getLegacyCredentialStatus: vi.fn().mockResolvedValue(legacy),
      clearLegacyCredentials: vi.fn().mockResolvedValue(cleared),
    });
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} />);
    await waitFor(() => expect(mocks.getLegacyCredentialStatus).toHaveBeenCalled());

    const section = await screen.findByRole("region", { name: "旧助手凭据" });
    expect(section).toHaveTextContent("系统凭据库 / Windows 凭据管理器");
    expect(section).toHaveTextContent("com.stellajot.desktop");
    expect(section).toHaveTextContent("ai.api_key");
    expect(section).toHaveTextContent("不会静默删除");
    const clearButton = within(section).getByRole("button", { name: "清理旧凭据" });
    // 仅展示不清理：页面打开本身不调用清理。
    expect(mocks.clearLegacyCredentials).not.toHaveBeenCalled();

    await user.click(clearButton);
    await waitFor(() => expect(mocks.clearLegacyCredentials).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/已清理旧凭据/)).toHaveTextContent(
      "删除系统凭据库中的旧 API Key",
    );
    expect(screen.getByText(/已清理旧凭据/)).toHaveTextContent("ai.key_ref / ai.key_mask");
    expect(screen.queryByRole("button", { name: "清理旧凭据" })).toBeNull();
  });

  it("OCR 健康诊断展示引擎版本、PP-OCRv6Tiny、models_ok 与耗时；支持释放内存与重建索引", async () => {
    const mocks = setupSettingsMocks();
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} />);
    await waitFor(() => expect(mocks.getSettings).toHaveBeenCalled());

    await user.click(screen.getByRole("tab", { name: "高级" }));
    await user.click(screen.getByRole("button", { name: "OCR 健康检查" }));
    await waitFor(() => expect(mocks.ocrHealth).toHaveBeenCalled());
    const health = await screen.findByLabelText("OCR 健康诊断结果");
    expect(health).toHaveTextContent("RapidOcrNet 4.2.0");
    expect(health).toHaveTextContent("PP-OCRv6Tiny");
    expect(health).toHaveTextContent("pp-ocrv6-tiny");
    expect(health).toHaveTextContent("models_ok=true");
    expect(health).toHaveTextContent("12 ms");

    await user.click(screen.getByRole("button", { name: "释放 OCR 内存" }));
    await waitFor(() => expect(mocks.ocrUnload).toHaveBeenCalled());
    expect(await screen.findByText("已释放 OCR 内存与子进程模型")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "重建中文检索索引" }));
    await waitFor(() => expect(mocks.rebuildSearchIndex).toHaveBeenCalled());
    expect(await screen.findByText("已重建中文检索索引：42 条投影")).toBeInTheDocument();
  });

  it("日程与 OCR 开关、外观与减少动效设置通过 setSetting 持久化", async () => {
    const mocks = setupSettingsMocks();
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} />);
    await waitFor(() => expect(mocks.getSettings).toHaveBeenCalled());

    await user.selectOptions(screen.getByLabelText("跨日整理时间"), "5");
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(expect.any(String), "schedule.rollover_hour", "5"),
    );
    const todoCarry = screen.getByLabelText("未完成待办带到今天") as HTMLInputElement;
    const noteCarry = screen.getByLabelText("未完成便签带到今天") as HTMLInputElement;
    expect(todoCarry.checked).toBe(true);
    expect(noteCarry.checked).toBe(false);
    await user.click(todoCarry);
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "schedule.carry_over_enabled",
        "false",
      ),
    );
    await user.click(noteCarry);
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "schedule.carry_over_notes_enabled",
        "true",
      ),
    );
    await user.click(screen.getByLabelText("开启提前准备视图"));
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "schedule.prep_enabled",
        "true",
      ),
    );
    await user.click(screen.getByRole("radio", { name: "暮紫（深色）" }));
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "window.theme",
        "\"dusk\"",
      ),
    );
    expect(screen.getByRole("radio", { name: "星夜奶黄（默认）" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "松绿" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "雾蓝" })).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText("关闭纸屑礼花与界面过渡动画"), "true");
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "window.reduce_motion",
        "\"true\"",
      ),
    );
    await user.click(screen.getByRole("tab", { name: "高级" }));
    await user.click(screen.getByLabelText("自动离线 OCR"));
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "ocr.auto_enabled",
        "false",
      ),
    );
  });

  it("备份列表、创建备份、恢复向导与 Markdown 导出（默认不勾选包含仅本地记录）", async () => {
    const mocks = setupSettingsMocks();
    const onOpenTrash = vi.fn();
    const user = userEvent.setup();
    render(
      <SettingsDrawer open onClose={() => undefined} onOpenTrash={onOpenTrash} />,
    );
    await waitFor(() => expect(mocks.listBackups).toHaveBeenCalled());
    await user.click(screen.getByRole("tab", { name: "数据" }));

    const backupList = await screen.findByLabelText("已有备份列表");
    expect(backupList).toHaveTextContent("backup-20261220-160000-abcd1234");
    expect(backupList).toHaveTextContent("3 个附件");

    await user.click(screen.getByRole("button", { name: "立即创建备份" }));
    await waitFor(() => expect(mocks.createBackup).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/已创建一致性备份/)).toHaveTextContent("backup-new");
    await waitFor(() => expect(mocks.listBackups.mock.calls.length).toBeGreaterThanOrEqual(2));

    // 恢复向导
    const backupDirInput = screen.getByLabelText("备份目录") as HTMLInputElement;
    expect(backupDirInput.value).toContain("backup-20261220-160000-abcd1234");
    fireEvent.change(screen.getByLabelText("恢复目标目录"), {
      target: { value: "D:\\RestoreTarget" },
    });
    await user.click(screen.getByRole("button", { name: "恢复到目标目录" }));
    await waitFor(() =>
      expect(mocks.restoreBackup).toHaveBeenCalledWith(
        "D:\\StellaJot\\backups\\backup-20261220-160000-abcd1234",
        "D:\\RestoreTarget",
      ),
    );
    expect(await screen.findByText(/恢复自 D:\\StellaJot\\backups/)).toHaveTextContent(
      "D:\\RestoreTarget\\pre-restore-20261220-161000",
    );

    // Markdown 导出：默认 includeLocalOnly=false
    fireEvent.change(screen.getByLabelText("导出目录"), {
      target: { value: "D:\\StellaJot-export" },
    });
    const localCheckbox = screen.getByLabelText("包含仅本地记录") as HTMLInputElement;
    expect(localCheckbox.checked).toBe(false);
    await user.click(screen.getByRole("button", { name: "导出 Markdown" }));
    await waitFor(() =>
      expect(mocks.exportMarkdown).toHaveBeenCalledWith("D:\\StellaJot-export", false),
    );
    expect(await screen.findByText(/已导出 2 条便签/)).toHaveTextContent("包含仅本地记录：否");
    // 勾选后再次导出传 true
    await user.click(localCheckbox);
    expect(localCheckbox.checked).toBe(true);
    await user.click(screen.getByRole("button", { name: "导出 Markdown" }));
    await waitFor(() => expect(mocks.exportMarkdown).toHaveBeenCalledTimes(2));
    expect(mocks.exportMarkdown.mock.calls[1]).toEqual(["D:\\StellaJot-export", true]);

    await user.click(screen.getByRole("button", { name: "打开回收站" }));
    expect(onOpenTrash).toHaveBeenCalled();
  });

  it("快捷键冲突在设置中提示用户自定义，并支持恢复所有窗口到主屏", async () => {
    const mocks = setupSettingsMocks({
      getShortcutStatus: vi.fn().mockResolvedValue({
        accelerator: "Alt+Space",
        registered: false,
        error: "Alt+Space 注册失败（可能被其他应用占用）：热键已被占用。",
        hint: "可继续使用托盘菜单「快捷输入」，或自定义快捷键。",
      }),
    });
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={onClose} />);
    await waitFor(() => expect(mocks.getShortcutStatus).toHaveBeenCalled());

    expect(await screen.findByRole("alert")).toHaveTextContent("Alt+Space 注册失败");
    expect(screen.getByText(/或自定义快捷键/)).toBeInTheDocument();
    expect(screen.getByText(/未注册/)).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "数据" }));
    await user.click(screen.getByRole("button", { name: "恢复所有窗口到主屏" }));
    await waitFor(() => expect(mocks.restoreWindowsToPrimary).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/已恢复 2 个窗口到可用工作区/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "关闭设置" }));
    expect(onClose).toHaveBeenCalled();
  });
});

describe("TrashModal 回收站", () => {
  const now = Date.now();
  const trashEntries = [
    {
      targetKind: "note" as const,
      id: "note-trash",
      title: "被删除的报价便签",
      deletedAt: now - 86_400_000,
      expiresAt: now + 29 * 86_400_000,
    },
    {
      targetKind: "item" as const,
      id: "item-trash",
      title: "被删除的待办",
      deletedAt: now - 2 * 86_400_000,
      expiresAt: now + 28 * 86_400_000,
    },
    {
      targetKind: "attachment" as const,
      id: "att-trash",
      title: "2026/12/shot.png",
      deletedAt: now - 3 * 86_400_000,
      expiresAt: now + 27 * 86_400_000,
    },
  ];

  function setupTrashMocks(overrides: Record<string, unknown> = {}) {
    const mocks = {
      listTrash: vi.fn().mockResolvedValue(trashEntries),
      listTrashPage: vi.fn().mockResolvedValue({
        entries: trashEntries,
        total: trashEntries.length,
        nextCursor: null,
        listVersion: "ver-1",
      }),
      previewPurgeTrash: vi.fn().mockImplementation(async (purgeAll = false) => ({
        purgeAll,
        notes: 1,
        items: 1,
        attachments: 1,
        total: 3,
        protectedNotes: 0,
        protectedItems: 0,
        protectedAttachments: 0,
        confirmationDigest: purgeAll ? "digest-all" : "digest-expired",
      })),
      restoreFromTrash: vi.fn().mockResolvedValue(undefined),
      purgeTrash: vi.fn().mockResolvedValue({
        notes: 1,
        items: 1,
        attachments: 1,
        filesRemoved: 2,
      }),
      ...overrides,
    };
    installApi(mocks);
    return mocks;
  }

  it("列出来源/到期倒计时，支持单条恢复与预览确认清理过期项", async () => {
    const mocks = setupTrashMocks();
    const onChanged = vi.fn();
    const user = userEvent.setup();
    render(<TrashModal open onClose={() => undefined} onChanged={onChanged} />);
    await waitFor(() => expect(mocks.listTrashPage).toHaveBeenCalled());

    expect(await screen.findByText("被删除的报价便签")).toBeInTheDocument();
    expect(screen.getByText("被删除的待办")).toBeInTheDocument();
    expect(screen.getAllByText(/\d+ 天后自动清除/).length).toBeGreaterThanOrEqual(3);
    expect(screen.getAllByText("便签").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("待办").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("附件").length).toBeGreaterThanOrEqual(1);

    const noteRow = screen.getByText("被删除的报价便签").closest("li") as HTMLElement;
    await user.click(within(noteRow).getByRole("button", { name: "恢复" }));
    await waitFor(() =>
      expect(mocks.restoreFromTrash).toHaveBeenCalledWith(expect.any(String), "note", "note-trash"),
    );
    expect(await screen.findByText(/已恢复便签「被删除的报价便签」/)).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "清理过期项" }));
    await waitFor(() => expect(mocks.previewPurgeTrash).toHaveBeenCalledWith(false));
    const confirmExpired = await screen.findByRole("alertdialog", { name: "确认清理过期项" });
    expect(within(confirmExpired).getByRole("button", { name: "取消" })).toHaveFocus();
    await user.click(within(confirmExpired).getByRole("button", { name: "确认清理" }));
    await waitFor(() => expect(mocks.purgeTrash).toHaveBeenCalledTimes(1));
    expect(mocks.purgeTrash.mock.calls[0]?.[1]).toBe(false);
    expect(mocks.purgeTrash.mock.calls[0]?.[2]).toBe("digest-expired");
    expect(await screen.findByText(/已清理过期项/)).toBeInTheDocument();
  });

  it("清空回收站带全页预览数量提示、默认聚焦取消与摘要校验，确认后才调用 purgeTrash(op, true, digest)", async () => {
    const mocks = setupTrashMocks();
    const user = userEvent.setup();
    render(<TrashModal open onClose={() => undefined} />);
    await screen.findByText("被删除的报价便签");

    await user.click(screen.getByRole("button", { name: "清空回收站" }));
    await waitFor(() => expect(mocks.previewPurgeTrash).toHaveBeenCalledWith(true));
    expect(mocks.purgeTrash).not.toHaveBeenCalled();
    const confirmDialog = await screen.findByRole("alertdialog", { name: "确认清空回收站" });
    expect(confirmDialog).toHaveTextContent("3");
    expect(confirmDialog).toHaveTextContent("无法撤销");
    expect(within(confirmDialog).getByRole("button", { name: "取消" })).toHaveFocus();

    await user.click(within(confirmDialog).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("alertdialog", { name: "确认清空回收站" })).toBeNull();
    expect(mocks.purgeTrash).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "清空回收站" }));
    const secondConfirm = await screen.findByRole("alertdialog", { name: "确认清空回收站" });
    await user.click(within(secondConfirm).getByRole("button", { name: "确认清空" }));
    await waitFor(() => expect(mocks.purgeTrash).toHaveBeenCalledTimes(1));
    expect(mocks.purgeTrash.mock.calls[0]?.[1]).toBe(true);
    expect(mocks.purgeTrash.mock.calls[0]?.[2]).toBe("digest-all");
    expect(await screen.findByText(/已清空回收站 3 项/)).toBeInTheDocument();
  });

  it("空回收站显示空态且禁用清空按钮", async () => {
    setupTrashMocks({
      listTrash: vi.fn().mockResolvedValue([]),
      listTrashPage: vi.fn().mockResolvedValue({
        entries: [],
        total: 0,
        nextCursor: null,
        listVersion: "empty",
      }),
    });
    render(<TrashModal open onClose={() => undefined} />);
    expect(await screen.findByText(/回收站是空的/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "清空回收站" })).toBeDisabled();
  });
});
