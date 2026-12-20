import {
  errorFromResponse,
  FlamingoError,
  isErrorCode,
  toFlamingoError,
  type AuthContext,
  type LiveQuery,
  type LiveQueryServerFrame,
  type WatchEvent,
} from "@flamingo/protocol";
import type { Watch } from "@flamingo/core";
import { BINDING_SOCKET_HEADER, PRE_AUTH_HEADER } from "../realtime-headers.ts";

/** The one subscription on a watch's socket. */
const SUB_ID = "watch";
/** Reconnecting a dropped socket waits this long first, doubling up to {@link RECONNECT_MAX_MS}. */
const RECONNECT_MIN_MS = 250;
const RECONNECT_MAX_MS = 10_000;
/** Failed reconnects in a row after which a watch gives up (and says so with an `error` event). */
const MAX_RECONNECTS = 6;

/** What a watch's socket is opened on: a `DatabaseDO` stub (its hibernating live query engine). */
interface RealtimeHost {
  fetch(request: Request): Promise<Response>;
}

/**
 * Follow `query` for a binding (`this.env.DB.watch`) on the database's live query engine, over a
 * WebSocket of the Worker's own to its `DatabaseDO`, opened as the binding (its `bindingId`: no
 * Security Rules; see `BINDING_SOCKET_HEADER`). `onChange` gets a snapshot, then each change, one
 * at a time. Resolves once subscribed; rejects with why the query cannot be followed.
 *
 * The engine does the work (matching, the five events, catch-up): this keeps the subscription
 * alive. When the engine says it fell behind (`overflow`), it subscribes again for a fresh
 * snapshot; when the socket drops (the object restarted), it reconnects and catches up from the
 * last event it got (`afterSeq`: a fresh snapshot when that is too old).
 */
export async function watchDatabase(
  host: RealtimeHost,
  origin: string,
  auth: AuthContext,
  query: LiveQuery,
  onChange: (event: WatchEvent) => unknown,
): Promise<Watch> {
  const watch = new DatabaseWatch(host, origin, auth, query, onChange);
  await watch.connect();
  return { close: () => watch.close() };
}

export class DatabaseWatch {
  readonly #host: RealtimeHost;
  readonly #origin: string;
  readonly #auth: AuthContext;
  readonly #query: LiveQuery;
  readonly #onChange: (event: WatchEvent) => unknown;
  #socket: WebSocket | null = null;
  /** The last event's (or snapshot's) sequence number: where to catch up from. */
  #seq: number | null = null;
  #delivering: Promise<unknown> = Promise.resolve();
  #subscribed: { resolve(): void; reject(err: unknown): void } | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #settleReconnectDelay: (() => void) | null = null;
  #reconnectTask: Promise<void> = Promise.resolve();
  #reconnects = 0;
  #closed = false;

  /** Resolves once the current reconnect loop (if any) finishes. */
  get reconnectTask(): Promise<void> {
    return this.#reconnectTask;
  }

  constructor(host: RealtimeHost, origin: string, auth: AuthContext, query: LiveQuery, onChange: (event: WatchEvent) => unknown) {
    this.#host = host;
    this.#origin = origin;
    this.#auth = auth;
    this.#query = query;
    this.#onChange = onChange;
  }

