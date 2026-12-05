import { newHttpBatchRpcSession, type RpcStub } from "capnweb";
import {
  FlamingoError,
  parseErrorEnvelope,
  toFlamingoError,
  MAX_PROXY_ASSET_BYTES,
  type FlamingoRpcRootApi,
  type LiveQueryServerFrame,
  type LiveQuerySubscribeFrame,
  type TenantRpcApi,
} from "@flamingo/protocol";

/**
 * How a `FlamingoClient` reaches Flamingo. `HttpTransport` talks to the HTTP API directly
 * (servers, agents, CLIs); a hosted page's transport goes through its shell (see `site.ts`).
 */
/** A (promise-pipelined) database capability. */
export type DatabaseHandle = ReturnType<RpcStub<TenantRpcApi>["database"]>;
/** A (promise-pipelined) organization capability. */
export type TenantHandle = ReturnType<RpcStub<FlamingoRpcRootApi>["authenticate"]>;

export interface RpcHandles {
  root: RpcStub<FlamingoRpcRootApi>;
  tenant: TenantHandle;
  db: DatabaseHandle;
}

export interface FlamingoTransport {
  /** Run (pipelined) calls on the database capability. */
  withDatabase<T>(fn: (db: DatabaseHandle) => Promise<T>): Promise<T>;
  /** Run calls on the organization capability. */
  withTenant<T>(fn: (tenant: TenantHandle) => Promise<T>): Promise<T>;
  uploadAsset(bytes: Uint8Array, filename: string, mimeType: string): Promise<{ $asset: string }>;
  /** Open a live query; returns a function that closes it. */
  subscribe(frame: LiveQuerySubscribeFrame, onFrame: (frame: LiveQueryServerFrame) => void): () => void;
}

export interface FlamingoClientConfig {
  url: string;
  tenantId: string;
  databaseId: string;
  getToken?: () => string | null | Promise<string | null>;
  sessionId?: string;
  fetch?: typeof globalThis.fetch;
  WebSocket?: typeof globalThis.WebSocket;
}

/** The canonical `FlamingoError` of an RPC failure (Cap'n Web carries envelopes as JSON messages). */
export const normalizeRpcError = toFlamingoError;

/** Throw the canonical error of a failed Flamingo HTTP response. */
export async function throwHttpError(res: Response): Promise<never> {
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // Not JSON: fall through to a generic error.
  }
  const e = parseErrorEnvelope(body);
  if (e) {
    throw new FlamingoError(e.code, e.message, {
      status: res.status,
      retryable: e.retryable,
      details: e.details,
      hint: e.hint,
    });
  }
  throw new FlamingoError("INTERNAL_ERROR", `HTTP ${res.status}: ${text}`, { status: res.status });
}

/**
 * Promise-pipelined Cap'n Web HTTP batch RPC for control and data operations, binary HTTP for
 * `<1 MiB` asset uploads (presigned R2 PUTs above that), and WebSockets for live queries.
 *
 * `mode: "site"` (used by a hosted site's shell) reaches the database as the site's viewer
 * through `root.site()`, with the browser session cookie instead of a token.
 */
export class HttpTransport implements FlamingoTransport {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly WsCtor: typeof globalThis.WebSocket;

  constructor(
    private readonly config: FlamingoClientConfig & { mode?: "token" | "site" },
  ) {
    this.baseUrl = config.url.replace(/\/+$/, "");
    this.fetchFn = config.fetch ?? globalThis.fetch.bind(globalThis);
    this.WsCtor = config.WebSocket ?? globalThis.WebSocket;
  }

  private dbUrl(suffix: string): string {
    return `${this.baseUrl}/v1/tenants/${encodeURIComponent(this.config.tenantId)}/dbs/${encodeURIComponent(this.config.databaseId)}${suffix}`;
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

  private authenticate(root: RpcStub<FlamingoRpcRootApi>, token: string): TenantHandle {
    return root.authenticate({ tenantId: this.config.tenantId, token, sessionId: this.config.sessionId });
  }

  withDatabase<T>(fn: (db: DatabaseHandle) => Promise<T>): Promise<T> {
    return this.withRoot((root, token) => {
      if (this.config.mode === "site") {
        const site = root.site({ tenantId: this.config.tenantId, databaseId: this.config.databaseId });
        return fn(site as unknown as DatabaseHandle);
      }
      return fn(this.authenticate(root, token).database(this.config.databaseId, { sessionId: this.config.sessionId }));
    });
  }

  withTenant<T>(fn: (tenant: TenantHandle) => Promise<T>): Promise<T> {
    return this.withRoot((root, token) => fn(this.authenticate(root, token)));
  }

  /** Pipeline any calls on the root, organization and database capabilities in one HTTP batch. */
  withRpc<T>(fn: (handles: RpcHandles) => Promise<T>): Promise<T> {
    return this.withRoot((root, token) => {
      const tenant = this.authenticate(root, token);
      return fn({ root, tenant, db: tenant.database(this.config.databaseId, { sessionId: this.config.sessionId }) });
    });
  }

  async uploadAsset(bytes: Uint8Array, filename: string, mimeType: string): Promise<{ $asset: string }> {
    if (bytes.byteLength < MAX_PROXY_ASSET_BYTES) {
      const headers: Record<string, string> = { "Content-Type": mimeType };
      const token = await this.config.getToken?.();
      if (token) headers.Authorization = `Bearer ${token}`;
      if (this.config.sessionId) headers["X-Flamingo-Session"] = this.config.sessionId;
      const res = await this.fetchFn(`${this.dbUrl("/assets/upload")}?${new URLSearchParams({ filename })}`, {
        method: "POST",
        headers,
        body: bytes as unknown as BodyInit,
      });
      if (!res.ok) await throwHttpError(res);
      const data = (await res.json()) as { assetId: string };
      return { $asset: data.assetId };
    }

    const intent = await this.withDatabase((db) =>
      db.createAssetIntent({ filename, mimeType, sizeBytes: bytes.byteLength }),
    );
    if (intent.status === "staging" && intent.uploadUrl) {
      const putRes = await this.fetchFn(intent.uploadUrl, {
        method: "PUT",
        headers: intent.uploadHeaders,
        body: bytes as unknown as BodyInit,
      });
      if (!putRes.ok) {
        throw new FlamingoError("ASSET_NOT_UPLOADED", `Direct R2 upload failed with HTTP ${putRes.status}.`);
      }
    }
    return { $asset: intent.assetId };
  }

  subscribe(frame: LiveQuerySubscribeFrame, onFrame: (frame: LiveQueryServerFrame) => void): () => void {
    const ws = new this.WsCtor(this.dbUrl("/realtime").replace(/^http/, "ws"));
    let closed = false;

    ws.addEventListener("open", async () => {
      if (closed) return;
      const token = await this.config.getToken?.();
      if (token) {
        ws.send(JSON.stringify({ op: "auth", token, sessionId: this.config.sessionId }));
      }
      ws.send(JSON.stringify(frame));
    });
    ws.addEventListener("message", (evt) => {
      let parsed: LiveQueryServerFrame;
      try {
        parsed = JSON.parse(String(evt.data)) as LiveQueryServerFrame;
      } catch (err) {
        onFrame({ op: "error", subId: frame.subId, code: "INTERNAL_ERROR", message: `Malformed live query frame: ${String(err)}` });
        return;
      }
      onFrame(parsed);
    });

    return () => {
      closed = true;
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ op: "unsubscribe", subId: frame.subId }));
      }
      ws.close();
    };
  }
}
