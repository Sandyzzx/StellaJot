import { api } from "../ipc/client";
import type { DockDeferKind } from "../ipc/types";

let deferSequence = 0;

export interface DockDeferHandle {
  readonly kind: DockDeferKind;
  readonly token: string;
  readonly active: () => boolean;
  end(): void;
}

/**
 * 开始一个真实临时操作（输入法组词/文件选择/截图/拖动）。
 * 每个操作使用独立令牌，结束后只释放自己；旧令牌、重复释放不会影响新的操作。
 * 测试或非 Tauri 环境缺少命令时静默忽略，不影响输入与保存。
 */
export function beginDockDefer(kind: DockDeferKind): DockDeferHandle {
  deferSequence += 1;
  const token = `${kind}:${Date.now().toString(36)}:${deferSequence}:${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  let ended = false;
  try {
    void Promise.resolve(api.dockDeferBegin(kind, token)).catch(() => undefined);
  } catch {
    // 忽略：不影响输入与保存
  }
  const end = () => {
    if (ended) return;
    ended = true;
    try {
      void Promise.resolve(api.dockDeferEnd(token)).catch(() => undefined);
    } catch {
      // 忽略：后端在窗口销毁/收边时也会清理
    }
  };
  return {
    kind,
    token,
    active: () => !ended,
    end,
  };
}
