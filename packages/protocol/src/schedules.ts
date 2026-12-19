import { z } from "zod";
import { BindingNameSchema, BINDING_NAME_RE, RESERVED_ENV_NAMES } from "./code.ts";

export const MAX_SCHEDULES_PER_DATABASE = 25;
export const MAX_SCHEDULE_RUN_HISTORY = 50;
export const MIN_SCHEDULE_INTERVAL_MINUTES = 5;
export const MAX_SCHEDULE_INTERVAL_MINUTES = 43_200; // 30 days
export const MAX_SCHEDULE_ARGS = 16;
export const MAX_SCHEDULE_ARGS_BYTES = 16 * 1024;
export const MAX_SCHEDULE_NAME_LENGTH = 80;

export const SCHEDULE_METHOD_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
export const FORBIDDEN_SCHEDULE_METHODS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const INTERVAL_EXPR_RE = /^every\s+(\d+)\s*([mhd])$/i;
const CRON_FIELD_ITEM_RE = /^(?:(\*)|\*\/(\d+)|(\d+)|(\d+)-(\d+)(?:\/(\d+))?)$/;
const DAYS_PER_MONTH_MAX = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
const WEEKDAY_NAMES = [
  "Sundays",
  "Mondays",
  "Tuesdays",
  "Wednesdays",
  "Thursdays",
  "Fridays",
  "Saturdays",
] as const;

export interface ParsedIntervalSchedule {
  kind: "interval";
  normalized: string;
  count: number;
  unit: "m" | "h" | "d";
  intervalMinutes: number;
  intervalMs: number;
}

export interface ParsedCronSchedule {
  kind: "cron";
  normalized: string;
  fields: [string, string, string, string, string];
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  daysOfWeek: number[];
  minutesSet: ReadonlySet<number>;
  hoursSet: ReadonlySet<number>;
  daysOfMonthSet: ReadonlySet<number>;
  monthsSet: ReadonlySet<number>;
  daysOfWeekSet: ReadonlySet<number>;
  domIsWildcard: boolean;
  dowIsWildcard: boolean;
}

export type ParsedScheduleExpression = ParsedIntervalSchedule | ParsedCronSchedule;

export interface SchedulePreset {
  id: string;
  label: string;
  expression: string;
}

export const SCHEDULE_PRESETS: readonly SchedulePreset[] = [
  { id: "every-5m", label: "Every 5 min", expression: "every 5m" },
  { id: "every-15m", label: "Every 15 min", expression: "every 15m" },
  { id: "every-1h", label: "Every hour", expression: "every 1h" },
  { id: "every-6h", label: "Every 6 hours", expression: "every 6h" },
  { id: "daily-09", label: "Daily at 09:00 UTC", expression: "0 9 * * *" },
  { id: "weekdays-09", label: "Weekdays at 09:00 UTC", expression: "0 9 * * 1-5" },
] as const;

function parseCronField(
  raw: string,
  label: string,
  min: number,
  max: number,
  allowSundaySeven = false,
): { values: number[]; isWildcard: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`Invalid cron ${label} field: empty.`);
  }
  const upperBound = allowSundaySeven ? 7 : max;
  const result = new Set<number>();
  const parts = trimmed.split(",");
  const isWildcard = parts.length === 1 && (parts[0] === "*" || parts[0] === "*/1");

  for (const part of parts) {
    if (!part) {
      throw new Error(`Invalid cron ${label} field '${raw}': empty list item.`);
    }
    const match = CRON_FIELD_ITEM_RE.exec(part);
    if (!match) {
      throw new Error(`Invalid cron ${label} token '${part}'.`);
    }
    const [, star, starStep, single, rangeStart, rangeEnd, rangeStep] = match;
    if (star) {
      for (let v = min; v <= max; v++) result.add(v);
      continue;
    }
    if (starStep !== undefined) {
      const step = Number(starStep);
      if (!Number.isSafeInteger(step) || step < 1 || step > max - min + 1) {
        throw new Error(`Invalid cron ${label} step '*/${starStep}'.`);
      }
      for (let v = min; v <= max; v += step) result.add(v);
      continue;
    }
    if (single !== undefined) {
      const val = Number(single);
      if (!Number.isSafeInteger(val) || val < min || val > upperBound) {
        throw new Error(`Cron ${label} value '${single}' is out of range (${min}–${upperBound}).`);
      }
      result.add(allowSundaySeven && val === 7 ? 0 : val);
      continue;
    }
    const start = Number(rangeStart);
    const end = Number(rangeEnd);
    const step = rangeStep !== undefined ? Number(rangeStep) : 1;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < min ||
      end > upperBound ||
      start > end
    ) {
      throw new Error(`Invalid cron ${label} range '${part}' (valid range: ${min}–${upperBound}).`);
    }
    if (!Number.isSafeInteger(step) || step < 1 || step > upperBound - min + 1) {
      throw new Error(`Invalid cron ${label} step in '${part}'.`);
    }
    for (let v = start; v <= end; v += step) {
      result.add(allowSundaySeven && v === 7 ? 0 : v);
    }
  }

  if (result.size === 0) {
    throw new Error(`Cron ${label} field '${raw}' matches no values.`);
  }
  return { values: [...result].sort((a, b) => a - b), isWildcard };
}

