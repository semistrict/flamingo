import type {
  AuthContext,
  FlamingoError,
  LiveQueryClientFrame,
  MemberContext,
  PresenceViewer,
} from "@flamingo/protocol";
import { applyFreshMember, fetchMembersByUid, memberLookupUid } from "./live-auth/member-refresh.ts";
import {
  broadcastPresence,
  consumePresenceRateToken,
  handlePresenceFrame,
  listPresenceSync,
  refreshAndBroadcastPresence,
  refreshPresenceSockets,
  type PresenceCollectDeps,
  type PresenceRateBucket,
  type PresenceRefreshDeps,
  type RefreshPresenceOptions,
} from "./live-auth/presence.ts";
import { PresenceRoomManager } from "./live-auth/rooms.ts";
import {
  handleAuthFrame,
  liveAuth,
  refreshSocketMemberAuth,
  resolveDispatchAuth,
} from "./live-auth/session-auth.ts";
import { SocketAuthStore } from "./live-auth/socket-store.ts";
import type { LiveSocketAuthDependencies, WsAttachment } from "./live-auth/types.ts";

export { computeInitials, isAuthExpired, sendWsFrame, validLiveFilter } from "./live-auth/protocol.ts";
export type { LiveSocketAuthDependencies, WsAttachment, WsPresence } from "./live-auth/types.ts";

interface PendingPresenceRefresh {
  excludeSocketIds: Set<string>;
  broadcast: boolean;
  promise: Promise<ReadonlySet<string>>;
  resolve: (excluded: ReadonlySet<string>) => void;
  reject: (err: unknown) => void;
}

/**
 * Manages hibernating LiveQuery WebSocket caller auth (`_live_sockets`), MemberDO grant refreshes,
 * token-expiry checks, and live presence aggregation/broadcasting.
 */
export class LiveSocketAuth {
  private readonly store: SocketAuthStore;
  private readonly rooms: PresenceRoomManager;
  private readonly presenceRateBuckets = new Map<string, PresenceRateBucket>();
  private presenceRefreshInFlight: Promise<void> | null = null;
  private presenceRefreshPending: PendingPresenceRefresh | null = null;

  constructor(private readonly deps: LiveSocketAuthDependencies) {
    this.store = new SocketAuthStore(deps);
    this.rooms = new PresenceRoomManager({
      env: this.deps.env,
      getWebSockets: () => this.deps.getWebSockets(),
      getMetaOrThrow: () => this.deps.getMetaOrThrow(),
      socketAuth: (att) => this.socketAuth(att),
      liveAuth: (att) => this.liveAuth(att),
      refreshSocketMemberAuth: (att, databaseId) => this.refreshSocketMemberAuth(att, databaseId),
    });
  }

  /** The signed-in org member a socket authenticated as (`null` if missing/invalid). */
  socketAuth(att: WsAttachment): AuthContext | null {
    return this.store.socketAuth(att);
  }

  /**
   * Store a live socket's caller and cache it: when the socket connects, and when its caller
   * changes (a fresh token, new roles or grants).
   */
  storeSocketAuthSync(socketId: string, auth: AuthContext): void {
    this.store.storeSocketAuthSync(socketId, auth);
  }

  deleteSocketAuthSync(socketId: string): void {
    this.store.deleteSocketAuthSync(socketId);
    this.presenceRateBuckets.delete(socketId);
    this.rooms.removeSocket(socketId);
  }

  clearCache(): void {
    this.store.clearCache();
    this.presenceRateBuckets.clear();
    this.rooms.clear();
  }

  /** Which principal's MemberDO must be checked when refreshing live membership/grants. */
  memberLookupUid(raw: AuthContext): string | null {
    return memberLookupUid(raw);
  }

  /** Batch-fetch latest MemberDO states and OrgDO teams in parallel, isolating per-lookup failures. */
  async fetchMembersByUid(
    lookups: ReadonlyMap<string, { orgId: string; uid: string }>,
  ): Promise<Map<string, MemberContext | null>> {
    return fetchMembersByUid(this.deps.env, lookups);
  }

  /** Reconcile a socket's stored caller against its latest MemberDO roles and database grants. */
  applyFreshMember(
    raw: AuthContext,
    freshMember: MemberContext | null,
    databaseId: string,
  ):
    | { ok: true; auth: AuthContext; changed: boolean }
    | { ok: false; error: FlamingoError } {
    return applyFreshMember(raw, freshMember, databaseId, (auth) => this.deps.rolesForAuth(auth));
  }

  /** Re-verify a live socket's token expiry, org membership, roles, and database grant via MemberDO. */
  async refreshSocketMemberAuth(att: WsAttachment, databaseId: string): Promise<AuthContext> {
    return refreshSocketMemberAuth(this.deps, this.store, att, databaseId);
  }

