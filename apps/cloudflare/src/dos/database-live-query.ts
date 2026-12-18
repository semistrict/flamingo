import {
  createId, DEFAULT_LIVE_QUERY_LIMIT, FlamingoError, LiveQueryClientFrameSchema, MAX_LIVE_QUERY_LIMIT,
  orderedRecords, parseCollectionPath, queryOrder, toFlamingoError, validateLiveQueryLimit,
  type AuthContext, type LiveQueryClientFrame, type LiveQueryEventType, type LiveQueryServerFrame,
  type MemberContext, type OrderByClause, type PresenceViewer, type QueryRequest, type QueryResponse,
  type QueryWhere, type RecordEnvelope, type RecordsWatchRequest, type RecordsWatchResponse, type UsageMetric,
} from "@flamingo/protocol";
import {
  classifyMembershipChange, computeQueryHash, isAuthenticatedOrgMember,
  matchesSubtreePrefix, matchesWhere, type DatabaseRules,
} from "@flamingo/core";
import type { Env } from "../env.ts";
import { jsonError } from "../http.ts";
import { BINDING_SOCKET_HEADER, PRE_AUTH_HEADER } from "../realtime-headers.ts";
import type { ChangeLog } from "./change-log.ts";
import type { ColumnCodec, DataCodec } from "./data-codec.ts";
import { queryScopeOf, type DatabaseQuery } from "./database-query.ts";
import type { PageViews } from "./page-views.ts";
import { LiveSocketAuth, sendWsFrame, validLiveFilter, type WsAttachment } from "./live-socket-auth.ts";
import { LiveWatch } from "./live-watch.ts";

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
  ensureExtensionLoaded(meta: LiveQueryMeta, path: string): Promise<void>;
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

const DEFAULT_SUB_MAX_EVENTS_PER_SEC = 250;
const SUB_RATE_WINDOW_MS = 1_000;

/** A subscription whose initial snapshot is still being sent: its live events wait here. */
interface PendingSnapshot { seq: number; frames: LiveQueryServerFrame[] }
interface SubRateState { windowStartMs: number; sentInWindow: number; skippedInWindow: number; reportedSkipped: number; lastSkippedSeq: number }
interface SubscriptionFilter { where?: QueryWhere; orderBy?: OrderByClause[]; limit?: number }
interface DispatchFilter { onlySocketId?: string; onlySubId?: string; replay?: boolean }
interface BatchOverflowEntry { ws: WebSocket; subId: string; maxPerSec: number; skippedInBatch: number; lastSeq: number }
interface SocketTarget { ws: WebSocket; att: WsAttachment }
interface SubIdentity { socket_id: string; sub_id: string; max_events_per_sec: number }
type SubRow = { socket_id: string; sub_id: string; max_events_per_sec: number; query_hash: SqlStorageValue; filter_json: SqlStorageValue; after_seq: number };
type DepSubRow = { socket_id: string; sub_id: string; max_events_per_sec: number; collection_path: string; collection_group: number; recursive: number; filter_json: SqlStorageValue; after_seq: number };

function overflowFrame(
  subId: string,
  seq: number,
  skipped: number,
  reason: "rate_limit" | "backlog_expired",
  message: string,
): LiveQueryServerFrame {
  return { op: "overflow", subId, seq, skipped, reason, code: "SUBSCRIPTION_OVERFLOW", message, resyncRequired: true };
}

/**
 * Hibernating WebSocket LiveQuery engine and `watchRecords` façade for `DatabaseDO`:
 * manages subscription persistence (`_live_subscriptions`, `_live_sub_deps`, `_live_sub_members`),
 * `queryHash`-deduplicated 5-event dispatch, Security Rules dependency re-evaluation,
 * per-subscription rate limiting, presence, and long-poll watches.
 */
export class DatabaseLiveQuery {
  private readonly auth: LiveSocketAuth;
  private readonly watch: LiveWatch;
  private readonly subscriptionQueryHash: ColumnCodec;
  private readonly subscriptionFilter: ColumnCodec;
  private readonly subRateState = new Map<string, SubRateState>();
  private readonly pendingSnapshots = new Map<string, PendingSnapshot>();
  private dispatchChain: Promise<void> = Promise.resolve();

  constructor(private readonly deps: DatabaseLiveQueryDependencies) {
    this.subscriptionQueryHash = deps.codec.column("_live_subscriptions", "query_hash");
    this.subscriptionFilter = deps.codec.column("_live_subscriptions", "filter_json");
    this.auth = new LiveSocketAuth({ ...deps, socketAuthColumn: deps.codec.column("_live_sockets", "auth_json") });
    this.watch = new LiveWatch({ ...deps, socketAuth: this.auth });
  }

  watchRecords(auth: AuthContext, req: RecordsWatchRequest): Promise<RecordsWatchResponse> {
    return this.watch.watchRecords(auth, req);
  }

  listPresenceSync(): PresenceViewer[] {
    return this.auth.listPresenceSync();
  }

