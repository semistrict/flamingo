import type { OrderByClause, QueryRequest, RecordEnvelope } from "./types.ts";

const SYSTEM_FIELDS = new Set(["id", "path", "collection", "version", "createdAt", "updatedAt", "ownerId", "sessionId"]);

/** Query field names that address record metadata rather than `data` (and so are not in data indexes). */
export function isSystemQueryField(fieldPath: string): boolean {
  return SYSTEM_FIELDS.has(fieldPath);
}

export function getFieldValue(record: RecordEnvelope<object>, fieldPath: string): unknown {
  if (SYSTEM_FIELDS.has(fieldPath)) {
    return (record as unknown as Record<string, unknown>)[fieldPath];
  }
  return getDataFieldValue(record.data, fieldPath);
}

/** The value at a dotted path through nested maps of document data (never through arrays). */
export function getDataFieldValue(data: object, fieldPath: string): unknown {
  let current: unknown = data;
  for (const part of fieldPath.split(".")) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/**
 * The value equality and ordering compare: timestamps as epoch milliseconds (or their text when
 * unparseable), `$ref` / `$siteRef` markers as their target.
 */
export function normalizeComparable(v: unknown): unknown {
  if (v !== null && typeof v === "object" && !Array.isArray(v)) {
    const obj = v as Record<string, unknown>;
    if (typeof obj.$ts === "string" && obj.$ts.length > 0) {
      const ms = Date.parse(obj.$ts);
      return Number.isFinite(ms) ? ms : obj.$ts;
    }
    if (typeof obj.$ref === "string" && obj.$ref.length > 0) return obj.$ref;
    if (typeof obj.$siteRef === "string" && obj.$siteRef.length > 0) return obj.$siteRef;
  }
  return v;
}

/** A field as queries order by it: `null` when missing. */
export type OrderValue = string | number | boolean | null;
export type QueryKey = { values: OrderValue[]; path: string };
// A null field denotes the implicit relevance score, distinct from a data field named "score".
export type QueryOrder = { field: string | null; dir: "asc" | "desc" }[];

export function queryOrder(req: Pick<QueryRequest, "orderBy" | "search" | "vector">): QueryOrder {
  if (req.orderBy?.length) return req.orderBy.map(({ field, dir }) => ({ field, dir }));
  return req.search || req.vector
    ? [{ field: null, dir: "desc" }]
    : [{ field: "createdAt", dir: "asc" }];
}

/** The value a field sorts by. */
export function orderValue(raw: unknown): OrderValue {
  const value = normalizeComparable(raw);
  if (value == null) return null;
  return typeof value === "number" || typeof value === "boolean" ? value : String(value);
}

function compareKeys(a: QueryKey, b: QueryKey, order: QueryOrder): number {
  for (let i = 0; i < order.length; i++) {
    const left = a.values[i] ?? null;
    const right = b.values[i] ?? null;
    if (left === right) continue;
    // A total order even for mixed field types, with missing/null first in ascending order.
    const less = left === null || (right !== null &&
      (typeof left === typeof right ? left < right : typeof left < typeof right));
    const cmp = less ? -1 : 1;
    return order[i]!.dir === "desc" ? -cmp : cmp;
  }
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

/** Compute each key once, using the same ordering for cursor boundaries and returned rows. */
export function orderedRecords<T extends RecordEnvelope<object>>(
  records: Iterable<T>,
  order: QueryOrder,
  boundary?: QueryKey | null,
) {
  return Array.from(records, (record) => ({
    record,
    key: {
      path: record.path,
      values: order.map(({ field }) => orderValue(field === null ? record.score : getFieldValue(record, field))),
    },
  })).filter(({ key }) => !boundary || compareKeys(key, boundary, order) > 0)
    .sort((a, b) => compareKeys(a.key, b.key, order));
}

export function sortRecords<T extends RecordEnvelope<object>>(records: Iterable<T>, orderBy?: OrderByClause[]): T[] {
  return orderedRecords(records, queryOrder({ orderBy })).map(({ record }) => record);
}
