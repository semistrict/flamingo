import { useEffect, useRef, useState } from "react";
import type { LiveQueryServerFrame, PresenceViewer } from "@flamingo/protocol";
import { toInspectorRecordItem, type InspectorRecordItem } from "@/lib/inspector-records.ts";
import type { LiveConnectionStatus } from "./inspector-types";

export interface UseInspectorRealtimeOptions {
  orgId: string;
  databaseId: string;
  initialSeq: number;
  initialPresence: PresenceViewer[];
  selectedCollection: string | null;
  onRecordUpsert: (item: InspectorRecordItem) => void;
  onRecordDelete: (path: string) => void;
}

export interface InspectorRealtimeState {
  liveStatus: LiveConnectionStatus;
  liveSeq: number;
  livePresence: PresenceViewer[];
  flashedPaths: Map<string, "create" | "update">;
}

/**
 * Connects to the DatabaseDO hibernating WebSocket for live record updates,
 * presence tracking, and collection re-subscription.
 */
export function useInspectorRealtime({
  orgId,
  databaseId,
  initialSeq,
  initialPresence,
  selectedCollection,
  onRecordUpsert,
  onRecordDelete,
}: UseInspectorRealtimeOptions): InspectorRealtimeState {
  const [liveStatus, setLiveStatus] = useState<LiveConnectionStatus>("connecting");
  const [liveSeq, setLiveSeq] = useState(initialSeq);
  const [livePresence, setLivePresence] = useState<PresenceViewer[]>(initialPresence);
  const [flashedPaths, setFlashedPaths] = useState<Map<string, "create" | "update">>(
    () => new Map(),
  );

  const wsRef = useRef<WebSocket | null>(null);
  const selectedCollectionRef = useRef<string | null>(selectedCollection);
  const onRecordUpsertRef = useRef(onRecordUpsert);
  const onRecordDeleteRef = useRef(onRecordDelete);

  selectedCollectionRef.current = selectedCollection;
  onRecordUpsertRef.current = onRecordUpsert;
  onRecordDeleteRef.current = onRecordDelete;

  useEffect(() => {
    setLiveSeq((prev) => Math.max(prev, initialSeq));
  }, [initialSeq]);

  // Connect to DatabaseDO hibernating WebSocket for live record updates & live presence
  useEffect(() => {
    if (typeof window === "undefined") return;
    let closed = false;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let backoffMs = 1000;

    const wsProto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${wsProto}//${window.location.host}/v1/orgs/${encodeURIComponent(orgId)}/dbs/${encodeURIComponent(databaseId)}/realtime`;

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
      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "insp_col",
          collection,
          collectionGroup: false,
          limit: 100,
          includeInitial: false,
        }),
      );
    };

    const scheduleReconnect = () => {
      if (closed || retryTimer) return;
      const delay = backoffMs;
      backoffMs = Math.min(backoffMs * 2, 10000);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        connect();
      }, delay);
    };

    const connect = () => {
      if (closed) return;
      setLiveStatus((prev) => (prev === "live" ? "reconnecting" : "connecting"));
      let ws: WebSocket;
      try {
        ws = new WebSocket(wsUrl);
      } catch {
        scheduleReconnect();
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
        backoffMs = 1000;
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
        if (msg.op === "subscribed") {
          setLiveStatus("live");
        } else if (msg.op === "presence") {
          setLiveStatus("live");
          setLivePresence(msg.viewers);
        } else if (msg.op === "event") {
          setLiveStatus("live");
          setLiveSeq((prev) => Math.max(prev, msg.seq));
          const item = toInspectorRecordItem(msg.record);
          if (item.collection !== selectedCollectionRef.current) return;

          if (msg.event === "delete" || msg.event === "leave") {
            onRecordDeleteRef.current(item.path);
          } else {
            onRecordUpsertRef.current(item);
            flashPath(
              item.path,
              msg.event === "create" || msg.event === "enter" ? "create" : "update",
            );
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
          setLiveStatus("reconnecting");
          scheduleReconnect();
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
        JSON.stringify({
          op: "subscribe",
          subId: "insp_col",
          collection: selectedCollection,
          collectionGroup: false,
          limit: 100,
          includeInitial: false,
        }),
      );
    }
  }, [selectedCollection]);

  return { liveStatus, liveSeq, livePresence, flashedPaths };
}
