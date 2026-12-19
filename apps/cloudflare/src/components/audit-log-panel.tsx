import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  Bot,
  Copy,
  Download,
  FileJson,
  FileSpreadsheet,
  Loader2,
  ScrollText,
  User,
  X,
} from "lucide-react";
import type { AuditAction, AuditLogEntry, AuditLogQueryResponse } from "@flamingo/protocol";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/menu";
import { SelectField } from "@/components/ui/select";
import { toastManager } from "@/components/ui/toast";
import {
  buildAuditExportFilename,
  resolveAuditDateRange,
  serializeAuditEntriesToCsv,
  serializeAuditEntriesToJson,
  type AuditDatePreset,
} from "@/lib/audit-export.ts";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

interface AuditLogPanelProps {
  scope: "org" | "database";
  databaseId?: string;
  title?: string;
  description?: string;
  liveVersion?: number;
}

const ACTION_LABELS: Record<AuditAction, string> = {
  "database.create": "Created database",
  "database.rename": "Renamed database",
  "database.slug": "Updated URL slug",
  "database.move": "Moved database",
  "database.delete": "Deleted database",
  "database.clone": "Cloned database",
  "database.template.set": "Shared template",
  "database.template.unset": "Unshared template",
  "folder.create": "Created folder",
  "folder.rename": "Renamed folder",
  "folder.delete": "Deleted folder",
  "folder.role.set": "Updated folder access",
  "org.access.set": "Updated default DB access",
  "org.theme.set": "Updated theme",
  "org.theme.reset": "Reset theme",
  "api_key.create": "Created API key",
  "api_key.revoke": "Revoked API key",
  "agent.register": "Registered agent",
  "rules.apply": "Applied rules",
  "role.set": "Updated role",
  "checkpoint.create": "Created checkpoint",
  "checkpoint.rollback": "Rolled back DB",
  "pages.publish": "Published page",
  "pages.delete": "Deleted page",
  "connection.manage": "Managed API connection",
  "apis.install": "Installed API",
  "apis.remove": "Removed API",
  "bindings.install": "Installed binding",
  "bindings.remove": "Removed binding",
};

const ORG_FILTER_ACTIONS: AuditAction[] = [
  "database.create",
  "database.rename",
  "database.slug",
  "database.move",
  "database.delete",
  "database.template.set",
  "database.template.unset",
  "folder.create",
  "folder.rename",
  "folder.delete",
  "folder.role.set",
  "org.access.set",
  "org.theme.set",
  "org.theme.reset",
  "api_key.create",
  "agent.register",
];

const DB_FILTER_ACTIONS: AuditAction[] = [
  "database.create",
  "database.rename",
  "database.slug",
  "database.move",
  "database.clone",
  "database.template.set",
  "database.template.unset",
  "pages.publish",
  "pages.delete",
  "connection.manage",
  "apis.install",
  "apis.remove",
  "bindings.install",
  "bindings.remove",
  "rules.apply",
  "role.set",
  "checkpoint.create",
  "checkpoint.rollback",
];

function actionTone(action: AuditAction): string {
  if (action.endsWith(".delete") || action.endsWith(".remove") || action.endsWith(".revoke")) {
    return "border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-200";
  }
  if (
    action.endsWith(".create") ||
    action === "pages.publish" ||
    action === "apis.install" ||
    action === "bindings.install" ||
    action === "agent.register"
  ) {
    return "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-200";
  }
  if (
    action.endsWith(".move") ||
    action.endsWith(".rename") ||
    action === "database.slug" ||
    action === "checkpoint.rollback"
  ) {
    return "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-200";
  }
  return "border-border bg-secondary/70 text-foreground";
}

