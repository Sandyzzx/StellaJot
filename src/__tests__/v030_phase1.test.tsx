import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LongNoteBody } from "../components/LongNoteBody";
import { MonthCalendarPopover } from "../components/MonthCalendarPopover";
import { resetRuntime, setRuntimeApi } from "../ipc/client";
import {
  autoConvertChecklistShorthand,
  checklistStats,
  convertAllNonEmptyToChecklist,
  convertSelectionToChecklist,
  insertSmartNewline,
  toggleChecklistLine,
  toggleSelectionChecklist,
  tokenizeUrls,
} from "../lib/checklist";
import { SettingsDrawer } from "../windows/SettingsDrawer";

afterEach(() => {
  vi.restoreAllMocks();
  resetRuntime();
});

describe("v0.3.0 §4.3 清单与 §4.4 网址解析", () => {
  it("按精确行号切换清单项，不因重复文本错位；批量转换跳过已有前缀", () => {
    const raw = "- [ ] 买牛奶\n- [ ] 买牛奶\n普通说明";
    const res = toggleChecklistLine(raw, 1);
    expect(res.changed).toBe(true);
    expect(res.nextText).toBe("- [ ] 买牛奶\n- [x] 买牛奶\n普通说明");
    expect(checklistStats(res.nextText)).toEqual({ total: 2, done: 1 });

    const conv = convertSelectionToChecklist("- [ ] 已有项\n新条目", 0, 11);
    expect(conv.nextText).toBe("- [ ] 已有项\n- [ ] 新条目");

    // 双向切换：先全部加上前缀，再按一次全部去掉还原为普通文本
    const toggledAdd = toggleSelectionChecklist("第一行\n第二行", 0, 7);
    expect(toggledAdd.mode).toBe("added");
    expect(toggledAdd.nextText).toBe("- [ ] 第一行\n- [ ] 第二行");
    const toggledRemove = toggleSelectionChecklist(
      toggledAdd.nextText,
      toggledAdd.nextStart,
      toggledAdd.nextEnd,
    );
    expect(toggledRemove.mode).toBe("removed");
    expect(toggledRemove.nextText).toBe("第一行\n第二行");

    // 整卡批量转清单：跳过空行
    const all = convertAllNonEmptyToChecklist("买菜\n\n拿快递");
    expect(all.changed).toBe(true);
    expect(all.nextText).toBe("- [ ] 买菜\n\n- [ ] 拿快递");

    // 自然输入触发：行首 [] + 空格 / 【】 + 空格 自动规范为 `- [ ] `，退格不触发
    expect(autoConvertChecklistShorthand("[]", "[] ", 3)).toEqual({
      nextValue: "- [ ] ",
      caret: 6,
    });
    expect(autoConvertChecklistShorthand("【】", "【】 ", 3)).toEqual({
      nextValue: "- [ ] ",
      caret: 6,
    });
    expect(autoConvertChecklistShorthand("- [ ] ", "- [ ]", 5)).toBeNull();
  });

  it("遵循全局换行键：非空清单行续出空项，空清单行移除标记退出", () => {
    const ta = document.createElement("textarea");
    ta.value = "- [ ] 第一项";
    ta.selectionStart = ta.value.length;
    ta.selectionEnd = ta.value.length;
    const cont = insertSmartNewline(ta, ta.value);
    expect(cont.nextValue).toBe("- [ ] 第一项\n- [ ] ");

    ta.value = "- [ ] 第一项\n- [ ] ";
    ta.selectionStart = ta.value.length;
    ta.selectionEnd = ta.value.length;
    const exit = insertSmartNewline(ta, ta.value);
    expect(exit.nextValue).toBe("- [ ] 第一项\n");
  });

  it("网址识别剥离句末中文标点并保留平衡括号", () => {
    const segs = tokenizeUrls("查看 https://example.com/a(1)。以及 http://localhost:3000/test，结束", 0);
    const urls = segs.filter((s) => s.type === "url").map((s) => s.url);
    expect(urls).toEqual(["https://example.com/a(1)", "http://localhost:3000/test"]);
  });

  it("LongNoteBody：普通卡片支持直接勾选与 Ctrl+单击/键盘打开网址，只读与私密模式禁用", async () => {
    const onToggle = vi.fn();
    const onOpenUrl = vi.fn();
    const user = userEvent.setup();
    const text = "- [ ] 看文档 https://example.com/guide。\n- [x] 已完成项";

    const { rerender } = render(
      <LongNoteBody
        text={text}
        interactiveChecklist
        onToggleChecklistLine={onToggle}
        allowUrls
        onOpenUrl={onOpenUrl}
      />,
    );

    const boxes = screen.getAllByRole("checkbox");
    expect(boxes).toHaveLength(2);
    await user.click(boxes[0]!);
    expect(onToggle).toHaveBeenCalledWith(0);

    const link = screen.getByRole("link", { name: /打开链接 https:\/\/example\.com\/guide/ });
    // 普通单击不直接打开浏览器
    fireEvent.click(link);
    expect(onOpenUrl).not.toHaveBeenCalled();
    // Ctrl + 单击打开
    fireEvent.click(link, { ctrlKey: true });
    expect(onOpenUrl).toHaveBeenCalledWith("https://example.com/guide");
    // 键盘 Enter 打开
    fireEvent.keyDown(link, { key: "Enter" });
    expect(onOpenUrl).toHaveBeenCalledTimes(2);
    // 右键弹出自定义链接菜单（屏蔽 WebView2 原生「新窗口打开/共享 tauri.localhost」），点击「在浏览器中打开」走安全回调
    fireEvent.contextMenu(link, { clientX: 80, clientY: 120 });
    const linkMenu = screen.getByRole("menu", { name: "链接操作" });
    expect(within(linkMenu).getByRole("menuitem", { name: "复制链接" })).toBeInTheDocument();
    await user.click(within(linkMenu).getByRole("menuitem", { name: "在浏览器中打开" }));
    expect(onOpenUrl).toHaveBeenCalledTimes(3);
    expect(onOpenUrl).toHaveBeenLastCalledWith("https://example.com/guide");
    // 鼠标中键直接打开
    fireEvent.mouseUp(link, { button: 1 });
    const auxEvent = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
    link.dispatchEvent(auxEvent);
    expect(onOpenUrl).toHaveBeenCalledTimes(4);

    // 私密/只读态：无链接角色，复选框禁用
    rerender(<LongNoteBody text={text} interactiveChecklist={false} allowUrls={false} />);
    expect(screen.queryByRole("link")).toBeNull();
    for (const box of screen.getAllByRole("checkbox")) {
      expect(box).toBeDisabled();
    }
  });
});

