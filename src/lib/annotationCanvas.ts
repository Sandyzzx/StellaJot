/**
 * 截图标注数据模型与 1:1 原分辨率离屏合成（§2.1, §2.2, §2.3）。
 *
 * 所有几何坐标统一使用原图像素坐标，缩放/平移只作用于视图层，
 * 确保任意缩放比例下绘制、保存与复制均保持像素级准确。
 */

export type AnnotationTool = "brush" | "rect" | "arrow" | "text" | "mosaic" | "redact";

export type AnnotationOp =
  | {
      kind: "brush";
      color: string;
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

export const ANNOTATION_COLORS = [
  { id: "#e11d48", label: "绯红" },
  { id: "#f59e0b", label: "琥珀" },
  { id: "#16a34a", label: "松绿" },
  { id: "#2563eb", label: "钴蓝" },
  { id: "#111827", label: "墨黑" },
  { id: "#ffffff", label: "纯白" },
] as const;

export function parseAnnotationDoc(raw: string | null | undefined): AnnotationOp[] {
  if (!raw || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    const ops = Array.isArray(parsed)
      ? parsed
      : typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { ops?: unknown }).ops)
        ? (parsed as { ops: unknown[] }).ops
        : [];
    return ops.filter(isValidOp);
  } catch {
    return [];
  }
}

function isValidOp(value: unknown): value is AnnotationOp {
  if (typeof value !== "object" || value === null) return false;
  const kind = (value as { kind?: unknown }).kind;
  return (
    kind === "brush" ||
    kind === "rect" ||
    kind === "arrow" ||
    kind === "text" ||
    kind === "mosaic" ||
    kind === "redact"
  );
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

function applyMosaic(
  ctx: CanvasRenderingContext2D,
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
  try {
    const imgData = ctx.getImageData(sx, sy, rw, rh);
    const data = imgData.data;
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
        for (let py = by; py < by + bh; py++) {
          for (let px = bx; px < bx + bw; px++) {
            const idx = (py * rw + px) * 4;
            data[idx] = ar;
            data[idx + 1] = ag;
            data[idx + 2] = ab;
            data[idx + 3] = 255;
          }
        }
      }
    }
    ctx.putImageData(imgData, sx, sy);
  } catch {
    // 兜底（如受限画布环境）：以不透明中性块覆盖区域，确保不泄露底层图像。
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.fillStyle = "#64748b";
    ctx.fillRect(sx, sy, rw, rh);
    ctx.restore();
  }
}

export function renderAnnotationsToCanvas(
  ctx: CanvasRenderingContext2D,
  baseImage: CanvasImageSource | null,
  ops: AnnotationOp[],
  width: number,
  height: number,
) {
  ctx.clearRect(0, 0, width, height);
  if (baseImage) {
    ctx.drawImage(baseImage, 0, 0, width, height);
  }

  for (const op of ops) {
    ctx.save();
    ctx.globalAlpha = 1;
    switch (op.kind) {
      case "mosaic":
        applyMosaic(ctx, op.x, op.y, op.w, op.h, op.blockSize, width, height);
        break;
      case "redact": {
        const r = normalizeRect(op.x, op.y, op.w, op.h);
        ctx.fillStyle = op.color || "#111827";
        ctx.fillRect(r.x, r.y, r.w, r.h);
        break;
      }
      case "brush": {
        if (op.points.length === 0) break;
        ctx.strokeStyle = op.color;
        ctx.fillStyle = op.color;
        ctx.lineWidth = Math.max(1, op.width);
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        const first = op.points[0];
        if (!first) break;
        if (op.points.length === 1) {
          const [px, py] = first;
          ctx.beginPath();
          ctx.arc(px, py, Math.max(1, op.width / 2), 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.beginPath();
          ctx.moveTo(first[0], first[1]);
          for (let i = 1; i < op.points.length; i++) {
            const pt = op.points[i];
            if (pt) ctx.lineTo(pt[0], pt[1]);
          }
          ctx.stroke();
        }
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
            op.color.toLowerCase() === "#ffffff" ? "rgba(17,24,39,0.75)" : "rgba(255,255,255,0.75)";
          ctx.strokeText(line, op.x, ly);
          ctx.fillStyle = op.color;
          ctx.fillText(line, op.x, ly);
        }
        break;
      }
    }
    ctx.restore();
  }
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
    throw new Error("图片尺寸尚未就绪，无法合成");
  }
  const offscreen = document.createElement("canvas");
  offscreen.width = width;
  offscreen.height = height;
  const ctx = offscreen.getContext("2d");
  if (!ctx) {
    throw new Error("画布上下文不可用，无法合成图片");
  }
  renderAnnotationsToCanvas(ctx, baseImage, ops, width, height);
  const dataUrl = offscreen.toDataURL("image/png");
  if (!dataUrl || !dataUrl.startsWith("data:image/png;base64,")) {
    throw new Error("导出 PNG 失败");
  }
  return dataUrl;
}
