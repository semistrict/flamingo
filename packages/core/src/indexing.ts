import {
  FlamingoError,
  MAX_QUERY_SCAN_BYTES,
  MAX_QUERY_SCAN_DOCUMENTS,
  matchPathTemplate,
  normalizePath,
  validateQueryWhere,
  type CompositeIndexSpec,
  type IndexedFieldsSpec,
  type QueryWhere,
  type RulesDiagnostic,
  type VectorFieldsSpec,
} from "@flamingo/protocol";
import { getDataFieldValue, isSystemQueryField, normalizeComparable } from "./query.ts";
import type { QuerySpan } from "./rules/engine.ts";

/**
 * Opt-in equality indexes. A database indexes only the fields its rules bundle declares in
 * `indexedFields`; a query may narrow its candidates through them only when the index provably
 * holds every document the query could match (rules are not filters: a document the index
 * missed would escape the `allow list` check).
 */

/** Index keys keep this many leading characters of a string (and of `$ref` / `$dbRef` targets). */
export const MAX_INDEXED_STRING_LENGTH = 512;
/** Bump when index entries change shape: databases with older entries rebuild them before using them. */
export const INDEX_FORMAT_VERSION = 4;

/** A query value an equality index can look up. */
export type IndexScalar = string | number | boolean;

/**
 * How one indexed value is stored in plain text:
 * 1 = number/timestamp (`valNum`), 2 = string/ref (`valText`), 3 = boolean (0/1 in `valNum`).
 */
export interface IndexKey {
  valType: 1 | 2 | 3;
  valNum: number | null;
  valText: string | null;
}

export interface IndexEntry extends IndexKey {
  field: string;
}

/**
 * The stored key of a value, or `null` when it is not indexable. The single conversion from a
 * value to index columns, used both to write entries and to look them up, and consistent with
 * query equality: values equal under `where` always map to the same key.
 */
export function indexKeyFor(value: unknown): IndexKey | null {
  const v = normalizeComparable(value);
  if (typeof v === "number") return Number.isFinite(v) ? { valType: 1, valNum: v, valText: null } : null;
  if (typeof v === "string") return { valType: 2, valNum: null, valText: v.slice(0, MAX_INDEXED_STRING_LENGTH) };
  if (typeof v === "boolean") return { valType: 3, valNum: v ? 1 : 0, valText: null };
  return null;
}

