import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { text } from "node:stream/consumers";
import {
  FlamingoError,
  MAX_BATCH_OPS,
  MAX_QUERY_LIMIT,
  isReservedPath,
  parseCollectionPath,
  parseDocumentPath,
  parseJsonc,
  seedRecords,
  type BatchOperation,
  type CheckpointRecord,
  type QueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";
import type { FlamingoConnection } from "./connection.ts";

/** Read a JSON object from inline JSON, `@<file>`, or `-` (stdin). */
export async function readJsonInput(raw: string, label: string): Promise<unknown> {
  const source =
    raw === "-" ? await text(process.stdin) : raw.startsWith("@") ? await readFile(raw.slice(1), "utf8") : raw;
  try {
    return JSON.parse(source);
  } catch {
    throw new FlamingoError("INVALID_QUERY", `${label} must be valid JSON (or @<file>, or - for stdin).`);
  }
}

export async function readJsonObject(raw: string, label: string): Promise<Record<string, unknown>> {
  const value = await readJsonInput(raw, label);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new FlamingoError("INVALID_QUERY", `${label} must be a JSON object.`);
  }
  return value as Record<string, unknown>;
}

export interface ExportRecordsOptions {
  collection?: string;
  collectionGroup?: boolean;
  tree?: string;
  includeSystem?: boolean;
}

/**
 * Paginate through all matching records in a database, subtree, collection, or collection group.
 */
export async function exportRecords(
  connection: FlamingoConnection,
  siteId: string,
  options: ExportRecordsOptions = {},
): Promise<RecordEnvelope[]> {
  const useRecursive = options.tree !== undefined || (!options.collection && !options.collectionGroup);
  const collection = useRecursive
    ? (options.tree?.replace(/^\/+|\/+$/g, "") || "*")
    : options.collection!.replace(/^\/+|\/+$/g, "");
  const collectionGroup = Boolean(!useRecursive && options.collectionGroup);

  const records: RecordEnvelope[] = [];
  let cursor: string | null = null;
  do {
    const page: QueryResponse = await connection.call("records_query", {
      siteId,
      collection,
      collectionGroup,
      recursive: useRecursive,
      limit: MAX_QUERY_LIMIT,
      cursor,
    });
    for (const rec of page.records) {
      if (!options.includeSystem && isReservedPath(rec.collection)) continue;
      records.push(rec);
    }
    cursor = page.nextCursor;
  } while (cursor);

  return records;
}

export async function writeExportFile(
  records: readonly RecordEnvelope[],
  outFile: string | undefined,
  format: "ndjson" | "json",
): Promise<string> {
  const content =
    format === "json"
      ? `${JSON.stringify(records, null, 2)}\n`
      : records.map((r) => JSON.stringify(r)).join("\n") + (records.length > 0 ? "\n" : "");
  if (outFile && outFile !== "-") {
    await mkdir(dirname(outFile), { recursive: true });
    await writeFile(outFile, content, "utf8");
  }
  return content;
}

export interface ImportableRecord {
  collection: string;
  id?: string;
  data: Record<string, unknown>;
}

function normalizeImportEntry(raw: unknown, index: number): ImportableRecord {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new FlamingoError("INVALID_QUERY", `Import entry #${index + 1} must be a JSON object.`);
  }
  const obj = raw as Record<string, unknown>;
  const data = obj.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new FlamingoError("INVALID_QUERY", `Import entry #${index + 1} must have an object 'data' field.`);
  }

  // Accept `{ path: "tasks/t1", data }` (e.g. from `records export`) or `{ collection: "tasks", id?: "t1", data }`.
  if (typeof obj.path === "string" && obj.path.trim()) {
    const parsed = parseDocumentPath(obj.path);
    return { collection: parsed.collectionPath, id: parsed.id, data: data as Record<string, unknown> };
  }
  if (typeof obj.collection === "string" && obj.collection.trim()) {
    const collection = parseCollectionPath(obj.collection).collectionPath;
    const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : undefined;
    if (id) parseDocumentPath(`${collection}/${id}`);
    return { collection, ...(id ? { id } : {}), data: data as Record<string, unknown> };
  }
  throw new FlamingoError(
    "INVALID_QUERY",
    `Import entry #${index + 1} needs either 'path' (e.g. "tasks/t1") or 'collection' (e.g. "tasks").`,
  );
}

