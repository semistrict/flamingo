import { newWebSocketRpcSession, RpcTarget, type RpcStub } from "capnweb";
import { HttpTransport, throwHttpError, type SiteBridgeRpc } from "@flamingo/client";
import {
  FlamingoError,
  toFlamingoError,
  type ApiAccessRequestOptions,
  type FlamingoRpcRootApi,
  type LiveQueryServerFrame,
  type LiveQuerySubscribeFrame,
  type PageApiStatus,
  type SiteDatabaseRpcApi,
  type SiteInfo,
  type SiteSubscription,
  type ThemeAppearance,
} from "@flamingo/protocol";
import { SITE_REQUEST_HEADER, type ShellConfig } from "../../sites/shell-config.ts";
import type { createScopedShellCache } from "../cache.ts";
import { promptOpenLink } from "../link-prompt.ts";
import type { openAccessModal } from "../shell-access-modal.ts";
import { assertValidApiId, connectApiPopup, disconnectApiConnection } from "./api-connections.ts";

/** Cap'n Web errors carry only a message: send the canonical envelope as JSON, as the server does. */
async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw new Error(JSON.stringify(toFlamingoError(err).toEnvelope()));
  }
}

/** A long-lived RPC connection to Flamingo, re-opened after it breaks. */
export class ServerConnection {
  #root: RpcStub<FlamingoRpcRootApi> | null = null;

  root(): RpcStub<FlamingoRpcRootApi> {
    if (!this.#root) {
      const root = newWebSocketRpcSession<FlamingoRpcRootApi>(`${location.origin.replace(/^http/, "ws")}/rpc`);
      root.onRpcBroken(() => {
        if (this.#root === root) this.#root = null;
      });
      this.#root = root;
    }
    return this.#root;
  }
}

class Subscription extends RpcTarget implements SiteSubscription {
  constructor(private readonly onClose: () => void) {
    super();
  }

  close(): void {
    this.onClose();
  }

  [Symbol.dispose](): void {
    this.onClose();
  }
}

export interface SiteBridgeDeps {
  config: ShellConfig;
  viewAsMember: boolean;
  http: HttpTransport;
  server: ServerConnection;
  shellCache: ReturnType<typeof createScopedShellCache>;
  isSharedViewActive: () => boolean;
  effectiveAppearance: () => ThemeAppearance;
  openShellAccessModal: (opts: Parameters<typeof openAccessModal>[0]) => Promise<PageApiStatus>;
}

export class SiteBridge extends RpcTarget implements SiteBridgeRpc {
  readonly #subscriptions = new Set<() => void>();
  readonly #deps: SiteBridgeDeps;

  constructor(deps: SiteBridgeDeps) {
    super();
    this.#deps = deps;
  }

  async info(): Promise<SiteInfo> {
    const { config } = this.#deps;
    return {
      orgId: config.orgId,
      databaseId: config.databaseId,
      databaseName: config.databaseName,
      viewer: config.viewer,
    };
  }

  database(): SiteDatabaseRpcApi {
    const { config, viewAsMember, server } = this.#deps;
    // Forwarded to the server's `site()` capability, which enforces what pages may do.
    return server
      .root()
      .site({
        orgId: config.orgId,
        databaseId: config.databaseId,
        ...(viewAsMember ? { enforceRules: true } : {}),
      }) as unknown as SiteDatabaseRpcApi;
  }

