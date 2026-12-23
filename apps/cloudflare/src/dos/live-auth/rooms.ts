import {
  MAX_PRESENCE_EVENT_NAME_LEN,
  MAX_PRESENCE_ROOM_NAME_LEN,
  MAX_PRESENCE_ROOMS_PER_SOCKET,
  MAX_PRESENCE_STATE_BYTES,
  toFlamingoError,
  type AuthContext,
  type LiveQueryClientFrame,
  type PresencePeer,
  type PresenceServerFrame,
} from "@flamingo/protocol";
import { computeInitials, isAuthExpired, sendWsFrame } from "./protocol.ts";
import type { LiveSocketAuthDependencies, SocketAuthAccessor, WsAttachment } from "./types.ts";

const ROOM_STATE_RATE_CAPACITY = 45;
const ROOM_STATE_RATE_REFILL_PER_SEC = 30;
const ROOM_BROADCAST_RATE_CAPACITY = 20;
const ROOM_BROADCAST_RATE_REFILL_PER_SEC = 10;

interface RateBucket {
  tokens: number;
  lastRefillMs: number;
}

interface RoomMember {
  ws: WebSocket;
  peer: PresencePeer;
}

type PendingWsAttachment = WsAttachment & { pendingAuth?: boolean };

export interface PresenceRoomManagerDeps {
  getWebSockets: LiveSocketAuthDependencies["getWebSockets"];
  getMetaOrThrow: LiveSocketAuthDependencies["getMetaOrThrow"];
  socketAuth: SocketAuthAccessor["socketAuth"];
  liveAuth(att: WsAttachment): AuthContext;
  refreshSocketMemberAuth(att: WsAttachment, databaseId: string): Promise<AuthContext>;
}

function consumeToken(
  buckets: Map<string, RateBucket>,
  socketId: string,
  capacity: number,
  refillPerSec: number,
  nowMs: number,
): boolean {
  const existing = buckets.get(socketId);
  if (!existing) {
    buckets.set(socketId, { tokens: capacity - 1, lastRefillMs: nowMs });
    return true;
  }
  const elapsedSec = Math.max(0, (nowMs - existing.lastRefillMs) / 1000);
  const refilled = Math.min(capacity, existing.tokens + elapsedSec * refillPerSec);
  if (refilled < 1) {
    existing.tokens = refilled;
    existing.lastRefillMs = nowMs;
    return false;
  }
  existing.tokens = refilled - 1;
  existing.lastRefillMs = nowMs;
  return true;
}

function deserializeAttachmentSafe(ws: WebSocket): PendingWsAttachment | null {
  try {
    return ws.deserializeAttachment() as PendingWsAttachment | null;
  } catch {
    return null;
  }
}

function serializeAttachmentSafe(ws: WebSocket, att: WsAttachment): void {
  try {
    ws.serializeAttachment(att);
  } catch {
    // socket already closed
  }
}

function normalizeRoomName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PRESENCE_ROOM_NAME_LEN) return null;
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) return null;
  return trimmed;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function jsonByteLength(value: unknown): number | null {
  try {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) return 0;
    return new TextEncoder().encode(encoded).byteLength;
  } catch {
    return null;
  }
}

function displayNameFor(auth: AuthContext, fallbackClientName?: string): string {
  const claimName =
    typeof auth.claims.name === "string" && auth.claims.name.trim()
      ? auth.claims.name.trim()
      : typeof auth.claims.preferred_username === "string" && auth.claims.preferred_username.trim()
        ? auth.claims.preferred_username.trim()
        : null;
  const clientName =
    typeof fallbackClientName === "string" && fallbackClientName.trim()
      ? fallbackClientName.trim().slice(0, 80)
      : null;
  const fallbackId = auth.uid
    ? auth.uid.length > 18
      ? `${auth.uid.slice(0, 12)}…`
      : auth.uid
    : "Guest";
  return (claimName ?? clientName ?? fallbackId).slice(0, 80);
}

function sendRoomError(ws: WebSocket, room: string | undefined, code: string, message: string, hint?: string): void {
  sendWsFrame(ws, {
    op: "error",
    ...(room ? { room } : {}),
    code,
    message,
    ...(hint ? { hint } : {}),
  });
}

