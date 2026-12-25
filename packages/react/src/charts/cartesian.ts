import { areaY, barX, barY, group, lineY, stack } from "@tanstack/charts";
import { scaleBand } from "@tanstack/charts/scales/band";
import { scaleLinear } from "@tanstack/charts/scales/linear";
import { scalePoint } from "@tanstack/charts/scales/point";
import { scaleUtc } from "@tanstack/charts/scales/time";
import { tooltip } from "@tanstack/charts/tooltip";
import type { ChartDefinition, ChartPoint } from "@tanstack/charts/react";
import type { NumberFormats } from "../formats/numbers.ts";
import type { Point, Points } from "./points.ts";
import { themedChart } from "./theme.ts";
import { axisTimeFormat, fullTimeFormat } from "../formats/wall-time.ts";

export type Stacked = boolean | "percent";

export interface CartesianInput<T> {
  type: "bar" | "line" | "area";
  points: Points<T>;
  colors: readonly string[];
  stacked: Stacked;
  horizontal: boolean;
  numbers: NumberFormats;
  percent: (value: number) => string;
  language: string | undefined;
}

/** Bars, lines and areas: one scale of places, one of numbers, and all that a place has in one tooltip. */
export function cartesianDefinition<T>(input: CartesianInput<T>): ChartDefinition<Point<T>> {
  const { type, points, stacked, numbers, percent, colors, language } = input;
  const horizontal = type === "bar" && input.horizontal;
  const writePlace = placeFormats(points, language);
  const totals = stacked === "percent" ? totalsOf(points.all) : null;

  const writeName = horizontal ? (place: Point<T>["x"]) => shortened(writePlace.axis(place)) : writePlace.axis;
  const whole = stacked === "percent" ? null : wholeTicks(points.all, Boolean(stacked));
  const values = {
    scale: scaleLinear,
    // A share has its ends, and is not rounded up beyond them.
    nice: stacked !== "percent",
    grid: { stroke: "var(--border)", strokeOpacity: 1 },
    axis: { line: false, tickLabels: LABELS, ticks: { format: stacked === "percent" ? percent : numbers.axis, size: 0, padding: 8, ...(whole ? { values: whole } : { spacing: horizontal ? 72 : 52 }) } },
  };

  const marks = marksOf(input, horizontal);
  const scale = placeScale(input);
  const times = type !== "bar" && points.xKind === "time" ? timesOf(points.all) : [];
  const draw = (width: number) => {
    // Times are at days and months, of which a small space may otherwise have but one.
    const count = Math.max(4, Math.round(width / 90));
    const chosen = timesFor(times, count);
    const ticks = { format: writeName, size: 0, padding: 8, ...(chosen ? { values: chosen } : { count }) };
    const places = { scale, axis: { line: false, tickLabels: LABELS, ticks } };
    return { marks, scales: horizontal ? { x: values, y: places } : { x: places, y: values }, color: { domain: points.series, range: colors } };
  };
  return themedChart<Point<T>>(draw, {
    focus: horizontal ? "group-y" : "group-x",
    maxFocusDistance: Number.POSITIVE_INFINITY,
    tooltip: {
      use: tooltip,
      content: (focused: readonly ChartPoint<Point<T>>[]) => ({
        title: focused[0] ? writePlace.full(focused[0].datum.x) : "",
        rows: focused.map(({ datum, color }) => ({
          label: datum.series,
          value: totals && datum.y !== null ? `${percent(datum.y / (totals.get(placeKey(datum)) || 1))} (${numbers.full(datum.y)})` : numbers.full(datum.y ?? 0),
          color,
        })),
      }),
    },
  });
}

const LABELS = { fontSize: 11, opacity: 1, thin: { minGap: 14, priority: "ends" } };

/** A name beside a bar, which has to leave room for it. The tooltip has it in full. */
const shortened = (name: string) => (name.length > 22 ? `${name.slice(0, 21).trimEnd()}…` : name);

