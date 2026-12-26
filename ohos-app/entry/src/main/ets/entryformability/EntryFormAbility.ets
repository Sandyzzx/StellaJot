/**
 * EntryFormAbility · 星便签桌面万能卡片扩展（FormExtensionAbility）。
 *
 * 覆盖 4 种尺寸卡片（1×1 / 2×2 / 2×4 / 4×4）：
 * - `onAddForm`：登记持久化 `formId` 并返回公开快照（零私密内容）；
 * - `onFormEvent`：处理 2×4 / 4×4 卡片桌面直接勾选待办（防连点 + 唯一 operationId 幂等写库），
 *   完成后立即通过 `formProvider.updateForm` 事件驱动刷新；
 * - `onRemoveForm`：清理已移除卡片的 `formId`。
 */

import { FormExtensionAbility, formBindingData, formInfo } from '@kit.FormKit';
import { Want } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { coreBridgeService } from '../services/CoreBridgeService';
import { reminderService } from '../services/ReminderService';
import { widgetSyncService } from '../services/WidgetSyncService';

const LOG_DOMAIN = 0x534A;
const LOG_TAG = 'StellaJotForm';

interface CompleteTodoMessage {
  action: string;
  itemId?: string;
  baseVersion?: number;
  operationId?: string;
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
    return formBindingData.createFormBindingData({
      dayLabel: '今天',
      doneCount: 0,
      totalCount: 0,
      todos: [],
      latestNotePreview: '正在加载今日日程…',
      updatedAt: Date.now(),
    });
  }

  onRemoveForm(formId: string): void {
    widgetSyncService.unregisterFormId(this.context, formId);
  }

  async onFormEvent(_formId: string, message: string): Promise<void> {
    const now = Date.now();
    // 500ms 防连点保护，避免桌面双击触发重复提交。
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
      await coreBridgeService.invoke('complete_item', {
        operationId: opId,
        id: payload.itemId,
        baseVersion: payload.baseVersion ?? 1,
      });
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
