import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { SettingsDrawer } from "../windows/SettingsDrawer";
import { installApi, makeSettingsMap } from "./helpers";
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
    listBackups: vi.fn().mockResolvedValue([backupEntry]),
    pickDirectory: vi.fn().mockResolvedValue("D:\\StellaJot-export"),
    createBackup: vi.fn().mockResolvedValue({
      backupDir: "D:\\StellaJot\\backups\\backup-new.zip",
      createdAt: 1_795_000_500_000,
      schemaVersion: 1,
      attachmentCount: 3,
      totalBytes: 300_000,
      retained: 2,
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
    packsGetStatus: vi.fn().mockResolvedValue([
      {
        id: "ocr",
        name: "离线截图 OCR（PP-OCRv6 Tiny）",
        description: "本地截图文字识别",
        installed: true,
        enabled: true,
        bundled: true,
        runtimeReady: true,
        modelReady: true,
        approxSizeLabel: "约 38 MB",
        installedBytes: 16_000_000,
        installDir: "D:\\StellaJot\\ocr",
        source: "bundled",
        canRemove: false,
      },
    ]),
    packsSetEnabled: vi.fn().mockImplementation(async (packId: string, enabled: boolean) => [
      {
        id: packId,
        name: "离线截图 OCR（PP-OCRv6 Tiny）",
        description: "本地截图文字识别",
        installed: true,
        enabled,
        bundled: true,
        runtimeReady: true,
        modelReady: true,
        approxSizeLabel: "约 38 MB",
        installedBytes: 16_000_000,
        installDir: "D:\\StellaJot\\ocr",
        source: "bundled",
        canRemove: false,
      },
    ]),
    ...overrides,
  };
  installApi(mocks);
  return mocks;
}

