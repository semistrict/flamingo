import { daysAfter, type Span } from "@/lib/days";
import type { CalendarEvent } from "@/lib/events";

/** Shown until the viewer connects a calendar: a day from today, when, how long, and what. */
const SAMPLE: { day: number; hour?: number; minutes?: number; days?: number; title: string }[] = [
  { day: 0, hour: 9.5, minutes: 15, title: "Standup" },
  { day: 0, hour: 14, minutes: 60, title: "Design review" },
  { day: 1, hour: 9.5, minutes: 15, title: "Standup" },
  { day: 1, hour: 11, minutes: 45, title: "Interview: platform engineer" },
  { day: 1, hour: 16, minutes: 30, title: "Coffee with Ada" },
  { day: 2, days: 2, title: "Team offsite" },
  { day: 2, hour: 18.5, minutes: 120, title: "Offsite dinner" },
  { day: 4, hour: 9.5, minutes: 15, title: "Standup" },
  { day: 4, hour: 13, minutes: 60, title: "Lunch & learn: live queries" },
  { day: 6, hour: 10, minutes: 90, title: "Planning" },
];

export const sampleEvents = ({ start }: Span): CalendarEvent[] =>
  SAMPLE.map(({ day, hour, minutes = 0, days = 1, title }) => {
    const at = daysAfter(start, day);
    if (hour === undefined) return { at, until: daysAfter(at, days), allDay: true, title };
    at.setMinutes(hour * 60);
    return { at, until: new Date(at.getTime() + minutes * 60_000), allDay: false, title };
  });
