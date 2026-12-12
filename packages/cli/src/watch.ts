import { randomUUID } from "node:crypto";
import {
  FlamingoError,
  THREAD_HEADER,
  MAX_QUERY_LIMIT,
  type LiveQueryEventType,
  type LiveQueryServerFrame,
  type LiveQuerySubscribeFrame,
  type OrderByClause,
  type QueryWhere,
  type RecordEnvelope,
} from "@flamingo/protocol";

export const LIVE_QUERY_EVENTS: readonly LiveQueryEventType[] = ["create", "update", "delete", "enter", "leave"];

/** Minimal WebSocket surface needed by `watchRecords` (compatible with Node, Bun, and test mocks). */
export interface RealtimeSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
  addEventListener(type: "close", listener: (event: { code?: number; reason?: string }) => void): void;
}

export type WebSocketFactory = (url: string, headers: Record<string, string>) => RealtimeSocket;

const WS_OPEN = 1;

export const defaultWebSocketFactory: WebSocketFactory = (url, headers) => {
  // Both Node 24+ (undici) and Bun 1.3+ accept `{ headers }` on the global WebSocket constructor.
  const Ctor = globalThis.WebSocket as unknown as new (
    url: string,
    options?: { headers?: Record<string, string> },
  ) => RealtimeSocket;
  return new Ctor(url, { headers });
};

/** Parse a duration such as `500ms`, `10s`, `2m`, `1h`, or bare seconds (`15`). */
export function parseDurationMs(input: string): number {
  const trimmed = input.trim();
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/i.exec(trimmed);
  if (!match) {
    throw new FlamingoError("INVALID_QUERY", `Invalid duration '${input}'.`, {
      hint: "Use a positive duration like '500ms', '10s', '2m', or bare seconds like '30'.",
    });
  }
  const value = Number(match[1]);
  const unit = (match[2] ?? "s").toLowerCase();
  const factor = unit === "ms" ? 1 : unit === "s" ? 1_000 : unit === "m" ? 60_000 : 3_600_000;
  const ms = Math.round(value * factor);
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new FlamingoError("INVALID_QUERY", `Duration '${input}' must be greater than zero.`);
  }
  return ms;
}

/** Parse a comma-separated list of LiveQuery event transitions. */
export function parseEventFilter(input: string): Set<LiveQueryEventType> {
  const parts = input
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new FlamingoError("INVALID_QUERY", "Specify at least one event type for --events.", {
      hint: `Valid events: ${LIVE_QUERY_EVENTS.join(", ")}.`,
    });
  }
  const allowed = new Set<string>(LIVE_QUERY_EVENTS);
  const result = new Set<LiveQueryEventType>();
  for (const part of parts) {
    if (!allowed.has(part)) {
      throw new FlamingoError("INVALID_QUERY", `Unknown event type '${part}'.`, {
        hint: `Valid events: ${LIVE_QUERY_EVENTS.join(", ")}.`,
      });
    }
    result.add(part as LiveQueryEventType);
  }
  return result;
}