  uploadAsset(data: Blob | Uint8Array, filename: string, mimeType: string): Promise<{ $asset: string }> {
    return guard(() => this.#deps.http.uploadAsset(data, filename, mimeType));
  }

  async subscribe(
    request: LiveQuerySubscribeFrame,
    onFrame: (frame: LiveQueryServerFrame) => void,
  ): Promise<SiteSubscription> {
    // Callbacks received as parameters are released when this call returns: keep a duplicate.
    const callback = (onFrame as unknown as RpcStub<(frame: LiveQueryServerFrame) => void>).dup();
    const unsubscribe = this.#deps.http.subscribe({ ...request, op: "subscribe" }, (frame) => {
      callback(frame).catch(() => close());
    });
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      this.#subscriptions.delete(close);
      unsubscribe();
      callback[Symbol.dispose]();
    };
    this.#subscriptions.add(close);
    return new Subscription(close);
  }

  apis(): Promise<PageApiStatus[]> {
    const { config } = this.#deps;
    return guard(async () => {
      const res = await fetch(`${config.apiBase}/apis`, { headers: { [SITE_REQUEST_HEADER]: "1" } });
      if (!res.ok) await throwHttpError(res);
      return ((await res.json()) as { apis: PageApiStatus[] }).apis;
    });
  }

  fetch(request: Request, api?: string): Promise<Response> {
    const { config, isSharedViewActive } = this.#deps;
    return guard(async () => {
      const target = new URL(request.url);
      if (target.protocol !== "https:" || target.username || target.password || target.port) {
        throw new FlamingoError("INVALID_QUERY", `site.fetch() only calls https:// outside APIs (got '${target.origin}').`);
      }
      const headers = new Headers(request.headers);
      headers.set(SITE_REQUEST_HEADER, "1");
      if (isSharedViewActive()) headers.set("X-Flamingo-Shared-View", "1");
      if (api !== undefined) headers.set("X-Flamingo-Api", api);
      const res = await fetch(`${config.apiBase}/apis/proxy/${target.hostname}${target.pathname}${target.search}`, {
        method: request.method,
        headers,
        body: request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer(),
        redirect: "manual",
      });
      // Errors from Flamingo itself (not from the outside API) reject, like a failed fetch.
      if (res.headers.has("X-Flamingo-Error")) await throwHttpError(res);
      return res;
    });
  }

  connectApi(apiId: string): Promise<PageApiStatus> {
    const { config, isSharedViewActive } = this.#deps;
    return guard(async () => {
      if (isSharedViewActive()) throw new FlamingoError("FORBIDDEN_SCOPE", "Stop sharing this tab before connecting an account.");
      await connectApiPopup({ apiBase: config.apiBase, databaseId: config.databaseId }, apiId);
      const status = (await this.apis()).find((a) => a.id === apiId);
      if (!status) throw new FlamingoError("NOT_FOUND", `Outside API '${apiId}' is not available to this viewer.`);
      return status;
    });
  }

  requestApiAccess(apiId: string, options?: ApiAccessRequestOptions): Promise<PageApiStatus> {
    const { config, isSharedViewActive, effectiveAppearance, openShellAccessModal } = this.#deps;
    return guard(async () => {
      if (isSharedViewActive()) {
        throw new FlamingoError("FORBIDDEN_SCOPE", "Stop sharing this tab before connecting an account.");
      }
      assertValidApiId(apiId);
      return await openShellAccessModal({
        apiBase: config.apiBase,
        databaseName: config.databaseName,
        apiId,
        options,
        appearance: effectiveAppearance(),
        connectPopup: () => connectApiPopup({ apiBase: config.apiBase, databaseId: config.databaseId }, apiId),
      });
    });
  }

  async download(bytes: Uint8Array, filename: string, mimeType: string): Promise<void> {
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mimeType || "application/octet-stream" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = filename.replace(/[\\/]/g, "_") || "download";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  async open(rawUrl: string): Promise<void> {
    return guard(async () => {
      let target: URL;
      try {
        target = new URL(rawUrl, location.href);
      } catch {
        throw new FlamingoError("INVALID_QUERY", `Invalid URL passed to site.open(): '${rawUrl}'.`);
      }
      if (target.protocol !== "https:" && target.protocol !== "http:") {
        throw new FlamingoError(
          "INVALID_QUERY",
          `site.open() only allows http:// and https:// URLs (got '${target.protocol}').`,
        );
      }
      promptOpenLink(target.href);
    });
  }

  cacheGet(key: string): Promise<string | null> {
    return this.#deps.shellCache.get(key);
  }

  cacheSet(key: string, value: string): Promise<void> {
    return this.#deps.shellCache.set(key, value);
  }

  cacheDelete(key: string): Promise<void> {
    return this.#deps.shellCache.delete(key);
  }

  cacheClear(): Promise<void> {
    return this.#deps.shellCache.clear();
  }

  disconnectApi(apiId: string): Promise<void> {
    const { config, isSharedViewActive } = this.#deps;
    return guard(() => disconnectApiConnection({ apiBase: config.apiBase, isSharedViewActive }, apiId));
  }

  /** The page went away: stop its live queries. */
  shutdown(port: MessagePort): void {
    for (const close of [...this.#subscriptions]) close();
    port.close();
  }
}
