/**
 * IntentService · 鸿蒙小艺意图接入（Intents Kit）。
 */

import { InsightIntentExecutor, insightIntent } from '@kit.AbilityKit';
import type common from '@ohos.app.ability.common';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { coreBridgeService } from './CoreBridgeService';
import { reminderService } from './ReminderService';
import { widgetSyncService } from './WidgetSyncService';

const LOG_DOMAIN = 0x534A;
const LOG_TAG = 'StellaJotIntent';

interface QuickPrivateWriteArgs {
  body: string;
  color: string;
  attachments: Object[] | null;
}

interface CreateNoteInputPayload {
  title: string;
  body: string;
  color: string;
}

interface CreateNoteArgs {
  operationId: string;
  input: CreateNoteInputPayload;
}

export default class IntentService extends InsightIntentExecutor {
  async onExecuteInUIAbilityBackgroundMode(
    intentName: string,
    param: Record<string, Object>,
  ): Promise<insightIntent.ExecuteResult> {
    try {
      const abilityCtx = AppStorage.get<common.UIAbilityContext>('abilityContext');
      if (!coreBridgeService.isReady() && abilityCtx) {
        coreBridgeService.init(abilityCtx, 'harmonyos-mobile');
      }
      if (!coreBridgeService.isReady()) {
        return {
          code: 503,
          result: { message: '星便签尚未初始化，请先打开一次应用' },
        };
      }
      const rawText = String(param['content'] ?? param['text'] ?? '').trim();
      if (!rawText) {
        return {
          code: 400,
          result: { message: '请说出需要记录的内容' },
        };
      }

      if (intentName === 'QuickPrivateCaptureIntent') {
        const privArgs: QuickPrivateWriteArgs = {
          body: rawText,
          color: 'none',
          attachments: null,
        };
        await coreBridgeService.invoke<Object>('vault_quick_create_note', privArgs);
        return {
          code: 0,
          result: { message: '已加密存入星便签私密空间' },
        };
      }

      if (intentName === 'CreateNoteIntent') {
        const opId = `intent_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
        const noteInput: CreateNoteInputPayload = {
          title: '',
          body: rawText,
          color: 'none',
        };
        const noteArgs: CreateNoteArgs = {
          operationId: opId,
          input: noteInput,
        };
        await coreBridgeService.invoke<Object>('create_note', noteArgs);
        await reminderService.syncUpcomingReminders();
        if (abilityCtx) {
          await widgetSyncService.syncAllWidgets(abilityCtx);
        }
        return {
          code: 0,
          result: { message: '已记入星便签今日日程' },
        };
      }

      return {
        code: 404,
        result: { message: `未支持的意图：${intentName}` },
      };
    } catch (err) {
      hilog.error(LOG_DOMAIN, LOG_TAG, 'Intent %{public}s failed: %{public}s', intentName, `${err}`);
      return {
        code: 500,
        result: { message: '记录失败，请稍后重试' },
      };
    }
  }
}
