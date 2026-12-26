/**
 * Rust 核心库 `crates/stellajot-ohos-napi`（libstellajot_core.so）N-API 声明。
 */

export interface MediaBlobResult {
  mimeType: string;
  bytes: ArrayBuffer;
}

/** 初始化 Rust CoreContext（SQLite / 私密空间 / 记忆引擎 / 日程调度）。 */
export const initCore: (filesDir: string, cacheDir: string, platformTag: string) => void;

/** 统一异步 JSON 命令分发入口（覆盖 112+ 条领域与私密空间命令）。 */
export const invokeCoreAsync: (cmd: string, argsJson: string) => Promise<string>;

/** 同步检查核心是否已就绪。 */
export const isCoreInitialized: () => boolean;

/** 订阅 Rust Core 领域事件回调（JSON 格式 `{ name, payload }`）。 */
export const subscribeCoreEvents: (callback: (eventJson: string) => void) => void;

/** 读取普通附件或私密附件解密后的原始字节流（零 Base64，供 WebSchemeHandler `__media` 直出）。 */
export const readMediaBlob: (
  scope: string,
  attachmentId: string,
  preferOriginal: boolean,
  sessionToken: string,
) => MediaBlobResult;

/** 校验并签发当前私密会话绑定的短时媒体令牌（锁定后自动失效）。 */
export const issueVaultMediaToken: () => string;

/** 强制锁定私密空间并清零会话密钥与媒体令牌（切后台/锁屏/退出必调）。 */
export const lockVaultImmediate: () => void;

/** 优雅关闭 Rust 核心并释放后台句柄。 */
export const shutdownCore: () => void;