function marksOf<T>({ type, points, stacked, colors }: CartesianInput<T>, horizontal: boolean): unknown[] {
  const several = points.series.length > 1;
  const place = placeOf(points.xKind, type);
  const channels = { z: "series", color: "series", key: (point: Point<T>) => `${placeKey(point)}/${point.series}` } as const;
  const layout = stacked ? stack({ order: points.series, ...(stacked === "percent" ? { offset: "normalize" as const } : {}) }) : undefined;

  if (type === "bar") {
    const look = {
      ...channels,
      layout: layout ?? (several ? group({ padding: 0.08 }) : undefined),
      radius: { end: 4 },
      maxThickness: 48,
      // A gap between the parts of a stack, in the color of what is behind.
      ...(stacked ? { stroke: "var(--fl-chart-surface)", strokeWidth: 1 } : {}),
    };
    return [horizontal ? barX(points.all, { ...look, x: "y", y: place }) : barY(points.all, { ...look, x: place, y: "y" })];
  }
  const line = { ...channels, x: place, y: "y" } as const;
  if (type === "area" && layout) return [areaY(points.all, { ...line, layout, fillOpacity: 0.8, stroke: "var(--fl-chart-surface)", strokeWidth: 1 })];
  const strokes = lineY(points.all, { ...line, strokeWidth: 2, lineCap: "round", lineJoin: "round", points: isSparse(points) });
  return type === "area" ? [areaY(points.all, { ...line, fillOpacity: several ? 0.12 : 0.18 }), strokes] : [strokes];
}

/** So few values that a line does not show where they are. */
const isSparse = <T>({ all, series }: Points<T>) => all.length <= series.length * 12;

/** A bar stands at a place of its own, also when that is a time. */
const placeOf = <T>(kind: Points<T>["xKind"], type: string) => (type === "bar" && kind === "time" ? placeKey<T> : "x");

/** What tells one place from another. */
export function placeKey<T>({ x }: Point<T>): string | number {
  return x instanceof Date ? x.getTime() : x;
}

function placeScale<T>({ type, points }: CartesianInput<T>): unknown {
  if (type === "bar") return () => scaleBand<string | number>().padding(0.22);
  if (points.xKind === "time") return scaleUtc;
  if (points.xKind === "number") return scaleLinear;
  return () => scalePoint<string>().padding(0.1);
}

/** How a place is written, by the axis and in full. */
export function placeFormats<T>({ all, xKind }: Points<T>, language: string | undefined): Record<"axis" | "full", (place: Point<T>["x"]) => string> {
  if (xKind !== "time") {
    // Not `2,026`: a number on this axis may be a year.
    const write = (place: Point<T>["x"]) => (typeof place === "number" ? place.toLocaleString(language, { useGrouping: Math.abs(place) >= 10_000 }) : String(place));
    return { axis: write, full: write };
  }
  const times = all.map(({ x }) => x as Date);
  const [axis, full] = [axisTimeFormat(times, language), fullTimeFormat(times, language)];
  const time = (place: Point<T>["x"]) => new Date(place);
  return { axis: (place) => axis(time(place)), full: (place) => full(time(place)) };
}

/** Every time there is a point at, in order. */
function timesOf<T>(all: readonly Point<T>[]): Date[] {
  return [...new Set(all.map((point) => placeKey(point) as number))].sort((a, b) => a - b).map((time) => new Date(time));
}

/**
 * The times that an axis with room for `count` has, evenly chosen up to the last one. The scale's own are between them:
 * the hours of a day, each written as that day, or the Sundays between numbers of Mondays. Of many times the scale's own are better: its months.
 */
function timesFor(times: readonly Date[], count: number): Date[] | null {
  const step = Math.ceil(times.length / count);
  return step === 0 || step > 3 ? null : times.filter((_, index) => (times.length - 1 - index) % step === 0);
}

/** Each number of an axis that counts a few things, on which the scale would also have a half of one. */
function wholeTicks<T>(all: readonly Point<T>[], stacked: boolean): number[] | null {
  const values = all.map((point) => point.y ?? 0);
  if (!values.every(Number.isInteger)) return null;
  const most = Math.max(0, ...(stacked ? totalsOf(all).values() : values));
  return most === 0 || most > 5 || Math.min(...values) < 0 ? null : Array.from({ length: most + 1 }, (_, count) => count);
}

function totalsOf<T>(all: readonly Point<T>[]): Map<string | number, number> {
  const totals = new Map<string | number, number>();
  for (const point of all) totals.set(placeKey(point), (totals.get(placeKey(point)) ?? 0) + Math.abs(point.y ?? 0));
  return totals;
}
