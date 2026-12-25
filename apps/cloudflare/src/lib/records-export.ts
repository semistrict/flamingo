import { isSecretMarker, type RecordEnvelope } from "@flamingo/protocol";

export type ExportableRecord =
  | Pick<RecordEnvelope, "id" | "path" | "version" | "createdAt" | "updatedAt" | "data">
  | (Pick<RecordEnvelope, "id" | "path" | "version" | "createdAt" | "updatedAt"> & {
      dataJson: string;
      data?: undefined;
    });

const RESERVED_CSV_METADATA_HEADERS = new Set(["id", "version", "createdAt", "updatedAt"]);
const FORMULA_PREFIX_RE = /^(?:[\s\u00a0\u3000]*[=+\-@]|[\t\r])/;
const CSV_NEEDS_QUOTES_RE = /[",\n\r]/;

function extractRecordData(record: ExportableRecord): Record<string, unknown> {
  if ("data" in record && record.data !== undefined) {
    return record.data && typeof record.data === "object" && !Array.isArray(record.data)
      ? record.data
      : {};
  }
  try {
    const parsed: unknown = JSON.parse(record.dataJson);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Recursively clone a value for export, replacing Flamingo `$secret` marker
 * objects (`isSecretMarker`, fail-closed for any object containing `$secret`) with `"[REDACTED]"`.
 */
export function sanitizeValueForExport(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValueForExport(item));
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
    cloned[key] = sanitizeValueForExport(val);
  }
  return cloned;
}

/** The `details` of a log or audit entry, with every `$secret` marker replaced. */
export function sanitizeDetailsForExport(details: Record<string, unknown>): Record<string, unknown> {
  if (!details || typeof details !== "object" || Array.isArray(details)) return {};
  if (isSecretMarker(details)) return { redacted: "[REDACTED]" };
  return sanitizeValueForExport(details) as Record<string, unknown>;
}

/**
 * Format a single value as an RFC-4180 CSV cell with spreadsheet formula-injection neutralization.
 */
export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return "";

  let str = typeof value === "object" ? (JSON.stringify(value) ?? "") : String(value);

  // Preserve numeric cells (e.g. -42, -3.14) while neutralizing formula-like strings.
  if (typeof value !== "number" && FORMULA_PREFIX_RE.test(str)) {
    str = `'${str}`;
  }

  if (CSV_NEEDS_QUOTES_RE.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Serialize records to RFC-4180 CSV (`\r\n` line endings) with redacted secrets,
 * deterministic column ordering (`id`, sorted data fields, `version`, `createdAt`, `updatedAt`),
 * and `data.<key>` disambiguation when a data field collides with a reserved metadata header.
 */
export function serializeRecordsToCsv(records: readonly ExportableRecord[]): string {
  if (records.length === 0) return "";

  const sanitizedRows = records.map((record) => {
    const sanitized = sanitizeValueForExport(extractRecordData(record));
    const data =
      sanitized && typeof sanitized === "object" && !Array.isArray(sanitized)
        ? (sanitized as Record<string, unknown>)
        : {};
    return { record, data };
  });

  const dataKeySet = new Set<string>();
  for (const { data } of sanitizedRows) {
    for (const key of Object.keys(data)) {
      dataKeySet.add(key);
    }
  }
  const dataKeys = [...dataKeySet].sort();

  const usedHeaders = new Set<string>(RESERVED_CSV_METADATA_HEADERS);
  const dataHeaders = dataKeys.map((key) => {
    let header = key;
    while (usedHeaders.has(header)) {
      header = `data.${header}`;
    }
    usedHeaders.add(header);
    return header;
  });

  const headers = ["id", ...dataHeaders, "version", "createdAt", "updatedAt"];

  const lines: string[] = [headers.map((header) => escapeCsvCell(header)).join(",")];
  for (const { record, data } of sanitizedRows) {
    const cells = [
      escapeCsvCell(record.id),
      ...dataKeys.map((key) => escapeCsvCell(data[key])),
      escapeCsvCell(record.version),
      escapeCsvCell(record.createdAt),
      escapeCsvCell(record.updatedAt),
    ];
    lines.push(cells.join(","));
  }

  return lines.join("\r\n");
}

/**
 * Serialize records to pretty-printed JSON with `$secret` markers redacted.
 */
export function serializeRecordsToJson(records: readonly ExportableRecord[]): string {
  const items = records.map((record) => ({
    id: record.id,
    path: record.path,
    version: record.version,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    data: sanitizeValueForExport(extractRecordData(record)),
  }));
  return JSON.stringify(items, null, 2);
}

/**
 * Build a filesystem-safe export filename from a collection path and extension.
 */
export function buildExportFilename(collection: string, ext: "csv" | "json"): string {
  const sanitized = collection.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return `${sanitized || "records"}.${ext}`;
}
