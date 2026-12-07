import { Fragment, useEffect, useState } from "react";
import { Loader2, Pause, Play, RefreshCw, Terminal } from "lucide-react";
import {
  LOG_SOURCES,
  type LogEntry,
  type LogLevel,
  type LogSource,
  type LogsQueryResponse,
  type LogsWatchResponse,
} from "@flamingo/protocol";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { errorMessage, whilePending } from "@/lib/pending.ts";

interface LogsPanelProps {
  databaseId: string;
}

const SOURCE_LABELS: Record<LogSource, string> = { page: "Page", request: "Request", api: "Outside API" };

const LEVEL_TONES: Record<LogLevel, string> = {
  debug: "border-border bg-secondary/50 text-muted-foreground",
  info: "border-sky-500/40 bg-sky-500/10 text-sky-200",
  warn: "border-amber-500/40 bg-amber-500/10 text-amber-200",
  error: "border-rose-500/40 bg-rose-500/10 text-rose-200",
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

/**
 * Follow a database's log after `afterSeq` until `signal` aborts, passing on each batch of entries
 * that match the filter (newest first). A failed watch is reported and retried after 5 seconds.
 */
async function followLogs(
  base: string,
  filter: LogFilter,
  afterSeq: number,
  signal: AbortSignal,
  handlers: { onEntries: (entries: LogEntry[]) => void; onError: (err: unknown) => void },
): Promise<void> {
  const needle = filter.search.toLowerCase();
  while (!signal.aborted) {
    try {
      const params = filterParams(filter);
      params.set("afterSeq", String(afterSeq));
      params.set("timeoutMs", "25000");
      const res = await fetchJson<LogsWatchResponse>(`${base}/watch?${params}`, signal);
      afterSeq = res.lastSeq;
      const arrived = res.entries.filter((e) => !needle || e.message.toLowerCase().includes(needle));
      if (arrived.length > 0) handlers.onEntries(arrived.reverse());
    } catch (err) {
      if (signal.aborted) return;
      handlers.onError(err);
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  }
}

/**
 * A database's log for its owners and developers: hosted page console output and errors, failed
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

  async function load() {
    setError(null);
    await whilePending(setLoading, async () => {
      const params = filterParams(filter);
      if (filter.search) params.set("search", filter.search);
      const res = await fetchJson<LogsQueryResponse>(`${base}?${params}`);
      setEntries(res.entries);
      setNextBeforeSeq(res.nextBeforeSeq);
      setLastSeq(res.lastSeq);
    }).catch((err) => setError(errorMessage(err, String(err))));
  }

  // Reload whenever the database or the filter changes.
  useEffect(() => {
    void load();
  }, [base, filter]);

  // Follow new entries while live.
  useEffect(() => {
    if (!live || lastSeq === null) return;
    const controller = new AbortController();
    void followLogs(base, filter, lastSeq, controller.signal, {
      onEntries: (arrived) => setEntries((prev) => [...arrived, ...prev]),
      onError: (err) => setError(errorMessage(err, String(err))),
    });
    return () => controller.abort();
  }, [base, filter, live, lastSeq]);

  async function loadOlder() {
    if (nextBeforeSeq === null) return;
    const beforeSeq = nextBeforeSeq;
    await whilePending(setLoadingOlder, async () => {
      const params = filterParams(filter);
      if (filter.search) params.set("search", filter.search);
      params.set("beforeSeq", String(beforeSeq));
      const res = await fetchJson<LogsQueryResponse>(`${base}?${params}`);
      setEntries((prev) => [...prev, ...res.entries]);
      setNextBeforeSeq(res.nextBeforeSeq);
    }).catch((err) => setError(errorMessage(err, String(err))));
  }

  function toggle(seq: number) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(seq)) next.delete(seq);
      else next.add(seq);
      return next;
    });
  }

  const selectClass =
    "h-8 rounded-md border border-border/75 bg-background/70 px-2 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring";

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
          <div className="flex items-center gap-2">
            <Button size="sm" variant={live ? "secondary" : "outline"} onClick={() => setLive((v) => !v)}>
              {live ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
              <span>{live ? "Live" : "Paused"}</span>
            </Button>
            <Button size="sm" variant="outline" onClick={() => void load()} disabled={loading}>
              <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
              <span>Refresh</span>
            </Button>
          </div>
        </div>
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setFilter((f) => ({ ...f, search: search.trim() }));
          }}
        >
          <select
            aria-label="Minimum level"
            className={selectClass}
            value={filter.minLevel}
            onChange={(e) => setFilter((f) => ({ ...f, minLevel: e.target.value as LogFilter["minLevel"] }))}
          >
            <option value="">All levels</option>
            <option value="info">Info and above</option>
            <option value="warn">Warnings and errors</option>
            <option value="error">Errors only</option>
          </select>
          <select
            aria-label="Source"
            className={selectClass}
            value={filter.source}
            onChange={(e) => setFilter((f) => ({ ...f, source: e.target.value as LogFilter["source"] }))}
          >
            <option value="">All sources</option>
            {LOG_SOURCES.map((source) => (
              <option key={source} value={source}>
                {SOURCE_LABELS[source]}
              </option>
            ))}
          </select>
          <Input
            aria-label="Search messages"
            placeholder="Search messages…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="h-8 w-56 text-xs"
          />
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
              {entries.map((entry) => (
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
                  {expanded.has(entry.seq) && (
                    <TableRow>
                      <TableCell colSpan={5}>
                        <pre className="max-h-80 overflow-auto rounded-md bg-muted/60 p-3 font-mono text-[11px] whitespace-pre-wrap">
                          {JSON.stringify({ actor: entry.actor, ...entry.details }, null, 2)}
                        </pre>
                      </TableCell>
                    </TableRow>
                  )}
                </Fragment>
              ))}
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
