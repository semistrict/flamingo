import { describe, expect, it } from "vitest";
import {
  BindingScheduleCreateSchema,
  BindingScheduleUpdateSchema,
  MAX_SCHEDULE_ARGS,
  MAX_SCHEDULE_ARGS_BYTES,
  MAX_SCHEDULE_RUN_HISTORY,
  MAX_SCHEDULES_PER_DATABASE,
  MIN_SCHEDULE_INTERVAL_MINUTES,
  computeNextRunAt,
  describeScheduleExpression,
  parseScheduleExpression,
} from "./schedules.ts";

describe("schedules protocol & deterministic engine", () => {
  it("exports expected schedule limits", () => {
    expect(MAX_SCHEDULES_PER_DATABASE).toBe(25);
    expect(MAX_SCHEDULE_RUN_HISTORY).toBe(50);
    expect(MIN_SCHEDULE_INTERVAL_MINUTES).toBe(5);
  });

  describe("interval expressions", () => {
    it("parses and normalizes valid intervals across minutes, hours, and days", () => {
      expect(parseScheduleExpression("every 5m")).toMatchObject({
        kind: "interval",
        normalized: "every 5m",
        intervalMinutes: 5,
        intervalMs: 5 * 60_000,
      });
      expect(parseScheduleExpression("  EVERY   15M ")).toMatchObject({
        kind: "interval",
        normalized: "every 15m",
        intervalMinutes: 15,
      });
      expect(parseScheduleExpression("every 6h")).toMatchObject({
        kind: "interval",
        normalized: "every 6h",
        intervalMinutes: 360,
      });
      expect(parseScheduleExpression("every 1d")).toMatchObject({
        kind: "interval",
        normalized: "every 1d",
        intervalMinutes: 1_440,
      });
      expect(parseScheduleExpression("every 30d")).toMatchObject({
        kind: "interval",
        normalized: "every 30d",
        intervalMinutes: 43_200,
      });
    });

    it("rejects intervals below 5 minutes or above 30 days", () => {
      expect(() => parseScheduleExpression("every 0m")).toThrow(/Invalid interval|at least 5/i);
      expect(() => parseScheduleExpression("every 1m")).toThrow(/at least 5/i);
      expect(() => parseScheduleExpression("every 4m")).toThrow(/at least 5/i);
      expect(() => parseScheduleExpression("every 43201m")).toThrow(/43200/i);
      expect(() => parseScheduleExpression("every 31d")).toThrow(/43200/i);
      expect(() => parseScheduleExpression("every 10s")).toThrow();
    });

    it("computes strictly future nextRunAt for intervals", () => {
      const base = Date.UTC(2026, 5, 1, 12, 0, 30, 500);
      const next = computeNextRunAt("every 15m", base);
      expect(next).toBeGreaterThan(base);
      expect(next).toBe(base + 15 * 60_000);
    });

    it("describes intervals in human-readable form", () => {
      expect(describeScheduleExpression("every 5m")).toBe("Every 5 minutes");
      expect(describeScheduleExpression("every 15m")).toBe("Every 15 minutes");
      expect(describeScheduleExpression("every 1h")).toBe("Every hour");
      expect(describeScheduleExpression("every 6h")).toBe("Every 6 hours");
      expect(describeScheduleExpression("every 1d")).toBe("Every day");
      expect(describeScheduleExpression("every 3d")).toBe("Every 3 days");
    });
  });

  describe("5-field UTC cron expressions", () => {
    it("parses wildcards, steps, ranges, stepped ranges, lists, and Sunday=7", () => {
      const parsed = parseScheduleExpression("0,30 9-17/2 1-15 * 1-5,7");
      expect(parsed.kind).toBe("cron");
      if (parsed.kind !== "cron") return;
      expect(parsed.minutes).toEqual([0, 30]);
      expect(parsed.hours).toEqual([9, 11, 13, 15, 17]);
      expect(parsed.daysOfMonth).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
      expect(parsed.daysOfWeek).toEqual([0, 1, 2, 3, 4, 5]);
    });

    it("rejects cron expressions firing more frequently than every 5 minutes", () => {
      expect(() => parseScheduleExpression("* * * * *")).toThrow(/minimum interval of 5/i);
      expect(() => parseScheduleExpression("*/1 * * * *")).toThrow(/minimum interval of 5/i);
      expect(() => parseScheduleExpression("*/2 * * * *")).toThrow(/minimum interval of 5/i);
      expect(() => parseScheduleExpression("*/3 * * * *")).toThrow(/minimum interval of 5/i);
      expect(() => parseScheduleExpression("*/4 * * * *")).toThrow(/minimum interval of 5/i);
      expect(() => parseScheduleExpression("0,4 * * * *")).toThrow(/minimum interval of 5/i);
      // Crosses hour boundary with 2-minute gap (00:58 -> 01:00)
      expect(() => parseScheduleExpression("58,0 * * * *")).toThrow(/hour boundary/i);
      // */7 wraps 56 -> 00 (4 minutes)
      expect(() => parseScheduleExpression("*/7 * * * *")).toThrow(/hour boundary/i);
      // Crosses midnight (23:59 -> 00:01)
      expect(() => parseScheduleExpression("59,1 23,0 * * *")).toThrow(/hour boundary/i);
    });

    it("allows valid >= 5m cron expressions including non-adjacent boundary hours", () => {
      expect(parseScheduleExpression("*/5 * * * *").kind).toBe("cron");
      expect(parseScheduleExpression("*/10 * * * *").kind).toBe("cron");
      expect(parseScheduleExpression("58,0 9 * * *").kind).toBe("cron");
      expect(parseScheduleExpression("58,0 23,0 1 * *").kind).toBe("cron");
    });

    it("rejects malformed or impossible cron expressions", () => {
      expect(() => parseScheduleExpression("0 9 * *")).toThrow();
      expect(() => parseScheduleExpression("0 9 * * * *")).toThrow();
      expect(() => parseScheduleExpression("60 * * * *")).toThrow();
      expect(() => parseScheduleExpression("0 24 * * *")).toThrow();
      expect(() => parseScheduleExpression("0 0 31 2 *")).toThrow(/never matches/i);
      expect(() => parseScheduleExpression("0 0 31 4 *")).toThrow(/never matches/i);
      expect(() => parseScheduleExpression("*/0 * * * *")).toThrow();
      expect(() => parseScheduleExpression("10-5 * * * *")).toThrow();
    });

    it("computes accurate UTC nextRunAt strictly greater than fromMs", () => {
      // Exact match minute must advance to the next occurrence
      const atNine = Date.UTC(2026, 0, 5, 9, 0, 0, 0); // Monday 2026-01-05 09:00 UTC
      expect(computeNextRunAt("0 9 * * *", atNine)).toBe(Date.UTC(2026, 0, 6, 9, 0, 0, 0));

      // Mid-minute advances cleanly to next matching minute
      const beforeNine = Date.UTC(2026, 0, 5, 8, 59, 30, 0);
      expect(computeNextRunAt("0 9 * * *", beforeNine)).toBe(Date.UTC(2026, 0, 5, 9, 0, 0, 0));

      // Weekdays skip Saturday (10) & Sunday (11) to Monday (12)
      const fridayAfter = Date.UTC(2026, 0, 9, 9, 1, 0, 0); // Friday 2026-01-09 09:01 UTC
      expect(computeNextRunAt("0 9 * * 1-5", fridayAfter)).toBe(Date.UTC(2026, 0, 12, 9, 0, 0, 0));

      // Leap day support
      const beforeLeap = Date.UTC(2026, 0, 1, 0, 0, 0, 0);
      expect(computeNextRunAt("30 14 29 2 *", beforeLeap)).toBe(Date.UTC(2028, 1, 29, 14, 30, 0, 0));

      // Standard cron OR semantics when both DOM and DOW are restricted
      // 2026-01-05 is Monday (dow=1), DOM=15 is Thursday -> should hit Monday Jan 5 first
      const jan4 = Date.UTC(2026, 0, 4, 10, 0, 0, 0);
      expect(computeNextRunAt("0 9 15 * 1", jan4)).toBe(Date.UTC(2026, 0, 5, 9, 0, 0, 0));
    });

    it("treats */1 in day-of-month or day-of-week as a wildcard (L3)", () => {
      const domWild = parseScheduleExpression("0 9 */1 * 1");
      expect(domWild.kind).toBe("cron");
      if (domWild.kind === "cron") {
        expect(domWild.domIsWildcard).toBe(true);
        expect(domWild.dowIsWildcard).toBe(false);
      }

      const dowWild = parseScheduleExpression("0 9 15 * */1");
      expect(dowWild.kind).toBe("cron");
      if (dowWild.kind === "cron") {
        expect(dowWild.domIsWildcard).toBe(false);
        expect(dowWild.dowIsWildcard).toBe(true);
      }

      const bothWild = parseScheduleExpression("0 9 */1 * */1");
      expect(bothWild.kind).toBe("cron");
      if (bothWild.kind === "cron") {
        expect(bothWild.domIsWildcard).toBe(true);
        expect(bothWild.dowIsWildcard).toBe(true);
      }

      // 2026-01-04 is Sunday -> "0 9 */1 * 1" must fire only on Monday 2026-01-05 (not Sunday)
      const jan3 = Date.UTC(2026, 0, 3, 10, 0, 0, 0); // Saturday
      expect(computeNextRunAt("0 9 */1 * 1", jan3)).toBe(Date.UTC(2026, 0, 5, 9, 0, 0, 0));

      // "0 9 15 * */1" must fire only on the 15th (not Jan 4)
      expect(computeNextRunAt("0 9 15 * */1", jan3)).toBe(Date.UTC(2026, 0, 15, 9, 0, 0, 0));

      // Impossible calendar date with */1 in DOW must still be rejected
      expect(() => parseScheduleExpression("0 0 31 2 */1")).toThrow(/never matches/i);
    });

    it("describes common cron schedules clearly", () => {
      expect(describeScheduleExpression("*/15 * * * *")).toBe("Every 15 minutes");
      expect(describeScheduleExpression("0 * * * *")).toBe("Every hour");
      expect(describeScheduleExpression("30 * * * *")).toBe("Hourly at :30 UTC");
      expect(describeScheduleExpression("0 */6 * * *")).toBe("Every 6 hours");
      expect(describeScheduleExpression("0 9 * * *")).toBe("Daily at 09:00 UTC");
      expect(describeScheduleExpression("0 9 * * 1-5")).toBe("Weekdays at 09:00 UTC");
      expect(describeScheduleExpression("15 8 * * 0,6")).toBe("Weekends at 08:15 UTC");
      expect(describeScheduleExpression("0 10 * * 1")).toBe("Weekly on Mondays at 10:00 UTC");
      expect(describeScheduleExpression("0 6 1 * *")).toBe("Monthly on day 1 at 06:00 UTC");
      expect(describeScheduleExpression("0,30 9-17 * * 1-5")).toBe("Cron: 0,30 9-17 * * 1-5 (UTC)");
    });
  });

  describe("Zod schemas", () => {
    it("validates create and update payloads and rejects forbidden method names or oversized args", () => {
      const created = BindingScheduleCreateSchema.parse({
        name: "Nightly rollup",
        bindingName: "REPORTS",
        method: "buildSummary",
        args: ["daily", { limit: 10 }],
        schedule: "0 9 * * *",
      });
      expect(created).toEqual({
        name: "Nightly rollup",
        bindingName: "REPORTS",
        method: "buildSummary",
        args: ["daily", { limit: 10 }],
        schedule: "0 9 * * *",
        enabled: true,
      });

      // Rejects reserved env names
      expect(
        BindingScheduleCreateSchema.safeParse({
          name: "Bad",
          bindingName: "DB",
          method: "run",
          schedule: "every 5m",
        }).success,
      ).toBe(false);

      // Rejects forbidden method names
      for (const method of ["__proto__", "constructor", "prototype", "bad-name", "1start"]) {
        expect(
          BindingScheduleCreateSchema.safeParse({
            name: "Bad",
            bindingName: "REPORTS",
            method,
            schedule: "every 5m",
          }).success,
        ).toBe(false);
      }

      // Rejects > 16 args
      expect(
        BindingScheduleCreateSchema.safeParse({
          name: "Too many args",
          bindingName: "REPORTS",
          method: "run",
          args: new Array(MAX_SCHEDULE_ARGS + 1).fill(1),
          schedule: "every 5m",
        }).success,
      ).toBe(false);

      // Rejects > 16 KiB args
      expect(
        BindingScheduleCreateSchema.safeParse({
          name: "Too big",
          bindingName: "REPORTS",
          method: "run",
          args: ["x".repeat(MAX_SCHEDULE_ARGS_BYTES + 10)],
          schedule: "every 5m",
        }).success,
      ).toBe(false);

      // Rejects empty update patch
      expect(BindingScheduleUpdateSchema.safeParse({}).success).toBe(false);
      expect(BindingScheduleUpdateSchema.safeParse({ enabled: false }).success).toBe(true);
    });
  });
});
