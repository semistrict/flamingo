import {
  newHttpBatchRpcResponse,
  newWebSocketRpcSession,
  type RpcSessionOptions,
} from "capnweb";
import type { WebSocket as NodeWs } from "ws";

/**
 * In-memory Cloudflare Workers `WebSocketPair` + `WebSocketRequestResponsePair`
 * implementation and bridges for Node.js `ws` sockets (both LiveQuery DO upgrades
 * and Cap'n Web `/rpc` WebSocket sessions).
 */

export class LocalWebSocketRequestResponsePair {
  readonly request: string;
  readonly response: string;

  constructor(request: string, response: string) {
    this.request = request;
    this.response = response;
  }
}

type WsEventMap = {
  message: { data: string | ArrayBuffer };
  close: { code: number; reason: string; wasClean: boolean };
  error: { error: unknown };
};

export class LocalWebSocket {
  readyState = 1; // OPEN
  #peer: LocalWebSocket | null = null;
  #accepted = false;
  #queued: Array<{ data: string | ArrayBuffer }> = [];
  #attachment: unknown = null;
  #listeners: {
    [K in keyof WsEventMap]: Set<(ev: WsEventMap[K]) => void>;
  } = {
    message: new Set(),
    close: new Set(),
    error: new Set(),
  };

  _link(peer: LocalWebSocket): void {
    this.#peer = peer;
  }

  accept(): void {
    if (this.#accepted) return;
    this.#accepted = true;
    const pending = this.#queued;
    this.#queued = [];
    for (const msg of pending) {
      this.#dispatch("message", msg);
    }
  }

  serializeAttachment(value: unknown): void {
    this.#attachment = structuredClone(value);
  }

  deserializeAttachment(): unknown {
    return this.#attachment === null ? null : structuredClone(this.#attachment);
  }

  addEventListener<K extends keyof WsEventMap>(type: K, listener: (ev: WsEventMap[K]) => void): void {
    this.#listeners[type].add(listener);
  }

  removeEventListener<K extends keyof WsEventMap>(type: K, listener: (ev: WsEventMap[K]) => void): void {
    this.#listeners[type].delete(listener);
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== 1) return;
    const normalized: string | ArrayBuffer =
      typeof data === "string"
        ? data
        : data instanceof ArrayBuffer
          ? data.slice(0)
          : (data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);
    const peer = this.#peer;
    if (!peer || peer.readyState !== 1) return;
    queueMicrotask(() => {
      if (peer.readyState !== 1) return;
      if (peer.#accepted) {
        peer.#dispatch("message", { data: normalized });
      } else {
        peer.#queued.push({ data: normalized });
      }
    });
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    const peer = this.#peer;
    queueMicrotask(() => {
      this.#dispatch("close", { code, reason, wasClean: true });
      if (peer && peer.readyState !== 3) {
        peer.readyState = 3;
        peer.#dispatch("close", { code, reason, wasClean: true });
      }
    });
  }

  #dispatch<K extends keyof WsEventMap>(type: K, event: WsEventMap[K]): void {
    for (const listener of this.#listeners[type]) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures.
      }
    }
  }
}

export class LocalWebSocketPair {
  readonly 0: LocalWebSocket;
  readonly 1: LocalWebSocket;

  constructor() {
    const client = new LocalWebSocket();
    const server = new LocalWebSocket();
    client._link(server);
    server._link(client);
    this[0] = client;
    this[1] = server;
  }
}

/**
 * Bridge a real Node `ws` client connection onto the `client` end of a `LocalWebSocketPair`
 * returned by a Durable Object's `fetch()` upgrade handler.
 */
export function bridgeNodeWebSocketToLocal(nodeWs: NodeWs, localClient: LocalWebSocket): void {
  localClient.addEventListener("message", (ev) => {
    if (nodeWs.readyState !== nodeWs.OPEN) return;
    if (typeof ev.data === "string") {
      nodeWs.send(ev.data);
    } else {
      nodeWs.send(Buffer.from(ev.data));
    }
  });

  localClient.addEventListener("close", (ev) => {
    if (nodeWs.readyState === nodeWs.OPEN || nodeWs.readyState === nodeWs.CONNECTING) {
      const safeCode = ev.code >= 1000 && ev.code <= 4999 && ev.code !== 1005 && ev.code !== 1006 ? ev.code : 1000;
      nodeWs.close(safeCode, ev.reason);
    }
  });

  nodeWs.on("message", (data, isBinary) => {
    if (isBinary) {
      const buf = Array.isArray(data)
        ? Buffer.concat(data)
        : data instanceof ArrayBuffer
          ? Buffer.from(new Uint8Array(data))
          : Buffer.from(data);
      localClient.send(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    } else {
      localClient.send(data.toString());
    }
  });

  nodeWs.on("close", (code, reason) => {
    localClient.close(code || 1000, reason.toString());
  });

  nodeWs.on("error", () => {
    localClient.close(1011, "Socket error");
  });

  localClient.accept();
}

/**
 * Wrap a Node `ws` socket in the minimal standard WebSocket interface expected by
 * `capnweb`'s `newWebSocketRpcSession()`.
 */
export function attachCapnwebNodeWebSocket(
  nodeWs: NodeWs,
  mainTarget: unknown,
  options: RpcSessionOptions,
): void {
  const shim = {
    get readyState() {
      return nodeWs.readyState;
    },
    send(data: string | ArrayBuffer | Uint8Array) {
      if (nodeWs.readyState === nodeWs.OPEN) {
        nodeWs.send(data);
      }
    },
    close(code?: number, reason?: string) {
      if (nodeWs.readyState === nodeWs.OPEN || nodeWs.readyState === nodeWs.CONNECTING) {
        const safeCode =
          code !== undefined && code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1000;
        nodeWs.close(safeCode, reason);
      }
    },
    addEventListener(type: string, listener: (ev: unknown) => void) {
      if (type === "message") {
        nodeWs.on("message", (data, isBinary) => {
          listener({ data: isBinary ? data : data.toString() });
        });
      } else if (type === "close") {
        nodeWs.on("close", (code, reason) => {
          listener({ code, reason: reason.toString(), wasClean: true });
        });
      } else if (type === "error") {
        nodeWs.on("error", (error) => {
          listener({ error });
        });
      } else if (type === "open") {
        if (nodeWs.readyState === nodeWs.OPEN) {
          queueMicrotask(() => listener({}));
        } else {
          nodeWs.once("open", () => listener({}));
        }
      }
    },
    removeEventListener() {},
  };

  newWebSocketRpcSession(shim as unknown as WebSocket, mainTarget, options);
}

/**
 * Handle `/rpc` requests in Node:
 * - HTTP POST -> `capnweb` `newHttpBatchRpcResponse`
 * - WebSocket upgrade -> returns a marker upgrade object whose callback attaches `capnweb` to the Node `ws` socket.
 */
export interface NodeUpgradeResponse {
  status: 101;
  headers: Headers;
  webSocket?: LocalWebSocket;
  onUpgrade?: (nodeWs: NodeWs) => void;
}

export async function handleNodeCapnwebRpc(
  request: Request,
  mainTarget: unknown,
  options: RpcSessionOptions,
): Promise<Response> {
  if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
    const marker: NodeUpgradeResponse = {
      status: 101,
      headers: new Headers(),
      onUpgrade: (nodeWs) => attachCapnwebNodeWebSocket(nodeWs, mainTarget, options),
    };
    return marker as unknown as Response;
  }
  return await newHttpBatchRpcResponse(request, mainTarget, options);
}