function formatDetails(entry: AuditLogEntry): string {
  const d = entry.details;
  switch (entry.action) {
    case "database.move": {
      const from = typeof d.fromFolderName === "string" && d.fromFolderName ? d.fromFolderName : "Unfiled";
      const to = typeof d.toFolderName === "string" && d.toFolderName ? d.toFolderName : "Unfiled";
      const reason = d.reason === "folder_deleted" ? " (folder deleted)" : "";
      return `${from} → ${to}${reason}`;
    }
    case "database.rename":
    case "folder.rename": {
      const prev = typeof d.previousName === "string" ? d.previousName : "?";
      const next = typeof d.name === "string" ? d.name : entry.resourceName ?? "?";
      return `"${prev}" → "${next}"`;
    }
    case "database.slug": {
      const prev = typeof d.previousSlug === "string" ? d.previousSlug : "?";
      const next = typeof d.slug === "string" ? d.slug : "?";
      return `"${prev}" → "${next}"`;
    }
    case "database.create": {
      const parts: string[] = [];
      if (typeof d.folderName === "string" && d.folderName) parts.push(`in ${d.folderName}`);
      if (typeof d.template === "string" && d.template) parts.push(`from ${d.template}`);
      if (typeof d.clonedFrom === "string" && d.clonedFrom) parts.push(`cloned from ${d.clonedFrom}`);
      return parts.join(" · ") || "Unfiled";
    }
    case "database.clone":
      return [typeof d.cloneName === "string" ? d.cloneName : "", typeof d.cloneId === "string" ? d.cloneId : ""]
        .filter(Boolean)
        .join(" · ");
    case "database.delete": {
      return typeof d.previousFolderName === "string" && d.previousFolderName
        ? `was in ${d.previousFolderName}`
        : "Unfiled";
    }
    case "folder.delete": {
      const count = typeof d.unfiledCount === "number" ? d.unfiledCount : 0;
      return count === 0 ? "empty folder" : `${count} ${count === 1 ? "database" : "databases"} moved to Unfiled`;
    }
    case "pages.publish": {
      const route = typeof d.route === "string" ? d.route : entry.resourceName ?? "";
      const op = d.op === "create" ? "created" : "updated";
      const storage = typeof d.storage === "string" ? d.storage : "";
      return [route, op, storage].filter(Boolean).join(" · ");
    }
    case "pages.delete":
      return typeof d.route === "string" ? d.route : "";
    case "apis.install": {
      const parts: string[] = [];
      if (typeof d.baseUrl === "string") parts.push(d.baseUrl);
      if (typeof d.authType === "string") parts.push(d.authType);
      return parts.join(" · ");
    }
    case "rules.apply": {
      const v = typeof d.version === "number" ? `v${d.version}` : "";
      const idx = typeof d.indexesCount === "number" && d.indexesCount > 0 ? `${d.indexesCount} indexes` : "";
      return [v, idx].filter(Boolean).join(" · ");
    }
    case "role.set": {
      const roles = Array.isArray(d.roles) ? (d.roles as string[]).join(", ") : "";
      return roles || "none";
    }
    case "checkpoint.create":
    case "checkpoint.rollback":
      return typeof d.label === "string" && d.label ? d.label : entry.resourceId;
    case "database.template.set":
      return [typeof d.title === "string" ? d.title : "", typeof d.visibility === "string" ? d.visibility : ""]
        .filter(Boolean)
        .join(" · ");
    case "org.theme.set":
    case "org.theme.reset":
      return typeof d.version === "number" ? `v${d.version}` : "";
    default:
      return Object.keys(d).length > 0 ? JSON.stringify(d) : "";
  }
}

function formatTimestamp(iso: string): string {
  return iso.replace("T", " ").slice(0, 19) + "Z";
}

