import {
  FlamingoError,
  isCommentsPath,
  MAX_QUERY_SCAN_BYTES,
  MAX_QUERY_SCAN_DOCUMENTS,
  orderedRecords,
  parseDocumentPath,
  queryOrder,
  validateQueryLimit,
  validateQueryWhere,
  type AuthContext,
  type OperationCounts,
  type QueryKey,
  type QueryOrder,
  type QueryRequest,
  type QueryResponse,
  type RecordEnvelope,
  type RecordsWatchRequest,
  type RecordsWatchResponse,
  type UsageMetric,
} from "@flamingo/protocol";
import {
  fromBase64Url,
  matchesWhere,
  selectRecordFields,
  toBase64Url,
  type QueryScope,
} from "@flamingo/core";
import type { DatabaseAssetsStore } from "./database-assets.ts";
import type { DatabaseLiveQuery } from "./database-live-query.ts";
import { queryScopeOf, type DatabaseQuery } from "./database-query.ts";
import type { DatabaseRulesStore } from "./database-rules.ts";

export interface DatabaseQueryRunnerMeta {
  orgId: string;
  databaseId: string;
}

/** A query's authorized page, before asset expansion. */
export interface QueryPage {
  pageSlice: RecordEnvelope[];
  nextCursor: string | null;
  rulesChecked: number;
  rowsScanned: number;
  bytesScanned: number;
  indexUsed: string;
}

/** What a query matches, and how its rules see it. */
type MatchQuery = Pick<QueryRequest, "collection" | "collectionGroup" | "recursive" | "where" | "search" | "vector" | "orderBy" | "limit">;

export interface DatabaseQueryRunnerDependencies {
  /** Candidate planner/scanner for collection, group, subtree, FTS, and vector queries. */
  query: Pick<DatabaseQuery, "candidatesSync" | "orderedCandidatesSync">;
  /** Assets sub-store for expanding `$asset` download URLs on returned documents. */
  assetsStore: Pick<DatabaseAssetsStore, "expandRecordAssets">;
  /** Security Rules sub-store for per-path `get` and `list` authorization. */
  rulesStore: Pick<DatabaseRulesStore, "rulesForPath">;
  /** LiveQuery sub-store for long-poll `watchRecords`. */
  liveQuery: Pick<DatabaseLiveQuery, "watchRecords">;
  /** Narrow DatabaseDO metadata, auth, hydration, record, quota, and metering callbacks. */
  assertOrg(auth: AuthContext): DatabaseQueryRunnerMeta;
  hydrateAuth(auth: AuthContext): AuthContext;
  hydrateLiveParticipants(record: RecordEnvelope): RecordEnvelope;
  getRecordSync(docPath: string): RecordEnvelope | null;
  ensureQuota(meta: DatabaseQueryRunnerMeta, neededOps: number): Promise<void>;
  chargeUsageSync(auth: AuthContext, metric: UsageMetric, units: number, deductFromOpLease?: boolean): number;
}

/**
 * Authorized record reads, queries, free-text search, pagination cursors, and long-poll watches
 * sub-store for `DatabaseDO`.
 */
export class DatabaseQueryRunner {
  constructor(private readonly deps: DatabaseQueryRunnerDependencies) {}

  async getRecord(auth: AuthContext, rawPath: string): Promise<RecordEnvelope | null> {
    const meta = this.deps.assertOrg(auth);
    const hydrated = this.deps.hydrateAuth(auth);
    const parsed = parseDocumentPath(rawPath);
    await this.deps.ensureQuota(meta, 1);

    const rec = this.deps.getRecordSync(parsed.documentPath);
    this.deps.chargeUsageSync(hydrated, "op.read", 1);
    if (!rec) return null;

    this.deps.rulesStore.rulesForPath(parsed.documentPath).assertAllowed({
      method: "get",
      path: parsed.documentPath,
      auth: hydrated,
      resource: rec,
    });
    return this.deps.assetsStore.expandRecordAssets(rec, hydrated);
  }

  /**
   * Whether the caller could come by `record` unaided: Security Rules let them both read it and
   * find it in a listing. (A document they may only `get` is one they must already know of.)
   */
  canReadAndListSync(hydrated: AuthContext, record: RecordEnvelope): boolean {
    const rules = this.deps.rulesStore.rulesForPath(record.path);
    const input = { path: record.path, auth: hydrated, resource: this.deps.hydrateLiveParticipants(record) };
    return (
      rules.authorize({ ...input, method: "get" }).allowed &&
      rules.authorize({ ...input, method: "list", query: { limit: 1 } }).allowed
    );
  }

  async queryRecords(auth: AuthContext, req: QueryRequest): Promise<QueryResponse> {
    const meta = this.deps.assertOrg(auth);
    const hydrated = this.deps.hydrateAuth(auth);
    const query = { ...req, limit: validateQueryLimit(req.limit) };
    await this.deps.ensureQuota(meta, 1);
    return this.finishQueryPage(hydrated, query, this.queryPageSync(hydrated, query));
  }

