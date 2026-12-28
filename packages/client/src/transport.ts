import { newHttpBatchRpcSession, newWebSocketRpcSession, type RpcStub } from "capnweb";
import {
  EMBED_CREDENTIAL_HEADER,
  EMBED_PARAMETER,
  errorFromResponse,
  FlamingoError,
  toFlamingoError,
  uploadIntentBody,
  MAX_PROXY_ASSET_BYTES,
  type UploadBody,
  type FlamingoRpcRootApi,
  type LiveQueryServerFrame,
  type LiveQuerySubscribeFrame,
  type OrgRpcApi,
  type PresenceServerFrame,
  type SiteChangeArea,
} from "@flamingo/protocol";
import { IndexedDBCacheStorage, type FlamingoCacheStorage } from "./cache.ts";
import { validateSubscription } from "./query-eval.ts";
import type { EnvConnection } from "./env.ts";

/**
 * How a `FlamingoClient` reaches Flamingo. `HttpTransport` talks to the HTTP API directly
 * (servers, agents, CLIs); a hosted page's transport goes through its shell (see `site.ts`).
 */
/** A (promise-pipelined) site database capability. */
export type DatabaseHandle = ReturnType<RpcStub<OrgRpcApi>["site"]>;
/** A (promise-pipelined) organization capability. */
export type OrgHandle = ReturnType<RpcStub<FlamingoRpcRootApi>["authenticate"]>;

export interface RpcHandles {
  root: RpcStub<FlamingoRpcRootApi>;
  org: OrgHandle;
  db: DatabaseHandle;
}

export interface PresenceRoomHandle {
  updateState(state: Record<string, unknown>, merge: boolean): void;
  broadcast(event: string, payload?: unknown, includeSelf?: boolean): void;
  close(): void;
}

export interface FlamingoTransport {
  /** Run (pipelined) calls on the database capability. */
  withDatabase<T>(fn: (db: DatabaseHandle) => Promise<T>): Promise<T>;
  /** Run calls on the organization capability. */
  withOrg<T>(fn: (org: OrgHandle) => Promise<T>): Promise<T>;
  /** Hold a database capability open, over one connection, until its `close()`: what `env()` builds on. */
  openDatabase(): Promise<EnvConnection>;
  /**
   * Upload a file (`< 1 MiB` in one request, larger ones as the upload intent says: one request,
   * or in parts). A `Blob` is read part by part, never as a whole.
   */
  uploadAsset(data: UploadBody, filename: string, mimeType: string): Promise<{ $asset: string }>;
  /** Open a live query; returns a function that closes it. */
  subscribe(frame: LiveQuerySubscribeFrame, onFrame: (frame: LiveQueryServerFrame) => void): () => void;
  /** Join an ephemeral presence room over the multiplexed realtime connection. */
  joinPresence(
    room: string,
    opts: { initialState?: Record<string, unknown>; name?: string },
    onFrame: (frame: PresenceServerFrame) => void,
  ): PresenceRoomHandle;
  /** Optional persistent cache backing instant live-query hydration + `afterSeq` delta resume. */
  readonly cache?: FlamingoCacheStorage;
}

export interface FlamingoClientConfig {
  url: string;
  orgId: string;
  siteId: string;
  getToken?: () => string | null | Promise<string | null>;
  sessionId?: string;
  /**
   * Optional coding-agent display name (e.g. `"Claude"`, `"Cursor"`) when an agent connects
   * using a user's token. The server verifies the human controller from the token and stamps
   * both who the agent is and who controls it in realtime presence.
   */
  agentName?: string;
  fetch?: typeof globalThis.fetch;
  WebSocket?: typeof globalThis.WebSocket;
  /**
   * Persistent cache storage. Direct browser clients only auto-enable IndexedDB when
   * `cacheScope` (e.g. the signed-in viewer's UID) is provided so account switches never
   * disclose another viewer's cached records. Pass `false` to disable caching.
   */
  cache?: FlamingoCacheStorage | false;
  /** Viewer partition key (e.g. user UID) required to enable default browser IndexedDB caching. */
  cacheScope?: string;
}