/**
 * In-memory ephemeral presence rooms for `DatabaseDO` (cursors, viewports, selections,
 * cursor chat, reactions, and custom SDK presence/broadcast rooms).
 *
 * Room membership is mirrored compactly on `WsAttachment.rooms` so membership survives
 * WebSocket hibernation while high-frequency `presence_state` and `presence_broadcast`
 * frames execute with zero SQLite writes, zero MemberDO RTTs, and zero attachment writes.
 */
export class PresenceRoomManager {
  private hydrated = false;
  private readonly rooms = new Map<string, Map<string, RoomMember>>();
  private readonly socketRooms = new Map<string, Set<string>>();
  private readonly stateRateBuckets = new Map<string, RateBucket>();
  private readonly broadcastRateBuckets = new Map<string, RateBucket>();

  constructor(private readonly deps: PresenceRoomManagerDeps) {}

  clear(): void {
    this.hydrated = false;
    this.rooms.clear();
    this.socketRooms.clear();
    this.stateRateBuckets.clear();
    this.broadcastRateBuckets.clear();
  }

  private isSocketAuthorizedSync(att: PendingWsAttachment, nowMs: number): AuthContext | null {
    if (att.pendingAuth || att.authExpiredNotified || att.grantRevokedNotified) return null;
    const raw = this.deps.socketAuth(att);
    if (!raw || isAuthExpired(raw, nowMs)) return null;
    try {
      return this.deps.liveAuth(att);
    } catch {
      return null;
    }
  }

  private ensureHydrated(): void {
    if (this.hydrated) return;
    this.hydrated = true;
    const nowMs = Date.now();
    for (const ws of this.deps.getWebSockets()) {
      const att = deserializeAttachmentSafe(ws);
      if (!att?.rooms || att.rooms.length === 0) continue;
      const auth = this.isSocketAuthorizedSync(att, nowMs);
      if (!auth) continue;
      const name = att.presence?.name ?? displayNameFor(auth);
      const initials = att.presence?.initials ?? computeInitials(name);
      const joinedAt = att.presence?.joinedAt ?? att.connectedAt ?? nowMs;
      let joinedSet = this.socketRooms.get(att.socketId);
      if (!joinedSet) {
        joinedSet = new Set();
        this.socketRooms.set(att.socketId, joinedSet);
      }
      for (const rawRoom of att.rooms) {
        const room = normalizeRoomName(rawRoom);
        if (!room) continue;
        joinedSet.add(room);
        let members = this.rooms.get(room);
        if (!members) {
          members = new Map();
          this.rooms.set(room, members);
        }
        members.set(att.socketId, {
          ws,
          peer: {
            peerId: att.socketId,
            uid: auth.uid,
            name,
            initials,
            joinedAt,
            updatedAt: nowMs,
            state: {},
          },
        });
      }
    }
  }

  private broadcastToRoom(
    room: string,
    frame: PresenceServerFrame,
    excludeSocketId?: string,
  ): void {
    const members = this.rooms.get(room);
    if (!members || members.size === 0) return;
    const nowMs = Date.now();
    const staleSocketIds: string[] = [];
    for (const [socketId, member] of members.entries()) {
      if (excludeSocketId && socketId === excludeSocketId) continue;
      const att = deserializeAttachmentSafe(member.ws);
      if (!att || !this.isSocketAuthorizedSync(att, nowMs)) {
        staleSocketIds.push(socketId);
        continue;
      }
      sendWsFrame(member.ws, frame);
    }
    for (const staleId of staleSocketIds) {
      this.removeSocket(staleId);
    }
  }

  private persistSocketRooms(ws: WebSocket, att: WsAttachment): void {
    const set = this.socketRooms.get(att.socketId);
    att.rooms = set && set.size > 0 ? [...set] : undefined;
    serializeAttachmentSafe(ws, att);
  }