function daysInUtcMonth(year: number, month1Based: number): number {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
}

function cronMatchesDay(cron: ParsedCronSchedule, year: number, month1Based: number, day: number): boolean {
  if (!cron.monthsSet.has(month1Based)) return false;
  if (cron.domIsWildcard && cron.dowIsWildcard) return true;
  const dow = new Date(Date.UTC(year, month1Based - 1, day)).getUTCDay();
  if (cron.domIsWildcard) return cron.daysOfWeekSet.has(dow);
  if (cron.dowIsWildcard) return cron.daysOfMonthSet.has(day);
  return cron.daysOfMonthSet.has(day) || cron.daysOfWeekSet.has(dow);
}

function hasAdjacentMatchingDays(cron: ParsedCronSchedule): boolean {
  if (cron.domIsWildcard && cron.dowIsWildcard) return true;
  // Scan one full leap-year cycle (4 years = 1461 days) to verify whether any two consecutive UTC dates match.
  let prevMatched = false;
  for (let year = 2024; year <= 2027; year++) {
    for (let month = 1; month <= 12; month++) {
      const days = daysInUtcMonth(year, month);
      for (let day = 1; day <= days; day++) {
        const matched = cronMatchesDay(cron, year, month, day);
        if (matched && prevMatched) return true;
        prevMatched = matched;
      }
    }
  }
  return false;
}

function assertCronFeasibleAndIntervalSafe(cron: ParsedCronSchedule): void {
  // Ensure at least one calendar day can match (reject impossible dates like Feb 31).
  if (cron.dowIsWildcard) {
    let anyPossible = false;
    for (const month of cron.months) {
      const maxDay = DAYS_PER_MONTH_MAX[month - 1]!;
      if (cron.daysOfMonth.some((d) => d <= maxDay)) {
        anyPossible = true;
        break;
      }
    }
    if (!anyPossible) {
      throw new Error(
        `Cron expression '${cron.normalized}' never matches any valid calendar date.`,
      );
    }
  }

  // Check minimum gap between consecutive occurrences within the same hour.
  const { minutes, hours } = cron;
  for (let i = 0; i < minutes.length - 1; i++) {
    const gap = minutes[i + 1]! - minutes[i]!;
    if (gap < MIN_SCHEDULE_INTERVAL_MINUTES) {
      throw new Error(
        `Cron expression '${cron.normalized}' fires every ${gap} minute${gap === 1 ? "" : "s"}, which is below the minimum interval of ${MIN_SCHEDULE_INTERVAL_MINUTES} minutes.`,
      );
    }
  }

  // Check wrap-around gap across adjacent hours (e.g. :58 and :00 of next hour).
  const wrapGap = 60 - minutes[minutes.length - 1]! + minutes[0]!;
  if (wrapGap < MIN_SCHEDULE_INTERVAL_MINUTES) {
    let hasAdjacentHoursSameDay = false;
    for (let i = 0; i < hours.length - 1; i++) {
      if (hours[i + 1]! - hours[i]! === 1) {
        hasAdjacentHoursSameDay = true;
        break;
      }
    }
    const wrapsMidnight =
      cron.hoursSet.has(23) && cron.hoursSet.has(0) && hasAdjacentMatchingDays(cron);
    if (hasAdjacentHoursSameDay || wrapsMidnight) {
      throw new Error(
        `Cron expression '${cron.normalized}' can fire ${wrapGap} minute${wrapGap === 1 ? "" : "s"} apart across an hour boundary, which is below the minimum interval of ${MIN_SCHEDULE_INTERVAL_MINUTES} minutes.`,
      );
    }
  }
}

/**
 * Parse and validate a schedule expression:
 * - Human-readable interval: `every <N><m|h|d>` (5 minutes to 30 days / 43,200 minutes)
 * - Standard 5-field UTC cron: `min hour dom mon dow` (enforcing >= 5 minutes between consecutive runs)
 */
