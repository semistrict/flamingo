import { Link } from "@tanstack/react-router";
import { Bot, User } from "lucide-react";
import type { AuditLogEntry } from "@flamingo/protocol";
import { Badge } from "@/components/ui/badge";
import { TableCell, TableRow } from "@/components/ui/table";
import { ACTION_LABELS, actionTone, formatDetails, formatTimestamp } from "./constants.ts";

export interface AuditEntryRowProps {
  entry: AuditLogEntry;
  scope: "org" | "database";
}

export function AuditEntryRow({ entry, scope }: AuditEntryRowProps) {
  const canLinkDb =
    scope === "org" &&
    entry.resourceType === "database" &&
    entry.action !== "database.delete";
  const detailsText = formatDetails(entry);

  return (
    <TableRow>
      <TableCell className="whitespace-nowrap font-mono text-[11px] text-muted-foreground">
        {formatTimestamp(entry.createdAt)}
      </TableCell>
      <TableCell className="whitespace-nowrap">
        <span
          className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-medium ${actionTone(entry.action)}`}
        >
          {ACTION_LABELS[entry.action] ?? entry.action}
        </span>
      </TableCell>
      <TableCell className="max-w-[220px]">
        <div className="flex min-w-0 flex-col">
          {canLinkDb ? (
            <Link
              to="/console/databases/$databaseId"
              params={{ databaseId: entry.resourceId }}
              className="truncate text-xs font-medium text-foreground hover:text-primary"
            >
              {entry.resourceName ?? entry.resourceId}
            </Link>
          ) : (
            <span className="truncate text-xs font-medium text-foreground">
              {entry.resourceName ?? entry.resourceId}
            </span>
          )}
          <code className="truncate font-mono text-[10px] text-muted-foreground">
            {entry.resourceId}
          </code>
        </div>
      </TableCell>
      <TableCell>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 text-xs text-foreground">
            {entry.actor.type === "agent" ? (
              <Bot className="size-3 text-primary" />
            ) : (
              <User className="size-3 text-muted-foreground" />
            )}
            <span>{entry.actor.name ?? entry.actor.id ?? "system"}</span>
          </span>
          {entry.actor.agentName && (
            <Badge variant="secondary" className="text-[10px]">
              <Bot className="size-2.5" />
              {entry.actor.agentName}
            </Badge>
          )}
          {entry.actor.source && (
            <Badge variant="outline" className="font-mono text-[10px] uppercase">
              {entry.actor.source}
            </Badge>
          )}
        </div>
      </TableCell>
      <TableCell className="max-w-[280px] text-xs text-muted-foreground">
        <span className="block truncate" title={detailsText}>
          {detailsText || "—"}
        </span>
      </TableCell>
    </TableRow>
  );
}
