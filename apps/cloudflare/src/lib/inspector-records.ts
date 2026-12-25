import type { RecordEnvelope } from "@flamingo/protocol";

/** A record as the database inspector lists and edits it (serializable across server functions). */
export interface InspectorRecordItem {
  id: string;
  path: string;
  collection: string;
  version: number;
  dataJson: string;
  preview: string;
  route: string | null;
  ownerId: string | null;
  sessionId: string | null;
  createdByLabel: string | null;
  updatedByLabel: string | null;
  createdAt: string;
  updatedAt: string;
}

const PREVIEW_KEYS = ["title", "name", "route", "status", "summary", "text", "contentType"];

/** One-line summary of a record's data: its most descriptive fields, else its first few. */
function summarizeRecordData(data: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of PREVIEW_KEYS) {
    const val = data[key];
    if (typeof val === "string" && val.trim()) {
      parts.push(`${key}: ${val.trim().slice(0, 60)}`);
    } else if (typeof val === "number" || typeof val === "boolean") {
      parts.push(`${key}: ${String(val)}`);
    }
    if (parts.length >= 3) break;
  }
  if (parts.length === 0) {
    for (const k of Object.keys(data).slice(0, 4)) {
      const v = data[k];
      const rendered =
        typeof v === "string"
          ? v.slice(0, 40)
          : typeof v === "number" || typeof v === "boolean"
            ? String(v)
            : v === null
              ? "null"
              : Array.isArray(v)
                ? `[${v.length}]`
                : "{…}";
      parts.push(`${k}: ${rendered}`);
    }
  }
  return parts.length > 0 ? parts.join(" · ") : "{}";
}

