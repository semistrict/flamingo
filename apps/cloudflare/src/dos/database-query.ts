import {
  FlamingoError,
  MAX_QUERY_SCAN_DOCUMENTS,
  parseCollectionPath,
  type QueryKey,
  queryOrder,
  type QueryRequest,
  type RecordEnvelope,
} from "@flamingo/protocol";
import {
  buildSafeFts5Query,
  computeVectorScore,
  decodeFloat32Vector,
  type IndexLookup,
  type OrderedRead,
  planIndexLookup,
  planOrderedRead,
  type QueryScope,
  exceededScanLimit,
  scanLimitExceeded,
  type ScanLimitReason,
  type ScanSize,
  suggestedIndexFor,
  extractVectorValue,
  vectorFieldsFor,
} from "@flamingo/core";
import type { DatabaseIndexDependencies } from "./database-indexes.ts";
import { OrderedCandidates, type OrderedIndex } from "./ordered-index.ts";
import type { RecordStore } from "./record-store.ts";

/** A query the stale index (being rebuilt) would serve, which cannot be answered completely meanwhile. */
function indexRebuilding(scope: QueryScope, indexUsed: string): FlamingoError {
  return new FlamingoError("INDEX_REBUILDING", `The indexes of this database are being rebuilt; the query on ${scope.kind === "collection" ? `'${scope.collectionPath}'` : "this scope"} cannot be answered completely until they are.`, {
    details: { scope, indexUsed },
  });
}

/** Candidate SQL reads one row past the scan limit, to tell "exactly at the limit" from "over it". */
const SCAN_SQL_LIMIT = MAX_QUERY_SCAN_DOCUMENTS + 1;

/**
 * Reads the documents under a `_records` condition, refusing first if they exceed a scan limit;
 * with the stored bytes they count against `MAX_QUERY_SCAN_BYTES`.
 */
type ScanRecords = (
  condition: string,
  params: readonly SqlStorageValue[],
  indexUsed: string,
  rebuilding?: boolean,
) => { records: RecordEnvelope[]; bytesScanned: number };

/** A query's candidate documents, before `where` filtering, and how they were found. */
interface QueryCandidates {
  candidates: RecordEnvelope[];
  /** Relevance of each candidate of a full-text or vector query. */
  scoreByPath: Map<string, number>;
  indexUsed: string;
  /** The stored bytes the candidates counted against `MAX_QUERY_SCAN_BYTES`. */
  bytesScanned: number;
}

/** Every document a query spans: one collection, a collection group, or a subtree (`*` = everything). */
export function queryScopeOf(req: Pick<QueryRequest, "collection" | "collectionGroup" | "recursive">): QueryScope {
  if (req.recursive && req.collectionGroup) {
    throw new FlamingoError("INVALID_QUERY", "Cannot combine 'recursive: true' and 'collectionGroup: true' in the same query.");
  }
  if (req.recursive) return { kind: "subtree", prefix: req.collection.replace(/^\/+|\/+$/g, "") || "*" };
  if (req.collectionGroup) return { kind: "group", collectionId: req.collection };
  return { kind: "collection", collectionPath: parseCollectionPath(req.collection).collectionPath };
}

/** SQL restricting a table with `collection_path` / `collection_name` columns to a query scope. */
function scopeCondition(scope: QueryScope, pathColumn: string): { sql: string; params: SqlStorageValue[] } {
  switch (scope.kind) {
    case "collection":
      return { sql: "collection_path = ?", params: [scope.collectionPath] };
    case "group":
      return { sql: "collection_name = ?", params: [scope.collectionId] };
    case "subtree":
      return scope.prefix === "*"
        ? { sql: "1 = 1", params: [] }
        : {
            sql: `(${pathColumn} = ? OR (${pathColumn} >= ? AND ${pathColumn} < ?))`,
            params: [scope.prefix, ...subtreeRange(scope.prefix)],
          };
  }
}

