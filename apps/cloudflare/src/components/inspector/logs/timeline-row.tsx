import { Fragment } from "react";
import type { LogEntry, LogLevel } from "@flamingo/protocol";
import { AuditActionBadge, AuditActorLabel } from "@/components/audit-log/audit-entry-parts";
import { describeSiteChange } from "@/components/audit-log/constants.ts";
import { CopyButton } from "@/components/copy-button";
import { Badge } from "@/components/ui/badge";
import { TableCell, TableRow } from "@/components/ui/table";
import { exportTimelineEntry, type TimelineEntry, type TimelineSource } from "@/lib/site-timeline.ts";

export const SOURCE_LABELS: Record<TimelineSource, string> = {
  site: "Site",
  request: "Request",
  api: "Outside API",
  code: "Code",
  audit: "Audit",
};

const LEVEL_TONES: Record<LogLevel, string> = {
  debug: "border-border bg-secondary/50 text-muted-foreground",
  info: "border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-200",
  warn: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-200",
  error: "border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-200",
};

function formatTime(ts: number): string {
  return new Date(ts).toISOString().replace("T", " ").slice(0, 23);
}

function actorLabel({ actor }: LogEntry): string {
  return actor?.agentName ?? actor?.name ?? actor?.id ?? "";
}

/** What an opened row shows: the entry without what the row itself says. */
function detailsOf(item: TimelineEntry): Record<string, unknown> {
  const { actor, details, ...rest } = exportTimelineEntry(item);
  if ("seq" in rest) return { actor, ...details };
  const { resourceType, resourceId, resourceName } = rest;
  return { actor, resourceType, resourceId, resourceName, ...details };
}

interface TimelineRowProps {
  item: TimelineEntry;
  expanded: boolean;
  onToggle: () => void;
}

export function TimelineRow({ item, expanded, onToggle }: TimelineRowProps) {
  const level = item.kind === "log" ? item.entry.level : "info";

  return (
    <Fragment>
      <TableRow className="cursor-pointer align-top" aria-expanded={expanded} onClick={onToggle}>
        <TableCell className="font-mono text-[11px] whitespace-nowrap text-muted-foreground">
          {formatTime(item.ts)}
        </TableCell>
        <TableCell>
          <Badge variant="outline" className={`text-[10px] uppercase ${LEVEL_TONES[level]}`}>
            {level}
          </Badge>
        </TableCell>
        <TableCell className="text-xs text-muted-foreground">
          {SOURCE_LABELS[item.kind === "log" ? item.entry.source : "audit"]}
          {item.kind === "log" && item.entry.route && <div className="font-mono text-[11px]">{item.entry.route}</div>}
        </TableCell>
        <TableCell className="font-mono text-xs break-all whitespace-pre-wrap">
          {item.kind === "log" ? (
            <>
              {item.entry.message}
              {item.entry.code && <span className="ml-2 text-muted-foreground">[{item.entry.code}]</span>}
            </>
          ) : (
            <>
              <AuditActionBadge action={item.entry.action} />
              <span className="ml-2">{describeSiteChange(item.entry)}</span>
            </>
          )}
        </TableCell>
        <TableCell className="text-xs text-muted-foreground">
          {item.kind === "log" ? actorLabel(item.entry) : <AuditActorLabel actor={item.entry.actor} />}
        </TableCell>
      </TableRow>
      {expanded && (
        <TableRow>
          <TableCell colSpan={5}>
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[11px] text-muted-foreground">
                  {item.kind === "log" ? `Entry #${item.entry.seq}` : item.entry.id}
                </span>
                <CopyButton
                  value={JSON.stringify(exportTimelineEntry(item), null, 2)}
                  label="Copy JSON"
                  copiedLabel="Copied!"
                  size="xs"
                  variant="outline"
                />
              </div>
              <pre className="max-h-80 overflow-auto rounded-md bg-muted/60 p-3 font-mono text-[11px] whitespace-pre-wrap">
                {JSON.stringify(detailsOf(item), null, 2)}
              </pre>
            </div>
          </TableCell>
        </TableRow>
      )}
    </Fragment>
  );
}
