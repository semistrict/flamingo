const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" });

/** From now until the seventh midnight. */
export function nextSevenDays() {
  const start = new Date();
  return { start, end: daysAfter(start, 7) };
}

/** Midnight at the beginning of a day. */
const daysAfter = (start, count) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + count);

export const weekName = ({ start }) => `${date.formatRange(start, daysAfter(start, 6))} · ${date.resolvedOptions().timeZone}`;

export function Week({ start }) {
  const days = Array.from({ length: 7 }, (_, index) => daysAfter(start, index));
  return (
    <ol id="week" aria-label="Next seven days">
      {days.map((day) => (
        <li key={day.getTime()}>
          {weekday.format(day)}
          <strong>{day.getDate()}</strong>
        </li>
      ))}
    </ol>
  );
}