/** SQL selecting a query's candidate `_records` rows, and how `explain` names it. */
function candidateRecordsCondition(
  scope: QueryScope,
  lookup: IndexLookup | null,
): { sql: string; params: SqlStorageValue[]; indexUsed: string } {
  if (lookup?.kind === "documentId" && scope.kind === "collection") {
    return {
      sql: "path = ? AND collection_path = ?",
      params: [`${scope.collectionPath}/${lookup.id}`, scope.collectionPath],
      indexUsed: "records_pk(id)",
    };
  }
  if (lookup?.kind === "field" && scope.kind !== "subtree") {
    const within = scopeCondition(scope, "record_path");
    const { valType, valNum, valText } = lookup.key;
    const valueSql = valType === 2 ? "val_num IS NULL AND val_text = ?" : "val_num = ? AND val_text IS NULL";
    const valueParam = valType === 2 ? valText : valNum;
    return {
      sql: `path IN (SELECT record_path FROM _index_entries
                     WHERE ${within.sql} AND field = ? AND val_type = ? AND ${valueSql})`,
      params: [...within.params, lookup.field, valType, valueParam],
      indexUsed: `${scope.kind === "group" ? "idx_entries_cg_field" : "idx_entries_col_field"}(${lookup.field})`,
    };
  }
  const within = scopeCondition(scope, "path");
  const indexUsed =
    scope.kind === "collection"
      ? "collection_scan"
      : scope.kind === "group"
        ? "idx_records_col_name"
        : scope.prefix === "*"
          ? "subtree_scan(*)"
          : "idx_records_path_prefix";
  return { ...within, indexUsed };
}

/**
 * `[low, high)` bounds of every path strictly under `prefix` (`a/b` → `["a/b/", "a/b0"]`, since
 * `0` follows `/`): a literal, case-sensitive prefix match that can use the path index.
 */
function subtreeRange(prefix: string): [string, string] {
  return [`${prefix}/`, `${prefix}0`];
}

type CheckScan = (size: ScanSize, indexUsed: string) => number;