/** The canonical `FlamingoError` of an RPC failure (Cap'n Web carries envelopes as JSON messages). */
export const normalizeRpcError = toFlamingoError;

/** Throw the canonical error of a failed Flamingo HTTP response. */
export async function throwHttpError(res: Response): Promise<never> {
  throw await errorFromResponse(res);
}

const REFRESH_TIMEOUT_MS = 30_000;
const MAX_CONSECUTIVE_HANDSHAKE_FAILURES = 3;

interface ActiveRealtimeSub {
  frame: LiveQuerySubscribeFrame;
  onFrame: (frame: LiveQueryServerFrame) => void;
  /** Undefined until ready, null for an events-only registration on a server without a watermark. */
  replayAfter: number | undefined | null;
  awaitingRegistration: boolean;
  /** True while an `afterSeq` resume is still waiting for `synced` (events must not advance `replayAfter` early). */
  awaitingSync: boolean;
  pendingReplayMaxSeq: number | undefined;
  handshakeErrorNotified: boolean;
}

interface ActivePresenceRoom {
  room: string;
  name?: string;
  latestState: Record<string, unknown>;
  onFrame: (frame: PresenceServerFrame) => void;
  handshakeErrorNotified: boolean;
}

interface ActiveInvalidationListener {
  onInvalidate: (areas: SiteChangeArea[], seq: number) => void;
  onError?: (error: Extract<LiveQueryServerFrame, { op: "error" }>) => void;
  handshakeErrorNotified: boolean;
}

/**
 * Multiplexes all live-query subscriptions and presence rooms for one `HttpTransport` over a
 * single WebSocket, automatically reconnecting with exponential backoff and gapless `afterSeq` catch-up.
 */
class SharedRealtimeSocket {
  private readonly subs = new Map<string, ActiveRealtimeSub>();
  private readonly rooms = new Map<string, Set<ActivePresenceRoom>>();
  private readonly invalidationListeners = new Set<ActiveInvalidationListener>();
  private ws: WebSocket | null = null;
  private authReady = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private consecutiveHandshakeFailures = 0;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private refresh: "fetching" | "sent" | null = null;
  /** When the server's authentication of this socket ends, by the server's clock and by this one. */
  private serverExpiresAt: number | null = null;
  private expiresAt: number | null = null;
  private principalId: string | null | undefined;

  private readonly url: string;
  private readonly WsCtor: typeof globalThis.WebSocket;
  private readonly getToken?: () => string | null | Promise<string | null>;
  private readonly sessionId?: string;
  private readonly agentName?: string;

  constructor(
    url: string,
    WsCtor: typeof globalThis.WebSocket,
    getToken?: () => string | null | Promise<string | null>,
    sessionId?: string,
    agentName?: string,
  ) {
    this.url = url;
    this.WsCtor = WsCtor;
    this.getToken = getToken;
    this.sessionId = sessionId;
    this.agentName = agentName;
  }

  subscribe(frame: LiveQuerySubscribeFrame, onFrame: (frame: LiveQueryServerFrame) => void): () => void {
    const sub: ActiveRealtimeSub = {
      frame,
      onFrame,
      replayAfter: frame.afterSeq,
      awaitingRegistration: false,
      awaitingSync: frame.afterSeq !== undefined,
      pendingReplayMaxSeq: undefined,
      handshakeErrorNotified: false,
    };
    this.subs.set(frame.subId, sub);

    if (this.ws && this.authReady) {
      this.sendFrame(this.ws, frame);
    } else if (!this.ws && !this.reconnectTimer) {
      this.open();
    }

    return () => {
      if (this.subs.get(frame.subId) !== sub) return;
      this.subs.delete(frame.subId);
      if (this.ws && this.ws.readyState === this.ws.OPEN) {
        this.ws.send(JSON.stringify({ op: "unsubscribe", subId: frame.subId }));
      }
      if (!this.hasActiveConsumers()) {
        this.teardown();
      }
    };
  }