  /**
   * Perform a bounded free-text substring scan over a single collection inside the Durable Object
   * in ONE RPC, respecting Security Rules (`allow list`), `MAX_QUERY_SCAN_DOCUMENTS`, and cursor
   * pagination.
   */
  async searchRecords(
    auth: AuthContext,
    input: {
      collection: string;
      query: string;
      limit?: number;
      cursor?: string | null;
      explain?: boolean;
    },
  ): Promise<QueryResponse> {
    const meta = this.deps.assertOrg(auth);
    const hydrated = this.deps.hydrateAuth(auth);
    const limit = validateQueryLimit(input.limit, 50);
    const needle = input.query.trim().toLowerCase();
    if (!needle) {
      throw new FlamingoError("INVALID_QUERY", "Search query must be non-empty.");
    }
    const queryReq: QueryRequest = {
      collection: input.collection,
      collectionGroup: false,
      recursive: false,
      limit,
      ...(input.cursor ? { cursor: input.cursor } : {}),
      explain: input.explain ?? true,
    };
    await this.deps.ensureQuota(meta, 1);

    const order = queryOrder(queryReq);
    const boundary = queryReq.cursor == null ? null : decodeQueryCursor(queryReq.cursor, order);
    const { scope, check } = this.authorizeQuerySync(hydrated, queryReq);
    const { matched, rowsScanned, bytesScanned, indexUsed } = this.matchesSync(scope, queryReq, check);
    const ordered = orderedRecords(matched, order, boundary);
    const filtered = ordered.filter(({ record }) => matchesFreeTextRecord(record, needle));
    const pageSlice = filtered.slice(0, limit).map(({ record }) => record);
    const nextCursor = filtered.length > limit ? encodeQueryCursor(filtered[limit - 1]!.key, order) : null;
    return this.finishQueryPage(hydrated, queryReq, {
      pageSlice,
      nextCursor,
      rulesChecked: matched.length,
      rowsScanned,
      bytesScanned,
      indexUsed,
    });
  }

  /** Authorize a query and pick its page, synchronously (one consistent view of the database). */
  queryPageSync(
    hydrated: AuthContext,
    req: QueryRequest,
    onRead?: (docPath: string) => void,
  ): QueryPage {
    const { limit } = req;
    const order = queryOrder(req);
    const boundary = req.cursor == null ? null : decodeQueryCursor(req.cursor, order);
    const page = (matches: ReturnType<typeof orderedRecords<RecordEnvelope>>) => ({
      pageSlice: matches.slice(0, limit).map(({ record }) => record),
      nextCursor: matches.length > limit ? encodeQueryCursor(matches[limit - 1]!.key, order) : null,
    });

    const { scope, check } = this.authorizeQuerySync(hydrated, req, onRead);
    const candidates = this.deps.query.orderedCandidatesSync(scope, req, boundary);
    if (candidates) {
      const matched: RecordEnvelope[] = [];
      for (const batch of candidates.batchesSync(limit + 1)) {
        matched.push(...check(batch));
        if (matched.length > limit) break;
      }
      if (matched.length <= limit) candidates.assertAllRead();
      const { rowsScanned, bytesScanned, indexUsed } = candidates;
      return { ...page(orderedRecords(matched, order)), rulesChecked: matched.length, rowsScanned, bytesScanned, indexUsed };
    }

    const { matched, scoreByPath, rowsScanned, bytesScanned, indexUsed } = this.matchesSync(scope, req, check);
    const scored = matched.map((rec) => {
      const score = scoreByPath.get(rec.path);
      return score !== undefined ? { ...rec, score } : rec;
    });
    return { ...page(orderedRecords(scored, order, boundary)), rulesChecked: matched.length, rowsScanned, bytesScanned, indexUsed };
  }

  /**
   * The documents a query matches, as many as the scan limits let it read: all of them, or the
   * first in its order when an ordered index serves it.
   */
  leadingMatchesSync(hydrated: AuthContext, req: MatchQuery, onRead?: (docPath: string) => void): RecordEnvelope[] {
    const { scope, check } = this.authorizeQuerySync(hydrated, req, onRead);
    const candidates = this.deps.query.orderedCandidatesSync(scope, req);
    if (!candidates) return this.matchesSync(scope, req, check).matched;
    const matched: RecordEnvelope[] = [];
    for (const batch of candidates.batchesSync(req.limit)) matched.push(...check(batch));
    return matched;
  }

