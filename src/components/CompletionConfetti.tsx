import { useEffect, useRef } from "react";

/** 整体持续时长（与 2.86 秒八音盒完成音效自然同步）。 */
export const CONFETTI_DURATION_MS = 2850;
export const CONFETTI_PIECE_COUNT = 84;

type PaperShape = "rect" | "ribbon" | "circle";

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  dragX: number;
  gravity: number;
  terminalVy: number;
  delayMs: number;
  ageMs: number;
  lifeMs: number;
  w: number;
  h: number;
  shape: PaperShape;
  color: string;
  backColor: string;
  angle: number;
  spin: number;
  tilt: number;
  tiltSpeed: number;
  swayPhase: number;
  swayFreq: number;
  swayAmp: number;
}

const PALETTE: ReadonlyArray<{ front: string; back: string }> = [
  { front: "#6366F1", back: "#4338CA" }, // Stella Indigo
  { front: "#FF4D79", back: "#BE123C" }, // Festive Rose Coral
  { front: "#FBBF24", back: "#D97706" }, // Marigold Gold
  { front: "#10B981", back: "#047857" }, // Emerald Mint
  { front: "#38BDF8", back: "#0284C7" }, // Sky Cyan
  { front: "#A855F7", back: "#7E22CE" }, // Electric Violet
  { front: "#FB923C", back: "#C2410C" }, // Tangerine
  { front: "#F472B6", back: "#DB2777" }, // Blossom Pink
  { front: "#FDE047", back: "#CA8A04" }, // Sunny Lemon
];