function assertVectorDimensions(field: string, expected: number, actual: number): void {
  if (expected !== actual) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Vector query dimension mismatch on field '${field}': expected ${expected}, received ${actual}.`,
      { details: { field, expectedDimensions: expected, actualDimensions: actual } },
    );
  }
}

interface DatabaseQueryDependencies extends DatabaseIndexDependencies {
  records: Pick<RecordStore, "measureWhereSync" | "measureCandidatesSync" | "whereSync" | "atPathsSync">;
  ordered: Pick<OrderedIndex, "rowsSync">;
  indexesCurrentSync(): boolean;
  fullTextCurrentSync(): boolean;
}

/** What selects and orders a query's candidates. */
type CandidateQuery = Pick<QueryRequest, "where" | "search" | "vector" | "orderBy">;

/** Shared candidate executor for ordinary queries, watches and LiveQuery subscriptions. */
export class DatabaseQuery {
  constructor(private readonly deps: DatabaseQueryDependencies) {}

  /**
   * A query's candidates in its order, after `after`, read only as far as the caller goes; `null`
   * if no ordered index serves the query, whose candidates must then all be read
   * ({@link candidatesSync}).
   */
  orderedCandidatesSync(scope: QueryScope, req: CandidateQuery, after: QueryKey | null = null): OrderedCandidates | null {
    const read = this.planOrderedRead(scope, req, after);
    if (!read || !this.deps.indexesCurrentSync()) return null;
    return new OrderedCandidates({
      read,
      index: this.deps.ordered,
      records: this.deps.records,
      limitExceeded: (indexUsed, reason) => this.scanLimitExceeded(scope, req, indexUsed, reason),
    });
  }

  private planOrderedRead(scope: QueryScope, req: CandidateQuery, after: QueryKey | null): OrderedRead | null {
    if (req.search || req.vector) return null;
    const bundle = this.deps.rules();
    const read = planOrderedRead(scope, { where: req.where, order: queryOrder(req), after }, bundle.indexes);
    if (!read) return null;
    // Reading the few documents that equal a value beats going through all in order to find them.
    const { lookup } = planIndexLookup(scope, req.where, bundle);
    return lookup && !(lookup.kind === "field" && read.pinned.includes(lookup.field)) ? null : read;
  }

  private scanLimitExceeded(scope: QueryScope, req: CandidateQuery, indexUsed: string, reason: ScanLimitReason): FlamingoError {
    const bundle = this.deps.rules();
    return scanLimitExceeded(
      scope,
      indexUsed,
      planIndexLookup(scope, req.where, bundle),
      reason,
      req.search || req.vector ? null : suggestedIndexFor(scope, { where: req.where, order: queryOrder(req) }, bundle.indexes),
    );
  }

  /**
   * Every document a query could match, before `where` filtering: from the vector or full-text
   * index, an equality index, or the whole scope. Never more than the scan limits allow
   * (`MAX_QUERY_SCAN_DOCUMENTS` candidates, `MAX_QUERY_SCAN_BYTES` of them as stored): the
   * candidates are measured first, by a query that loads none of them (counting no further than
   * one past the document limit), and a query needing more fails (`SCAN_LIMIT_EXCEEDED`) before
   * loading any, rather than returning part of its matches, since ordering and the rules check
   * need all.
   *
   * Stale index entries (being rebuilt) are never used, since they could miss matches: equality
   * filters scan instead, vector queries score the documents themselves, and full-text queries
   * fail with the retryable `INDEX_REBUILDING`, as does a scan over a limit that the index would
   * have narrowed.
   */
  candidatesSync(scope: QueryScope, req: CandidateQuery): QueryCandidates {
    const bundle = this.deps.rules();
    const indexesCurrent = this.deps.indexesCurrentSync();
    const plan = planIndexLookup(scope, req.where, bundle);

    /** `rebuilding`: the current index would have narrowed these rows (so it is a matter of waiting). */
    const assertScannable = (size: ScanSize, indexUsed: string, rebuilding = false): number => {
      const reason = exceededScanLimit(size);
      if (reason) throw rebuilding ? indexRebuilding(scope, indexUsed) : this.scanLimitExceeded(scope, req, indexUsed, reason);
      return size.bytes;
    };
    const scanRecords: ScanRecords = (condition, params, indexUsed, rebuilding = false) => {
      const size = this.deps.records.measureWhereSync(condition, params, SCAN_SQL_LIMIT);
      const bytesScanned = assertScannable(size, indexUsed, rebuilding);
      return { records: this.deps.records.whereSync(condition, params, { limit: MAX_QUERY_SCAN_DOCUMENTS }), bytesScanned };
    };

    if (req.vector && !indexesCurrent) {
      return this.scoreVectorsWithoutIndexSync(scope, req.vector, (condition, params, indexUsed) =>
        scanRecords(condition, params, indexUsed, true),
      );
    }

    if (req.vector) return this.scoreIndexedVectorsSync(scope, req.vector, assertScannable);
    if (req.search) return this.searchFullTextSync(scope, req.search, assertScannable);

    const awaitingIndex = !indexesCurrent && (plan.lookup?.kind === "field" || this.planOrderedRead(scope, req, null) !== null);
    const lookup = plan.lookup?.kind === "field" && !indexesCurrent ? null : plan.lookup;
    const { sql: where, params, indexUsed } = candidateRecordsCondition(scope, lookup);
    const { records, bytesScanned } = scanRecords(where, params, indexUsed, awaitingIndex);
    return { candidates: records, scoreByPath: new Map(), indexUsed, bytesScanned };
  }

  private scoreIndexedVectorsSync(
    scope: QueryScope,
    vector: NonNullable<QueryRequest["vector"]>,
    assertScannable: CheckScan,
  ): QueryCandidates {
    const { field, values: queryVec, minScore } = vector;
    const indexUsed = `idx_vec(${field})`;
    const within = scopeCondition(scope, "record_path");
    const entries = `FROM _vector_entries WHERE field = ? AND ${within.sql}`;
    const entryParams = [field, ...within.params];
    // Every entry is scored, and the document of every one may be loaded: both count.
    const bytesScanned = assertScannable(
      this.deps.records.measureCandidatesSync(
        `SELECT record_path, octet_length(vec_blob) AS entry_bytes ${entries}`,
        entryParams,
        SCAN_SQL_LIMIT,
      ),
      indexUsed,
    );
    const vecRows = this.deps.sql
      .exec<{ record_path: string; dimensions: number; metric: string; vec_blob: ArrayBuffer }>(
        `SELECT record_path, dimensions, metric, vec_blob ${entries} LIMIT ${MAX_QUERY_SCAN_DOCUMENTS}`,
        ...entryParams,
      )
      .toArray();
    const scoreByPath = new Map<string, number>();
    for (const vr of vecRows) {
      assertVectorDimensions(field, vr.dimensions, queryVec.length);
      const metric = vr.metric === "dot" || vr.metric === "l2" ? vr.metric : "cosine";
      const raw =
        vr.vec_blob instanceof ArrayBuffer
          ? new Uint8Array(vr.vec_blob)
          : new Uint8Array((vr.vec_blob as ArrayBufferView).buffer, (vr.vec_blob as ArrayBufferView).byteOffset, (vr.vec_blob as ArrayBufferView).byteLength);
      if (raw.byteLength !== vr.dimensions * 4) {
        throw new FlamingoError("INTERNAL_ERROR", `Vector entry '${vr.record_path}' (${field}) does not have ${vr.dimensions} dimensions.`, { retryable: false });
      }
      const values = decodeFloat32Vector(raw);
      const score = computeVectorScore(queryVec, values, metric);
      if (minScore !== undefined && score < minScore) continue;
      scoreByPath.set(vr.record_path, score);
    }
    return { candidates: this.deps.records.atPathsSync(scoreByPath.keys()), scoreByPath, indexUsed, bytesScanned };
  }

  private searchFullTextSync(
    scope: QueryScope,
    search: NonNullable<QueryRequest["search"]>,
    assertScannable: CheckScan,
  ): QueryCandidates {
    if (!this.deps.ftsAvailable()) {
      throw new FlamingoError("INVALID_QUERY", "Full-text search (FTS5) is not available in this runtime.");
    }
    // BM25 ranking needs the full-text index itself: a stale one could miss matches.
    if (!this.deps.fullTextCurrentSync()) throw indexRebuilding(scope, "fts5_bm25");
    const indexUsed = "fts5_bm25";
    const ftsQuery = buildSafeFts5Query(search.query);
    if (!ftsQuery) return { candidates: [], scoreByPath: new Map(), indexUsed, bytesScanned: 0 };
    const within = scopeCondition(scope, "record_path");
    const fields = search.fields ?? [];
    const matches = `FROM _fts_entries WHERE _fts_entries MATCH ? AND ${within.sql}
             ${fields.length > 0 ? `AND field IN (${fields.map(() => "?").join(", ")})` : ""}`;
    const matchParams = [ftsQuery, ...within.params, ...fields];
    // Measure the matching documents before ranking any: ranking reads every match, which for a
    // common word could be far more than a query may read.
    const bytesScanned = assertScannable(
      this.deps.records.measureCandidatesSync(
        `SELECT DISTINCT record_path, 0 AS entry_bytes ${matches}`,
        matchParams,
        SCAN_SQL_LIMIT,
      ),
      indexUsed,
    );
    // One row per document: its best BM25 rank (SQLite's bm25() is negative, more negative = better).
    // bm25() only works in the full-text query itself, so its rows are materialized before grouping.
    const ftsRows = this.deps.sql
      .exec<{ record_path: string; rank: number }>(
        `WITH ranked AS MATERIALIZED (SELECT record_path, bm25(_fts_entries) AS rank ${matches})
         SELECT record_path, MIN(rank) AS rank FROM ranked GROUP BY record_path`,
        ...matchParams,
      )
      .toArray();
    const scoreByPath = new Map(ftsRows.map((fr) => [fr.record_path, -Number(fr.rank)]));
    return { candidates: this.deps.records.atPathsSync(scoreByPath.keys()), scoreByPath, indexUsed, bytesScanned };
  }

  /**
   * A vector query while the vector entries are stale: score each document of the scope from its
   * own data, exactly as its entry would (same field settings, same skipped documents).
   */
  private scoreVectorsWithoutIndexSync(
    scope: QueryScope,
    vector: NonNullable<QueryRequest["vector"]>,
    scanRecords: ScanRecords,
  ): QueryCandidates {
    const { field, values: queryVec, minScore } = vector;
    const bundle = this.deps.rules();
    const { sql: where, params, indexUsed } = candidateRecordsCondition(scope, null);
    const { records: documents, bytesScanned } = scanRecords(where, params, indexUsed);
    const scoreByPath = new Map<string, number>();
    const candidates: RecordEnvelope[] = [];
    for (const record of documents) {
      const spec = vectorFieldsFor(bundle.vectorFields, record.path)[field];
      if (!spec) continue;
      let values: number[] | null;
      try {
        values = extractVectorValue(record.data, field, spec);
      } catch {
        continue; // Not indexed either: its data does not satisfy the vector field's schema.
      }
      if (!values) continue;
      assertVectorDimensions(field, spec.dimensions, queryVec.length);
      const score = computeVectorScore(queryVec, values, spec.metric);
      if (minScore !== undefined && score < minScore) continue;
      scoreByPath.set(record.path, score);
      candidates.push(record);
    }
    return { candidates, scoreByPath, indexUsed, bytesScanned };
  }
}
