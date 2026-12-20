import {
  validateQueryLimit,
  type AuthContext,
  type QueryExplain,
  type QueryResponse,
} from "@flamingo/protocol";
import type { DatabaseDO } from "../dos/database-do.ts";
import { toInspectorRecordItem, type InspectorRecordItem } from "../lib/inspector-records.ts";

/** How many records of a collection the inspector lists per page by default. */
export const INSPECTOR_PAGE_SIZE = 100;

export interface InspectorQueryExplain {
  mode: "indexed" | "scan";
  indexUsed: string;
  rowsScanned: number;
  scanLimit?: number;
}

/** A page of a collection's records; `nextCursor` is non-null when more records exist beyond it. */
export interface InspectorRecordsPage {
  records: InspectorRecordItem[];
  truncated: boolean;
  nextCursor: string | null;
  explain: InspectorQueryExplain | null;
}

export interface InspectorQueryOptions {
  cursor?: string | null;
  search?: string | null;
  limit?: number;
}

export const EMPTY_RECORDS_PAGE: InspectorRecordsPage = {
  records: [],
  truncated: false,
  nextCursor: null,
  explain: null,
};

function classifyExplainMode(indexUsed: string): "indexed" | "scan" {
  if (indexUsed === "collection_scan" || indexUsed.startsWith("subtree_scan")) {
    return "scan";
  }
  return "indexed";
}

function toInspectorExplain(explain: QueryExplain | undefined): InspectorQueryExplain | null {
  if (!explain) return null;
  return {
    mode: classifyExplainMode(explain.indexUsed),
    indexUsed: explain.indexUsed,
    rowsScanned: explain.rowsScanned,
    scanLimit: explain.scanLimit,
  };
}

function parseFieldEqualitySearch(raw: string): { field: string; value: unknown } | null {
  const match = /^([a-zA-Z_][a-zA-Z0-9_.]*)\s*==\s*(.+)$/.exec(raw);
  if (!match) return null;
  const field = match[1]!;
  const rawValue = match[2]!.trim();
  if (!rawValue) return null;
  if (
    (rawValue.startsWith('"') && rawValue.endsWith('"')) ||
    (rawValue.startsWith("'") && rawValue.endsWith("'"))
  ) {
    return { field, value: rawValue.slice(1, -1) };
  }
  if (rawValue === "true") return { field, value: true };
  if (rawValue === "false") return { field, value: false };
  if (rawValue === "null") return { field, value: null };
  if (/^-?\d+(?:\.\d+)?$/.test(rawValue)) {
    const num = Number(rawValue);
    if (Number.isFinite(num)) return { field, value: num };
  }
  return { field, value: rawValue };
}

export function toInspectorPage(res: QueryResponse): InspectorRecordsPage {
  return {
    records: res.records.map(toInspectorRecordItem),
    truncated: res.nextCursor !== null,
    nextCursor: res.nextCursor,
    explain: toInspectorExplain(res.explain),
  };
}

/**
 * Query a page of authorized records for the Inspector in a SINGLE `DatabaseDO` RPC:
 * - Unfiltered browsing and `field==value` equality search use `queryRecords` (using declared indexes).
 * - Free-text substring search uses `searchRecords` inside the Durable Object (no Worker→DO waterfall).
 */
export async function queryInspectorRecordsPage(
  auth: AuthContext,
  dbStub: DurableObjectStub<DatabaseDO>,
  collection: string,
  opts?: InspectorQueryOptions,
): Promise<InspectorRecordsPage> {
  const limit = validateQueryLimit(opts?.limit, INSPECTOR_PAGE_SIZE);
  const cursor = opts?.cursor?.trim() || null;
  const rawSearch = opts?.search?.trim() ?? "";

  if (!rawSearch) {
    const res = (await dbStub.queryRecords(auth, {
      collection,
      collectionGroup: false,
      recursive: false,
      limit,
      ...(cursor ? { cursor } : {}),
      explain: true,
    })) as unknown as QueryResponse;
    return toInspectorPage(res);
  }

  const equality = parseFieldEqualitySearch(rawSearch);
  if (equality) {
    const res = (await dbStub.queryRecords(auth, {
      collection,
      collectionGroup: false,
      recursive: false,
      where: { [equality.field]: { $eq: equality.value } },
      limit,
      ...(cursor ? { cursor } : {}),
      explain: true,
    })) as unknown as QueryResponse;
    return toInspectorPage(res);
  }

  const res = (await dbStub.searchRecords(auth, {
    collection,
    query: rawSearch,
    limit,
    ...(cursor ? { cursor } : {}),
    explain: true,
  })) as unknown as QueryResponse;
  return toInspectorPage(res);
}
