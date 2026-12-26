/**
 * CoreBridgeService · 鸿蒙侧 Rust 核心（libstellajot_core.so）单例管理器。
 *
 * 负责：
 * 1. 使用 Stage Context 的 `filesDir` / `cacheDir` 初始化 `stellajot-core`（零硬编码路径）；
 * 2. 通过 `invokeCoreAsync(cmd, argsJson)` 统一路由 112+ 条纯领域命令（便签/待办/重复/搜索/私密空间/备份）；
 * 3. 将 Rust 侧领域事件分发给 ArkWebBridge、OcrService、ReminderService 与 WidgetSyncService；
 * 4. 暴露零 Base64 的 `readMediaBlob` 与瞬时锁定的 `lockVaultImmediate`。
 */

import { hilog } from '@kit.PerformanceAnalysisKit';
import type common from '@ohos.app.ability.common';
import nativeCore, { type MediaBlobResult } from 'libstellajot_core.so';

const LOG_DOMAIN = 0x534A;
const LOG_TAG = 'StellaJotCore';

export interface CoreDomainEvent {
  name: string;
  payload: Record<string, Object> | Object | null;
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

  async invokeJson(cmd: string, args: Record<string, Object> = {}): Promise<string> {
    if (!this.initialized) {
      throw new Error(`CoreBridgeService not initialized before calling ${cmd}`);
    }
    return nativeCore.invokeCoreAsync(cmd, JSON.stringify(args));
  }

  async invoke<T>(cmd: string, args: Record<string, Object> = {}): Promise<T> {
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
    this.emitLocal({ name: 'vault:locked', payload: { reason: 'host_lifecycle' } });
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