export function toInspectorRecordItem(rec: RecordEnvelope): InspectorRecordItem {
  const data = rec.data ?? {};
  return {
    id: rec.id,
    path: rec.path,
    collection: rec.collection,
    version: rec.version,
    dataJson: JSON.stringify(data, null, 2),
    preview: summarizeRecordData(data),
    route: typeof data.route === "string" ? data.route : null,
    ownerId: rec.ownerId ?? null,
    sessionId: rec.sessionId ?? null,
    createdByLabel: rec.createdBy ? `${rec.createdBy.actorType}:${rec.createdBy.actorId}` : null,
    updatedByLabel: rec.updatedBy ? `${rec.updatedBy.actorType}:${rec.updatedBy.actorId}` : null,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

const FILTERABLE_FIELD_RE = /^[a-zA-Z_][a-zA-Z0-9_.]*$/;
const NUMERIC_LITERAL_RE = /^-?\d+(?:\.\d+)?$/;
const URL_PREFIX_RE = /^https?:\/\//i;
const ISO_DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

const SKIP_FACET_FIELDS = new Set([
  "id", "path", "slug", "route", "url", "href", "email", "title", "name", "summary",
  "text", "message", "description", "body", "content", "html", "source",
  "createdAt", "updatedAt", "timestamp",
]);

const PREFERRED_FACET_FIELDS = new Set([
  "status", "state", "type", "kind", "category", "priority", "role", "stage", "tier",
  "env", "environment", "team", "teamId", "enabled", "active", "published", "archived", "visibility",
]);

export interface QuickFilterChip {
  label: string;
  expr: string;
  count: number;
}

export interface QuickFilterFacet {
  field: string;
  chips: QuickFilterChip[];
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Whether `field` can be queried via the inspector's `field==value` equality syntax. */
export function isFilterableFieldName(field: string): boolean {
  return FILTERABLE_FIELD_RE.test(field);
}

/**
 * Format a `field==value` equality search expression compatible with `parseFieldEqualitySearch`.
 * Returns `null` when the field name or value cannot be expressed cleanly as a scalar filter.
 */
export function formatFieldFilter(field: string, value: unknown): string | null {
  if (!isFilterableFieldName(field)) return null;
  if (typeof value === "boolean") return `${field}==${value ? "true" : "false"}`;
  if (typeof value === "number") return Number.isFinite(value) ? `${field}==${String(value)}` : null;
  if (typeof value === "string") {
    if (value.length > 160 || value.includes("\n") || value.includes("\r")) return null;
    const needsQuotes =
      value.length === 0 ||
      value !== value.trim() ||
      /\s/.test(value) ||
      value === "true" ||
      value === "false" ||
      value === "null" ||
      NUMERIC_LITERAL_RE.test(value) ||
      value.startsWith('"') ||
      value.startsWith("'") ||
      value.endsWith('"') ||
      value.endsWith("'");
    if (!needsQuotes) return `${field}==${value}`;
    if (!value.includes('"')) return `${field}=="${value}"`;
    if (!value.includes("'")) return `${field}=='${value}'`;
    return null;
  }
  return null;
}

function isCompactFacetScalar(value: unknown): value is string | number | boolean {
  if (typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed.length > 28) return false;
    if (value.includes("\n") || value.includes("\r")) return false;
    if (URL_PREFIX_RE.test(trimmed) || ISO_DATE_PREFIX_RE.test(trimmed)) return false;
    return true;
  }
  return false;
}

/** Infer up to 3 low-cardinality scalar fields from loaded records for 1-click filtering. */
export function inferQuickFilterFacets(records: readonly InspectorRecordItem[]): QuickFilterFacet[] {
  if (records.length < 2) return [];
  const fieldCounts = new Map<string, { total: number; values: Map<string, QuickFilterChip> }>();
  let parsedCount = 0;

  for (const rec of records) {
    const parsed = parseJsonObjectSafe(rec.dataJson);
    if (!parsed) continue;
    parsedCount += 1;
    for (const [field, value] of Object.entries(parsed)) {
      if (SKIP_FACET_FIELDS.has(field) || !isFilterableFieldName(field)) continue;
      if (!isCompactFacetScalar(value)) continue;
      const expr = formatFieldFilter(field, value);
      if (!expr) continue;
      let entry = fieldCounts.get(field);
      if (!entry) {
        entry = { total: 0, values: new Map() };
        fieldCounts.set(field, entry);
      }
      entry.total += 1;
      const existing = entry.values.get(expr);
      if (existing) existing.count += 1;
      else entry.values.set(expr, { label: String(value), expr, count: 1 });
    }
  }

  if (parsedCount < 2) return [];
  const minCoverage = Math.max(2, Math.ceil(parsedCount * 0.4));
  const candidates: Array<{ field: string; total: number; preferred: boolean; chips: QuickFilterChip[] }> = [];

  for (const [field, stats] of fieldCounts.entries()) {
    const distinct = stats.values.size;
    if (stats.total < minCoverage || distinct < 2 || distinct > 5 || distinct >= stats.total) continue;
    const chips = [...stats.values.values()]
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
      .slice(0, 4);
    candidates.push({ field, total: stats.total, preferred: PREFERRED_FACET_FIELDS.has(field), chips });
  }

  candidates.sort((a, b) => {
    if (a.preferred !== b.preferred) return a.preferred ? -1 : 1;
    if (a.total !== b.total) return b.total - a.total;
    if (a.chips.length !== b.chips.length) return a.chips.length - b.chips.length;
    return a.field.localeCompare(b.field);
  });

  return candidates.slice(0, 3).map(({ field, chips }) => ({ field, chips }));
}

/** Whether `value` is a Flamingo marker object (`$ts`, `$asset`, `$siteRef`, `$ref`, `$user`, `$secret`, `$identity`). */
export function isFlamingoMarkerObject(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.$ts === "string" ||
    typeof obj.$asset === "string" ||
    typeof obj.$siteRef === "string" ||
    typeof obj.$ref === "string" ||
    typeof obj.$user === "string" ||
    typeof obj.$identity === "string" ||
    obj.$secret === true
  );
}

/** Extract the parent collection path from a document `$ref` path (e.g. `users/u1/posts/p1` -> `users/u1/posts`). */
export function extractRefCollection(refPath: string): string | null {
  const parts = refPath.split("/").filter(Boolean);
  if (parts.length < 2 || parts.length % 2 !== 0) return null;
  return parts.slice(0, -1).join("/");
}

export interface SanitizedDuplicateResult {
  data: Record<string, unknown>;
  clearedFields: string[];
}

function isSecretOrIdentityMarker(obj: Record<string, unknown>): boolean {
  return (
    obj.$secret === true ||
    typeof obj.$secret === "string" ||
    typeof obj.$identity === "string"
  );
}

/**
 * Recursively clone record data for duplication, replacing `$secret` and `$identity` markers
 * with `null` and returning their dot/bracket field paths so callers can inform the user.
 */
export function sanitizeRecordDataForDuplicate(
  data: Record<string, unknown>,
): SanitizedDuplicateResult {
  const clearedFields: string[] = [];

  const visit = (node: unknown, path: string): unknown => {
    if (Array.isArray(node)) {
      return node.map((item, idx) => visit(item, `${path}[${idx}]`));
    }
    if (!node || typeof node !== "object") {
      return node;
    }
    const obj = node as Record<string, unknown>;
    if (path && isSecretOrIdentityMarker(obj)) {
      clearedFields.push(path);
      return null;
    }
    const next: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(obj)) {
      const childPath = path ? `${path}.${key}` : key;
      next[key] = visit(val, childPath);
    }
    return next;
  };

  return {
    data: visit(data, "") as Record<string, unknown>,
    clearedFields,
  };
}
