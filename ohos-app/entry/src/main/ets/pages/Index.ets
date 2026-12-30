/**
 * Index · 星便签鸿蒙主界面（ArkWeb 离线承载 React 19 UI + WebSchemeHandler + 双向异步桥）。
 */

import { webview } from '@kit.ArkWeb';
import type common from '@ohos.app.ability.common';
import { ArkWebBridge, type ArkWebBridgeCallbacks, VIRTUAL_ORIGIN } from '../bridge/ArkWebBridge';
import { coreBridgeService } from '../services/CoreBridgeService';

@Entry
@Component
struct Index {
  private webController: webview.WebviewController = new webview.WebviewController();
  private bridge: ArkWebBridge | null = null;
  private interceptBack: boolean = false;
  @StorageProp('platformTag') platformTag: 'harmonyos-mobile' | 'harmonyos-pc' = 'harmonyos-mobile';

  aboutToAppear(): void {
    const ctx = getContext(this) as common.UIAbilityContext;
    if (!coreBridgeService.isReady()) {
      coreBridgeService.init(ctx, this.platformTag);
    }
    const setPrivacyModeFn = AppStorage.get<(enabled: boolean) => void>('setPrivacyModeFn');
    const callbacks: ArkWebBridgeCallbacks = {
      onPrivacyModeChange: (enabled: boolean) => {
        if (setPrivacyModeFn) {
          setPrivacyModeFn(enabled);
        }
      },
      onCloseSurface: () => {
        this.bridge?.pushEventToWeb('surface:close', null);
      },
      onBackInterceptChange: (active: boolean) => {
        this.interceptBack = active;
      },
    };
    this.bridge = new ArkWebBridge(this.webController, ctx, this.platformTag, callbacks);
  }

  aboutToDisappear(): void {
    this.bridge?.dispose();
    this.bridge = null;
  }

  onBackPress(): boolean {
    if (this.interceptBack && this.bridge) {
      this.bridge.pushEventToWeb('ohos:back-press', null);
      return true;
    }
    if (this.webController.accessBackward()) {
      this.webController.backward();
      return true;
    }
    return false;
  }

  build() {
    Column() {
      Web({
        src: `${VIRTUAL_ORIGIN}/#main-dock`,
        controller: this.webController,
      })
        .width('100%')
        .height('100%')
        .domStorageAccess(true)
        .javaScriptAccess(true)
        .databaseAccess(false)
        .fileAccess(false)
        .geolocationAccess(false)
        .zoomAccess(false)
        .overviewModeAccess(false)
        .onControllerAttached(() => {
          this.bridge?.attachSchemeHandler();
          this.bridge?.registerHostProxy();
        })
        .onPageEnd(() => {
          const lastViewport = AppStorage.get<string>('lastViewport');
          if (lastViewport) {
            try {
              this.bridge?.pushEventToWeb('ohos:viewport-changed', JSON.parse(lastViewport) as Object);
            } catch {
              // ignore malformed viewport state
            }
          }
          const pending = AppStorage.get<string>('pendingLaunchAction');
          if (pending) {
            AppStorage.delete('pendingLaunchAction');
            try {
              this.bridge?.pushEventToWeb('ohos:launch-action', JSON.parse(pending) as Object);
            } catch {
              // ignore malformed pending action
            }
          }
        })
    }
    .width('100%')
    .height('100%')
    .backgroundColor('#F6F7FB')
    .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
  }
}
