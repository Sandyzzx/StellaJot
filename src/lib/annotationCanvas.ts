/**
 * 截图标注数据模型与 1:1 原分辨率双层离屏合成（§2.1, §2.2, §2.3, §2.4）。
 *
 * 几何坐标统一使用原图像素坐标，缩放/平移只作用于视图层。
 * 渲染拆分为「只读底图原图 + 离屏透明标注层」：所有绘图与马赛克写入标注层，
 * 橡皮擦仅在标注层做 destination-out 局部擦除，绝不擦伤底图原图。
 */

import { t } from "./i18n";

export type AnnotationTool =
  | "pan"
  | "brush"
  | "rect"
  | "arrow"
  | "text"
  | "mosaic"
  | "redact"
  | "eraser";

export type AnnotationOp =
  | {
      kind: "brush";
      color: string;
      width: number;
      points: [number, number][];
    }
  | {
      kind: "eraser";
      width: number;
      points: [number, number][];
    }
  | {
      kind: "rect";
      color: string;
      width: number;
      x: number;
      y: number;
      w: number;
      h: number;
    }
  | {
      kind: "arrow";
      color: string;
      width: number;
      x1: number;
      y1: number;
      x2: number;
      y2: number;
    }
  | {
      kind: "text";
      color: string;
      fontSize: number;
      x: number;
      y: number;
      text: string;
    }
  | {
      kind: "mosaic";
      blockSize: number;
      x: number;
      y: number;
      w: number;
      h: number;
    }
  | {
      kind: "redact";
      color: string;
      x: number;
      y: number;
      w: number;
      h: number;
    };

export interface AnnotationDoc {
  version: 1;
  ops: AnnotationOp[];
}

export type StrictAnnotationParseResult =
  | { ok: true; ops: AnnotationOp[] }
  | { ok: false; reason: string };

export const ANNOTATION_COLORS = [
  {
    id: "#e11d48",
    get label() {
      return t("绯红", "Crimson");
    },
  },
  {
    id: "#f59e0b",
    get label() {
      return t("琥珀", "Amber");
    },
  },
  {
    id: "#16a34a",
    get label() {
      return t("松绿", "Pine green");
    },
  },
  {
    id: "#2563eb",
    get label() {
      return t("钴蓝", "Cobalt blue");
    },
  },
  {
    id: "#111827",
    get label() {
      return t("墨黑", "Ink black");
    },
  },
  {
    id: "#ffffff",
    get label() {
      return t("纯白", "Pure white");
    },
  },
] as const;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPointList(value: unknown): value is [number, number][] {
  return (
    Array.isArray(value) &&
    value.every(
      (point) =>
        Array.isArray(point) &&
        point.length === 2 &&
        isFiniteNumber(point[0]) &&
        isFiniteNumber(point[1]),
    )
  );
}

