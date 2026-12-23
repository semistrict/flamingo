import {
  FlamingoError,
  MAX_PRESENCE_ROOM_NAME_LEN,
  type PresenceAgentInfo,
  type PresencePeer,
  type PresenceServerFrame,
  type PrincipalType,
} from "@flamingo/protocol";
import type { FlamingoTransport, PresenceRoomHandle } from "./transport.ts";

export type PresenceRoomStatus = "connecting" | "connected" | "error" | "closed";

export interface PresenceRoomOptions<TState extends Record<string, unknown> = Record<string, unknown>> {
  initialState?: TState;
  /** Optional fallback display name when the auth token carries no name claim. */
  name?: string;
  /** Minimum interval in ms between throttled `update()` flushes (default 33ms; 0 disables throttling). */
  throttleMs?: number;
}

export interface PresenceEventMessage<TPayload = unknown> {
  room: string;
  peerId: string;
  uid: string | null;
  name: string;
  principalType?: PrincipalType;
  agent?: PresenceAgentInfo | null;
  event: string;
  payload: TPayload;
  sentAt: number;
}

export interface PresenceRoomState<TState extends Record<string, unknown> = Record<string, unknown>> {
  status: PresenceRoomStatus;
  selfPeerId: string | null;
  self: PresencePeer<TState> | null;
  others: PresencePeer<TState>[];
  peers: PresencePeer<TState>[];
  error: FlamingoError | null;
}

export interface PresenceRoom<TState extends Record<string, unknown> = Record<string, unknown>> {
  readonly room: string;
  getSnapshot(): PresenceRoomState<TState>;
  subscribe(
    listener: (state: PresenceRoomState<TState>) => void,
    options?: { immediate?: boolean },
  ): () => void;
  /** Shallow-merge a partial state update (throttled and coalesced for smooth high-frequency streams). */
  update(patch: Partial<TState>): void;
  /** Replace this connection's entire ephemeral room state immediately. */
  setState(state: TState): void;
  /** Broadcast an ephemeral event to peers in this room (never stored in SQLite). */
  broadcast<TPayload = unknown>(
    event: string,
    payload?: TPayload,
    options?: { includeSelf?: boolean },
  ): void;
  /** Listen for ephemeral broadcast events (`"*"` receives every event name). */
  onEvent<TPayload = unknown>(
    event: string,
    listener: (message: PresenceEventMessage<TPayload>) => void,
  ): () => void;
  close(): void;
  [Symbol.dispose](): void;
}

const DEFAULT_THROTTLE_MS = 33;