  onInvalidate(
    listener: (areas: SiteChangeArea[], seq: number) => void,
    onError?: (error: Extract<LiveQueryServerFrame, { op: "error" }>) => void,
  ): () => void {
    const entry: ActiveInvalidationListener = {
      onInvalidate: listener,
      onError,
      handshakeErrorNotified: false,
    };
    this.invalidationListeners.add(entry);
    if (!this.ws && !this.reconnectTimer) {
      this.open();
    }
    return () => {
      if (!this.invalidationListeners.delete(entry)) return;
      if (!this.hasActiveConsumers()) {
        this.teardown();
      }
    };
  }

  joinPresence(
    room: string,
    opts: { initialState?: Record<string, unknown>; name?: string },
    onFrame: (frame: PresenceServerFrame) => void,
  ): PresenceRoomHandle {
    const entry: ActivePresenceRoom = {
      room,
      ...(opts.name ? { name: opts.name } : {}),
      latestState: { ...(opts.initialState ?? {}) },
      onFrame,
      handshakeErrorNotified: false,
    };
    let set = this.rooms.get(room);
    if (!set) {
      set = new Set();
      this.rooms.set(room, set);
    }
    set.add(entry);

    if (this.ws && this.authReady) {
      this.sendRaw(this.ws, {
        op: "presence_join",
        room,
        state: entry.latestState,
        ...(entry.name ? { name: entry.name } : {}),
      });
    } else if (!this.ws && !this.reconnectTimer) {
      this.open();
    }

    let closed = false;
    return {
      updateState: (state, merge) => {
        if (closed) return;
        entry.latestState = merge ? { ...entry.latestState, ...state } : { ...state };
        if (this.ws && this.authReady && this.ws.readyState === this.ws.OPEN) {
          this.sendRaw(this.ws, {
            op: "presence_state",
            room,
            state,
            ...(merge ? { merge: true } : {}),
          });
        }
      },
      broadcast: (event, payload, includeSelf) => {
        if (closed) return;
        if (this.ws && this.authReady && this.ws.readyState === this.ws.OPEN) {
          this.sendRaw(this.ws, {
            op: "presence_broadcast",
            room,
            event,
            ...(payload !== undefined ? { payload } : {}),
            ...(includeSelf ? { includeSelf: true } : {}),
          });
        }
      },
      close: () => {
        if (closed) return;
        closed = true;
        const members = this.rooms.get(room);
        if (members) {
          members.delete(entry);
          if (members.size === 0) {
            this.rooms.delete(room);
            if (this.ws && this.ws.readyState === this.ws.OPEN) {
              this.sendRaw(this.ws, { op: "presence_leave", room });
            }
          }
        }
        if (!this.hasActiveConsumers()) {
          this.teardown();
        }
      },
    };
  }

