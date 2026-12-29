import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { setEventSubscriber } from "../ipc/client";
import type { UpdaterStatus } from "../ipc/types";
import { SettingsDrawer } from "../windows/SettingsDrawer";
import { installApi, makeSettingsMap } from "./helpers";

const RELEASE_URL = "https://github.com/Sandyzzx/StellaJot/releases/latest";

function makeUpdaterStatus(overrides: Partial<UpdaterStatus> = {}): UpdaterStatus {
  return {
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
    releaseUrl: RELEASE_URL,
    ...overrides,
  };
}

function setupUpdaterMocks(overrides: Record<string, unknown> = {}) {
  const mocks = {
    getSettings: vi.fn().mockResolvedValue(
      makeSettingsMap({
        "updater.auto_check": false,
        "updater.mirror_prefix": "",
        "data.backup_keep": 7,
        "data.trash_retention_days": 30,
      }),
    ),
    setSetting: vi.fn().mockImplementation(async (_op: string, key: string, valueJson: string) => ({
      key,
      valueJson,
    })),
    listBackups: vi.fn().mockResolvedValue([]),
    getAppVersion: vi.fn().mockResolvedValue({
      version: "0.2.1",
      baseVersion: "0.2.1",
      dirty: false,
      commit: "abc1234",
      commitCount: 1,
      display: "0.2.1 · abc1234 · 正式版",
    }),
    updaterGetStatus: vi.fn().mockResolvedValue(makeUpdaterStatus()),
    updaterCheck: vi.fn().mockResolvedValue(makeUpdaterStatus()),
    updaterDownload: vi.fn().mockResolvedValue(makeUpdaterStatus()),
    updaterCancelDownload: vi.fn().mockResolvedValue(makeUpdaterStatus()),
    updaterApplyAndRestart: vi.fn().mockResolvedValue(makeUpdaterStatus()),
    ...overrides,
  };
  installApi(mocks);
  return mocks;
}

function captureUpdaterEvents() {
  const handlers: Array<(status: UpdaterStatus) => void> = [];
  setEventSubscriber(async (event, handler) => {
    if (event === "updater:status") {
      handlers.push(handler as (status: UpdaterStatus) => void);
    }
    return () => undefined;
  });
  return handlers;
}

async function openDataTab(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("tab", { name: "数据" }));
}

const availableStatus = makeUpdaterStatus({
  phase: "available",
  available: true,
  version: "0.2.2",
  publishedAt: "2026-12-24T08:00:00.000Z",
  notes: "快捷浮窗体验改进\n截图编辑新增橡皮擦",
  packageKind: "core",
  packageBytes: 5_347_737,
  totalBytes: 5_347_737,
});