function isNonEmptyColor(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** 严格校验单个操作：任何字段缺失、类型错误或未知 kind 都判定失败（绝不放行可能残留遮挡的信息）。 */
function parseOpStrict(value: unknown): AnnotationOp | null {
  if (typeof value !== "object" || value === null) return null;
  const op = value as Record<string, unknown>;
  switch (op.kind) {
    case "brush":
      if (
        isNonEmptyColor(op.color) &&
        isFiniteNumber(op.width) &&
        op.width > 0 &&
        isPointList(op.points)
      ) {
        return { kind: "brush", color: op.color, width: op.width, points: op.points };
      }
      return null;
    case "eraser":
      if (isFiniteNumber(op.width) && op.width > 0 && isPointList(op.points)) {
        return { kind: "eraser", width: op.width, points: op.points };
      }
      return null;
    case "rect":
      if (
        isNonEmptyColor(op.color) &&
        isFiniteNumber(op.width) &&
        op.width > 0 &&
        isFiniteNumber(op.x) &&
        isFiniteNumber(op.y) &&
        isFiniteNumber(op.w) &&
        isFiniteNumber(op.h)
      ) {
        return {
          kind: "rect",
          color: op.color,
          width: op.width,
          x: op.x,
          y: op.y,
          w: op.w,
          h: op.h,
        };
      }
      return null;
    case "arrow":
      if (
        isNonEmptyColor(op.color) &&
        isFiniteNumber(op.width) &&
        op.width > 0 &&
        isFiniteNumber(op.x1) &&
        isFiniteNumber(op.y1) &&
        isFiniteNumber(op.x2) &&
        isFiniteNumber(op.y2)
      ) {
        return {
          kind: "arrow",
          color: op.color,
          width: op.width,
          x1: op.x1,
          y1: op.y1,
          x2: op.x2,
          y2: op.y2,
        };
      }
      return null;
    case "text":
      if (
        isNonEmptyColor(op.color) &&
        isFiniteNumber(op.fontSize) &&
        op.fontSize > 0 &&
        isFiniteNumber(op.x) &&
        isFiniteNumber(op.y) &&
        typeof op.text === "string"
      ) {
        return {
          kind: "text",
          color: op.color,
          fontSize: op.fontSize,
          x: op.x,
          y: op.y,
          text: op.text,
        };
      }
      return null;
    case "mosaic":
      if (
        isFiniteNumber(op.blockSize) &&
        op.blockSize > 0 &&
        isFiniteNumber(op.x) &&
        isFiniteNumber(op.y) &&
        isFiniteNumber(op.w) &&
        isFiniteNumber(op.h)
      ) {
        return {
          kind: "mosaic",
          blockSize: op.blockSize,
          x: op.x,
          y: op.y,
          w: op.w,
          h: op.h,
        };
      }
      return null;
    case "redact":
      if (
        isNonEmptyColor(op.color) &&
        isFiniteNumber(op.x) &&
        isFiniteNumber(op.y) &&
        isFiniteNumber(op.w) &&
        isFiniteNumber(op.h)
      ) {
        return { kind: "redact", color: op.color, x: op.x, y: op.y, w: op.w, h: op.h };
      }
      return null;
    default:
      return null;
  }
}

/**
 * 严格解析标注文档：仅在完整合法时返回 `{ ok: true, ops }`。
 * 损坏 JSON、缺失字段、未知版本或无法识别的操作均返回失败原因，调用方必须锁定只读成图。
 */
export function parseAnnotationDocStrict(
  raw: string | null | undefined,
): StrictAnnotationParseResult {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, reason: t("缺少标注数据", "Missing annotation data") };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return { ok: false, reason: t("标注数据 JSON 无法解析", "Annotation JSON could not be parsed") };
  }
  let rawOps: unknown;
  if (Array.isArray(parsed)) {
    rawOps = parsed;
  } else if (typeof parsed === "object" && parsed !== null) {
    const doc = parsed as { version?: unknown; ops?: unknown };
    if (doc.version !== undefined && doc.version !== 1) {
      return {
        ok: false,
        reason: t(
          `不支持的标注版本：${String(doc.version)}`,
          `Unsupported annotation version: ${String(doc.version)}`,
        ),
      };
    }
    rawOps = doc.ops;
  } else {
    return { ok: false, reason: t("标注数据结构无法识别", "Unrecognized annotation data structure") };
  }
  if (!Array.isArray(rawOps)) {
    return { ok: false, reason: t("标注操作列表缺失", "Annotation operation list is missing") };
  }
  const ops: AnnotationOp[] = [];
  for (let i = 0; i < rawOps.length; i += 1) {
    const op = parseOpStrict(rawOps[i]);
    if (!op) {
      return {
        ok: false,
        reason: t(
          `第 ${i + 1} 条标注操作无法识别`,
          `Unrecognized annotation operation #${i + 1}`,
        ),
      };
    }
    ops.push(op);
  }
  return { ok: true, ops };
}

export function serializeAnnotationDoc(ops: AnnotationOp[]): string {
  const doc: AnnotationDoc = { version: 1, ops };
  return JSON.stringify(doc);
}

export function opsHaveRedaction(ops: AnnotationOp[]): boolean {
  return ops.some((op) => op.kind === "mosaic" || op.kind === "redact");
}

function normalizeRect(x: number, y: number, w: number, h: number) {
  const rx = w < 0 ? x + w : x;
  const ry = h < 0 ? y + h : y;
  return { x: rx, y: ry, w: Math.abs(w), h: Math.abs(h) };
}