  private sendRaw(ws: WebSocket, frame: unknown): void {
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      // Socket closed mid-send; close handler will reconnect.
    }
  }

  private sendFrame(ws: WebSocket, frame: LiveQuerySubscribeFrame): void {
    this.sendRaw(ws, frame);
  }

  private hasActiveConsumers(): boolean {
    return this.subs.size > 0 || this.rooms.size > 0 || this.invalidationListeners.size > 0;
  }

  private resume(ws: WebSocket, replacing = false): void {
    this.authReady = true;
    for (const sub of [...this.subs.values()]) {
      if (sub.replayAfter === null) {
        sub.onFrame({
          op: "overflow", subId: sub.frame.subId, seq: 0, skipped: 0,
          reason: "cursor_unavailable", code: "SUBSCRIPTION_OVERFLOW", resyncRequired: true,
          message: "The server omitted the registration sequence. Re-subscribe with includeInitial: true to resync.",
        });
        if (this.subs.get(sub.frame.subId) !== sub) continue;
      }
      // A live event from the old registration can race the replacement. Its change
      // will be replayed after "subscribed", so don't advance the cursor twice.
      sub.awaitingRegistration = replacing && sub.replayAfter != null;
      const outbound = sub.replayAfter != null
        ? { ...sub.frame, includeInitial: false, afterSeq: sub.replayAfter }
        : sub.frame;
      sub.awaitingSync = outbound.afterSeq !== undefined;
      sub.pendingReplayMaxSeq = undefined;
      this.sendFrame(ws, outbound);
    }
    for (const [room, entries] of [...this.rooms.entries()]) {
      let mergedState: Record<string, unknown> = {};
      let name: string | undefined;
      for (const entry of entries) {
        mergedState = { ...mergedState, ...entry.latestState };
        if (!name && entry.name) name = entry.name;
      }
      this.sendRaw(ws, {
        op: "presence_join",
        room,
        state: mergedState,
        ...(name ? { name } : {}),
      });
    }
  }

  private cancelRefreshTimer(): void {
    if (this.refreshTimer !== null) clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
  }

  private scheduleRefresh(ws: WebSocket, serverExpiresAt: number | null, expiresAt: number | null): void {
    this.cancelRefreshTimer();
    const unchanged = this.serverExpiresAt === serverExpiresAt;
    this.serverExpiresAt = serverExpiresAt;
    this.expiresAt = expiresAt;
    if (!this.getToken || expiresAt === null || !Number.isFinite(expiresAt)) return;
    const ttl = expiresAt - Date.now();
    // Some getters cache until expiry. Avoid repeatedly halving the same token's lifetime.
    const lead = unchanged ? 0 : Math.min(60_000, ttl / 2);
    const refreshAt = expiresAt - lead;
    const arm = () => {
      const delay = Math.max(1, refreshAt - Date.now());
      this.refreshTimer = setTimeout(() => {
        if (this.ws !== ws) return;
        if (Date.now() < refreshAt) arm();
        else void this.refreshToken(ws);
      }, Math.min(delay, 0x7fffffff));
    };
    arm();
  }

  private failAuth(error: Extract<LiveQueryServerFrame, { op: "error" }>): void {
    const active = [...this.subs.values()];
    const activeRooms = [...this.rooms.values()].flatMap((set) => [...set]);
    const activeInvalidators = [...this.invalidationListeners];
    this.subs.clear();
    this.rooms.clear();
    this.invalidationListeners.clear();
    this.teardown();
    for (const sub of active) sub.onFrame({ ...error, subId: sub.frame.subId });
    for (const room of activeRooms) room.onFrame({ ...error, room: room.room });
    for (const entry of activeInvalidators) entry.onError?.(error);
  }

  private async refreshToken(ws: WebSocket): Promise<void> {
    // Keep the flight open until auth_ok, including while the server verifies the token.
    if (this.refresh) return;
    this.cancelRefreshTimer();
    this.refresh = "fetching";
    this.refreshTimer = setTimeout(() => {
      if (this.ws !== ws) return;
      this.failAuth({
        op: "error", code: "TOKEN_EXPIRED", message: "Live query authentication timed out.",
        hint: "Check connectivity and resync the live query.",
      });
    }, REFRESH_TIMEOUT_MS);
    try {
      const token = await this.getToken?.();
      if (this.ws !== ws) return;
      if (!token) throw new Error("Missing token");
      this.refresh = "sent";
      ws.send(
        JSON.stringify({
          op: "auth",
          token,
          sessionId: this.sessionId,
          ...(this.agentName ? { agentName: this.agentName } : {}),
        }),
      );
    } catch (err) {
      if (this.ws !== ws) return;
      // No token for now, by its getter's own account: go on once there is one, missing nothing.
      if (err instanceof FlamingoError && err.retryable) return this.reconnectLater(ws);
      this.failAuth({
        op: "error", code: "TOKEN_EXPIRED", message: "Could not refresh the live query token.",
        hint: "Sign in again and resync the live query.",
      });
    }
  }

  private resetAuth(): void {
    this.authReady = false;
    this.refresh = null;
    this.serverExpiresAt = null;
    this.expiresAt = null;
    this.cancelRefreshTimer();
  }

  private open(): void {
    if (!this.hasActiveConsumers()) return;
    const ws = new this.WsCtor(this.url);
    this.ws = ws;
    this.authReady = false;
    let opened = false;

    ws.addEventListener("open", async () => {
      if (this.ws !== ws) return;
      opened = true;
      this.consecutiveHandshakeFailures = 0;
      for (const sub of this.subs.values()) sub.handshakeErrorNotified = false;
      for (const entries of this.rooms.values()) {
        for (const entry of entries) entry.handshakeErrorNotified = false;
      }
      for (const entry of this.invalidationListeners) entry.handshakeErrorNotified = false;
      let token: string | null | undefined;
      try {
        token = await this.getToken?.();
      } catch {
        // Transient token refresh failure: close this stalled socket and retry with backoff.
        this.reconnectLater(ws);
        return;
      }
      if (this.ws !== ws) return;
      this.reconnectAttempts = 0;
      if (token) {
        ws.send(
          JSON.stringify({
            op: "auth",
            token,
            sessionId: this.sessionId,
            ...(this.agentName ? { agentName: this.agentName } : {}),
          }),
        );
      }
      this.resume(ws);
    });

    ws.addEventListener("message", (evt) => {
      if (this.ws !== ws) return;
      let parsed: LiveQueryServerFrame;
      try {
        parsed = JSON.parse(String(evt.data)) as LiveQueryServerFrame;
      } catch (err) {
        for (const sub of [...this.subs.values()]) {
          sub.onFrame({
            op: "error",
            subId: sub.frame.subId,
            code: "INTERNAL_ERROR",
            message: `Malformed live query frame: ${String(err)}`,
          });
        }
        return;
      }

      if (parsed.op === "auth_ok") {
        if (this.principalId !== undefined && parsed.principalId !== this.principalId) {
          this.failAuth({
            op: "error", code: "UNAUTHENTICATED", message: "The live query account changed.",
            hint: "Create a new client for the signed-in account.",
          });
          return;
        }
        this.principalId = parsed.principalId;
        const oldExpiry = this.expiresAt;
        const expiresAt = typeof parsed.ttlMs === "number" ? Date.now() + parsed.ttlMs : parsed.expiresAt;
        const refreshed = this.refresh === "sent";
        if (refreshed) this.refresh = null;
        if (refreshed && expiresAt !== null && expiresAt <= Date.now()) {
          this.failAuth({
            op: "error", code: "TOKEN_EXPIRED", message: "The refreshed token has already expired.",
            hint: "Return a fresh token from getToken().",
          });
          return;
        }
        this.scheduleRefresh(ws, parsed.expiresAt, expiresAt);
        // Same-principal auth preserves registrations. Only replay if delivery may have paused.
        if (refreshed && (!this.authReady || (oldExpiry !== null && oldExpiry <= Date.now()))) {
          this.resume(ws, true);
        }
        return;
      }
      if (parsed.op === "pong" || parsed.op === "presence") return;
      if (parsed.op === "invalidate") {
        for (const entry of [...this.invalidationListeners]) {
          entry.onInvalidate(parsed.areas, parsed.seq);
        }
        return;
      }
      if (
        parsed.op === "presence_snapshot" ||
        parsed.op === "presence_peer_joined" ||
        parsed.op === "presence_peer_updated" ||
        parsed.op === "presence_peer_left" ||
        parsed.op === "presence_event"
      ) {
        const listeners = this.rooms.get(parsed.room);
        if (listeners) {
          for (const entry of [...listeners]) entry.onFrame(parsed);
        }
        return;
      }

      const subId = "subId" in parsed ? parsed.subId : undefined;
      const roomName = parsed.op === "error" ? parsed.room : undefined;
      if (parsed.op === "error" && roomName) {
        const listeners = this.rooms.get(roomName);
        if (listeners) {
          for (const entry of [...listeners]) entry.onFrame(parsed);
        }
        return;
      }
      // Never route a late frame from a closed subscription to another subscriber.
      const target = subId ? this.subs.get(subId) : undefined;
      if (subId && !target) return;
      if (parsed.op === "error") {
        // Delivery can pause while the server verifies a proactive refresh. A subsequent
        // socket-wide failure is the auth rejection, whereas scoped errors may still be queued.
        const paused = parsed.code === "TOKEN_EXPIRED" && this.authReady;
        if (!subId && this.refresh === "sent" && !paused) {
          this.failAuth(parsed);
          return;
        }
        if (parsed.code === "TOKEN_EXPIRED" && this.getToken) {
          this.authReady = false;
          void this.refreshToken(ws);
          return;
        }
      }
      if (target) {
        if (parsed.op === "subscribed") {
          target.awaitingRegistration = false;
          // Only a fresh events-only listener is caught up at registration. Snapshots
          // and replays must consume their pending data before advancing to this seq.
          if (!target.frame.includeInitial && target.replayAfter == null) {
            target.replayAfter = parsed.seq ?? null;
          }
        }
        if (target.awaitingRegistration && parsed.op !== "error") return;
        if (parsed.op === "snapshot") {
          target.awaitingSync = false;
          target.pendingReplayMaxSeq = undefined;
          target.replayAfter = Math.max(target.replayAfter ?? 0, parsed.seq);
        } else if (parsed.op === "synced") {
          target.awaitingSync = false;
          target.replayAfter = Math.max(target.replayAfter ?? 0, parsed.seq, target.pendingReplayMaxSeq ?? 0);
          target.pendingReplayMaxSeq = undefined;
        } else if (parsed.op === "event") {
          // Hold `replayAfter` until `synced` completes (or until the initial `snapshot`
          // arrives for `includeInitial: true` subs) so an out-of-order live event cannot
          // skip un-replayed changes or turn an un-snapshotted sub into an `afterSeq` resume.
          if (target.awaitingSync) {
            target.pendingReplayMaxSeq = Math.max(target.pendingReplayMaxSeq ?? 0, parsed.seq);
          } else if (!target.frame.includeInitial || target.replayAfter !== undefined) {
            target.replayAfter = Math.max(target.replayAfter ?? 0, parsed.seq);
          }
        }
        target.onFrame(parsed);
        return;
      }

      if (parsed.op === "error") {
        for (const sub of [...this.subs.values()]) {
          sub.onFrame(parsed);
        }
        for (const entries of [...this.rooms.values()]) {
          for (const entry of [...entries]) entry.onFrame(parsed);
        }
        for (const entry of [...this.invalidationListeners]) {
          entry.onError?.(parsed);
        }
      }
    });

    ws.addEventListener("close", () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.resetAuth();
      if (!opened) {
        this.consecutiveHandshakeFailures += 1;
        if (this.consecutiveHandshakeFailures >= MAX_CONSECUTIVE_HANDSHAKE_FAILURES) {
          const message = `Realtime WebSocket handshake failed ${this.consecutiveHandshakeFailures} consecutive times.`;
          for (const sub of [...this.subs.values()]) {
            if (sub.handshakeErrorNotified) continue;
            sub.handshakeErrorNotified = true;
            sub.onFrame({
              op: "error",
              subId: sub.frame.subId,
              code: "UPSTREAM_UNAVAILABLE",
              message,
              hint: "Check network connectivity, server URL, and authentication credentials, then resync.",
            });
          }
          for (const entries of [...this.rooms.values()]) {
            for (const entry of [...entries]) {
              if (entry.handshakeErrorNotified) continue;
              entry.handshakeErrorNotified = true;
              entry.onFrame({
                op: "error",
                room: entry.room,
                code: "UPSTREAM_UNAVAILABLE",
                message,
                hint: "Check network connectivity, server URL, and authentication credentials.",
              });
            }
          }
          for (const entry of [...this.invalidationListeners]) {
            if (entry.handshakeErrorNotified) continue;
            entry.handshakeErrorNotified = true;
            entry.onError?.({
              op: "error",
              code: "UPSTREAM_UNAVAILABLE",
              message,
              hint: "Check network connectivity, server URL, and authentication credentials.",
            });
          }
        }
      }
      if (this.hasActiveConsumers()) {
        this.scheduleReconnect();
      }
    });
  }

  /** Give up `ws`, if it is still the current socket, for a new one after a while. */
  private reconnectLater(ws: WebSocket): void {
    if (this.ws !== ws) return;
    this.ws = null;
    this.resetAuth();
    try {
      ws.close();
    } catch {
      // Ignore close errors.
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || !this.hasActiveConsumers()) return;
    const delayMs = Math.min(250 * 2 ** this.reconnectAttempts, 10_000);
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.open();
    }, delayMs);
  }

  private teardown(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempts = 0;
    this.consecutiveHandshakeFailures = 0;
    this.principalId = undefined;
    this.resetAuth();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.close();
    }
  }
}

