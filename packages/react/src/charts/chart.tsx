import { Chart as Drawing } from "@tanstack/charts/react";
import type { ComponentProps, ReactNode } from "react";
import { useMemo } from "react";
import { classNames } from "../class-names.ts";
import { Empty } from "../components/empty.tsx";
import { Skeleton } from "../components/skeleton.tsx";
import { contentKey } from "../hooks/content-key.ts";
import { cartesianDefinition, placeFormats, type Stacked } from "./cartesian.ts";
import { donutDefinition, slicesOf } from "./donut.ts";
import { numberFormats, pageLanguage, percentFormat, type NumberFormat } from "../formats/numbers.ts";
import { Legend, type LegendItem } from "./legend.tsx";
import { pointsOf, type FieldOf, type Points } from "./points.ts";
import { seriesColors } from "./series-colors.ts";
import { ValuesTable } from "./values-table.tsx";

export interface ChartProps<T> extends Omit<ComponentProps<"figure">, "children" | "onSelect"> {
  /** `bar` compares, `line` and `area` show change over time, `donut` shows the parts of a whole. By default `bar`. */
  type?: "bar" | "line" | "area" | "donut";
  /** One object for each place on the chart. While it is `undefined` or `null`, the chart shows that it is loading. */
  data: readonly T[] | null | undefined;
  /** The field with the place: a category, a time (a `Date` or an ISO text) or a number. Or a function of a row. */
  x: FieldOf<T>;
  /** The field with the number, or several, each a series of its own. */
  y: FieldOf<T> | readonly FieldOf<T>[];
  /** The field that says which series a row belongs to, for rows such as `{ month, team, hours }`. */
  series?: FieldOf<T>;
  /** What fields and series are called in the legend and the tooltip: `{ signups: "New accounts" }`. */
  labels?: Readonly<Record<string, string>>;
  /** Series on top of each other; `"percent"` for the share of each. For bars and areas. */
  stacked?: Stacked;
  /** Bars that go to the right, with room for long names. */
  horizontal?: boolean;
  /** How numbers are written: `{ style: "currency", currency: "EUR" }`, or a function. */
  format?: NumberFormat;
  /** In pixels. By default 280, and for horizontal bars as much as they need. */
  height?: number;
  /** Colors by the name of the series, where one has a meaning of its own: `{ Failed: "var(--destructive)" }`. */
  colors?: Readonly<Record<string, string>>;
  /** Of several series and of a donut, unless it is `false`. */
  legend?: boolean;
  /** In the middle of a donut. By default the total. */
  center?: ReactNode;
  /** What the chart shows, for who cannot see it: "Signups by month". */
  "aria-label": string;
  /** Called with the rows of what was clicked, or chosen with Enter. */
  onSelect?: (rows: T[]) => void;
  /** Instead of the chart when there are no rows. */
  empty?: ReactNode;
}

/** A chart in the site's theme, with a legend, tooltips and keyboard control. For any other kind, see `Plot`. */
export function Chart<T>({
  type = "bar", data, x, y, series, labels, stacked = false, horizontal = false, format, height, colors, legend = true, center, onSelect,
  empty = "No data yet", className, "aria-label": label, ...props
}: ChartProps<T>) {
  const language = pageLanguage();
  // Options are written inline, and are new objects each time.
  const options = contentKey([y, x, series, labels, format, colors, stacked].map((option) => (typeof option === "function" ? String(option) : option)));
  const drawn = useMemo(() => {
    if (!data?.length) return null;
    const numbers = numberFormats(format, language);
    const percent = percentFormat(language);
    const points = pointsOf({ data, x, y, ...(series !== undefined ? { series } : {}), ...(labels ? { labels } : {}) });
    if (type === "donut") return donut(points, numbers, percent, colors, language);
    const paints = seriesColors(points.series, colors);
    return {
      points,
      definition: cartesianDefinition({ type, points, colors: paints, stacked, horizontal, numbers, percent, language }),
      legend: points.series.length > 1 ? points.series.map((name, index): LegendItem => ({ name, color: paints[index]! })) : [],
      total: null,
      numbers,
      rowsOf: (point: { datum: unknown }) => [(point.datum as { row: T }).row],
    };
    // `options` stands for those that are objects.
  }, [data, type, horizontal, language, options]);

  if (!data) return <Skeleton height={height ?? 280} className="fl-chart-loading" />;
  if (!drawn) return <Empty>{empty}</Empty>;

  const { points, definition, total, numbers, rowsOf } = drawn;
  const places = new Set(points.all.map((point) => String(point.x))).size;
  const bars = places * (stacked ? 1 : points.series.length);
  const pixels = height ?? (type === "bar" && horizontal ? Math.max(120, places * 20 + bars * 16 + 40) : type === "donut" ? 220 : 280);
  return (
    <figure {...props} className={classNames("fl-chart", type === "donut" && "fl-chart-donut", className)}>
      <div className="fl-chart-drawing">
        <Drawing
          definition={definition as Parameters<typeof Drawing>[0]["definition"]}
          ariaLabel={label}
          height={pixels}
          {...(onSelect ? { onSelect: (point: { datum: unknown } | null) => point && onSelect(rowsOf(point)) } : {})}
        />
        {type === "donut" && <div className="fl-chart-center">{center ?? <strong>{numbers.full(total ?? 0)}</strong>}</div>}
      </div>
      {legend && <Legend items={drawn.legend} />}
      <ValuesTable caption={label} points={points} place={placeFormats(points, language).full} number={numbers.full} />
    </figure>
  );
}

function donut<T>(points: Points<T>, numbers: ReturnType<typeof numberFormats>, percent: (value: number) => string, colors: Readonly<Record<string, string>> | undefined, language: string | undefined) {
  const slices = slicesOf(points, language);
  const total = slices.reduce((sum, { value }) => sum + value, 0);
  const paints = seriesColors(slices.map(({ name }) => name), colors);
  return {
    points,
    definition: donutDefinition(slices, paints, numbers, percent),
    legend: slices.map(({ name, value }, index): LegendItem => ({ name, color: paints[index]!, value: percent(value / total) })),
    total,
    numbers,
    rowsOf: (point: { datum: unknown }) => (point.datum as { rows: T[] }).rows,
  };
}
