import { daysAfter, isOn } from "./days.js";

const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" });
const fullDate = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric" });
const time = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });

/** Seven days with their events: side by side, or one below the other on a narrow screen. */
export function Week({ start, events = [] }) {
  const today = daysAfter(start, 0);
  const days = Array.from({ length: 7 }, (_, index) => daysAfter(start, index));
  return (
    <ol id="week" aria-label="Next seven days">
      {days.map((day) => {
        const own = events.filter((event) => isOn(event, day));
        return (
          <li key={day.getTime()} aria-label={fullDate.format(day)} aria-current={day.getTime() === today.getTime() ? "date" : undefined}>
            <header>
              {weekday.format(day)} <strong>{day.getDate()}</strong>
            </header>
            <div className="events">
              {own.map((event, index) => (
                <Event key={index} event={event} />
              ))}
              {own.length === 0 && <span className="free">Free</span>}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function Event({ event: { at, until, allDay, title } }) {
  const when = allDay ? "All day" : until > at ? time.formatRange(at, until) : time.format(at);
  return (
    <article className={allDay ? "all-day" : undefined}>
      <time dateTime={at.toISOString()}>{when}</time>
      <strong>{title}</strong>
    </article>
  );
}
