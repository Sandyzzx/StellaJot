/**
 * EntryAbility · 星便签鸿蒙主 Stage UIAbility。
 *
 * 核心职责：
 * 1. 检测设备形态（手机/平板 vs 2in1 鸿蒙电脑）并初始化 Rust `stellajot-core`；
 * 2. 监听 `onBackground` / `onDestroy`，切后台瞬间强制锁定私密空间并清零会话密钥；
 * 3. 承接桌面万能卡片与系统提醒通知的 `onNewWant` 启动参数（如直达语音/拍照/私密盲写）；
 * 4. 向 ArkWeb 提供 `setWindowPrivacyMode` 系统级防截屏/防录屏切换能力。
 */

import { AbilityConstant, UIAbility, Want } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { deviceInfo } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { coreBridgeService } from '../services/CoreBridgeService';
import { reminderService } from '../services/ReminderService';
import { widgetSyncService } from '../services/WidgetSyncService';

const LOG_DOMAIN = 0x534A;
const LOG_TAG = 'StellaJotAbility';

export default class EntryAbility extends UIAbility {
  private mainWindow: window.Window | null = null;
  private platformTag: 'harmonyos-mobile' | 'harmonyos-pc' = 'harmonyos-mobile';

  onCreate(want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    this.platformTag = deviceInfo.deviceType === '2in1' ? 'harmonyos-pc' : 'harmonyos-mobile';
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
    // 隐私铁律：切后台/锁屏立即锁定私密空间、清零会话密钥并关闭防截屏残态。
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
        : undefined;
      AppStorage.setOrCreate('pendingLaunchAction', JSON.stringify({ action, targetId }));
      coreBridgeService.emitLocal({
        name: 'ohos:launch-action',
        payload: { action, targetId: targetId ?? '' },
      });
    }
  }
}
