/**
 * Times as the viewer's clock shows them, kept as if that were UTC: a day is the same day everywhere,
 * and the scale of a chart puts its ticks at midnights and full hours of UTC, which then are the viewer's.
 */

const DAY_ONLY = /^\d{4}-\d{2}(-\d{2})?$/;
const TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;

/** `value` as such a time, or null when it is none: a `Date`, `2026-01-05`, `2026-01`, or a full ISO time. */
export function toWallTime(value: unknown): Date | null {
  if (typeof value === "string") {
    // A day is the same day everywhere.
    if (DAY_ONLY.test(value)) return validDate(new Date(value));
    return TIME.test(value) ? toWallTime(new Date(value)) : null;
  }
  if (!(value instanceof Date)) return null;
  return validDate(new Date(value.getTime() - value.getTimezoneOffset() * 60_000));
}

const validDate = (date: Date) => (Number.isNaN(date.getTime()) ? null : date);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

type Style = Intl.DateTimeFormatOptions;

/** How to write `times` on an axis: no more than what tells them apart. */
export function axisTimeFormat(times: readonly Date[], language: string | undefined): (time: Date) => string {
  const stamps = times.map((time) => time.getTime());
  const span = Math.max(...stamps) - Math.min(...stamps);
  const daysOnly = stamps.every((stamp) => stamp % DAY === 0);
  const monthsOnly = daysOnly && times.length > 1 && times.every((time) => time.getUTCDate() === 1);
  const style: Style = monthsOnly
    ? { month: "short", ...(span > 330 * DAY ? { year: "2-digit" } : {}) }
    : daysOnly || span > 3 * DAY
      ? { month: "short", day: "numeric" }
      : span > DAY
        ? { month: "short", day: "numeric", hour: "numeric" }
        : { hour: "numeric", minute: "2-digit" };
  return wallTimeFormat(style, language);
}

/** The same in full, for the tooltip. */
export function fullTimeFormat(times: readonly Date[], language: string | undefined): (time: Date) => string {
  const daysOnly = times.every((time) => time.getTime() % DAY === 0);
  return wallTimeFormat(daysOnly ? { dateStyle: "medium" } : { dateStyle: "medium", timeStyle: "short" }, language);
}

function wallTimeFormat(style: Style, language: string | undefined): (time: Date) => string {
  const format = new Intl.DateTimeFormat(language, { ...style, timeZone: "UTC" });
  return (time) => format.format(time);
}
