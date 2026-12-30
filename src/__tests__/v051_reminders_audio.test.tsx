import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AudioPlayPill } from "../components/AudioPlayPill";
import { ComposerAttachments } from "../components/ComposerAttachments";
import { ReminderPicker, type ReminderPickerValue } from "../components/ReminderPicker";
import { RemindersCenter } from "../components/RemindersCenter";
import { ReminderWindow } from "../components/ReminderWindow";
import type { ReminderView } from "../ipc/types";
import { parseChineseNlpReminder } from "../lib/nlpReminder";
import { buildSmartQuickPresets, buildSnoozePresets } from "../lib/reminders";
import { formatRepeatSummary } from "../lib/repeat";
import { installApi, makeAttachment, makeItem } from "./helpers";

describe("v0.5.1 中文自然语言提醒解析与动态快捷/推迟预设", () => {
  const fixedNow = new Date(2026, 11, 29, 10, 0, 0).getTime(); // 2026-12-29 10:00 周二

  it("解析相对时间、日期时刻、重复规则与强提醒标记", () => {
    const rel = parseChineseNlpReminder("半小时后 回老王电话", fixedNow);
    expect(rel).not.toBeNull();
    expect(rel!.cleanTitle).toBe("回老王电话");
    expect(rel!.remindAt).toBe(fixedNow + 30 * 60_000);

    const tomorrow = parseChineseNlpReminder("明早9点 交报销单", fixedNow);
    expect(tomorrow).not.toBeNull();
    expect(tomorrow!.cleanTitle).toBe("交报销单");
    expect(tomorrow!.planDay).toBe("2026-12-30");
    expect(new Date(tomorrow!.remindAt).getHours()).toBe(9);

    const afternoon = parseChineseNlpReminder("明天下午3点半 开产品评审 重要", fixedNow);
    expect(afternoon).not.toBeNull();
    expect(afternoon!.cleanTitle).toBe("开产品评审");
    expect(afternoon!.urgent).toBe(true);
    expect(new Date(afternoon!.remindAt).getHours()).toBe(15);
    expect(new Date(afternoon!.remindAt).getMinutes()).toBe(30);

    const every3d = parseChineseNlpReminder("每3天9点 浇花", fixedNow);
    expect(every3d).not.toBeNull();
    expect(every3d!.cleanTitle).toBe("浇花");
    expect(every3d!.repeatRule?.freq).toBe("daily");
    expect(every3d!.repeatRule?.interval).toBe(3);

    const weekly = parseChineseNlpReminder("每周五17点 发周报", fixedNow);
    expect(weekly).not.toBeNull();
    expect(weekly!.repeatRule?.freq).toBe("weekly");
    expect(weekly!.repeatRule?.byWeekday).toEqual([5]);

    const plain = parseChineseNlpReminder("买牛奶和面包", fixedNow);
    expect(plain).toBeNull();
  });

  it("动态 4 格快捷预设和推迟预设始终返回未来时刻", () => {
    const smart = buildSmartQuickPresets(fixedNow);
    expect(smart).toHaveLength(4);
    for (const s of smart) {
      expect(s.at).toBeGreaterThan(fixedNow);
    }
    const snoozes = buildSnoozePresets(fixedNow);
    expect(snoozes.map((p) => p.minutes)).toContain(10);
    expect(snoozes.map((p) => p.minutes)).toContain(30);
    expect(snoozes.map((p) => p.minutes)).toContain(60);
    expect(snoozes.some((p) => p.label.includes("今晚"))).toBe(true);
    expect(snoozes.some((p) => p.label.includes("明早"))).toBe(true);
  });

  it("formatRepeatSummary 支持自定义间隔与按完成日顺延", () => {
    expect(
      formatRepeatSummary({
        freq: "daily",
        interval: 3,
        basis: "completion",
        localTime: "09:00",
        tz: "Asia/Shanghai",
      }),
    ).toBe("每 3 天 09:00（按完成日）");
  });
});