  async handleJoin(
    ws: WebSocket,
    attachment: WsAttachment,
    frame: Extract<LiveQueryClientFrame, { op: "presence_join" }>,
  ): Promise<void> {
    const room = normalizeRoomName(frame.room);
    if (!room) {
      sendRoomError(ws, undefined, "INVALID_QUERY", "Presence room name must be 1..64 non-whitespace characters.");
      return;
    }
    const initialState = frame.state === undefined ? {} : frame.state;
    if (!isPlainRecord(initialState)) {
      sendRoomError(ws, room, "INVALID_QUERY", "Presence state must be a JSON object.");
      return;
    }
    const stateBytes = jsonByteLength(initialState);
    if (stateBytes === null || stateBytes > MAX_PRESENCE_STATE_BYTES) {
      sendRoomError(
        ws,
        room,
        "INVALID_QUERY",
        `Presence state exceeds the ${MAX_PRESENCE_STATE_BYTES}-byte limit.`,
      );
      return;
    }

    const meta = this.deps.getMetaOrThrow();
    const callerSocketId = attachment.socketId;
    const rawBefore = this.deps.socketAuth(attachment);
    if (!rawBefore) {
      sendRoomError(ws, room, "UNAUTHENTICATED", "Realtime connection is not authenticated.");
      return;
    }
    const callerUid = rawBefore.uid;

    let auth: AuthContext;
    try {
      auth = await this.deps.refreshSocketMemberAuth(attachment, meta.databaseId);
    } catch (err) {
      const flg = toFlamingoError(err);
      sendRoomError(ws, room, flg.code, flg.message, flg.hint);
      if (flg.code === "FORBIDDEN_SCOPE" || flg.code === "UNAUTHENTICATED") {
        this.removeSocket(callerSocketId, ws);
        try {
          ws.close(1008, flg.code);
        } catch {
          // already closed
        }
      }
      return;
    }

    if (typeof ws.readyState === "number" && ws.readyState !== 1) return;
    const latest = deserializeAttachmentSafe(ws);
    if (!latest || latest.pendingAuth || latest.socketId !== callerSocketId || auth.uid !== callerUid) {
      return;
    }

    this.ensureHydrated();
    let joinedSet = this.socketRooms.get(callerSocketId);
    if (!joinedSet) {
      joinedSet = new Set();
      this.socketRooms.set(callerSocketId, joinedSet);
    }
    if (!joinedSet.has(room) && joinedSet.size >= MAX_PRESENCE_ROOMS_PER_SOCKET) {
      sendRoomError(
        ws,
        room,
        "INVALID_QUERY",
        `A single connection can join at most ${MAX_PRESENCE_ROOMS_PER_SOCKET} presence rooms.`,
      );
      return;
    }

    const nowMs = Date.now();
    const name = displayNameFor(auth, frame.name ?? latest.presence?.name);
    const initials = computeInitials(name);
    let members = this.rooms.get(room);
    if (!members) {
      members = new Map();
      this.rooms.set(room, members);
    }
    const existing = members.get(callerSocketId);
    const peer: PresencePeer = {
      peerId: callerSocketId,
      uid: auth.uid,
      name,
      initials,
      joinedAt: existing?.peer.joinedAt ?? nowMs,
      updatedAt: nowMs,
      state: { ...initialState },
    };
    members.set(callerSocketId, { ws, peer });
    joinedSet.add(room);
    this.persistSocketRooms(ws, latest);

    // Collect live authorized peers for snapshot.
    const peers: PresencePeer[] = [];
    const staleSocketIds: string[] = [];
    for (const [id, member] of members.entries()) {
      const att = id === callerSocketId ? latest : deserializeAttachmentSafe(member.ws);
      if (!att || (id !== callerSocketId && !this.isSocketAuthorizedSync(att, nowMs))) {
        staleSocketIds.push(id);
        continue;
      }
      peers.push(member.peer);
    }
    for (const staleId of staleSocketIds) {
      this.removeSocket(staleId);
    }
    peers.sort((a, b) => a.joinedAt - b.joinedAt || a.name.localeCompare(b.name));

    sendWsFrame(ws, {
      op: "presence_snapshot",
      room,
      selfPeerId: callerSocketId,
      peers,
    });

    this.broadcastToRoom(
      room,
      existing
        ? {
            op: "presence_peer_updated",
            room,
            peerId: callerSocketId,
            state: peer.state,
            updatedAt: nowMs,
          }
        : {
            op: "presence_peer_joined",
            room,
            peer,
          },
      callerSocketId,
    );
  }

