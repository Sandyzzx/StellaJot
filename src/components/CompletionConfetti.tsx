import type { CSSProperties } from "react";

export const CONFETTI_DURATION_MS = 2250;

type EdgeSource = "left" | "right" | "bottom" | "top";
type PaperShape = "rect" | "ribbon" | "square" | "dot";

interface ConfettiPiece {
  id: number;
  edge: EdgeSource;
  shape: PaperShape;
  style: CSSProperties;
}

const PALETTE = [
  "#6366F1", // Stella Indigo
  "#FF4D79", // Festive Rose Coral
  "#FBBF24", // Luminous Marigold Gold
  "#10B981", // Vivid Emerald
  "#38BDF8", // Bright Sky Cyan
  "#A855F7", // Electric Violet
  "#FB923C", // Bright Tangerine
  "#F472B6", // Blossom Pink
  "#FDE047", // Sunny Lemon
] as const;

function seeded(index: number, salt: number): number {
  const x = Math.sin(index * 12.9898 + salt * 78.233) * 43758.5453;
  return x - Math.floor(x);
}

function pickShape(index: number): PaperShape {
  const mod = index % 10;
  if (mod === 0 || mod === 3 || mod === 7) return "ribbon";
  if (mod === 2 || mod === 6) return "square";
  if (mod === 9) return "dot";
  return "rect";
}

function shapeMetrics(shape: PaperShape, scale: number): { w: number; h: number; radius: string } {
  switch (shape) {
    case "ribbon":
      return { w: +(16.5 * scale).toFixed(1), h: +(4.8 * scale).toFixed(1), radius: "2px" };
    case "square": {
      const size = +(8.2 * scale).toFixed(1);
      return { w: size, h: size, radius: "2px" };
    }
    case "dot": {
      const size = +(6.6 * scale).toFixed(1);
      return { w: size, h: size, radius: "999px" };
    }
    case "rect":
    default:
      return { w: +(11.6 * scale).toFixed(1), h: +(6.2 * scale).toFixed(1), radius: "2px" };
  }
}

interface CannonSpec {
  edge: EdgeSource;
  count: number;
  originLeftPct: number;
  originTopPct: number;
  spreadLeftPct: number;
  spreadTopPct: number;
  /** Inward horizontal velocity range in vw */
  dxMin: number;
  dxMax: number;
  /** Initial vertical launch arc in vh (negative = shoots upward) */
  dyMin: number;
  dyMax: number;
  /** Gravity settle drift in vh */
  fallMin: number;
  fallMax: number;
}

const CANNONS: CannonSpec[] = [
  // 左侧上炮口：向内上方/中部横扫顶部与列表上半区
  {
    edge: "left",
    count: 14,
    originLeftPct: -1,
    originTopPct: 24,
    spreadLeftPct: 0,
    spreadTopPct: 20,
    dxMin: 18,
    dxMax: 66,
    dyMin: -18,
    dyMax: 4,
    fallMin: 14,
    fallMax: 32,
  },
  // 右侧上炮口：镜像向内横扫
  {
    edge: "right",
    count: 14,
    originLeftPct: 101,
    originTopPct: 24,
    spreadLeftPct: 0,
    spreadTopPct: 20,
    dxMin: -66,
    dxMax: -18,
    dyMin: -18,
    dyMax: 4,
    fallMin: 14,
    fallMax: 32,
  },
  // 左侧下炮口：经典礼花筒斜向中心高抛
  {
    edge: "left",
    count: 14,
    originLeftPct: -1,
    originTopPct: 72,
    spreadLeftPct: 0,
    spreadTopPct: 22,
    dxMin: 18,
    dxMax: 64,
    dyMin: -36,
    dyMax: -10,
    fallMin: 14,
    fallMax: 30,
  },
  // 右侧下炮口：经典礼花筒镜像斜向中心高抛
  {
    edge: "right",
    count: 14,
    originLeftPct: 101,
    originTopPct: 72,
    spreadLeftPct: 0,
    spreadTopPct: 22,
    dxMin: -64,
    dxMax: -18,
    dyMin: -36,
    dyMax: -10,
    fallMin: 14,
    fallMax: 30,
  },
  // 底边左右双角炮口：向上向内冲天散开
  {
    edge: "bottom",
    count: 12,
    originLeftPct: 50,
    originTopPct: 101,
    spreadLeftPct: 88,
    spreadTopPct: 0,
    dxMin: -16,
    dxMax: 16,
    dyMin: -58,
    dyMax: -28,
    fallMin: 18,
    fallMax: 36,
  },
  // 顶边彩纸倾泻：从顶部边缘向内洒下
  {
    edge: "top",
    count: 10,
    originLeftPct: 50,
    originTopPct: -1,
    spreadLeftPct: 84,
    spreadTopPct: 0,
    dxMin: -14,
    dxMax: 14,
    dyMin: 14,
    dyMax: 34,
    fallMin: 24,
    fallMax: 44,
  },
];

