import { useEffect, useRef, useState } from "react";
import type {
  DatabaseChangeArea,
  LiveQueryClientFrame,
  LiveQueryServerFrame,
  PresenceViewer,
} from "@flamingo/protocol";
import { toInspectorRecordItem, type InspectorRecordItem } from "../../lib/inspector-records.ts";
import type { LiveConnectionStatus } from "./inspector-types";

export interface InspectorRealtimeError {
  code: string;
  message: string;
  subId?: string;
}

export interface InspectorRealtimeMachineState {
  status: LiveConnectionStatus;
  wasEverLive: boolean;
  awaitingReconnectLive: boolean;
  backoffMs: number;
  reconnectCount: number;
  resyncVersion: number;
  liveSeq: number;
  lastError: InspectorRealtimeError | null;
}

export interface InspectorFrameEffect {
  state: InspectorRealtimeMachineState;
  closeAndReconnect?: { code: number; reason: string };
  errorNotification?: InspectorRealtimeError;
  presenceViewers?: PresenceViewer[];
  invalidateAreas?: DatabaseChangeArea[];
  recordEvent?: {
    event: Extract<LiveQueryServerFrame, { op: "event" }>["event"];
    record: Extract<LiveQueryServerFrame, { op: "event" }>["record"];
  };
}

export function createInitialRealtimeState(initialSeq: number): InspectorRealtimeMachineState {
  return {
    status: "connecting",
    wasEverLive: false,
    awaitingReconnectLive: false,
    backoffMs: 1000,
    reconnectCount: 0,
    resyncVersion: 0,
    liveSeq: Math.max(0, Math.floor(initialSeq)),
    lastError: null,
  };
}

function markStateLive(state: InspectorRealtimeMachineState): InspectorRealtimeMachineState {
  const shouldBumpReconnect = state.wasEverLive && state.awaitingReconnectLive;
  return {
    ...state,
    status: "live",
    backoffMs: 1000,
    wasEverLive: true,
    awaitingReconnectLive: shouldBumpReconnect ? false : state.awaitingReconnectLive,
    reconnectCount: shouldBumpReconnect ? state.reconnectCount + 1 : state.reconnectCount,
    lastError: null,
  };
}

function isBacklogExpiredCode(code: string): boolean {
  const normalized = code.trim().toUpperCase();
  return (
    normalized === "BACKLOG_EXPIRED" ||
    normalized === "SUBSCRIPTION_OVERFLOW" ||
    normalized === "REPLAY_GAP"
  );
}

function isAuthReconnectCode(code: string): boolean {
  const normalized = code.trim().toUpperCase();
  return normalized === "FORBIDDEN_SCOPE" || normalized === "UNAUTHENTICATED";
}

export function transitionOnConnectStart(
  state: InspectorRealtimeMachineState,
): InspectorRealtimeMachineState {
  return {
    ...state,
    status: state.wasEverLive ? "reconnecting" : "connecting",
  };
}

export function transitionOnSocketOpen(
  state: InspectorRealtimeMachineState,
): InspectorRealtimeMachineState {
  // The DO only completes the 101 WebSocket upgrade after full auth/scope/org checks.
  return markStateLive(state);
}

export function transitionOnSocketClose(state: InspectorRealtimeMachineState): {
  state: InspectorRealtimeMachineState;
  retryDelayMs: number;
} {
  const retryDelayMs = state.backoffMs;
  return {
    retryDelayMs,
    state: {
      ...state,
      status: "reconnecting",
      awaitingReconnectLive: state.wasEverLive ? true : state.awaitingReconnectLive,
      backoffMs: Math.min(state.backoffMs * 2, 10000),
    },
  };
}

export function buildInspectorSubscribeFrame(
  collection: string,
  afterSeq: number,
): LiveQueryClientFrame {
  return {
    op: "subscribe",
    subId: "insp_col",
    collection,
    collectionGroup: false,
    recursive: false,
    limit: 100,
    includeInitial: false,
    afterSeq: Math.max(0, Math.floor(afterSeq)),
  };
}

