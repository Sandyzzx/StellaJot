import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SearchPanel } from "../components/SearchPanel";
import { SettingsDrawer } from "../windows/SettingsDrawer";
import { formatBytes } from "../lib/format";
import type { MemoryStatus, SearchHit, SearchResponse } from "../ipc/types";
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
    getLegacyCredentialStatus: vi.fn().mockResolvedValue({
      service: "com.stellajot.desktop",
      account: "ai.api_key",
      hasKeyringSecret: false,
      hasSettingsResidue: false,
      present: false,
      keyringError: null,
    }),
    ...overrides,
  };
  installApi(mocks);
  return mocks as unknown as Record<string, ReturnType<typeof vi.fn>>;
}

function installedStatus(overrides: Partial<MemoryStatus> = {}): MemoryStatus {
  return makeMemoryStatus({
    installed: true,
    enabled: true,
    packBytes: 25_000_000,
    packSource: "hf-mirror",
    installedAt: 1_795_000_000_000,
    indexed: 12,
    total: 20,
    pending: 8,
    indexing: true,
    loaded: true,
    state: "indexing",
    ...overrides,
  });
}

describe("第二阶段验收：本地记忆增强设置", () => {
  it("未安装态展示隐私说明、镜像下载与离线导入入口，仅用户主动操作才触发", async () => {
    const status = makeMemoryStatus({ installed: false });
    const downloadMemoryPack = vi.fn(async () => installedStatus());
    const mocks = settingsMocks({
      getMemoryStatus: vi.fn(async () => status),
      downloadMemoryPack,
    });
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} />);
    await waitFor(() => expect(mocks.getMemoryStatus).toHaveBeenCalled());
    await user.click(screen.getByRole("tab", { name: "高级" }));
    await user.click(screen.getByRole("button", { name: "管理本地记忆" }));

    const section = await screen.findByRole("region", { name: "本地记忆增强" });
    expect(section).toHaveTextContent(
      "让星便签理解记录之间的关联，换一种说法也能找回原文。全程在本机运行，便签内容不会上传。",
    );
    expect(section).toHaveTextContent("model_quantized.onnx");
    expect(section).toHaveTextContent("vocab.txt");
    expect(downloadMemoryPack).not.toHaveBeenCalled();

    const mirrorSelect = within(section).getByLabelText("模型下载镜像") as HTMLSelectElement;
    expect(mirrorSelect.value).toBe("hf-mirror");
    expect(within(section).getByRole("option", { name: "国内镜像 hf-mirror" })).toBeInTheDocument();
    expect(within(section).getByRole("option", { name: "HuggingFace 官方" })).toBeInTheDocument();

    await user.click(within(section).getByRole("button", { name: "下载并启用（约 24 MB）" }));
    await waitFor(() => expect(downloadMemoryPack).toHaveBeenCalledWith("hf-mirror"));
    expect(await within(section).findByLabelText("启用语义检索")).toBeInTheDocument();
    expect(section).toHaveTextContent("已下载并启用本地记忆增强包");
  });

  it("未安装态可选择 HuggingFace 官方镜像，并离线导入模型目录", async () => {
    const status = makeMemoryStatus({ installed: false });
    const downloadMemoryPack = vi.fn(async () => installedStatus());
    const importMemoryPack = vi.fn(async () => installedStatus({ packSource: "import:D:\\models\\bge" }));
    const mocks = settingsMocks({
      getMemoryStatus: vi.fn(async () => status),
      downloadMemoryPack,
      importMemoryPack,
    });
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} />);
    await waitFor(() => expect(mocks.getMemoryStatus).toHaveBeenCalled());
    await user.click(screen.getByRole("tab", { name: "高级" }));
    await user.click(screen.getByRole("button", { name: "管理本地记忆" }));
    const section = await screen.findByRole("region", { name: "本地记忆增强" });

    await user.selectOptions(within(section).getByLabelText("模型下载镜像"), "huggingface");
    await user.click(within(section).getByRole("button", { name: "下载并启用（约 24 MB）" }));
    await waitFor(() => expect(downloadMemoryPack).toHaveBeenCalledWith("huggingface"));

    // 重新渲染未安装态验证离线导入路径
    cleanup();
    installApi({
      ...mocks,
      getMemoryStatus: vi.fn(async () => status),
      importMemoryPack,
    });
    render(<SettingsDrawer open onClose={() => undefined} />);
    await user.click(screen.getByRole("tab", { name: "高级" }));
    await user.click(screen.getByRole("button", { name: "管理本地记忆" }));
    const importSection = await screen.findByRole("region", { name: "本地记忆增强" });
    const importButton = within(importSection).getByRole("button", { name: "导入并启用" });
    expect(importButton).toBeDisabled();
    fireEvent.change(within(importSection).getByLabelText("离线导入模型目录"), {
      target: { value: "D:\\models\\bge" },
    });
    await waitFor(() => expect(importButton).not.toBeDisabled());
    await user.click(importButton);
    await waitFor(() => expect(importMemoryPack).toHaveBeenCalledWith("D:\\models\\bge"));
    expect(await within(importSection).findByText(/已离线导入并启用/)).toBeInTheDocument();
  });

  it("已安装态展示模型信息、磁盘占用与索引进度，支持开关、重建、释放内存与卸载", async () => {
    let status = installedStatus();
    const getMemoryStatus = vi.fn(async () => status);
    const setMemoryEnabled = vi.fn(async (_op: string, enabled: boolean) => {
      status = { ...status, enabled, state: enabled ? "pending" : "disabled" };
      return status;
    });
    const rebuildMemoryIndex = vi.fn(async () => {
      status = { ...status, indexed: 0, pending: status.total, indexing: true, state: "indexing" };
      return status;
    });
    const unloadMemoryModel = vi.fn(async () => {
      status = { ...status, loaded: false };
      return true;
    });
    const uninstallMemoryPack = vi.fn(async () => {
      status = makeMemoryStatus({ installed: false, enabled: false, state: "unavailable" });
      return status;
    });
    const mocks = settingsMocks({
      getMemoryStatus,
      setMemoryEnabled,
      rebuildMemoryIndex,
      unloadMemoryModel,
      uninstallMemoryPack,
    });
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} />);
    await waitFor(() => expect(mocks.getMemoryStatus).toHaveBeenCalled());
    await user.click(screen.getByRole("tab", { name: "高级" }));
    await user.click(screen.getByRole("button", { name: "管理本地记忆" }));

    const section = await screen.findByRole("region", { name: "本地记忆增强" });
    expect(section).toHaveTextContent("BGE-small-zh-v1.5 INT8");
    expect(section).toHaveTextContent("bge-small-zh-v1.5-int8");
    expect(section).toHaveTextContent("512 维");
    expect(section).toHaveTextContent(formatBytes(25_000_000));
    expect(section).toHaveTextContent("已索引 12 / 20 条");
    expect(section).toHaveTextContent("待索引 8 条");
    expect(section).toHaveTextContent("正在建立索引");
    expect(section).toHaveTextContent("已加载");
    expect(section).toHaveTextContent("hf-mirror");
    expect(section).toHaveTextContent("不会删除任何便签、附件或基础检索索引");

    const toggle = within(section).getByLabelText("启用语义检索") as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    await user.click(toggle);
    await waitFor(() =>
      expect(setMemoryEnabled).toHaveBeenCalledWith(expect.any(String), false),
    );
    expect(await within(section).findByText(/已关闭语义检索/)).toBeInTheDocument();

    await user.click(within(section).getByRole("button", { name: "重建向量索引" }));
    await waitFor(() => expect(rebuildMemoryIndex).toHaveBeenCalledTimes(1));
    expect(await within(section).findByText(/已清空并重建本地向量索引/)).toBeInTheDocument();

    await user.click(within(section).getByRole("button", { name: "释放模型内存" }));
    await waitFor(() => expect(unloadMemoryModel).toHaveBeenCalledTimes(1));
    expect(await within(section).findByText("已释放本地记忆模型内存。")).toBeInTheDocument();
    expect(section).toHaveTextContent("未加载");

    await user.click(within(section).getByRole("button", { name: "卸载增强包" }));
    await waitFor(() =>
      expect(uninstallMemoryPack).toHaveBeenCalledWith(expect.any(String)),
    );
    expect(await within(section).findByText(/已卸载本地记忆增强包/)).toBeInTheDocument();
    expect(await within(section).findByRole("button", { name: "下载并启用（约 24 MB）" })).toBeInTheDocument();
    expect(within(section).getByText(/全程在本机运行，便签内容不会上传/)).toBeInTheDocument();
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
