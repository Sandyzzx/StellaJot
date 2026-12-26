/**
 * ReminderService · 基于鸿蒙 BackgroundTasksKit `reminderAgentManager` 的系统代理提醒同步。
 *
 * 替代 Windows 端后台 5 秒轮询线程：
 * 每次待办/重复提醒落盘后，从 `stellajot-core` 拉取未来 24 小时待触发的公开提醒，
 * 通过系统代理登记，即使应用进程被回收仍能准点弹窗并回跳定位到具体待办。
 */

import { reminderAgentManager } from '@kit.BackgroundTasksKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { coreBridgeService } from './CoreBridgeService';

const LOG_DOMAIN = 0x534A;
const LOG_TAG = 'StellaJotReminder';

interface ScheduledReminderItem {
  id: string;
  title: string;
  remindAt: number | null;
  status: string;
}

class ReminderServiceImpl {
  private publishedIds: Map<string, number> = new Map();

  async syncUpcomingReminders(): Promise<void> {
    if (!coreBridgeService.isReady()) {
      return;
    }
    try {
      const items = await coreBridgeService.invoke<ScheduledReminderItem[]>('list_items', {
        filter: { status: 'open' },
      });
      const now = Date.now();
      const horizon = now + 24 * 60 * 60 * 1000;
      const activeIds = new Set<string>();

      for (const item of items) {
        if (!item.remindAt || item.remindAt <= now || item.remindAt > horizon) {
          continue;
        }
        activeIds.add(item.id);
        await this.cancelSingle(item.id);
        const dt = new Date(item.remindAt);
        const req: reminderAgentManager.ReminderRequestCalendar = {
          reminderType: reminderAgentManager.ReminderType.REMINDER_TYPE_CALENDAR,
          dateTime: {
            year: dt.getFullYear(),
            month: dt.getMonth() + 1,
            day: dt.getDate(),
            hour: dt.getHours(),
            minute: dt.getMinutes(),
            second: dt.getSeconds(),
          },
          title: '星便签提醒',
          content: item.title,
          wantAgent: {
            pkgName: 'com.stellajot.harmony',
            abilityName: 'EntryAbility',
          },
          ringDuration: 5,
          snoozeTimes: 1,
          timeInterval: 15 * 60,
        };
        const reminderId = await reminderAgentManager.publishReminder(req);
        this.publishedIds.set(item.id, reminderId);
      }

      // 清理已完成或被删除项的旧代理提醒。
      for (const existingItemId of Array.from(this.publishedIds.keys())) {
        if (!activeIds.has(existingItemId)) {
          await this.cancelSingle(existingItemId);
        }
      }
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'syncUpcomingReminders skipped: %{public}s', `${err}`);
    }
  }

  private async cancelSingle(itemId: string): Promise<void> {
    const rid = this.publishedIds.get(itemId);
    if (rid === undefined) {
      return;
    }
    this.publishedIds.delete(itemId);
    try {
      await reminderAgentManager.cancelReminder(rid);
    } catch {
      // ignore already-expired reminder cancellation
    }
  }
}

export const reminderService = new ReminderServiceImpl();
