import { Loader2 } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { AuditEntryRow } from "./audit-log/audit-entry-row.tsx";
import { AuditFilterBar } from "./audit-log/audit-filter-bar.tsx";
import { DB_FILTER_ACTIONS, ORG_FILTER_ACTIONS } from "./audit-log/constants.ts";
import { useAuditLog } from "./audit-log/use-audit-log.ts";

interface AuditLogPanelProps {
  scope: "org" | "database";
  databaseId?: string;
  title?: string;
  description?: string;
  liveVersion?: number;
}

export function AuditLogPanel({ scope, databaseId, title, description, liveVersion }: AuditLogPanelProps) {
  const filterActions = scope === "org" ? ORG_FILTER_ACTIONS : DB_FILTER_ACTIONS;
  const {
    entries,
    nextCursor,
    actionFilter,
    setActionFilter,
    datePreset,
    setDatePreset,
    customSince,
    setCustomSince,
    customUntil,
    setCustomUntil,
    actorInput,
    setActorInput,
    clearActorFilter,
    loading,
    loadingMore,
    error,
    hasActiveFilters,
    hasMoreEntries,
    fetchEntries,
  } = useAuditLog({ scope, databaseId, liveVersion });

  return (
    <Card>
      <AuditFilterBar
        scope={scope}
        databaseId={databaseId}
        title={title}
        description={description}
        entries={entries}
        hasMoreEntries={hasMoreEntries}
        filterActions={filterActions}
        actionFilter={actionFilter}
        onActionFilterChange={setActionFilter}
        datePreset={datePreset}
        onDatePresetChange={setDatePreset}
        customSince={customSince}
        onCustomSinceChange={setCustomSince}
        customUntil={customUntil}
        onCustomUntilChange={setCustomUntil}
        actorInput={actorInput}
        onActorInputChange={setActorInput}
        onClearActorFilter={clearActorFilter}
      />

      <CardContent className="space-y-4">
        {error && <Alert variant="destructive">{error}</Alert>}

        {loading && entries.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            <span>Loading audit log…</span>
          </div>
        ) : entries.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border bg-card/40 px-5 py-10 text-center text-sm text-muted-foreground">
            {hasActiveFilters ? "No audit events match this filter." : "No audit events recorded yet."}
          </div>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-border/80">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-[165px]">When (UTC)</TableHead>
                  <TableHead className="w-[175px]">Action</TableHead>
                  <TableHead>Resource</TableHead>
                  <TableHead>Actor</TableHead>
                  <TableHead>Details</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {entries.map((entry) => (
                  <AuditEntryRow key={entry.id} entry={entry} scope={scope} />
                ))}
              </TableBody>
            </Table>
          </div>
        )}

        {nextCursor && (
          <div className="flex justify-center pt-1">
            <Button
              size="sm"
              variant="outline"
              disabled={loadingMore}
              onClick={() => void fetchEntries({ cursor: nextCursor, append: true })}
            >
              {loadingMore ? (
                <>
                  <Loader2 className="size-3.5 animate-spin" />
                  <span>Loading…</span>
                </>
              ) : (
                <span>Load older events</span>
              )}
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
