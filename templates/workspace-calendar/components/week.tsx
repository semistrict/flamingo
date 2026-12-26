import { daysAfter } from "@/lib/days";
import { isOn, type CalendarEvent } from "@/lib/events";

const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" });
const fullDate = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric" });
const time = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });

/** Seven days with their events: side by side, or one below the other on a narrow screen. */
export function Week({ start, events }: { start: Date; events: CalendarEvent[] }) {
  return (
    <ol
      aria-label="Next seven days"
      className="m-0 grid list-none divide-y divide-border overflow-hidden rounded-lg border bg-card p-0 md:grid-cols-7 md:divide-x md:divide-y-0"
    >
      {Array.from({ length: 7 }, (_, index) => (
        <Day key={index} day={daysAfter(start, index)} isToday={index === 0} events={events} />
      ))}
    </ol>
  );
}

function Day({ day, isToday, events }: { day: Date; isToday: boolean; events: CalendarEvent[] }) {
  const own = events.filter((event) => isOn(event, day));
  return (
    <li
      aria-label={fullDate.format(day)}
      aria-current={isToday ? "date" : undefined}
      className="group grid min-w-0 grid-cols-[56px_minmax(0,1fr)] gap-2 p-3 aria-[current]:bg-primary/5 md:block md:min-h-84 md:px-2"
    >
      <header className="flex flex-col items-center gap-1 text-xs text-muted-foreground md:flex-row md:justify-between md:px-1 md:pb-3">
        {weekday.format(day)}
        <strong className="grid size-7 place-items-center rounded-full text-sm text-foreground group-aria-[current]:bg-primary group-aria-[current]:text-primary-foreground">
          {day.getDate()}
        </strong>
      </header>
      <div className="grid content-start gap-1.5">
        {own.map((event, index) => (
          <Event key={index} event={event} />
        ))}
        {own.length === 0 && <span className="text-xs leading-7 text-muted-foreground md:hidden">Free</span>}
      </div>
    </li>
  );
}

function Event({ event: { at, until, allDay, title } }: { event: CalendarEvent }) {
  const when = allDay ? "All day" : until > at ? time.formatRange(at, until) : time.format(at);
  return (
    <article className={`grid animate-rise rounded-sm border-l-3 px-2 py-1.5 text-xs wrap-anywhere stagger ${allDay ? "border-chart-2 bg-chart-2/15" : "border-primary bg-primary/10"}`}>
      <time dateTime={at.toISOString()} className="text-[11px] text-muted-foreground tabular-nums">
        {when}
      </time>
      <strong className="font-medium">{title}</strong>
    </article>
  );
}
