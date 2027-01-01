import { act, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import App, { resolveRoute } from "../App";
import { installApi, makeNote, makeParseResult, makeSettingsMap, makeTodayView } from "./helpers";

describe("App 窗口路由、设置与外观应用", () => {
  it("resolveRoute 支持 #main-dock / #quick-bar / #note/<id> 三类 hash 路由", () => {
    expect(resolveRoute("")).toEqual({ kind: "main-dock" });
    expect(resolveRoute("#main-dock")).toEqual({ kind: "main-dock" });
    expect(resolveRoute("#quick-bar")).toEqual({ kind: "quick-bar" });
    expect(resolveRoute("#note/abc-123")).toEqual({ kind: "note", noteId: "abc-123" });
  });

  it("加载设置后应用暗色与减少动效令牌；工作界面无内置助手与流光元素；hash 可切换到快捷框", async () => {
    window.location.hash = "#main-dock";
    const mocks = {
      getSettings: vi.fn().mockResolvedValue(
        makeSettingsMap({
          "window.appearance": "dark",
          "window.reduce_motion": "true",
        }),
      ),
      listNotes: vi.fn().mockResolvedValue([]),
      listItems: vi.fn().mockResolvedValue([]),
      todayView: vi.fn().mockResolvedValue(makeTodayView()),
      getDraft: vi.fn().mockResolvedValue(null),
      parseTime: vi.fn().mockResolvedValue(makeParseResult()),
      getNote: vi.fn().mockResolvedValue(makeNote()),
      listAttachments: vi.fn().mockResolvedValue([]),
    };
    installApi(mocks);
    render(<App />);
    await waitFor(() => expect(mocks.getSettings).toHaveBeenCalled());
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe("dark"));
    expect(document.documentElement.dataset.reduceMotion).toBe("true");
    expect(await screen.findByLabelText("快捷输入", {}, { timeout: 5000 })).toBeInTheDocument();
    expect(document.querySelector(".dock-foot-mode")).toBeNull();
    expect(document.querySelector(".orbit-rim")).toBeNull();
    expect(document.querySelector(".orbit-arc")).toBeNull();
    expect(document.querySelector('[data-testid="quickbar-star"]')).toBeNull();
    expect(screen.queryByRole("button", { name: /助手/ })).toBeNull();

    // hash 路由切换到快捷输入浮窗：同样没有内置助手与流光元素
    await act(async () => {
      window.location.hash = "#quick-bar";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(await screen.findByLabelText("快捷输入", {}, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.queryByTestId("quickbar-star")).toBeNull();
    expect(document.querySelector(".orbit-rim")).toBeNull();
    expect(document.querySelector(".orbit-arc")).toBeNull();

    // 切到独立便签窗口路由
    await act(async () => {
      window.location.hash = "#note/note-1";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(await screen.findByLabelText("便签正文", {}, { timeout: 5000 })).toHaveValue("周五 16:00 前请老王确认报价单，税率暂按 6%。");
    window.location.hash = "";
  });

  it("默认开启界面过渡动画，旧 system 值也按开启处理（不被系统减少动效覆盖）", async () => {
    window.location.hash = "#main-dock";
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;
    try {
      const mocks = {
        getSettings: vi.fn().mockResolvedValue(
          makeSettingsMap({ "window.reduce_motion": "system" }),
        ),
        listNotes: vi.fn().mockResolvedValue([]),
        listItems: vi.fn().mockResolvedValue([]),
        todayView: vi.fn().mockResolvedValue(makeTodayView()),
        getDraft: vi.fn().mockResolvedValue(null),
        parseTime: vi.fn().mockResolvedValue(makeParseResult()),
        getNote: vi.fn().mockResolvedValue(makeNote()),
        listAttachments: vi.fn().mockResolvedValue([]),
      };
      installApi(mocks);
      render(<App />);
      await waitFor(() => expect(mocks.getSettings).toHaveBeenCalled());
      await waitFor(() => expect(document.documentElement.dataset.reduceMotion).toBe("false"));
      window.location.hash = "";
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });
});
