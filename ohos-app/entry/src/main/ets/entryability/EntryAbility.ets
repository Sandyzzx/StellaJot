/**
 * EntryAbility · 星便签鸿蒙主 Stage UIAbility。
 */

import { AbilityConstant, UIAbility, Want } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { deviceInfo } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { coreBridgeService, type CoreDomainEvent } from '../services/CoreBridgeService';
import { reminderService } from '../services/ReminderService';
import { widgetSyncService } from '../services/WidgetSyncService';

const LOG_DOMAIN = 0x534A;
const LOG_TAG = 'StellaJotAbility';

interface LaunchActionPayload {
  action: string;
  targetId: string;
}

export default class EntryAbility extends UIAbility {
  private mainWindow: window.Window | null = null;
  private platformTag: 'harmonyos-mobile' | 'harmonyos-pc' = 'harmonyos-mobile';

  onCreate(want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    this.platformTag = deviceInfo.deviceType === '2in1' ? 'harmonyos-pc' : 'harmonyos-mobile';
    AppStorage.setOrCreate('abilityContext', this.context);
    coreBridgeService.init(this.context, this.platformTag);
    AppStorage.setOrCreate('platformTag', this.platformTag);
    this.applyLaunchWant(want);
    hilog.info(LOG_DOMAIN, LOG_TAG, 'EntryAbility onCreate (platform=%{public}s)', this.platformTag);
  }

  onNewWant(want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    this.applyLaunchWant(want);
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    windowStage.loadContent('pages/Index', (err) => {
      if (err.code) {
        hilog.error(LOG_DOMAIN, LOG_TAG, 'Failed to load pages/Index: %{public}s', JSON.stringify(err));
      }
    });
    windowStage.getMainWindow((err, win) => {
      if (!err && win) {
        this.mainWindow = win;
        AppStorage.setOrCreate('setPrivacyModeFn', (enabled: boolean) => {
          void this.setPrivacyMode(enabled);
        });
      }
    });
  }

  onForeground(): void {
    void reminderService.syncUpcomingReminders();
    void widgetSyncService.syncAllWidgets(this.context);
  }

  onBackground(): void {
    coreBridgeService.lockVaultImmediate();
    void this.setPrivacyMode(false);
  }

  onDestroy(): void {
    coreBridgeService.shutdown();
  }

  private async setPrivacyMode(enabled: boolean): Promise<void> {
    if (!this.mainWindow) {
      return;
    }
    try {
      await this.mainWindow.setWindowPrivacyMode(enabled);
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'setWindowPrivacyMode(%{public}s) skipped: %{public}s', `${enabled}`, `${err}`);
    }
  }

  private applyLaunchWant(want: Want): void {
    const action = want.parameters?.['launchAction'];
    if (typeof action === 'string' && action.length > 0) {
      const targetId = typeof want.parameters?.['targetId'] === 'string'
        ? (want.parameters['targetId'] as string)
        : '';
      const payload: LaunchActionPayload = { action, targetId };
      AppStorage.setOrCreate('pendingLaunchAction', JSON.stringify(payload));
      const event: CoreDomainEvent = {
        name: 'ohos:launch-action',
        payload,
      };
      coreBridgeService.emitLocal(event);
    }
  }
}