  /** Open the socket and subscribe (catching up when events were seen); resolves once subscribed. */
  async connect(): Promise<void> {
    if (this.#closed) return;
    const response = await this.#host.fetch(
      new Request(`${this.#origin}/realtime`, {
        headers: { Upgrade: "websocket", [PRE_AUTH_HEADER]: JSON.stringify(this.#auth), [BINDING_SOCKET_HEADER]: "1" },
      }),
    );
    const socket = response.webSocket;
    if (this.#closed) {
      if (socket) {
        try {
          socket.accept();
          socket.close(1000, "watch closed");
        } catch {
          // Already closed or unable to accept.
        }
      } else {
        await response.body?.cancel().catch(() => undefined);
      }
      return;
    }
    if (!socket) throw await errorFromResponse(response);
    socket.accept();
    this.#socket = socket;
    const subscribed = new Promise<void>((resolve, reject) => {
      this.#subscribed = { resolve, reject };
    });
    socket.addEventListener("message", (event) => this.#receive(socket, event.data));
    socket.addEventListener("close", () => this.#dropped(socket));
    socket.addEventListener("error", () => this.#dropped(socket));
    this.#subscribe(socket, this.#seq === null);
    await subscribed;
    if (this.#closed) return;
    this.#reconnects = 0;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    const settleDelay = this.#settleReconnectDelay;
    this.#settleReconnectDelay = null;
    settleDelay?.();
    const pendingSubscribed = this.#subscribed;
    this.#subscribed = null;
    pendingSubscribed?.resolve();
    const socket = this.#socket;
    this.#socket = null;
    try {
      socket?.close(1000, "watch closed");
    } catch {
      // Already closed.
    }
  }

  #subscribe(socket: WebSocket, fresh: boolean): void {
    socket.send(
      JSON.stringify({
        op: "subscribe",
        subId: SUB_ID,
        ...this.#query,
        ...(fresh || this.#seq === null ? { includeInitial: true } : { includeInitial: false, afterSeq: this.#seq }),
      }),
    );
  }

  #receive(socket: WebSocket, data: unknown): void {
    if (socket !== this.#socket) return;
    let frame: LiveQueryServerFrame;
    try {
      frame = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer)) as LiveQueryServerFrame;
    } catch {
      return;
    }
    switch (frame.op) {
      case "subscribed":
        this.#subscribed?.resolve();
        this.#subscribed = null;
        return;
      case "snapshot":
        this.#seq = frame.seq;
        this.#deliver({ type: "snapshot", seq: frame.seq, records: frame.records });
        return;
      case "event":
        this.#seq = frame.seq;
        this.#deliver({
          type: frame.event,
          seq: frame.seq,
          record: frame.record,
          ...(frame.previous ? { previous: frame.previous } : {}),
        });
        return;
      case "overflow":
        // Fell behind: start over from a fresh snapshot.
        socket.send(JSON.stringify({ op: "unsubscribe", subId: SUB_ID }));
        this.#subscribe(socket, true);
        return;
      case "error": {
        const error = new FlamingoError(isErrorCode(frame.code) ? frame.code : "INTERNAL_ERROR", frame.message, {
          ...(frame.hint ? { hint: frame.hint } : {}),
        });
        if (this.#subscribed) {
          this.#subscribed.reject(error);
          this.#subscribed = null;
          this.close();
        } else {
          this.#fail(error);
        }
        return;
      }
      default:
        return;
    }
  }

  /** Hand `event` to the binding once it is done with the previous one. */
  #deliver(event: WatchEvent): void {
    this.#delivering = this.#delivering.then(() => (this.#closed ? undefined : this.#onChange(event))).catch(() => undefined);
  }

  /** The watch cannot go on: say why, and stop. */
  #fail(err: unknown): void {
    if (this.#closed) return;
    const error = toFlamingoError(err);
    this.#deliver({ type: "error", code: error.code, message: error.message });
    this.close();
  }

  /** The socket went away: reconnect (catching up), unless the watch was closed. */
  #dropped(socket: WebSocket): void {
    if (socket !== this.#socket || this.#closed) return;
    this.#socket = null;
    if (this.#subscribed) {
      this.#subscribed.reject(new FlamingoError("UPSTREAM_UNAVAILABLE", "The database closed the watch before it started.", { retryable: true }));
      this.#subscribed = null;
      return;
    }
    this.#reconnectTask = this.#reconnect();
  }

  async #reconnect(): Promise<void> {
    while (!this.#closed) {
      if (this.#reconnects >= MAX_RECONNECTS) {
        this.#fail(new FlamingoError("UPSTREAM_UNAVAILABLE", "The watch lost its connection to the database and could not get it back."));
        return;
      }
      await new Promise<void>((resolve) => {
        this.#settleReconnectDelay = resolve;
        this.#reconnectTimer = setTimeout(() => {
          this.#reconnectTimer = null;
          this.#settleReconnectDelay = null;
          resolve();
        }, Math.min(RECONNECT_MIN_MS * 2 ** this.#reconnects, RECONNECT_MAX_MS));
      });
      this.#reconnects += 1;
      if (this.#closed) return;
      try {
        await this.connect();
        return;
      } catch (err) {
        if (this.#closed) return;
        const error = toFlamingoError(err);
        // Refused (no longer a member, a revoked grant): no use trying again.
        if (!error.retryable) {
          this.#fail(error);
          return;
        }
      }
    }
  }
}