export function parseScheduleExpression(expr: string): ParsedScheduleExpression {
  if (typeof expr !== "string") {
    throw new Error("Schedule expression must be a string.");
  }
  const collapsed = expr.trim().replace(/\s+/g, " ");
  if (!collapsed) {
    throw new Error("Schedule expression must not be empty.");
  }

  const intervalMatch = INTERVAL_EXPR_RE.exec(collapsed);
  if (intervalMatch) {
    const count = Number(intervalMatch[1]);
    const unit = intervalMatch[2]!.toLowerCase() as "m" | "h" | "d";
    if (!Number.isSafeInteger(count) || count < 1) {
      throw new Error(`Invalid interval count in '${expr}'.`);
    }
    const multiplier = unit === "m" ? 1 : unit === "h" ? 60 : 1_440;
    const intervalMinutes = count * multiplier;
    if (intervalMinutes < MIN_SCHEDULE_INTERVAL_MINUTES) {
      throw new Error(
        `Schedule interval must be at least ${MIN_SCHEDULE_INTERVAL_MINUTES} minutes (got '${collapsed}').`,
      );
    }
    if (intervalMinutes > MAX_SCHEDULE_INTERVAL_MINUTES) {
      throw new Error(
        `Schedule interval must not exceed ${MAX_SCHEDULE_INTERVAL_MINUTES} minutes (30 days; got '${collapsed}').`,
      );
    }
    return {
      kind: "interval",
      normalized: `every ${count}${unit}`,
      count,
      unit,
      intervalMinutes,
      intervalMs: intervalMinutes * 60_000,
    };
  }

  const fields = collapsed.split(" ");
  if (fields.length !== 5) {
    throw new Error(
      `Invalid schedule expression '${collapsed}'. Use an interval like 'every 15m' or a 5-field UTC cron like '0 9 * * 1-5'.`,
    );
  }

  const [minRaw, hourRaw, domRaw, monRaw, dowRaw] = fields as [string, string, string, string, string];
  const minField = parseCronField(minRaw, "minute", 0, 59);
  const hourField = parseCronField(hourRaw, "hour", 0, 23);
  const domField = parseCronField(domRaw, "day-of-month", 1, 31);
  const monField = parseCronField(monRaw, "month", 1, 12);
  const dowField = parseCronField(dowRaw, "day-of-week", 0, 6, true);

  const parsed: ParsedCronSchedule = {
    kind: "cron",
    normalized: `${minRaw} ${hourRaw} ${domRaw} ${monRaw} ${dowRaw}`,
    fields: [minRaw, hourRaw, domRaw, monRaw, dowRaw],
    minutes: minField.values,
    hours: hourField.values,
    daysOfMonth: domField.values,
    months: monField.values,
    daysOfWeek: dowField.values,
    minutesSet: new Set(minField.values),
    hoursSet: new Set(hourField.values),
    daysOfMonthSet: new Set(domField.values),
    monthsSet: new Set(monField.values),
    daysOfWeekSet: new Set(dowField.values),
    domIsWildcard: domField.isWildcard,
    dowIsWildcard: dowField.isWildcard,
  };

  assertCronFeasibleAndIntervalSafe(parsed);
  return parsed;
}

/**
 * Compute the next UTC epoch timestamp (in milliseconds) strictly greater than `fromMs`.
 */