/**
 * Promise-pipelined Cap'n Web HTTP batch RPC for control and data operations, binary HTTP for
 * `<1 MiB` asset uploads (upload intents above that), and a multiplexed WebSocket for live queries.
 *
 * Two modes are for the shell of a hosted site, which reaches the database as the site's viewer:
 * `"site"` through `root.site()`, with the browser session cookie instead of a token, and `"embed"`
 * (the page is inside another app) through `root.embeddedSite()`, `getToken` returning its credential.
 */
export class HttpTransport implements FlamingoTransport {
  private readonly config: FlamingoClientConfig & { mode?: "token" | "site" | "embed"; enforceRules?: boolean };
  private readonly baseUrl: string;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly WsCtor: typeof globalThis.WebSocket;
  private realtime: SharedRealtimeSocket | null = null;
  readonly cache?: FlamingoCacheStorage;

  constructor(
    config: FlamingoClientConfig & { mode?: "token" | "site" | "embed"; enforceRules?: boolean },
  ) {
    this.config = config;
    this.baseUrl = config.url.replace(/\/+$/, "");
    this.fetchFn = config.fetch ?? globalThis.fetch.bind(globalThis);
    this.WsCtor = config.WebSocket ?? globalThis.WebSocket;
    if (config.cache === false) {
      this.cache = undefined;
    } else if (config.cache) {
      this.cache = config.cache;
    } else if ((config.mode ?? "token") === "token" && config.cacheScope && typeof indexedDB !== "undefined") {
      this.cache = new IndexedDBCacheStorage(this.baseUrl, config.orgId, config.siteId, config.cacheScope);
    }
  }

