import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ReminderPicker, type ReminderPickerValue } from "../components/ReminderPicker";
import { reminderSecondaryLine } from "../components/ReminderWindow";
import type { ReminderView, RepeatRule } from "../ipc/types";
import { buildDefaultRepeatRule, formatRepeatSummary } from "../lib/repeat";

describe("v0.3.0 §4.5 重复提醒前端辅助与选择器", () => {
  it("formatRepeatSummary 正确生成每天 / 工作日 / 多星期 / 每月摘要", () => {
    expect(
      formatRepeatSummary({ freq: "daily", localTime: "08:00", tz: "Asia/Shanghai" }),
    ).toBe("每天 08:00");
    expect(
      formatRepeatSummary({ freq: "weekdays", localTime: "09:30", tz: "Asia/Shanghai" }),
    ).toBe("工作日 09:30");
    expect(
      formatRepeatSummary({
        freq: "weekly",
        byWeekday: [3, 1],
        localTime: "10:00",
        tz: "Asia/Shanghai",
      }),
    ).toBe("每周一、三 10:00");
    expect(
      formatRepeatSummary({
        freq: "monthly",
        byMonthday: 31,
        localTime: "18:00",
        tz: "Asia/Shanghai",
      }),
    ).toBe("每月 31 日 18:00");
  });

  it("ReminderPicker 支持切换重复频率、选择星期/月日，并在清除提醒时同步传递 clearRepeat", () => {
    const now = new Date(2026, 11, 25, 8, 0, 0).getTime(); // 2026-12-25 08:00
    const initialRemind = new Date(2026, 11, 25, 18, 0, 0).getTime();
    const calls: ReminderPickerValue[] = [];
    const onChange = vi.fn((val: ReminderPickerValue) => {
      calls.push(val);
    });

    const { rerender } = render(
      <ReminderPicker
        planDay="2026-12-25"
        dueAt={null}
        remindAt={initialRemind}
        remindOffsetMin={null}
        repeatRule={null}
        allowRepeat
        tz="Asia/Shanghai"
        nowMs={now}
        onChange={onChange}
      />,
    );

    // 1. 选择「每天」
    fireEvent.click(screen.getByRole("button", { name: "每天" }));
    expect(calls[0]?.repeatRule?.freq).toBe("daily");
    expect(calls[0]?.repeatRule?.localTime).toBe("18:00");

    // 2. 切换为「每月」并选 31 日，应显示月末回落说明
    const dailyRule = calls[0]!.repeatRule!;
    rerender(
      <ReminderPicker
        planDay="2026-12-25"
        dueAt={null}
        remindAt={initialRemind}
        remindOffsetMin={null}
        repeatRule={dailyRule}
        allowRepeat
        tz="Asia/Shanghai"
        nowMs={now}
        onChange={onChange}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "每月" }));
    const monthlyRule = calls[1]!.repeatRule!;
    expect(monthlyRule.freq).toBe("monthly");

    rerender(
      <ReminderPicker
        planDay="2026-12-25"
        dueAt={null}
        remindAt={initialRemind}
        remindOffsetMin={null}
        repeatRule={monthlyRule}
        allowRepeat
        tz="Asia/Shanghai"
        nowMs={now}
        onChange={onChange}
      />,
    );
    fireEvent.change(screen.getByLabelText("每月重复日期"), { target: { value: "31" } });
    expect(calls[2]?.repeatRule?.byMonthday).toBe(31);

    const month31Rule: RepeatRule = { ...monthlyRule, byMonthday: 31 };
    rerender(
      <ReminderPicker
        planDay="2026-12-25"
        dueAt={null}
        remindAt={initialRemind}
        remindOffsetMin={null}
        repeatRule={month31Rule}
        allowRepeat
        tz="Asia/Shanghai"
        nowMs={now}
        onChange={onChange}
      />,
    );
    expect(screen.getByText("月末无该日时取当月最后一天")).toBeTruthy();

    // 3. 点击「不提醒（同时停止重复）」必须明确传递 clearRepeat: true
    fireEvent.click(screen.getByRole("button", { name: "不提醒（同时停止重复）" }));
    const last = calls[calls.length - 1]!;
    expect(last.remindAt).toBeNull();
    expect(last.clearRepeat).toBe(true);
  });

  it("ReminderWindow 副标题展示重复摘要与上次未完成提示", () => {
    const remindAt = new Date(2026, 11, 25, 8, 0, 0).getTime();
    const rule = buildDefaultRepeatRule("daily", remindAt, "Asia/Shanghai");
    const view: ReminderView = {
      key: `item-1:${remindAt}`,
      remindAt,
      overdueMs: 0,
      missed: false,
      state: "displayed",
      displayCount: 1,
      displayedAt: remindAt,
      item: {
        id: "item-1",
        noteId: null,
        kind: "todo",
        title: "吃维生素",
        originalDay: "2026-12-25",
        planDay: "2026-12-25",
        startsAt: null,
        endsAt: null,
        dueDay: null,
        dueAt: null,
        remindAt,
        tz: "Asia/Shanghai",
        status: "open",
        completedAt: null,
        manualDefers: 0,
        seriesId: "ser-1",
        occurrenceKey: "2026-12-25T08:00",
        repeatRule: rule,
        previousMissed: true,
        localOnly: false,
        searchable: true,
        version: 2,
        createdAt: remindAt,
        updatedAt: remindAt,
        deletedAt: null,
      },
    };
    const line = reminderSecondaryLine(view);
    expect(line).toContain("↻ 每天 08:00");
    expect(line).toContain("上次未完成");
  });
});
