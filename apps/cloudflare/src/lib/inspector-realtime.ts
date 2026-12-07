import type { LiveQueryServerFrame } from "@flamingo/protocol";

export type LiveStatus = "connecting" | "live" | "reconnecting";

export interface InspectorRealtimeHandlers {
  onStatus: (status: LiveStatus) => void;
  /** A record event of the watched collection, or a presence update. */
  onFrame: (frame: LiveQueryServerFrame) => void;
}

/** The database inspector's realtime connection: its presence, plus a subscription to one collection. */
export interface InspectorRealtime {
  /** Subscribe to `collection` instead of the current one (`null` to watch none). */
  watch: (collection: string | null) => void;
  close: () => void;
}

const SUBSCRIPTION_ID = "insp_col";
const PING_INTERVAL_MS = 25_000;
const MAX_BACKOFF_MS = 10_000;

/** The realtime WebSocket URL of a database, on the page's own origin. */
export function inspectorRealtimeUrl(orgId: string, databaseId: string): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/v1/orgs/${encodeURIComponent(orgId)}/dbs/${encodeURIComponent(databaseId)}/realtime`;
}

/**
 * Open the inspector's realtime connection. It reconnects with exponential backoff, keeps itself
 * alive with pings, and resubscribes to the watched collection after every reconnect.
 */
export function connectInspectorRealtime(
  url: string,
  handlers: InspectorRealtimeHandlers,
): InspectorRealtime {
  let socket: WebSocket | null = null;
  let collection: string | null = null;
  let closed = false;
  let everConnected = false;
  let backoffMs = 1000;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const send = (message: object) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };
  const subscribe = () => {
    if (!collection) return;
    send({
      op: "subscribe",
      subId: SUBSCRIPTION_ID,
      collection,
      collectionGroup: false,
      limit: 100,
      includeInitial: false,
    });
  };

  const scheduleReconnect = () => {
    if (closed || retryTimer) return;
    const delay = backoffMs;
    backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connect();
    }, delay);
  };

  const connect = () => {
    if (closed) return;
    handlers.onStatus(everConnected ? "reconnecting" : "connecting");
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      scheduleReconnect();
      return;
    }
    socket = ws;

    ws.addEventListener("open", () => {
      backoffMs = 1000;
      send({ op: "presence", page: "/inspector" });
      subscribe();
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = setInterval(() => send({ op: "ping" }), PING_INTERVAL_MS);
    });

    ws.addEventListener("message", (ev) => {
      let frame: LiveQueryServerFrame;
      try {
        frame = JSON.parse(String(ev.data)) as LiveQueryServerFrame;
      } catch {
        return;
      }
      if (frame.op === "subscribed" || frame.op === "presence" || frame.op === "event") {
        everConnected = true;
        handlers.onStatus("live");
      }
      handlers.onFrame(frame);
    });

    ws.addEventListener("close", () => {
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (socket === ws) socket = null;
      if (!closed) {
        everConnected = true;
        handlers.onStatus("reconnecting");
        scheduleReconnect();
      }
    });
  };

  connect();

  return {
    watch(next) {
      if (next === collection) return;
      send({ op: "unsubscribe", subId: SUBSCRIPTION_ID });
      collection = next;
      subscribe();
    },
    close() {
      closed = true;
      if (pingTimer) clearInterval(pingTimer);
      if (retryTimer) clearTimeout(retryTimer);
      if (socket?.readyState === WebSocket.OPEN) {
        try {
          socket.close(1000, "unmount");
        } catch {
          // Already closing.
        }
      }
      socket = null;
    },
  };
}
