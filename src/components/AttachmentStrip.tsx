import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../ipc/client";
import {
  newOperationId,
  type AgentResult,
  type AiMode,
  type Attachment,
  type OcrLine,
  type SuggestionPause,
} from "../ipc/types";
import { newRequestId } from "../lib/agent";
import { errorText, parseJsonSafe } from "../lib/errors";
import { TriageCandidateList } from "./AgentParts";

export interface AttachmentStripProps {
  attachments: Attachment[];
  onRefresh: () => void | Promise<void>;
  onError?: (message: string) => void;
  aiMode?: AiMode;
  noteId?: string | null;
  onProposalCreated?: () => void | Promise<void>;
}

interface OcrTriageState {
  attachmentId: string;
  text: string;
  phase: "editing" | "loading" | "result" | "error";
  requestId?: string;
  result?: AgentResult;
  selected?: number[];
  message?: string;
  adopted?: boolean;
  ignored?: boolean;
}

interface PreviewState {
  dataUrl: string;
  mimeType: string;
  relPath: string;
}

const STATUS_LABEL: Record<string, string> = {
  queued: "OCR 排队中",
  running: "OCR 识别中…",
  done: "已识别",
  empty: "无文字",
  failed: "识别失败",
  cancelled: "已取消",
  skipped: "未识别",
};

function ocrTextOf(attachment: Attachment): string {
  return attachment.ocrEdited ?? attachment.ocrRaw ?? "";
}

function parseLines(linesJson: string | null): OcrLine[] {
  const parsed = parseJsonSafe<unknown>(linesJson, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is OcrLine => {
    if (typeof item !== "object" || item === null) return false;
    const line = item as Partial<OcrLine>;
    return (
      typeof line.text === "string" &&
      Array.isArray(line.box) &&
      line.box.every(
        (point) =>
          Array.isArray(point) &&
          point.length >= 2 &&
          typeof point[0] === "number" &&
          typeof point[1] === "number",
      )
    );
  });
}

