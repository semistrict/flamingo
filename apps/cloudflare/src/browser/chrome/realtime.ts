import type { LiveQueryServerFrame, PresenceServerFrame } from "@flamingo/protocol";

export type PresenceUpdate = "connecting" | "offline" | Extract<LiveQueryServerFrame, { op: "presence" }>;

/** The server allows two reports of the page a second, and an error on the socket fails the page's live queries. */
const PAGE_REPORT_INTERVAL_MS = 1000;

/**
 * One shell's cookie-authenticated socket. HttpTransport owns query registration,
 * replay cursors and reconnects. Its last unsubscribe releases its listeners while
 * the shell keeps presence alive across frame navigations.
 */
export class ShellRealtime {
  onPresence?: (update: PresenceUpdate) => void;
  onRoomFrame?: (frame: PresenceServerFrame) => void;
  onSocketOpen?: () => void;
  onSocketClose?: () => void;
  #socket: WebSocket | null = null;
  #ping?: ReturnType<typeof setInterval>;
  #retry?: ReturnType<typeof setTimeout>;
  #idle?: ReturnType<typeof setTimeout>;
  #backoff = 1000;
  #hidden = false;
  /** The page the server knows this viewer to be on. */
  #reportedPage: string | null = null;
  #pageReport?: ReturnType<typeof setTimeout>;
  #nextPageReportAt = 0;

  constructor(private readonly url: string, private readonly presence: boolean) {
    this.#connect();
    // A chromeless page may never subscribe. Bound its speculative connection.
    if (!presence) this.#idle = setTimeout(() => this.#socket?.close(), 10_000);
  }

  /** Only the exact realtime URL in this shell may borrow the socket. */
  transportSocket(): typeof WebSocket {
    return new Proxy(WebSocket, {
      construct: (Socket, args) => {
        if (args.length !== 1 || args[0] !== this.url) return Reflect.construct(Socket, args);
        clearTimeout(this.#idle);
        return new QueryChannel(this.#connect(), this.presence, () => this.#hidden);
      },
    });
  }

  get isOpen(): boolean {
    return this.#socket?.readyState === WebSocket.OPEN;
  }

  sendFrame(frame: unknown): boolean {
    if (this.#socket?.readyState !== WebSocket.OPEN) return false;
    try {
      this.#socket.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  /** Report the page this viewer is on now. After a quick run through several, only the last is reported. */
  pageChanged(): void {
    if (!this.presence) return;
    clearTimeout(this.#pageReport);
    this.#pageReport = setTimeout(() => this.#reportPage(), Math.max(0, this.#nextPageReportAt - Date.now()));
  }

  #reportPage(): void {
    const page = location.pathname;
    if (page === this.#reportedPage || !this.sendFrame({ op: "presence", page })) return;
    this.#reportedPage = page;
    this.#nextPageReportAt = Date.now() + PAGE_REPORT_INTERVAL_MS;
  }

  hide(): void {
    this.#hidden = true;
    clearTimeout(this.#idle);
    clearTimeout(this.#retry);
    clearInterval(this.#ping);
    clearTimeout(this.#pageReport);
    this.#socket?.close(1000, "pagehide");
    this.#socket = null;
  }

  show(): void {
    this.#hidden = false;
    if (this.presence) this.#connect();
  }

  #connect(): WebSocket {
    if (this.#socket && this.#socket.readyState <= WebSocket.OPEN) return this.#socket;
    clearTimeout(this.#retry);
    clearInterval(this.#ping);
    this.onPresence?.("connecting");
    const socket = new WebSocket(this.url);
    this.#socket = socket;
    if (!this.presence) return socket;
    socket.addEventListener("open", () => {
      if (socket !== this.#socket) return;
      this.#backoff = 1000;
      this.#reportedPage = null;
      this.#reportPage();
      this.onSocketOpen?.();
      this.#ping = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ op: "ping" }));
      }, 25_000);
    });
    socket.addEventListener("message", (event) => {
      if (socket !== this.#socket) return;
      // Avoid parsing large snapshots twice. Fall back to parsing if the server
      // changes field order or whitespace.
      const data = String(event.data);
      if (
        data.startsWith('{"op":"') &&
        !data.startsWith('{"op":"presence') &&
        !(data.startsWith('{"op":"error"') && data.includes('"room"'))
      ) {
        return;
      }
      let frame: LiveQueryServerFrame;
      try {
        frame = JSON.parse(data);
      } catch {
        return;
      }
      if (frame.op === "presence" && Array.isArray(frame.viewers)) {
        this.onPresence?.(frame);
      } else if (
        frame.op === "presence_snapshot" ||
        frame.op === "presence_peer_joined" ||
        frame.op === "presence_peer_updated" ||
        frame.op === "presence_peer_left" ||
        frame.op === "presence_event" ||
        (frame.op === "error" && "room" in frame && typeof frame.room === "string")
      ) {
        this.onRoomFrame?.(frame as PresenceServerFrame);
      }
    });
    socket.addEventListener("close", () => {
      if (socket !== this.#socket || this.#hidden) return;
      this.#socket = null;
      clearInterval(this.#ping);
      this.onPresence?.("offline");
      this.onSocketClose?.();
      this.#retry = setTimeout(() => this.#connect(), this.#backoff);
      this.#backoff = Math.min(this.#backoff * 2, 15_000);
    });
    return socket;
  }
}

/** WebSocket surface used by HttpTransport, scoped to one multiplexed query connection. */
class QueryChannel extends EventTarget {
  readonly OPEN = WebSocket.OPEN;
  readonly #listeners = new AbortController();

  constructor(private readonly socket: WebSocket, private readonly keepPresence: boolean, hidden: () => boolean) {
    super();
    const { signal } = this.#listeners;
    const open = () => {
      if (!signal.aborted && socket.readyState === WebSocket.OPEN) this.dispatchEvent(new Event("open"));
    };
    // A warm connection can already be open before the transport registers listeners.
    if (socket.readyState === WebSocket.OPEN) queueMicrotask(open);
    else socket.addEventListener("open", open, { signal });
    socket.addEventListener("message", ({ data }) => this.dispatchEvent(new MessageEvent("message", { data })), { signal });
    socket.addEventListener("close", () => {
      // Let the transport resume from its own cursor after a back/forward cache restore.
      const closed = () => this.dispatchEvent(new Event("close"));
      if (hidden()) window.addEventListener("pageshow", closed, { once: true, signal });
      else closed();
    }, { signal });
  }

  get readyState() {
    return this.socket.readyState;
  }

  send(data: string) {
    this.socket.send(data);
  }

  close() {
    this.#listeners.abort();
    if (!this.keepPresence) this.socket.close();
  }
}
