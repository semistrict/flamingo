import { FileJson, FileSpreadsheet, Loader2, ScrollText } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { ExportMenu } from "@/components/export-menu";
import {
  buildAuditExportFilename,
  serializeAuditEntriesToCsv,
  serializeAuditEntriesToJson,
} from "@/lib/audit-export.ts";
import { AuditEntryRow } from "./audit-log/audit-entry-row.tsx";
import { AuditFilters } from "./audit-log/audit-filters.tsx";
import { ORG_FILTER_ACTIONS } from "./audit-log/constants.ts";
import { useAuditLog } from "./audit-log/use-audit-log.ts";

/** The organization's audit log. A site's own is part of the logs in its Inspector. */
export function AuditLogPanel() {
  const { entries, hasOlder, loading, loadingOlder, error, loadOlder, filters } = useAuditLog();
  const toJson = () => serializeAuditEntriesToJson(entries);

  return (
    <Card>
      <CardHeader className="flex flex-col gap-3">
        <div className="flex flex-row flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <CardTitle className="flex items-center gap-2">
              <ScrollText className="size-4 text-primary" />
              <span>Organization Audit Log</span>
            </CardTitle>
            <CardDescription>
              Immutable record of site, folder, template, theme, API key, and agent lifecycle actions across this
              organization.
            </CardDescription>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <ExportMenu
              count={entries.length}
              noun={["event", "events"]}
              moreHint={hasOlder ? 'Older events exist — click "Load older events" to include more.' : undefined}
              toJson={toJson}
              formats={[
                {
                  label: "Export CSV (.csv)",
                  icon: FileSpreadsheet,
                  filename: buildAuditExportFilename("csv"),
                  mimeType: "text/csv",
                  serialize: () => serializeAuditEntriesToCsv(entries),
                },
                {
                  label: "Export JSON (.json)",
                  icon: FileJson,
                  filename: buildAuditExportFilename("json"),
                  mimeType: "application/json",
                  serialize: toJson,
                },
              ]}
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
          <AuditFilters filters={filters} actions={ORG_FILTER_ACTIONS} />
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {error && <Alert variant="destructive">{error}</Alert>}

        {loading && entries.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            <span>Loading audit log…</span>
          </div>
        ) : entries.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border bg-card/40 px-5 py-10 text-center text-sm text-muted-foreground">
            {filters.active ? "No audit events match this filter." : "No audit events recorded yet."}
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
                  <AuditEntryRow key={entry.id} entry={entry} />
                ))}
              </TableBody>
            </Table>
          </div>
        )}

        {hasOlder && (
          <div className="flex justify-center pt-1">
            <Button size="sm" variant="outline" disabled={loadingOlder} onClick={loadOlder}>
              {loadingOlder && <Loader2 className="size-3.5 animate-spin" />}
              <span>{loadingOlder ? "Loading…" : "Load older events"}</span>
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
