import { NONE_COLOR, type ColorDef } from "../lib/colors";
import { Tip } from "./Tooltip";

export interface ColorPickerProps {
  color: string;
  colors: ColorDef[];
  display?: "dot" | "tag";
  onChange: (color: string) => void;
  className?: string;
  disabled?: boolean;
}

/**
 * A.1 标签色点组：无色 + 全部四种标签色常显并排、随设置排序；
 * 单击直接选色，选中加外环，点击无色清除；名称与自定义 #标签通过单一悬停提示/聚焦/读屏提供。
 */
export function ColorPicker({
  color,
  colors,
  display = "dot",
  onChange,
  className = "",
  disabled = false,
}: ColorPickerProps) {
  const selected = color || NONE_COLOR;
  return (
    <div
      className={`color-picker ${className}`.trim()}
      role="group"
      aria-label="便签颜色"
      data-color-count={colors.length + 1}
    >
      <Tip text={disabled ? null : "无色"}>
        <button
          type="button"
          className={`color-dot-btn none ${selected === NONE_COLOR ? "selected" : ""}`}
          aria-label="无色"
          aria-pressed={selected === NONE_COLOR}
          disabled={disabled}
          onClick={() => onChange(NONE_COLOR)}
        >
          <span className="color-dot none" aria-hidden="true" />
        </button>
      </Tip>
      {colors.map((def) => {
        const tag = display === "tag" ? ` #${def.name}` : "";
        const tipText = display === "tag" ? `#${def.name}` : def.name;
        return (
          <Tip key={def.id} text={disabled ? null : tipText}>
            <button
              type="button"
              className={`color-dot-btn ${selected === def.id ? "selected" : ""}`}
              aria-label={display === "tag" ? `颜色 ${def.name}（#${def.name}）` : `颜色 ${def.name}`}
              aria-pressed={selected === def.id}
              data-color-id={def.id}
              data-tag={tag.trim() || undefined}
              disabled={disabled}
              onClick={() => onChange(def.id)}
            >
              <span className="color-dot" style={{ background: def.hex }} aria-hidden="true" />
            </button>
          </Tip>
        );
      })}
    </div>
  );
}

export default ColorPicker;
