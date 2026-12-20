import type {
  AuthContext,
  DatabaseChangeArea,
  PresenceViewer,
  RecordsWatchRequest,
  RecordsWatchResponse,
} from "@flamingo/protocol";
import { LiveSocketAuth } from "./live-socket-auth.ts";
import { LiveWatch } from "./live-watch.ts";
import { broadcastInvalidationNow, dispatchChangesNow } from "./live-query/dispatch.ts";
import { cleanupSocket, handleFetch, handleMessage, refuseFrame } from "./live-query/socket.ts";
import type {
  DatabaseLiveQueryDependencies,
  DispatchFilter,
  LiveQueryChange,
  LiveQueryContext,
  PendingSnapshot,
  SubRateState,
} from "./live-query/types.ts";

export {
  LIVE_QUERY_COLUMN_MIGRATIONS,
  LIVE_QUERY_TABLES_SQL,
  type DatabaseLiveQueryDependencies,
  type LiveQueryChange,
  type LiveQueryMeta,
  type LiveQueryPage,
} from "./live-query/types.ts";

/**
 * Hibernating WebSocket LiveQuery engine and `watchRecords` façade for `DatabaseDO`:
 * manages subscription persistence (`_live_subscriptions`, `_live_sub_deps`, `_live_sub_members`),
 * `queryHash`-deduplicated 5-event dispatch, Security Rules dependency re-evaluation,
 * per-subscription rate limiting, presence, and long-poll watches.
 */
export class DatabaseLiveQuery {
  private readonly auth: LiveSocketAuth;
  private readonly watch: LiveWatch;
  private readonly ctx: LiveQueryContext;
  private dispatchChain: Promise<void> = Promise.resolve();

  constructor(private readonly deps: DatabaseLiveQueryDependencies) {
    this.auth = new LiveSocketAuth({ ...deps, socketAuthColumn: deps.codec.column("_live_sockets", "auth_json") });
    this.watch = new LiveWatch({ ...deps, socketAuth: this.auth });
    this.ctx = {
      deps,
      auth: this.auth,
      watch: this.watch,
      subscriptionQueryHash: deps.codec.column("_live_subscriptions", "query_hash"),
      subscriptionFilter: deps.codec.column("_live_subscriptions", "filter_json"),
      subRateState: new Map<string, SubRateState>(),
      pendingSnapshots: new Map<string, PendingSnapshot>(),
    };
  }

  watchRecords(auth: AuthContext, req: RecordsWatchRequest): Promise<RecordsWatchResponse> {
    return this.watch.watchRecords(auth, req);
  }

  listPresenceSync(): PresenceViewer[] {
    return this.auth.listPresenceSync();
  }

  listPresence(): Promise<PresenceViewer[]> {
    return this.auth.listPresence();
  }

  /** Delete all LiveQuery tables and in-memory state when a database is purged. */
  purgeSync(): void {
    this.deps.sql.exec(`
      DELETE FROM _live_subscriptions;
      DELETE FROM _live_sub_deps;
      DELETE FROM _live_sub_members;
      DELETE FROM _live_sockets;
    `);
    this.ctx.subRateState.clear();
    this.ctx.pendingSnapshots.clear();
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
    refuseFrame(ws, message, err);
  }

  /* ----------------------------- WebSocket Lifecycle ----------------------------- */

  handleFetch(request: Request): Promise<Response> {
    return handleFetch(this.ctx, request);
  }

  handleMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    return handleMessage(this.ctx, ws, message, (changes, filter) => this.dispatchChanges(changes, filter));
  }

  /** Forget a socket's subscriptions and caller; `chargeUsage: false` when its caller cannot be read. */
  cleanupSocket(ws: WebSocket, chargeUsage = true): Promise<void> {
    return cleanupSocket(this.ctx, ws, chargeUsage);
  }

  /** Push a control-plane invalidation frame to authenticated inspector sockets (never hosted-site sockets). */
  broadcastInvalidation(areas: readonly DatabaseChangeArea[], seq?: number): void {
    broadcastInvalidationNow(this.ctx, areas, seq);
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
    const run = this.dispatchChain.then(() => dispatchChangesNow(this.ctx, changes, filter));
    this.dispatchChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