describe("v0.5.1 统一语音播放条 AudioPlayPill", () => {
  it("展示播放按钮与时长，点击播放不冒泡且可切换暂停", async () => {
    const parentClick = vi.fn();
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
      fireEvent(this, new Event("play"));
      return Promise.resolve();
    });
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
      fireEvent(this, new Event("pause"));
    });

    const user = userEvent.setup();
    render(
      <div onClick={parentClick}>
        <AudioPlayPill src="data:audio/wav;base64,UklGRg==" durationMs={12_000} label="语音备忘" />
      </div>,
    );

    expect(screen.getByText("00:12")).toBeInTheDocument();
    const playBtn = screen.getByRole("button", { name: "播放 语音备忘" });
    await user.click(playBtn);
    expect(parentClick).not.toHaveBeenCalled();
    expect(playSpy).toHaveBeenCalledTimes(1);

    const pauseBtn = screen.getByRole("button", { name: "暂停 语音备忘" });
    await user.click(pauseBtn);
    expect(pauseSpy).toHaveBeenCalled();

    playSpy.mockRestore();
    pauseSpy.mockRestore();
  });
});

describe("v0.5.1 ReminderPicker 升级：动态快捷、强提醒与重复间隔/基准", () => {
  it("支持动态快捷提醒、切换强提醒与设置每 N 天按完成日重复", () => {
    const now = new Date(2026, 11, 29, 10, 0, 0).getTime();
    const remindAt = new Date(2026, 11, 29, 18, 0, 0).getTime();
    const calls: ReminderPickerValue[] = [];
    const { rerender } = render(
      <ReminderPicker
        planDay="2026-12-29"
        dueAt={null}
        remindAt={remindAt}
        remindOffsetMin={null}
        repeatRule={null}
        urgent={false}
        allowRepeat
        nowMs={now}
        onChange={(v) => { calls.push(v); }}
      />,
    );

    // 勾选重要
    fireEvent.click(screen.getByLabelText("重要"));
    expect(calls[0]?.urgent).toBe(true);

    // 开启「每天」重复并改为每 3 天 + 按完成日
    fireEvent.click(screen.getByRole("button", { name: "每天" }));
    const dailyRule = calls[1]!.repeatRule!;
    rerender(
      <ReminderPicker
        planDay="2026-12-29"
        dueAt={null}
        remindAt={remindAt}
        remindOffsetMin={null}
        repeatRule={dailyRule}
        urgent
        allowRepeat
        nowMs={now}
        onChange={(v) => { calls.push(v); }}
      />,
    );
    fireEvent.change(screen.getByLabelText("重复间隔"), { target: { value: "3" } });
    expect(calls[2]?.repeatRule?.interval).toBe(3);

    rerender(
      <ReminderPicker
        planDay="2026-12-29"
        dueAt={null}
        remindAt={remindAt}
        remindOffsetMin={null}
        repeatRule={{ ...dailyRule, interval: 3 }}
        urgent
        allowRepeat
        nowMs={now}
        onChange={(v) => { calls.push(v); }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "按完成日" }));
    expect(calls[3]?.repeatRule?.basis).toBe("completion");
  });
});

describe("v0.5.1 ReminderWindow 强提醒常驻与多档推迟", () => {
  it("强提醒不自动收起，且支持展开多档推迟菜单选择 30 分钟后", async () => {
    const remindAt = new Date(2026, 11, 29, 10, 0, 0).getTime();
    const urgentItem = makeItem({
      id: "item-urgent",
      title: "季度汇报会议",
      remindAt,
      urgent: true,
      version: 2,
    });
    const view: ReminderView = {
      key: `item-urgent:${remindAt}`,
      item: urgentItem,
      remindAt,
      overdueMs: 0,
      missed: false,
      state: "displayed",
      displayCount: 1,
      displayedAt: remindAt,
    };
    const mocks = installApi({
      reminderPending: vi.fn().mockResolvedValue([view]),
      reminderActive: vi.fn().mockResolvedValue([]),
      reminderAckDisplay: vi.fn().mockResolvedValue([view]),
      reminderHide: vi.fn().mockResolvedValue(undefined),
      reminderResolve: vi.fn().mockResolvedValue(true),
      snoozeReminder: vi.fn().mockResolvedValue({ ...urgentItem, version: 3 }),
      playReminderSound: vi.fn().mockResolvedValue(true),
    });

    const user = userEvent.setup();
    render(<ReminderWindow stayMs={80} />);
    expect(await screen.findByText("季度汇报会议")).toBeInTheDocument();
    expect(screen.getByText("重要")).toBeInTheDocument();

    // 超过 stayMs（80ms）后，强提醒弹窗绝不自动隐藏
    await act(async () => {
      await new Promise((r) => setTimeout(r, 150));
    });
    expect(mocks.reminderHide).not.toHaveBeenCalled();

    // 打开多档推迟菜单并点击「30 分钟后」
    await user.click(screen.getByRole("button", { name: "更多推迟选项" }));
    await user.click(screen.getByRole("menuitem", { name: "30 分钟后" }));
    await waitFor(() =>
      expect(mocks.snoozeReminder).toHaveBeenCalledWith(expect.any(String), "item-urgent", 2, 30),
    );
  });
});