  /** Expand a page's assets for the caller and charge the read. */
  async finishQueryPage(
    hydrated: AuthContext,
    req: QueryRequest,
    page: QueryPage,
    origin?: string,
  ): Promise<QueryResponse> {
    const { pageSlice, nextCursor, rulesChecked, rowsScanned, bytesScanned, indexUsed } = page;
    const expanded = await Promise.all(
      pageSlice.map((rec) => this.deps.assetsStore.expandRecordAssets(selectRecordFields(rec, req.select), hydrated, origin)),
    );

    const opsCharged = Math.max(1, expanded.length);
    const quotaRemaining = this.deps.chargeUsageSync(hydrated, "op.read", opsCharged);
    const ops: OperationCounts = {
      read: opsCharged,
      write: 0,
      delete: 0,
      quotaRemaining,
    };

    return {
      records: expanded,
      nextCursor,
      ops,
      ...(req.explain
        ? {
            explain: {
              indexUsed,
              rowsScanned,
              scanLimit: MAX_QUERY_SCAN_DOCUMENTS,
              bytesScanned,
              scanLimitBytes: MAX_QUERY_SCAN_BYTES,
              rulesChecked,
              opsCharged,
            },
          }
        : {}),
    };
  }

  /**
   * Prove a query allowed from its filters alone, before anything is read, so that a denied one
   * never leaks hidden documents, their values or their number (throws `RULE_DENIED`). That proof
   * is what lets a query stop reading at its limit. `check` narrows candidates to the matches,
   * and requires `allow list` to hold for each of them too (rules are not filters).
   */
  private authorizeQuerySync(
    hydrated: AuthContext,
    req: MatchQuery,
    onRead?: (docPath: string) => void,
  ): { scope: QueryScope; check: (candidates: readonly RecordEnvelope[]) => RecordEnvelope[] } {
    const scope = queryScopeOf(req);
    validateQueryWhere(req.where);
    const collectionPath = scope.kind === "collection" ? scope.collectionPath : null;
    const rulesScope =
      scope.kind === "collection" ? scope.collectionPath : scope.kind === "group" ? scope.collectionId : scope.prefix;
    const rules = this.deps.rulesStore.rulesForPath(req.collection);
    const query = { limit: req.limit, orderBy: req.orderBy, where: req.where };
    const reads = onRead ? { onRead } : {};
    rules.assertQueryAllowed({
      auth: hydrated,
      scope: rulesScope,
      collectionPath,
      ...(scope.kind === "collection" ? {} : { span: scope }),
      documents: [],
      query,
      ...reads,
    });
    // Comments have rules of their own, which a wider query's proof does not cover.
    const mayHoldComments = !isCommentsPath(req.collection) && scope.kind !== "collection";
    const check = (candidates: readonly RecordEnvelope[]) => {
      const matched = candidates.map((rec) => this.deps.hydrateLiveParticipants(rec)).filter((rec) => matchesWhere(rec, req.where));
      if (matched.length > 0) rules.assertQueryDocumentsAllowed({ auth: hydrated, scope: rulesScope, documents: matched, query, ...reads });
      for (const rec of mayHoldComments ? matched.filter(({ path }) => isCommentsPath(path)) : []) {
        this.deps.rulesStore.rulesForPath(rec.path).assertAllowed({
          method: "list",
          path: rec.path,
          auth: hydrated,
          resource: rec,
          query: { limit: req.limit, orderBy: req.orderBy },
          ...reads,
        });
      }
      return matched;
    };
    return { scope, check };
  }

  /** Every document a query matches (from its collection, group, subtree, full-text or vector candidates). */
  private matchesSync(scope: QueryScope, req: MatchQuery, check: (candidates: readonly RecordEnvelope[]) => RecordEnvelope[]) {
    const { candidates, scoreByPath, indexUsed, bytesScanned } = this.deps.query.candidatesSync(scope, req);
    return { matched: check(candidates), scoreByPath, rowsScanned: candidates.length, bytesScanned, indexUsed };
  }

  async watchRecords(auth: AuthContext, req: RecordsWatchRequest): Promise<RecordsWatchResponse> {
    return this.deps.liveQuery.watchRecords(auth, req);
  }
}

function matchesFreeTextRecord(record: RecordEnvelope, needleLower: string): boolean {
  if (record.id.toLowerCase().includes(needleLower)) return true;
  if (record.path.toLowerCase().includes(needleLower)) return true;
  return JSON.stringify(record.data ?? {}).toLowerCase().includes(needleLower);
}

function encodeQueryCursor(key: QueryKey, order: QueryOrder): string {
  return toBase64Url(new TextEncoder().encode(JSON.stringify({ v: 2, order, ...key })));
}

function decodeQueryCursor(cursor: string, order: QueryOrder): QueryKey {
  try {
    const bytes = fromBase64Url(cursor);
    const key = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (
      key.v === 2 && typeof key.path === "string" && parseDocumentPath(key.path).documentPath === key.path &&
      Array.isArray(key.values) && key.values.length === order.length &&
      key.values.every((v: unknown) => v === null || typeof v === "string" || typeof v === "boolean" || Number.isFinite(v)) &&
      JSON.stringify(key.order) === JSON.stringify(order) && toBase64Url(bytes) === cursor
    ) return key;
  } catch {
    // Report malformed encodings, JSON and paths through the same query error.
  }
  throw new FlamingoError("INVALID_QUERY", "Invalid cursor for this query order.", {
    hint: "Use nextCursor from the previous page of this query, or omit cursor to start over.",
  });
}
