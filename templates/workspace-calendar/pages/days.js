const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

/** From now until the seventh midnight. */
export function nextSevenDays() {
  const start = new Date();
  return { start, end: daysAfter(start, 7) };
}

/** Midnight at the beginning of a day. */
export const daysAfter = (start, count) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + count);

/** Whether an event is on a day, which may be one of several that it takes. */
export const isOn = ({ at, until }, day) => at < daysAfter(day, 1) && (at >= day || until > day);

export const weekName = ({ start }) => `${date.formatRange(start, daysAfter(start, 6))} · ${date.resolvedOptions().timeZone}`;
