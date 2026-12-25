import type { LogEntry } from "@flamingo/protocol";
import { sanitizeDetailsForExport } from "./records-export.ts";

export interface LogLevelSummary {
  error: number;
  warn: number;
  info: number;
  debug: number;
  total: number;
}

/**
 * Count loaded log entries by severity level plus total.
 */
export function summarizeLogLevels(entries: readonly LogEntry[]): LogLevelSummary {
  const summary: LogLevelSummary = {
    error: 0,
    warn: 0,
    info: 0,
    debug: 0,
    total: entries.length,
  };
  for (const entry of entries) {
    summary[entry.level] += 1;
  }
  return summary;
}

/**
 * Clone a log entry for export or copy, recursively replacing any Flamingo
 * `$secret` marker objects inside `details` with `"[REDACTED]"`.
 */
export function sanitizeLogEntryForExport(entry: LogEntry): LogEntry {
  return {
    seq: entry.seq,
    ts: entry.ts,
    level: entry.level,
    source: entry.source,
    route: entry.route,
    code: entry.code,
    message: entry.message,
    actor: entry.actor
      ? {
          ...entry.actor,
          ...(entry.actor.participants ? { participants: [...entry.actor.participants] } : {}),
        }
      : null,
    details: sanitizeDetailsForExport(entry.details),
  };
}

/**
 * Build a filesystem-safe log export filename (`logs-<sanitizedId>.<ext>`,
 * falling back to `logs.<ext>`).
 */
export function buildLogsExportFilename(databaseId: string, ext: "ndjson" | "json" | "csv"): string {
  const sanitized = databaseId
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
  return sanitized ? `logs-${sanitized}.${ext}` : `logs.${ext}`;
}