  handleState(
    ws: WebSocket,
    attachment: WsAttachment,
    frame: Extract<LiveQueryClientFrame, { op: "presence_state" }>,
  ): void {
    const room = normalizeRoomName(frame.room);
    if (!room) {
      sendRoomError(ws, undefined, "INVALID_QUERY", "Invalid presence room name.");
      return;
    }
    if (!isPlainRecord(frame.state)) {
      sendRoomError(ws, room, "INVALID_QUERY", "Presence state must be a JSON object.");
      return;
    }
    const nowMs = Date.now();
    const auth = this.isSocketAuthorizedSync(attachment, nowMs);
    if (!auth) {
      this.removeSocket(attachment.socketId, ws);
      const raw = this.deps.socketAuth(attachment);
      if (raw && isAuthExpired(raw, nowMs)) {
        sendRoomError(ws, room, "TOKEN_EXPIRED", "Authentication token has expired.");
      } else {
        sendRoomError(ws, room, "UNAUTHENTICATED", "Presence update requires an authenticated connection.");
      }
      return;
    }

    if (
      !consumeToken(
        this.stateRateBuckets,
        attachment.socketId,
        ROOM_STATE_RATE_CAPACITY,
        ROOM_STATE_RATE_REFILL_PER_SEC,
        nowMs,
      )
    ) {
      // Silently drop excess high-frequency cursor/state updates to avoid flooding the socket with error frames.
      return;
    }

    this.ensureHydrated();
    const members = this.rooms.get(room);
    const member = members?.get(attachment.socketId);
    if (!member) {
      sendRoomError(ws, room, "INVALID_QUERY", `Join presence room '${room}' before updating state.`);
      return;
    }

    const nextState = frame.merge ? { ...member.peer.state, ...frame.state } : { ...frame.state };
    const nextBytes = jsonByteLength(nextState);
    if (nextBytes === null || nextBytes > MAX_PRESENCE_STATE_BYTES) {
      sendRoomError(
        ws,
        room,
        "INVALID_QUERY",
        `Presence state exceeds the ${MAX_PRESENCE_STATE_BYTES}-byte limit.`,
      );
      return;
    }

    member.peer = {
      ...member.peer,
      state: nextState,
      updatedAt: nowMs,
    };

    this.broadcastToRoom(
      room,
      {
        op: "presence_peer_updated",
        room,
        peerId: attachment.socketId,
        state: frame.state,
        ...(frame.merge ? { merge: true } : {}),
        updatedAt: nowMs,
      },
      attachment.socketId,
    );
  }