  /** Delete all LiveQuery tables and in-memory state when a database is purged. */
  purgeSync(): void {
    this.deps.sql.exec(`
      DELETE FROM _live_subscriptions;
      DELETE FROM _live_sub_deps;
      DELETE FROM _live_sub_members;
      DELETE FROM _live_sockets;
    `);
    this.subRateState.clear();
    this.pendingSnapshots.clear();
    this.auth.clearCache();
    this.watch.resolveAll("timeout");
  }

  /**
   * Close every LiveQuery socket (1012, service restart) once a rollback has replaced, or is about
   * to replace, what their subscriptions were built from: clients reconnect and subscribe afresh.
   */
  closeAllSocketsForRollback(): void {
    for (const ws of this.deps.getWebSockets()) {
      try {
        ws.close(1012, "Database rolled back to a checkpoint");
      } catch {
        // Already closed.
      }
    }
    this.watch.resolveAll("timeout");
  }

  /** Refuse a LiveQuery frame that arrived while the data keys could not be made usable. */
  refuseFrame(ws: WebSocket, message: string | ArrayBuffer, err: unknown): void {
    let subId: string | undefined;
    try {
      const frame = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message)) as { subId?: unknown };
      if (typeof frame.subId === "string") subId = frame.subId;
    } catch {
      // Not JSON: the error has no subscription.
    }
    const error = toFlamingoError(err);
    sendWsFrame(ws, { op: "error", ...(subId ? { subId } : {}), code: error.code, message: error.message, hint: error.hint });
  }

  /* ----------------------------- WebSocket Lifecycle ----------------------------- */

  async handleFetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    const meta = this.deps.getMetaOrThrow();
    try {
      this.deps.assertNotImportingSync(null);
    } catch (err) {
      return jsonError(err);
    }
    const preAuthHeader = request.headers.get(PRE_AUTH_HEADER);
    // Only the code runner names a binding (trusted server access): a socket is one only when the
    // code runner opens it for a binding's watch (`this.env.DB.watch`); the public realtime route
    // strips that header from what clients send.
    const bindingSocket = request.headers.get(BINDING_SOCKET_HEADER) === "1";
    const parsedPreAuth = preAuthHeader ? (JSON.parse(preAuthHeader) as AuthContext) : null;
    const preAuth = parsedPreAuth
      ? ({ ...parsedPreAuth, bindingId: bindingSocket ? (parsedPreAuth.bindingId ?? null) : null } satisfies AuthContext)
      : null;
    if (!preAuth || preAuth.orgId !== meta.orgId || !isAuthenticatedOrgMember(preAuth)) {
      return jsonError(
        new FlamingoError("UNAUTHENTICATED", "A signed-in member of this organization is required for realtime connections."),
      );
    }
    try {
      this.deps.assertOrg(preAuth);
    } catch (err) {
      return jsonError(err);
    }
    if (!preAuth.scopes.includes("*") && !preAuth.scopes.includes("data:read")) {
      return jsonError(
        new FlamingoError("FORBIDDEN_SCOPE", "This token lacks the 'data:read' scope.", { details: { requiredScope: "data:read" } }),
      );
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    const socketId = createId("key");

    this.auth.pruneDeadSocketsSync();
    this.deps.acceptWebSocket(server, [socketId]);
    const attachment: WsAttachment = {
      socketId,
      orgId: meta.orgId,
      connectedAt: Date.now(),
      origin: new URL(request.url).origin,
    };
    server.serializeAttachment(attachment);
    // The verified caller, in full (claims included): rules see the same `request.auth` as over HTTP.
    this.auth.storeSocketAuthSync(socketId, preAuth);
    return new Response(null, { status: 101, webSocket: client });
  }

  async handleMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment = ws.deserializeAttachment() as WsAttachment | null;
    if (!attachment) return;

    const text = typeof message === "string" ? message : new TextDecoder().decode(message);
    let frame: LiveQueryClientFrame;
    try {
      frame = JSON.parse(text) as LiveQueryClientFrame;
    } catch {
      sendWsFrame(ws, { op: "error", code: "INVALID_QUERY", message: "Invalid JSON frame." });
      return;
    }

    if (!frame || typeof frame !== "object") {
      sendWsFrame(ws, { op: "error", code: "INVALID_QUERY", message: "Expected a JSON frame object." });
      return;
    }
    if (frame.op === "ping") {
      sendWsFrame(ws, { op: "pong" });
      return;
    }

    if (attachment.view || String(frame?.op).startsWith("view_")) {
      try {
        const viewer = await this.auth.refreshSocketMemberAuth(attachment, this.deps.getMetaOrThrow().databaseId);
        // A parallel message may have completed while the grant was being checked.
        this.deps.views.receive(ws, ws.deserializeAttachment() as WsAttachment, frame, viewer);
      } catch (err) {
        const flg = toFlamingoError(err);
        sendWsFrame(ws, { op: "error", code: flg.code, message: flg.message, hint: flg.hint });
        ws.close(1008, "View unavailable");
      }
      return;
    }

    if (frame.op === "auth") {
      await this.auth.handleAuthFrame(ws, attachment, frame, (socketId) => this.clearSocketSubscriptionsSync(socketId));
      return;
    }
    if (frame.op === "presence") {
      await this.auth.handlePresenceFrame(ws, attachment, frame);
      return;
    }
    if (frame.op === "unsubscribe") {
      this.deps.sql.exec("DELETE FROM _live_subscriptions WHERE socket_id = ? AND sub_id = ?", attachment.socketId, frame.subId);
      this.clearLiveSubTrackingSync(attachment.socketId, frame.subId);
      this.subRateState.delete(`${attachment.socketId}:${frame.subId}`);
      this.pendingSnapshots.delete(`${attachment.socketId}:${frame.subId}`);
      sendWsFrame(ws, { op: "unsubscribed", subId: frame.subId });
      return;
    }
    if (frame.op === "subscribe") {
      await this.handleSubscribeFrame(ws, attachment, frame);
    }
  }

  private async handleSubscribeFrame(
    ws: WebSocket,
    attachment: WsAttachment,
    frame: Extract<LiveQueryClientFrame, { op: "subscribe" }>,
  ): Promise<void> {
    // Omitted includeInitial has historically meant events only on this socket.
    const parsed = LiveQueryClientFrameSchema.safeParse({
      ...frame,
      includeInitial: frame.includeInitial === undefined ? false : frame.includeInitial,
    });
    const range = `1..${MAX_LIVE_QUERY_LIMIT}`;
    const invalid = (message: string, hint: string) => {
      const error = new FlamingoError("INVALID_QUERY", message, { details: { limitRange: range }, hint });
      sendWsFrame(ws, { op: "error", subId: frame.subId, ...error.toEnvelope().error });
    };
    if (!parsed.success || parsed.data.op !== "subscribe") {
      const issue = parsed.error?.issues[0];
      const field = issue?.path.join(".") || "subscription";
      invalid(
        field === "limit" ? `Subscription limit must be an integer in ${range}.` : `Invalid ${field}: ${issue?.message}`,
        `Correct ${field} and subscribe again. Use an integer limit in ${range}, or omit it for ${DEFAULT_LIVE_QUERY_LIMIT}.`,
      );
      return;
    }
    const subscription = parsed.data;
    if (!validLiveFilter(subscription.where)) {
      invalid("Invalid subscription where filter.", "Use supported filter operators and valid nested $and or $or clauses.");
      return;
    }
    const { recursive: isRecursive, collectionGroup: isGroup } = subscription;
    if (isRecursive && isGroup) {
      invalid("Cannot combine recursive and collectionGroup.", "Choose one subscription scope.");
      return;
    }

    const normalizedCol = isRecursive
      ? subscription.collection.replace(/^\/+|\/+$/g, "") || "*"
      : subscription.collection.replace(/^\/+|\/+$/g, "");
    if (!isRecursive) {
      try {
        const collection = parseCollectionPath(normalizedCol);
        if (isGroup && collection.collectionName !== normalizedCol) {
          invalid("Invalid collection group.", "Use a single collection name for a collection group.");
          return;
        }
      } catch (err) {
        const failure = toFlamingoError(err);
        invalid(failure.message, failure.hint);
        return;
      }
    }
    const maxEventsPerSec = subscription.maxEventsPerSecond ?? DEFAULT_SUB_MAX_EVENTS_PER_SEC;

    // A listener is a query: `allow list` must hold for every matching document before it registers.
    const query = {
      collection: normalizedCol,
      collectionGroup: isGroup,
      recursive: isRecursive,
      where: subscription.where,
      orderBy: subscription.orderBy,
      limit: subscription.limit,
    };
    const sendError = (err: unknown) => {
      const flamingoErr = toFlamingoError(err);
      sendWsFrame(ws, { op: "error", subId: subscription.subId, code: flamingoErr.code, message: flamingoErr.message, hint: flamingoErr.hint });
    };
    const wantsSnapshot = Boolean(subscription.includeInitial) && subscription.afterSeq === undefined;
    try {
      const meta = this.deps.getMetaOrThrow();
      await this.auth.refreshSocketMemberAuth(attachment, meta.databaseId);
      await this.deps.ensureExtensionLoaded(meta, normalizedCol);
      if (wantsSnapshot) await this.deps.ensureQuota(meta, 1);
    } catch (err) {
      sendError(err);
      return;
    }

    // From here to registration nothing awaits: the authorization, the snapshot and its `seq`
    // describe one state of the database, and every later change reaches the subscription.
    let auth: AuthContext;
    try {
      auth = this.auth.liveAuth(attachment);
    } catch (err) {
      sendError(err);
      return;
    }
    const pageRequest: QueryRequest = { ...query, explain: false };
    let page: LiveQueryPage | null = null;
    let initialMatchedPaths: string[] = [];
    const readDeps = new Set<string>();
    const onRead = (depPath: string) => void readDeps.add(depPath);
    try {
      if (wantsSnapshot) {
        page = this.deps.queryPageSync(auth, pageRequest, onRead);
        initialMatchedPaths = page.pageSlice.map((r) => r.path);
      } else {
        initialMatchedPaths = this.deps.findAuthorizedQueryMatchesSync(auth, query, onRead).matched.map((r) => r.path);
      }
    } catch (err) {
      sendError(err);
      return;
    }
    const snapshotSeq = this.deps.getMetaOrThrow().seq;
    const subKey = `${attachment.socketId}:${subscription.subId}`;

    // Live delivery starts after `after_seq`, the state at registration: the snapshot covers
    // everything up to it, and an `afterSeq` resume replays exactly (afterSeq, after_seq].
    const queryHash = computeQueryHash(normalizedCol, isGroup, subscription.where, isRecursive);
    this.deps.sql.exec(
      `INSERT OR REPLACE INTO _live_subscriptions
       (socket_id, sub_id, collection_path, collection_group, recursive, max_events_per_sec, query_hash, filter_json, created_at, after_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      attachment.socketId,
      subscription.subId,
      normalizedCol,
      isGroup ? 1 : 0,
      isRecursive ? 1 : 0,
      maxEventsPerSec,
      this.subscriptionQueryHash.encodeText([attachment.socketId, subscription.subId], queryHash),
      this.subscriptionFilter.encodeJson([attachment.socketId, subscription.subId], {
        where: subscription.where,
        orderBy: subscription.orderBy,
        limit: subscription.limit,
      }),
      Date.now(),
      snapshotSeq,
    );
    this.clearLiveSubTrackingSync(attachment.socketId, subscription.subId);
    this.recordLiveSubDepsSync(attachment.socketId, subscription.subId, readDeps);
    if (wantsSnapshot) {
      for (const recPath of initialMatchedPaths) {
        this.setLiveSubMemberSync(attachment.socketId, subscription.subId, recPath, true);
      }
    }
    this.subRateState.delete(subKey);
    // A new registration under this subId supersedes any snapshot still being prepared for an older one.
    const pending: PendingSnapshot | null = page ? { seq: snapshotSeq, frames: [] } : null;
    if (pending) this.pendingSnapshots.set(subKey, pending);
    else this.pendingSnapshots.delete(subKey);
    sendWsFrame(ws, { op: "subscribed", subId: subscription.subId, queryHash, seq: snapshotSeq });

    if (subscription.afterSeq !== undefined) {
      const meta = this.deps.getMetaOrThrow();
      if (meta.seq > subscription.afterSeq) {
        const minSeq = this.deps.changeLog.minSeqSync();
        if (minSeq === null || subscription.afterSeq < minSeq - 1) {
          const skipped = meta.seq - subscription.afterSeq;
          sendWsFrame(
            ws,
            overflowFrame(
              subscription.subId,
              meta.seq,
              skipped,
              "backlog_expired",
              `Skipped ${skipped} update(s) since seq ${subscription.afterSeq} because the change log compacted. Re-subscribe with includeInitial: true to resync.`,
            ),
          );
          return;
        }
        const replayChanges = this.deps.changeLog.rangeSync(subscription.afterSeq, snapshotSeq).filter((lr) => {
          const docPath = lr.after?.path ?? lr.before?.path ?? "";
          return isRecursive
            ? matchesSubtreePrefix(normalizedCol, docPath)
            : isGroup
              ? lr.collectionName === normalizedCol
              : lr.collectionPath === normalizedCol;
        });
        if (
          replayChanges.length > 0 &&
          (await this.dispatchChanges(replayChanges, {
            onlySocketId: attachment.socketId,
            onlySubId: subscription.subId,
            replay: true,
          }))
        ) {
          return;
        }
      }
      // Replay finished cleanly (or 0 missed changes): confirm cache is caught up to snapshotSeq
      // and seed delivered-member tracking so future related-record changes emit leave/enter.
      for (const recPath of initialMatchedPaths) {
        this.setLiveSubMemberSync(attachment.socketId, subscription.subId, recPath, true);
      }
      sendWsFrame(ws, { op: "synced", subId: subscription.subId, seq: snapshotSeq });
      return;
    }

    if (page && pending) {
      try {
        const initial = await this.deps.finishQueryPage(auth, pageRequest, page, attachment.origin);
        // Superseded (re-subscribed or unsubscribed) while expanding: this snapshot is obsolete.
        if (this.pendingSnapshots.get(subKey) !== pending) return;
        sendWsFrame(ws, {
          op: "snapshot",
          subId: subscription.subId,
          seq: snapshotSeq,
          records: initial.records,
          ...(initial.nextCursor ? { truncated: true } : {}),
        });
        for (const queued of pending.frames) sendWsFrame(ws, queued);
        this.pendingSnapshots.delete(subKey);
      } catch (err) {
        if (this.pendingSnapshots.get(subKey) !== pending) return;
        this.pendingSnapshots.delete(subKey);
        this.deps.sql.exec("DELETE FROM _live_subscriptions WHERE socket_id = ? AND sub_id = ?", attachment.socketId, subscription.subId);
        this.clearLiveSubTrackingSync(attachment.socketId, subscription.subId);
        sendError(err);
      }
    }
  }

  /** Forget a socket's subscriptions and caller; `chargeUsage: false` when its caller cannot be read. */
  cleanupSocket(ws: WebSocket, chargeUsage = true): void {
    this.deps.views.disconnected(ws);
    const attachment = ws.deserializeAttachment() as WsAttachment | null;
    if (!attachment) return;
    this.clearSocketSubscriptionsSync(attachment.socketId);
    const durationSec = Math.max(1, Math.round((Date.now() - attachment.connectedAt) / 1000));
    const auth = chargeUsage ? this.auth.socketAuth(attachment) : null;
    if (auth) this.deps.chargeUsageSync(auth, "rt.conn_sec", durationSec, false);
    this.auth.deleteSocketAuthSync(attachment.socketId);
    if (attachment.presence) this.auth.broadcastPresence(attachment.socketId);
  }

  /* ----------------------------- Subscription Tracking Helpers ----------------------------- */

  private clearSocketSubscriptionsSync(socketId: string): void {
    this.deps.sql.exec("DELETE FROM _live_subscriptions WHERE socket_id = ?", socketId);
    this.clearLiveSubTrackingSync(socketId);
    const keyPrefix = `${socketId}:`;
    for (const k of this.subRateState.keys()) if (k.startsWith(keyPrefix)) this.subRateState.delete(k);
    for (const k of this.pendingSnapshots.keys()) if (k.startsWith(keyPrefix)) this.pendingSnapshots.delete(k);
  }

  private clearLiveSubTrackingSync(socketId: string, subId?: string): void {
    if (subId !== undefined) {
      this.deps.sql.exec("DELETE FROM _live_sub_deps WHERE socket_id = ? AND sub_id = ?", socketId, subId);
      this.deps.sql.exec("DELETE FROM _live_sub_members WHERE socket_id = ? AND sub_id = ?", socketId, subId);
    } else {
      this.deps.sql.exec("DELETE FROM _live_sub_deps WHERE socket_id = ?", socketId);
      this.deps.sql.exec("DELETE FROM _live_sub_members WHERE socket_id = ?", socketId);
    }
  }

  private recordLiveSubDepsSync(socketId: string, subId: string, deps: Iterable<string>): void {
    for (const depPath of deps) {
      this.deps.sql.exec("INSERT OR IGNORE INTO _live_sub_deps (socket_id, sub_id, dep_path) VALUES (?, ?, ?)", socketId, subId, depPath);
    }
  }

  private setLiveSubMemberSync(socketId: string, subId: string, recordPath: string, present: boolean): void {
    if (present) {
      this.deps.sql.exec("INSERT OR IGNORE INTO _live_sub_members (socket_id, sub_id, record_path) VALUES (?, ?, ?)", socketId, subId, recordPath);
    } else {
      this.deps.sql.exec("DELETE FROM _live_sub_members WHERE socket_id = ? AND sub_id = ? AND record_path = ?", socketId, subId, recordPath);
    }
  }

  private isLiveSubMemberSync(socketId: string, subId: string, recordPath: string): boolean {
    const row = this.deps.sql
      .exec<{ c: number }>("SELECT 1 AS c FROM _live_sub_members WHERE socket_id = ? AND sub_id = ? AND record_path = ? LIMIT 1", socketId, subId, recordPath)
      .toArray()[0];
    return Boolean(row);
  }

  /** Use the same index, scan budgets and ordering as the initial snapshot. */
  private listCandidateRecordsForSubSync(
    sub: Pick<DepSubRow, "collection_path" | "collection_group" | "recursive">,
    filter: Pick<QueryRequest, "where" | "orderBy">,
  ): RecordEnvelope[] {
    const scope = queryScopeOf({
      collection: sub.collection_path,
      collectionGroup: sub.collection_group === 1,
      recursive: sub.recursive === 1,
    });
    const { candidates } = this.deps.query.candidatesSync(scope, filter);
    const matched = candidates
      .map((rec) => this.deps.hydrateLiveParticipants(rec))
      .filter((rec) => matchesWhere(rec, filter.where));
    return orderedRecords(matched, queryOrder(filter)).map(({ record }) => record);
  }

  /* ----------------------------- QueryHash 5-Event Dispatcher ----------------------------- */

  /**
   * Canonical queryHash-deduplicated 5-event LiveQuery dispatcher across hibernating WebSockets.
   * Supports exact collections, collection groups, recursive subtree prefixes, and per-subscription
   * rate-limit overflow protection (reporting exact skipped update counts via `op: "overflow"`).
   */
  dispatchChanges(changes: readonly LiveQueryChange[], filter?: DispatchFilter): Promise<boolean> {
    // One dispatch at a time, in call order: events reach every listener in `seq` order even
    // when asset expansion takes longer for some of them.
    const run = this.dispatchChain.then(() => this.dispatchChangesNow(changes, filter));
    this.dispatchChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private isListAllowed(
    rec: RecordEnvelope,
    auth: AuthContext,
    query: { limit: number; orderBy?: OrderByClause[] },
    onRead?: (depPath: string) => void,
  ): boolean {
    return this.deps.rulesForPath(rec.path).authorize({ method: "list", path: rec.path, auth, resource: rec, query, onRead }).allowed;
  }

  private sendOrQueueFrame(rateKey: string, ws: WebSocket, frame: LiveQueryServerFrame, minSeq?: number): void {
    const pending = this.pendingSnapshots.get(rateKey);
    if (!pending) sendWsFrame(ws, frame);
    else if (minSeq === undefined || minSeq > pending.seq) pending.frames.push(frame);
  }

  private async deliverLiveEvent(
    target: SocketTarget,
    sub: SubIdentity,
    subAuth: AuthContext,
    seq: number,
    event: LiveQueryEventType,
    payloadRecord: RecordEnvelope,
    nowMs: number,
    batchOverflow: Map<string, BatchOverflowEntry>,
    extra?: { previousRecord?: RecordEnvelope; clientMutationId?: string },
  ): Promise<boolean> {
    const rateKey = `${sub.socket_id}:${sub.sub_id}`;
    const maxPerSec = Math.max(1, sub.max_events_per_sec || DEFAULT_SUB_MAX_EVENTS_PER_SEC);
    let rate = this.subRateState.get(rateKey);
    if (!rate) {
      rate = { windowStartMs: nowMs, sentInWindow: 0, skippedInWindow: 0, reportedSkipped: 0, lastSkippedSeq: 0 };
      this.subRateState.set(rateKey, rate);
    } else if (nowMs - rate.windowStartMs >= SUB_RATE_WINDOW_MS) {
      const unreported = rate.skippedInWindow - rate.reportedSkipped;
      if (unreported > 0) {
        sendWsFrame(
          target.ws,
          overflowFrame(
            sub.sub_id,
            rate.lastSkippedSeq,
            unreported,
            "rate_limit",
            `Skipped ${unreported} update(s) because subscription exceeded ${maxPerSec} events/s. Resync required.`,
          ),
        );
      }
      rate.windowStartMs = nowMs;
      rate.sentInWindow = 0;
      rate.skippedInWindow = 0;
      rate.reportedSkipped = 0;
      rate.lastSkippedSeq = 0;
    }

    if (rate.sentInWindow >= maxPerSec) {
      rate.skippedInWindow += 1;
      rate.lastSkippedSeq = seq;
      const existingOv = batchOverflow.get(rateKey);
      if (existingOv) {
        existingOv.skippedInBatch += 1;
        existingOv.lastSeq = seq;
      } else {
        batchOverflow.set(rateKey, { ws: target.ws, subId: sub.sub_id, maxPerSec, skippedInBatch: 1, lastSeq: seq });
      }
      return false;
    }

    const record = await this.deps.expandRecordAssets(payloadRecord, subAuth, target.att.origin);
    rate.sentInWindow += 1;
    const eventFrame: LiveQueryServerFrame = {
      op: "event",
      subId: sub.sub_id,
      seq,
      event,
      record,
      ...(event === "update" && extra?.previousRecord ? { previous: extra.previousRecord } : {}),
      ...(extra?.clientMutationId ? { clientMutationId: extra.clientMutationId } : {}),
    };
    this.sendOrQueueFrame(rateKey, target.ws, eventFrame, seq);
    this.deps.chargeUsageSync(subAuth, "rt.event", 1);
    return true;
  }

  private async reevaluateDepSubs(
    change: LiveQueryChange,
    targetPath: string,
    filter: DispatchFilter | undefined,
    socketById: ReadonlyMap<string, SocketTarget>,
    memberByUid: ReadonlyMap<string, MemberContext | null>,
    databaseId: string,
    nowMs: number,
    batchOverflow: Map<string, BatchOverflowEntry>,
  ): Promise<void> {
    const depSubs = this.deps.sql
      .exec<DepSubRow>(
        `SELECT s.socket_id, s.sub_id, s.collection_path, s.collection_group, s.recursive,
                s.max_events_per_sec, s.filter_json, s.after_seq
         FROM _live_sub_deps d
         INNER JOIN _live_subscriptions s ON s.socket_id = d.socket_id AND s.sub_id = d.sub_id
         WHERE d.dep_path = ?`,
        targetPath,
      )
      .toArray();

    for (const depSub of depSubs) {
      if (filter?.onlySocketId && depSub.socket_id !== filter.onlySocketId) continue;
      if (filter?.onlySubId && depSub.sub_id !== filter.onlySubId) continue;
      if (change.seq <= depSub.after_seq) continue;

      const target = socketById.get(depSub.socket_id);
      if (!target) continue;
      const subAuth = this.auth.resolveDispatchAuth(target, memberByUid, databaseId, nowMs);
      if (!subAuth) continue;

      const parsed = this.subscriptionFilter.decodeJson<SubscriptionFilter>([depSub.socket_id, depSub.sub_id], depSub.filter_json) ?? {};
      const query = { limit: validateLiveQueryLimit(parsed.limit), orderBy: parsed.orderBy };
      const newDeps = new Set<string>();
      const onRead = (depPath: string) => void newDeps.add(depPath);

      const memberPaths = new Set(
        this.deps.sql
          .exec<{ record_path: string }>("SELECT record_path FROM _live_sub_members WHERE socket_id = ? AND sub_id = ?", depSub.socket_id, depSub.sub_id)
          .toArray()
          .map((r) => r.record_path),
      );

      // 1) Check already-delivered records: emit `leave` for any that are no longer readable.
      for (const recPath of memberPaths) {
        if (recPath === targetPath) continue;
        const rec = this.deps.getRecordSync(recPath);
        if (!rec) {
          this.setLiveSubMemberSync(depSub.socket_id, depSub.sub_id, recPath, false);
          memberPaths.delete(recPath);
          continue;
        }
        if (!this.isListAllowed(rec, subAuth, query, onRead)) {
          const delivered = await this.deliverLiveEvent(target, depSub, subAuth, change.seq, "leave", rec, nowMs, batchOverflow, {
            clientMutationId: change.clientMutationId,
          });
          if (delivered) {
            this.setLiveSubMemberSync(depSub.socket_id, depSub.sub_id, recPath, false);
            memberPaths.delete(recPath);
          }
        }
      }

      // 2) Check scope records not yet delivered: emit `enter` for any that just became readable.
      let candidates: RecordEnvelope[];
      try {
        candidates = this.listCandidateRecordsForSubSync(depSub, parsed);
      } catch (err) {
        const failure = toFlamingoError(err);
        if (failure.code !== "SCAN_LIMIT_EXCEEDED" && failure.code !== "INDEX_REBUILDING") throw err;
        // This dependency change cannot be replayed from the change log alone.
        this.sendOrQueueFrame(
          `${depSub.socket_id}:${depSub.sub_id}`,
          target.ws,
          overflowFrame(depSub.sub_id, change.seq, 1, "backlog_expired", `${failure.message} Re-subscribe with includeInitial: true to resync.`),
        );
        continue;
      }
      for (const rec of candidates) {
        if (memberPaths.size >= query.limit) break;
        if (rec.path === targetPath || memberPaths.has(rec.path)) continue;
        if (!this.isListAllowed(rec, subAuth, query, onRead)) continue;
        const delivered = await this.deliverLiveEvent(target, depSub, subAuth, change.seq, "enter", rec, nowMs, batchOverflow, {
          clientMutationId: change.clientMutationId,
        });
        if (delivered) {
          this.setLiveSubMemberSync(depSub.socket_id, depSub.sub_id, rec.path, true);
          memberPaths.add(rec.path);
        }
      }

      if (newDeps.size > 0) this.recordLiveSubDepsSync(depSub.socket_id, depSub.sub_id, newDeps);
    }
  }

  private async dispatchChangesNow(changes: readonly LiveQueryChange[], filter?: DispatchFilter): Promise<boolean> {
    if (changes.length === 0) return false;
    const liveSockets = this.deps.getWebSockets();
    const hasWaiters = !filter?.replay && this.watch.hasWaiters;
    if (liveSockets.length === 0 && !hasWaiters) return false;

    if (hasWaiters) await this.watch.notifyWaiters(changes);
    if (liveSockets.length === 0) return false;

    const socketById = new Map<string, SocketTarget>();
    const memberLookups = new Map<string, { orgId: string; uid: string }>();
    for (const ws of liveSockets) {
      const att = ws.deserializeAttachment() as WsAttachment | null;
      if (!att) continue;
      socketById.set(att.socketId, { ws, att });
      const raw = this.auth.socketAuth(att);
      const lookupUid = raw ? this.auth.memberLookupUid(raw) : null;
      if (raw && lookupUid && !memberLookups.has(lookupUid)) {
        memberLookups.set(lookupUid, { orgId: raw.orgId, uid: lookupUid });
      }
    }

    const databaseId = this.deps.getMetaSync()?.databaseId ?? "";
    const memberByUid = await this.auth.fetchMembersByUid(memberLookups);
    const nowMs = Date.now();
    // Track overflow notifications to emit once per subscription at the end of a batch
    const batchOverflow = new Map<string, BatchOverflowEntry>();

    for (const change of changes) {
      const { collectionPath, collectionName, seq, before, after } = change;
      const targetPath = after?.path ?? before?.path ?? "";

      const subs = this.deps.sql
        .exec<SubRow>(
          `SELECT socket_id, sub_id, max_events_per_sec, query_hash, filter_json, after_seq
           FROM _live_subscriptions
           WHERE (recursive = 0 AND collection_group = 0 AND collection_path = ?)
              OR (recursive = 0 AND collection_group = 1 AND collection_path = ?)
              OR (recursive = 1 AND (collection_path = '*' OR ? = collection_path
                  OR substr(?, 1, length(collection_path) + 1) = collection_path || '/'))`,
          collectionPath,
          collectionName,
          targetPath,
          targetPath,
        )
        .toArray();

      // Deduplicate `where` matching once per unique queryHash (it covers collection + where only).
      const filterByQueryHash = new Map<string, { matchedBefore: boolean; matchedAfter: boolean }>();

      for (const sub of subs) {
        if (filter?.onlySocketId && sub.socket_id !== filter.onlySocketId) continue;
        if (filter?.onlySubId && sub.sub_id !== filter.onlySubId) continue;
        if (!filter?.replay && seq <= sub.after_seq) continue;

        const target = socketById.get(sub.socket_id);
        if (!target) continue;

        const subKey = [sub.socket_id, sub.sub_id];
        const parsed = this.subscriptionFilter.decodeJson<SubscriptionFilter>(subKey, sub.filter_json) ?? {};
        const queryHash = this.subscriptionQueryHash.decodeText(subKey, sub.query_hash)!;
        let subFilter = filterByQueryHash.get(queryHash);
        if (!subFilter) {
          subFilter = {
            matchedBefore: before !== null && matchesWhere(before, parsed.where),
            matchedAfter: after !== null && matchesWhere(after, parsed.where),
          };
          filterByQueryHash.set(queryHash, subFilter);
        }
        const wasMember = !filter?.replay && this.isLiveSubMemberSync(sub.socket_id, sub.sub_id, targetPath);
        if (!wasMember && !subFilter.matchedBefore && !subFilter.matchedAfter) continue;

        const subAuth = this.auth.resolveDispatchAuth(target, memberByUid, databaseId, nowMs);
        if (!subAuth) continue;

        // A document belongs to a listener only while it matches the filter AND satisfies `allow list`
        // for that subscriber (with its own `request.query`); losing either makes it `leave`
        // without revealing the new contents.
        const query = { limit: validateLiveQueryLimit(parsed.limit), orderBy: parsed.orderBy };
        const depPaths = new Set<string>();
        const onRead = (depPath: string) => void depPaths.add(depPath);
        const readable = (rec: RecordEnvelope) =>
          // The active rules as of this event (a rules change can land while earlier events expand).
          this.isListAllowed(rec, subAuth, query, onRead);
        const inBefore = before !== null && (wasMember || (subFilter.matchedBefore && readable(before)));
        const inAfter = after !== null && subFilter.matchedAfter && readable(after);
        if (depPaths.size > 0) this.recordLiveSubDepsSync(sub.socket_id, sub.sub_id, depPaths);
        const event = classifyMembershipChange(before, after, inBefore, inAfter);
        if (!event) continue;

        const delivered = await this.deliverLiveEvent(target, sub, subAuth, seq, event, inAfter ? after! : before!, nowMs, batchOverflow, {
          previousRecord: event === "update" ? before! : undefined,
          clientMutationId: change.clientMutationId,
        });
        if (delivered && !filter?.replay) {
          if (event === "create" || event === "enter") this.setLiveSubMemberSync(sub.socket_id, sub.sub_id, targetPath, true);
          else if (event === "delete" || event === "leave") this.setLiveSubMemberSync(sub.socket_id, sub.sub_id, targetPath, false);
        }
      }

      // Re-evaluate any subscription whose Security Rules called get()/exists() on `targetPath`
      // so related-record changes (e.g. removing or adding a room membership doc) emit `leave`/`enter`.
      if (!filter?.replay && targetPath) {
        await this.reevaluateDepSubs(change, targetPath, filter, socketById, memberByUid, databaseId, nowMs, batchOverflow);
      }
    }

    // Emit one consolidated overflow frame per overflowed subscription for this dispatch wave
    for (const [rateKey, ov] of batchOverflow.entries()) {
      const rate = this.subRateState.get(rateKey);
      if (rate) rate.reportedSkipped += ov.skippedInBatch;
      this.sendOrQueueFrame(
        rateKey,
        ov.ws,
        overflowFrame(
          ov.subId,
          ov.lastSeq,
          ov.skippedInBatch,
          "rate_limit",
          `Skipped ${ov.skippedInBatch} update(s) because subscription exceeded ${ov.maxPerSec} events/s. Re-subscribe with includeInitial: true to resync.`,
        ),
      );
    }
    return batchOverflow.size > 0;
  }
}
