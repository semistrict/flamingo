import {
  CompositeIndexSpecSchema,
  getFieldValue,
  matchPathTemplate,
  MAX_INDEX_FIELDS,
  orderValue,
  parseCollectionPath,
  validateCollectionName,
  type CompositeIndexSpec,
  type OrderValue,
  type QueryKey,
  type QueryOrder,
  type QueryWhere,
  type RecordEnvelope,
  type RulesDiagnostic,
  type SiteRulesBundle,
} from "@flamingo/protocol";
import { conjunctiveConditions, conjunctiveEqualities, dataFieldProblem, suggestedMatchFor, type QueryScope } from "./indexing.ts";
import { isSystemQueryField } from "./query.ts";

/**
 * Ordered indexes (`indexes` in flamingo.jsonc). Each holds one entry per document of its
 * collection, whatever fields the document has, under a key that sorts bytewise as query results
 * sort. A query whose equality filters pin the index's leading fields, and whose order is its
 * remaining ones, therefore reads its results in order and stops at its limit, however many
 * documents the collection holds.
 *
 * Stopping early is sound because Security Rules prove a query allowed from its filters before
 * any document is read; the documents it does read are still each checked.
 */

/** Bump when keys change shape: databases with older entries rebuild them before using them. */
export const ORDERED_INDEX_FORMAT_VERSION = 1;

/* ------------------------------ Keys ------------------------------ */

/** Type tags, in the order `orderedRecords` sorts types: missing and null first, then by type name. */
const TAG = { null: 1, boolean: 2, number: 3, string: 4 } as const;

function tagOf(value: OrderValue): number {
  return value === null ? TAG.null : TAG[typeof value as "boolean" | "number" | "string"];
}

/** A double whose bytes sort as the number does. */
function numberBytes(value: number): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setFloat64(0, value === 0 ? 0 : value); // -0 equals 0
  if (bytes[0]! & 0x80) for (let i = 0; i < 8; i++) bytes[i]! ^= 0xff;
  else bytes[0]! |= 0x80;
  return bytes;
}

/**
 * Each UTF-16 code unit in the UTF-8 form of that code point, since strings compare by code unit
 * (UTF-8 itself would sort U+1F600 after U+FF5E). Ends with 00 00, below any continuation: a NUL
 * is written 00 FF.
 */
function stringBytes(value: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit === 0) out.push(0x00, 0xff);
    else if (unit < 0x80) out.push(unit);
    else if (unit < 0x800) out.push(0xc0 | (unit >> 6), 0x80 | (unit & 0x3f));
    else out.push(0xe0 | (unit >> 12), 0x80 | ((unit >> 6) & 0x3f), 0x80 | (unit & 0x3f));
  }
  out.push(0x00, 0x00);
  return out;
}

type Direction = "asc" | "desc";

const directed = (bytes: Iterable<number>, dir: Direction): Uint8Array =>
  Uint8Array.from(bytes, dir === "desc" ? (byte) => byte ^ 0xff : (byte) => byte);

