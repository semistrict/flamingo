import {
  getFieldValue,
  normalizeComparable,
  validateQueryWhere,
  type LiveQueryEventType,
  type QueryWhere,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { RulesTimestamp } from "./rules/values.ts";
export { getDataFieldValue, getFieldValue, isSystemQueryField, normalizeComparable, sortRecords } from "@flamingo/protocol";

const ORDER_INSENSITIVE_OPS = new Set(["$and", "$or", "$in", "$nin", "$notIn", "$containsAny"]);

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
  validateQueryWhere(where);
  const prefix = recursive
    ? `tree:${collection}`
    : collectionGroup
      ? `cg:${collection}`
      : `col:${collection}`;
  return `${prefix}:${canonicalizeValue(where ?? {}, false)}`;
}

type ComparableMarkerKind = "$ts" | "$ref" | "$siteRef" | null;

function markerKind(v: unknown): ComparableMarkerKind {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const obj = v as Record<string, unknown>;
  if (typeof obj.$ts === "string" && obj.$ts.length > 0 && Object.keys(obj).length === 1) return "$ts";
  if (typeof obj.$ref === "string" && obj.$ref.length > 0) return "$ref";
  if (typeof obj.$siteRef === "string" && obj.$siteRef.length > 0) return "$siteRef";
  return null;
}

function deepEquals(a: unknown, b: unknown): boolean {
  const ka = markerKind(a);
  const kb = markerKind(b);
  if (ka !== kb) return false;
  if (ka === "$ts") {
    const sa = (a as { $ts: string }).$ts;
    const sb = (b as { $ts: string }).$ts;
    const ta = RulesTimestamp.fromIso(sa);
    const tb = RulesTimestamp.fromIso(sb);
    if (ta !== null && tb !== null) return ta.epochNanos === tb.epochNanos;
    return ta === null && tb === null && sa === sb;
  }
  if (ka === "$ref") {
    return (a as { $ref: string }).$ref === (b as { $ref: string }).$ref;
  }
  if (ka === "$siteRef") {
    return (a as { $siteRef: string }).$siteRef === (b as { $siteRef: string }).$siteRef;
  }
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false;
  }
  return canonicalizeValue(a) === canonicalizeValue(b);
}

/**
 * How `actual` compares with a range filter's bound (a number or a string), or `null` when it does
 * not: a range matches only values of its bound's type.
 */
function compareWithBound(actual: unknown, bound: unknown): number | null {
  const value = normalizeComparable(actual);
  if (typeof value === "number" && typeof bound === "number") return value - bound;
  if (typeof value === "string" && typeof bound === "string") return value === bound ? 0 : value < bound ? -1 : 1;
  return null;
}

/** Whether `actual` satisfies a range filter. */
function inRange(op: "$gt" | "$gte" | "$lt" | "$lte", actual: unknown, bound: unknown): boolean {
  const order = compareWithBound(actual, bound);
  if (order === null) return false;
  switch (op) {
    case "$gt":
      return order > 0;
    case "$gte":
      return order >= 0;
    case "$lt":
      return order < 0;
    case "$lte":
      return order <= 0;
  }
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
      case "$gte":
      case "$lt":
      case "$lte":
        if (!inRange(op, actual, expected)) return false;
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
    }
  }
  return true;
}

/** Evaluate a QueryWhere AST against a RecordEnvelope. */
export function matchesWhere(record: RecordEnvelope, where?: QueryWhere): boolean {
  validateQueryWhere(where);
  return where === undefined || matchesValidatedWhere(record, where);
}

function matchesValidatedWhere(record: RecordEnvelope, where: QueryWhere): boolean {
  for (const [key, val] of Object.entries(where)) {
    if (key === "$and") {
      if (!Array.isArray(val) || !val.every((clause) => matchesValidatedWhere(record, clause as QueryWhere))) {
        return false;
      }
      continue;
    }
    if (key === "$or") {
      if (!Array.isArray(val) || !val.some((clause) => matchesValidatedWhere(record, clause as QueryWhere))) {
        return false;
      }
      continue;
    }
    const actual = getFieldValue(record, key);
    if (!matchesCondition(actual, val)) return false;
  }
  return true;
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
