import type { ReactNode } from "react";
import { DayPicker, type ChevronProps, type ClassNames, type DayPickerProps } from "react-day-picker";
import { classNames } from "../class-names.ts";
import { Icon } from "../components/icon.tsx";

export interface DateRange {
  from: Date | undefined;
  to?: Date;
}

/** Which days: one, several, a range, those before or after one, the days of the week (0 is Sunday), or what a function says. */
export type DayMatcher = boolean | Date | Date[] | DateRange | { before: Date } | { after: Date } | { dayOfWeek: number[] } | ((day: Date) => boolean);

interface Shown {
  /** The month to show, when the page decides it. */
  month?: Date;
  onMonthChange?(month: Date): void;
  /** The month to begin with. By default that of the chosen day, or this one. */
  defaultMonth?: Date;
  numberOfMonths?: number;
  /** `dropdown` to go to a month and a year at once, between `startMonth` and `endMonth`. */
  captionLayout?: "label" | "dropdown";
  startMonth?: Date;
  endMonth?: Date;
  /** Days that cannot be chosen: `{ before: new Date() }`. */
  disabled?: DayMatcher | DayMatcher[];
  /** 0 is Sunday. By default as is usual where the viewer is. */
  weekStartsOn?: 0 | 1 | 2 | 3 | 4 | 5 | 6;
  showWeekNumber?: boolean;
  showOutsideDays?: boolean;
  /** Days with a name of their own, for `modifiersClassNames` to style: `{ busy: busyDays }`. */
  modifiers?: Record<string, DayMatcher | DayMatcher[] | undefined>;
  modifiersClassNames?: Record<string, string>;
  /** Whether a day stays chosen when it is clicked again. */
  required?: boolean;
  autoFocus?: boolean;
  footer?: ReactNode;
  className?: string;
  "aria-label"?: string;
}

interface Single {
  mode?: "single";
  selected?: Date;
  onSelect?(day: Date | undefined): void;
}
interface Multiple {
  mode: "multiple";
  selected?: Date[];
  onSelect?(days: Date[] | undefined): void;
}
interface Range {
  mode: "range";
  selected?: DateRange;
  onSelect?(range: DateRange | undefined): void;
}

export type CalendarProps = Shown & (Single | Multiple | Range);

/** A month of days to choose from, as in shadcn/ui: `<Calendar mode="range" selected={range} onSelect={setRange} />`. */
export function Calendar({ mode = "single", className, weekStartsOn = localWeekStart(), showOutsideDays = true, ...props }: CalendarProps) {
  const shown = { defaultMonth: firstDay(props.selected), ...props, mode, weekStartsOn, showOutsideDays } as DayPickerProps;
  return <DayPicker {...shown} className={classNames("fl-calendar", className)} classNames={CLASSES} components={{ Chevron }} />;
}

const firstDay = (selected: Date | Date[] | DateRange | undefined) => (selected && "from" in selected ? selected.from : [selected].flat()[0]);

const ICONS = { left: "previous", right: "next", up: "chevron", down: "chevron" } as const;

function Chevron({ orientation = "down" }: ChevronProps) {
  return <Icon name={ICONS[orientation]} size={orientation === "down" ? 13 : 16} />;
}

/** The first day of the week where the viewer is. Monday where the browser cannot say. */
function localWeekStart(): Shown["weekStartsOn"] {
  const locale = new Intl.Locale(navigator.language) as Intl.Locale & { weekInfo?: { firstDay: number }; getWeekInfo?(): { firstDay: number } };
  const firstDay = (locale.getWeekInfo?.() ?? locale.weekInfo)?.firstDay ?? 1;
  return (firstDay % 7) as Shown["weekStartsOn"];
}

const CLASSES: Partial<ClassNames> = {
  months: "fl-calendar-months",
  month: "fl-calendar-month",
  nav: "fl-calendar-nav",
  button_previous: "fl-calendar-turn",
  button_next: "fl-calendar-turn",
  month_caption: "fl-calendar-caption",
  caption_label: "fl-calendar-label",
  dropdowns: "fl-calendar-dropdowns",
  dropdown_root: "fl-calendar-dropdown",
  dropdown: "fl-calendar-select",
  month_grid: "fl-calendar-grid",
  weekday: "fl-calendar-weekday",
  week_number: "fl-calendar-week-number",
  day: "fl-calendar-cell",
  day_button: "fl-calendar-day",
  today: "fl-calendar-today",
  selected: "fl-calendar-selected",
  outside: "fl-calendar-outside",
  disabled: "fl-calendar-disabled",
  hidden: "fl-calendar-hidden",
  range_start: "fl-calendar-range-start",
  range_middle: "fl-calendar-range-middle",
  range_end: "fl-calendar-range-end",
  footer: "fl-calendar-footer",
};