/** One field of a key. No value's bytes begin another's, so keys compare field by field. */
function fieldBytes(value: OrderValue, dir: Direction): Uint8Array {
  const body = typeof value === "string" ? stringBytes(value) : typeof value === "number" ? numberBytes(value) : value === null ? [] : [value ? 1 : 0];
  return directed([tagOf(value), ...body], dir);
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** The first key after every key that starts with `prefix`, or `null` if there is none. */
function after(prefix: Uint8Array): Uint8Array | null {
  let end = prefix.length;
  while (end > 0 && prefix[end - 1] === 0xff) end--;
  if (end === 0) return null;
  const out = prefix.slice(0, end);
  out[end - 1]!++;
  return out;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
}

/* ------------------------------ Entries ------------------------------ */

/** A document's place in one ordered index. */
export interface OrderedEntry {
  index: string;
  /** What the entry is listed under: its collection's path, or its collection's name in a collection-group index. */
  scope: string;
  key: Uint8Array;
}

/** The entries of a document: one in each index that covers its collection. */
export function orderedEntriesFor(record: RecordEnvelope, collectionName: string, indexes: readonly CompositeIndexSpec[]): OrderedEntry[] {
  return indexes
    .filter((spec) => (spec.collectionGroup ? spec.collection === collectionName : coversCollection(spec, record.collection)))
    .map((spec) => ({
      index: spec.name,
      scope: spec.collectionGroup ? collectionName : record.collection,
      key: concat(spec.fields.map(({ field, dir }) => fieldBytes(orderValue(getFieldValue(record, field)), dir))),
    }));
}

const coversCollection = (spec: CompositeIndexSpec, collectionPath: string) => matchPathTemplate(spec.collection, collectionPath) !== null;

/* ------------------------------ Reads ------------------------------ */

/** Where a read stands: the entry it last returned. */
export interface OrderedPosition {
  key: Uint8Array;
  path: string;
}

/** The part of an ordered index that holds a query's matches, in its order. Filters may still drop some. */
export interface OrderedRead {
  index: string;
  scope: string;
  /** Fields whose equality filters this read narrows by. */
  pinned: string[];
  /** Whether the query's order is the index's, backwards. Equal keys go by ascending path either way. */
  reverse: boolean;
  /** Keys from `from` (inclusive) up to `to` (exclusive; `null` = the last key). */
  from: Uint8Array;
  to: Uint8Array | null;
  /** The document the results continue after. */
  after: OrderedPosition | null;
}

/** `read`, continued after `position`. */
export function continueAfter(read: OrderedRead, position: OrderedPosition): OrderedRead {
  if (!read.reverse) return { ...read, from: position.key, after: position };
  return { ...read, to: after(position.key), after: position };
}

/**
 * How an index yields a query's matches in order, or `null` if none does. Where several do, the
 * one that narrows by the most equality filters.
 */
export function planOrderedRead(
  scope: QueryScope,
  query: { where?: QueryWhere; order: QueryOrder; after?: QueryKey | null },
  indexes: readonly CompositeIndexSpec[],
): OrderedRead | null {
  if (scope.kind === "subtree") return null;
  const pins = new Map<string, OrderValue>();
  for (const { field, value } of conjunctiveEqualities(query.where)) if (!pins.has(field)) pins.set(field, value);

  let best: OrderedRead | null = null;
  for (const spec of indexes) {
    const covers = scope.kind === "group" ? spec.collectionGroup && spec.collection === scope.collectionId : !spec.collectionGroup && coversCollection(spec, scope.collectionPath);
    if (!covers) continue;
    const read = planWith(spec, scope.kind === "group" ? scope.collectionId : scope.collectionPath, pins, query);
    if (read && (!best || read.pinned.length > best.pinned.length)) best = read;
  }
  return best;
}

function planWith(
  spec: CompositeIndexSpec,
  scope: string,
  pins: ReadonlyMap<string, OrderValue>,
  query: { where?: QueryWhere; order: QueryOrder; after?: QueryKey | null },
): OrderedRead | null {
  // A pinned field is the same in every match, so ordering by it changes nothing.
  const ordering = query.order.filter(({ field }) => field === null || !pins.has(field));
  const leading = spec.fields.slice(0, Math.max(0, spec.fields.length - ordering.length));
  const trailing = spec.fields.slice(leading.length);
  if (trailing.length !== ordering.length || !leading.every(({ field }) => pins.has(field))) return null;
  if (!trailing.every(({ field }, i) => field === ordering[i]!.field)) return null;
  const reverse = trailing.length > 0 && trailing[0]!.dir !== ordering[0]!.dir;
  if (!trailing.every(({ dir }, i) => (dir !== ordering[i]!.dir) === reverse)) return null;

  const prefix = concat(leading.map(({ field, dir }) => fieldBytes(pins.get(field)!, dir)));
  const range = trailing.length > 0 ? rangeOf(prefix, trailing[0]!, query.where) : { from: prefix, to: after(prefix) };
  const read: OrderedRead = { index: spec.name, scope, pinned: leading.map(({ field }) => field), reverse, ...range, after: null };
  if (!query.after) return read;

  const boundary = new Map(query.order.map(({ field }, i) => [field, query.after!.values[i] ?? null]));
  // Not a cursor of this query: its other matches do not continue from that place in the index.
  if ([...boundary].some(([field, value]) => field !== null && pins.has(field) && pins.get(field) !== value)) return null;
  const key = concat([prefix, ...trailing.map(({ field, dir }) => fieldBytes(boundary.get(field)!, dir))]);
  if (compareBytes(key, read.from) < 0 || (read.to && compareBytes(key, read.to) >= 0)) return null;
  return continueAfter(read, { key, path: query.after.path });
}

/** The keys under `prefix` whose next field satisfies the range filters `where` puts on it. */
function rangeOf(
  prefix: Uint8Array,
  next: { field: string; dir: Direction },
  where: QueryWhere | undefined,
): { from: Uint8Array; to: Uint8Array | null } {
  let from = prefix;
  let to = after(prefix);
  const raise = (key: Uint8Array | null) => {
    if (key && compareBytes(key, from) > 0) from = key;
  };
  const lower = (key: Uint8Array | null) => {
    if (key && (!to || compareBytes(key, to) < 0)) to = key;
  };
  for (const [field, condition] of conjunctiveConditions(where)) {
    if (field !== next.field || condition === null || typeof condition !== "object") continue;
    for (const [op, bound] of Object.entries(condition)) {
      if (op !== "$gt" && op !== "$gte" && op !== "$lt" && op !== "$lte") continue;
      if (typeof bound !== "string" && typeof bound !== "number") continue;
      // A range filter matches only values of its bound's own type.
      const sameType = concat([prefix, directed([tagOf(bound)], next.dir)]);
      raise(sameType);
      lower(after(sameType));
      const key = concat([prefix, fieldBytes(bound, next.dir)]);
      const inclusive = op === "$gte" || op === "$lte";
      const above = op === "$gt" || op === "$gte";
      if (above === (next.dir === "asc")) raise(inclusive ? key : after(key));
      else lower(inclusive ? after(key) : key);
    }
  }
  return { from, to };
}

/* ------------------------------ Declarations ------------------------------ */

/** Why an index cannot be declared, or `null` when it can. */
export function orderedIndexProblem(spec: CompositeIndexSpec): string | null {
  try {
    if (spec.collectionGroup) validateCollectionName(spec.collection);
    // Any document ID stands for a `{wildcard}` one.
    else parseCollectionPath(spec.collection.replace(/\{[A-Za-z_][A-Za-z0-9_]*\}/g, "id"));
  } catch {
    return spec.collectionGroup
      ? `'${spec.collection}' is not a collection name, which is what a collection group is queried by`
      : `'${spec.collection}' is not a collection path such as 'tasks' or 'channels/{channelId}/messages'`;
  }
  const seen = new Set<string>();
  for (const { field } of spec.fields) {
    if (seen.has(field)) return `'${field}' is listed twice`;
    seen.add(field);
    const problem = isSystemQueryField(field) ? null : dataFieldProblem(field);
    if (problem) return `'${field}' ${problem}`;
  }
  return null;
}

/** A declaration of settings by field name. */
type DeclaredFields = { fields: Record<string, unknown> };

/** Diagnostics for `indexes` declarations that a deploy rejects. */
export function orderedIndexDiagnostics(indexes: readonly CompositeIndexSpec[], vectorFields: readonly DeclaredFields[]): RulesDiagnostic[] {
  const vector = new Set(vectorFields.flatMap((spec) => Object.keys(spec.fields)));
  const names = new Set<string>();
  return indexes.flatMap((spec, i) => {
    const vectorField = spec.fields.find(({ field }) => vector.has(field));
    const problem =
      (names.has(spec.name) ? `the name '${spec.name}' is already taken` : null) ??
      orderedIndexProblem(spec) ??
      (vectorField ? `'${vectorField.field}' is declared as a vector field` : null);
    names.add(spec.name);
    return problem ? [{ message: `indexes.${i}: ${problem}.` }] : [];
  });
}

/** The indexes that can be built, of those a bundle declared before they were checked. */
export function usableIndexes<T extends NonNullable<SiteRulesBundle["indexes"]>[number]>(indexes: readonly T[], vectorFields: readonly DeclaredFields[]): T[] {
  return indexes.reduce<T[]>((usable, spec) => {
    const next = [...usable, spec];
    return orderedIndexDiagnostics(next.map((each) => CompositeIndexSpecSchema.parse(each)), vectorFields).length === 0 ? next : usable;
  }, []);
}

/**
 * The index that would serve a query in its order, narrowed by all its equality filters; `null`
 * if it is declared already, or for a query that no index can serve.
 */
export function suggestedIndexFor(
  scope: QueryScope,
  query: { where?: QueryWhere; order: QueryOrder },
  indexes: readonly CompositeIndexSpec[],
): CompositeIndexSpec | null {
  if (scope.kind === "subtree") return null;
  // The collection part of a template of its documents.
  const collection = scope.kind === "group" ? scope.collectionId : suggestedMatchFor(scope)!.split("/").slice(0, -1).join("/");
  const pinned = [...new Set(conjunctiveEqualities(query.where).map(({ field }) => field))];
  const fields = pinned.map((field): CompositeIndexSpec["fields"][number] => ({ field, dir: "asc" }));
  for (const { field, dir } of query.order) {
    if (field === null) return null;
    if (!fields.some((listed) => listed.field === field)) fields.push({ field, dir });
  }
  const name = [collection.split("/").at(-1)!, ...fields.map(({ field }) => field)].join("_").replace(/[^A-Za-z0-9_]+/g, "_");
  const spec: CompositeIndexSpec = { name, collection, collectionGroup: scope.kind === "group", fields };
  if (fields.length > MAX_INDEX_FIELDS || orderedIndexProblem(spec) !== null) return null;
  return planOrderedRead(scope, query, indexes)?.pinned.length === pinned.length ? null : spec;
}