export function reduceInspectorServerFrame(
  state: InspectorRealtimeMachineState,
  msg: LiveQueryServerFrame,
): InspectorFrameEffect {
  if (msg.op === "subscribed" || msg.op === "pong") {
    return { state: markStateLive(state) };
  }
  if (msg.op === "synced") {
    const next = markStateLive(state);
    const liveSeq =
      typeof msg.seq === "number" && Number.isFinite(msg.seq)
        ? Math.max(next.liveSeq, msg.seq)
        : next.liveSeq;
    return { state: { ...next, liveSeq } };
  }
  if (msg.op === "presence") {
    return { state: markStateLive(state), presenceViewers: msg.viewers };
  }
  if (msg.op === "invalidate") {
    const next = markStateLive(state);
    const liveSeq =
      typeof msg.seq === "number" && Number.isFinite(msg.seq)
        ? Math.max(next.liveSeq, msg.seq)
        : next.liveSeq;
    return {
      state: { ...next, liveSeq },
      invalidateAreas: Array.isArray(msg.areas) && msg.areas.length > 0 ? msg.areas : undefined,
    };
  }
  if (msg.op === "event") {
    const next = markStateLive(state);
    return {
      state: { ...next, liveSeq: Math.max(next.liveSeq, msg.seq) },
      recordEvent: { event: msg.event, record: msg.record },
    };
  }
  if (msg.op === "overflow") {
    const next = markStateLive(state);
    const liveSeq =
      typeof msg.seq === "number" && Number.isFinite(msg.seq)
        ? Math.max(next.liveSeq, msg.seq)
        : next.liveSeq;
    return {
      state: {
        ...next,
        liveSeq,
        resyncVersion: msg.resyncRequired ? next.resyncVersion + 1 : next.resyncVersion,
      },
    };
  }
  if (msg.op === "error") {
    const errorNotification: InspectorRealtimeError = {
      code: msg.code,
      message: msg.message,
      ...(msg.subId ? { subId: msg.subId } : {}),
    };
    if (isBacklogExpiredCode(msg.code)) {
      return {
        state: {
          ...state,
          resyncVersion: state.resyncVersion + 1,
          lastError: errorNotification,
        },
        errorNotification,
      };
    }
    if (isAuthReconnectCode(msg.code)) {
      return {
        state: {
          ...state,
          status: "reconnecting",
          awaitingReconnectLive: state.wasEverLive ? true : state.awaitingReconnectLive,
          lastError: errorNotification,
        },
        errorNotification,
        closeAndReconnect: { code: 4001, reason: msg.code },
      };
    }
    return {
      state: {
        ...state,
        lastError: errorNotification,
      },
      errorNotification,
    };
  }
  return { state };
}

export interface UseInspectorRealtimeOptions {
  orgId: string;
  databaseId: string;
  initialSeq: number;
  initialPresence: PresenceViewer[];
  selectedCollection: string | null;
  onRecordUpsert: (item: InspectorRecordItem) => void;
  onRecordDelete: (path: string) => void;
  onError?: (error: InspectorRealtimeError) => void;
}

export interface InspectorRealtimeState {
  liveStatus: LiveConnectionStatus;
  liveSeq: number;
  livePresence: PresenceViewer[];
  flashedPaths: Map<string, "create" | "update">;
  areaVersions: Record<DatabaseChangeArea, number>;
  reconnectCount: number;
  resyncVersion: number;
  lastError: InspectorRealtimeError | null;
}

function createInitialAreaVersions(): Record<DatabaseChangeArea, number> {
  return {
    records: 0,
    pages: 0,
    bindings: 0,
    comments: 0,
    rules: 0,
    roles: 0,
    schedules: 0,
    checkpoints: 0,
    audit: 0,
    meta: 0,
  };
}

/**
 * Connects to the DatabaseDO hibernating WebSocket for live record updates,
 * control-plane invalidation pushes, presence tracking, and collection re-subscription.
 */
