import {
  FlamingoError,
  isCommentsPath,
  MAX_QUERY_SCAN_BYTES,
  MAX_QUERY_SCAN_DOCUMENTS,
  orderedRecords,
  parseDocumentPath,
  queryOrder,
  RESERVED_COMMENTS_COLLECTION,
  RESERVED_PAGES_COLLECTION,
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
  extractQueryStringFieldValues,
  fromBase64Url,
  isDatabaseOwner,
  matchesWhere,
  selectRecordFields,
  toBase64Url,
  type QueryScope,
} from "@flamingo/core";
import type { DatabaseAssetsStore } from "./database-assets.ts";
import type { DatabaseLiveQuery } from "./database-live-query.ts";
import { queryScopeOf, type DatabaseQuery } from "./database-query.ts";
import { isLegacyExtPath, type DatabaseRulesStore } from "./database-rules.ts";
import type { DatabaseSitesStore } from "./database-sites.ts";
import type { RecordStore } from "./record-store.ts";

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

export interface DatabaseQueryRunnerDependencies {
  /** Document store for loading `flamingo:pages` when checking `flamingo:comments` page access. */
  records: Pick<RecordStore, "whereSync">;
  /** Candidate planner/scanner for collection, group, subtree, FTS, and vector queries. */
  query: Pick<DatabaseQuery, "candidatesSync">;
  /** Assets sub-store for expanding `$asset` download URLs on returned documents. */
  assetsStore: Pick<DatabaseAssetsStore, "expandRecordAssets">;
  /** Security Rules sub-store for per-path `get` and `list` authorization. */
  rulesStore: Pick<DatabaseRulesStore, "rulesForPath">;
  /** Sites sub-store for `flamingo:comments` route resolution and page-access gating. */
  sitesStore: Pick<
    DatabaseSitesStore,
    "resolveCommentRouteSync" | "assertCommentsPageAccessSync" | "assertUnrestrictedCommentsPagesSync"
  >;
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
    if (isCommentsPath(parsed.documentPath)) {
      if (rec) {
        const route = this.deps.sitesStore.resolveCommentRouteSync(parsed.documentPath, rec.data);
        this.deps.sitesStore.assertCommentsPageAccessSync(hydrated, route, { path: parsed.documentPath, method: "get" });
      } else {
        const segs = parsed.documentPath.split("/");
        if (segs.length >= 3) {
          const parentRoute = this.deps.sitesStore.resolveCommentRouteSync(parsed.documentPath, null);
          this.deps.sitesStore.assertCommentsPageAccessSync(hydrated, parentRoute, {
            path: parsed.documentPath,
            method: "get",
          });
        } else {
          this.deps.sitesStore.assertCommentsPageAccessSync(hydrated, null, {
            path: parsed.documentPath,
            method: "get",
            anyReadablePage: true,
          });
        }
      }
    }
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
    const { matched, scoreByPath, rowsScanned, bytesScanned, indexUsed } = this.findAuthorizedQueryMatchesSync(
      hydrated,
      queryReq,
    );
    const scored = matched.map((rec) => {
      const score = scoreByPath.get(rec.path);
      return score !== undefined ? { ...rec, score } : rec;
    });
    const ordered = orderedRecords(scored, order, boundary);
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
    const { matched, scoreByPath, rowsScanned, bytesScanned, indexUsed } = this.findAuthorizedQueryMatchesSync(
      hydrated,
      req,
      onRead,
    );
    const scored = matched.map((rec) => {
      const score = scoreByPath.get(rec.path);
      return score !== undefined ? { ...rec, score } : rec;
    });
    const ordered = orderedRecords(scored, order, boundary);
    const pageSlice = ordered.slice(0, limit).map(({ record }) => record);
    const nextCursor = ordered.length > limit ? encodeQueryCursor(ordered[limit - 1]!.key, order) : null;
    return { pageSlice, nextCursor, rulesChecked: matched.length, rowsScanned, bytesScanned, indexUsed };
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
   * Find every document a query matches (collection, collection group, subtree, full-text or
   * vector candidates narrowed by `where`) and require `allow list` to hold for all of them
   * (rules are not filters; throws `RULE_DENIED` otherwise).
   */
  findAuthorizedQueryMatchesSync(
    hydrated: AuthContext,
    req: Pick<
      QueryRequest,
      "collection" | "collectionGroup" | "recursive" | "where" | "search" | "vector" | "orderBy" | "limit"
    >,
    onRead?: (docPath: string) => void,
  ): { matched: RecordEnvelope[]; scoreByPath: Map<string, number>; rowsScanned: number; bytesScanned: number; indexUsed: string } {
    const scope = queryScopeOf(req);
    validateQueryWhere(req.where);
    const collectionPath = scope.kind === "collection" ? scope.collectionPath : null;
    const rulesScope =
      scope.kind === "collection" ? scope.collectionPath : scope.kind === "group" ? scope.collectionId : scope.prefix;
    const rules = this.deps.rulesStore.rulesForPath(req.collection);
    const queryAuth = { limit: req.limit, orderBy: req.orderBy, where: req.where };
    // Statically prove query authorization BEFORE reading candidates so denied queries never leak
    // hidden document existence, values, or scan limits.
    rules.assertQueryAllowed({
      auth: hydrated,
      scope: rulesScope,
      collectionPath,
      ...(scope.kind === "collection" ? {} : { span: scope }),
      documents: [],
      query: queryAuth,
      ...(onRead ? { onRead } : {}),
    });
    const isOwnerOrBinding = isDatabaseOwner(hydrated) || Boolean(hydrated.bindingId);
    let cachedPages: RecordEnvelope[] | null = null;
    let threadRouteCache: Map<string, string | null> | null = null;
    if (!isOwnerOrBinding) {
      if (isCommentsPath(req.collection)) {
        cachedPages = this.deps.records.whereSync("collection_path = ?", [RESERVED_PAGES_COLLECTION]);
        threadRouteCache = new Map<string, string | null>();
        const colSegs = req.collection.replace(/^\/+|\/+$/g, "").split("/");
        if (colSegs.length >= 2) {
          const parentRoute = this.deps.sitesStore.resolveCommentRouteSync(
            `${RESERVED_COMMENTS_COLLECTION}/${colSegs[1]!}/_`,
            null,
            undefined,
            threadRouteCache,
          );
          this.deps.sitesStore.assertCommentsPageAccessSync(hydrated, parentRoute, {
            path: req.collection,
            method: "list",
            cachedPages,
            onRead,
          });
        } else if (scope.kind !== "collection") {
          this.deps.sitesStore.assertUnrestrictedCommentsPagesSync(hydrated, {
            path: req.collection,
            method: "list",
            cachedPages,
            onRead,
            hint: "Rules are not filters: query `flamingo:comments` with an exact `where: { route }` filter for a page you may read, then retry.",
          });
        } else {
          const scopedRoutes = extractQueryStringFieldValues(req.where, "route");
          if (scopedRoutes.some((r) => r === null)) {
            this.deps.sitesStore.assertUnrestrictedCommentsPagesSync(hydrated, {
              path: req.collection,
              method: "list",
              cachedPages,
              onRead,
              hint: "Rules are not filters: constrain the query (e.g. with a `where` filter on `route`) so every matching comment belongs to a page you may read, then retry.",
            });
          } else {
            for (const scopedRoute of scopedRoutes) {
              this.deps.sitesStore.assertCommentsPageAccessSync(hydrated, scopedRoute, {
                path: req.collection,
                method: "list",
                cachedPages,
                onRead,
              });
            }
          }
        }
      } else if (scope.kind !== "collection" && spanOverlapsComments(scope)) {
        cachedPages = this.deps.records.whereSync("collection_path = ?", [RESERVED_PAGES_COLLECTION]);
        this.deps.sitesStore.assertUnrestrictedCommentsPagesSync(hydrated, {
          path: req.collection,
          method: "list",
          cachedPages,
          onRead,
          hint: "Rules are not filters: constrain the query so it does not span comments on pages you may not read, then retry.",
        });
      }
    }
    const { candidates, scoreByPath, indexUsed, bytesScanned } = this.deps.query.candidatesSync(scope, req);
    const matched = candidates.map((rec) => this.deps.hydrateLiveParticipants(rec)).filter((rec) => matchesWhere(rec, req.where));
    if (matched.length > 0) {
      rules.assertQueryDocumentsAllowed({
        auth: hydrated,
        scope: rulesScope,
        documents: matched,
        query: queryAuth,
        ...(onRead ? { onRead } : {}),
      });
    }
    if (isCommentsPath(req.collection)) {
      if (!isOwnerOrBinding) {
        const pages = cachedPages ?? this.deps.records.whereSync("collection_path = ?", [RESERVED_PAGES_COLLECTION]);
        const routeCache = threadRouteCache ?? new Map<string, string | null>();
        for (const rec of matched) {
          if (!isCommentsPath(rec.path)) continue;
          const route = this.deps.sitesStore.resolveCommentRouteSync(rec.path, rec.data, undefined, routeCache);
          this.deps.sitesStore.assertCommentsPageAccessSync(hydrated, route, {
            path: req.collection,
            method: "list",
            cachedPages: pages,
            onRead,
            hint: "Rules are not filters: constrain the query (e.g. with a `where` filter on `route`) so every matching comment belongs to a page you may read, then retry.",
          });
        }
      }
    } else if (scope.kind !== "collection") {
      for (const rec of matched) {
        if (isLegacyExtPath(rec.path)) {
          this.deps.rulesStore.rulesForPath(rec.path).assertAllowed({
            method: "list",
            path: rec.path,
            auth: hydrated,
            resource: rec,
            query: { limit: req.limit, orderBy: req.orderBy },
            ...(onRead ? { onRead } : {}),
          });
        } else if (isCommentsPath(rec.path)) {
          this.deps.rulesStore.rulesForPath(rec.path).assertAllowed({
            method: "list",
            path: rec.path,
            auth: hydrated,
            resource: rec,
            query: { limit: req.limit, orderBy: req.orderBy },
            ...(onRead ? { onRead } : {}),
          });
          if (!isOwnerOrBinding) {
            cachedPages ??= this.deps.records.whereSync("collection_path = ?", [RESERVED_PAGES_COLLECTION]);
            threadRouteCache ??= new Map<string, string | null>();
            const route = this.deps.sitesStore.resolveCommentRouteSync(rec.path, rec.data, undefined, threadRouteCache);
            this.deps.sitesStore.assertCommentsPageAccessSync(hydrated, route, {
              path: req.collection,
              method: "list",
              cachedPages,
              onRead,
              hint: "Rules are not filters: constrain the query so every matching comment belongs to a page you may read, then retry.",
            });
          }
        }
      }
    }
    return { matched, scoreByPath, rowsScanned: candidates.length, bytesScanned, indexUsed };
  }

  async watchRecords(auth: AuthContext, req: RecordsWatchRequest): Promise<RecordsWatchResponse> {
    return this.deps.liveQuery.watchRecords(auth, req);
  }
}

function spanOverlapsComments(scope: QueryScope): boolean {
  if (scope.kind === "subtree") {
    return scope.prefix === "*" || scope.prefix === "" || isCommentsPath(scope.prefix);
  }
  if (scope.kind === "group") {
    return (
      scope.collectionId === RESERVED_COMMENTS_COLLECTION ||
      scope.collectionId === "replies" ||
      scope.collectionId === "reactions"
    );
  }
  return false;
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