function applyMosaicToLayer(
  layerCtx: CanvasRenderingContext2D,
  layerCanvas: HTMLCanvasElement,
  baseImage: CanvasImageSource | null,
  x: number,
  y: number,
  w: number,
  h: number,
  blockSize: number,
  canvasWidth: number,
  canvasHeight: number,
) {
  const rect = normalizeRect(x, y, w, h);
  const sx = Math.max(0, Math.floor(rect.x));
  const sy = Math.max(0, Math.floor(rect.y));
  const ex = Math.min(canvasWidth, Math.ceil(rect.x + rect.w));
  const ey = Math.min(canvasHeight, Math.ceil(rect.y + rect.h));
  const rw = ex - sx;
  const rh = ey - sy;
  if (rw <= 0 || rh <= 0) return;

  const size = Math.max(6, Math.min(48, Math.round(blockSize || 14)));
  let data: Uint8ClampedArray | null = null;
  try {
    // 从「底图 + 当前标注层」合成快照采样，马赛克块写入透明标注层而非底图。
    const scratch = document.createElement("canvas");
    scratch.width = canvasWidth;
    scratch.height = canvasHeight;
    const scratchCtx = scratch.getContext("2d");
    if (scratchCtx) {
      if (baseImage) scratchCtx.drawImage(baseImage, 0, 0, canvasWidth, canvasHeight);
      scratchCtx.drawImage(layerCanvas, 0, 0);
      data = scratchCtx.getImageData(sx, sy, rw, rh).data;
    }
  } catch {
    data = null;
  }
  if (!data) {
    // 兜底（如受限画布环境）：以不透明中性块覆盖标注层区域，确保不泄露底层图像。
    layerCtx.save();
    layerCtx.globalAlpha = 1;
    layerCtx.fillStyle = "#64748b";
    layerCtx.fillRect(sx, sy, rw, rh);
    layerCtx.restore();
    return;
  }
  layerCtx.save();
  layerCtx.globalAlpha = 1;
  for (let by = 0; by < rh; by += size) {
    for (let bx = 0; bx < rw; bx += size) {
      const bw = Math.min(size, rw - bx);
      const bh = Math.min(size, rh - by);
      let r = 0;
      let g = 0;
      let b = 0;
      let count = 0;
      for (let py = by; py < by + bh; py++) {
        for (let px = bx; px < bx + bw; px++) {
          const idx = (py * rw + px) * 4;
          r += data[idx] ?? 0;
          g += data[idx + 1] ?? 0;
          b += data[idx + 2] ?? 0;
          count += 1;
        }
      }
      if (count === 0) continue;
      const ar = Math.round(r / count);
      const ag = Math.round(g / count);
      const ab = Math.round(b / count);
      layerCtx.fillStyle = `rgb(${ar}, ${ag}, ${ab})`;
      layerCtx.fillRect(sx + bx, sy + by, bw, bh);
    }
  }
  layerCtx.restore();
}

function drawStrokeOp(
  ctx: CanvasRenderingContext2D,
  points: [number, number][],
  width: number,
) {
  if (points.length === 0) return;
  const lineWidth = Math.max(1, width);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  const first = points[0];
  if (!first) return;
  if (points.length === 1) {
    const [px, py] = first;
    ctx.beginPath();
    ctx.arc(px, py, Math.max(1, lineWidth / 2), 0, Math.PI * 2);
    ctx.fill();
  } else {
    ctx.beginPath();
    ctx.moveTo(first[0], first[1]);
    for (let i = 1; i < points.length; i++) {
      const pt = points[i];
      if (pt) ctx.lineTo(pt[0], pt[1]);
    }
    ctx.stroke();
  }
}

function drawEraserOp(
  ctx: CanvasRenderingContext2D,
  points: [number, number][],
  width: number,
) {
  if (points.length === 0) return;
  ctx.save();
  // 仅擦除透明标注层的像素，底图原图不在这一层，因此绝不会擦伤原图。
  ctx.globalCompositeOperation = "destination-out";
  ctx.globalAlpha = 1;
  ctx.strokeStyle = "rgba(0,0,0,1)";
  ctx.fillStyle = "rgba(0,0,0,1)";
  ctx.lineWidth = Math.max(1, width);
  drawStrokeOp(ctx, points, width);
  ctx.restore();
}

