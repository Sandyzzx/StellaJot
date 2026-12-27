/**
 * ReminderService · 基于鸿蒙 BackgroundTasksKit `reminderAgentManager` 的系统代理提醒同步。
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

interface ListOpenItemsFilter {
  status: string;
}

interface ListItemsArgs {
  filter: ListOpenItemsFilter;
}

class ReminderServiceImpl {
  private publishedIds: Map<string, number> = new Map();

  async syncUpcomingReminders(): Promise<void> {
    if (!coreBridgeService.isReady()) {
      return;
    }
    try {
      const filter: ListOpenItemsFilter = { status: 'open' };
      const reqArgs: ListItemsArgs = { filter };
      const items = await coreBridgeService.invoke<ScheduledReminderItem[]>('list_items', reqArgs);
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