function linesBounds(lines: OcrLine[]): { width: number; height: number } {
  let maxX = 0;
  let maxY = 0;
  for (const line of lines) {
    for (const [x, y] of line.box) {
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  return { width: maxX || 1000, height: maxY || 1000 };
}

/**
 * 截图附件条（§6.2）：限高 110px 缩略图、OCR 状态、默认折叠文字条
 * 「已提取文字 · 展开 · 复制 · 重新识别」、原图查看器与识别行框叠加。
 */
export function AttachmentStrip({
  attachments,
  onRefresh,
  onError,
  aiMode = "local",
  noteId,
  onProposalCreated,
}: AttachmentStripProps) {
  const [triage, setTriage] = useState<OcrTriageState | null>(null);
  const [previews, setPreviews] = useState<Record<string, PreviewState | "error">>({});
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editText, setEditText] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [viewerId, setViewerId] = useState<string | null>(null);
  const [highlightIndex, setHighlightIndex] = useState<number | null>(null);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);

  const signature = attachments.map((item) => `${item.id}:${item.version}:${item.ocrStatus}`).join("|");

  useEffect(() => {
    let alive = true;
    const load = async () => {
      for (const attachment of attachments) {
        if (previews[attachment.id] && previews[attachment.id] !== "error") continue;
        try {
          const preview = await api.readAttachmentPreview(attachment.id);
          if (!alive) return;
          setPreviews((previous) => ({ ...previous, [attachment.id]: preview }));
        } catch {
          if (!alive) return;
          setPreviews((previous) => ({ ...previous, [attachment.id]: "error" }));
        }
      }
    };
    void load();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);

  const viewerAttachment = useMemo(
    () => attachments.find((item) => item.id === viewerId) ?? null,
    [attachments, viewerId],
  );
  const viewerLines = useMemo(
    () => parseLines(viewerAttachment?.linesJson ?? null),
    [viewerAttachment],
  );
  const viewerBounds = useMemo(() => linesBounds(viewerLines), [viewerLines]);

  const openViewer = (attachment: Attachment) => {
    setViewerId(attachment.id);
    setHighlightIndex(null);
    setNatural(null);
  };

  const triggerRerun = useCallback(
    async (attachment: Attachment) => {
      setBusyId(attachment.id);
      setStatusNote(null);
      try {
        await api.triggerOcr(newOperationId(), attachment.id);
        await api.runOcrJobs(4).catch(() => undefined);
        await onRefresh();
        setStatusNote("已重新提交 OCR");
      } catch (err) {
        const message = `重新识别失败：${errorText(err)}`;
        setStatusNote(message);
        onError?.(message);
      } finally {
        setBusyId(null);
      }
    },
    [onError, onRefresh],
  );

  const saveEdit = useCallback(
    async (attachment: Attachment) => {
      const text = editText[attachment.id] ?? ocrTextOf(attachment);
      setBusyId(attachment.id);
      try {
        await api.updateOcrText(newOperationId(), attachment.id, attachment.version, text);
        await onRefresh();
        setStatusNote("OCR 文字修订已保存");
      } catch (err) {
        const message = `保存修订失败：${errorText(err)}`;
        setStatusNote(message);
        onError?.(message);
      } finally {
        setBusyId(null);
      }
    },
    [editText, onError, onRefresh],
  );

  const copyText = useCallback(
    async (attachment: Attachment) => {
      const text = ocrTextOf(attachment);
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
          setStatusNote("已复制识别文字");
        } else {
          setStatusNote("剪贴板不可用，请手动选择文字复制");
        }
      } catch {
        setStatusNote("复制失败，请手动选择文字复制");
      }
    },
    [],
  );

  // 纯本地模式或切换模式时立即关闭确认区并取消在途请求。
  useEffect(() => {
    if (aiMode === "local") {
      setTriage((previous) => {
        if (previous?.phase === "loading" && previous.requestId) {
          void api.cancelAgentRequest(previous.requestId).catch(() => undefined);
        }
        return null;
      });
    }
  }, [aiMode]);

  const openOcrTriage = (attachment: Attachment) => {
    if (aiMode === "local") return;
    const seeded = editText[attachment.id] ?? ocrTextOf(attachment);
    setTriage({ attachmentId: attachment.id, text: seeded, phase: "editing" });
  };

  const submitOcrTriage = async (attachmentId: string, text: string, requestId?: string) => {
    const trimmed = text.trim();
    if (!trimmed) {
      setTriage((previous) => (previous ? { ...previous, phase: "editing" } : previous));
      return;
    }
    const id = requestId ?? newRequestId();
    setTriage({ attachmentId, text, phase: "loading", requestId: id });
    try {
      // 仅发送用户确认后的纯文字 OCR 文本；原图字节与 base64 绝不进入请求。
      const result = await api.agentTriage({
        requestId: id,
        trigger: "explicit",
        task: "triage",
        attachmentId,
        ocrTextOverride: trimmed,
        noteId: noteId ?? undefined,
        origin: "ocr",
      });
      if (result.status === "cancelled" || result.status === "discarded") {
        setTriage({
          attachmentId,
          text,
          phase: "error",
          message: result.message ?? "原文已保留，暂时无法处理",
        });
        return;
      }
      if (result.triage) {
        setTriage({
          attachmentId,
          text,
          phase: "result",
          requestId: id,
          result,
          selected: result.triage.candidates.map((_, index) => index),
        });
        if (result.proposalId) await onProposalCreated?.();
      } else {
        setTriage({
          attachmentId,
          text,
          phase: "error",
          message: result.message ?? "未识别到可拆入的事项",
        });
      }
    } catch (err) {
      setTriage({
        attachmentId,
        text,
        phase: "error",
        message: errorText(err),
      });
    }
  };

  const adoptOcrTriage = async (state: OcrTriageState) => {
    const result = state.result;
    const selected = state.selected ?? [];
    const proposalId = result?.proposalId ?? result?.triage?.proposalId;
    if (!result || !proposalId) return;
    if (selected.length === 0) {
      setStatusNote("请至少勾选一项候选");
      return;
    }
    const opId = newOperationId();
    try {
      const adopted = await api.adoptTriageCandidates(
        opId,
        proposalId,
        result.proposalBaseVersion ?? 0,
        selected,
      );
      setTriage((previous) => (previous ? { ...previous, adopted: true } : previous));
      setStatusNote(
        `已采纳 ${adopted.items.length} 项${
          adopted.skippedDuplicates > 0 ? `（跳过重复 ${adopted.skippedDuplicates} 项）` : ""
        }`,
      );
      await onProposalCreated?.();
    } catch (err) {
      const message = `采纳失败：${errorText(err)}`;
      setStatusNote(message);
      onError?.(message);
    }
  };

  const ignoreOcrTriage = async (state: OcrTriageState) => {
    const result = state.result;
    const proposalId = result?.proposalId ?? result?.triage?.proposalId;
    if (!result || !proposalId) return;
    try {
      await api.ignoreProposal(
        newOperationId(),
        proposalId,
        result.proposalBaseVersion ?? 0,
      );
      setTriage((previous) => (previous ? { ...previous, ignored: true } : previous));
      await onProposalCreated?.();
      let paused: SuggestionPause | null = null;
      try {
        const list = await api.getAssistantPauses();
        paused = list.find((item) => item.kind === "triage" && item.paused) ?? null;
      } catch {
        paused = null;
      }
      setStatusNote(
        paused
          ? "已忽略本次分拣建议；同类主动建议连续忽略 3 次，已暂缓 7 天"
          : "已忽略本次分拣建议",
      );
    } catch (err) {
      const message = `忽略失败：${errorText(err)}`;
      setStatusNote(message);
      onError?.(message);
    }
  };

  if (attachments.length === 0) return null;
  const triageAttachment = triage
    ? attachments.find((item) => item.id === triage.attachmentId) ?? null
    : null;

  return (
    <section className="attachment-strip" aria-label="截图附件">
      {attachments.map((attachment) => {
        const preview = previews[attachment.id];
        const text = ocrTextOf(attachment);
        const hasText = text.trim().length > 0;
        const expanded = expandedId === attachment.id;
        const busy = busyId === attachment.id;
        const status = attachment.ocrStatus;
        return (
          <article key={attachment.id} className={`attachment-item status-${status}`}>
            <div className="attachment-main">
              <button
                type="button"
                className="attachment-thumb"
                aria-label={`查看原图 ${attachment.relPath}`}
                onClick={() => openViewer(attachment)}
              >
                {preview && preview !== "error" ? (
                  <img src={preview.dataUrl} alt={`截图 ${attachment.relPath}`} />
                ) : (
                  <span className="thumb-fallback">{preview === "error" ? "原图不可用" : "加载中…"}</span>
                )}
              </button>
              <div className="attachment-meta">
                <span className={`ocr-badge ocr-${status}`}>{STATUS_LABEL[status] ?? status}</span>
                {attachment.modelVersion ? (
                  <span className="attachment-model">{attachment.modelVersion}</span>
                ) : null}
                {attachment.ocrEdited ? <span className="edited-badge">人工修订</span> : null}
              </div>
            </div>

            {(status === "done" || hasText) && status !== "failed" ? (
              <div className="ocr-collapse">
                <div className="ocr-bar">
                  <span className="ocr-bar-label">{hasText ? "已提取文字" : "无文字"}</span>
                  <button
                    type="button"
                    className="link-btn"
                    aria-expanded={expanded}
                    onClick={() => {
                      setExpandedId(expanded ? null : attachment.id);
                      setEditText((previous) => ({ ...previous, [attachment.id]: previous[attachment.id] ?? text }));
                    }}
                  >
                    {expanded ? "收起" : "展开"}
                  </button>
                  <button type="button" className="link-btn" onClick={() => void copyText(attachment)}>
                    复制
                  </button>
                  <button
                    type="button"
                    className="link-btn"
                    disabled={busy}
                    onClick={() => void triggerRerun(attachment)}
                  >
                    重新识别
                  </button>
                  {aiMode !== "local" ? (
                    <button
                      type="button"
                      className="link-btn ai-link"
                      onClick={() => openOcrTriage(attachment)}
                    >
                      ✦ 拆入日程
                    </button>
                  ) : null}
                </div>
                {expanded ? (
                  <div className="ocr-editor">
                    <textarea
                      aria-label="OCR 文字修订"
                      rows={3}
                      value={editText[attachment.id] ?? text}
                      onChange={(event) =>
                        setEditText((previous) => ({
                          ...previous,
                          [attachment.id]: event.target.value,
                        }))
                      }
                    />
                    <div className="ocr-editor-actions">
                      <button
                        type="button"
                        className="btn tiny primary"
                        disabled={busy}
                        onClick={() => void saveEdit(attachment)}
                      >
                        保存修订
                      </button>
                      <button type="button" className="btn tiny" onClick={() => void copyText(attachment)}>
                        复制文字
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {status === "failed" ? (
              <div className="ocr-failure" role="alert">
                <span>识别失败，原图已保留</span>
                <div className="ocr-failure-actions">
                  <button
                    type="button"
                    className="btn tiny"
                    disabled={busy}
                    onClick={() => void triggerRerun(attachment)}
                  >
                    重试
                  </button>
                  <button
                    type="button"
                    className="btn tiny"
                    onClick={() => {
                      setExpandedId(attachment.id);
                      setEditText((previous) => ({ ...previous, [attachment.id]: previous[attachment.id] ?? text }));
                    }}
                  >
                    手动录入
                  </button>
                </div>
                {expanded ? (
                  <div className="ocr-editor">
                    <textarea
                      aria-label="OCR 文字修订"
                      rows={3}
                      value={editText[attachment.id] ?? text}
                      onChange={(event) =>
                        setEditText((previous) => ({
                          ...previous,
                          [attachment.id]: event.target.value,
                        }))
                      }
                    />
                    <div className="ocr-editor-actions">
                      <button
                        type="button"
                        className="btn tiny primary"
                        disabled={busy}
                        onClick={() => void saveEdit(attachment)}
                      >
                        保存修订
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {status === "skipped" || status === "cancelled" || status === "empty" ? (
              <div className="ocr-bar">
                <span className="ocr-bar-label">
                  {status === "empty" ? "未识别到文字" : status === "skipped" ? "自动 OCR 已关闭" : "识别已取消"}
                </span>
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => {
                    setExpandedId(attachment.id);
                    setEditText((previous) => ({ ...previous, [attachment.id]: previous[attachment.id] ?? text }));
                  }}
                >
                  手动录入
                </button>
                <button
                  type="button"
                  className="link-btn"
                  disabled={busy}
                  onClick={() => void triggerRerun(attachment)}
                >
                  重新识别
                </button>
              </div>
            ) : null}
          </article>
        );
      })}

      {triage && triageAttachment ? (
        <section className="ocr-triage-panel" aria-label="OCR 文本分拣确认">
          <header className="ocr-triage-head">
            <strong>将发送以下识别文字（不含原图）</strong>
            <span className="muted small"> · {triageAttachment.relPath}</span>
          </header>
          {triage.phase === "editing" || triage.phase === "loading" ? (
            <>
              <textarea
                className="ocr-triage-text"
                aria-label="待发送的识别文字"
                rows={3}
                value={triage.text}
                disabled={triage.phase === "loading"}
                onChange={(event) =>
                  setTriage((previous) =>
                    previous ? { ...previous, text: event.target.value } : previous,
                  )
                }
              />
              <p className="field-hint">
                只发送上面这段纯文字；截图原图与任何 base64 图片数据都不会离开本机。可删改后确认。
              </p>
              <div className="ocr-triage-actions">
                <button
                  type="button"
                  className="btn tiny primary"
                  disabled={triage.phase === "loading" || !triage.text.trim()}
                  onClick={() =>
                    void submitOcrTriage(triage.attachmentId, triage.text, triage.requestId)
                  }
                >
                  {triage.phase === "loading" ? "正在分拣…" : "确认分拣"}
                </button>
                <button
                  type="button"
                  className="btn tiny"
                  onClick={() => {
                    if (triage.phase === "loading" && triage.requestId) {
                      void api.cancelAgentRequest(triage.requestId).catch(() => undefined);
                    }
                    setTriage(null);
                  }}
                >
                  取消
                </button>
              </div>
            </>
          ) : null}

          {triage.phase === "error" ? (
            <div className="agent-failure" role="alert">
              <p className="agent-failure-title">原文已保留，暂时无法处理</p>
              <p className="agent-failure-reason">{triage.message}</p>
              <div className="ai-notice-actions">
                <button
                  type="button"
                  className="btn tiny primary"
                  onClick={() => void submitOcrTriage(triage.attachmentId, triage.text)}
                >
                  重试
                </button>
                <button type="button" className="btn tiny" onClick={() => setTriage(null)}>
                  关闭
                </button>
              </div>
            </div>
          ) : null}

          {triage.phase === "result" && triage.result?.triage ? (
            <div className="ocr-triage-result">
              <p className="agent-result-head">
                <span className="ai-tag">✦ 分拣</span>
                <span className="muted small">
                  {triage.result.triage.summary ||
                    `识别到 ${triage.result.triage.candidates.length} 项候选`}
                  {triage.result.triage.deduplicated > 0
                    ? ` · 已去重 ${triage.result.triage.deduplicated} 项`
                    : ""}
                </span>
              </p>
              <TriageCandidateList
                candidates={triage.result.triage.candidates}
                selected={triage.selected ?? []}
                disabled={Boolean(triage.adopted || triage.ignored)}
                onToggle={(index) =>
                  setTriage((previous) => {
                    if (!previous) return previous;
                    const selected = previous.selected ?? [];
                    return {
                      ...previous,
                      selected: selected.includes(index)
                        ? selected.filter((value) => value !== index)
                        : [...selected, index],
                    };
                  })
                }
              />
              {triage.adopted ? (
                <p className="inline-status" role="status">
                  已采纳所选候选并创建对应待办。
                </p>
              ) : triage.ignored ? (
                <p className="inline-status" role="status">
                  已忽略本次分拣建议。
                </p>
              ) : null}
              <div className="ocr-triage-actions">
                {!triage.adopted &&
                !triage.ignored &&
                triage.result.triage.candidates.length > 0 &&
                (triage.result.proposalId ?? triage.result.triage.proposalId) ? (
                  <>
                    <button
                      type="button"
                      className="btn tiny primary"
                      disabled={(triage.selected ?? []).length === 0}
                      onClick={() => void adoptOcrTriage(triage)}
                    >
                      采纳所选
                    </button>
                    <button
                      type="button"
                      className="btn tiny"
                      onClick={() => void ignoreOcrTriage(triage)}
                    >
                      忽略
                    </button>
                  </>
                ) : null}
                <button type="button" className="btn tiny" onClick={() => setTriage(null)}>
                  关闭
                </button>
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      {statusNote ? (
        <p className="attachment-status-note" role="status">
          {statusNote}
        </p>
      ) : null}

      {viewerAttachment ? (
        <div
          className="modal-backdrop"
          role="presentation"
          onClick={() => setViewerId(null)}
        >
          <div
            className="modal image-viewer"
            role="dialog"
            aria-modal="true"
            aria-label="原图查看器"
            onClick={(event) => event.stopPropagation()}
          >
            <header className="modal-head">
              <div>
                <strong>原图查看</strong>
                <span className="muted"> · {viewerAttachment.relPath}</span>
              </div>
              <button type="button" className="btn tiny" onClick={() => setViewerId(null)}>
                关闭
              </button>
            </header>
            {(() => {
              const preview = previews[viewerAttachment.id];
              if (!preview || preview === "error") {
                return <p className="muted">原图暂不可用。</p>;
              }
              const boxWidth = natural?.width || viewerBounds.width;
              const boxHeight = natural?.height || viewerBounds.height;
              return (
                <div className="viewer-body">
                  <figure className="viewer-figure">
                    <img
                      src={preview.dataUrl}
                      alt="原图"
                      onLoad={(event) => {
                        const image = event.currentTarget;
                        if (image.naturalWidth > 0 && image.naturalHeight > 0) {
                          setNatural({ width: image.naturalWidth, height: image.naturalHeight });
                        }
                      }}
                    />
                    {viewerLines.length > 0 ? (
                      <svg
                        className="ocr-overlay"
                        viewBox={`0 0 ${boxWidth} ${boxHeight}`}
                        preserveAspectRatio="none"
                        aria-hidden="true"
                      >
                        {viewerLines.map((line, index) => (
                          <polygon
                            key={index}
                            points={line.box.map(([x, y]) => `${x},${y}`).join(" ")}
                            className={`ocr-box ${highlightIndex === index ? "highlighted" : ""}`}
                            data-line-index={index}
                            data-highlighted={highlightIndex === index ? "true" : "false"}
                            onClick={() => setHighlightIndex(index)}
                          />
                        ))}
                      </svg>
                    ) : null}
                  </figure>
                  {viewerLines.length > 0 ? (
                    <ol className="viewer-lines" aria-label="识别文字行">
                      {viewerLines.map((line, index) => (
                        <li key={index}>
                          <button
                            type="button"
                            className={`line-btn ${highlightIndex === index ? "active" : ""}`}
                            aria-pressed={highlightIndex === index}
                            onClick={() => setHighlightIndex(index)}
                          >
                            <span className="line-index">{index + 1}</span>
                            <span>{line.text}</span>
                          </button>
                        </li>
                      ))}
                    </ol>
                  ) : (
                    <p className="muted">这张截图还没有可叠加的识别行框。</p>
                  )}
                </div>
              );
            })()}
          </div>
        </div>
      ) : null}
    </section>
  );
}

export default AttachmentStrip;
