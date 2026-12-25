import { Fragment, useState } from "react";
import { Button, useAction } from "flamingo/react";
import { listEvents } from "./calendar.js";

const day = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "short", day: "numeric" });
const time = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });

export function Events({ calendar, week, firstPage }) {
  const [events, setEvents] = useState(firstPage.events);
  const [nextPage, setNextPage] = useState(firstPage.nextPage);
  const more = useAction(async () => {
    const page = await listEvents(calendar, week, nextPage);
    setEvents([...events, ...page.events]);
    setNextPage(page.nextPage);
  });

  if (!events.length && !nextPage) return <p role="status">No upcoming events this week.</p>;
  return (
    <>
      <section aria-label="Events">
        {events.map(({ at, allDay, title }, index) => {
          const heading = day.format(at);
          const isNewDay = !index || heading !== day.format(events[index - 1].at);
          return (
            <Fragment key={index}>
              {isNewDay && <h2>{heading}</h2>}
              <article>
                <time>{allDay ? "All day" : time.format(at)}</time>
                <strong>{title}</strong>
              </article>
            </Fragment>
          );
        })}
      </section>
      {nextPage && (
        <Button size="sm" disabled={more.pending} onClick={() => more.run()}>
          Show more events
        </Button>
      )}
    </>
  );
}