function validateRoomName(raw: string): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed || trimmed.length > MAX_PRESENCE_ROOM_NAME_LEN || /[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Presence room name must be 1..${MAX_PRESENCE_ROOM_NAME_LEN} non-whitespace characters.`,
    );
  }
  return trimmed;
}

/**
 * Create a managed reactive Presence room backed by `FlamingoTransport.joinPresence()`.
 *
 * Follows the same external-store contract as `LiveQuery` (`getSnapshot`, `subscribe`, `close`)
 * so it works seamlessly with vanilla JS, React `useSyncExternalStore`, Preact, and Solid.
 */
export function createPresenceRoom<TState extends Record<string, unknown> = Record<string, unknown>>(
  transport: FlamingoTransport,
  rawRoom: string,
  options: PresenceRoomOptions<TState> = {},
): PresenceRoom<TState> {
  const room = validateRoomName(rawRoom);
  const throttleMs = Math.max(0, options.throttleMs ?? DEFAULT_THROTTLE_MS);
  const listeners = new Set<(state: PresenceRoomState<TState>) => void>();
  const eventListeners = new Map<string, Set<(msg: PresenceEventMessage<unknown>) => void>>();
  const peerMap = new Map<string, PresencePeer<TState>>();

  let status: PresenceRoomStatus = "connecting";
  let selfPeerId: string | null = null;
  let error: FlamingoError | null = null;
  let closed = false;
  let localState: TState = { ...(options.initialState ?? ({} as TState)) };

  let lastFlushAt = 0;
  let pendingPatch: Record<string, unknown> | null = null;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  let snapshot: PresenceRoomState<TState> = {
    status: "connecting",
    selfPeerId: null,
    self: null,
    others: [],
    peers: [],
    error: null,
  };

  const rebuildSnapshot = () => {
    const peers = [...peerMap.values()].sort(
      (a, b) => a.joinedAt - b.joinedAt || a.name.localeCompare(b.name),
    );
    const self = selfPeerId ? (peerMap.get(selfPeerId) ?? null) : null;
    const others = selfPeerId ? peers.filter((p) => p.peerId !== selfPeerId) : peers;
    snapshot = {
      status,
      selfPeerId,
      self,
      others,
      peers,
      error,
    };
    for (const listener of [...listeners]) {
      listener(snapshot);
    }
  };

  const emitEvent = (msg: PresenceEventMessage<unknown>) => {
    const specific = eventListeners.get(msg.event);
    if (specific) {
      for (const fn of [...specific]) fn(msg);
    }
    const wildcard = eventListeners.get("*");
    if (wildcard) {
      for (const fn of [...wildcard]) fn(msg);
    }
  };

  const onFrame = (frame: PresenceServerFrame) => {
    if (closed) return;
    if (frame.op === "presence_snapshot") {
      status = "connected";
      error = null;
      selfPeerId = frame.selfPeerId;
      peerMap.clear();
      for (const peer of frame.peers) {
        peerMap.set(peer.peerId, peer as PresencePeer<TState>);
      }
      // Ensure local state updates made before snapshot arrived are reflected on self.
      const selfPeer = peerMap.get(frame.selfPeerId);
      if (selfPeer) {
        peerMap.set(frame.selfPeerId, {
          ...selfPeer,
          state: { ...selfPeer.state, ...localState },
        });
      }
      rebuildSnapshot();
      return;
    }
    if (frame.op === "presence_peer_joined") {
      peerMap.set(frame.peer.peerId, frame.peer as PresencePeer<TState>);
      rebuildSnapshot();
      return;
    }
    if (frame.op === "presence_peer_updated") {
      const existing = peerMap.get(frame.peerId);
      if (!existing) return;
      const nextState = (
        frame.merge ? { ...existing.state, ...frame.state } : { ...frame.state }
      ) as TState;
      peerMap.set(frame.peerId, {
        ...existing,
        state: nextState,
        updatedAt: frame.updatedAt,
      });
      rebuildSnapshot();
      return;
    }
    if (frame.op === "presence_peer_left") {
      if (peerMap.delete(frame.peerId)) {
        rebuildSnapshot();
      }
      return;
    }
    if (frame.op === "presence_event") {
      emitEvent({
        room: frame.room,
        peerId: frame.peerId,
        uid: frame.uid,
        name: frame.name,
        ...(frame.principalType ? { principalType: frame.principalType } : {}),
        ...(frame.agent !== undefined ? { agent: frame.agent } : {}),
        event: frame.event,
        payload: frame.payload,
        sentAt: frame.sentAt,
      });
      return;
    }
    if (frame.op === "error") {
      status = "error";
      error = new FlamingoError(
        frame.code as ConstructorParameters<typeof FlamingoError>[0],
        frame.message,
        { hint: frame.hint },
      );
      rebuildSnapshot();
    }
  };

  const handle: PresenceRoomHandle = transport.joinPresence(
    room,
    {
      initialState: localState,
      ...(options.name ? { name: options.name } : {}),
    },
    onFrame,
  );

  const flushPending = () => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (closed || !pendingPatch) return;
    const patch = pendingPatch;
    pendingPatch = null;
    lastFlushAt = Date.now();
    handle.updateState(patch, true);
  };

  const updateLocalSelf = () => {
    if (!selfPeerId) return;
    const existing = peerMap.get(selfPeerId);
    if (!existing) return;
    peerMap.set(selfPeerId, {
      ...existing,
      state: { ...localState },
      updatedAt: Date.now(),
    });
    rebuildSnapshot();
  };

  const close = () => {
    if (closed) return;
    closed = true;
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    pendingPatch = null;
    handle.close();
    peerMap.clear();
    status = "closed";
    snapshot = {
      status: "closed",
      selfPeerId: null,
      self: null,
      others: [],
      peers: [],
      error: null,
    };
    listeners.clear();
    eventListeners.clear();
  };

  return {
    room,
    getSnapshot: () => snapshot,
    subscribe: (listener, subOptions) => {
      if (closed) return () => {};
      listeners.add(listener);
      if (subOptions?.immediate) listener(snapshot);
      return () => {
        listeners.delete(listener);
      };
    },
    update: (patch) => {
      if (closed) return;
      localState = { ...localState, ...patch };
      updateLocalSelf();
      if (throttleMs <= 0) {
        lastFlushAt = Date.now();
        handle.updateState(patch as Record<string, unknown>, true);
        return;
      }
      pendingPatch = pendingPatch ? { ...pendingPatch, ...patch } : { ...patch };
      const elapsed = Date.now() - lastFlushAt;
      if (elapsed >= throttleMs && flushTimer === null) {
        flushPending();
      } else if (flushTimer === null) {
        flushTimer = setTimeout(flushPending, Math.max(1, throttleMs - elapsed));
      }
    },
    setState: (nextState) => {
      if (closed) return;
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      pendingPatch = null;
      localState = { ...nextState };
      updateLocalSelf();
      lastFlushAt = Date.now();
      handle.updateState(localState, false);
    },
    broadcast: (event, payload, opts) => {
      if (closed) return;
      handle.broadcast(event, payload, opts?.includeSelf);
    },
    onEvent: (event, listener) => {
      if (closed) return () => {};
      let set = eventListeners.get(event);
      if (!set) {
        set = new Set();
        eventListeners.set(event, set);
      }
      const typed = listener as (msg: PresenceEventMessage<unknown>) => void;
      set.add(typed);
      return () => {
        set?.delete(typed);
        if (set && set.size === 0) eventListeners.delete(event);
      };
    },
    close,
    [Symbol.dispose]: close,
  };
}
