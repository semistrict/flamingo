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
  handlePresenceFrame,
  listPresenceSync,
  refreshAndBroadcastPresence,
  type PresenceCollectDeps,
  type PresenceRefreshDeps,
  type RefreshPresenceOptions,
} from "./live-auth/presence.ts";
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

/**
 * Manages hibernating LiveQuery WebSocket caller auth (`_live_sockets`), MemberDO grant refreshes,
 * token-expiry checks, and live presence aggregation/broadcasting.
 */
export class LiveSocketAuth {
  private readonly store: SocketAuthStore;

  constructor(private readonly deps: LiveSocketAuthDependencies) {
    this.store = new SocketAuthStore(deps);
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
  }

  clearCache(): void {
    this.store.clearCache();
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
    const hadPresence = Boolean(target.att.presence);
    const result = resolveDispatchAuth(this.deps, this.store, target, memberByUid, databaseId, nowMs);
    if (hadPresence && !target.att.presence) {
      this.broadcastPresence(target.att.socketId);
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
    const hadPresence = Boolean(attachment.presence);
    await handleAuthFrame(this.deps, this.store, ws, attachment, frame, onPrincipalSwap);
    if (hadPresence && !attachment.presence) {
      this.broadcastPresence(attachment.socketId);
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

  /** Handle an `op: "presence"` frame: refresh caller, update attachment presence, and broadcast. */
  async handlePresenceFrame(
    ws: WebSocket,
    attachment: WsAttachment,
    frame: Extract<LiveQueryClientFrame, { op: "presence" }>,
  ): Promise<void> {
    return handlePresenceFrame(
      {
        ...this.presenceRefreshDeps(),
        getMetaOrThrow: () => this.deps.getMetaOrThrow(),
        refreshSocketMemberAuth: (att, databaseId) => this.refreshSocketMemberAuth(att, databaseId),
      },
      ws,
      attachment,
      frame,
    );
  }

  /** Drop stored callers of sockets that went away without a close event, and sweep expired pending-auth sockets. */
  pruneDeadSocketsSync(): void {
    this.store.pruneDeadSocketsSync();
  }

  listPresenceSync(): PresenceViewer[] {
    return listPresenceSync(this.presenceCollectDeps());
  }

  broadcastPresence(excludeSocketId?: string): void {
    broadcastPresence(this.presenceCollectDeps(), excludeSocketId);
  }

  async refreshAndBroadcastPresence(opts?: string | RefreshPresenceOptions): Promise<void> {
    await refreshAndBroadcastPresence(this.presenceRefreshDeps(), opts);
  }
}