function buildConfettiPieces(): ConfettiPiece[] {
  const pieces: ConfettiPiece[] = [];
  let id = 0;

  for (const cannon of CANNONS) {
    for (let i = 0; i < cannon.count; i += 1) {
      const r1 = seeded(id + 1, 1.37);
      const r2 = seeded(id + 1, 2.81);
      const r3 = seeded(id + 1, 4.19);
      const r4 = seeded(id + 1, 5.73);
      const r5 = seeded(id + 1, 7.29);

      const t = cannon.count > 1 ? i / (cannon.count - 1) - 0.5 : 0;
      const jitterL = (r1 - 0.5) * 0.14;
      const jitterT = (r2 - 0.5) * 0.16;

      const leftPct = cannon.originLeftPct + (t + jitterL) * cannon.spreadLeftPct;
      const topPct = cannon.originTopPct + (t + jitterT) * cannon.spreadTopPct;

      let dx1: number;
      if (cannon.edge === "bottom" || cannon.edge === "top") {
        // 顶部和底部的纸片统一向中心收拢
        const pullCenter = (50 - leftPct) * (0.34 + r2 * 0.42);
        dx1 = pullCenter + (r5 - 0.5) * 14;
      } else {
        dx1 = cannon.dxMin + r2 * (cannon.dxMax - cannon.dxMin);
      }

      const dy1 = cannon.dyMin + r3 * (cannon.dyMax - cannon.dyMin);
      const fall = cannon.fallMin + r4 * (cannon.fallMax - cannon.fallMin);
      const sway = (r5 - 0.5) * 12;

      const dx2 = dx1 * 1.24 + sway;
      const dy2 = dy1 + fall * 0.56;
      const dx3 = dx1 * 1.36 - sway * 0.55;
      const dy3 = dy1 + fall * 1.25;

      const shape = pickShape(id);
      const scale = 0.88 + r4 * 0.34;
      const { w, h, radius } = shapeMetrics(shape, scale);
      const color = PALETTE[(id + Math.floor(r1 * PALETTE.length)) % PALETTE.length]!;

      // 双波次齐射：主波 0~80ms 喷发，副波 100~220ms 补满层次
      const delay = id % 3 === 0 ? 95 + Math.round(r5 * 125) : Math.round(r5 * 75);
      const dur = 1480 + Math.round(r3 * 480);

      const spinDir = id % 2 === 0 ? 1 : -1;
      const r0 = Math.round((r1 - 0.5) * 80);
      const rz1 = r0 + spinDir * (130 + Math.round(r2 * 160));
      const rz2 = rz1 + spinDir * (120 + Math.round(r3 * 140));
      const rz3 = rz2 + spinDir * (90 + Math.round(r4 * 120));
      // 温和的 3D 翻面角度，既有纸片飘动立体感，又避免大面积侧刃消失
      const rx1 = Math.round((r2 - 0.5) * 120);
      const rx2 = rx1 + Math.round((r3 - 0.5) * 140);
      const rx3 = rx2 + Math.round((r4 - 0.5) * 120);
      const ry1 = Math.round((r5 - 0.5) * 130);
      const ry2 = ry1 + Math.round((r1 - 0.5) * 140);
      const ry3 = ry2 + Math.round((r2 - 0.5) * 120);

      pieces.push({
        id,
        edge: cannon.edge,
        shape,
        style: {
          left: `${leftPct.toFixed(1)}%`,
          top: `${topPct.toFixed(1)}%`,
          width: `${w}px`,
          height: `${h}px`,
          borderRadius: radius,
          backgroundColor: color,
          "--dx1": `${dx1.toFixed(1)}vw`,
          "--dy1": `${dy1.toFixed(1)}vh`,
          "--dx2": `${dx2.toFixed(1)}vw`,
          "--dy2": `${dy2.toFixed(1)}vh`,
          "--dx3": `${dx3.toFixed(1)}vw`,
          "--dy3": `${dy3.toFixed(1)}vh`,
          "--r0": `${r0}deg`,
          "--rz1": `${rz1}deg`,
          "--rz2": `${rz2}deg`,
          "--rz3": `${rz3}deg`,
          "--rx1": `${rx1}deg`,
          "--rx2": `${rx2}deg`,
          "--rx3": `${rx3}deg`,
          "--ry1": `${ry1}deg`,
          "--ry2": `${ry2}deg`,
          "--ry3": `${ry3}deg`,
          "--delay": `${delay}ms`,
          "--dur": `${dur}ms`,
        } as CSSProperties,
      });

      id += 1;
    }
  }

  return pieces;
}

const CONFETTI_PIECES = buildConfettiPieces();
export const CONFETTI_PIECE_COUNT = CONFETTI_PIECES.length;

/**
 * 全界面四边向内发射的彩色纸烟花层。
 * 覆盖整个 StellaJot 视口（fixed inset:0，不拦截点击），支持减少动效时自动隐藏。
 */
export function CompletionConfetti() {
  return (
    <div
      className="dock-confetti-stage"
      aria-hidden="true"
      data-testid="completion-confetti"
    >
      {CONFETTI_PIECES.map((piece) => (
        <i
          key={piece.id}
          className={`confetti-piece shape-${piece.shape} from-${piece.edge}`}
          style={piece.style}
        />
      ))}
    </div>
  );
}
