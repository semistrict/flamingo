import { daysAfter } from "./days.js";

// Shown until the viewer connects a calendar: [days from today, start, minutes, title]. No start is all day.
const SAMPLE = [
  [0, 9.5, 15, "Standup"],
  [0, 14, 60, "Design review"],
  [1, 9.5, 15, "Standup"],
  [1, 11, 45, "Interview: platform engineer"],
  [1, 16, 30, "Coffee with Ada"],
  [2, null, 2, "Team offsite"],
  [2, 18.5, 120, "Offsite dinner"],
  [4, 9.5, 15, "Standup"],
  [4, 13, 60, "Lunch & learn: live queries"],
  [6, 10, 90, "Planning"],
];

export const sampleEvents = ({ start }) =>
  SAMPLE.map(([day, hour, length, title]) => {
    const at = daysAfter(start, day);
    if (hour === null) return { at, until: daysAfter(at, length), allDay: true, title };
    at.setMinutes(hour * 60);
    return { at, until: new Date(at.getTime() + length * 60_000), allDay: false, title };
  });