  /**
   * A socket's caller as of now: current database roles, token expiry, database grant, and
   * AgentSession binding (a long-lived connection must not keep revoked roles or expired tokens).
   */
  liveAuth(att: WsAttachment): AuthContext {
    return liveAuth(this.deps, this.store, att);
  }

  /** Resolve a target socket's hydrated caller during a dispatch wave, notifying once on expiry/revocation. */
  resolveDispatchAuth(
    target: { ws: WebSocket; att: WsAttachment },
    memberByUid: ReadonlyMap<string, MemberContext | null>,
    databaseId: string,
    nowMs: number,
  ): AuthContext | null {
    let presenceCleared = false;
    const result = resolveDispatchAuth(
      this.deps,
      this.store,
      target,
      memberByUid,
      databaseId,
      nowMs,
      () => {
        presenceCleared = true;
      },
    );
    if (presenceCleared) {
      this.rooms.removeSocket(target.att.socketId, target.ws);
      this.broadcastPresence(target.att.socketId);
    } else if (!result) {
      this.rooms.removeSocket(target.att.socketId, target.ws);
    }
    return result;
  }

  /** Handle an `op: "auth"` frame, invoking `onPrincipalSwap` if the authenticated principal changed. */
  async handleAuthFrame(
    ws: WebSocket,
    attachment: WsAttachment,
    frame: Extract<LiveQueryClientFrame, { op: "auth" }>,
    onPrincipalSwap: (socketId: string) => void,
  ): Promise<void> {
    let presenceCleared = false;
    await handleAuthFrame(
      this.deps,
      this.store,
      ws,
      attachment,
      frame,
      (socketId) => {
        this.rooms.removeSocket(socketId, ws);
        onPrincipalSwap(socketId);
      },
      () => {
        presenceCleared = true;
      },
    );
    if (presenceCleared) {
      this.rooms.removeSocket(attachment.socketId, ws);
      await this.refreshAndBroadcastPresence(attachment.socketId);
    }
  }

  private presenceCollectDeps(): PresenceCollectDeps {
    return {
      getWebSockets: () => this.deps.getWebSockets(),
      socketAuth: (att) => this.socketAuth(att),
      liveAuth: (att) => this.liveAuth(att),
    };
  }

  private presenceRefreshDeps(): PresenceRefreshDeps {
    return {
      ...this.presenceCollectDeps(),
      env: this.deps.env,
      getMetaSync: () => this.deps.getMetaSync(),
      rolesForAuth: (auth) => this.deps.rolesForAuth(auth),
      storeSocketAuthSync: (socketId, auth) => this.storeSocketAuthSync(socketId, auth),
    };
  }

  /** Handle an `op: "presence"` frame: rate-limit, refresh caller + viewers in 1 RTT, and broadcast. */
  async handlePresenceFrame(
    ws: WebSocket,
    attachment: WsAttachment,
    frame: Extract<LiveQueryClientFrame, { op: "presence" }>,
  ): Promise<void> {
    return handlePresenceFrame(
      {
        ...this.presenceRefreshDeps(),
        getMetaOrThrow: () => this.deps.getMetaOrThrow(),
        consumePresenceToken: (socketId) => consumePresenceRateToken(this.presenceRateBuckets, socketId),
        refreshAndBroadcastPresence: (opts) => this.refreshAndBroadcastPresence(opts),
      },
      ws,
      attachment,
      frame,
    );
  }

  handlePresenceRoomJoin(
    ws: WebSocket,
    attachment: WsAttachment,
    frame: Extract<LiveQueryClientFrame, { op: "presence_join" }>,
  ): Promise<void> {
    return this.rooms.handleJoin(ws, attachment, frame);
  }

  handlePresenceRoomState(
    ws: WebSocket,
    attachment: WsAttachment,
    frame: Extract<LiveQueryClientFrame, { op: "presence_state" }>,
  ): void {
    this.rooms.handleState(ws, attachment, frame);
  }

  handlePresenceRoomBroadcast(
    ws: WebSocket,
    attachment: WsAttachment,
    frame: Extract<LiveQueryClientFrame, { op: "presence_broadcast" }>,
  ): void {
    this.rooms.handleBroadcast(ws, attachment, frame);
  }

  handlePresenceRoomLeave(
    ws: WebSocket,
    attachment: WsAttachment,
    frame: Extract<LiveQueryClientFrame, { op: "presence_leave" }>,
  ): void {
    this.rooms.handleLeave(ws, attachment, frame);
  }

  removePresenceRoomsForSocket(socketId: string, ws?: WebSocket): void {
    this.rooms.removeSocket(socketId, ws);
  }

