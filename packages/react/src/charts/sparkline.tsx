import type { ComponentProps } from "react";
import { classNames } from "../class-names.ts";

export interface SparklineProps extends Omit<ComponentProps<"svg">, "values"> {
  /** The numbers, oldest first. A `null` is a gap. */
  values: readonly (number | null)[];
  /** In pixels. By default 96 by 24. */
  width?: number;
  height?: number;
  /** By default the theme's first color for charts. */
  color?: string;
  /** What it shows. Without one, it is hidden from screen readers, as the number beside it says it. */
  "aria-label"?: string;
}

/** How a number has changed, as small as a word: for a `Stat`, or a cell of a table. */
export function Sparkline({ values, width = 96, height = 24, color = "var(--chart-1)", className, "aria-label": label, ...props }: SparklineProps) {
  const known = values.filter((value) => value !== null);
  const [low, high] = [Math.min(...known), Math.max(...known)];
  const edge = 2.5;
  const at = (value: number, index: number) => {
    const x = edge + (index / Math.max(1, values.length - 1)) * (width - 2 * edge);
    const y = high === low ? height / 2 : height - edge - ((value - low) / (high - low)) * (height - 2 * edge);
    return `${x.toFixed(1)} ${y.toFixed(1)}`;
  };
  const path = values.map((value, index) => (value === null ? "" : `${index > 0 && values[index - 1] !== null ? "L" : "M"}${at(value, index)}`)).join("");
  const last = values.at(-1);
  const [x, y] = last == null ? [] : at(last, values.length - 1).split(" ");
  return (
    <svg
      {...props}
      className={classNames("fl-sparkline", className)}
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
    >
      <path d={path} fill="none" stroke={color} strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" />
      {x !== undefined && <circle cx={x} cy={y} r={2} fill={color} />}
    </svg>
  );
}
