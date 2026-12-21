import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { SettingsDrawer } from "../windows/SettingsDrawer";
import { installApi, makeSettingsMap } from "./helpers";

function aiStatus(overrides: Record<string, unknown> = {}) {
  return {
    configured: false,
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-flash",
    maskedKey: "",
    mode: "local",
    policyVersion: 1,
    dailyAutoUsed: 0,
    dailyAutoLimit: 20,
    quietStart: "21:00",
    quietEnd: "08:30",
    autoScope: { history: false, ocrText: false, backgroundPrep: false },
    ...overrides,
  };
}

describe("WP-06 SettingsDrawer 服务商预设 / 获取模型列表 / 未保存表单测试连接", () => {
  it("OpenCode Go 预设填入 Base URL；获取模型列表渲染可点选下拉并填入模型名（仍可手输）；测试连接携带未保存表单值与 Key", async () => {
    const mocks = {
      getSettings: vi.fn().mockResolvedValue(
        makeSettingsMap({
          "ai.mode": "local",
          "schedule.rollover_hour": 4,
          "schedule.carry_over_enabled": true,
          "schedule.prep_enabled": false,
          "ocr.auto_enabled": true,
          "window.appearance": "system",
          "window.reduce_motion": "system",
        }),
      ),
      setSetting: vi.fn(),
      setAiMode: vi.fn(),
      getAiConfigStatus: vi.fn().mockResolvedValue(aiStatus()),
      saveAiConfig: vi.fn(),
      clearAiKey: vi.fn(),
      listAiModels: vi.fn().mockResolvedValue({
        models: ["opencode-go-1", "opencode-go-2"],
        endpoint: "https://opencode.ai/zen/go/v1/models",
        latencyMs: 31,
      }),
      verifyAiConnection: vi.fn().mockResolvedValue({
        ok: false,
        message: "模型服务鉴权失败（HTTP 401），请检查 API Key：invalid key",
        latencyMs: 23,
        statusCode: 401,
        model: "custom-model-free",
      }),
      listBackups: vi.fn().mockResolvedValue([]),
      getShortcutStatus: vi.fn().mockResolvedValue({
        accelerator: "Alt+Space",
        registered: true,
        error: null,
        hint: "",
      }),
    };
    installApi(mocks);
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} aiMode="local" />);
    await waitFor(() => expect(mocks.getAiConfigStatus).toHaveBeenCalled());
    expect(await screen.findByText(/凭据状态：未配置/)).toBeInTheDocument();

    // 纯本地且未配置 Key 时，两个主动探测按钮均禁用（不会无 Key 发请求）。
    expect(screen.getByRole("button", { name: "获取模型列表" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "测试连接" })).toBeDisabled();

    // 服务商预设下拉：DeepSeek 官方 / OpenCode Go / 自定义 OpenAI 兼容。
    const providerSelect = screen.getByLabelText("服务商") as HTMLSelectElement;
    expect(Array.from(providerSelect.options).map((option) => option.value)).toEqual([
      "deepseek",
      "opencode-go",
      "custom",
    ]);
    await user.selectOptions(providerSelect, "opencode-go");
    expect((screen.getByLabelText("Base URL") as HTMLInputElement).value).toBe(
      "https://opencode.ai/zen/go/v1",
    );
    await user.selectOptions(providerSelect, "deepseek");
    expect((screen.getByLabelText("Base URL") as HTMLInputElement).value).toBe(
      "https://api.deepseek.com",
    );
    await user.selectOptions(providerSelect, "opencode-go");

    // 仅输入设置页表单中的未保存 Key（无需先保存或切换模式）即可获取模型列表 / 测试连接。
    await user.type(screen.getByLabelText("API Key"), "sk-opencode-form-key-1234");
    expect(screen.getByRole("button", { name: "获取模型列表" })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "测试连接" })).not.toBeDisabled();

    await user.click(screen.getByRole("button", { name: "获取模型列表" }));
    await waitFor(() =>
      expect(mocks.listAiModels).toHaveBeenCalledWith(
        "https://opencode.ai/zen/go/v1",
        "sk-opencode-form-key-1234",
      ),
    );
    expect(
      await screen.findByText(
        /已获取 2 个模型（https:\/\/opencode\.ai\/zen\/go\/v1\/models · 31 ms）/,
      ),
    ).toBeInTheDocument();
    // 可点选下拉渲染模型选项，选中自动填入模型名。
    const modelSelect = (await screen.findByLabelText("可用模型")) as HTMLSelectElement;
    expect(Array.from(modelSelect.options).map((option) => option.value)).toEqual([
      "",
      "opencode-go-1",
      "opencode-go-2",
    ]);
    await user.selectOptions(modelSelect, "opencode-go-2");
    expect((screen.getByLabelText("模型名") as HTMLInputElement).value).toBe("opencode-go-2");
    // 仍支持自由手输模型名。
    await user.clear(screen.getByLabelText("模型名"));
    await user.type(screen.getByLabelText("模型名"), "custom-model-free");
    expect((screen.getByLabelText("模型名") as HTMLInputElement).value).toBe("custom-model-free");

    // 测试连接携带当前表单（含未保存）的 Base URL / 模型 / Key，显示耗时与上游脱敏错误详情。
    await user.click(screen.getByRole("button", { name: "测试连接" }));
    await waitFor(() =>
      expect(mocks.verifyAiConnection).toHaveBeenCalledWith(
        "https://opencode.ai/zen/go/v1",
        "custom-model-free",
        "sk-opencode-form-key-1234",
      ),
    );
    expect(
      await screen.findByText(
        /连接失败（23 ms · HTTP 401 · 模型 custom-model-free）：模型服务鉴权失败（HTTP 401），请检查 API Key：invalid key/,
      ),
    ).toBeInTheDocument();
    // 明文 Key 不回显到页面文本，也不写入设置。
    expect(document.body.textContent ?? "").not.toContain("sk-opencode-form-key-1234");
    expect(JSON.stringify(mocks.setSetting.mock.calls)).not.toContain("sk-opencode-form-key-1234");
  });

  it("获取模型列表失败时展示真实上游错误摘要并保留手输表单", async () => {
    const mocks = {
      getSettings: vi.fn().mockResolvedValue(makeSettingsMap({ "ai.mode": "ondemand" })),
      setSetting: vi.fn(),
      setAiMode: vi.fn(),
      getAiConfigStatus: vi.fn().mockResolvedValue(
        aiStatus({ configured: true, maskedKey: "sk-••••5678", mode: "ondemand" }),
      ),
      saveAiConfig: vi.fn(),
      clearAiKey: vi.fn(),
      listAiModels: vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error("模型服务鉴权失败（HTTP 401），请检查 API Key：invalid key"), {
            code: "AGENT_AUTH",
            currentVersion: null,
            details: { status: 401 },
          }),
        ),
      verifyAiConnection: vi.fn(),
      listBackups: vi.fn().mockResolvedValue([]),
      getShortcutStatus: vi.fn().mockResolvedValue({
        accelerator: "Alt+Space",
        registered: true,
        error: null,
        hint: "",
      }),
    };
    installApi(mocks);
    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={() => undefined} aiMode="ondemand" />);
    await waitFor(() => expect(mocks.getAiConfigStatus).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "获取模型列表" })).not.toBeDisabled(),
    );
    // 已配置的凭据库 Key 也可直接获取模型列表（只传 baseUrl，apiKey 走凭据库）。
    await user.click(screen.getByRole("button", { name: "获取模型列表" }));
    await waitFor(() =>
      expect(mocks.listAiModels).toHaveBeenCalledWith("https://api.deepseek.com", undefined),
    );
    const note = await screen.findByText(
      /获取模型列表失败：模型服务鉴权失败（HTTP 401），请检查 API Key：invalid key/,
    );
    expect(note).toBeInTheDocument();
    expect(screen.queryByLabelText("可用模型")).toBeNull();
    expect((screen.getByLabelText("模型名") as HTMLInputElement).value).toBe("deepseek-flash");
  });
});
