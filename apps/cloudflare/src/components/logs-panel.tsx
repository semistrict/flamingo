import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Copy, Download, FileJson, FileText, Loader2, Pause, Play, RefreshCw, Terminal } from "lucide-react";
import {
  LOG_SOURCES,
  type LogEntry,
  type LogLevel,
  type LogSource,
  type LogsQueryResponse,
  type LogsWatchResponse,
} from "@flamingo/protocol";
import { CopyButton } from "@/components/copy-button";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/menu";
import { SelectField } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { toastManager } from "@/components/ui/toast";
import {
  buildLogsExportFilename,
  sanitizeLogEntryForExport,
  serializeLogsToJson,
  serializeLogsToNdjson,
  summarizeLogLevels,
} from "@/lib/logs-export.ts";
import { cn } from "@/lib/utils";

interface LogsPanelProps {
  databaseId: string;
}

const SOURCE_LABELS: Record<LogSource, string> = { page: "Page", request: "Request", api: "Outside API", code: "Code" };

const LEVEL_TONES: Record<LogLevel, string> = {
  debug: "border-border bg-secondary/50 text-muted-foreground",
  info: "border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-200",
  warn: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-200",
  error: "border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-200",
};

interface LogFilter {
  minLevel: LogLevel | "";
  source: LogSource | "";
  search: string;
}

function filterParams(filter: LogFilter): URLSearchParams {
  const params = new URLSearchParams();
  if (filter.minLevel) params.set("minLevel", filter.minLevel);
  if (filter.source) params.set("source", filter.source);
  return params;
}

function formatTime(iso: string): string {
  return iso.replace("T", " ").slice(0, 23);
}

function actorLabel(entry: LogEntry): string {
  return entry.actor?.agentName ?? entry.actor?.name ?? entry.actor?.id ?? "";
}

async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, { signal, headers: { Accept: "application/json" } });
  const data = (await res.json().catch(() => ({}))) as { error?: { message?: string } } & T;
  if (!res.ok) throw new Error(data.error?.message ?? `Request failed (${res.status})`);
  return data;
}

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

/**
 * A database's log for its owners: hosted page console output and errors, failed
 * requests, and outside API failures, followed live.
 */
