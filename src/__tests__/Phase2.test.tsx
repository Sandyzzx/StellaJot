import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SearchPanel } from "../components/SearchPanel";
import { SettingsDrawer } from "../windows/SettingsDrawer";
import { formatBytes } from "../lib/format";
import type { SearchHit, SearchResponse } from "../ipc/types";
import { installApi, makeMemoryStatus, makeSearchResponse, makeSettingsMap } from "./helpers";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function settingsMocks(
  overrides: Record<string, unknown> = {},
): Record<string, ReturnType<typeof vi.fn>> {
  const mocks = {
    getSettings: vi.fn().mockResolvedValue(
      makeSettingsMap({
        "memory.enabled": false,
        "memory.model_id": "bge-small-zh-v1.5-int8",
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
      hint: "默认 Alt+Space",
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
      version: "0.1.2",
      baseVersion: "0.1.2",
      dirty: false,
      commit: "abcdef1",
      commitCount: 2,
      display: "v0.1.2 · abcdef1",
    }),
    ...overrides,
  };
  installApi(mocks);
  return mocks as unknown as Record<string, ReturnType<typeof vi.fn>>;
}

function memoryPack(overrides: Record<string, unknown> = {}) {
  return {
    id: "memory",
    name: "本地语义记忆（BGE-small-zh INT8）",
    description: "离线语义检索与相关记录回捞",
    installed: false,
    enabled: false,
    bundled: false,
    runtimeReady: true,
    modelReady: false,
    approxSizeLabel: "约 23 MB",
    installedBytes: 0,
    installDir: null,
    source: null,
    canRemove: false,
    ...overrides,
  };
}

describe("第二阶段验收：离线引擎统一管理本地语义记忆", () => {
  it("未安装态展示「未安装」状态与禁用开关，可按三源下载并自动启用", async () => {
    let pack = memoryPack();
    const packsDownload = vi.fn(async () => {
      pack = memoryPack({
        installed: true,
        enabled: true,
        modelReady: true,
        installedBytes: 25_000_000,
        installDir: "D:\\data\\memory-pack",
        source: "hf-mirror",
        canRemove: true,
      });
      return [pack];
    });
    const mocks = settingsMocks({
      packsGetStatus: vi.fn(async () => [pack]),
      packsDownload,
      getMemoryStatus: vi.fn(async () => makeMemoryStatus({ installed: pack.installed, enabled: pack.enabled })),
    });
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} />);
    await waitFor(() => expect(mocks.packsGetStatus).toHaveBeenCalled());
    await user.click(screen.getByRole("tab", { name: "高级" }));

    const section = await screen.findByRole("region", { name: "离线引擎管理" });
    expect(within(section).getByText("未安装")).toBeInTheDocument();
    expect(within(section).getByLabelText("启用 本地语义记忆（BGE-small-zh INT8）")).toBeDisabled();
    expect(packsDownload).not.toHaveBeenCalled();

    const sourceSelect = within(section).getByLabelText("本地语义记忆（BGE-small-zh INT8） 下载源") as HTMLSelectElement;
    expect(sourceSelect.value).toBe("mirror_site");
    await user.click(within(section).getByRole("button", { name: "下载 本地语义记忆（BGE-small-zh INT8）" }));
    await waitFor(() => expect(packsDownload).toHaveBeenCalledWith("memory", "mirror_site"));
    expect(await within(section).findByText("已启用")).toBeInTheDocument();
  });

  it("支持手动选目录导入模型，并在已安装态切换启用/停用与移除", async () => {
    let pack = memoryPack({
      installed: true,
      enabled: true,
      modelReady: true,
      installedBytes: 25_000_000,
      installDir: "D:\\data\\memory-pack",
      source: "hf-mirror",
      canRemove: true,
    });
    const packsSelectDir = vi.fn(async () => [pack]);
    const packsSetEnabled = vi.fn(async (_id: string, enabled: boolean) => {
      pack = { ...pack, enabled };
      return [pack];
    });
    const packsRemove = vi.fn(async () => {
      pack = memoryPack();
      return [pack];
    });
    const mocks = settingsMocks({
      packsGetStatus: vi.fn(async () => [pack]),
      packsSelectDir,
      packsSetEnabled,
      packsRemove,
      getMemoryStatus: vi.fn(async () => makeMemoryStatus({ installed: pack.installed, enabled: pack.enabled })),
    });
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} />);
    await waitFor(() => expect(mocks.packsGetStatus).toHaveBeenCalled());
    await user.click(screen.getByRole("tab", { name: "高级" }));

    const section = await screen.findByRole("region", { name: "离线引擎管理" });
    expect(section).toHaveTextContent(formatBytes(25_000_000));
    expect(within(section).getByText("已启用")).toBeInTheDocument();

    await user.click(within(section).getByRole("button", { name: "为 本地语义记忆（BGE-small-zh INT8） 选择本地目录" }));
    await waitFor(() => expect(packsSelectDir).toHaveBeenCalledWith("memory"));

    const toggle = within(section).getByLabelText("启用 本地语义记忆（BGE-small-zh INT8）") as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    await user.click(toggle);
    await waitFor(() => expect(packsSetEnabled).toHaveBeenCalledWith("memory", false));
    expect(await within(section).findByText("未启用")).toBeInTheDocument();

    await user.click(within(section).getByRole("button", { name: "移除 本地语义记忆（BGE-small-zh INT8）" }));
    await waitFor(() => expect(packsRemove).toHaveBeenCalledWith("memory"));
    expect(await within(section).findByText("未安装")).toBeInTheDocument();
  });
});

