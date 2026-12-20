import { ScrollText, X } from "lucide-react";
import type { AuditAction, AuditLogEntry } from "@flamingo/protocol";
import { Button } from "@/components/ui/button";
import { CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { SelectField } from "@/components/ui/select";
import type { AuditDatePreset } from "@/lib/audit-export.ts";
import { AuditExportMenu } from "./audit-export-menu.tsx";
import { ACTION_LABELS, DATE_PRESET_OPTIONS } from "./constants.ts";

export interface AuditFilterBarProps {
  scope: "org" | "database";
  databaseId?: string;
  title?: string;
  description?: string;
  entries: AuditLogEntry[];
  hasMoreEntries: boolean;
  filterActions: AuditAction[];
  actionFilter: string;
  onActionFilterChange: (value: string) => void;
  datePreset: AuditDatePreset;
  onDatePresetChange: (value: AuditDatePreset) => void;
  customSince: string;
  onCustomSinceChange: (value: string) => void;
  customUntil: string;
  onCustomUntilChange: (value: string) => void;
  actorInput: string;
  onActorInputChange: (value: string) => void;
  onClearActorFilter: () => void;
}

export function AuditFilterBar({
  scope,
  databaseId,
  title,
  description,
  entries,
  hasMoreEntries,
  filterActions,
  actionFilter,
  onActionFilterChange,
  datePreset,
  onDatePresetChange,
  customSince,
  onCustomSinceChange,
  customUntil,
  onCustomUntilChange,
  actorInput,
  onActorInputChange,
  onClearActorFilter,
}: AuditFilterBarProps) {
  return (
    <CardHeader className="flex flex-col gap-3">
      <div className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <CardTitle className="flex items-center gap-2">
            <ScrollText className="size-4 text-primary" />
            <span>{title ?? (scope === "org" ? "Organization Audit Log" : "Database Audit Log")}</span>
          </CardTitle>
          <CardDescription>
            {description ??
              (scope === "org"
                ? "Immutable record of database, folder, template, theme, API key, and agent lifecycle actions across this organization."
                : "Immutable control-plane log for this database: lifecycle changes, hosted page publishes, API installs, Security Rules, add-ons, roles, and checkpoints.")}
          </CardDescription>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <AuditExportMenu
            scope={scope}
            databaseId={databaseId}
            entries={entries}
            hasMoreEntries={hasMoreEntries}
          />
          <span
            role="status"
            aria-label="Live audit updates enabled"
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 text-xs font-medium text-emerald-700 dark:border-emerald-400/25 dark:bg-emerald-500/15 dark:text-emerald-300"
          >
            <span className="relative flex size-1.5 shrink-0" aria-hidden="true">
              <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-500 opacity-75 motion-reduce:animate-none" />
              <span className="relative inline-flex size-1.5 rounded-full bg-emerald-500" />
            </span>
            <span>Live</span>
          </span>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <SelectField
          aria-label="Filter by action"
          size="sm"
          value={actionFilter}
          onValueChange={onActionFilterChange}
          className="w-44"
          options={[
            { value: "", label: "All actions" },
            ...filterActions.map((act) => ({ value: act, label: ACTION_LABELS[act] })),
          ]}
        />
        <SelectField
          aria-label="Filter by date range"
          size="sm"
          value={datePreset}
          onValueChange={(next) => onDatePresetChange(next)}
          className="w-36"
          options={DATE_PRESET_OPTIONS}
        />
        {datePreset === "custom" && (
          <div className="flex flex-wrap items-center gap-1.5">
            <Input
              type="date"
              aria-label="Start date (UTC)"
              value={customSince}
              onChange={(e) => onCustomSinceChange(e.target.value)}
              className="h-8 w-36 text-xs"
            />
            <span className="text-xs text-muted-foreground">to</span>
            <Input
              type="date"
              aria-label="End date (UTC)"
              value={customUntil}
              onChange={(e) => onCustomUntilChange(e.target.value)}
              className="h-8 w-36 text-xs"
            />
          </div>
        )}
        <div className="relative">
          <Input
            type="text"
            aria-label="Filter by actor ID"
            placeholder="Actor or agent ID…"
            value={actorInput}
            onChange={(e) => onActorInputChange(e.target.value)}
            className="h-8 w-44 pr-7 text-xs"
          />
          {actorInput.length > 0 && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label="Clear actor filter"
              onClick={onClearActorFilter}
              className="absolute top-1 right-1 size-6 p-0 text-muted-foreground hover:text-foreground"
            >
              <X className="size-3" />
            </Button>
          )}
        </div>
      </div>
    </CardHeader>
  );
}
