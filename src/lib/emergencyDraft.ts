/**
 * 落草稿失败时的本机应急暂存（localStorage）。
 * 仅用于「立即收边」等场景后端草稿暂时写不进去时保住当前输入；成功后立即清除。
 * 不替代数据库草稿，不用于正式保存。
 */
export interface EmergencyDraft {
  body: string;
  contextJson: string;
  localOnly: boolean;
  at: number;
}

const PREFIX = "stellajot:emergencyDraft:";

export function saveEmergencyDraft(
  ownerKey: string,
  body: string,
  contextJson: string,
  localOnly: boolean,
): void {
  try {
    if (!ownerKey) return;
    const snapshot: EmergencyDraft = { body, contextJson, localOnly, at: Date.now() };
    window.localStorage?.setItem(PREFIX + ownerKey, JSON.stringify(snapshot));
  } catch {
    // 本机存储也不可用时只能保留内存状态
  }
}

export function loadEmergencyDraft(ownerKey: string): EmergencyDraft | null {
  try {
    if (!ownerKey) return null;
    const raw = window.localStorage?.getItem(PREFIX + ownerKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<EmergencyDraft>;
    if (typeof parsed.body !== "string") return null;
    return {
      body: parsed.body,
      contextJson: typeof parsed.contextJson === "string" ? parsed.contextJson : "{}",
      localOnly: Boolean(parsed.localOnly),
      at: typeof parsed.at === "number" ? parsed.at : 0,
    };
  } catch {
    return null;
  }
}

export function clearEmergencyDraft(ownerKey: string): void {
  try {
    if (!ownerKey) return;
    window.localStorage?.removeItem(PREFIX + ownerKey);
  } catch {
    // 忽略
  }
}
