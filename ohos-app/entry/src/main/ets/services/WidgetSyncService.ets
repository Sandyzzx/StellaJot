/**
 * WidgetSyncService · 桌面万能卡片（1×1 / 2×2 / 2×4 / 4×4）事件驱动刷新器。
 *
 * 工程原则（对齐设计文档 §6.5 C）：
 * - 持久化全部已添加 `formId`，进程被回收后重启不丢失；
 * - 纯事件驱动 `formProvider.updateForm`，绝不启用高频后台定时器；
 * - 严格隐私零泄露：快照数据仅来自公开普通便签与今日待办，绝不查询或写入任何私密数据。
 */

import { formBindingData, formProvider } from '@kit.FormKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import type common from '@ohos.app.ability.common';
import { coreBridgeService } from './CoreBridgeService';

const LOG_DOMAIN = 0x534A;
const LOG_TAG = 'StellaJotWidget';

export interface WidgetTodoRow {
  id: string;
  title: string;
  timeLabel: string;
  overdue: boolean;
  version: number;
}

export interface WidgetSnapshot {
  dayLabel: string;
  doneCount: number;
  totalCount: number;
  todos: WidgetTodoRow[];
  latestNotePreview: string;
  updatedAt: number;
}

interface TodayViewItemLite {
  id: string;
  title: string;
  status: string;
  remindAt?: number | null;
  version: number;
}

interface TodayViewNoteLite {
  body: string;
}

interface TodayViewLite {
  day: string;
  overdue?: TodayViewItemLite[];
  todayItems?: TodayViewItemLite[];
  completedItems?: TodayViewItemLite[];
  notes?: TodayViewNoteLite[];
}

class WidgetSyncServiceImpl {
  private formRegistryPath(context: common.Context): string {
    return `${context.filesDir}/ohos_widget_forms.json`;
  }

  listFormIds(context: common.Context): string[] {
    const path = this.formRegistryPath(context);
    try {
      if (!fs.accessSync(path)) {
        return [];
      }
      const raw = fs.readTextSync(path);
      const parsed = JSON.parse(raw) as string[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  registerFormId(context: common.Context, formId: string): void {
    const ids = new Set(this.listFormIds(context));
    ids.add(formId);
    this.saveFormIds(context, Array.from(ids));
  }

  unregisterFormId(context: common.Context, formId: string): void {
    const ids = this.listFormIds(context).filter((id) => id !== formId);
    this.saveFormIds(context, ids);
  }

  private saveFormIds(context: common.Context, ids: string[]): void {
    const path = this.formRegistryPath(context);
    const file = fs.openSync(path, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
    try {
      fs.writeSync(file.fd, JSON.stringify(ids));
    } finally {
      fs.closeSync(file);
    }
  }

  async buildPublicSnapshot(): Promise<WidgetSnapshot> {
    if (!coreBridgeService.isReady()) {
      return {
        dayLabel: '今天',
        doneCount: 0,
        totalCount: 0,
        todos: [],
        latestNotePreview: '轻点随手记一条…',
        updatedAt: Date.now(),
      };
    }

    const view = await coreBridgeService.invoke<TodayViewLite>('query_today_view', {});
    const overdue = view.overdue ?? [];
    const todayOpen = (view.todayItems ?? []).filter((item) => item.status === 'open');
    const done = view.completedItems ?? [];
    const combined: WidgetTodoRow[] = [
      ...overdue.map((item) => ({
        id: item.id,
        title: item.title,
        timeLabel: '已过期',
        overdue: true,
        version: item.version,
      })),
      ...todayOpen.map((item) => ({
        id: item.id,
        title: item.title,
        timeLabel: formatTimeHint(item.remindAt),
        overdue: false,
        version: item.version,
      })),
    ].slice(0, 4);

    const firstNote = (view.notes ?? [])[0]?.body?.trim() ?? '';
    const latestNotePreview = firstNote
      ? firstNote.replace(/\s+/g, ' ').slice(0, 56)
      : '今天还没有便签，轻点记一句';

    return {
      dayLabel: view.day || '今天',
      doneCount: done.length,
      totalCount: done.length + overdue.length + todayOpen.length,
      todos: combined,
      latestNotePreview,
      updatedAt: Date.now(),
    };
  }

  async syncAllWidgets(context: common.Context): Promise<void> {
    const ids = this.listFormIds(context);
    if (ids.length === 0) {
      return;
    }
    const snapshot = await this.buildPublicSnapshot();
    const binding = formBindingData.createFormBindingData(snapshot);
    for (const formId of ids) {
      try {
        await formProvider.updateForm(formId, binding);
      } catch (err) {
        hilog.warn(LOG_DOMAIN, LOG_TAG, 'updateForm %{public}s failed: %{public}s', formId, `${err}`);
      }
    }
  }
}

function formatTimeHint(ts?: number | null): string {
  if (!ts) {
    return '';
  }
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export const widgetSyncService = new WidgetSyncServiceImpl();