const DATE_PRESET_OPTIONS: ReadonlyArray<{ value: AuditDatePreset; label: string }> = [
  { value: "all", label: "All time" },
  { value: "24h", label: "Last 24 hours" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
  { value: "custom", label: "Custom range" },
];

function downloadExportFile(content: string, filename: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function AuditLogPanel({ scope, databaseId, title, description, liveVersion }: AuditLogPanelProps) {
  const [entries, setEntries] = useState<AuditLogEntry[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [actionFilter, setActionFilter] = useState<string>("");
  const [datePreset, setDatePreset] = useState<AuditDatePreset>("all");
  const [customSince, setCustomSince] = useState<string>("");
  const [customUntil, setCustomUntil] = useState<string>("");
  const [actorInput, setActorInput] = useState<string>("");
  const [actorFilter, setActorFilter] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const hasPaginatedRef = useRef(false);
  const lastLiveVersionRef = useRef(liveVersion ?? 0);

  const filterActions = scope === "org" ? ORG_FILTER_ACTIONS : DB_FILTER_ACTIONS;

  useEffect(() => {
    const timer = setTimeout(() => {
      setActorFilter(actorInput.trim());
    }, 250);
    return () => clearTimeout(timer);
  }, [actorInput]);

  const fetchEntries = useCallback(
    async (opts: { cursor?: string | null; append?: boolean; silent?: boolean } = {}) => {
      const targetAbortRef = opts.append ? loadMoreAbortRef : abortControllerRef;
      targetAbortRef.current?.abort();
      const controller = new AbortController();
      targetAbortRef.current = controller;

      if (opts.append) setLoadingMore(true);
      else if (!opts.silent) setLoading(true);
      setError(null);

      try {
        const params = new URLSearchParams({ limit: "40" });
        if (actionFilter) params.set("action", actionFilter);
        if (actorFilter) params.set("actorId", actorFilter);
        const dateRange = resolveAuditDateRange(datePreset, {
          sinceDate: customSince,
          untilDate: customUntil,
        });
        if (dateRange.since) params.set("since", dateRange.since);
        if (dateRange.until) params.set("until", dateRange.until);
        if (opts.cursor) params.set("cursor", opts.cursor);
        const basePath =
          scope === "database" && databaseId
            ? `/api/console/databases/${encodeURIComponent(databaseId)}/audit-log`
            : "/api/console/audit-log";
        const res = await fetch(`${basePath}?${params.toString()}`, {
          signal: controller.signal,
        });
        const data = (await res.json().catch(() => ({}))) as AuditLogQueryResponse & {
          error?: { message?: string };
        };
        if (controller.signal.aborted) return;
        if (!res.ok) {
          setError(data.error?.message ?? `Failed to load audit log (HTTP ${res.status})`);
          return;
        }
        const incoming = data.entries ?? [];
        if (opts.append) {
          hasPaginatedRef.current = true;
          setEntries((prev) => {
            const seen = new Set(prev.map((e) => e.id));
            return [...prev, ...incoming.filter((e) => !seen.has(e.id))];
          });
          setNextCursor(data.nextCursor ?? null);
        } else if (opts.silent && hasPaginatedRef.current) {
          setEntries((prev) => {
            const seen = new Set(incoming.map((e) => e.id));
            return [...incoming, ...prev.filter((e) => !seen.has(e.id))];
          });
        } else {
          hasPaginatedRef.current = false;
          setEntries(incoming);
          setNextCursor(data.nextCursor ?? null);
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setError(err instanceof Error ? err.message : "Network error");
      } finally {
        if (targetAbortRef.current === controller) {
          targetAbortRef.current = null;
        }
        if (!controller.signal.aborted) {
          if (opts.append) setLoadingMore(false);
          else setLoading(false);
        }
      }
    },
    [scope, databaseId, actionFilter, actorFilter, datePreset, customSince, customUntil],
  );

  useEffect(() => {
    hasPaginatedRef.current = false;
    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
    setLoadingMore(false);
    void fetchEntries();
    return () => {
      abortControllerRef.current?.abort();
      loadMoreAbortRef.current?.abort();
    };
  }, [fetchEntries]);

  useEffect(() => {
    const version = liveVersion ?? 0;
    if (version === 0) {
      lastLiveVersionRef.current = 0;
      return;
    }
    if (version === lastLiveVersionRef.current) return;
    lastLiveVersionRef.current = version;
    const timer = setTimeout(() => {
      void fetchEntries({ silent: true });
    }, 150);
    return () => clearTimeout(timer);
  }, [liveVersion, fetchEntries]);

  useEffect(() => {
    if (scope !== "org" || typeof window === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onOrgChanged = (ev: Event) => {
      const detail = (ev as CustomEvent<{ areas?: string[] }>).detail;
      if (Array.isArray(detail?.areas) && !detail.areas.includes("audit")) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void fetchEntries({ silent: true });
      }, 150);
    };
    window.addEventListener("flamingo:org-changed", onOrgChanged);
    return () => {
      window.removeEventListener("flamingo:org-changed", onOrgChanged);
      if (timer) clearTimeout(timer);
    };
  }, [scope, fetchEntries]);

  const hasActiveFilters = Boolean(actionFilter || actorFilter || datePreset !== "all");
  const hasMoreEntries = Boolean(nextCursor);

  function handleExportCsv() {
    if (entries.length === 0) return;
    const filename = buildAuditExportFilename(scope, "csv", databaseId);
    downloadExportFile(serializeAuditEntriesToCsv(entries), filename, "text/csv;charset=utf-8");
    const noun = entries.length === 1 ? "event" : "events";
    toastManager.add({
      title: hasMoreEntries
        ? `Exported ${entries.length} loaded ${noun} to ${filename} (more exist — click Load older events to include additional rows)`
        : `Exported ${entries.length} ${noun} to ${filename}`,
      type: "success",
    });
  }

  function handleExportJson() {
    if (entries.length === 0) return;
    const filename = buildAuditExportFilename(scope, "json", databaseId);
    downloadExportFile(
      serializeAuditEntriesToJson(entries),
      filename,
      "application/json;charset=utf-8",
    );
    const noun = entries.length === 1 ? "event" : "events";
    toastManager.add({
      title: hasMoreEntries
        ? `Exported ${entries.length} loaded ${noun} to ${filename} (more exist — click Load older events to include additional rows)`
        : `Exported ${entries.length} ${noun} to ${filename}`,
      type: "success",
    });
  }

  async function handleCopyJson() {
    if (entries.length === 0) return;
    try {
      await navigator.clipboard.writeText(serializeAuditEntriesToJson(entries));
      const noun = entries.length === 1 ? "event" : "events";
      toastManager.add({
        title: hasMoreEntries
          ? `Copied ${entries.length} loaded ${noun} as JSON (more exist — click Load older events to include additional rows)`
          : `Copied ${entries.length} ${noun} as JSON`,
        type: "success",
      });
    } catch (err) {
      toastManager.add({
        title: "Could not copy JSON",
        description: err instanceof Error ? err.message : "Clipboard access denied",
        type: "error",
      });
    }
  }

  return (
    <Card>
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
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={entries.length === 0}
                  />
                }
              >
                <Download className="size-3.5" />
                <span>
                  {entries.length > 0
                    ? hasMoreEntries
                      ? `Export loaded (${entries.length})`
                      : `Export (${entries.length})`
                    : "Export"}
                </span>
              </MenuTrigger>
              <MenuContent align="end">
                <MenuItem onClick={handleExportCsv}>
                  <FileSpreadsheet className="size-3.5" />
                  <span>Export CSV (.csv)</span>
                </MenuItem>
                <MenuItem onClick={handleExportJson}>
                  <FileJson className="size-3.5" />
                  <span>Export JSON (.json)</span>
                </MenuItem>
                <MenuItem onClick={() => void handleCopyJson()}>
                  <Copy className="size-3.5" />
                  <span>Copy JSON</span>
                </MenuItem>
              </MenuContent>
            </Menu>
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
            onValueChange={setActionFilter}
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
            onValueChange={(next) => setDatePreset(next)}
            className="w-36"
            options={DATE_PRESET_OPTIONS}
          />
          {datePreset === "custom" && (
            <div className="flex flex-wrap items-center gap-1.5">
              <Input
                type="date"
                aria-label="Start date (UTC)"
                value={customSince}
                onChange={(e) => setCustomSince(e.target.value)}
                className="h-8 w-36 text-xs"
              />
              <span className="text-xs text-muted-foreground">to</span>
              <Input
                type="date"
                aria-label="End date (UTC)"
                value={customUntil}
                onChange={(e) => setCustomUntil(e.target.value)}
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
              onChange={(e) => setActorInput(e.target.value)}
              className="h-8 w-44 pr-7 text-xs"
            />
            {actorInput.length > 0 && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                aria-label="Clear actor filter"
                onClick={() => {
                  setActorInput("");
                  setActorFilter("");
                }}
                className="absolute top-1 right-1 size-6 p-0 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3" />
              </Button>
            )}
          </div>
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
                {entries.map((entry) => {
                  const canLinkDb =
                    scope === "org" &&
                    entry.resourceType === "database" &&
                    entry.action !== "database.delete";
                  const detailsText = formatDetails(entry);
                  return (
                    <TableRow key={entry.id}>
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
                              to="/databases/$databaseId"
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
                })}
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
