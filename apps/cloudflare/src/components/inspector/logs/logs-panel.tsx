import { useState } from "react";
import { FileJson, FileSpreadsheet, FileText, Loader2, Pause, Play, Terminal } from "lucide-react";
import { ExportMenu, type ExportFormat } from "@/components/export-menu";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { serializeAuditEntriesToCsv } from "@/lib/audit-export.ts";
import { buildLogsExportFilename, summarizeLogLevels } from "@/lib/logs-export.ts";
import {
  serializeTimelineToJson,
  serializeTimelineToNdjson,
  type TimelineEntry,
} from "@/lib/site-timeline.ts";
import { TimelineFilters } from "./timeline-filters.tsx";
import { TimelineRow } from "./timeline-row.tsx";
import { useSiteTimeline } from "./use-site-timeline.ts";

interface LogsPanelProps {
  siteId: string;
  /** Owners see everything; others only what was changed on the site (its audit log). */
  isOwner: boolean;
  /** Changes when something was added to the audit log. */
  auditLiveVersion: number;
}

/**
 * What happened on a site, newest first: its log (console output and errors, failed requests and
 * outside API calls) and its audit log (deploys, rules, roles and other changes) in one list.
 */
export function LogsPanel({ siteId, isOwner, auditLiveVersion }: LogsPanelProps) {
  const [live, setLive] = useState(true);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const timeline = useSiteTimeline({ siteId, isOwner, live, auditLiveVersion });
  const { entries, auditOnly } = timeline;

  function toggle(key: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }

  return (
    <Card>
      <CardHeader className="gap-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 basis-72 space-y-1">
            <CardTitle className="flex items-center gap-2">
              <Terminal className="size-4 text-primary" />
              Logs
            </CardTitle>
            <CardDescription>
              {isOwner
                ? "Console output, errors and failed requests as people use this site (kept for 7 days), and every change to the site, such as deploys, rules and roles."
                : "Every change to this site: deploys, rules, roles, bindings, APIs and checkpoints. Site owners also see its console output and errors here."}
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant={live ? "secondary" : "outline"} onClick={() => setLive((v) => !v)}>
              {live ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
              <span>{live ? "Live" : "Paused"}</span>
            </Button>
            <ExportMenu
              count={timeline.loading ? 0 : entries.length}
              noun={["entry", "entries"]}
              moreHint={timeline.hasOlder ? 'Older entries exist — click "Load older" to include more.' : undefined}
              toJson={() => serializeTimelineToJson(entries)}
              formats={exportFormats(siteId, entries, auditOnly)}
            />
          </div>
        </div>
        <TimelineFilters
          filter={timeline.filter}
          onChange={timeline.updateFilter}
          isOwner={isOwner}
          auditOnly={auditOnly}
          auditFilters={timeline.auditFilters}
          summary={summarizeLogLevels(entries.flatMap((item) => (item.kind === "log" ? item.entry : [])))}
        />
      </CardHeader>
      <CardContent className="space-y-3">
        {timeline.errors.map((error) => (
          <Alert key={error} variant="destructive">{error}</Alert>
        ))}
        {timeline.loading ? (
          <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            Loading logs…
          </div>
        ) : entries.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            Nothing logged{timeline.filtered ? " that matches" : " yet"}.
            {live ? " New entries appear here as they happen." : ""}
          </p>
        ) : (
          <Table aria-label="Log entries">
            <TableHeader>
              <TableRow>
                <TableHead className="w-44">Time (UTC)</TableHead>
                <TableHead className="w-20">Level</TableHead>
                <TableHead className="w-28">Source</TableHead>
                <TableHead>Message</TableHead>
                <TableHead className="w-48">Who</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {entries.map((item) => (
                <TimelineRow
                  key={item.key}
                  item={item}
                  expanded={expanded.has(item.key)}
                  onToggle={() => toggle(item.key)}
                />
              ))}
            </TableBody>
          </Table>
        )}
        {timeline.hasOlder && !timeline.loading && (
          <div className="flex justify-center">
            <Button size="sm" variant="outline" onClick={timeline.loadOlder} disabled={timeline.loadingOlder}>
              {timeline.loadingOlder && <Loader2 className="size-3.5 animate-spin" />}
              <span>Load older</span>
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function exportFormats(siteId: string, entries: readonly TimelineEntry[], auditOnly: boolean): ExportFormat[] {
  const formats: ExportFormat[] = [
    {
      label: "Export NDJSON (.ndjson)",
      icon: FileText,
      filename: buildLogsExportFilename(siteId, "ndjson"),
      mimeType: "application/x-ndjson",
      serialize: () => serializeTimelineToNdjson(entries),
    },
    {
      label: "Export JSON (.json)",
      icon: FileJson,
      filename: buildLogsExportFilename(siteId, "json"),
      mimeType: "application/json",
      serialize: () => serializeTimelineToJson(entries),
    },
  ];
  if (auditOnly) {
    formats.push({
      label: "Export CSV (.csv)",
      icon: FileSpreadsheet,
      filename: buildLogsExportFilename(siteId, "csv"),
      mimeType: "text/csv",
      serialize: () =>
        serializeAuditEntriesToCsv(entries.flatMap((item) => (item.kind === "audit" ? item.entry : []))),
    });
  }
  return formats;
}
