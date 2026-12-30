/**
 * EntryAbility · 星便签鸿蒙主 Stage UIAbility。
 */

import { AbilityConstant, UIAbility, Want } from '@kit.AbilityKit';
import { display, window } from '@kit.ArkUI';
import { deviceInfo } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { coreBridgeService, type CoreDomainEvent } from '../services/CoreBridgeService';
import { reminderService } from '../services/ReminderService';
import { voiceService } from '../services/VoiceService';
import { widgetSyncService } from '../services/WidgetSyncService';

const LOG_DOMAIN = 0x534A;
const LOG_TAG = 'StellaJotAbility';

interface LaunchActionPayload {
  action: string;
  targetId: string;
}

interface ViewportChangedPayload {
  foldStatus: string;
  isFoldable: boolean;
  widthVp: number;
  heightVp: number;
  safeTopVp: number;
  safeBottomVp: number;
}

function foldStatusName(status: display.FoldStatus): string {
  switch (status) {
    case display.FoldStatus.FOLD_STATUS_EXPANDED:
      return 'expanded';
    case display.FoldStatus.FOLD_STATUS_FOLDED:
      return 'folded';
    case display.FoldStatus.FOLD_STATUS_HALF_FOLDED:
      return 'half_folded';
    default:
      return 'unknown';
  }
}

export default class EntryAbility extends UIAbility {
  private mainWindow: window.Window | null = null;
  private platformTag: 'harmonyos-mobile' | 'harmonyos-pc' = 'harmonyos-mobile';
  private foldListenerBound: boolean = false;
  private foldChangeCallback: ((status: display.FoldStatus) => void) | null = null;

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
        this.bindFoldAndViewportListeners(win);
      }
    });
  }

  onForeground(): void {
    void reminderService.syncUpcomingReminders();
    void widgetSyncService.syncAllWidgets(this.context);
  }

  onBackground(): void {
    void voiceService.stopIfPrivate();
    coreBridgeService.lockVaultImmediate();
    void this.setPrivacyMode(false);
  }

  onDestroy(): void {
    this.unbindFoldListeners();
    coreBridgeService.shutdown();
  }

  private bindFoldAndViewportListeners(win: window.Window): void {
    const emitViewport = (widthPx?: number, heightPx?: number): void => {
      try {
        const isFoldable = display.isFoldable();
        const status = isFoldable ? foldStatusName(display.getFoldStatus()) : 'none';
        const defaultDisp = display.getDefaultDisplaySync();
        const density = defaultDisp.densityPixels > 0 ? defaultDisp.densityPixels : 3;
        const props = win.getWindowProperties();
        const wPx = widthPx ?? props.windowRect.width;
        const hPx = heightPx ?? props.windowRect.height;
        let safeTopPx = 0;
        let safeBottomPx = 0;
        try {
          const sysArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_SYSTEM);
          safeTopPx = Math.max(0, sysArea.topRect.height);
          const navArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR);
          safeBottomPx = Math.max(0, navArea.bottomRect.height);
        } catch {
          // 模拟器或无避让区时回退 0
        }
        const payload: ViewportChangedPayload = {
          foldStatus: status,
          isFoldable,
          widthVp: Math.round(wPx / density),
          heightVp: Math.round(hPx / density),
          safeTopVp: Math.round(safeTopPx / density),
          safeBottomVp: Math.round(safeBottomPx / density),
        };
        AppStorage.setOrCreate('lastViewport', JSON.stringify(payload));
        const event: CoreDomainEvent = {
          name: 'ohos:viewport-changed',
          payload,
        };
        coreBridgeService.emitLocal(event);
      } catch (err) {
        hilog.warn(LOG_DOMAIN, LOG_TAG, 'emitViewport skipped: %{public}s', `${err}`);
      }
    };

    try {
      win.on('windowSizeChange', (size: window.Size) => {
        emitViewport(size.width, size.height);
      });
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'windowSizeChange bind skipped: %{public}s', `${err}`);
    }

    try {
      win.on('avoidAreaChange', () => {
        emitViewport();
      });
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'avoidAreaChange bind skipped: %{public}s', `${err}`);
    }

    try {
      if (display.isFoldable() && !this.foldListenerBound) {
        this.foldChangeCallback = (_status: display.FoldStatus) => {
          emitViewport();
        };
        display.on('foldStatusChange', this.foldChangeCallback);
        this.foldListenerBound = true;
      }
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'foldStatusChange bind skipped: %{public}s', `${err}`);
    }

    emitViewport();
  }

  private unbindFoldListeners(): void {
    if (this.foldListenerBound && this.foldChangeCallback) {
      try {
        display.off('foldStatusChange', this.foldChangeCallback);
      } catch {
        // ignore listener detach failure
      }
      this.foldListenerBound = false;
      this.foldChangeCallback = null;
    }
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