describe("SettingsDrawer 设置抽屉", () => {
  it("不显示旧凭据、旧版备份文件夹、窗口重置或云端 AI 配置，且统一在高级页控制离线引擎开关", async () => {
    const mocks = setupSettingsMocks();
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} />);
    await waitFor(() => expect(mocks.getSettings).toHaveBeenCalled());

    expect(screen.queryByRole("radio", { name: "按需模式（推荐）" })).toBeNull();
    expect(screen.queryByLabelText("API Key")).toBeNull();
    expect(screen.queryByRole("region", { name: "旧助手凭据" })).toBeNull();
    expect(screen.queryByRole("button", { name: "清理旧凭据" })).toBeNull();

    // 高级页统一展示「离线引擎」，并支持启用/停用切换
    await user.click(screen.getByRole("tab", { name: "高级" }));
    const toggle = await screen.findByLabelText("启用 离线截图 OCR（PP-OCRv6 Tiny）");
    expect(screen.getByText("已启用")).toBeInTheDocument();
    await user.click(toggle);
    await waitFor(() => expect(mocks.packsSetEnabled).toHaveBeenCalledWith("ocr", false));
    expect(await screen.findByText("未启用")).toBeInTheDocument();
  });

  it("日程开关、主题四色卡与减少动效设置通过 setSetting 持久化", async () => {
    const mocks = setupSettingsMocks();
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} />);
    await waitFor(() => expect(mocks.getSettings).toHaveBeenCalled());

    await user.selectOptions(screen.getByLabelText("跨日整理时间"), "5");
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(expect.any(String), "schedule.rollover_hour", "5"),
    );
    const todoCarry = screen.getByLabelText("未完成提醒带到今天") as HTMLInputElement;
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
    expect(screen.getByRole("radio", { name: "白瓷（默认）" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "星夜奶黄" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "松绿" })).toBeInTheDocument();
    const transitionSelect = screen.getByLabelText("界面过渡动画");
    expect(transitionSelect).toHaveValue("on");
    await user.selectOptions(transitionSelect, "off");
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "window.reduce_motion",
        "\"true\"",
      ),
    );
    expect(screen.getByLabelText("界面过渡动画")).toHaveValue("off");
    await user.selectOptions(screen.getByLabelText("界面过渡动画"), "on");
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "window.reduce_motion",
        "\"false\"",
      ),
    );
    expect(screen.getByLabelText("界面过渡动画")).toHaveValue("on");
    const captureToggle = screen.getByLabelText("截图时隐藏星便签窗口");
    expect(captureToggle).toBeChecked();
    await user.click(captureToggle);
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "capture.hide_windows",
        "false",
      ),
    );
  });

  it("旧版 window.reduce_motion=true 显示为关闭，false/system 显示为开启", async () => {
    setupSettingsMocks({
      getSettings: vi.fn().mockResolvedValue(
        makeSettingsMap({ "window.reduce_motion": "true" }),
      ),
    });
    const first = render(<SettingsDrawer open onClose={() => undefined} />);
    await waitFor(() => expect(screen.getByLabelText("界面过渡动画")).toHaveValue("off"));
    first.unmount();

    setupSettingsMocks({
      getSettings: vi.fn().mockResolvedValue(
        makeSettingsMap({ "window.reduce_motion": "false" }),
      ),
    });
    const second = render(<SettingsDrawer open onClose={() => undefined} />);
    await waitFor(() => expect(screen.getByLabelText("界面过渡动画")).toHaveValue("on"));
    second.unmount();

    setupSettingsMocks({
      getSettings: vi.fn().mockResolvedValue(
        makeSettingsMap({ "window.reduce_motion": "system" }),
      ),
    });
    render(<SettingsDrawer open onClose={() => undefined} />);
    await waitFor(() => expect(screen.getByLabelText("界面过渡动画")).toHaveValue("on"));
  });

  it("切换界面语言会写入 app.language 并立即生效", async () => {
    const mocks = setupSettingsMocks();
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} />);
    await waitFor(() => expect(mocks.getSettings).toHaveBeenCalled());
    const select = await screen.findByRole("combobox", { name: "界面语言" });
    expect(select).toHaveValue("zh-CN");
    await user.selectOptions(select, "en-US");
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "app.language",
        "\"en-US\"",
      ),
    );
    expect(
      await screen.findByRole("combobox", { name: "Display language" }),
    ).toBeInTheDocument();
  });

  it("备份列表、创建备份与 Markdown 导出精简干净（已移除旧版目录、恢复到独立目录与窗口重置）", async () => {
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
    await waitFor(() => expect(mocks.createBackup).toHaveBeenCalledWith("D:\\StellaJot-export"));
    expect(mocks.pickDirectory).toHaveBeenCalledWith("选择备份保存目录");
    expect(await screen.findByText(/已创建一致性备份/)).toHaveTextContent("backup-new.zip");
    await waitFor(() =>
      expect(mocks.listBackups).toHaveBeenCalledWith("D:\\StellaJot-export"),
    );

    // 已移除旧版备份文件夹、独立目标目录恢复和窗口重置
    expect(screen.queryByRole("button", { name: "选择旧版备份文件夹" })).toBeNull();
    expect(screen.queryByLabelText("恢复目标目录")).toBeNull();
    expect(screen.queryByText("窗口与布局重置")).toBeNull();

    // Markdown 导出：不再展示已退役的「包含仅本地记录」复选框，默认传 false
    fireEvent.change(screen.getByLabelText("导出目录"), {
      target: { value: "D:\\StellaJot-export" },
    });
    expect(screen.queryByLabelText("包含仅本地记录")).toBeNull();
    await user.click(screen.getByRole("button", { name: "导出 Markdown" }));
    await waitFor(() =>
      expect(mocks.exportMarkdown).toHaveBeenCalledWith("D:\\StellaJot-export", false),
    );
    expect(mocks.pickDirectory).toHaveBeenCalledWith("选择 Markdown 导出目录");
    expect(await screen.findByText(/已导出 2 条便签/)).toHaveTextContent(
      "已导出 2 条便签、1 个附件到 D:\\StellaJot-export",
    );

    await user.click(screen.getByRole("button", { name: "打开回收站" }));
    expect(onOpenTrash).toHaveBeenCalled();
  });

  it("快捷键冲突在设置中提示用户自定义，且可正常关闭设置抽屉", async () => {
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
    expect(screen.getAllByText("提醒").length).toBeGreaterThanOrEqual(1);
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
