import { daysAfter } from "@/lib/days";

export interface CalendarEvent {
  at: Date;
  until: Date;
  allDay: boolean;
  title: string;
}

/** Whether an event is on a day, which may be one of several that it takes. */
export const isOn = ({ at, until }: CalendarEvent, day: Date) => at < daysAfter(day, 1) && (at >= day || until > day);
