import { pie, polar, radialArc } from "@tanstack/charts/polar";
import type { ChartDefinition, ChartPoint } from "@tanstack/charts/react";
import { tooltip } from "@tanstack/charts/tooltip";
import type { NumberFormats } from "../formats/numbers.ts";
import { placeKey, placeFormats } from "./cartesian.ts";
import type { Points } from "./points.ts";
import { COLORED_SERIES } from "./series-colors.ts";
import { themedChart } from "./theme.ts";

/** A part of a whole. */
export interface Slice<T> {
  name: string;
  value: number;
  /** The rows it is made of. */
  rows: T[];
}

/** One slice for each x, the largest first. What has no color of its own any more is one slice, "Other". */
export function slicesOf<T>(points: Points<T>, language: string | undefined): Slice<T>[] {
  const write = placeFormats(points, language).full;
  const byPlace = new Map<string | number, Slice<T>>();
  for (const point of points.all) {
    if (point.y === null || point.y <= 0) continue;
    const slice = byPlace.get(placeKey(point)) ?? { name: write(point.x), value: 0, rows: [] };
    byPlace.set(placeKey(point), { ...slice, value: slice.value + point.y, rows: [...slice.rows, point.row] });
  }
  const slices = [...byPlace.values()].sort((a, b) => b.value - a.value);
  if (slices.length <= COLORED_SERIES) return slices;
  const rest = slices.slice(COLORED_SERIES - 1);
  return [...slices.slice(0, COLORED_SERIES - 1), { name: "Other", value: rest.reduce((sum, { value }) => sum + value, 0), rows: rest.flatMap(({ rows }) => rows) }];
}

export function donutDefinition<T>(slices: readonly Slice<T>[], colors: readonly string[], numbers: NumberFormats, percent: (value: number) => string): ChartDefinition<Slice<T>> {
  const total = slices.reduce((sum, { value }) => sum + value, 0);
  const arcs = pie(slices, { value: "value" });
  const ring = radialArc(arcs, { innerRadius: ({ radius }) => radius * 0.64, cornerRadius: 3, color: "name", key: "name", stroke: "var(--fl-chart-surface)", strokeWidth: 2 });
  const spec = {
    marks: [polar({ marks: [ring], scales: { angle: null, radius: null } })],
    scales: { x: null, y: null },
    margin: 4,
    color: { domain: slices.map(({ name }) => name), range: colors },
  };
  return themedChart<Slice<T>>(() => spec, {
    tooltip: {
      use: tooltip,
      content: ([focused]: readonly ChartPoint<Slice<T>>[]) =>
        focused ? { title: focused.datum.name, rows: [{ label: percent(focused.datum.value / total), value: numbers.full(focused.datum.value), color: focused.color }] } : { rows: [] },
    },
  });
}