/** Index entries of a document for its declared fields; an array indexes each scalar element. */
export function extractIndexEntries(data: Record<string, unknown>, fields: readonly string[]): IndexEntry[] {
  const entries: IndexEntry[] = [];
  const seen = new Set<string>();
  for (const field of new Set(fields)) {
    const value = getDataFieldValue(data, field);
    for (const item of Array.isArray(value) ? value : [value]) {
      const key = indexKeyFor(item);
      if (!key) continue;
      const dedupe = `${field}\u0000${key.valType}\u0000${key.valNum ?? ""}\u0000${key.valText ?? ""}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      entries.push({ field, ...key });
    }
  }
  return entries;
}

/** Why `field` cannot name a field of a document's data, or `null` when it can. */
export function dataFieldProblem(field: string): string | null {
  const segments = field.split(".");
  if (segments.some((segment) => segment.length === 0)) return "has an empty path segment";
  if (segments.some((segment) => segment.startsWith("$"))) return "has a segment starting with '$'";
  return null;
}

/** Why `field` cannot be declared in `indexedFields`, or `null` when it can. */
export function indexedFieldProblem(field: string): string | null {
  return dataFieldProblem(field) ?? (isSystemQueryField(field) ? "is a system field, not document data" : null);
}

/** Diagnostics for `indexedFields` declarations that `rules_plan` / `rules_apply` reject. */
export function indexedFieldsDiagnostics(
  indexedFields: readonly IndexedFieldsSpec[],
  vectorFields: readonly VectorFieldsSpec[],
): RulesDiagnostic[] {
  const vector = new Set(vectorFields.flatMap((spec) => Object.keys(spec.fields)));
  const diagnostics: RulesDiagnostic[] = [];
  indexedFields.forEach((spec, i) => {
    spec.fields.forEach((field, j) => {
      const problem = indexedFieldProblem(field) ?? (vector.has(field) ? "is declared as a vector field" : null);
      if (problem) diagnostics.push({ message: `indexedFields.${i}.fields.${j}: '${field}' ${problem}.` });
    });
  });
  return diagnostics;
}

/** Every document a query can match: one collection, a collection group, or a subtree. */
export type QueryScope = { kind: "collection"; collectionPath: string } | QuerySpan;

/** A path segment no literal of `template` equals: it matches only the template's wildcards. */
function probeSegment(template: string): string {
  const literals = new Set(normalizePath(template).split("/"));
  let probe = "~";
  while (literals.has(probe)) probe += "~";
  return probe;
}

/**
 * Whether `template` matches every document path in `scope`. A probe ID stands for any ID: it
 * can only match wildcards, so where it matches every ID does. Match templates have a fixed
 * prefix and at most one trailing `{rest=**}`, so a collection group (documents at every depth)
 * is covered exactly when both its shallowest and the next deeper document shape match.
 * Subtrees are never index-served (no SQL index orders entries by path), so never covered.
 */
function templateCoversScope(template: string, scope: QueryScope): boolean {
  const probe = probeSegment(template);
  const matches = (path: string) => matchPathTemplate(template, path) !== null;
  switch (scope.kind) {
    case "collection":
      return matches(`${scope.collectionPath}/${probe}`);
    case "group":
      return matches(`${scope.collectionId}/${probe}`) && matches(`${probe}/${probe}/${scope.collectionId}/${probe}`);
    case "subtree":
      return false;
  }
}

const SINGLE_WILDCARD = /^\{[A-Za-z_][A-Za-z0-9_]*\}$/;
const REST_WILDCARD = /^\{[A-Za-z_][A-Za-z0-9_]*=\*\*\}$/;

/**
 * Whether `template` matches at least one document path `scope` spans (never a wrong "no"; a
 * subtree's own document path counts as in it). Template segments are literals, `{name}` (one
 * segment) and a trailing `{name=**}` (one or more); a scope's document IDs, and the ancestors of
 * a collection group, can be anything.
 */
export function templateMayMatchScope(template: string, scope: QueryScope): boolean {
  const segments = normalizePath(template).split("/").filter(Boolean);
  const rest = segments.length > 0 && REST_WILDCARD.test(segments.at(-1)!);
  const fixed = rest ? segments.slice(0, -1) : segments;
  /** Whether template segment `i` can equal `literal`. */
  const fits = (i: number, literal: string) => SINGLE_WILDCARD.test(fixed[i]!) || fixed[i] === literal;
  /** Whether the template can match a path of `length` segments whose first segments are `known`. */
  const fitsPath = (known: readonly string[], length: number) =>
    (rest ? fixed.length < length : fixed.length === length) && known.every((literal, i) => i >= fixed.length || fits(i, literal));
  switch (scope.kind) {
    case "collection": {
      const collection = normalizePath(scope.collectionPath).split("/");
      return fitsPath(collection, collection.length + 1);
    }
    case "group": {
      // A deep enough document puts the collection inside the trailing wildcard.
      if (rest) return true;
      return fixed.length >= 2 && fixed.length % 2 === 0 && fits(fixed.length - 2, scope.collectionId);
    }
    case "subtree": {
      if (scope.prefix === "*" || scope.prefix === "") return true;
      const prefix = scope.prefix.split("/");
      return rest ? fitsPath(prefix, Math.max(prefix.length, fixed.length + 1)) : fixed.length >= prefix.length && fitsPath(prefix, fixed.length);
    }
  }
}

/** Fields indexed for every document `scope` spans, sorted. */
export function fieldsIndexedThroughout(specs: readonly IndexedFieldsSpec[], scope: QueryScope): string[] {
  return [
    ...new Set(specs.filter((spec) => templateCoversScope(spec.match, scope)).flatMap((spec) => spec.fields)),
  ].sort();
}

export interface QueryEquality {
  field: string;
  value: IndexScalar;
}

function asIndexScalar(value: unknown): IndexScalar | null {
  const v = normalizeComparable(value);
  if (typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  return null;
}

/**
 * The conditions every match of `where` satisfies, by field: those at the top level or inside
 * `$and` (never inside `$or`).
 */
export function conjunctiveConditions(where: QueryWhere | undefined): Array<[field: string, condition: unknown]> {
  return Object.entries(where ?? {}).flatMap(([key, condition]): Array<[string, unknown]> => {
    if (key === "$and") return Array.isArray(condition) ? condition.flatMap((clause) => conjunctiveConditions(clause as QueryWhere)) : [];
    return key.startsWith("$") ? [] : [[key, condition]];
  });
}

/** Scalar equalities every match of `where` satisfies: `field: value` and `field: { $eq: value }`. */
export function conjunctiveEqualities(where: QueryWhere | undefined): QueryEquality[] {
  return conjunctiveConditions(where).flatMap(([field, condition]) => {
    const isOperators =
      condition !== null &&
      typeof condition === "object" &&
      !Array.isArray(condition) &&
      Object.keys(condition).length > 0 &&
      Object.keys(condition).every((op) => op.startsWith("$"));
    const value = asIndexScalar(isOperators ? (condition as { $eq?: unknown }).$eq : condition);
    return value === null ? [] : [{ field, value }];
  });
}

/** How a query narrows its candidates before reading documents. */
export type IndexLookup =
  | { kind: "documentId"; id: string }
  | { kind: "field"; field: string; key: IndexKey };

export interface IndexPlan {
  /** The narrowing to use, or `null` to scan the whole scope. */
  lookup: IndexLookup | null;
  /** Fields indexed for every document in the scope (an equality on one is index-served). */
  indexableFields: string[];
  /** An `indexedFields` entry that would serve this query's undeclared equalities, if any. */
  suggestedIndexedFields: IndexedFieldsSpec | null;
}

/**
 * Plan a query's narrowing. Equality on `id` in a single collection is a point read; equality on
 * a field indexed throughout the scope is an index lookup (a superset: `where` still filters).
 */
export function planIndexLookup(
  scope: QueryScope,
  where: QueryWhere | undefined,
  settings: { indexedFields: readonly IndexedFieldsSpec[]; vectorFields: readonly VectorFieldsSpec[] },
): IndexPlan {
  validateQueryWhere(where);
  const equalities = conjunctiveEqualities(where);
  const indexableFields = fieldsIndexedThroughout(settings.indexedFields, scope);
  const indexable = new Set(indexableFields);

  const byId = scope.kind === "collection" ? equalities.find((eq) => eq.field === "id") : undefined;
  const byField = equalities.find((eq) => indexable.has(eq.field));
  const fieldKey = byField ? indexKeyFor(byField.value) : null;
  const lookup: IndexLookup | null =
    byId && typeof byId.value === "string"
      ? { kind: "documentId", id: byId.value }
      : byField && fieldKey
        ? { kind: "field", field: byField.field, key: fieldKey }
        : null;

  const vector = new Set(settings.vectorFields.flatMap((spec) => Object.keys(spec.fields)));
  const undeclared = [
    ...new Set(
      equalities
        .map((eq) => eq.field)
        .filter((field) => !indexable.has(field) && !vector.has(field) && indexedFieldProblem(field) === null),
    ),
  ];
  const match = suggestedMatchFor(scope);
  return {
    lookup,
    indexableFields,
    suggestedIndexedFields: undeclared.length > 0 && match !== null ? { match, fields: undeclared } : null,
  };
}

/**
 * The `indexedFields` match template that covers `scope`: its collection with every document ID
 * a wildcard, or every document for a collection group (only a leading `{document=**}` reaches
 * a group at every depth). Subtrees are never index-served.
 */
export function suggestedMatchFor(scope: QueryScope): string | null {
  if (scope.kind === "group") return "{document=**}";
  if (scope.kind === "subtree") return null;
  const segments = normalizePath(scope.collectionPath).split("/");
  const used = new Set<string>();
  const wildcard = (collection: string) => {
    const base = `${collection.replace(/[^A-Za-z0-9_]/g, "_").replace(/^(?=\d)/, "_")}Id`;
    let name = base;
    for (let n = 2; used.has(name); n++) name = `${base}${n}`;
    used.add(name);
    return `{${name}}`;
  };
  const out = segments.map((segment, i) => (i % 2 === 1 ? wildcard(segments[i - 1]!) : segment));
  return [...out, wildcard(segments.at(-1)!)].join("/");
}

/** A query scope in words, for messages. */
export function describeScope(scope: QueryScope): string {
  switch (scope.kind) {
    case "collection":
      return `collection '${scope.collectionPath}'`;
    case "group":
      return `collection group '${scope.collectionId}'`;
    case "subtree":
      return scope.prefix === "*" || scope.prefix === "" ? "the whole database" : `subtree '${scope.prefix}'`;
  }
}

/** How much a query's candidates would read, measured before any of them is loaded. */
export interface ScanSize {
  /** Candidate documents (or vector entries), counted no further than one past the document limit. */
  documents: number;
  /** Stored bytes loading them would read (see `MAX_QUERY_SCAN_BYTES`). */
  bytes: number;
}

/** Which scan limit a query's candidates exceed: `documents` first, then `bytes`; `null` if neither. */
export type ScanLimitReason = "documents" | "bytes";

export function exceededScanLimit(size: ScanSize): ScanLimitReason | null {
  if (size.documents > MAX_QUERY_SCAN_DOCUMENTS) return "documents";
  if (size.bytes > MAX_QUERY_SCAN_BYTES) return "bytes";
  return null;
}

const MIB = 1024 * 1024;
const MOVE_TO_FILES = "move large values out of the documents into files (`$asset` fields)";

/**
 * The self-healing `SCAN_LIMIT_EXCEEDED` error of a query whose candidates exceed `reason`'s
 * limit: `details` names the limit hit and how the query could be narrowed (`indexableFields`,
 * `suggestedIndexedFields`, and `suggestedIndex`, the ordered index with which it would read only
 * the page it returns). Over the byte limit, documents too large to read together can also
 * be made smaller, by moving large values into files.
 */
export function scanLimitExceeded(
  scope: QueryScope,
  indexUsed: string,
  plan: IndexPlan,
  reason: ScanLimitReason,
  suggestedIndex: CompositeIndexSpec | null = null,
): FlamingoError {
  const suggestion = plan.suggestedIndexedFields;
  const indexable = plan.indexableFields.length > 0 ? plan.indexableFields.map((f) => `'${f}'`).join(", ") : null;
  const bytes = reason === "bytes";
  const orderedRemedy = suggestedIndex
    ? [`add ${JSON.stringify(suggestedIndex)} to \`indexes\` in flamingo.jsonc and deploy, so the query reads only the page it returns`]
    : [];
  const remedies = suggestion
    ? [
        `add ${JSON.stringify(suggestion)} to \`indexedFields\` in flamingo.jsonc and deploy via Git (\`flamingo deploy\`) so the equality filter is index-served`,
        ...orderedRemedy,
        ...(bytes ? ["query a narrower (sub)collection", MOVE_TO_FILES] : []),
      ]
    : scope.kind === "subtree"
      ? [
          "subtree queries are never index-served: query one collection (or collection group) with an equality filter on an indexed field instead",
          ...(bytes ? [MOVE_TO_FILES] : []),
        ]
      : [
          ...orderedRemedy,
          indexable
            ? `add an equality filter on an indexed field (${indexable})`
            : "declare an indexed field for this collection in flamingo.jsonc (`indexedFields`), deploy via Git (`flamingo deploy`), and filter on it by equality",
          "query a narrower (sub)collection",
          ...(bytes ? [MOVE_TO_FILES] : []),
        ];
  const hint = `${capitalize(joinAlternatives(remedies))}${suggestion ? ", then retry" : ""}.`;
  const what = bytes ? `${MAX_QUERY_SCAN_BYTES / MIB} MiB of stored documents` : `${MAX_QUERY_SCAN_DOCUMENTS} documents`;
  return new FlamingoError("SCAN_LIMIT_EXCEEDED", `Query on ${describeScope(scope)} would read more than ${what} (${indexUsed}).`, {
    details: {
      reason,
      limit: MAX_QUERY_SCAN_DOCUMENTS,
      limitBytes: MAX_QUERY_SCAN_BYTES,
      scope,
      indexUsed,
      indexableFields: plan.indexableFields,
      ...(suggestion ? { suggestedIndexedFields: suggestion } : {}),
      ...(suggestedIndex ? { suggestedIndex } : {}),
    },
    hint,
  });
}

/** `a`, `a, or b`, `a, b, or c`. */
function joinAlternatives(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  if (items.length === 2) return `${items[0]}, or ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, or ${items.at(-1)}`;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
