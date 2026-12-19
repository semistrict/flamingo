import { isSecretMarker, type LogEntry } from "@flamingo/protocol";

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

function sanitizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item));
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const obj = value as Record<string, unknown>;
  if (isSecretMarker(obj)) {
    return "[REDACTED]";
  }
  const cloned: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    cloned[key] = sanitizeValue(val);
  }
  return cloned;
}

function sanitizeDetails(details: Record<string, unknown>): Record<string, unknown> {
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    return {};
  }
  if (isSecretMarker(details)) {
    return { redacted: "[REDACTED]" };
  }
  const cloned: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(details)) {
    cloned[key] = sanitizeValue(val);
  }
  return cloned;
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
    details: sanitizeDetails(entry.details),
  };
}

/**
 * Serialize log entries to NDJSON (one sanitized JSON object per line,
 * terminated by `\n`, or `""` when empty).
 */
export function serializeLogsToNdjson(entries: readonly LogEntry[]): string {
  if (entries.length === 0) return "";
  return `${entries.map((entry) => JSON.stringify(sanitizeLogEntryForExport(entry))).join("\n")}\n`;
}

/**
 * Serialize log entries to a pretty-printed JSON array with `$secret` markers redacted.
 */
export function serializeLogsToJson(entries: readonly LogEntry[]): string {
  const sanitized = entries.map((entry) => sanitizeLogEntryForExport(entry));
  return JSON.stringify(sanitized, null, 2);
}

/**
 * Build a filesystem-safe log export filename (`logs-<sanitizedId>.<ext>`,
 * falling back to `logs.<ext>`).
 */
export function buildLogsExportFilename(databaseId: string, ext: "ndjson" | "json"): string {
  const sanitized = databaseId
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
  return sanitized ? `logs-${sanitized}.${ext}` : `logs.${ext}`;
}