export function buildRealtimeUrl(serverUrl: string, orgId: string, databaseId: string): string {
  const url = new URL(
    `/v1/orgs/${encodeURIComponent(orgId)}/dbs/${encodeURIComponent(databaseId)}/realtime`,
    serverUrl,
  );
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

export type WatchStopReason =
  | "once_snapshot"
  | "once_event"
  | "count"
  | "timeout"
  | "overflow"
  | "closed"
  | "aborted";

export type WatchEventFrame = Extract<LiveQueryServerFrame, { op: "event" }>;
export type WatchOverflowFrame = Extract<LiveQueryServerFrame, { op: "overflow" }>;

export interface WatchOptions {
  serverUrl: string;
  orgId: string;
  databaseId: string;
  token: string;
  sessionId?: string;
  thread?: string;
  collection: string;
  collectionGroup?: boolean;
  recursive?: boolean;
  where?: QueryWhere;
  orderBy?: OrderByClause[];
  limit?: number;
  includeInitial?: boolean;
  afterSeq?: number;
  maxEventsPerSecond?: number;
  events?: Set<LiveQueryEventType>;
  /** Maximum time to stay connected in milliseconds. */
  timeoutMs?: number;
  /** Long-polling mode: return immediately once initial data or the first matching event arrives. */
  once?: boolean;
  /** Stop after receiving this many matching live events. */
  count?: number;
  /** Called for each emitted frame (snapshot, matching event, overflow, or timeout) in streaming mode. */
  onFrame?: (frame: Record<string, unknown>) => void;
  /** Optional abort signal (e.g. from SIGINT/SIGTERM). */
  signal?: AbortSignal;
  /** Custom WebSocket factory (defaults to globalThis.WebSocket). */
  webSocketFactory?: WebSocketFactory;
}

export interface WatchResult {
  subId: string;
  collection: string;
  recursive: boolean;
  collectionGroup: boolean;
  lastSeq: number | null;
  snapshot: { seq: number; records: RecordEnvelope[]; truncated?: boolean } | null;
  events: WatchEventFrame[];
  overflow: WatchOverflowFrame | null;
  timedOut: boolean;
  reason: WatchStopReason;
}

/**
 * Open a LiveQuery WebSocket subscription against a Flamingo database and stream or collect
 * frames until `--once`, `--count`, `--timeout`, overflow, server error, or abort.
 */
export async function watchRecords(options: WatchOptions): Promise<WatchResult> {
  const recursive = Boolean(options.recursive);
  const collectionGroup = Boolean(options.collectionGroup);
  if (recursive && collectionGroup) {
    throw new FlamingoError("INVALID_QUERY", "Cannot combine --recursive and --collection-group in a subscription.");
  }

  const collection = recursive
    ? options.collection.replace(/^\/+|\/+$/g, "") || "*"
    : options.collection.replace(/^\/+|\/+$/g, "");
  if (!collection) {
    throw new FlamingoError("INVALID_QUERY", "Specify a collection path (or '*' with --recursive).");
  }

  const limit = options.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_QUERY_LIMIT) {
    throw new FlamingoError("INVALID_QUERY", `--limit must be an integer between 1 and ${MAX_QUERY_LIMIT}.`);
  }
  if (options.count !== undefined && (!Number.isInteger(options.count) || options.count < 1)) {
    throw new FlamingoError("INVALID_QUERY", "--count must be a positive integer.");
  }
  if (options.afterSeq !== undefined && (!Number.isInteger(options.afterSeq) || options.afterSeq < 0)) {
    throw new FlamingoError("INVALID_QUERY", "--after-seq must be a non-negative integer.");
  }
  if (
    options.maxEventsPerSecond !== undefined &&
    (!Number.isInteger(options.maxEventsPerSecond) ||
      options.maxEventsPerSecond < 1 ||
      options.maxEventsPerSecond > 1000)
  ) {
    throw new FlamingoError("INVALID_QUERY", "--max-events-per-sec must be an integer between 1 and 1000.");
  }

  const subId = `sub_${randomUUID().slice(0, 8)}`;
  const includeInitial = options.afterSeq !== undefined ? false : (options.includeInitial ?? true);
  const subscribeFrame: LiveQuerySubscribeFrame = {
    op: "subscribe",
    subId,
    collection,
    collectionGroup,
    recursive,
    ...(options.where ? { where: options.where } : {}),
    ...(options.orderBy ? { orderBy: options.orderBy } : {}),
    limit,
    includeInitial,
    ...(options.afterSeq !== undefined ? { afterSeq: options.afterSeq } : {}),
    ...(options.maxEventsPerSecond !== undefined ? { maxEventsPerSecond: options.maxEventsPerSecond } : {}),
  };

  const url = buildRealtimeUrl(options.serverUrl, options.orgId, options.databaseId);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${options.token}`,
    ...(options.thread && !options.sessionId ? { [THREAD_HEADER]: options.thread } : {}),
    ...(options.sessionId ? { "X-Flamingo-Session": options.sessionId } : {}),
  };
  const createSocket = options.webSocketFactory ?? defaultWebSocketFactory;

  return new Promise<WatchResult>((resolve, reject) => {
    let settled = false;
    let opened = false;
    let lastSeq: number | null = options.afterSeq ?? null;
    let snapshot: WatchResult["snapshot"] = null;
    const events: WatchEventFrame[] = [];
    let overflow: WatchOverflowFrame | null = null;
    let matchedEvents = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const ws = createSocket(url, headers);

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      options.signal?.removeEventListener("abort", onAbort);
      try {
        if (ws.readyState === WS_OPEN) {
          ws.send(JSON.stringify({ op: "unsubscribe", subId }));
        }
      } catch {
        // Ignore send errors while tearing down.
      }
      try {
        ws.close(1000, "done");
      } catch {
        // Ignore close errors while tearing down.
      }
    };

    const finish = (reason: WatchStopReason) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        subId,
        collection,
        recursive,
        collectionGroup,
        lastSeq,
        snapshot,
        events,
        overflow,
        timedOut: reason === "timeout",
        reason,
      });
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => finish("aborted");

    if (options.signal) {
      if (options.signal.aborted) {
        finish("aborted");
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        options.onFrame?.({ op: "timeout", subId, lastSeq, matchedEvents });
        finish("timeout");
      }, options.timeoutMs);
    }

    ws.addEventListener("open", () => {
      if (settled) return;
      opened = true;
      ws.send(JSON.stringify(subscribeFrame));
    });

    ws.addEventListener("message", (evt) => {
      if (settled) return;
      let frame: LiveQueryServerFrame;
      try {
        const raw = typeof evt.data === "string" ? evt.data : new TextDecoder().decode(evt.data as ArrayBuffer);
        frame = JSON.parse(raw) as LiveQueryServerFrame;
      } catch (err) {
        fail(new FlamingoError("INTERNAL_ERROR", `Malformed live query frame: ${String(err)}`));
        return;
      }

      if (frame.op === "error") {
        fail(
          new FlamingoError(frame.code as FlamingoError["code"], frame.message, {
            ...(frame.hint ? { hint: frame.hint } : {}),
          }),
        );
        return;
      }

      if (frame.op === "snapshot") {
        if (frame.subId !== subId) return;
        lastSeq = frame.seq;
        snapshot = {
          seq: frame.seq,
          records: frame.records,
          ...(frame.truncated ? { truncated: true } : {}),
        };
        options.onFrame?.(frame);
        // Long-poll short-circuit: when `--once` is set (without a live-only `--events` filter),
        // return immediately if matching records already exist in the initial snapshot.
        if (options.once && !options.events && frame.records.length > 0) {
          finish("once_snapshot");
        }
        return;
      }

      if (frame.op === "event") {
        if (frame.subId !== subId) return;
        lastSeq = frame.seq;
        if (options.events && !options.events.has(frame.event)) return;
        matchedEvents++;
        events.push(frame);
        options.onFrame?.(frame);
        if (options.once && matchedEvents >= 1) {
          finish("once_event");
        } else if (options.count !== undefined && matchedEvents >= options.count) {
          finish("count");
        }
        return;
      }

      if (frame.op === "overflow") {
        if (frame.subId !== subId) return;
        lastSeq = frame.seq;
        overflow = frame;
        options.onFrame?.(frame);
        if (options.once || options.count !== undefined) {
          finish("overflow");
        }
      }
    });

    ws.addEventListener("error", (err) => {
      if (settled) return;
      const detail =
        err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string"
          ? (err as { message: string }).message
          : "WebSocket connection failed";
      if (!opened) {
        fail(
          new FlamingoError("UNAUTHENTICATED", `Could not connect to realtime endpoint ${url}: ${detail}`, {
            hint: "Check your server URL, database ID, org ID, and sign-in ('npx @semistrict/flamingo status' or 'npx @semistrict/flamingo login').",
          }),
        );
      } else {
        fail(new FlamingoError("INTERNAL_ERROR", `Realtime connection error: ${detail}`));
      }
    });

    ws.addEventListener("close", (evt) => {
      if (settled) return;
      if (!opened) {
        const reason = evt.reason ? ` (${evt.reason})` : "";
        fail(
          new FlamingoError("UNAUTHENTICATED", `Realtime connection closed before opening (code ${evt.code ?? 1006})${reason}.`, {
            hint: "Verify your sign-in ('npx @semistrict/flamingo login'), --org, and --db.",
          }),
        );
        return;
      }
      finish("closed");
    });
  });
}
