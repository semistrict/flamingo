import type {
  AuthContext,
  LiveQueryOverflowReason,
  LiveQueryServerFrame,
  OrderByClause,
  QueryRequest,
  QueryResponse,
  QueryWhere,
  RecordEnvelope,
  UsageMetric,
} from "@flamingo/protocol";
import type { DatabaseRules } from "@flamingo/core";
import type { Env } from "../../env.ts";
import type { ChangeLog } from "../change-log.ts";
import type { ColumnCodec, DataCodec } from "../data-codec.ts";
import type { DatabaseQuery } from "../database-query.ts";
import type { LiveSocketAuth, WsAttachment } from "../live-socket-auth.ts";
import type { PageViews } from "../page-views.ts";

export const LIVE_QUERY_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _live_subscriptions (
    socket_id TEXT NOT NULL,
    sub_id TEXT NOT NULL,
    collection_path TEXT NOT NULL,
    collection_group INTEGER NOT NULL DEFAULT 0,
    recursive INTEGER NOT NULL DEFAULT 0,
    max_events_per_sec INTEGER NOT NULL DEFAULT 250,
    query_hash TEXT NOT NULL,
    filter_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    after_seq INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (socket_id, sub_id)
  );
  CREATE INDEX IF NOT EXISTS idx_live_subs_col ON _live_subscriptions (collection_path);

  CREATE TABLE IF NOT EXISTS _live_sub_deps (
    socket_id TEXT NOT NULL,
    sub_id TEXT NOT NULL,
    dep_path TEXT NOT NULL,
    PRIMARY KEY (socket_id, sub_id, dep_path)
  );
  CREATE INDEX IF NOT EXISTS idx_live_sub_deps_dep ON _live_sub_deps (dep_path);

  CREATE TABLE IF NOT EXISTS _live_sub_members (
    socket_id TEXT NOT NULL,
    sub_id TEXT NOT NULL,
    record_path TEXT NOT NULL,
    PRIMARY KEY (socket_id, sub_id, record_path)
  );

  CREATE TABLE IF NOT EXISTS _live_sockets (
    socket_id TEXT PRIMARY KEY,
    auth_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
`;

export const LIVE_QUERY_COLUMN_MIGRATIONS: ReadonlyArray<readonly [string, string, string]> = [
  ["_live_subscriptions", "after_seq", "INTEGER NOT NULL DEFAULT 0"],
];

export interface LiveQueryMeta {
  orgId: string;
  databaseId: string;
  seq: number;
}

/** A query's authorized page, before asset expansion. */
export interface LiveQueryPage {
  pageSlice: RecordEnvelope[];
  nextCursor: string | null;
  rulesChecked: number;
  rowsScanned: number;
  bytesScanned: number;
  indexUsed: string;
}

export interface LiveQueryChange {
  collectionPath: string;
  collectionName: string;
  seq: number;
  before: RecordEnvelope | null;
  after: RecordEnvelope | null;
  clientMutationId?: string;
}

export interface DatabaseLiveQueryDependencies {
  /** Durable Object WebSocket hibernation primitives only (never full ctx or DatabaseDO). */
  sql: SqlStorage;
  getWebSockets(): WebSocket[];
  acceptWebSocket(ws: WebSocket, tags?: string[]): void;
  /** Worker bindings needed for WebSocket `op: "auth"` and MemberDO grant refresh. */
  env: Env;
  /** Existing DO sub-stores reused by LiveQuery and `watchRecords`. */
  codec: Pick<DataCodec, "column">;
  changeLog: Pick<ChangeLog, "minSeqSync" | "rangeSync">;
  query: Pick<DatabaseQuery, "candidatesSync">;
  views: Pick<PageViews, "receive" | "disconnected">;
  /** Narrow DatabaseDO metadata, auth, rules, record, and quota callbacks. */
  getMetaSync(): LiveQueryMeta | null;
  getMetaOrThrow(): LiveQueryMeta;
  assertOrg(auth: AuthContext): LiveQueryMeta;
  assertNotImportingSync(auth: AuthContext | null): void;
  hydrateAuth(auth: AuthContext): AuthContext;
  rolesForAuth(auth: AuthContext): string[];
  getPrincipalRolesSync(principalId: string, teamIds?: string[]): string[];
  ensureQuota(meta: LiveQueryMeta, neededOps: number): Promise<void>;
  chargeUsageSync(auth: AuthContext, metric: UsageMetric, units: number, deductFromOpLease?: boolean): number;
  rules(): DatabaseRules;
  rulesForPath(path: string): DatabaseRules;
  getRecordSync(docPath: string): RecordEnvelope | null;
  hydrateLiveParticipants(record: RecordEnvelope): RecordEnvelope;
  expandRecordAssets(record: RecordEnvelope, auth: AuthContext, origin?: string): Promise<RecordEnvelope>;
  queryPageSync(hydrated: AuthContext, req: QueryRequest, onRead?: (docPath: string) => void): LiveQueryPage;
  finishQueryPage(hydrated: AuthContext, req: QueryRequest, page: LiveQueryPage, origin?: string): Promise<QueryResponse>;
  findAuthorizedQueryMatchesSync(
    hydrated: AuthContext,
    req: Pick<QueryRequest, "collection" | "collectionGroup" | "recursive" | "where" | "search" | "vector" | "orderBy" | "limit">,
    onRead?: (docPath: string) => void,
  ): { matched: RecordEnvelope[]; scoreByPath: Map<string, number>; rowsScanned: number; bytesScanned: number; indexUsed: string };
}

export const DEFAULT_SUB_MAX_EVENTS_PER_SEC = 250;
export const SUB_RATE_WINDOW_MS = 1_000;

/**
 * Worker-set header marking a WebSocket upgrade with no initial credentials that must
 * authenticate via an in-band `{ op: "auth", token }` frame within `PENDING_AUTH_TIMEOUT_MS`.
 */
export const PENDING_AUTH_HEADER = "X-Flamingo-Pending-Auth";
export const PENDING_AUTH_TIMEOUT_MS = 10_000;

/** `_meta` key holding the monotonic seq floor set whenever Security Rules or database roles change. */
export const ACCESS_RESYNC_SEQ_META_KEY = "access_resync_seq";

/**
 * Atomically advance `_meta.seq` by 1 and record `access_resync_seq = newSeq` inside the caller's
 * SQLite transaction so any client resuming an `afterSeq` cursor older than this rules/roles change
 * is forced to resync from a fresh snapshot (evicting revoked documents) without looping once caught up.
 */
export function bumpAccessResyncSeqSync(sql: SqlStorage): number {
  const row = sql
    .exec<{ v: string }>("SELECT v FROM _meta WHERE k = 'seq'")
    .toArray()[0];
  const currentSeq = Number(row?.v ?? "0");
  const nextSeq = (Number.isFinite(currentSeq) ? currentSeq : 0) + 1;
  sql.exec("INSERT OR REPLACE INTO _meta (k, v) VALUES ('seq', ?)", String(nextSeq));
  sql.exec(
    "INSERT OR REPLACE INTO _meta (k, v) VALUES (?, ?)",
    ACCESS_RESYNC_SEQ_META_KEY,
    String(nextSeq),
  );
  return nextSeq;
}

/** Read the current rules/roles access-resync seq floor from `_meta` (`null` if never bumped). */
export function readAccessResyncSeqSync(sql: SqlStorage): number | null {
  const row = sql
    .exec<{ v: string }>("SELECT v FROM _meta WHERE k = ?", ACCESS_RESYNC_SEQ_META_KEY)
    .toArray()[0];
  if (!row) return null;
  const parsed = Number(row.v);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** A subscription whose initial snapshot or `afterSeq` replay is still being sent: its live events wait here. */
export interface PendingSnapshot {
  seq: number;
  frames: LiveQueryServerFrame[];
}

export interface SubRateState {
  windowStartMs: number;
  sentInWindow: number;
  skippedInWindow: number;
  reportedSkipped: number;
  lastSkippedSeq: number;
}

export interface SubscriptionFilter {
  where?: QueryWhere;
  orderBy?: OrderByClause[];
  limit?: number;
}

export interface DispatchFilter {
  onlySocketId?: string;
  onlySubId?: string;
  replay?: boolean;
  pendingSnapshot?: PendingSnapshot;
}

export interface BatchOverflowEntry {
  ws: WebSocket;
  subId: string;
  maxPerSec: number;
  skippedInBatch: number;
  lastSeq: number;
}

export type LiveSocketMode = "inspector" | "site";

export type LiveSocketAttachment = WsAttachment & {
  mode?: LiveSocketMode;
  pendingAuth?: boolean;
  authDeadlineMs?: number;
  enforceRules?: boolean;
  defaultSessionId?: string;
};

export interface SocketTarget {
  ws: WebSocket;
  att: LiveSocketAttachment;
}

export interface SubIdentity {
  socket_id: string;
  sub_id: string;
  max_events_per_sec: number;
}

export type SubRow = {
  socket_id: string;
  sub_id: string;
  max_events_per_sec: number;
  query_hash: SqlStorageValue;
  filter_json: SqlStorageValue;
  after_seq: number;
};

export type DepSubRow = {
  socket_id: string;
  sub_id: string;
  max_events_per_sec: number;
  collection_path: string;
  collection_group: number;
  recursive: number;
  filter_json: SqlStorageValue;
  after_seq: number;
};

/** Narrow structural interface for `LiveWatch` to avoid a type cycle with `live-watch.ts`. */
export interface LiveWatchNotifier {
  readonly hasWaiters: boolean;
  notifyWaiters(changes: readonly LiveQueryChange[]): Promise<void>;
}

export type DispatchChangesFn = (changes: readonly LiveQueryChange[], filter?: DispatchFilter) => Promise<boolean>;

/** Shared internal state passed to `live-query/` submodules. */
export interface LiveQueryContext {
  readonly deps: DatabaseLiveQueryDependencies;
  readonly auth: LiveSocketAuth;
  readonly watch: LiveWatchNotifier;
  readonly subscriptionQueryHash: ColumnCodec;
  readonly subscriptionFilter: ColumnCodec;
  readonly subRateState: Map<string, SubRateState>;
  readonly pendingSnapshots: Map<string, PendingSnapshot>;
}

export function overflowFrame(
  subId: string,
  seq: number,
  skipped: number,
  reason: LiveQueryOverflowReason,
  message: string,
): LiveQueryServerFrame {
  return { op: "overflow", subId, seq, skipped, reason, code: "SUBSCRIPTION_OVERFLOW", message, resyncRequired: true };
}
