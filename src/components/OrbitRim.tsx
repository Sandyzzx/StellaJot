import { useEffect, useState, type CSSProperties } from "react";

export interface OrbitRimProps {
  /** 是否处于 AI 指令态（亮起靛紫边线 + 单段流光）。 */
  active: boolean;
  /** 处理中状态（保持匀速，用文字与控件区分）。 */
  busy?: boolean;
  /** 应用级或系统级减少动效：隐藏流光，只保留静态靛紫边线。 */
  reduceMotion?: boolean;
  /** 绕行周期（秒），来自设置 `window.ai_orbit_seconds`，默认 6。 */
  seconds?: number;
  className?: string;
}

interface OrbitLayer {
  width: number;
  length: number;
  opacity: number;
}

/**
 * 忠实还原 StellaJot-QuickBar-v1.2.html 的 SVG 圆角矩形单段流光：
 * pathLength=100、16px 圆角内缩 1px 描边、分层渐变光束（发亮区约 15%、亮心约 1.5%）。
 */
const ORBIT_LAYERS: OrbitLayer[] = (() => {
  const layers: OrbitLayer[] = [
    { width: 3.8, length: 5, opacity: 0.08 },
    { width: 2.4, length: 2.5, opacity: 0.11 },
  ];
  for (let i = 1; i <= 22; i += 1) {
    layers.push({
      width: 1.6,
      length: (15 * i) / 22,
      opacity: 0.32 * Math.exp(-i / 6) + 0.016,
    });
  }
  return layers;
})();

function useDocumentHidden(): boolean {
  const [hidden, setHidden] = useState<boolean>(
    typeof document !== "undefined" ? document.hidden : false,
  );
  useEffect(() => {
    if (typeof document === "undefined") return undefined;
    const onChange = () => setHidden(document.hidden);
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);
  return hidden;
}

export function OrbitRim({
  active,
  busy = false,
  reduceMotion = false,
  seconds = 6,
  className,
}: OrbitRimProps) {
  const documentHidden = useDocumentHidden();
  const orbitSeconds = Number.isFinite(seconds) && seconds > 0 ? seconds : 6;
  const showArc = active && !reduceMotion && !documentHidden;
  const classes = [
    "orbit-rim",
    active ? "is-ai" : "is-idle",
    busy ? "is-busy" : "",
    showArc ? "is-running" : "is-paused",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");
  const style = { "--orbit-duration": `${orbitSeconds}s` } as CSSProperties;

  return (
    <svg
      className={classes}
      style={style}
      aria-hidden="true"
      focusable="false"
      data-orbit-state={active ? "ai" : "idle"}
      data-orbit-paused={showArc ? "false" : "true"}
    >
      {active ? <rect className="orbit-edge" /> : null}
      {showArc ? (
        <g className="orbit-arc">
          {ORBIT_LAYERS.map((layer, index) => {
            const x = 15 - layer.length * 0.88;
            return (
              <rect
                key={index}
                pathLength={100}
                strokeWidth={layer.width}
                strokeDasharray={`0 ${x.toFixed(3)} ${layer.length.toFixed(3)} ${(
                  100 -
                  layer.length -
                  x
                ).toFixed(3)}`}
                opacity={layer.opacity}
                data-orbit-layer={index}
              />
            );
          })}
        </g>
      ) : null}
    </svg>
  );
}

export default OrbitRim;
