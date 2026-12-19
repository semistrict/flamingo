import { isSecretMarker, type AuditLogEntry } from "@flamingo/protocol";
import { escapeCsvCell, sanitizeValueForExport } from "./records-export.ts";

export type AuditDatePreset = "all" | "24h" | "7d" | "30d" | "custom";

export interface CustomAuditDateRange {
  sinceDate?: string;
  untilDate?: string;
}

export interface ResolvedAuditDateRange {
  since?: string;
  until?: string;
}

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const AUDIT_CSV_HEADERS = [
  "id",
  "createdAt",
  "action",
  "resourceType",
  "resourceId",
  "resourceName",
  "actorType",
  "actorId",
  "actorLabel",
  "detailsJson",
] as const;

function parseUtcDateOnly(raw: string | undefined, endOfDay: boolean): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const match = DATE_ONLY_RE.exec(trimmed);
  if (!match) return undefined;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const candidate = new Date(Date.UTC(year, month - 1, day));
  if (
    candidate.getUTCFullYear() !== year ||
    candidate.getUTCMonth() !== month - 1 ||
    candidate.getUTCDate() !== day
  ) {
    return undefined;
  }

  return endOfDay ? `${trimmed}T23:59:59.999Z` : `${trimmed}T00:00:00.000Z`;
}

/**
 * Resolve a UI date preset or custom YYYY-MM-DD bounds into UTC ISO timestamps
 * suitable for `AuditLogQueryInput` (`since` / `until`).
 */
export function resolveAuditDateRange(
  preset: AuditDatePreset,
  custom?: CustomAuditDateRange,
  nowMs: number = Date.now(),
): ResolvedAuditDateRange {
  if (preset === "all") return {};

  if (preset === "24h" || preset === "7d" || preset === "30d") {
    if (!Number.isFinite(nowMs)) return {};
    const windowMs =
      preset === "24h" ? MS_PER_DAY : preset === "7d" ? 7 * MS_PER_DAY : 30 * MS_PER_DAY;
    return { since: new Date(nowMs - windowMs).toISOString() };
  }

  if (preset === "custom") {
    const since = parseUtcDateOnly(custom?.sinceDate, false);
    const until = parseUtcDateOnly(custom?.untilDate, true);
    return {
      ...(since ? { since } : {}),
      ...(until ? { until } : {}),
    };
  }

  return {};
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
    cloned[key] = sanitizeValueForExport(val);
  }
  return cloned;
}

/**
 * Deeply clone an audit log entry for export, replacing any Flamingo `$secret`
 * marker objects (via `isSecretMarker`, fail-closed) with `"[REDACTED]"`.
 */
export function sanitizeAuditEntryForExport(entry: AuditLogEntry): AuditLogEntry {
  return {
    id: entry.id,
    orgId: entry.orgId,
    ...(entry.databaseId !== undefined ? { databaseId: entry.databaseId } : {}),
    action: entry.action,
    resourceType: entry.resourceType,
    resourceId: entry.resourceId,
    resourceName: entry.resourceName,
    actor: {
      ...entry.actor,
      ...(entry.actor.participants ? { participants: [...entry.actor.participants] } : {}),
    },
    details: sanitizeDetails(entry.details),
    createdAt: entry.createdAt,
    ts: entry.ts,
  };
}

function getActorLabel(entry: AuditLogEntry): string {
  return entry.actor.name ?? entry.actor.agentName ?? entry.actor.id ?? "system";
}

/**
 * Serialize audit log entries to RFC-4180 CSV (`\r\n` line endings) with
 * redacted `$secret` markers and spreadsheet formula-injection neutralization.
 */
export function serializeAuditEntriesToCsv(entries: readonly AuditLogEntry[]): string {
  if (entries.length === 0) return "";

  const lines: string[] = [AUDIT_CSV_HEADERS.join(",")];
  for (const rawEntry of entries) {
    const entry = sanitizeAuditEntryForExport(rawEntry);
    const cells = [
      escapeCsvCell(entry.id),
      escapeCsvCell(entry.createdAt),
      escapeCsvCell(entry.action),
      escapeCsvCell(entry.resourceType),
      escapeCsvCell(entry.resourceId),
      escapeCsvCell(entry.resourceName ?? ""),
      escapeCsvCell(entry.actor.type),
      escapeCsvCell(entry.actor.id ?? ""),
      escapeCsvCell(getActorLabel(entry)),
      escapeCsvCell(JSON.stringify(entry.details)),
    ];
    lines.push(cells.join(","));
  }

  return lines.join("\r\n");
}

/**
 * Serialize audit log entries to a pretty-printed JSON array with `$secret` markers redacted.
 */
export function serializeAuditEntriesToJson(entries: readonly AuditLogEntry[]): string {
  return JSON.stringify(entries.map((entry) => sanitizeAuditEntryForExport(entry)), null, 2);
}

/**
 * Build a filesystem-safe filename for exported audit logs.
 */
export function buildAuditExportFilename(
  scope: "org" | "database",
  ext: "csv" | "json",
  databaseId?: string,
  now: Date = new Date(),
): string {
  const dateStamp = Number.isNaN(now.getTime())
    ? "export"
    : now.toISOString().slice(0, 10);

  if (scope === "database" && databaseId) {
    const sanitized = databaseId
      .replace(/[^a-zA-Z0-9_-]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^[-_]+|[-_]+$/g, "");
    if (sanitized) {
      return `audit-db-${sanitized}-${dateStamp}.${ext}`;
    }
    return `audit-db-${dateStamp}.${ext}`;
  }

  return `audit-${scope === "database" ? "db" : "org"}-${dateStamp}.${ext}`;
}
