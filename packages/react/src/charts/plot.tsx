import type { ChartValue } from "@tanstack/charts";
import { Chart as Drawing, type ChartDefinition, type ChartPoint } from "@tanstack/charts/react";
import type { ComponentProps } from "react";
import { classNames } from "../class-names.ts";

export interface PlotProps<T, X extends ChartValue, Y extends ChartValue> extends Omit<ComponentProps<"figure">, "children" | "onSelect"> {
  /** What `defineChart()` returned. Make it outside of the component, or with `useMemo`. */
  definition: ChartDefinition<T, X, Y>;
  /** In pixels. By default 280. */
  height?: number;
  /** What the chart shows, for who cannot see it. */
  "aria-label": string;
  onSelect?: (point: ChartPoint<T, X, Y> | null) => void;
}

/**
 * Any other chart, out of the marks and scales of TanStack Charts, in the site's theme: scatter
 * plots, heatmaps, histograms, box plots, trees, flows.
 */
export function Plot<T, X extends ChartValue, Y extends ChartValue>({ definition, height = 280, className, "aria-label": label, onSelect, ...props }: PlotProps<T, X, Y>) {
  return (
    <figure {...props} className={classNames("fl-chart", className)}>
      <Drawing definition={definition} ariaLabel={label} height={height} {...(onSelect ? { onSelect } : {})} />
    </figure>
  );
}
