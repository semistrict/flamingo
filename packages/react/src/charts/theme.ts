import { defineChart } from "@tanstack/charts";
import type { ChartDefinition } from "@tanstack/charts/react";

/** The site's theme, which the browser fills in, so that a chart is not drawn again when it changes. */
const THEME = { foreground: "var(--foreground)", muted: "var(--muted-foreground)", grid: "var(--border)", background: "transparent" };
const ANIMATION = { duration: 250, respectReducedMotion: true, resize: false } as const;

/**
 * `defineChart` for marks and scales that are chosen by the data, which its types cannot follow.
 * `draw` gives them for a width in pixels. `T` is what the chart's points are of.
 */
export function themedChart<T>(draw: (width: number) => object, options: object): ChartDefinition<T> {
  const define = defineChart as unknown as (chart: (size: { width: number }) => object, options: object) => unknown;
  return define(({ width }) => ({ theme: THEME, ...draw(width) }), { svgAnimation: ANIMATION, ...options }) as ChartDefinition<T>;
}