export function LogsPanel({ databaseId }: LogsPanelProps) {
  const base = `/api/console/databases/${encodeURIComponent(databaseId)}/logs`;
  const [filter, setFilter] = useState<LogFilter>({ minLevel: "", source: "", search: "" });
  const [search, setSearch] = useState("");
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [lastSeq, setLastSeq] = useState<number | null>(null);
  const [nextBeforeSeq, setNextBeforeSeq] = useState<number | null>(null);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [live, setLive] = useState(true);
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [trackedScope, setTrackedScope] = useState({ databaseId, filter });
  const filterChanged =
    trackedScope.filter.minLevel !== filter.minLevel ||
    trackedScope.filter.source !== filter.source ||
    trackedScope.filter.search !== filter.search;
  if (trackedScope.databaseId !== databaseId) {
    setTrackedScope({ databaseId, filter });
    setEntries([]);
    setNextBeforeSeq(null);
    setLastSeq(null);
    setExpanded(new Set());
    setError(null);
    setLoading(true);
    setLoadingOlder(false);
  } else if (filterChanged) {
    setTrackedScope({ databaseId, filter });
    setLastSeq(null);
  }

  const loadControllerRef = useRef<AbortController | null>(null);
  const loadOlderControllerRef = useRef<AbortController | null>(null);

  const summary = useMemo(() => summarizeLogLevels(entries), [entries]);
  const hasOlderEntries = nextBeforeSeq !== null;

  const load = useCallback(async () => {
    loadControllerRef.current?.abort();
    loadOlderControllerRef.current?.abort();
    const controller = new AbortController();
    loadControllerRef.current = controller;
    setLoading(true);
    setLoadingOlder(false);
    setError(null);
    try {
      const params = filterParams(filter);
      if (filter.search) params.set("search", filter.search);
      const res = await fetchJson<LogsQueryResponse>(`${base}?${params}`, controller.signal);
      if (controller.signal.aborted) return;
      setEntries(res.entries);
      setNextBeforeSeq(res.nextBeforeSeq);
      setLastSeq(res.lastSeq);
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!controller.signal.aborted && loadControllerRef.current === controller) {
        setLoading(false);
      }
    }
  }, [base, filter]);

  useEffect(() => {
    void load();
    return () => {
      loadControllerRef.current?.abort();
      loadOlderControllerRef.current?.abort();
    };
  }, [load]);

  // Follow new entries while live.
  useEffect(() => {
    if (!live || lastSeq === null) return;
    const controller = new AbortController();
    void (async () => {
      let afterSeq = lastSeq;
      while (!controller.signal.aborted) {
        try {
          const params = filterParams(filter);
          params.set("afterSeq", String(afterSeq));
          params.set("timeoutMs", "25000");
          const res = await fetchJson<LogsWatchResponse>(`${base}/watch?${params}`, controller.signal);
          afterSeq = res.lastSeq;
          const needle = filter.search.toLowerCase();
          const arrived = res.entries.filter((e) => !needle || e.message.toLowerCase().includes(needle));
          if (arrived.length > 0) setEntries((prev) => [...arrived.reverse(), ...prev]);
        } catch (err) {
          if (controller.signal.aborted) return;
          setError(err instanceof Error ? err.message : String(err));
          await new Promise((resolve) => setTimeout(resolve, 5_000));
        }
      }
    })();
    return () => controller.abort();
  }, [base, filter, live, lastSeq]);

  async function loadOlder() {
    if (nextBeforeSeq === null) return;
    loadOlderControllerRef.current?.abort();
    const controller = new AbortController();
    loadOlderControllerRef.current = controller;
    setLoadingOlder(true);
    try {
      const params = filterParams(filter);
      if (filter.search) params.set("search", filter.search);
      params.set("beforeSeq", String(nextBeforeSeq));
      const res = await fetchJson<LogsQueryResponse>(`${base}?${params}`, controller.signal);
      if (controller.signal.aborted) return;
      setEntries((prev) => [...prev, ...res.entries]);
      setNextBeforeSeq(res.nextBeforeSeq);
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!controller.signal.aborted && loadOlderControllerRef.current === controller) {
        setLoadingOlder(false);
      }
    }
  }

  function handleExportNdjson() {
    if (entries.length === 0) return;
    const filename = buildLogsExportFilename(databaseId, "ndjson");
    downloadExportFile(serializeLogsToNdjson(entries), filename, "application/x-ndjson;charset=utf-8");
    const noun = entries.length === 1 ? "log entry" : "log entries";
    toastManager.add({
      title: hasOlderEntries
        ? `Exported ${entries.length} loaded ${noun} to ${filename}`
        : `Exported ${entries.length} ${noun} to ${filename}`,
      description: hasOlderEntries ? 'Older entries exist — click "Load older" to include more.' : undefined,
      type: "success",
    });
  }

  function handleExportJson() {
    if (entries.length === 0) return;
    const filename = buildLogsExportFilename(databaseId, "json");
    downloadExportFile(serializeLogsToJson(entries), filename, "application/json;charset=utf-8");
    const noun = entries.length === 1 ? "log entry" : "log entries";
    toastManager.add({
      title: hasOlderEntries
        ? `Exported ${entries.length} loaded ${noun} to ${filename}`
        : `Exported ${entries.length} ${noun} to ${filename}`,
      description: hasOlderEntries ? 'Older entries exist — click "Load older" to include more.' : undefined,
      type: "success",
    });
  }

  async function handleCopyJson() {
    if (entries.length === 0) return;
    try {
      await navigator.clipboard.writeText(serializeLogsToJson(entries));
      const noun = entries.length === 1 ? "log entry" : "log entries";
      toastManager.add({
        title: hasOlderEntries
          ? `Copied ${entries.length} loaded ${noun} as JSON`
          : `Copied ${entries.length} ${noun} as JSON`,
        description: hasOlderEntries ? 'Older entries exist — click "Load older" to include more.' : undefined,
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

  function toggle(seq: number) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(seq)) next.delete(seq);
      else next.add(seq);
      return next;
    });
  }

  return (
    <Card>
      <CardHeader className="gap-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <CardTitle className="flex items-center gap-2">
              <Terminal className="size-4" />
              Logs
            </CardTitle>
            <CardDescription>
              Console output and errors from this database&rsquo;s pages as people use them, requests against it that
              failed, and outside API calls that failed. Kept for 7 days. Agents read the same log with{" "}
              <code className="font-mono text-xs">logs_read</code>.
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant={live ? "secondary" : "outline"} onClick={() => setLive((v) => !v)}>
              {live ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
              <span>{live ? "Live" : "Paused"}</span>
            </Button>
            <Button size="sm" variant="outline" onClick={() => void load()} disabled={loading}>
              <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
              <span>Refresh</span>
            </Button>
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={loading || entries.length === 0}
                  />
                }
              >
                <Download className="size-3.5" />
                <span>
                  {nextBeforeSeq !== null ? `Export loaded (${entries.length})` : `Export (${entries.length})`}
                </span>
              </MenuTrigger>
              <MenuContent align="end">
                <MenuItem onClick={handleExportNdjson}>
                  <FileText className="size-3.5" />
                  <span>Export NDJSON (.ndjson)</span>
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
          </div>
        </div>
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setFilter((f) => ({ ...f, search: search.trim() }));
          }}
        >
          <SelectField
            aria-label="Minimum level"
            size="sm"
            className="w-40"
            value={filter.minLevel}
            onValueChange={(next) => setFilter((f) => ({ ...f, minLevel: next as LogFilter["minLevel"] }))}
            options={[
              { value: "", label: "All levels" },
              { value: "info", label: "Info and above" },
              { value: "warn", label: "Warnings and errors" },
              { value: "error", label: "Errors only" },
            ]}
          />
          <SelectField
            aria-label="Source"
            size="sm"
            className="w-36"
            value={filter.source}
            onValueChange={(next) => setFilter((f) => ({ ...f, source: next as LogFilter["source"] }))}
            options={[
              { value: "", label: "All sources" },
              ...LOG_SOURCES.map((source) => ({ value: source, label: SOURCE_LABELS[source] })),
            ]}
          />
          <Input
            aria-label="Search messages"
            placeholder="Search messages…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="h-8 w-56 text-xs"
          />
          <div className="flex flex-wrap items-center gap-1.5 sm:ml-auto">
            <button
              type="button"
              aria-pressed={filter.minLevel === "error"}
              onClick={() =>
                setFilter((f) => ({ ...f, minLevel: f.minLevel === "error" ? "" : "error" }))
              }
              className={cn(
                "inline-flex cursor-pointer items-center rounded-full border px-2.5 py-0.5 text-xs font-medium tabular-nums transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
                filter.minLevel === "error"
                  ? "border-rose-500/70 bg-rose-500/20 text-rose-800 ring-1 ring-rose-500/40 dark:border-rose-400/70 dark:bg-rose-500/25 dark:text-rose-100"
                  : "border-rose-500/35 bg-rose-500/10 text-rose-700 hover:bg-rose-500/15 dark:border-rose-500/40 dark:bg-rose-500/10 dark:text-rose-200 dark:hover:bg-rose-500/20",
              )}
            >
              {summary.error} errors
            </button>
            <button
              type="button"
              aria-pressed={filter.minLevel === "warn"}
              onClick={() =>
                setFilter((f) => ({ ...f, minLevel: f.minLevel === "warn" ? "" : "warn" }))
              }
              className={cn(
                "inline-flex cursor-pointer items-center rounded-full border px-2.5 py-0.5 text-xs font-medium tabular-nums transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
                filter.minLevel === "warn"
                  ? "border-amber-500/70 bg-amber-500/20 text-amber-900 ring-1 ring-amber-500/40 dark:border-amber-400/70 dark:bg-amber-500/25 dark:text-amber-100"
                  : "border-amber-500/35 bg-amber-500/10 text-amber-800 hover:bg-amber-500/15 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200 dark:hover:bg-amber-500/20",
              )}
            >
              {summary.warn} warnings
            </button>
            <Badge
              variant="outline"
              className="border-border bg-secondary/50 text-muted-foreground tabular-nums"
            >
              {summary.total} loaded
            </Badge>
          </div>
        </form>
      </CardHeader>
      <CardContent className="space-y-3">
        {error && <Alert variant="destructive">{error}</Alert>}
        {loading ? (
          <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            Loading logs…
          </div>
        ) : entries.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            Nothing logged{filter.minLevel || filter.source || filter.search ? " that matches" : " yet"}.
            {live ? " New entries appear here as they happen." : ""}
          </p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-44">Time</TableHead>
                <TableHead className="w-20">Level</TableHead>
                <TableHead className="w-28">Source</TableHead>
                <TableHead>Message</TableHead>
                <TableHead className="w-40">Who</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {entries.map((entry) => {
                const isExpanded = expanded.has(entry.seq);
                const sanitized = isExpanded ? sanitizeLogEntryForExport(entry) : null;
                return (
                  <Fragment key={entry.seq}>
                    <TableRow className="cursor-pointer align-top" onClick={() => toggle(entry.seq)}>
                      <TableCell className="font-mono text-[11px] text-muted-foreground">{formatTime(entry.ts)}</TableCell>
                      <TableCell>
                        <Badge variant="outline" className={`text-[10px] uppercase ${LEVEL_TONES[entry.level]}`}>
                          {entry.level}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {SOURCE_LABELS[entry.source]}
                        {entry.route ? <div className="font-mono text-[11px]">{entry.route}</div> : null}
                      </TableCell>
                      <TableCell className="font-mono text-xs break-all whitespace-pre-wrap">
                        {entry.message}
                        {entry.code ? <span className="ml-2 text-muted-foreground">[{entry.code}]</span> : null}
                      </TableCell>
                      <TableCell className="truncate text-xs text-muted-foreground">{actorLabel(entry)}</TableCell>
                    </TableRow>
                    {isExpanded && sanitized && (
                      <TableRow>
                        <TableCell colSpan={5}>
                          <div className="space-y-2" onClick={(e) => e.stopPropagation()}>
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-mono text-[11px] text-muted-foreground">
                                Entry #{entry.seq}
                              </span>
                              <CopyButton
                                value={JSON.stringify(sanitized, null, 2)}
                                label="Copy JSON"
                                copiedLabel="Copied!"
                                size="xs"
                                variant="outline"
                              />
                            </div>
                            <pre className="max-h-80 overflow-auto rounded-md bg-muted/60 p-3 font-mono text-[11px] whitespace-pre-wrap">
                              {JSON.stringify({ actor: sanitized.actor, ...sanitized.details }, null, 2)}
                            </pre>
                          </div>
                        </TableCell>
                      </TableRow>
                    )}
                  </Fragment>
                );
              })}
            </TableBody>
          </Table>
        )}
        {nextBeforeSeq !== null && !loading && (
          <div className="flex justify-center">
            <Button size="sm" variant="outline" onClick={() => void loadOlder()} disabled={loadingOlder}>
              {loadingOlder && <Loader2 className="size-3.5 animate-spin" />}
              <span>Load older</span>
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