describe("SettingsDrawer 应用更新", () => {
  it("空闲 → 检查发现新版 → 下载进度与取消 → 就绪 → 立即重启并更新", async () => {
    const downloadingStatus = makeUpdaterStatus({
      ...availableStatus,
      phase: "downloading",
      downloadedBytes: 0,
      totalBytes: 5_347_737,
    });
    const readyStatus = makeUpdaterStatus({
      ...availableStatus,
      phase: "ready",
      ready: true,
      downloadedBytes: 5_347_737,
      totalBytes: 5_347_737,
    });
    const mocks = setupUpdaterMocks({
      updaterCheck: vi.fn().mockResolvedValue(availableStatus),
      updaterDownload: vi.fn().mockResolvedValue(downloadingStatus),
      updaterCancelDownload: vi.fn().mockResolvedValue(
        makeUpdaterStatus({ ...availableStatus, message: "已取消下载" }),
      ),
      updaterApplyAndRestart: vi.fn().mockResolvedValue(
        makeUpdaterStatus({ ...readyStatus, phase: "applying" }),
      ),
    });
    const handlers = captureUpdaterEvents();
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} />);
    await waitFor(() => expect(mocks.updaterGetStatus).toHaveBeenCalled());

    await openDataTab(user);
    expect(await screen.findByText("尚未检查更新。")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "检查更新" }));
    await waitFor(() => expect(mocks.updaterCheck).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("发现新版本 v0.2.2")).toBeInTheDocument();
    expect(screen.getByText("仅更新主程序 · 5.1 MB")).toBeInTheDocument();
    expect(screen.getByText(/快捷浮窗体验改进/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "下载更新" }));
    await waitFor(() => expect(mocks.updaterDownload).toHaveBeenCalledTimes(1));
    const progress = await screen.findByRole("progressbar", { name: "下载更新进度" });
    expect(progress).toHaveAttribute("aria-valuenow", "0");
    expect(screen.getByRole("button", { name: "取消" })).toBeInTheDocument();

    await act(async () => {
      handlers.forEach((handler) =>
        handler({ ...downloadingStatus, downloadedBytes: 2_673_868 }),
      );
    });
    expect(screen.getByRole("progressbar", { name: "下载更新进度" })).toHaveAttribute(
      "aria-valuenow",
      "2673868",
    );
    expect(screen.getByText("50%")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(mocks.updaterCancelDownload).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("button", { name: "下载更新" })).toBeInTheDocument();

    await act(async () => {
      handlers.forEach((handler) => handler(readyStatus));
    });
    expect(screen.getByText("更新已就绪 v0.2.2")).toBeInTheDocument();
    const applyButton = screen.getByRole("button", { name: "立即重启并更新" });
    await user.click(applyButton);
    await waitFor(() => expect(mocks.updaterApplyAndRestart).toHaveBeenCalledTimes(1));
  });

  it("启动安静检查开关与镜像前缀持久化，拒绝非 https:// 镜像", async () => {
    const mocks = setupUpdaterMocks();
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} />);
    await waitFor(() => expect(mocks.getSettings).toHaveBeenCalled());
    await openDataTab(user);

    const autoCheck = screen.getByLabelText("启动时安静检查更新") as HTMLInputElement;
    expect(autoCheck.checked).toBe(false);
    await user.click(autoCheck);
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "updater.auto_check",
        "true",
      ),
    );
    expect(autoCheck.checked).toBe(true);

    const sourceSelect = screen.getByLabelText("更新源") as HTMLSelectElement;
    expect(sourceSelect.value).toBe("auto");
    await user.selectOptions(sourceSelect, "atomgit");
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "updater.source",
        JSON.stringify("atomgit"),
      ),
    );

    await user.click(screen.getByText("下载加速镜像（可选）"));
    const mirrorInput = screen.getByLabelText("下载加速镜像地址") as HTMLInputElement;
    await user.type(mirrorInput, "http://mirror.example/");
    await user.click(screen.getByRole("button", { name: "保存镜像" }));
    expect(await screen.findByText(/必须以 https:\/\/ 开头/)).toBeInTheDocument();
    expect(
      mocks.setSetting.mock.calls.some((call) => call[1] === "updater.mirror_prefix"),
    ).toBe(false);

    await user.clear(mirrorInput);
    await user.type(mirrorInput, "https://mirror.example/");
    await user.click(screen.getByRole("button", { name: "保存镜像" }));
    await waitFor(() =>
      expect(mocks.setSetting).toHaveBeenCalledWith(
        expect.any(String),
        "updater.mirror_prefix",
        JSON.stringify("https://mirror.example/"),
      ),
    );
    expect(await screen.findByText(/已保存镜像前缀/)).toBeInTheDocument();
  });

  it("开发态或程序目录不可写时就绪更新显示手动覆盖提示与打开发布页按钮", async () => {
    const blockedStatus = makeUpdaterStatus({
      ...availableStatus,
      phase: "ready",
      ready: true,
      downloadedBytes: 5_347_737,
      totalBytes: 5_347_737,
      devBuild: true,
      installDirWritable: false,
      canApply: false,
    });
    const mocks = setupUpdaterMocks({
      updaterGetStatus: vi.fn().mockResolvedValue(blockedStatus),
    });
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} />);
    await waitFor(() => expect(mocks.updaterGetStatus).toHaveBeenCalled());
    await openDataTab(user);

    expect(await screen.findByText(/开发态或工作区不干净/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "立即重启并更新" })).toBeNull();
    const openButton = screen.getByRole("button", { name: "打开发布页" });
    await user.click(openButton);
    expect(openSpy).toHaveBeenCalledWith(RELEASE_URL, "_blank", "noopener,noreferrer");
  });

  it("程序目录不可写与签名失败错误态都有清晰中文提示", async () => {
    const nonWritable = makeUpdaterStatus({
      ...availableStatus,
      installDirWritable: false,
      canApply: false,
    });
    const mocks = setupUpdaterMocks({
      updaterGetStatus: vi.fn().mockResolvedValue(nonWritable),
    });
    const user = userEvent.setup();
    const { unmount } = render(<SettingsDrawer open onClose={() => undefined} />);
    await waitFor(() => expect(mocks.updaterGetStatus).toHaveBeenCalled());
    await openDataTab(user);
    expect(await screen.findByText(/当前程序目录不可写/)).toBeInTheDocument();
    unmount();

    const failed = makeUpdaterStatus({
      phase: "error",
      available: false,
      message: "更新清单签名校验失败，已拒绝本次更新",
    });
    setupUpdaterMocks({
      updaterGetStatus: vi.fn().mockResolvedValue(failed),
    });
    render(<SettingsDrawer open onClose={() => undefined} />);
    await openDataTab(user);
    expect(await screen.findByText("更新清单签名校验失败，已拒绝本次更新")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "检查更新" })).toBeEnabled();
  });
});