export function useInspectorRealtime({
  orgId,
  databaseId,
  initialSeq,
  initialPresence,
  selectedCollection,
  onRecordUpsert,
  onRecordDelete,
  onError,
}: UseInspectorRealtimeOptions): InspectorRealtimeState {
  const [liveStatus, setLiveStatus] = useState<LiveConnectionStatus>("connecting");
  const [liveSeq, setLiveSeq] = useState(initialSeq);
  const [livePresence, setLivePresence] = useState<PresenceViewer[]>(initialPresence);
  const [flashedPaths, setFlashedPaths] = useState<Map<string, "create" | "update">>(
    () => new Map(),
  );
  const [areaVersions, setAreaVersions] = useState<Record<DatabaseChangeArea, number>>(
    createInitialAreaVersions,
  );
  const [reconnectCount, setReconnectCount] = useState(0);
  const [resyncVersion, setResyncVersion] = useState(0);
  const [lastError, setLastError] = useState<InspectorRealtimeError | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const machineRef = useRef<InspectorRealtimeMachineState>(createInitialRealtimeState(initialSeq));
  const initialSeqRef = useRef(initialSeq);
  const selectedCollectionRef = useRef<string | null>(selectedCollection);
  const onRecordUpsertRef = useRef(onRecordUpsert);
  const onRecordDeleteRef = useRef(onRecordDelete);
  const onErrorRef = useRef(onError);

  initialSeqRef.current = initialSeq;
  selectedCollectionRef.current = selectedCollection;
  onRecordUpsertRef.current = onRecordUpsert;
  onRecordDeleteRef.current = onRecordDelete;
  onErrorRef.current = onError;

  useEffect(() => {
    const nextSeq = Math.max(machineRef.current.liveSeq, initialSeq);
    if (nextSeq !== machineRef.current.liveSeq) {
      machineRef.current = { ...machineRef.current, liveSeq: nextSeq };
      setLiveSeq(nextSeq);
    }
  }, [initialSeq]);

  // Connect to DatabaseDO hibernating WebSocket for live record updates, invalidations & presence
  useEffect(() => {
    if (typeof window === "undefined") return;
    let closed = false;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const commitMachine = (next: InspectorRealtimeMachineState) => {
      const prev = machineRef.current;
      machineRef.current = next;
      if (next.status !== prev.status) setLiveStatus(next.status);
      if (next.liveSeq !== prev.liveSeq) setLiveSeq(next.liveSeq);
      if (next.reconnectCount !== prev.reconnectCount) setReconnectCount(next.reconnectCount);
      if (next.resyncVersion !== prev.resyncVersion) setResyncVersion(next.resyncVersion);
      if (next.lastError !== prev.lastError) setLastError(next.lastError);
    };

    const resetState = createInitialRealtimeState(initialSeqRef.current);
    machineRef.current = resetState;
    setLiveStatus(resetState.status);
    setLiveSeq(resetState.liveSeq);
    setAreaVersions(createInitialAreaVersions());
    setReconnectCount(0);
    setResyncVersion(0);
    setLastError(null);

    const wsProto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${wsProto}//${window.location.host}/v1/orgs/${encodeURIComponent(orgId)}/dbs/${encodeURIComponent(databaseId)}/realtime?mode=inspector`;

    const flashTimers = new Map<string, ReturnType<typeof setTimeout>>();

    const flashPath = (path: string, kind: "create" | "update") => {
      if (closed) return;
      setFlashedPaths((prev) => {
        const next = new Map(prev);
        next.set(path, kind);
        return next;
      });
      const prevTimer = flashTimers.get(path);
      if (prevTimer) clearTimeout(prevTimer);
      const timer = setTimeout(() => {
        flashTimers.delete(path);
        if (closed) return;
        setFlashedPaths((prev) => {
          if (!prev.has(path)) return prev;
          const next = new Map(prev);
          next.delete(path);
          return next;
        });
      }, 2400);
      flashTimers.set(path, timer);
    };

    const sendSubscribe = (ws: WebSocket, collection: string | null) => {
      if (!collection || ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify(buildInspectorSubscribeFrame(collection, machineRef.current.liveSeq)));
    };

    const scheduleReconnect = (delayMs: number) => {
      if (closed || retryTimer) return;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        connect();
      }, delayMs);
    };

    const connect = () => {
      if (closed) return;
      commitMachine(transitionOnConnectStart(machineRef.current));
      let ws: WebSocket;
      try {
        ws = new WebSocket(wsUrl);
      } catch {
        const closedTransition = transitionOnSocketClose(machineRef.current);
        commitMachine(closedTransition.state);
        scheduleReconnect(closedTransition.retryDelayMs);
        return;
      }
      wsRef.current = ws;

      ws.addEventListener("open", () => {
        if (closed) {
          try {
            ws.close(1000, "unmount");
          } catch {
            // ignore
          }
          return;
        }
        commitMachine(transitionOnSocketOpen(machineRef.current));
        ws.send(JSON.stringify({ op: "presence", page: "/inspector" }));
        sendSubscribe(ws, selectedCollectionRef.current);
        if (pingTimer) clearInterval(pingTimer);
        pingTimer = setInterval(() => {
          if (closed) {
            if (pingTimer) {
              clearInterval(pingTimer);
              pingTimer = null;
            }
            return;
          }
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ op: "ping" }));
          }
        }, 25000);
      });

      ws.addEventListener("message", (ev) => {
        if (closed) return;
        let msg: LiveQueryServerFrame;
        try {
          msg = JSON.parse(String(ev.data)) as LiveQueryServerFrame;
        } catch {
          return;
        }
        const effect = reduceInspectorServerFrame(machineRef.current, msg);
        commitMachine(effect.state);

        if (effect.presenceViewers) {
          setLivePresence(effect.presenceViewers);
        }
        if (effect.invalidateAreas && effect.invalidateAreas.length > 0) {
          const areas = effect.invalidateAreas;
          setAreaVersions((prev) => {
            const next = { ...prev };
            for (const area of areas) {
              if (area in next) next[area] += 1;
            }
            return next;
          });
        }
        if (effect.recordEvent) {
          const item = toInspectorRecordItem(effect.recordEvent.record);
          if (item.collection === selectedCollectionRef.current) {
            if (effect.recordEvent.event === "delete" || effect.recordEvent.event === "leave") {
              onRecordDeleteRef.current(item.path);
            } else {
              onRecordUpsertRef.current(item);
              flashPath(
                item.path,
                effect.recordEvent.event === "create" || effect.recordEvent.event === "enter"
                  ? "create"
                  : "update",
              );
            }
          }
        }
        if (effect.errorNotification) {
          onErrorRef.current?.(effect.errorNotification);
        }
        if (effect.closeAndReconnect) {
          try {
            ws.close(effect.closeAndReconnect.code, effect.closeAndReconnect.reason);
          } catch {
            // ignore
          }
        }
      });

      ws.addEventListener("close", () => {
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        if (wsRef.current === ws) wsRef.current = null;
        if (!closed) {
          const closedTransition = transitionOnSocketClose(machineRef.current);
          commitMachine(closedTransition.state);
          scheduleReconnect(closedTransition.retryDelayMs);
        }
      });
    };

    connect();

    return () => {
      closed = true;
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      for (const timer of flashTimers.values()) {
        clearTimeout(timer);
      }
      flashTimers.clear();
      if (
        wsRef.current &&
        (wsRef.current.readyState === WebSocket.CONNECTING ||
          wsRef.current.readyState === WebSocket.OPEN)
      ) {
        try {
          wsRef.current.close(1000, "unmount");
        } catch {
          // ignore
        }
      }
      wsRef.current = null;
    };
  }, [orgId, databaseId]);

  // Re-subscribe live WebSocket whenever the user switches collections
  useEffect(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ op: "unsubscribe", subId: "insp_col" }));
    if (selectedCollection) {
      ws.send(
        JSON.stringify(buildInspectorSubscribeFrame(selectedCollection, machineRef.current.liveSeq)),
      );
    }
  }, [selectedCollection]);

  return {
    liveStatus,
    liveSeq,
    livePresence,
    flashedPaths,
    areaVersions,
    reconnectCount,
    resyncVersion,
    lastError,
  };
}