  private siteUrl(suffix: string): string {
    return `${this.baseUrl}/v1/orgs/${encodeURIComponent(this.config.orgId)}/sites/${encodeURIComponent(this.config.siteId)}${suffix}`;
  }

  /** One HTTP batch: the calls `fn` makes on `root` (and pipelines on its results) go in one round trip. */
  private async withRoot<T>(fn: (root: RpcStub<FlamingoRpcRootApi>, token: string) => Promise<T>): Promise<T> {
    const token = (await this.config.getToken?.()) ?? "";
    const root = newHttpBatchRpcSession<FlamingoRpcRootApi>(`${this.baseUrl}/rpc`);
    try {
      return await fn(root, token);
    } catch (err) {
      throw normalizeRpcError(err);
    } finally {
      root[Symbol.dispose]?.();
    }
  }

  private authenticate(root: RpcStub<FlamingoRpcRootApi>, token: string): OrgHandle {
    return root.authenticate({ orgId: this.config.orgId, token, sessionId: this.config.sessionId });
  }

  private database(root: RpcStub<FlamingoRpcRootApi>, token: string): DatabaseHandle {
    const { orgId, siteId, sessionId, enforceRules } = this.config;
    switch (this.config.mode) {
      case "site":
        return root.site({ orgId, siteId, ...(enforceRules ? { enforceRules } : {}) }) as unknown as DatabaseHandle;
      case "embed":
        return root.embeddedSite({ orgId, siteId, credential: token }).database() as unknown as DatabaseHandle;
      default:
        return this.authenticate(root, token).site(siteId, { sessionId });
    }
  }