describe("v0.5.1 RemindersCenter 新版提醒中心", () => {
  it("支持自然语言快速新建提醒、更远计划折叠展示与重复筛选", async () => {
    const onCreateReminder = vi.fn().mockResolvedValue(undefined);
    const today = "2026-12-29";
    const farItem = makeItem({
      id: "item-far",
      title: "年后续签租房合同",
      planDay: "2027-01-20",
      remindAt: new Date(2027, 0, 20, 10, 0, 0).getTime(),
    });
    const repeatItem = makeItem({
      id: "item-rep",
      title: "每周五发周报",
      planDay: "2027-01-01",
      remindAt: new Date(2027, 0, 1, 17, 0, 0).getTime(),
      repeatRule: { freq: "weekly", interval: 1, byWeekday: [5], localTime: "17:00", tz: "Asia/Shanghai" },
    });

    const user = userEvent.setup();
    render(
      <RemindersCenter
        today={today}
        items={[farItem, repeatItem]}
        unhandledReminders={[]}
        loading={false}
        busyKeys={new Set()}
        onCreateReminder={onCreateReminder}
        onCompleteItem={vi.fn().mockResolvedValue(undefined)}
        onReopenItem={vi.fn().mockResolvedValue(undefined)}
        onSnoozeItem={vi.fn().mockResolvedValue(undefined)}
        onUpdateReminder={vi.fn().mockResolvedValue(undefined)}
        onSkipRecurring={vi.fn().mockResolvedValue(undefined)}
        onDismissUnhandled={vi.fn().mockResolvedValue(undefined)}
        onJumpToDay={vi.fn()}
        onOpenSource={vi.fn()}
      />,
    );

    // 7 天后的提醒收拢在「更远计划」里，不再消失
    expect(screen.getByText("更远计划")).toBeInTheDocument();

    // 极速自然语言新建提醒
    const input = screen.getByLabelText("快速新建提醒");
    await user.type(input, "明早9点 交报销单");
    expect(screen.getByRole("status", { name: "自然语言时间识别" })).toHaveTextContent("09:00");
    await user.click(screen.getByRole("button", { name: "提交新提醒" }));
    await waitFor(() => expect(onCreateReminder).toHaveBeenCalledTimes(1));
    expect(onCreateReminder.mock.calls[0]?.[0]).toMatchObject({
      kind: "todo",
      title: "交报销单",
    });
    expect(onCreateReminder.mock.calls[0]?.[0]?.remindAt).toBeTruthy();
  });

  it("提醒卡片「⋯」更多菜单支持标记重要、跳至所属日期、停止重复与删除", async () => {
    const onToggleUrgent = vi.fn().mockResolvedValue(undefined);
    const onStopRepeat = vi.fn().mockResolvedValue(undefined);
    const onDeleteItem = vi.fn().mockResolvedValue(undefined);
    const onJumpToDay = vi.fn();
    const today = "2026-12-29";
    const singleItem = makeItem({
      id: "item-single",
      title: "提交季度总结",
      planDay: today,
      remindAt: new Date(2026, 11, 29, 18, 0, 0).getTime(),
      urgent: false,
    });
    const repeatItem = makeItem({
      id: "item-repeat-menu",
      title: "每周一例会",
      planDay: "2026-12-30",
      remindAt: new Date(2026, 11, 30, 10, 0, 0).getTime(),
      repeatRule: { freq: "weekly", interval: 1, byWeekday: [1], localTime: "10:00", tz: "Asia/Shanghai" },
    });

    const user = userEvent.setup();
    render(
      <RemindersCenter
        today={today}
        items={[singleItem, repeatItem]}
        unhandledReminders={[]}
        loading={false}
        busyKeys={new Set()}
        onCreateReminder={vi.fn().mockResolvedValue(undefined)}
        onCompleteItem={vi.fn().mockResolvedValue(undefined)}
        onReopenItem={vi.fn().mockResolvedValue(undefined)}
        onSnoozeItem={vi.fn().mockResolvedValue(undefined)}
        onUpdateReminder={vi.fn().mockResolvedValue(undefined)}
        onSkipRecurring={vi.fn().mockResolvedValue(undefined)}
        onToggleUrgent={onToggleUrgent}
        onStopRepeat={onStopRepeat}
        onDeleteItem={onDeleteItem}
        onDismissUnhandled={vi.fn().mockResolvedValue(undefined)}
        onJumpToDay={onJumpToDay}
        onOpenSource={vi.fn()}
      />,
    );

    // 单次提醒更多菜单：设为重要 + 删除提醒
    await user.click(screen.getByRole("button", { name: "更多 提交季度总结" }));
    await user.click(screen.getByRole("menuitem", { name: "设为重要" }));
    expect(onToggleUrgent).toHaveBeenCalledWith(singleItem);

    await user.click(screen.getByRole("button", { name: "更多 提交季度总结" }));
    await user.click(screen.getByRole("menuitem", { name: "删除提醒" }));
    expect(onDeleteItem).toHaveBeenCalledWith(singleItem);

    // 重复提醒更多菜单：停止重复 + 跳至所属日期
    await user.click(screen.getByRole("button", { name: "更多 每周一例会" }));
    await user.click(screen.getByRole("menuitem", { name: "停止重复" }));
    expect(onStopRepeat).toHaveBeenCalledWith(repeatItem);

    await user.click(screen.getByRole("button", { name: "更多 每周一例会" }));
    await user.click(screen.getByRole("menuitem", { name: "跳至所属日期" }));
    expect(onJumpToDay).toHaveBeenCalledWith("2026-12-30");
  });

  it("删除草稿中的语音附件时提示「已删除语音」而非「已删除图片」", async () => {
    const deleteAttachment = vi.fn().mockResolvedValue(undefined);
    const getBatchForOperation = vi.fn().mockResolvedValue("batch-audio-del");
    const readAttachmentPreview = vi.fn().mockResolvedValue({
      mimeType: "audio/wav",
      dataUrl: "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAESsAACJWAAACABAAZGF0YQAAAAA=",
      relPath: "2026/12/voice-rec.wav",
      version: 1,
    });
    installApi({ deleteAttachment, getBatchForOperation, readAttachmentPreview });

    const att = makeAttachment({
      id: "att-voice-1",
      relPath: "2026/12/voice-rec.wav",
      mediaKind: "audio",
      durationMs: 9000,
      ocrStatus: "done",
      ocrRaw: "会议纪要测试",
      version: 1,
    });
    const user = userEvent.setup();
    render(
      <ComposerAttachments
        items={[{ key: att.id, status: "saved", name: "2026/12/voice-rec.wav", attachment: att }]}
        onChanged={vi.fn()}
        onInsertText={vi.fn()}
      />,
    );

    const delBtn = await screen.findByRole("button", { name: "删除语音 2026/12/voice-rec.wav" });
    await user.click(delBtn);
    await waitFor(() => expect(deleteAttachment).toHaveBeenCalledWith(expect.any(String), "att-voice-1", 1));
    expect(await screen.findByText(/已删除语音「2026\/12\/voice-rec\.wav」/)).toBeInTheDocument();
    expect(screen.queryByText(/已删除图片/)).toBeNull();
  });
});
