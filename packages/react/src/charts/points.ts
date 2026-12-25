import { reportToAuthor } from "../author-error.ts";
import { toWallTime } from "../formats/wall-time.ts";

/** A field of the rows by its name, or a function of a row. */
export type FieldOf<T> = (keyof T & string) | ((row: T) => unknown);

/** One value of the chart, in the form that every kind of chart is drawn from. */
export interface Point<T> {
  /** A time is a `Date` as `toWallTime` gives it. */
  x: string | number | Date;
  /** Null where there is a gap. */
  y: number | null;
  series: string;
  row: T;
}

export interface PointsInput<T> {
  data: readonly T[];
  x: FieldOf<T>;
  y: FieldOf<T> | readonly FieldOf<T>[];
  series?: FieldOf<T>;
  labels?: Readonly<Record<string, string>>;
}

export interface Points<T> {
  all: Point<T>[];
  /** The names of the series, in the order they are first found, which decides their colors. */
  series: string[];
  /** What the x of every point is. */
  xKind: "time" | "number" | "category";
}

/** The rows as points: one for each row and each of its `y`. */
export function pointsOf<T>({ data, x, y, series, labels = {} }: PointsInput<T>): Points<T> {
  const fields = Array.isArray(y) ? (y as readonly FieldOf<T>[]) : [y as FieldOf<T>];
  const nameOf = (name: string) => labels[name] ?? name;
  const fieldNames = fields.map((field, index) => nameOf(typeof field === "string" ? field : fields.length === 1 ? "Value" : `Value ${index + 1}`));

  const places = placesOf(data.map((row) => read(row, x)));
  const all = data.flatMap((row, at) =>
    fields.map((field, index): Point<T> => {
      const own = series === undefined ? null : read(row, series);
      const names = [...(own == null ? [] : [nameOf(String(own))]), ...(own == null || fields.length > 1 ? [fieldNames[index]!] : [])];
      const name = names.join(", ");
      return { x: places.values[at]!, y: toNumber(read(row, field), field), series: name, row };
    }),
  );
  return { all, series: [...new Set(all.map((point) => point.series))], xKind: places.kind };
}

function read<T>(row: T, field: FieldOf<T>): unknown {
  return typeof field === "function" ? field(row) : row[field];
}

/** Times or numbers if they all are; else the names of categories. */
function placesOf(values: readonly unknown[]): { kind: Points<unknown>["xKind"]; values: Point<unknown>["x"][] } {
  const times = values.map(toWallTime);
  if (times.length > 0 && times.every((time) => time !== null)) return { kind: "time", values: times };
  if (values.length > 0 && values.every((value) => typeof value === "number" && Number.isFinite(value))) return { kind: "number", values: values as number[] };
  return { kind: "category", values: values.map((value) => (value == null || value === "" ? "None" : String(value))) };
}

function toNumber(value: unknown, field: unknown): number | null {
  if (value == null || value === "") return null;
  const number = Number(value);
  if (Number.isFinite(number)) return number;
  reportToAuthor(`A chart's y needs numbers, and ${typeof field === "string" ? `'${field}'` : "one of the values"} is ${JSON.stringify(value)}.`);
  return null;
}
