import { X } from "lucide-react";
import type { AuditAction } from "@flamingo/protocol";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SelectField } from "@/components/ui/select";
import { ACTION_LABELS, DATE_PRESET_OPTIONS } from "./constants.ts";
import type { AuditLogFilters } from "./use-audit-log.ts";

interface AuditFiltersProps {
  filters: AuditLogFilters;
  /** The actions to choose from. */
  actions: readonly AuditAction[];
}

/** Narrow an audit log by action, date and actor. */
export function AuditFilters({ filters, actions }: AuditFiltersProps) {
  return (
    <>
      <SelectField
        aria-label="Filter by action"
        size="sm"
        value={filters.action}
        onValueChange={filters.setAction}
        className="w-44"
        options={[
          { value: "", label: "All actions" },
          ...actions.map((action) => ({ value: action, label: ACTION_LABELS[action] })),
        ]}
      />
      <SelectField
        aria-label="Filter by date range"
        size="sm"
        value={filters.datePreset}
        onValueChange={(next) => filters.setDatePreset(next)}
        className="w-36"
        options={DATE_PRESET_OPTIONS}
      />
      {filters.datePreset === "custom" && (
        <div className="flex flex-wrap items-center gap-1.5">
          <Input
            type="date"
            aria-label="Start date (UTC)"
            value={filters.customSince}
            onChange={(e) => filters.setCustomSince(e.target.value)}
            className="h-8 w-36 text-xs"
          />
          <span className="text-xs text-muted-foreground">to</span>
          <Input
            type="date"
            aria-label="End date (UTC)"
            value={filters.customUntil}
            onChange={(e) => filters.setCustomUntil(e.target.value)}
            className="h-8 w-36 text-xs"
          />
        </div>
      )}
      <div className="relative">
        <Input
          type="text"
          aria-label="Filter by actor ID"
          placeholder="Actor or agent ID…"
          value={filters.actorInput}
          onChange={(e) => filters.setActorInput(e.target.value)}
          className="h-8 w-44 pr-7 text-xs"
        />
        {filters.actorInput.length > 0 && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-label="Clear actor filter"
            onClick={filters.clearActor}
            className="absolute top-1 right-1 size-6 p-0 text-muted-foreground hover:text-foreground"
          >
            <X className="size-3" />
          </Button>
        )}
      </div>
    </>
  );
}