  withDatabase<T>(fn: (db: DatabaseHandle) => Promise<T>): Promise<T> {
    return this.withRoot((root, token) => fn(this.database(root, token)));
  }

  withOrg<T>(fn: (org: OrgHandle) => Promise<T>): Promise<T> {
    return this.withRoot((root, token) => fn(this.authenticate(root, token)));
  }

  /** The database capability over a WebSocket of its own (one Cap'n Web session), until `close()`. */
  async openDatabase(): Promise<EnvConnection> {
    const token = (await this.config.getToken?.()) ?? "";
    const root = newWebSocketRpcSession<FlamingoRpcRootApi>(new this.WsCtor(`${this.baseUrl.replace(/^http/, "ws")}/rpc`));
    const db = this.database(root, token);
    return {
      db: db as unknown as EnvConnection["db"],
      close: () => {
        db[Symbol.dispose]();
        root[Symbol.dispose]();
      },
    };
  }

  /** Pipeline any calls on the root, organization and site capabilities in one HTTP batch. */
  withRpc<T>(fn: (handles: RpcHandles) => Promise<T>): Promise<T> {
    return this.withRoot((root, token) => {
      const org = this.authenticate(root, token);
      return fn({ root, org, db: org.site(this.config.siteId, { sessionId: this.config.sessionId }) });
    });
  }