  /** Drop stored callers of sockets that went away without a close event, and sweep expired pending-auth sockets. */
  pruneDeadSocketsSync(): void {
    this.store.pruneDeadSocketsSync();
    const liveIds = new Set<string>();
    for (const ws of this.deps.getWebSockets()) {
      try {
        const att = ws.deserializeAttachment() as WsAttachment | null;
        if (att) liveIds.add(att.socketId);
      } catch {
        // socket already closed
      }
    }
    this.rooms.pruneDeadSockets(liveIds);
    if (this.presenceRateBuckets.size === 0) return;
    for (const socketId of this.presenceRateBuckets.keys()) {
      if (!liveIds.has(socketId)) {
        this.presenceRateBuckets.delete(socketId);
      }
    }
  }

  listPresenceSync(): PresenceViewer[] {
    return listPresenceSync(this.presenceCollectDeps());
  }

  /** Re-verify all active presence sockets against MemberDO before returning the current viewer list. */
  async listPresence(): Promise<PresenceViewer[]> {
    const excluded = await this.refreshPresenceSingleFlight(false);
    return listPresenceSync(this.presenceCollectDeps(), excluded.size > 0 ? excluded : undefined);
  }

  broadcastPresence(excludeSocketId?: string): void {
    broadcastPresence(this.presenceCollectDeps(), excludeSocketId);
  }

  /** Single-flight coalesced presence refresh and broadcast across all active viewers. */
  async refreshAndBroadcastPresence(opts?: string | RefreshPresenceOptions): Promise<void> {
    const normalized: RefreshPresenceOptions | undefined =
      typeof opts === "string" ? { excludeSocketId: opts } : opts;
    await this.refreshPresenceSingleFlight(true, normalized);
  }

  private refreshPresenceSingleFlight(
    broadcast: boolean,
    opts?: RefreshPresenceOptions,
  ): Promise<ReadonlySet<string>> {
    if (this.presenceRefreshInFlight) {
      if (!this.presenceRefreshPending) {
        let resolve!: (excluded: ReadonlySet<string>) => void;
        let reject!: (err: unknown) => void;
        const promise = new Promise<ReadonlySet<string>>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        this.presenceRefreshPending = {
          excludeSocketIds: new Set<string>(),
          broadcast: false,
          promise,
          resolve,
          reject,
        };
      }
      if (opts?.excludeSocketId) {
        this.presenceRefreshPending.excludeSocketIds.add(opts.excludeSocketId);
      }
      if (opts?.excludeSocketIds) {
        for (const id of opts.excludeSocketIds) {
          this.presenceRefreshPending.excludeSocketIds.add(id);
        }
      }
      if (broadcast) {
        this.presenceRefreshPending.broadcast = true;
      }
      return this.presenceRefreshPending.promise;
    }

    let firstResolve!: (excluded: ReadonlySet<string>) => void;
    let firstReject!: (err: unknown) => void;
    const firstPromise = new Promise<ReadonlySet<string>>((res, rej) => {
      firstResolve = res;
      firstReject = rej;
    });

    const initialExcludes = new Set<string>();
    if (opts?.excludeSocketId) initialExcludes.add(opts.excludeSocketId);
    if (opts?.excludeSocketIds) {
      for (const id of opts.excludeSocketIds) initialExcludes.add(id);
    }

    const loop = (async () => {
      let currentExcludes: ReadonlySet<string> = initialExcludes;
      let currentSkip: string | undefined = opts?.skipRefreshSocketId;
      let currentBroadcast = broadcast;
      let currentResolve = firstResolve;
      let currentReject = firstReject;

      while (true) {
        try {
          const waveOpts: RefreshPresenceOptions = {
            excludeSocketIds: currentExcludes.size > 0 ? currentExcludes : undefined,
            skipRefreshSocketId: currentSkip,
          };
          const excluded = await refreshPresenceSockets(this.presenceRefreshDeps(), waveOpts);
          if (currentBroadcast) {
            broadcastPresence(this.presenceCollectDeps(), excluded.size > 0 ? excluded : undefined);
          }
          currentResolve(excluded);
        } catch (err) {
          currentReject(err);
        }

        const next = this.presenceRefreshPending;
        if (!next) break;
        this.presenceRefreshPending = null;
        currentExcludes = next.excludeSocketIds;
        currentSkip = undefined;
        currentBroadcast = next.broadcast;
        currentResolve = next.resolve;
        currentReject = next.reject;
      }
    })().finally(() => {
      if (this.presenceRefreshInFlight === loop) {
        this.presenceRefreshInFlight = null;
      }
    });

    this.presenceRefreshInFlight = loop;
    return firstPromise;
  }
}
