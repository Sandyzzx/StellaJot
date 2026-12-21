import type {
  AssistantActionEdits,
  AssistantActionView,
  AssistantClarify,
  AssistantEvidence,
  AssistantRecordView,
  AssistantScheduleView,
  FactWarning,
  OutboundPreview,
  PrepRelated,
  PrepResult,
  RecallEntry,
  RecallResult,
  TriageCandidate,
} from "../ipc/types";
import {
  candidateScheduleLabel,
  factCategoryLabel,
  factKindSymbol,
  sourceKindLabel,
} from "../lib/agent";

/** 本地确定性事实差异警告（A04）：醒目提示用户复核被删改/弱化的关键事实。 */
export function FactWarnings({ warnings }: { warnings: FactWarning[] }) {
  if (warnings.length === 0) return null;
  return (
    <div className="fact-warnings" role="alert" aria-label="事实差异警告">
      <p className="fact-warnings-title">⚠ 事实差异提示（请复核后再使用）</p>
      <ul>
        {warnings.map((warning, index) => (
          <li key={`${warning.category}-${warning.kind}-${index}`}>
            <span className="fact-badge">
              {factCategoryLabel(warning.category)} · {factKindSymbol(warning.kind)}
            </span>
            <span className="fact-message">{warning.message}</span>
            {warning.original || warning.suggested ? (
              <span className="fact-diff">
                {warning.original ? <del>{warning.original}</del> : null}
                {warning.original && warning.suggested ? <span aria-hidden="true"> → </span> : null}
                {warning.suggested ? <ins>{warning.suggested}</ins> : null}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

export interface ScopeChecklistProps {
  preview: OutboundPreview;
  excludedIds: string[];
  onToggle: (id: string) => void;
  onConfirm: () => void;
  onCancel: () => void;
  busy?: boolean;
  confirmLabel?: string;
}

/** 外发范围核对条：逐条列出将发送的文字与来源，允许剔除条目后再确认（未确认前 0 模型请求）。 */
export function ScopeChecklist({
  preview,
  excludedIds,
  onToggle,
  onConfirm,
  onCancel,
  busy = false,
  confirmLabel = "确认发送",
}: ScopeChecklistProps) {
  const included = preview.items.filter((item) => !item.removable || !excludedIds.includes(item.id));
  const totalChars = included.reduce((sum, item) => sum + item.chars, 0);
  return (
    <section className="agent-scope" aria-label="外发范围核对">
      <header className="agent-scope-head">
        <strong>{preview.scopeSummary}</strong>
        <span className="muted small">
          {" "}
          · 已选 {included.length} 条 · {totalChars} 字 · 未确认前不会发送
        </span>
      </header>
      <ul className="agent-scope-list">
        {preview.items.map((item) => {
          const checked = !item.removable || !excludedIds.includes(item.id);
          return (
            <li key={`${item.kind}:${item.id}`} className={checked ? "" : "is-excluded"}>
              <label className="scope-item">
                <input
                  type="checkbox"
                  aria-label={`发送来源：${item.label}`}
                  checked={checked}
                  disabled={!item.removable || busy}
                  onChange={() => onToggle(item.id)}
                />
                <span className="scope-text">
                  <strong>{item.label}</strong>
                  <span className="scope-excerpt">{item.excerpt}</span>
                  <span className="scope-meta">
                    {item.reason ? `${item.reason} · ` : ""}
                    {item.chars} 字
                  </span>
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      <p className="field-hint">
        只发送上面勾选的文字；截图原图、未选中的便签、历史记录与个人偏好都不会发送。
      </p>
      <div className="agent-scope-actions">
        <button
          type="button"
          className="btn tiny primary"
          disabled={busy || included.length === 0}
          onClick={onConfirm}
        >
          {confirmLabel}
        </button>
        <button type="button" className="btn tiny" disabled={busy} onClick={onCancel}>
          退回编辑
        </button>
      </div>
    </section>
  );
}

export interface TriageCandidateListProps {
  candidates: TriageCandidate[];
  selected: number[];
  onToggle: (index: number) => void;
  disabled?: boolean;
}

/** 分拣候选列表：逐项勾选，未勾选不创建；不静默批量建项。 */
export function TriageCandidateList({
  candidates,
  selected,
  onToggle,
  disabled = false,
}: TriageCandidateListProps) {
  if (candidates.length === 0) {
    return <p className="muted small">没有可新增的候选事项。</p>;
  }
  return (
    <ul className="triage-list" aria-label="分拣候选">
      {candidates.map((candidate, index) => {
        const schedule = candidateScheduleLabel(candidate);
        return (
          <li key={`${candidate.dedupeKey}-${index}`} className="triage-item">
            <label className="triage-check">
              <input
                type="checkbox"
                aria-label={`采纳候选：${candidate.title}`}
                checked={selected.includes(index)}
                disabled={disabled}
                onChange={() => onToggle(index)}
              />
              <span className="triage-main">
                <span className="triage-title">
                  <span
                    className={`kind-badge ${
                      candidate.kind === "event" ? "kind-item" : "kind-attachment"
                    }`}
                  >
                    {candidate.kind === "event" ? "固定事件" : "待办"}
                  </span>
                  {candidate.title}
                </span>
                {schedule ? <span className="triage-schedule">{schedule}</span> : null}
                {candidate.reason ? <span className="triage-reason">{candidate.reason}</span> : null}
              </span>
            </label>
          </li>
        );
      })}
    </ul>
  );
}

/** 回捞结果列表：最多 3 条，带日期、原句引用与「查看来源」。 */
export function RecallList({
  result,
  onOpenSource,
}: {
  result: RecallResult;
  onOpenSource: (entry: RecallEntry) => void;
}) {
  if (result.results.length === 0) {
    return (
      <p className="recall-empty" role="status">
        {result.message ?? "未找到相关记录"}
      </p>
    );
  }
  return (
    <div className="recall-list" aria-label="回捞条目">
      {result.summary ? <p className="recall-summary">{result.summary}</p> : null}
      <ol>
        {result.results.map((entry) => (
          <li key={`${entry.sourceKind}:${entry.sourceId}`} className="recall-item">
            <div className="recall-head">
              <span
                className={`kind-badge ${
                  entry.sourceKind === "note"
                    ? "kind-note"
                    : entry.sourceKind === "item"
                      ? "kind-item"
                      : "kind-attachment"
                }`}
              >
                {sourceKindLabel(entry.sourceKind)}
              </span>
              <span className="recall-date">{entry.date ?? "无日期"}</span>
              <strong className="recall-title">{entry.title}</strong>
              {entry.localOnly ? (
                <span className="local-only-badge" title="仅本地记录不会发送给模型">
                  仅本地 · 不外发
                </span>
              ) : null}
            </div>
            <blockquote className="recall-quote">「{entry.quote}」</blockquote>
            {entry.summary ? <p className="recall-note">{entry.summary}</p> : null}
            <button type="button" className="link-btn" onClick={() => onOpenSource(entry)}>
              查看来源
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}

export interface PrepCardProps {
  prep: PrepResult;
  title?: string;
  selectedSteps?: number[];
  onToggleStep?: (index: number) => void;
  onCopyDraft: (draft: string) => void;
  copied?: boolean;
  onIgnore?: () => void;
  onAccept?: () => void;
  busy?: boolean;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  /** 点击相关原件的「查看来源」时回跳便签/待办/原图。 */
  onOpenSource?: (related: PrepRelated) => void;
}

/** 待办前置建议卡：出现理由、关联原件、可勾选下一步清单与一条不会自动发送的沟通短草稿。 */
export function PrepCard({
  prep,
  title = "准备建议",
  selectedSteps,
  onToggleStep,
  onCopyDraft,
  copied = false,
  onIgnore,
  onAccept,
  busy = false,
  collapsed = false,
  onToggleCollapse,
  onOpenSource,
}: PrepCardProps) {
  return (
    <section className="prep-card" aria-label={title}>
      <header className="prep-head">
        {onToggleCollapse ? (
          <button
            type="button"
            className="link-btn"
            aria-expanded={!collapsed}
            onClick={onToggleCollapse}
          >
            {collapsed ? "展开" : "收起"}
          </button>
        ) : null}
        <span className="ai-tag">✦ 准备</span>
        <span className="prep-why">{prep.whyNow}</span>
      </header>
      {collapsed ? null : (
        <div className="prep-body">
          {prep.related.length > 0 ? (
            <div className="prep-section">
              <h4>相关原件（{prep.related.length}）</h4>
              <ul className="prep-related">
                {prep.related.map((rel) => (
                  <li key={`${rel.sourceKind}:${rel.sourceId}`}>
                    <strong>{rel.title}</strong>
                    {rel.date ? <span className="muted small"> · {rel.date}</span> : null}
                    <p className="prep-related-excerpt">{rel.excerpt}</p>
                    {rel.reason ? <p className="prep-related-reason">出现理由：{rel.reason}</p> : null}
                    {onOpenSource ? (
                      <button
                        type="button"
                        className="link-btn"
                        onClick={() => onOpenSource(rel)}
                      >
                        查看来源
                      </button>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <div className="prep-section">
            <h4>下一步清单</h4>
            <ol className="prep-steps">
              {prep.steps.map((step, index) => (
                <li key={index}>
                  {onToggleStep && selectedSteps ? (
                    <label className="prep-step-check">
                      <input
                        type="checkbox"
                        aria-label={`准备步骤：${step}`}
                        checked={selectedSteps.includes(index)}
                        onChange={() => onToggleStep(index)}
                      />
                      <span>{step}</span>
                    </label>
                  ) : (
                    <span>{step}</span>
                  )}
                </li>
              ))}
            </ol>
          </div>
          <div className="prep-section">
            <h4>沟通短草稿（不会自动发送）</h4>
            <p className="prep-draft">{prep.draftMessage}</p>
            <div className="prep-actions">
              <button
                type="button"
                className="btn tiny primary"
                onClick={() => onCopyDraft(prep.draftMessage)}
              >
                {copied ? "已复制" : "复制草稿"}
              </button>
              {onAccept ? (
                <button type="button" className="btn tiny" disabled={busy} onClick={onAccept}>
                  采纳所选
                </button>
              ) : null}
              {onIgnore ? (
                <button type="button" className="btn tiny" disabled={busy} onClick={onIgnore}>
                  忽略
                </button>
              ) : null}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- 第一阶段：助手临时对话组件

/** 本地检索证据：日期 + 原句 + 来源 + 「查看来源」，仅本地记录带显式标记。 */
export function AssistantEvidenceList({
  evidence,
  onOpenSource,
}: {
  evidence: AssistantEvidence[];
  onOpenSource: (entry: RecallEntry) => void;
}) {
  if (evidence.length === 0) {
    return (
      <p className="recall-empty" role="status">
        未找到相关记录
      </p>
    );
  }
  return (
    <ol className="recall-list assistant-evidence" aria-label="本地检索结果">
      {evidence.map((entry) => (
        <li key={`${entry.sourceKind}:${entry.sourceId}`} className="recall-item">
          <div className="recall-head">
            <span
              className={`kind-badge ${
                entry.sourceKind === "note"
                  ? "kind-note"
                  : entry.sourceKind === "item"
                    ? "kind-item"
                    : "kind-attachment"
              }`}
            >
              {sourceKindLabel(entry.sourceKind)}
            </span>
            <button
              type="button"
              className="link-btn recall-date"
              title="查看来源"
              onClick={() =>
                onOpenSource({
                  sourceKind: entry.sourceKind,
                  sourceId: entry.sourceId,
                  sourceVersion: entry.sourceVersion,
                  title: entry.title,
                  date: entry.date,
                  quote: entry.quote,
                  summary: entry.summary,
                  noteId: entry.noteId,
                  localOnly: entry.localOnly,
                })
              }
            >
              {entry.date ?? "无日期"}
            </button>
            <strong className="recall-title">{entry.title}</strong>
            {entry.localOnly ? (
              <span className="local-only-badge" title="仅本地记录不会发送给模型">
                仅本地 · 不外发
              </span>
            ) : null}
          </div>
          <blockquote className="recall-quote">「{entry.quote}」</blockquote>
          {entry.summary ? <p className="recall-note">{entry.summary}</p> : null}
          <button
            type="button"
            className="link-btn"
            onClick={() =>
              onOpenSource({
                sourceKind: entry.sourceKind,
                sourceId: entry.sourceId,
                sourceVersion: entry.sourceVersion,
                title: entry.title,
                date: entry.date,
                quote: entry.quote,
                summary: entry.summary,
                noteId: entry.noteId,
                localOnly: entry.localOnly,
              })
            }
          >
            查看来源
          </button>
        </li>
      ))}
    </ol>
  );
}

/** 按日查看日程结果。 */
export function AssistantScheduleCard({ schedule }: { schedule: AssistantScheduleView }) {
  return (
    <section className="assistant-schedule" aria-label="按日日程">
      <header className="assistant-card-head">
        <strong>
          {schedule.day}（{schedule.weekday}）
        </strong>
        <span className="muted small">共 {schedule.items.length} 项</span>
      </header>
      {schedule.items.length === 0 ? (
        <p className="muted small">这一天没有日程安排。</p>
      ) : (
        <ul className="assistant-schedule-list">
          {schedule.items.map((item) => (
            <li key={item.id} className={`assistant-schedule-item status-${item.status}`}>
              <span className="recall-date">{item.time ?? "全天"}</span>
              <span className={`kind-badge ${item.kind === "event" ? "kind-item" : "kind-note"}`}>
                {item.kind === "event" ? "固定日程" : "待办"}
              </span>
              <span className="assistant-schedule-title">{item.title}</span>
              {item.status === "done" ? <span className="muted small">已完成</span> : null}
              {item.localOnly ? <span className="local-only-badge">仅本地</span> : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** 读取指定记录结果。 */
export function AssistantRecordCard({ record }: { record: AssistantRecordView }) {
  return (
    <section className="assistant-record" aria-label="读取记录">
      <header className="assistant-card-head">
        <span className={`kind-badge kind-${record.kind === "note" ? "note" : "item"}`}>
          {sourceKindLabel(record.kind)}
        </span>
        <strong>{record.title}</strong>
        {record.date ? <span className="recall-date">{record.date}</span> : null}
        {record.localOnly ? <span className="local-only-badge">仅本地 · 不外发</span> : null}
      </header>
      <p className="assistant-record-body">{record.body || "（空）"}</p>
      {record.details.length > 0 ? (
        <ul className="assistant-record-details">
          {record.details.map((line, index) => (
            <li key={index} className="muted small">
              {line}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/** 歧义澄清 / 目标选择（单选或多选）。 */
export function AssistantClarifyCard({
  clarify,
  selected,
  disabled,
  onToggle,
  onSubmit,
}: {
  clarify: AssistantClarify;
  selected: string[];
  disabled?: boolean;
  onToggle: (key: string) => void;
  onSubmit: () => void;
}) {
  return (
    <section className="assistant-clarify" aria-label="需要选择目标">
      <p className="assistant-clarify-reason">{clarify.reason}</p>
      {clarify.options.length > 0 ? (
        <ul className="assistant-clarify-options">
          {clarify.options.map((option) => {
            const key = `${option.kind}:${option.id}`;
            const checked = selected.includes(key);
            return (
              <li key={key}>
                <label className="triage-check">
                  <input
                    type={clarify.multiSelect ? "checkbox" : "radio"}
                    name={`clarify-${clarify.actionKind ?? "target"}`}
                    aria-label={`选择目标：${option.title}`}
                    checked={checked}
                    disabled={disabled}
                    onChange={() => onToggle(key)}
                  />
                  <span className="triage-main">
                    <span className="triage-title">
                      <span className={`kind-badge ${option.kind === "item" ? "kind-item" : "kind-note"}`}>
                        {sourceKindLabel(option.kind)}
                      </span>
                      {option.title}
                    </span>
                    <span className="triage-schedule">
                      {[option.date, option.time].filter(Boolean).join(" ") || option.excerpt || ""}
                    </span>
                    {option.localOnly ? <span className="local-only-badge">仅本地</span> : null}
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      ) : null}
      {clarify.options.length > 0 ? (
        <div className="agent-result-actions">
          <button
            type="button"
            className="btn tiny primary"
            disabled={disabled || selected.length === 0}
            onClick={onSubmit}
          >
            {clarify.actionKind === "delete_records" ? "预览删除清单" : "继续"}
          </button>
        </div>
      ) : null}
    </section>
  );
}

function weekdayCnFromIso(day: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  const value = new Date(Date.UTC(year, month - 1, date));
  if (
    Number.isNaN(value.getTime()) ||
    value.getUTCFullYear() !== year ||
    value.getUTCMonth() !== month - 1 ||
    value.getUTCDate() !== date
  ) {
    return null;
  }
  return ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][value.getUTCDay()] ?? null;
}

/** 待确认写入提案卡片：可编辑字段 + 完整日期/改动预览 + 单独确认 / 取消 / 重新预览。 */
export function AssistantActionCard({
  action,
  edits,
  accepted,
  cancelled,
  busy,
  stale,
  message,
  onEdit,
  onConfirm,
  onCancel,
  onRefresh,
}: {
  action: AssistantActionView;
  edits: AssistantActionEdits;
  accepted?: boolean;
  cancelled?: boolean;
  busy?: boolean;
  stale?: boolean;
  message?: string | null;
  onEdit: (patch: Partial<AssistantActionEdits>) => void;
  onConfirm: () => void;
  onCancel: () => void;
  onRefresh?: () => void;
}) {
  const editable = action.actionKind === "create_item" || action.actionKind === "update_item";
  const noteEditable = action.actionKind === "create_note";
  const titleValue = edits.title ?? action.title ?? "";
  const dayValue = edits.day ?? action.day ?? "";
  const timeValue = edits.time ?? action.time ?? "";
  const remindValue = edits.remind ?? action.remind ?? false;
  const bodyValue = edits.body ?? action.body ?? "";
  const localOnlyValue = edits.localOnly ?? action.localOnly ?? false;
  const pending = action.status === "pending" && !accepted && !cancelled;
  const edited = Object.keys(edits).length > 0;
  const liveDay = editable ? (edits.day ?? action.day ?? "") : (action.day ?? "");
  const liveTime = editable ? (edits.time ?? action.time ?? "") : (action.time ?? "");
  const liveWeekday = liveDay ? weekdayCnFromIso(liveDay) : null;
  const liveDateLabel = liveDay
    ? `${liveDay}${liveWeekday ? `（${liveWeekday}）` : ""}${liveTime.trim() ? liveTime.trim() : ""}`
    : action.fullDateLabel;
  return (
    <section className="assistant-action-card" aria-label="待确认操作">
      <header className="assistant-card-head">
        <span className="ai-tag">✦ 待确认操作</span>
        <strong>{edited ? (noteEditable ? "保存便签" : titleValue) : action.summary}</strong>
      </header>
      {action.targets.length > 0 && (action.actionKind === "update_item" || action.actionKind === "complete_item" || action.actionKind === "delete_records") ? (
        <ul className="assistant-action-targets" aria-label="操作目标">
          {action.targets.map((target) => (
            <li key={`${target.kind}:${target.id}`}>
              <span className={`kind-badge ${target.kind === "item" ? "kind-item" : "kind-note"}`}>
                {sourceKindLabel(target.kind)}
              </span>
              <strong>{target.title}</strong>
              <span className="muted small">
                {" "}
                · v{target.version}
                {target.date ? ` · ${target.date}` : ""}
                {target.time ? ` ${target.time}` : ""}
              </span>
              {target.localOnly ? <span className="local-only-badge">仅本地</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {noteEditable ? (
        <div className="assistant-action-fields">
          <label className="field">
            <span>便签内容</span>
            <textarea
              aria-label="便签内容"
              rows={3}
              value={bodyValue}
              disabled={!pending || busy}
              onChange={(event) => onEdit({ body: event.target.value })}
            />
          </label>
          <label className="assistant-inline-check">
            <input
              type="checkbox"
              aria-label="仅本地保存"
              checked={localOnlyValue}
              disabled={!pending || busy}
              onChange={(event) => onEdit({ localOnly: event.target.checked })}
            />
            <span>仅本地保存（不会发送给模型）</span>
          </label>
        </div>
      ) : null}
      {editable ? (
        <div className="assistant-action-fields">
          <label className="field">
            <span>标题</span>
            <input
              type="text"
              aria-label="待办标题"
              value={titleValue}
              disabled={!pending || busy}
              onChange={(event) => onEdit({ title: event.target.value })}
            />
          </label>
          <div className="assistant-action-row">
            <label className="field">
              <span>日期</span>
              <input
                type="date"
                aria-label="日期"
                value={dayValue}
                disabled={!pending || busy}
                onChange={(event) => onEdit({ day: event.target.value })}
              />
            </label>
            <label className="field">
              <span>时间</span>
              <input
                type="time"
                aria-label="时间"
                value={timeValue}
                disabled={!pending || busy}
                onChange={(event) => onEdit({ time: event.target.value })}
              />
            </label>
          </div>
          <label className="assistant-inline-check">
            <input
              type="checkbox"
              aria-label="开启提醒"
              checked={remindValue}
              disabled={!pending || busy}
              onChange={(event) => onEdit({ remind: event.target.checked })}
            />
            <span>开启提醒</span>
          </label>
        </div>
      ) : null}
      {liveDateLabel ? (
        <p className="assistant-action-date" data-testid="action-full-date">
          完整日期与时间：<strong>{liveDateLabel}</strong>
        </p>
      ) : null}
      {!edited && action.changes.length > 0 ? (
        <ul className="proposal-diff assistant-action-changes" aria-label="改动预览">
          {action.changes.map((change, index) => (
            <li key={`${change.field}-${index}`}>
              <span className="diff-field">{change.field}</span>
              <span className="diff-before">{change.before}</span>
              <span className="diff-arrow" aria-hidden="true">
                →
              </span>
              <span className="diff-after">{change.after}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {!edited && action.previewLines.length > 0 ? (
        <ul className="assistant-action-preview">
          {action.previewLines.map((line, index) => (
            <li key={index}>{line}</li>
          ))}
        </ul>
      ) : null}
      {action.note ? <p className="field-hint">{action.note}</p> : null}
      {accepted ? (
        <p className="inline-status" role="status">
          已执行：{message ?? action.summary}
        </p>
      ) : cancelled ? (
        <p className="inline-status" role="status">
          已取消，未更改便签或日程。
        </p>
      ) : (
        <div className="agent-result-actions">
          <button
            type="button"
            className="btn tiny primary"
            disabled={busy || !pending || stale}
            onClick={onConfirm}
          >
            确认执行
          </button>
          <button
            type="button"
            className="btn tiny"
            disabled={busy || !pending}
            onClick={onCancel}
          >
            取消
          </button>
          {stale && onRefresh ? (
            <button type="button" className="btn tiny" disabled={busy} onClick={onRefresh}>
              重新预览
            </button>
          ) : null}
        </div>
      )}
      {message && !accepted && !cancelled ? (
        <p className="inline-status" role="status">
          {message}
        </p>
      ) : null}
    </section>
  );
}