export function computeNextRunAt(expr: string, fromMs: number): number {
  if (!Number.isFinite(fromMs)) {
    throw new Error("fromMs must be a finite timestamp.");
  }
  const parsed = parseScheduleExpression(expr);
  if (parsed.kind === "interval") {
    return Math.floor(fromMs) + parsed.intervalMs;
  }

  // Start at the next whole UTC minute strictly after fromMs.
  const startMs = Math.floor(fromMs / 60_000) * 60_000 + 60_000;
  const startDate = new Date(startMs);
  const startYear = startDate.getUTCFullYear();
  const maxYear = startYear + 8;

  let year = startYear;
  let month = startDate.getUTCMonth() + 1; // 1..12
  let day = startDate.getUTCDate(); // 1..31
  let hour = startDate.getUTCHours(); // 0..23
  let minute = startDate.getUTCMinutes(); // 0..59

  while (year <= maxYear) {
    if (!parsed.monthsSet.has(month)) {
      const nextMonth = parsed.months.find((m) => m > month);
      if (nextMonth !== undefined) {
        month = nextMonth;
      } else {
        year += 1;
        month = parsed.months[0]!;
      }
      day = 1;
      hour = 0;
      minute = 0;
      continue;
    }

    const maxDay = daysInUtcMonth(year, month);
    if (day > maxDay) {
      month += 1;
      if (month > 12) {
        year += 1;
        month = 1;
      }
      day = 1;
      hour = 0;
      minute = 0;
      continue;
    }

    if (!cronMatchesDay(parsed, year, month, day)) {
      day += 1;
      hour = 0;
      minute = 0;
      continue;
    }

    if (!parsed.hoursSet.has(hour)) {
      const nextHour = parsed.hours.find((h) => h > hour);
      if (nextHour !== undefined) {
        hour = nextHour;
        minute = parsed.minutes[0]!;
      } else {
        day += 1;
        hour = 0;
        minute = 0;
      }
      continue;
    }

    if (!parsed.minutesSet.has(minute)) {
      const nextMinute = parsed.minutes.find((m) => m > minute);
      if (nextMinute !== undefined) {
        minute = nextMinute;
      } else {
        hour += 1;
        if (hour > 23) {
          day += 1;
          hour = 0;
        }
        minute = 0;
      }
      continue;
    }

    return Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  }

  throw new Error(`Could not find a next run time for schedule '${parsed.normalized}' within 8 years.`);
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * Produce a concise human-readable UTC description for any valid schedule expression.
 */
export function describeScheduleExpression(expr: string): string {
  const parsed = parseScheduleExpression(expr);
  if (parsed.kind === "interval") {
    if (parsed.unit === "m") {
      return `Every ${parsed.count} minutes`;
    }
    if (parsed.unit === "h") {
      return parsed.count === 1 ? "Every hour" : `Every ${parsed.count} hours`;
    }
    return parsed.count === 1 ? "Every day" : `Every ${parsed.count} days`;
  }

  const [minRaw, hourRaw, domRaw, monRaw, dowRaw] = parsed.fields;
  const allDom = domRaw === "*";
  const allMon = monRaw === "*";
  const allDow = dowRaw === "*";

  if (allDom && allMon && allDow) {
    const minStep = /^\*\/(\d+)$/.exec(minRaw);
    if (minStep && hourRaw === "*") {
      return `Every ${Number(minStep[1])} minutes`;
    }
    if (parsed.minutes.length === 1 && hourRaw === "*") {
      const m = parsed.minutes[0]!;
      return m === 0 ? "Every hour" : `Hourly at :${pad2(m)} UTC`;
    }
    const hourStep = /^\*\/(\d+)$/.exec(hourRaw);
    if (hourStep && parsed.minutes.length === 1 && parsed.minutes[0] === 0) {
      const h = Number(hourStep[1]);
      return h === 1 ? "Every hour" : `Every ${h} hours`;
    }
    if (parsed.minutes.length === 1 && parsed.hours.length === 1) {
      return `Daily at ${pad2(parsed.hours[0]!)}:${pad2(parsed.minutes[0]!)} UTC`;
    }
  }

  if (allDom && allMon && !allDow && parsed.minutes.length === 1 && parsed.hours.length === 1) {
    const time = `${pad2(parsed.hours[0]!)}:${pad2(parsed.minutes[0]!)} UTC`;
    const dowKey = parsed.daysOfWeek.join(",");
    if (dowKey === "1,2,3,4,5") {
      return `Weekdays at ${time}`;
    }
    if (dowKey === "0,6") {
      return `Weekends at ${time}`;
    }
    if (parsed.daysOfWeek.length === 1) {
      return `Weekly on ${WEEKDAY_NAMES[parsed.daysOfWeek[0]!]} at ${time}`;
    }
  }

  if (!allDom && allMon && allDow && parsed.daysOfMonth.length === 1 && parsed.minutes.length === 1 && parsed.hours.length === 1) {
    return `Monthly on day ${parsed.daysOfMonth[0]!} at ${pad2(parsed.hours[0]!)}:${pad2(parsed.minutes[0]!)} UTC`;
  }

  return `Cron: ${parsed.normalized} (UTC)`;
}

/* ----------------------------- Zod Schemas & Wire Types ----------------------------- */

const utf8Encoder = new TextEncoder();

export const BindingScheduleStatusSchema = z.enum(["ok", "error"]);
export type BindingScheduleStatus = z.infer<typeof BindingScheduleStatusSchema>;

export const BindingScheduleTriggerSchema = z.enum(["alarm", "manual"]);
export type BindingScheduleTrigger = z.infer<typeof BindingScheduleTriggerSchema>;

export const ScheduleMethodNameSchema = z
  .string()
  .trim()
  .regex(
    SCHEDULE_METHOD_RE,
    "Method name must be a valid JavaScript identifier (1–64 characters).",
  )
  .refine((name) => !FORBIDDEN_SCHEDULE_METHODS.has(name), {
    message: "Method name cannot be '__proto__', 'constructor', or 'prototype'.",
  });

export const ScheduleArgsSchema = z
  .array(z.unknown())
  .max(MAX_SCHEDULE_ARGS, `Schedule arguments cannot exceed ${MAX_SCHEDULE_ARGS} items.`)
  .superRefine((args, ctx) => {
    let serialized: string;
    try {
      serialized = JSON.stringify(args);
    } catch {
      ctx.addIssue({
        code: "custom",
        message: "Schedule arguments must be JSON-serializable.",
      });
      return;
    }
    if (typeof serialized !== "string") {
      ctx.addIssue({
        code: "custom",
        message: "Schedule arguments must be JSON-serializable.",
      });
      return;
    }
    if (utf8Encoder.encode(serialized).byteLength > MAX_SCHEDULE_ARGS_BYTES) {
      ctx.addIssue({
        code: "custom",
        message: `Serialized schedule arguments must not exceed ${MAX_SCHEDULE_ARGS_BYTES / 1024} KiB.`,
      });
    }
  });

export const ScheduleExpressionSchema = z
  .string()
  .trim()
  .min(1, "Schedule expression is required.")
  .max(120, "Schedule expression is too long.")
  .superRefine((raw, ctx) => {
    try {
      parseScheduleExpression(raw);
    } catch (err) {
      ctx.addIssue({
        code: "custom",
        message: err instanceof Error ? err.message : "Invalid schedule expression.",
      });
    }
  })
  .transform((raw) => parseScheduleExpression(raw).normalized);

export const ScheduleNameSchema = z
  .string()
  .trim()
  .min(1, "Schedule name is required.")
  .max(MAX_SCHEDULE_NAME_LENGTH, `Schedule name must be at most ${MAX_SCHEDULE_NAME_LENGTH} characters.`);

export const BindingScheduleSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  bindingName: BindingNameSchema,
  method: ScheduleMethodNameSchema,
  args: z.array(z.unknown()),
  schedule: z.string().min(1),
  scheduleLabel: z.string().min(1),
  enabled: z.boolean(),
  nextRunAt: z.string().nullable(),
  lastRunAt: z.string().nullable(),
  lastStatus: BindingScheduleStatusSchema.nullable(),
  lastDurationMs: z.number().int().nonnegative().nullable(),
  lastError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type BindingSchedule = z.infer<typeof BindingScheduleSchema>;

export const BindingScheduleRunSchema = z.object({
  id: z.string().min(1),
  scheduleId: z.string().min(1),
  trigger: BindingScheduleTriggerSchema,
  status: BindingScheduleStatusSchema,
  startedAt: z.string(),
  finishedAt: z.string(),
  durationMs: z.number().int().nonnegative(),
  resultPreview: z.string().nullable(),
  errorMessage: z.string().nullable(),
});
export type BindingScheduleRun = z.infer<typeof BindingScheduleRunSchema>;

export const BindingScheduleCreateSchema = z
  .object({
    name: ScheduleNameSchema,
    bindingName: BindingNameSchema,
    method: ScheduleMethodNameSchema,
    args: ScheduleArgsSchema.default([]),
    schedule: ScheduleExpressionSchema,
    enabled: z.boolean().default(true),
  })
  .strict();
export type BindingScheduleCreateInput = z.input<typeof BindingScheduleCreateSchema>;
export type BindingScheduleCreate = z.output<typeof BindingScheduleCreateSchema>;

export const BindingScheduleUpdateSchema = z
  .object({
    name: ScheduleNameSchema.optional(),
    bindingName: BindingNameSchema.optional(),
    method: ScheduleMethodNameSchema.optional(),
    args: ScheduleArgsSchema.optional(),
    schedule: ScheduleExpressionSchema.optional(),
    enabled: z.boolean().optional(),
  })
  .strict()
  .refine((patch) => Object.keys(patch).length > 0, {
    message: "Provide at least one field to update.",
  });
export type BindingScheduleUpdateInput = z.input<typeof BindingScheduleUpdateSchema>;
export type BindingScheduleUpdate = z.output<typeof BindingScheduleUpdateSchema>;

/** Quick guard matching both `BINDING_NAME_RE` and non-reserved env names. */
export function isValidScheduleBindingName(name: string): boolean {
  return BINDING_NAME_RE.test(name) && !RESERVED_ENV_NAMES.has(name);
}
