/**
 * IntentService · 鸿蒙小艺意图接入（Intents Kit）。
 *
 * 支持两种零点击语音速记意图（对齐设计文档 §6.5 E）：
 * 1. `CreateNoteIntent`：自然语言速记（交由 `stellajot-core` 解析时间、落盘并刷新卡片与代理提醒）；
 * 2. `QuickPrivateCaptureIntent`：免解锁私密盲写（复用 v0.3.0 X25519 封印命令 `vault_quick_create_note`），
 *    全程无需解锁私密空间即可加密落盘，仅向小艺返回固定脱敏确认，绝不暴露任何私密原文或读取接口。
 */

import { InsightIntentExecutor, insightIntent } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { coreBridgeService } from './CoreBridgeService';
import { reminderService } from './ReminderService';
import { widgetSyncService } from './WidgetSyncService';

const LOG_DOMAIN = 0x534A;
const LOG_TAG = 'StellaJotIntent';

export default class IntentService extends InsightIntentExecutor {
  async onExecuteInUIAbilityBackgroundMode(
    intentName: string,
    param: Record<string, Object>,
  ): Promise<insightIntent.ExecuteResult> {
    try {
      if (!coreBridgeService.isReady()) {
        coreBridgeService.init(this.context, 'harmonyos-mobile');
      }
      const rawText = String(param['content'] ?? param['text'] ?? '').trim();
      if (!rawText) {
        return {
          code: 400,
          result: { message: '请说出需要记录的内容' },
        };
      }

      if (intentName === 'QuickPrivateCaptureIntent') {
        // 隐私红线：使用 X25519 免解锁盲写，只返回脱敏确认，绝不向小艺泄露密文或原文。
        await coreBridgeService.invoke('vault_quick_create_note', {
          body: rawText,
          color: 'none',
          attachments: null,
        });
        return {
          code: 0,
          result: { message: '已加密存入星便签私密空间' },
        };
      }

      if (intentName === 'CreateNoteIntent') {
        const opId = `intent_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
        await coreBridgeService.invoke('create_note', {
          operationId: opId,
          input: {
            title: '',
            body: rawText,
            color: 'none',
          },
        });
        await reminderService.syncUpcomingReminders();
        await widgetSyncService.syncAllWidgets(this.context);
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
