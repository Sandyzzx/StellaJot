/**
 * CoreBridgeService · 鸿蒙侧 Rust 核心（libstellajot_core.so）单例管理器。
 */

import { hilog } from '@kit.PerformanceAnalysisKit';
import type common from '@ohos.app.ability.common';
import nativeCore, { type MediaBlobResult } from 'libstellajot_core.so';

const LOG_DOMAIN = 0x534A;
const LOG_TAG = 'StellaJotCore';

export class EmptyCoreArgs {}

interface SettingEntryShape {
  key: string;
  valueJson: string;
}

interface SetSettingCoreArgs {
  operationId: string;
  key: string;
  valueJson: string;
}

export interface VaultLockedReasonPayload {
  reason: string;
}

export interface CoreDomainEvent {
  name: string;
  payload: Object | null;
}

export type CoreEventListener = (event: CoreDomainEvent) => void;

class CoreBridgeServiceImpl {
  private initialized: boolean = false;
  private filesDir: string = '';
  private cacheDir: string = '';
  private listeners: Set<CoreEventListener> = new Set();

  init(context: common.Context, platformTag: 'harmonyos-mobile' | 'harmonyos-pc'): void {
    if (this.initialized) {
      return;
    }
    this.filesDir = context.filesDir;
    this.cacheDir = context.cacheDir;
    nativeCore.initCore(this.filesDir, this.cacheDir, platformTag);
    nativeCore.subscribeCoreEvents((eventJson: string) => {
      try {
        const parsed = JSON.parse(eventJson) as CoreDomainEvent;
        this.emitLocal(parsed);
      } catch (err) {
        hilog.error(LOG_DOMAIN, LOG_TAG, 'Failed to parse core event: %{public}s', `${err}`);
      }
    });
    this.initialized = true;
    hilog.info(LOG_DOMAIN, LOG_TAG, 'Core initialized at sandbox filesDir (platform=%{public}s)', platformTag);
    if (platformTag === 'harmonyos-mobile') {
      void this.ensureMobileDefaultPorcelainTheme();
    }
  }

  private async ensureMobileDefaultPorcelainTheme(): Promise<void> {
    try {
      const rows = await this.invoke<SettingEntryShape[]>('get_settings', new EmptyCoreArgs());
      if (!Array.isArray(rows)) {
        return;
      }
      const alreadyInit = rows.some((r: SettingEntryShape) => r.key === 'mobile.theme_initialized');
      if (alreadyInit) {
        return;
      }
      const themeRow = rows.find((r: SettingEntryShape) => r.key === 'window.theme');
      const currentRaw = themeRow?.valueJson ?? '';
      if (!currentRaw || currentRaw === '"starry"' || currentRaw === 'starry') {
        const setTheme: SetSettingCoreArgs = {
          operationId: `ohos_init_theme_${Date.now()}`,
          key: 'window.theme',
          valueJson: '"porcelain"',
        };
        await this.invoke<Object | null>('set_setting', setTheme);
      }
      const markInit: SetSettingCoreArgs = {
        operationId: `ohos_init_theme_flag_${Date.now()}`,
        key: 'mobile.theme_initialized',
        valueJson: 'true',
      };
      await this.invoke<Object | null>('set_setting', markInit);
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'ensureMobileDefaultPorcelainTheme skipped: %{public}s', `${err}`);
    }
  }

  isReady(): boolean {
    return this.initialized && nativeCore.isCoreInitialized();
  }

  getFilesDir(): string {
    return this.filesDir;
  }

  getCacheDir(): string {
    return this.cacheDir;
  }

  async invokeJson(cmd: string, args: Object = new EmptyCoreArgs()): Promise<string> {
    if (!this.initialized) {
      throw new Error(`CoreBridgeService not initialized before calling ${cmd}`);
    }
    return nativeCore.invokeCoreAsync(cmd, JSON.stringify(args));
  }

  async invoke<T>(cmd: string, args: Object = new EmptyCoreArgs()): Promise<T> {
    const raw = await this.invokeJson(cmd, args);
    return JSON.parse(raw) as T;
  }

  readMediaBlob(
    scope: 'normal' | 'vault',
    attachmentId: string,
    preferOriginal: boolean,
    sessionToken: string,
  ): MediaBlobResult {
    return nativeCore.readMediaBlob(scope, attachmentId, preferOriginal, sessionToken);
  }

  issueVaultMediaToken(): string {
    return nativeCore.issueVaultMediaToken();
  }

  lockVaultImmediate(): void {
    if (!this.initialized) {
      return;
    }
    try {
      nativeCore.lockVaultImmediate();
    } catch (err) {
      hilog.error(LOG_DOMAIN, LOG_TAG, 'lockVaultImmediate failed: %{public}s', `${err}`);
    }
    const reasonPayload: VaultLockedReasonPayload = { reason: 'host_lifecycle' };
    const event: CoreDomainEvent = { name: 'vault:locked', payload: reasonPayload };
    this.emitLocal(event);
  }

  subscribe(listener: CoreEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emitLocal(event: CoreDomainEvent): void {
    this.listeners.forEach((listener) => {
      try {
        listener(event);
      } catch (err) {
        hilog.error(LOG_DOMAIN, LOG_TAG, 'Event listener threw: %{public}s', `${err}`);
      }
    });
  }

  shutdown(): void {
    if (!this.initialized) {
      return;
    }
    this.lockVaultImmediate();
    nativeCore.shutdownCore();
    this.initialized = false;
  }
}

export const coreBridgeService = new CoreBridgeServiceImpl();
