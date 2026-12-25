import { LOG_SOURCES, type LogLevel } from "@flamingo/protocol";
import { AuditFilters } from "@/components/audit-log/audit-filters";
import { SITE_FILTER_ACTIONS } from "@/components/audit-log/constants.ts";
import type { AuditLogFilters } from "@/components/audit-log/use-audit-log.ts";
import { Input } from "@/components/ui/input";
import { SelectField } from "@/components/ui/select";
import type { LogLevelSummary } from "@/lib/logs-export.ts";
import type { TimelineSource } from "@/lib/site-timeline.ts";
import { cn } from "@/lib/utils";
import { SOURCE_LABELS } from "./timeline-row.tsx";
import type { TimelineFilter } from "./use-site-timeline.ts";

const TIMELINE_SOURCES: readonly TimelineSource[] = [...LOG_SOURCES, "audit"];

interface TimelineFiltersProps {
  filter: TimelineFilter;
  onChange: (change: Partial<TimelineFilter>) => void;
  /** Whether there is anything but the audit log to choose. */
  isOwner: boolean;
  auditOnly: boolean;
  auditFilters: AuditLogFilters;
  summary: LogLevelSummary;
}

export function TimelineFilters({ filter, onChange, isOwner, auditOnly, auditFilters, summary }: TimelineFiltersProps) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {isOwner && (
        <SelectField
          aria-label="Source"
          size="sm"
          className="w-36"
          value={filter.source}
          onValueChange={(next) => onChange({ source: next as TimelineFilter["source"] })}
          options={[
            { value: "", label: "All sources" },
            ...TIMELINE_SOURCES.map((source) => ({ value: source, label: SOURCE_LABELS[source] })),
          ]}
        />
      )}
      {auditOnly ? (
        <AuditFilters filters={auditFilters} actions={SITE_FILTER_ACTIONS} />
      ) : (
        <SelectField
          aria-label="Minimum level"
          size="sm"
          className="w-40"
          value={filter.minLevel}
          onValueChange={(next) => onChange({ minLevel: next as TimelineFilter["minLevel"] })}
          options={[
            { value: "", label: "All levels" },
            { value: "info", label: "Info and above" },
            { value: "warn", label: "Warnings and errors" },
            { value: "error", label: "Errors only" },
          ]}
        />
      )}
      <Input
        aria-label="Search messages"
        placeholder="Search messages…"
        value={filter.search}
        onChange={(e) => onChange({ search: e.target.value })}
        className="h-8 w-56 text-xs"
      />
      {!auditOnly && (
        <div className="flex flex-wrap items-center gap-1.5 sm:ml-auto">
          <LevelPill level="error" label={summary.error === 1 ? "1 error" : `${summary.error} errors`} filter={filter} onChange={onChange} />
          <LevelPill level="warn" label={summary.warn === 1 ? "1 warning" : `${summary.warn} warnings`} filter={filter} onChange={onChange} />
        </div>
      )}
    </div>
  );
}

const PILL_TONES = {
  error: {
    on: "border-rose-500/70 bg-rose-500/20 text-rose-800 ring-1 ring-rose-500/40 dark:border-rose-400/70 dark:bg-rose-500/25 dark:text-rose-100",
    off: "border-rose-500/35 bg-rose-500/10 text-rose-700 hover:bg-rose-500/15 dark:border-rose-500/40 dark:bg-rose-500/10 dark:text-rose-200 dark:hover:bg-rose-500/20",
  },
  warn: {
    on: "border-amber-500/70 bg-amber-500/20 text-amber-900 ring-1 ring-amber-500/40 dark:border-amber-400/70 dark:bg-amber-500/25 dark:text-amber-100",
    off: "border-amber-500/35 bg-amber-500/10 text-amber-800 hover:bg-amber-500/15 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200 dark:hover:bg-amber-500/20",
  },
} satisfies Partial<Record<LogLevel, { on: string; off: string }>>;

interface LevelPillProps extends Pick<TimelineFiltersProps, "filter" | "onChange"> {
  level: keyof typeof PILL_TONES;
  label: string;
}

/** How many loaded entries have a level; click to see only those from it up, and again for all. */
function LevelPill({ level, label, filter, onChange }: LevelPillProps) {
  const on = filter.minLevel === level;
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={() => onChange({ minLevel: on ? "" : level })}
      className={cn(
        "inline-flex cursor-pointer items-center rounded-full border px-2.5 py-0.5 text-xs font-medium tabular-nums transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
        PILL_TONES[level][on ? "on" : "off"],
      )}
    >
      {label}
    </button>
  );
}