  handleBroadcast(
    ws: WebSocket,
    attachment: WsAttachment,
    frame: Extract<LiveQueryClientFrame, { op: "presence_broadcast" }>,
  ): void {
    const room = normalizeRoomName(frame.room);
    if (!room) {
      sendRoomError(ws, undefined, "INVALID_QUERY", "Invalid presence room name.");
      return;
    }
    const eventName = typeof frame.event === "string" ? frame.event.trim() : "";
    if (!eventName || eventName.length > MAX_PRESENCE_EVENT_NAME_LEN) {
      sendRoomError(
        ws,
        room,
        "INVALID_QUERY",
        `Presence broadcast event name must be 1..${MAX_PRESENCE_EVENT_NAME_LEN} characters.`,
      );
      return;
    }
    if (frame.payload !== undefined) {
      const payloadBytes = jsonByteLength(frame.payload);
      if (payloadBytes === null || payloadBytes > MAX_PRESENCE_STATE_BYTES) {
        sendRoomError(
          ws,
          room,
          "INVALID_QUERY",
          `Presence broadcast payload exceeds the ${MAX_PRESENCE_STATE_BYTES}-byte limit.`,
        );
        return;
      }
    }

    const nowMs = Date.now();
    const auth = this.isSocketAuthorizedSync(attachment, nowMs);
    if (!auth) {
      this.removeSocket(attachment.socketId, ws);
      const raw = this.deps.socketAuth(attachment);
      if (raw && isAuthExpired(raw, nowMs)) {
        sendRoomError(ws, room, "TOKEN_EXPIRED", "Authentication token has expired.");
      } else {
        sendRoomError(ws, room, "UNAUTHENTICATED", "Presence broadcast requires an authenticated connection.");
      }
      return;
    }

    if (
      !consumeToken(
        this.broadcastRateBuckets,
        attachment.socketId,
        ROOM_BROADCAST_RATE_CAPACITY,
        ROOM_BROADCAST_RATE_REFILL_PER_SEC,
        nowMs,
      )
    ) {
      sendRoomError(ws, room, "RATE_LIMITED", "Too many presence broadcasts. Slow down and retry shortly.");
      return;
    }

    this.ensureHydrated();
    const members = this.rooms.get(room);
    const member = members?.get(attachment.socketId);
    if (!member) {
      sendRoomError(ws, room, "INVALID_QUERY", `Join presence room '${room}' before broadcasting events.`);
      return;
    }

    this.broadcastToRoom(
      room,
      {
        op: "presence_event",
        room,
        peerId: attachment.socketId,
        uid: member.peer.uid,
        name: member.peer.name,
        event: eventName,
        ...(frame.payload !== undefined ? { payload: frame.payload } : {}),
        sentAt: nowMs,
      },
      frame.includeSelf ? undefined : attachment.socketId,
    );
  }

  handleLeave(
    ws: WebSocket,
    attachment: WsAttachment,
    frame: Extract<LiveQueryClientFrame, { op: "presence_leave" }>,
  ): void {
    const room = normalizeRoomName(frame.room);
    if (!room) return;
    this.ensureHydrated();
    const joinedSet = this.socketRooms.get(attachment.socketId);
    const members = this.rooms.get(room);
    const wasMember = Boolean(members?.delete(attachment.socketId));
    if (members && members.size === 0) {
      this.rooms.delete(room);
    }
    if (joinedSet) {
      joinedSet.delete(room);
      if (joinedSet.size === 0) this.socketRooms.delete(attachment.socketId);
    }
    this.persistSocketRooms(ws, attachment);
    if (wasMember) {
      this.broadcastToRoom(room, { op: "presence_peer_left", room, peerId: attachment.socketId });
    }
  }

  removeSocket(socketId: string, ws?: WebSocket): void {
    this.stateRateBuckets.delete(socketId);
    this.broadcastRateBuckets.delete(socketId);
    this.ensureHydrated();
    const joinedSet = this.socketRooms.get(socketId);
    if (!joinedSet || joinedSet.size === 0) {
      if (ws) {
        const att = deserializeAttachmentSafe(ws);
        if (att?.rooms) {
          att.rooms = undefined;
          serializeAttachmentSafe(ws, att);
        }
      }
      return;
    }
    const leftRooms = [...joinedSet];
    this.socketRooms.delete(socketId);
    for (const room of leftRooms) {
      const members = this.rooms.get(room);
      if (members) {
        members.delete(socketId);
        if (members.size === 0) this.rooms.delete(room);
      }
    }
    if (ws) {
      const att = deserializeAttachmentSafe(ws);
      if (att && att.rooms) {
        att.rooms = undefined;
        serializeAttachmentSafe(ws, att);
      }
    }
    for (const room of leftRooms) {
      this.broadcastToRoom(room, { op: "presence_peer_left", room, peerId: socketId });
    }
  }

  pruneDeadSockets(liveIds: ReadonlySet<string>): void {
    for (const socketId of [...this.stateRateBuckets.keys()]) {
      if (!liveIds.has(socketId)) this.stateRateBuckets.delete(socketId);
    }
    for (const socketId of [...this.broadcastRateBuckets.keys()]) {
      if (!liveIds.has(socketId)) this.broadcastRateBuckets.delete(socketId);
    }
    for (const socketId of [...this.socketRooms.keys()]) {
      if (!liveIds.has(socketId)) this.removeSocket(socketId);
    }
  }
}
