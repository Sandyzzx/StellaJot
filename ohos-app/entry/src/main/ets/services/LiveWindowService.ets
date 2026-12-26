/**
 * LiveWindowService · 鸿蒙实况窗（Live View Kit）管理服务。
 *
 * 场景（对齐设计文档 §6.5 D）：
 * 1. 长语音录音转写中：切走其他应用时在状态栏/锁屏胶囊持续展示计时与停止入口；
 * 2. 临近到点关键提醒：5 分钟内待办挂起胶囊，一键完成或延后 15 分钟；
 * 隐私铁律：私密录音实况窗强制脱敏，绝不展示任何正文、标题或转写片段。
 */

import { liveViewManager } from '@kit.LiveViewKit';
import { hilog } from '@kit.PerformanceAnalysisKit';

const LOG_DOMAIN = 0x534A;
const LOG_TAG = 'StellaJotLiveView';

export interface LiveWindowInput {
  id: string;
  kind: 'voice_recording' | 'reminder_upcoming';
  title: string;
  subtitle?: string;
  startedAtMs?: number;
  isPrivate?: boolean;
}

class LiveWindowServiceImpl {
  private activeIdMap: Map<string, number> = new Map();
  private nextNumericId: number = 1001;

  async start(payload: LiveWindowInput): Promise<void> {
    try {
      if (!(await liveViewManager.isLiveViewEnabled())) {
        return;
      }
      const numericId = this.activeIdMap.get(payload.id) ?? this.nextNumericId++;
      this.activeIdMap.set(payload.id, numericId);

      // 隐私脱敏护栏：私密录音强制覆盖为通用脱敏文案。
      const safeTitle = payload.isPrivate ? '星便签 · 加密录音中' : payload.title;
      const safeSubtitle = payload.isPrivate
        ? '端侧加密保护中'
        : (payload.subtitle ?? '点击返回星便签');

      const liveView: liveViewManager.LiveView = {
        id: numericId,
        event: payload.kind === 'voice_recording' ? 'PICK_UP' : 'DELIVERY',
        liveViewData: {
          primary: {
            title: safeTitle,
            content: [{ text: safeSubtitle }],
            keepTime: 15,
            clickAction: {
              bundleName: 'com.stellajot.harmony',
              abilityName: 'EntryAbility',
            },
          },
          capsule: {
            type: liveViewManager.CapsuleType.CAPSULE_TYPE_TEXT,
            status: 1,
            title: payload.kind === 'voice_recording' ? '录音中' : '提醒',
            backgroundColor: '#5B62F6',
            titleColor: '#FFFFFF',
          },
        },
      };
      await liveViewManager.startLiveView(liveView);
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'startLiveView unavailable: %{public}s', `${err}`);
    }
  }

  async update(payload: LiveWindowInput): Promise<void> {
    await this.start(payload);
  }

  async stop(id: string): Promise<void> {
    const numericId = this.activeIdMap.get(id);
    if (numericId === undefined) {
      return;
    }
    this.activeIdMap.delete(id);
    try {
      const liveView: liveViewManager.LiveView = {
        id: numericId,
        event: 'PICK_UP',
        liveViewData: {
          primary: {
            title: '星便签',
            content: [{ text: '已完成' }],
          },
        },
      };
      await liveViewManager.stopLiveView(liveView);
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'stopLiveView failed: %{public}s', `${err}`);
    }
  }
}

export const liveWindowService = new LiveWindowServiceImpl();
