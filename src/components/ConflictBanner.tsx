import { t } from "../lib/i18n";

export interface ConflictData {
  localTitle: string;
  localBody: string;
  latestTitle: string;
  latestBody: string;
  latestVersion: number;
  reason?: string;
}

export interface ConflictBannerProps {
  conflict: ConflictData;
  onKeepMine: () => void | Promise<void>;
  onAdoptLatest: () => void | Promise<void>;
  onSaveAsNew: () => void | Promise<void>;
  busy?: boolean;
}

/**
 * 版本冲突/撤销冲突比较栏（L04）：绝不静默覆盖，并排展示本地输入与数据库最新版本，
 * 提供「保留我的并覆盖保存」「放弃本地采用最新」「另存为新便签」三个明确操作。
 */
export function ConflictBanner({
  conflict,
  onKeepMine,
  onAdoptLatest,
  onSaveAsNew,
  busy = false,
}: ConflictBannerProps) {
  return (
    <section
      className="conflict-banner"
      role="alert"
      aria-label={t("版本冲突", "Version conflict")}
    >
      <header className="conflict-head">
        <strong>{t("版本冲突：内容已被其他窗口修改", "Version conflict: content was modified in another window")}</strong>
        <p>
          {conflict.reason ??
            t(
              "已保留你的当前输入，未静默覆盖。请对比后选择处理方式。",
              "Your current input was kept and was not silently overwritten. Compare both versions and choose how to proceed.",
            )}
        </p>
      </header>
      <div className="conflict-compare">
        <article className="conflict-col">
          <h4>{t("你的当前输入", "Your current input")}</h4>
          <div className="conflict-field">
            <span className="conflict-label">{t("标题", "Title")}</span>
            <p className="conflict-title">{conflict.localTitle || t("（无标题）", "(Untitled)")}</p>
          </div>
          <div className="conflict-field">
            <span className="conflict-label">{t("正文", "Body")}</span>
            <pre className="conflict-body">{conflict.localBody || t("（空）", "(Empty)")}</pre>
          </div>
        </article>
        <article className="conflict-col conflict-latest">
          <h4>
            {t(
              `数据库最新版本（v${conflict.latestVersion}）`,
              `Latest database version (v${conflict.latestVersion})`,
            )}
          </h4>
          <div className="conflict-field">
            <span className="conflict-label">{t("标题", "Title")}</span>
            <p className="conflict-title">{conflict.latestTitle || t("（无标题）", "(Untitled)")}</p>
          </div>
          <div className="conflict-field">
            <span className="conflict-label">{t("正文", "Body")}</span>
            <pre className="conflict-body">{conflict.latestBody || t("（空）", "(Empty)")}</pre>
          </div>
        </article>
      </div>
      <div className="conflict-actions">
        <button
          type="button"
          className="btn primary"
          disabled={busy}
          onClick={() => void onKeepMine()}
        >
          {t("保留我的并覆盖保存", "Keep mine and overwrite")}
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => void onAdoptLatest()}
        >
          {t("放弃本地采用最新", "Discard local and use latest")}
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => void onSaveAsNew()}
        >
          {t("另存为新便签", "Save as new note")}
        </button>
      </div>
    </section>
  );
}

export default ConflictBanner;