describe("v0.3.0 §4.2 月历弹层与打点", () => {
  it("展示有记录/未完成待办打点、支持键盘切换月份、失败可重试", async () => {
    const listMarkedDays = vi
      .fn()
      .mockRejectedValueOnce(new Error("临时读取失败"))
      .mockResolvedValue([
        { day: "2026-12-10", hasContent: true, hasOpenTodo: false },
        { day: "2026-12-25", hasContent: true, hasOpenTodo: true },
      ]);
    setRuntimeApi({ listMarkedDays });
    const onSelectDay = vi.fn();
    const onClose = vi.fn();
    const user = userEvent.setup();

    render(
      <MonthCalendarPopover
        open
        selectedDay="2026-12-25"
        today="2026-12-25"
        refreshToken={0}
        onSelectDay={onSelectDay}
        onClose={onClose}
      />,
    );

    expect(await screen.findByText(/读取月历标记失败/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /2026-12-25.*有未完成待办/ })).toBeInTheDocument(),
    );
    expect(screen.getByRole("button", { name: /2026-12-10.*有记录/ })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /2026-12-10/ }));
    expect(onSelectDay).toHaveBeenCalledWith("2026-12-10");
    expect(onClose).toHaveBeenCalled();
  });
});

describe("v0.3.0 §4.1 设置页热键录制与后端暂停守卫", () => {
  it("进入录制通知后端暂停热键，拒绝 Shift+字母，接受 Ctrl+Alt+N 并持久化", async () => {
    const setShortcutRecording = vi.fn().mockResolvedValue(true);
    const setQuickBarShortcut = vi.fn().mockResolvedValue({
      accelerator: "Ctrl+Alt+N",
      registered: true,
      error: null,
      hint: "当前使用 Ctrl+Alt+N 唤起快捷浮窗",
    });

    setRuntimeApi({
      getSettings: vi.fn().mockResolvedValue([]),
      getLegacyCredentialStatus: vi.fn().mockResolvedValue({
        service: "s",
        account: "a",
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
        installed: false,
        enabled: false,
        indexing: false,
        ocrBusy: false,
        indexed: 0,
        total: 0,
        pending: 0,
        packSource: "none",
        modelName: "",
        diskBytes: 0,
        lastError: null,
      }),
      getMcpStatus: vi.fn().mockResolvedValue({
        enabled: false,
        readEnabled: false,
        writeEnabled: false,
        consentAckedAt: null,
        pendingWriteCount: 0,
        clients: [],
      }),
      listBackups: vi.fn().mockResolvedValue([]),
      dataLocation: vi.fn().mockResolvedValue("C:\\Demo\\data"),
      setShortcutRecording,
      setQuickBarShortcut,
    });

    const user = userEvent.setup();
    render(<SettingsDrawer open onClose={vi.fn()} />);
    await screen.findByText("Alt+Space");

    await user.click(screen.getByRole("button", { name: "修改" }));
    expect(setShortcutRecording).toHaveBeenCalledWith(true);
    const recorder = await screen.findByRole("region", { name: "录制新热键" });
    expect(within(recorder).getByRole("button", { name: "Ctrl+Alt+N" })).toBeInTheDocument();

    // Shift+A 被拒绝
    fireEvent.keyDown(window, { key: "a", shiftKey: true });
    expect(await screen.findByText(/必须至少包含 Ctrl 或 Alt/)).toBeInTheDocument();
    expect(setQuickBarShortcut).not.toHaveBeenCalled();

    // Ctrl+Alt+N 提交并退出录制
    fireEvent.keyDown(window, { key: "n", ctrlKey: true, altKey: true });
    await waitFor(() =>
      expect(setQuickBarShortcut).toHaveBeenCalledWith(expect.any(String), "Ctrl+Alt+N"),
    );
    await waitFor(() => expect(setShortcutRecording).toHaveBeenCalledWith(false));
    expect(await screen.findByText("Ctrl+Alt+N")).toBeInTheDocument();
  });
});
