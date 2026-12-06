import {
  FlamingoError,
  type LiveQueryEventType,
  type OrderByClause,
  type QueryWhere,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { isDbRefMarker, isRefMarker, isTimestampMarker } from "./markers.ts";

const ORDER_INSENSITIVE_OPS = new Set(["$and", "$or", "$in", "$nin", "$containsAny"]);

/**
 * Canonically serialize a query `where` clause
 * so semantically equivalent filters hash identically regardless of key or set-element order.
 */
export function canonicalizeValue(value: unknown, orderInsensitive = false): string {
  if (Array.isArray(value)) {
    const items = value.map((item) => canonicalizeValue(item, false));
    if (orderInsensitive) {
      items.sort();
    }
    return `[${items.join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const parts = keys.map(
      (k) => `${JSON.stringify(k)}:${canonicalizeValue(obj[k], ORDER_INSENSITIVE_OPS.has(k))}`,
    );
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(value);
}

export function matchesSubtreePrefix(prefix: string, docPath: string): boolean {
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, "");
  if (!cleanPrefix || cleanPrefix === "*") return true;
  const cleanDoc = docPath.replace(/^\/+|\/+$/g, "");
  return cleanDoc === cleanPrefix || cleanDoc.startsWith(`${cleanPrefix}/`);
}

export function computeQueryHash(
  collection: string,
  collectionGroup: boolean,
  where?: QueryWhere,
  recursive = false,
): string {
  const prefix = recursive
    ? `tree:${collection}`
    : collectionGroup
      ? `cg:${collection}`
      : `col:${collection}`;
  return `${prefix}:${canonicalizeValue(where ?? {}, false)}`;
}

const SYSTEM_FIELDS = new Set(["id", "path", "collection", "version", "createdAt", "updatedAt", "ownerId", "sessionId"]);

/** Query field names that address record metadata rather than `data` (and so are not in data indexes). */
export function isSystemQueryField(fieldPath: string): boolean {
  return SYSTEM_FIELDS.has(fieldPath);
}

export function getFieldValue(record: RecordEnvelope, fieldPath: string): unknown {
  if (SYSTEM_FIELDS.has(fieldPath)) {
    return (record as unknown as Record<string, unknown>)[fieldPath];
  }
  return getDataFieldValue(record.data, fieldPath);
}

/** The value at a dotted path through nested maps of document data (never through arrays). */
export function getDataFieldValue(data: Record<string, unknown>, fieldPath: string): unknown {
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
 * unparseable), `$ref` / `$dbRef` markers as their target.
 */
export function normalizeComparable(v: unknown): unknown {
  if (isTimestampMarker(v)) {
    const ms = Date.parse(v.$ts);
    return Number.isFinite(ms) ? ms : v.$ts;
  }
  if (isRefMarker(v)) {
    return v.$ref;
  }
  if (isDbRefMarker(v)) {
    return v.$dbRef;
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

function compareScalars(a: unknown, b: unknown): number {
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

const KNOWN_OPERATORS = new Set([
  "$eq",
  "$ne",
  "$gt",
  "$gte",
  "$lt",
  "$lte",
  "$in",
  "$nin",
  "$contains",
  "$containsAny",
  "$exists",
  "$startsWith",
]);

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
    if (!KNOWN_OPERATORS.has(op)) {
      throw new FlamingoError("INVALID_QUERY", `Unsupported query operator '${op}'.`);
    }
    switch (op) {
      case "$eq":
        if (!deepEquals(actual, expected)) return false;
        break;
      case "$ne":
        if (deepEquals(actual, expected)) return false;
        break;
      case "$gt":
        if (actual === undefined || actual === null || compareScalars(actual, expected) <= 0) return false;
        break;
      case "$gte":
        if (actual === undefined || actual === null || compareScalars(actual, expected) < 0) return false;
        break;
      case "$lt":
        if (actual === undefined || actual === null || compareScalars(actual, expected) >= 0) return false;
        break;
      case "$lte":
        if (actual === undefined || actual === null || compareScalars(actual, expected) > 0) return false;
        break;
      case "$in":
        if (!Array.isArray(expected) || !expected.some((item) => deepEquals(actual, item))) return false;
        break;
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
    }
  }
  return true;
}

/** Evaluate a QueryWhere AST against a RecordEnvelope. */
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
    const actual = getFieldValue(record, key);
    if (!matchesCondition(actual, val)) return false;
  }
  return true;
}

export function sortRecords(records: RecordEnvelope[], orderBy?: OrderByClause[]): RecordEnvelope[] {
  const clauses: OrderByClause[] =
    orderBy && orderBy.length > 0 ? orderBy : [{ field: "createdAt", dir: "asc" }];
  return [...records].sort((a, b) => {
    for (const clause of clauses) {
      const cmp = compareScalars(getFieldValue(a, clause.field), getFieldValue(b, clause.field));
      if (cmp !== 0) {
        return clause.dir === "desc" ? -cmp : cmp;
      }
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/**
 * 5-event LiveQuery classification from (before, after) snapshots.
 */
export function classifyLiveEvent(
  before: RecordEnvelope | null,
  after: RecordEnvelope | null,
  where?: QueryWhere,
): LiveQueryEventType | null {
  return classifyMembershipChange(
    before,
    after,
    before !== null && matchesWhere(before, where),
    after !== null && matchesWhere(after, where),
  );
}

/**
 * Classify a write for one listener from whether the document was (`inBefore`) and is
 * (`inAfter`) part of that listener's result set — i.e. matches its filter and is readable.
 */
export function classifyMembershipChange(
  before: RecordEnvelope | null,
  after: RecordEnvelope | null,
  inBefore: boolean,
  inAfter: boolean,
): LiveQueryEventType | null {
  if (!inBefore && inAfter) return before ? "enter" : "create";
  if (inBefore && !inAfter) return after ? "leave" : "delete";
  if (inBefore && inAfter) return "update";
  return null;
}

export function selectRecordFields(
  record: RecordEnvelope,
  select?: string[],
): RecordEnvelope {
  if (!select || select.length === 0) return record;
  const allow = new Set(select);
  const nextData: Record<string, unknown> = {};
  for (const key of Object.keys(record.data)) {
    if (allow.has(key)) {
      nextData[key] = record.data[key];
    }
  }
  return { ...record, data: nextData };
}
