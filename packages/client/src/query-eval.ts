import {
  DEFAULT_LIVE_QUERY_LIMIT,
  DEFAULT_QUERY_LIMIT,
  validateQueryLimit,
  validateQueryWhere,
  type OrderByClause,
  type QueryWhere,
  type RecordEnvelope,
} from "@flamingo/protocol";

/** Check caller input before looking up shared state or contacting the transport. */
export function validateQueryOptions(
  options: { where?: QueryWhere; limit?: number },
  defaultLimit = DEFAULT_QUERY_LIMIT,
): number {
  const limit = validateQueryLimit(options.limit, defaultLimit);
  validateQueryWhere(options.where);
  return limit;
}

const ORDER_INSENSITIVE_OPS = new Set(["$and", "$or", "$in", "$nin", "$notIn", "$containsAny"]);
const SYSTEM_FIELDS = new Set([
  "id",
  "path",
  "collection",
  "version",
  "createdAt",
  "updatedAt",
  "ownerId",
  "sessionId",
]);

/** Canonical JSON serialization (sorts object keys and order-insensitive operator arrays). */
export function canonicalizeValue(value: unknown, orderInsensitive = false): string {
  if (Array.isArray(value)) {
    const items = value.map((item) => canonicalizeValue(item, false));
    if (orderInsensitive) items.sort();
    return `[${items.join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeValue(obj[k], ORDER_INSENSITIVE_OPS.has(k))}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Deterministic query key for deduplicating LiveQuery instances and persisting snapshots. */
export function canonicalizeQueryKey(params: {
  collection: string;
  collectionGroup: boolean;
  recursive: boolean;
  where?: QueryWhere;
  orderBy?: OrderByClause[];
  limit?: number;
}): string {
  const mode = params.recursive ? "tree" : params.collectionGroup ? "cg" : "col";
  return `${mode}:${params.collection}:${canonicalizeValue({
    where: params.where ?? {},
    orderBy: params.orderBy ?? [],
    limit: params.limit ?? DEFAULT_LIVE_QUERY_LIMIT,
  })}`;
}

/** Last segment of a collection path (the collection name matched by collectionGroup). */
export function collectionNameOf(collectionPath: string): string {
  const parts = collectionPath.split("/");
  return parts[parts.length - 1] ?? collectionPath;
}

/** Parent collection path of a document path (`"a/b/c/d"` -> `"a/b/c"`). */
export function collectionPathOf(docPath: string): string {
  const idx = docPath.lastIndexOf("/");
  return idx > 0 ? docPath.slice(0, idx) : "";
}

/** Document ID of a document path (`"a/b/c/d"` -> `"d"`). */
export function docIdOf(docPath: string): string {
  const idx = docPath.lastIndexOf("/");
  return idx >= 0 ? docPath.slice(idx + 1) : docPath;
}

/** Check whether a document path belongs to a query's collection / collectionGroup / recursive tree scope. */
export function matchesQueryScope(
  scope: { collection: string; collectionGroup: boolean; recursive: boolean },
  docPath: string,
  docCollection?: string,
): boolean {
  const cleanDoc = docPath.replace(/^\/+|\/+$/g, "");
  if (scope.recursive) {
    const prefix = scope.collection.replace(/^\/+|\/+$/g, "");
    if (!prefix || prefix === "*") return true;
    return cleanDoc === prefix || cleanDoc.startsWith(`${prefix}/`);
  }
  const colPath = (docCollection ?? collectionPathOf(cleanDoc)).replace(/^\/+|\/+$/g, "");
  if (scope.collectionGroup) {
    return collectionNameOf(colPath) === scope.collection;
  }
  return colPath === scope.collection;
}

function getRecordField(record: RecordEnvelope, fieldPath: string): unknown {
  if (SYSTEM_FIELDS.has(fieldPath)) {
    return (record as unknown as Record<string, unknown>)[fieldPath];
  }
  const parts = fieldPath.split(".");
  let current: unknown = record.data;
  for (const part of parts) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function normalizeComparable(v: unknown): unknown {
  if (v !== null && typeof v === "object" && !Array.isArray(v)) {
    const obj = v as Record<string, unknown>;
    if (typeof obj.$ts === "string") {
      const ms = Date.parse(obj.$ts);
      return Number.isFinite(ms) ? ms : obj.$ts;
    }
    if (typeof obj.$ref === "string") return obj.$ref;
    if (typeof obj.$dbRef === "string") return obj.$dbRef;
  }
  return v;
}

function deepEquals(a: unknown, b: unknown): boolean {
  const na = normalizeComparable(a);
  const nb = normalizeComparable(b);
  if (na === nb) return true;
  if (typeof na !== "object" || typeof nb !== "object" || na === null || nb === null) {
    return false;
  }
  return canonicalizeValue(na) === canonicalizeValue(nb);
}

function compareValues(a: unknown, b: unknown): number {
  const na = normalizeComparable(a);
  const nb = normalizeComparable(b);
  if (na === nb) return 0;
  if (na === undefined || na === null) return -1;
  if (nb === undefined || nb === null) return 1;
  if (typeof na === "number" && typeof nb === "number") return na - nb;
  if (typeof na === "string" && typeof nb === "string") return na < nb ? -1 : 1;
  if (typeof na === "boolean" && typeof nb === "boolean") return na === nb ? 0 : na ? 1 : -1;
  const sa = String(na);
  const sb = String(nb);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function isOperatorObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const keys = Object.keys(v as Record<string, unknown>);
  return keys.length > 0 && keys.every((k) => k.startsWith("$"));
}

function matchesCondition(actual: unknown, condition: unknown): boolean {
  if (!isOperatorObject(condition)) {
    return deepEquals(actual, condition);
  }
  for (const [op, expected] of Object.entries(condition)) {
    switch (op) {
      case "$eq":
        if (!deepEquals(actual, expected)) return false;
        break;
      case "$ne":
        if (deepEquals(actual, expected)) return false;
        break;
      case "$gt":
        if (actual === undefined || actual === null || compareValues(actual, expected) <= 0) return false;
        break;
      case "$gte":
        if (actual === undefined || actual === null || compareValues(actual, expected) < 0) return false;
        break;
      case "$lt":
        if (actual === undefined || actual === null || compareValues(actual, expected) >= 0) return false;
        break;
      case "$lte":
        if (actual === undefined || actual === null || compareValues(actual, expected) > 0) return false;
        break;
      case "$in":
        if (!Array.isArray(expected) || !expected.some((item) => deepEquals(actual, item))) return false;
        break;
      case "$notIn":
      case "$nin":
        if (!Array.isArray(expected) || expected.some((item) => deepEquals(actual, item))) return false;
        break;
      case "$contains":
        if (!Array.isArray(actual) || !actual.some((item) => deepEquals(item, expected))) return false;
        break;
      case "$containsAny":
        if (
          !Array.isArray(actual) ||
          !Array.isArray(expected) ||
          !expected.some((needle) => actual.some((item) => deepEquals(item, needle)))
        ) {
          return false;
        }
        break;
      case "$exists":
        if (Boolean(expected) !== (actual !== undefined)) return false;
        break;
      case "$startsWith":
        if (typeof actual !== "string" || typeof expected !== "string" || !actual.startsWith(expected)) {
          return false;
        }
        break;
      default:
        return false;
    }
  }
  return true;
}

/** Client-side `where` matcher mirroring `@flamingo/core`'s `matchesWhere`. */
export function matchesWhere(record: RecordEnvelope, where?: QueryWhere): boolean {
  if (!where) return true;
  for (const [key, val] of Object.entries(where)) {
    if (key === "$and") {
      if (!Array.isArray(val) || !val.every((clause) => matchesWhere(record, clause as QueryWhere))) {
        return false;
      }
      continue;
    }
    if (key === "$or") {
      if (!Array.isArray(val) || !val.some((clause) => matchesWhere(record, clause as QueryWhere))) {
        return false;
      }
      continue;
    }
    const actual = getRecordField(record, key);
    if (!matchesCondition(actual, val)) return false;
  }
  return true;
}

export function sortLiveRecords<TData extends Record<string, unknown>>(
  records: Iterable<RecordEnvelope<TData>>,
  orderBy?: OrderByClause[],
): RecordEnvelope<TData>[] {
  const clauses: OrderByClause[] =
    orderBy && orderBy.length > 0 ? orderBy : [{ field: "createdAt", dir: "asc" }];
  return [...records].sort((a, b) => {
    for (const clause of clauses) {
      const cmp = compareValues(getRecordField(a, clause.field), getRecordField(b, clause.field));
      if (cmp !== 0) return clause.dir === "desc" ? -cmp : cmp;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function applyAtomicValue(current: unknown, value: unknown, nowIso: string): { unset?: true; value?: unknown } {
  if (!isPlainObject(value)) return { value };
  const keys = Object.keys(value);
  if (keys.length === 1) {
    const op = keys[0]!;
    if (op === "$inc" && typeof value.$inc === "number") {
      return { value: (typeof current === "number" ? current : 0) + value.$inc };
    }
    if (op === "$unset" && value.$unset === true) {
      return { unset: true };
    }
    if (op === "$serverTimestamp" && value.$serverTimestamp === true) {
      return { value: { $ts: nowIso } };
    }
    if (op === "$addUnique" && Array.isArray(value.$addUnique)) {
      const base = Array.isArray(current) ? [...current] : [];
      for (const item of value.$addUnique) {
        if (!base.some((existing) => deepEquals(existing, item))) base.push(item);
      }
      return { value: base };
    }
    if (op === "$remove" && Array.isArray(value.$remove)) {
      const needles = value.$remove;
      const base = Array.isArray(current) ? current : [];
      return { value: base.filter((existing) => !needles.some((needle) => deepEquals(existing, needle))) };
    }
  }
  return { value };
}

/** Apply a Flamingo create/update payload (including atomic operators) locally for optimistic display. */
export function applyOptimisticData(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
  nowIso: string,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...base };
  for (const [key, raw] of Object.entries(patch)) {
    const applied = applyAtomicValue(next[key], raw, nowIso);
    if (applied.unset) {
      delete next[key];
    } else {
      next[key] = applied.value;
    }
  }
  return next;
}
