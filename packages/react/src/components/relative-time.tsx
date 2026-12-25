import type { ComponentProps } from "react";
import { reportToAuthor } from "../author-error.ts";
import { useNow } from "../hooks/use-now.ts";

export interface RelativeTimeProps extends Omit<ComponentProps<"time">, "dateTime" | "children"> {
  /** When: `record.createdAt`, a `Date`, or milliseconds. Without one, nothing shows. */
  at: string | number | Date | null | undefined;
}

/** How long ago something was, or how soon it will be: "3m ago", "in 2h". It keeps up by itself, and has the exact time on hover. */
export function RelativeTime({ at, ...props }: RelativeTimeProps) {
  const now = useNow();
  if (at == null) return null;
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) {
    reportToAuthor(`<RelativeTime at> needs a time, not ${JSON.stringify(at)}.`);
    return null;
  }
  return (
    <time title={date.toLocaleString()} {...props} dateTime={date.toISOString()}>
      {relativeTo(now, date)}
    </time>
  );
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function relativeTo(now: number, date: Date): string {
  const language = document.documentElement.lang || undefined;
  const from = date.getTime() - now;
  const away = Math.abs(from);
  if (away >= 30 * DAY) {
    const sameYear = date.getFullYear() === new Date(now).getFullYear();
    return date.toLocaleDateString(language, { month: "short", day: "numeric", year: sameYear ? undefined : "numeric" });
  }
  const say = (count: number, unit: Intl.RelativeTimeFormatUnit) =>
    new Intl.RelativeTimeFormat(language, { style: "narrow", numeric: "auto" }).format(count, unit);
  if (away < 45_000) return say(0, "second");
  // Rounded first, so that 59.6 minutes are an hour, and the 45 seconds from above a minute.
  if (away < HOUR - MINUTE / 2) return say(Math.sign(from) * Math.max(1, Math.round(away / MINUTE)), "minute");
  if (away < DAY - HOUR / 2) return say(Math.sign(from) * Math.round(away / HOUR), "hour");
  return say(Math.round(from / DAY), "day");
}
