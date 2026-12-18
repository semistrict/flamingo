import {
  FlamingoError,
  LOG_LEVELS,
  LOG_SOURCES,
  LogLevelSchema,
  LogSourceSchema,
  type LogEntry,
  type LogLevel,
  type LogSource,
  type LogsQueryResponse,
  type LogsWatchResponse,
} from "@flamingo/protocol";
import { z } from "zod";
import { printJson, requireDatabaseId, type CliArgs, type CliCommand } from "../../cli-command.ts";
import { parseDurationMs } from "../../watch.ts";
import { parsePositiveInt, parseNonNegInt, withProcessSignals } from "./shared.ts";

/** One log entry as a terminal line: time, level, source, message, code, route and actor. */
export function formatLogEntry(entry: LogEntry): string {
  const who = entry.actor?.agentName ?? entry.actor?.name ?? entry.actor?.id;
  return [
    entry.ts,
    entry.level.toUpperCase().padEnd(5),
    entry.source.padEnd(7),
    entry.message,
    entry.code ? `[${entry.code}]` : "",
    entry.route ? `@${entry.route}` : "",
    who ? `(${who})` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

function parseLogFilter(options: CliArgs["options"]): { minLevel?: LogLevel; sources?: LogSource[] } {
  const filter: { minLevel?: LogLevel; sources?: LogSource[] } = {};
  if (typeof options.level === "string") {
    const level = LogLevelSchema.safeParse(options.level);
    if (!level.success) throw new FlamingoError("INVALID_QUERY", `--level must be one of ${LOG_LEVELS.join(", ")}.`);
    filter.minLevel = level.data;
  }
  if (typeof options.source === "string") {
    const sources = z.array(LogSourceSchema).min(1).safeParse(options.source.split(",").map((s) => s.trim()).filter(Boolean));
    if (!sources.success) throw new FlamingoError("INVALID_QUERY", `--source takes a comma-separated list of ${LOG_SOURCES.join(", ")}.`);
    filter.sources = sources.data;
  }
  return filter;
}

/** Resolves when `signal` aborts (never rejects). */
function aborted(signal: AbortSignal): Promise<void> {
  return signal.aborted ? Promise.resolve() : new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

const logsCommand: CliCommand = {
  path: ["logs"],
  category: "Logs & Errors",
  summary: "Query or follow (-f) a database's log (page console, failed requests, outside API failures)",
  description: [
    "Reads a database's log: hosted pages' console output and uncaught errors ('page'), failed calls ('request'), and outside API failures ('api').",
    "By default prints recent entries (filter with --level, --source, --search, --since, --before-seq; pass --json for raw JSON response).",
    "Pass --follow (-f) to stream new entries as they arrive until interrupted (or --timeout); pass --after-seq to resume without gaps.",
  ].join("\n\n"),
  options: {
    follow: { type: "boolean", short: "f", description: "Follow new log entries as they arrive (long-poll loop)" },
    lines: { type: "string", short: "n", valueName: "number", description: "Recent entries to fetch (default 50, or 20 with --follow; 0 for none; max 200)" },
    level: { type: "string", valueName: "level", description: "Only this level and above (debug, info, warn, error)" },
    source: { type: "string", valueName: "list", description: "Comma-separated sources (page, request, api)" },
    search: { type: "string", valueName: "text", description: "Filter by message substring (case-insensitive; query mode)" },
    since: { type: "string", valueName: "iso", description: "Only entries at or after this ISO timestamp (query mode)" },
    "before-seq": { type: "string", valueName: "seq", description: "Page backwards before this sequence number (query mode)" },
    "after-seq": { type: "string", valueName: "seq", description: "Start following after this sequence number (--follow)" },
    timeout: { type: "string", valueName: "duration", description: "Stop following after duration (e.g. 30s, 5m)" },
    json: { type: "boolean", description: "Print JSON (response object in query mode, NDJSON lines with --follow)" },
  },
  async run(ctx, { options }) {
    const databaseId = await requireDatabaseId(ctx);
    const filter = parseLogFilter(options);
    const follow = options.follow === true;
    const defaultLines = follow ? 20 : 50;
    const lines = Math.min(parseNonNegInt(options.lines, "lines") ?? defaultLines, 200);
    const printLine = (entry: LogEntry) => ctx.io.stdout(options.json === true ? JSON.stringify(entry) : formatLogEntry(entry));

    const connection = await ctx.connect();

    if (!follow) {
      const beforeSeq = parsePositiveInt(options["before-seq"], "before-seq");
      const res = (await connection.call("logs_read", {
        databaseId,
        mode: "query",
        ...filter,
        ...(typeof options.search === "string" ? { search: options.search } : {}),
        ...(typeof options.since === "string" ? { since: options.since } : {}),
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
        limit: Math.max(lines, 1),
      })) as LogsQueryResponse;
      if (options.json === true) {
        printJson(ctx.io, res);
      } else if (lines > 0) {
        for (const entry of [...res.entries].reverse()) ctx.io.stdout(formatLogEntry(entry));
      }
      return;
    }

    const timeoutMs = typeof options.timeout === "string" ? parseDurationMs(options.timeout) : undefined;
    let afterSeq = parseNonNegInt(options["after-seq"], "after-seq");
    if (afterSeq === undefined) {
      const recent = (await connection.call("logs_read", {
        databaseId,
        mode: "query",
        ...filter,
        limit: Math.max(lines, 1),
      })) as LogsQueryResponse;
      if (lines > 0) for (const entry of [...recent.entries].reverse()) printLine(entry);
      afterSeq = recent.lastSeq;
    }

    const { signal, dispose } = withProcessSignals(ctx.signal);
    const deadline = timeoutMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + timeoutMs;
    const stopped = aborted(signal);
    try {
      while (!signal.aborted && Date.now() < deadline) {
        const next = (await Promise.race([
          connection.call("logs_read", {
            databaseId,
            mode: "watch",
            ...filter,
            afterSeq,
            timeoutMs: Math.min(25_000, Math.max(0, deadline - Date.now())),
          }),
          stopped,
        ])) as LogsWatchResponse | undefined;
        if (!next) break;
        for (const entry of next.entries) printLine(entry);
        afterSeq = next.lastSeq;
      }
    } finally {
      dispose();
    }
  },
};

export const LOGS_COMMANDS = [logsCommand] as const;
