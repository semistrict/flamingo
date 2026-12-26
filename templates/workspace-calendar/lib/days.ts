const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

/** The time that is shown. */
export interface Span {
  start: Date;
  end: Date;
}

/** From now until the seventh midnight. */
export function nextSevenDays(): Span {
  const start = new Date();
  return { start, end: daysAfter(start, 7) };
}

/** Midnight at the beginning of a day. */
export const daysAfter = (start: Date, count: number) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + count);

export const weekName = ({ start }: Span) => `${date.formatRange(start, daysAfter(start, 6))} · ${date.resolvedOptions().timeZone}`;