function hit(overrides: Partial<SearchHit>): SearchHit {
  return {
    sourceKind: "note",
    sourceId: "note-1",
    title: "周四把高铁票和酒店发票交给财务",
    snippet: "周四把高铁票和酒店发票交给财务",
    date: "2026-12-03",
    score: 2,
    sourceVersion: 1,
    exact: false,
    ...overrides,
  };
}

function hybridResponse(): SearchResponse {
  return makeSearchResponse({
    query: "出差报销",
    normalizedTerms: ["出差报销"],
    elapsedMs: 7,
    mode: "hybrid",
    hits: [
      hit({
        sourceKind: "note",
        sourceId: "note-exact",
        title: "HT-2026-089 合同",
        snippet: "合同编号 HT-2026-089 已寄给甲方",
        date: "2026-12-10",
        score: 0,
        exact: true,
        matchKind: "exact",
        semanticScore: 0.52,
      }),
      hit({
        sourceKind: "item",
        sourceId: "item-semantic",
        title: "提交差旅报销单并核对高铁票与酒店发票",
        snippet: "提交差旅报销单并核对高铁票与酒店发票",
        date: "2026-12-05",
        score: 3,
        matchKind: "semantic",
        semanticScore: 0.81,
      }),
      hit({
        sourceKind: "attachment",
        sourceId: "att-hybrid",
        title: "聊天截图",
        snippet: "财务：周四前把高铁票和酒店发票交过来报销",
        date: "2026-12-03",
        score: 1,
        matchKind: "hybrid",
        semanticScore: 0.76,
      }),
    ],
  });
}

describe("第二阶段验收：SearchPanel 混合检索展示", () => {
  it("较慢的旧搜索失败时保留最近一次的成功结果", async () => {
    let rejectOld!: (error: Error) => void;
    const older = new Promise<never>((_, reject) => { rejectOld = reject; });
    installApi({ search: vi.fn().mockReturnValueOnce(older).mockResolvedValue(hybridResponse()) });
    render(<SearchPanel />);
    const input = screen.getByLabelText("搜索便签、待办与截图文字");
    for (const value of ["出差", "出差报销"]) {
      fireEvent.change(input, { target: { value } });
      fireEvent.keyDown(input, { key: "Enter" });
    }
    expect(await screen.findByRole("status")).toHaveTextContent("3 条结果");
    await act(async () => rejectOld(new Error("过期请求")));
    expect(screen.queryByText(/过期请求/)).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("3 条结果");
  });

  it("展示混合检索模式、精确/语义/混合命中徽章与日期来源，点击语义结果回跳原文", async () => {
    const onOpenHit = vi.fn();
    const search = vi.fn(async () => hybridResponse());
    installApi({ search });
    const user = userEvent.setup();
    render(<SearchPanel onOpenHit={onOpenHit} />);
    const input = screen.getByLabelText("搜索便签、待办与截图文字") as HTMLInputElement;
    expect(input.placeholder).toBe("输入关键词或大意");

    await user.type(input, "出差报销");
    await user.click(screen.getByRole("button", { name: "搜索" }));
    await waitFor(() => expect(search).toHaveBeenCalledTimes(1));
    expect(search).toHaveBeenCalledWith({
      text: "出差报销",
      sourceKinds: null,
      dateFrom: null,
      dateTo: null,
      limit: 30,
    });

    const summary = await screen.findByRole("status");
    expect(summary).toHaveTextContent("混合检索");
    expect(summary).toHaveTextContent("3 条结果");
    expect(summary).toHaveTextContent("耗时 7 ms");

    expect(screen.getByText("精确")).toHaveClass("exact-badge");
    expect(screen.getByText("语义")).toHaveClass("match-semantic");
    expect(screen.getByText("混合")).toHaveClass("match-hybrid");
    expect(screen.getByText("2026-12-10")).toBeInTheDocument();
    expect(screen.getByText("来源类型 待办")).toBeInTheDocument();
    expect(screen.getByText("语义相似度 0.81")).toBeInTheDocument();

    const semanticButton = screen.getByRole("button", {
      name: /提交差旅报销单并核对高铁票与酒店发票/,
    });
    await user.click(semanticButton);
    expect(onOpenHit).toHaveBeenCalledTimes(1);
    expect(onOpenHit.mock.calls[0]?.[0]).toMatchObject({
      sourceKind: "item",
      sourceId: "item-semantic",
      matchKind: "semantic",
    });
  });

  it("来源与日期筛选条件随查询传递，关键词检索模式与无命中提示明确", async () => {
    const search = vi.fn(async () =>
      makeSearchResponse({
        query: "火星移民",
        normalizedTerms: ["火星移民"],
        elapsedMs: 2,
        mode: "lexical",
        hits: [],
      }),
    );
    installApi({ search });
    const user = userEvent.setup();
    render(<SearchPanel />);
    await user.click(screen.getByRole("button", { name: "待办" }));
    fireEvent.change(screen.getByLabelText("起始日期"), { target: { value: "2026-12-01" } });
    fireEvent.change(screen.getByLabelText("结束日期"), { target: { value: "2026-12-31" } });
    await user.type(screen.getByLabelText("搜索便签、待办与截图文字"), "火星移民");
    await user.click(screen.getByRole("button", { name: "搜索" }));
    await waitFor(() => expect(search).toHaveBeenCalledTimes(1));
    expect(search).toHaveBeenCalledWith({
      text: "火星移民",
      sourceKinds: ["item"],
      dateFrom: "2026-12-01",
      dateTo: "2026-12-31",
      limit: 30,
    });

    const summary = await screen.findByRole("status");
    expect(summary).toHaveTextContent("关键词检索");
    expect(summary).toHaveTextContent("0 条结果");
    expect(screen.getByText(/没有找到匹配的记录/)).toHaveTextContent("不会编造");
    expect(screen.queryByRole("listitem")).toBeNull();
  });
});
