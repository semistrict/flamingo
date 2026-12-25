import { Link } from "@tanstack/react-router";
import type { AuditLogEntry } from "@flamingo/protocol";
import { TableCell, TableRow } from "@/components/ui/table";
import { AuditActionBadge, AuditActorLabel } from "./audit-entry-parts.tsx";
import { formatDetails, formatTimestamp } from "./constants.ts";

export function AuditEntryRow({ entry }: { entry: AuditLogEntry }) {
  const detailsText = formatDetails(entry);

  return (
    <TableRow>
      <TableCell className="whitespace-nowrap font-mono text-[11px] text-muted-foreground">
        {formatTimestamp(entry.createdAt)}
      </TableCell>
      <TableCell className="whitespace-nowrap">
        <AuditActionBadge action={entry.action} />
      </TableCell>
      <TableCell className="max-w-[220px]">
        <div className="flex min-w-0 flex-col">
          {entry.resourceType === "site" && entry.action !== "site.delete" ? (
            <Link
              to="/console/sites/$siteId"
              params={{ siteId: entry.resourceId }}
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
        <AuditActorLabel actor={entry.actor} />
      </TableCell>
      <TableCell className="max-w-[280px] text-xs text-muted-foreground">
        <span className="block truncate" title={detailsText}>
          {detailsText || "—"}
        </span>
      </TableCell>
    </TableRow>
  );
}
