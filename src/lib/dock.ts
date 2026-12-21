import { api } from "../ipc/client";
import type { DockActivityInput } from "../ipc/types";

/** 上报空闲收边守卫状态；测试或非 Tauri 环境缺少命令时静默忽略。 */
export function reportDockActivity(input: DockActivityInput): void {
  try {
    void api.dockReportActivity(input).catch(() => undefined);
  } catch {
    // 忽略：不影响输入与保存
  }
}
