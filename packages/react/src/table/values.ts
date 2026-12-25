import { numberFormats, type NumberFormat } from "../formats/numbers.ts";
import { fullTimeFormat, toWallTime } from "../formats/wall-time.ts";

/** A full day, or a time: `2026-12` may be anything. */
const HAS_DAY = /^\d{4}-\d{2}-\d{2}($|[T ]\d{2}:\d{2})/;

/** A value as a cell writes it: numbers, days and times as people do, lists with commas. */
export function valueText(value: unknown, format: NumberFormat | undefined, language: string | undefined): string {
  if (value == null) return "";
  if (typeof value === "number") return numberFormats(format, language).full(value);
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (Array.isArray(value)) return value.map((item) => valueText(item, format, language)).join(", ");
  if (value instanceof Date || (typeof value === "string" && HAS_DAY.test(value))) {
    const time = toWallTime(value);
    if (time) return fullTimeFormat([time], language)(time);
  }
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

/** Whether it is a number, a day or a time, which are read at a glance if they are on one line. */
export const isSize = (value: unknown) => typeof value === "number" || value instanceof Date || (typeof value === "string" && HAS_DAY.test(value));

/** The order of two values of one column: numbers and times by size, texts as a dictionary has them, with `item 9` before `item 10`. */
export function valueOrder(language: string | undefined): (a: unknown, b: unknown) => number {
  const { compare } = new Intl.Collator(language, { numeric: true, sensitivity: "base" });
  return (a, b) => {
    const [first, second] = [sizeOf(a), sizeOf(b)];
    return first !== null && second !== null ? first - second : compare(String(a), String(b));
  };
}

const sizeOf = (value: unknown) => (typeof value === "number" || typeof value === "boolean" || value instanceof Date ? Number(value) : null);

export const isMissing = (value: unknown) => value == null || value === "";