function randRange(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

function createSideParticles(width: number, height: number): Particle[] {
  const particles: Particle[] = [];
  const half = Math.floor(CONFETTI_PIECE_COUNT / 2);
  const hScale = Math.max(0.65, Math.min(1.4, height / 780));

  for (let sideIndex = 0; sideIndex < 2; sideIndex += 1) {
    const isLeft = sideIndex === 0;
    const dir = isLeft ? 1 : -1;

    for (let i = 0; i < half; i += 1) {
      // 两波紧密衔接：主礼花 0~55ms，补抛余韵 65~150ms
      const isSecondWave = i >= Math.floor(half * 0.65);
      const delayMs = isSecondWave ? randRange(65, 155) : randRange(0, 55);

      // 两侧中偏下自然炮口（42% ~ 74% 视口高度），向上向中间抛射形成柔和抛物线
      const originX = isLeft ? -4 : width + 4;
      const originY = height * randRange(0.42, 0.74);

      // 根据空气阻力精确换算初速，使左右两侧抛出的彩纸自然汇聚到屏幕中间区域
      const dragX = randRange(0.938, 0.954);
      const targetReach = width * randRange(0.24, 0.68);
      const vx = dir * targetReach * (1 - dragX);

      // 向上抛物线初速：到达上中部顶点后失速转入飘落
      const vy = -randRange(10.8, 17.6) * hScale;

      const shapeRoll = Math.random();
      let shape: PaperShape = "rect";
      let w = randRange(7.5, 11.5);
      let h = randRange(4.2, 6.2);
      if (shapeRoll < 0.28) {
        shape = "ribbon";
        w = randRange(12.5, 17.5);
        h = randRange(3.4, 4.8);
      } else if (shapeRoll > 0.88) {
        shape = "circle";
        w = randRange(5.2, 7.2);
        h = w;
      }

      const swatch = PALETTE[(i + sideIndex * 3 + Math.floor(Math.random() * 3)) % PALETTE.length]!;

      particles.push({
        x: originX,
        y: originY,
        vx,
        vy,
        dragX,
        gravity: randRange(0.28, 0.38) * hScale,
        terminalVy: randRange(1.75, 3.15) * hScale,
        delayMs,
        ageMs: 0,
        lifeMs: randRange(2150, 2720),
        w,
        h,
        shape,
        color: swatch.front,
        backColor: swatch.back,
        angle: randRange(0, Math.PI * 2),
        spin: randRange(-0.14, 0.14),
        tilt: randRange(0, Math.PI * 2),
        tiltSpeed: randRange(0.11, 0.24),
        swayPhase: randRange(0, Math.PI * 2),
        swayFreq: randRange(0.055, 0.105),
        swayAmp: randRange(0.45, 1.35),
      });
    }
  }

  return particles;
}

/**
 * 真实物理引擎驱动的纸烟花层（Canvas 60fps）：
 * 从左右两侧边缘自然向上向内抛出彩色纸片，在中间弧顶失速后轻盈飘落。
 */
export function CompletionConfetti() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof window === "undefined") return;
    if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent)) return;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext("2d");
    } catch {
      ctx = null;
    }
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    let width = Math.max(window.innerWidth || 320, 240);
    let height = Math.max(window.innerHeight || 780, 320);

    const resize = () => {
      width = Math.max(window.innerWidth || 320, 240);
      height = Math.max(window.innerHeight || 780, 320);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    window.addEventListener("resize", resize);

    const particles = createSideParticles(width, height);
    let rafId = 0;
    let lastTs = performance.now();
    let elapsedTotal = 0;

    const tick = (now: number) => {
      const dtMs = Math.min(Math.max(now - lastTs, 4), 40);
      lastTs = now;
      elapsedTotal += dtMs;
      const dt60 = dtMs / 16.6667;

      ctx!.clearRect(0, 0, width, height);

      let aliveCount = 0;
      for (const p of particles) {
        if (elapsedTotal < p.delayMs) {
          aliveCount += 1;
          continue;
        }
        p.ageMs += dtMs;
        if (p.ageMs >= p.lifeMs || p.y > height + 28) continue;
        aliveCount += 1;

        // 水平方向受空气阻力迅速衰减，使左右抛出的纸片自然停留在中间区域下落
        p.vx *= Math.pow(p.dragX, dt60);

        if (p.vy < 0) {
          // 上升阶段：轻微空气阻力 + 真实重力减速至抛物线顶点
          p.vy *= Math.pow(0.972, dt60);
          p.vy += p.gravity * dt60;
        } else {
          // 下落阶段：重力平滑收敛到纸片终端飘落速度（空气浮力感）
          p.vy += (p.terminalVy - p.vy) * Math.min(1, 0.085 * dt60);
        }

        // 进入顶点和下落阶段后呈现纸片轻盈的左右摇曳
        const flutterWeight = Math.min(1, Math.max(0, (p.ageMs - 260) / 420));
        p.swayPhase += p.swayFreq * dt60;
        const swayDx = Math.sin(p.swayPhase) * p.swayAmp * flutterWeight * dt60;

        p.x += p.vx * dt60 + swayDx;
        p.y += p.vy * dt60;

        p.angle += p.spin * (0.45 + 0.55 * flutterWeight) * dt60;
        p.tilt += p.tiltSpeed * dt60;

        // 末尾 650ms 柔和淡出，同时在接近底部边缘时平滑隐去
        const remain = p.lifeMs - p.ageMs;
        const timeAlpha = remain < 650 ? Math.max(0, remain / 650) : 1;
        const edgeAlpha = p.y > height - 64 ? Math.max(0, (height + 16 - p.y) / 80) : 1;
        const alpha = timeAlpha * edgeAlpha;
        if (alpha <= 0.01) continue;

        const cosTilt = Math.cos(p.tilt);
        const scaleY = Math.max(0.18, Math.abs(cosTilt));

        ctx!.save();
        ctx!.globalAlpha = alpha;
        ctx!.translate(p.x, p.y);
        ctx!.rotate(p.angle);
        ctx!.scale(1, scaleY);
        ctx!.fillStyle = cosTilt >= 0 ? p.color : p.backColor;

        if (p.shape === "circle") {
          ctx!.beginPath();
          ctx!.arc(0, 0, p.w * 0.5, 0, Math.PI * 2);
          ctx!.fill();
        } else if (p.shape === "ribbon") {
          // 轻微弧形丝带纸条
          const hw = p.w * 0.5;
          const hh = p.h * 0.5;
          ctx!.beginPath();
          ctx!.moveTo(-hw, -hh);
          ctx!.quadraticCurveTo(0, -hh - 2.2, hw, -hh + 0.6);
          ctx!.lineTo(hw, hh + 0.6);
          ctx!.quadraticCurveTo(0, hh - 2.2, -hw, hh);
          ctx!.closePath();
          ctx!.fill();
        } else {
          ctx!.fillRect(-p.w * 0.5, -p.h * 0.5, p.w, p.h);
        }
        ctx!.restore();
      }

      if (aliveCount > 0 && elapsedTotal < CONFETTI_DURATION_MS + 150) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    rafId = window.requestAnimationFrame(tick);

    return () => {
      window.removeEventListener("resize", resize);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, []);

  return (
    <div
      className="dock-confetti-stage"
      aria-hidden="true"
      data-testid="completion-confetti"
      data-launch="two-sides"
      data-piece-count={CONFETTI_PIECE_COUNT}
    >
      <canvas ref={canvasRef} className="dock-confetti-canvas" />
    </div>
  );
}