  async uploadAsset(data: UploadBody, filename: string, mimeType: string): Promise<{ $asset: string }> {
    const sizeBytes = data instanceof Uint8Array ? data.byteLength : data.size;
    if (sizeBytes < MAX_PROXY_ASSET_BYTES) {
      const headers: Record<string, string> = { "Content-Type": mimeType };
      const token = await this.config.getToken?.();
      if (token && this.config.mode === "embed") headers[EMBED_CREDENTIAL_HEADER] = token;
      else if (token) headers.Authorization = `Bearer ${token}`;
      if (this.config.sessionId) headers["X-Flamingo-Session"] = this.config.sessionId;
      if (this.config.agentName) headers["X-Flamingo-Agent-Name"] = this.config.agentName;
      const res = await this.fetchFn(`${this.siteUrl("/assets/upload")}?${new URLSearchParams({ filename })}`, {
        method: "POST",
        headers,
        body: data as BodyInit,
      });
      if (!res.ok) await throwHttpError(res);
      const uploaded = (await res.json()) as { assetId: string };
      return { $asset: uploaded.assetId };
    }

    const intent = await this.withDatabase((db) => db.createAssetIntent({ filename, mimeType, sizeBytes }));
    await uploadIntentBody(intent, data, { fetch: this.fetchFn, filename });
    return { $asset: intent.assetId };
  }

  private ensureRealtime(): SharedRealtimeSocket {
    if (!this.realtime) {
      const query = this.config.enforceRules ? "?enforceRules=1" : this.config.mode === "embed" ? `?${EMBED_PARAMETER}=1` : "";
      this.realtime = new SharedRealtimeSocket(
        this.siteUrl(`/realtime${query}`).replace(/^http/, "ws"),
        this.WsCtor,
        this.config.getToken,
        this.config.sessionId,
        this.config.agentName,
      );
    }
    return this.realtime;
  }

  subscribe(frame: LiveQuerySubscribeFrame, onFrame: (frame: LiveQueryServerFrame) => void): () => void {
    validateSubscription(frame);
    return this.ensureRealtime().subscribe(frame, onFrame);
  }

  joinPresence(
    room: string,
    opts: { initialState?: Record<string, unknown>; name?: string },
    onFrame: (frame: PresenceServerFrame) => void,
  ): PresenceRoomHandle {
    return this.ensureRealtime().joinPresence(room, opts, onFrame);
  }

  onInvalidate(
    listener: (areas: SiteChangeArea[], seq: number) => void,
    onError?: (error: Extract<LiveQueryServerFrame, { op: "error" }>) => void,
  ): () => void {
    return this.ensureRealtime().onInvalidate(listener, onError);
  }
}
