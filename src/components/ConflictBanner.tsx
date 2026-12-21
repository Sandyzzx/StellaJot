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
    <section className="conflict-banner" role="alert" aria-label="版本冲突">
      <header className="conflict-head">
        <strong>版本冲突：内容已被其他窗口修改</strong>
        <p>
          {conflict.reason ?? "已保留你的当前输入，未静默覆盖。请对比后选择处理方式。"}
        </p>
      </header>
      <div className="conflict-compare">
        <article className="conflict-col">
          <h4>你的当前输入</h4>
          <div className="conflict-field">
            <span className="conflict-label">标题</span>
            <p className="conflict-title">{conflict.localTitle || "（无标题）"}</p>
          </div>
          <div className="conflict-field">
            <span className="conflict-label">正文</span>
            <pre className="conflict-body">{conflict.localBody || "（空）"}</pre>
          </div>
        </article>
        <article className="conflict-col conflict-latest">
          <h4>数据库最新版本（v{conflict.latestVersion}）</h4>
          <div className="conflict-field">
            <span className="conflict-label">标题</span>
            <p className="conflict-title">{conflict.latestTitle || "（无标题）"}</p>
          </div>
          <div className="conflict-field">
            <span className="conflict-label">正文</span>
            <pre className="conflict-body">{conflict.latestBody || "（空）"}</pre>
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
          保留我的并覆盖保存
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => void onAdoptLatest()}
        >
          放弃本地采用最新
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => void onSaveAsNew()}
        >
          另存为新便签
        </button>
      </div>
    </section>
  );
}

export default ConflictBanner;