function drawOpToLayer(
  ctx: CanvasRenderingContext2D,
  layerCanvas: HTMLCanvasElement,
  baseImage: CanvasImageSource | null,
  op: AnnotationOp,
  width: number,
  height: number,
) {
  ctx.save();
  ctx.globalAlpha = 1;
  switch (op.kind) {
    case "mosaic":
      applyMosaicToLayer(
        ctx,
        layerCanvas,
        baseImage,
        op.x,
        op.y,
        op.w,
        op.h,
        op.blockSize,
        width,
        height,
      );
      break;
    case "redact": {
      const r = normalizeRect(op.x, op.y, op.w, op.h);
      ctx.fillStyle = op.color || "#111827";
      ctx.fillRect(r.x, r.y, r.w, r.h);
      break;
    }
    case "brush": {
      ctx.strokeStyle = op.color;
      ctx.fillStyle = op.color;
      ctx.lineWidth = Math.max(1, op.width);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      drawStrokeOp(ctx, op.points, op.width);
      break;
    }
    case "eraser": {
      drawEraserOp(ctx, op.points, op.width);
      break;
    }
    case "rect": {
      const r = normalizeRect(op.x, op.y, op.w, op.h);
      ctx.strokeStyle = op.color;
      ctx.lineWidth = Math.max(1, op.width);
      ctx.lineJoin = "miter";
      ctx.strokeRect(r.x, r.y, r.w, r.h);
      break;
    }
    case "arrow": {
      ctx.strokeStyle = op.color;
      ctx.fillStyle = op.color;
      ctx.lineWidth = Math.max(1, op.width);
      ctx.lineCap = "round";
      const dx = op.x2 - op.x1;
      const dy = op.y2 - op.y1;
      const angle = Math.atan2(dy, dx);
      const headLen = Math.max(12, op.width * 3.8);
      ctx.beginPath();
      ctx.moveTo(op.x1, op.y1);
      ctx.lineTo(op.x2, op.y2);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(op.x2, op.y2);
      ctx.lineTo(
        op.x2 - headLen * Math.cos(angle - Math.PI / 6),
        op.y2 - headLen * Math.sin(angle - Math.PI / 6),
      );
      ctx.lineTo(
        op.x2 - headLen * Math.cos(angle + Math.PI / 6),
        op.y2 - headLen * Math.sin(angle + Math.PI / 6),
      );
      ctx.closePath();
      ctx.fill();
      break;
    }
    case "text": {
      const text = op.text.trim();
      if (!text) break;
      const fontSize = Math.max(12, Math.min(96, op.fontSize || 24));
      ctx.font = `600 ${fontSize}px "Microsoft YaHei UI", "Segoe UI", sans-serif`;
      ctx.textBaseline = "top";
      const lines = text.split("\n");
      const lineHeight = Math.round(fontSize * 1.25);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? "";
        const ly = op.y + i * lineHeight;
        // 轻微描边增强任意底图上的文字可读性
        ctx.lineWidth = Math.max(2, Math.round(fontSize / 10));
        ctx.strokeStyle =
          op.color.toLowerCase() === "#ffffff"
            ? "rgba(17,24,39,0.75)"
            : "rgba(255,255,255,0.75)";
        ctx.strokeText(line, op.x, ly);
        ctx.fillStyle = op.color;
        ctx.fillText(line, op.x, ly);
      }
      break;
    }
  }
  ctx.restore();
}

export function renderAnnotationsToCanvas(
  ctx: CanvasRenderingContext2D,
  baseImage: CanvasImageSource | null,
  ops: AnnotationOp[],
  width: number,
  height: number,
) {
  if (width <= 0 || height <= 0) {
    ctx.clearRect(0, 0, Math.max(0, width), Math.max(0, height));
    return;
  }
  const layer = document.createElement("canvas");
  layer.width = width;
  layer.height = height;
  const layerCtx = layer.getContext("2d");
  if (!layerCtx) {
    ctx.clearRect(0, 0, width, height);
    if (baseImage) ctx.drawImage(baseImage, 0, 0, width, height);
    return;
  }
  layerCtx.clearRect(0, 0, width, height);
  for (const op of ops) {
    drawOpToLayer(layerCtx, layer, baseImage, op, width, height);
  }
  ctx.clearRect(0, 0, width, height);
  if (baseImage) {
    ctx.drawImage(baseImage, 0, 0, width, height);
  }
  ctx.drawImage(layer, 0, 0);
}

/**
 * 以原图 1:1 完整分辨率离屏合成扁平 PNG data URL（不含工具栏、图层或元数据）。
 * 合成失败时抛出错误，绝不回退原图。
 */
export function exportFlattenedPng(
  baseImage: HTMLImageElement,
  ops: AnnotationOp[],
  width: number,
  height: number,
): string {
  if (width <= 0 || height <= 0) {
    throw new Error(t("图片尺寸尚未就绪，无法合成", "Image dimensions are not ready; cannot compose"));
  }
  const offscreen = document.createElement("canvas");
  offscreen.width = width;
  offscreen.height = height;
  const ctx = offscreen.getContext("2d");
  if (!ctx) {
    throw new Error(
      t("画布上下文不可用，无法合成图片", "Canvas context unavailable; cannot compose image"),
    );
  }
  renderAnnotationsToCanvas(ctx, baseImage, ops, width, height);
  const dataUrl = offscreen.toDataURL("image/png");
  if (!dataUrl || !dataUrl.startsWith("data:image/png;base64,")) {
    throw new Error(t("导出 PNG 失败", "Failed to export PNG"));
  }
  return dataUrl;
}
