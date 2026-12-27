/**
 * EntryFormAbility · 星便签桌面万能卡片扩展（FormExtensionAbility）。
 */

import { FormExtensionAbility, formBindingData, formInfo } from '@kit.FormKit';
import { Want } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { coreBridgeService } from '../services/CoreBridgeService';
import { reminderService } from '../services/ReminderService';
import { widgetSyncService, type WidgetSnapshot } from '../services/WidgetSyncService';

const LOG_DOMAIN = 0x534A;
const LOG_TAG = 'StellaJotForm';

interface CompleteTodoMessage {
  action: string;
  itemId?: string;
  baseVersion?: number;
  operationId?: string;
}

interface CompleteItemArgs {
  operationId: string;
  id: string;
  baseVersion: number;
}

export default class EntryFormAbility extends FormExtensionAbility {
  private lastToggleAt: number = 0;

  onAddForm(want: Want): formBindingData.FormBindingData {
    const formId = String(want.parameters?.[formInfo.FormParam.IDENTITY_KEY] ?? '');
    if (formId) {
      widgetSyncService.registerFormId(this.context, formId);
    }
    if (!coreBridgeService.isReady()) {
      coreBridgeService.init(this.context, 'harmonyos-mobile');
    }
    void widgetSyncService.syncAllWidgets(this.context);
    const initial: WidgetSnapshot = {
      dayLabel: '今天',
      doneCount: 0,
      totalCount: 0,
      todos: [],
      latestNotePreview: '正在加载今日日程…',
      updatedAt: Date.now(),
    };
    return formBindingData.createFormBindingData(initial);
  }

  onRemoveForm(formId: string): void {
    widgetSyncService.unregisterFormId(this.context, formId);
  }

  async onFormEvent(_formId: string, message: string): Promise<void> {
    const now = Date.now();
    if (now - this.lastToggleAt < 500) {
      return;
    }
    this.lastToggleAt = now;

    try {
      const payload = JSON.parse(message) as CompleteTodoMessage;
      if (payload.action !== 'complete_todo' || !payload.itemId) {
        return;
      }
      if (!coreBridgeService.isReady()) {
        coreBridgeService.init(this.context, 'harmonyos-mobile');
      }
      const opId = payload.operationId || `widget_done_${payload.itemId}_${now}`;
      const args: CompleteItemArgs = {
        operationId: opId,
        id: payload.itemId,
        baseVersion: payload.baseVersion ?? 1,
      };
      await coreBridgeService.invoke<Object>('complete_item', args);
      await reminderService.syncUpcomingReminders();
      await widgetSyncService.syncAllWidgets(this.context);
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'onFormEvent failed: %{public}s', `${err}`);
    }
  }

  onAcquireFormState(_want: Want): formInfo.FormState {
    return formInfo.FormState.READY;
  }
}
