import { Popover } from "@base-ui/react/popover";
import { useId, useState } from "react";
import { classNames } from "../class-names.ts";
import { useFieldControl } from "../components/field.tsx";
import { Icon } from "../components/icon.tsx";
import { pageLanguage } from "../formats/numbers.ts";
import { TOUCH, useMedia } from "../hooks/use-media.ts";
import { Calendar, type DayMatcher } from "./calendar.tsx";
import { parseIsoDay, toIsoDay } from "./iso-day.ts";

export interface DatePickerProps {
  /** The day as text, `2026-03-01`, which is also how to store it. */
  value: string | null | undefined;
  /** Called with the day as text, or null when it was taken back. */
  onChange(value: string | null): void;
  /** The first and the last day that can be chosen, as text. */
  min?: string;
  max?: string;
  placeholder?: string;
  required?: boolean;
  disabled?: boolean;
  name?: string;
  id?: string;
  className?: string;
  "aria-label"?: string;
}

/** A field for a date: a calendar opens from it, on phones and tablets their own. */
export function DatePicker(props: DatePickerProps) {
  const touch = useMedia(TOUCH);
  return touch ? <OwnOfDevice {...props} /> : <CalendarField {...props} />;
}

function OwnOfDevice({ value, onChange, className, placeholder: _placeholder, ...props }: DatePickerProps) {
  return (
    <input
      {...props}
      {...useFieldControl(props)}
      type="date"
      value={value?.slice(0, 10) ?? ""}
      onChange={(event) => onChange(event.target.value || null)}
      className={classNames("fl-input", className)}
    />
  );
}

function CalendarField({ value, onChange, min, max, placeholder = "Choose a date", required, disabled, name, className, ...props }: DatePickerProps) {
  const [open, setOpen] = useState(false);
  const ownId = useId();
  const field = useFieldControl(props);
  const id = props.id ?? field.id ?? ownId;
  // The label and then the date, as a button is named by its text alone.
  const labelledBy = props["aria-label"] ? undefined : classNames(field["aria-labelledby"], id);
  const day = parseIsoDay(value);
  const [first, last] = [parseIsoDay(min), parseIsoDay(max)];
  const outside: DayMatcher[] = [...(first ? [{ before: first }] : []), ...(last ? [{ after: last }] : [])];
  const text = day?.toLocaleDateString(pageLanguage(), { dateStyle: "medium" });

  return (
    <Popover.Root open={open} onOpenChange={(next) => setOpen(next)}>
      <Popover.Trigger
        {...field}
        id={id}
        aria-label={props["aria-label"] && [props["aria-label"], text].filter(Boolean).join(", ")}
        aria-labelledby={labelledBy}
        disabled={disabled}
        data-placeholder={day ? undefined : ""}
        className={classNames("fl-select-trigger", className)}
      >
        <span className="fl-select-value">{text ?? placeholder}</span>
        <span className="fl-select-chevron">
          <Icon name="calendar" size={14} />
        </span>
      </Popover.Trigger>
      {name ? <input type="hidden" name={name} value={day ? toIsoDay(day) : ""} disabled={disabled} /> : null}
      <Popover.Portal>
        <Popover.Positioner className="fl-positioner" align="start" sideOffset={6} collisionPadding={8}>
          <Popover.Popup className="fl-popup fl-calendar-popup" aria-label={props["aria-label"] ?? placeholder}>
            <Calendar
              selected={day}
              onSelect={(next) => {
                onChange(next ? toIsoDay(next) : null);
                setOpen(false);
              }}
              required={required}
              disabled={outside}
              defaultMonth={day ?? (first && first > new Date() ? first : last && last < new Date() ? last : undefined)}
              startMonth={first}
              endMonth={last}
              autoFocus
            />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