/**
 * Parse import text in any of three formats:
 * 1. JSON array of records (`[...]`)
 * 2. A seed file (`{ tasks: { t1: { ... } } }`, comments allowed)
 * 3. NDJSON (one JSON object per non-empty line, as emitted by `flamingo records export`)
 */
export function parseImportPayload(source: string): ImportableRecord[] {
  const trimmed = source.trim();
  if (!trimmed) return [];

  const whole = parseWhole(trimmed);
  if (Array.isArray(whole)) return whole.map((entry, i) => normalizeImportEntry(entry, i));
  if (whole && typeof whole === "object") {
    // One line of NDJSON is an object too, but a record's path is a string and a seed's collection is not.
    const { path, collection } = whole as Record<string, unknown>;
    const isRecord = typeof path === "string" || typeof collection === "string";
    return isRecord ? [normalizeImportEntry(whole, 0)] : seedRecords(whole, "import").map((entry, i) => normalizeImportEntry(entry, i));
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.map((line, i) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new FlamingoError("INVALID_QUERY", `Invalid JSON on line ${i + 1} of import input.`);
    }
    return normalizeImportEntry(parsed, i);
  });
}

/** What the whole text is as one JSON value (with comments, as in `seed.jsonc`); undefined for several lines of them. */
function parseWhole(source: string): unknown {
  try {
    return parseJsonc(source);
  } catch {
    return undefined;
  }
}

export interface ImportRecordsOptions {
  mode?: "create" | "upsert";
  checkpoint?: boolean;
  dryRun?: boolean;
}

export interface ImportRecordsResult {
  total: number;
  created: number;
  updated: number;
  batches: number;
  checkpointId?: string;
  dryRun?: boolean;
}

/** Import records in atomic batches of up to 100 operations. */
export async function importRecords(
  connection: FlamingoConnection,
  siteId: string,
  entries: readonly ImportableRecord[],
  options: ImportRecordsOptions = {},
): Promise<ImportRecordsResult> {
  const mode = options.mode ?? "create";

  const existingPaths = new Set<string>();
  if (mode === "upsert") {
    const withIds = entries.filter((e) => e.id !== undefined);
    for (const collection of new Set(withIds.map((entry) => entry.collection))) {
      const existing = await exportRecords(connection, siteId, { collection, includeSystem: true });
      for (const rec of existing) existingPaths.add(rec.path);
    }
  }

  const operations: BatchOperation[] = [];
  let created = 0;
  let updated = 0;

  for (const entry of entries) {
    const fullPath = entry.id ? `${entry.collection}/${entry.id}` : undefined;
    if (mode === "upsert" && fullPath && existingPaths.has(fullPath)) {
      operations.push({ op: "update", path: fullPath, data: entry.data });
      updated++;
    } else {
      operations.push({
        op: "create",
        collection: entry.collection,
        ...(entry.id ? { id: entry.id } : {}),
        data: entry.data,
      });
      created++;
    }
  }

  const batches = Math.ceil(operations.length / MAX_BATCH_OPS);
  if (options.dryRun) {
    return { total: entries.length, created, updated, batches, dryRun: true };
  }

  const checkpoint =
    options.checkpoint && operations.length > 0
      ? ((await connection.call("site_manage", {
          action: "checkpoint",
          siteId,
          label: "pre-records-import",
        })) as CheckpointRecord)
      : undefined;

  for (let i = 0; i < operations.length; i += MAX_BATCH_OPS) {
    await connection.call("records_mutate", {
      siteId,
      operations: operations.slice(i, i + MAX_BATCH_OPS),
    });
  }

  return {
    total: entries.length,
    created,
    updated,
    batches,
    ...(checkpoint ? { checkpointId: checkpoint.checkpointId } : {}),
  };
}
