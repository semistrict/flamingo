import { RpcTarget, type RpcStub } from "capnweb";
import { HttpTransport, throwHttpError, type SiteBridgeRpc } from "@flamingo/client";
import {
  FlamingoError,
  toFlamingoError,
  type ApiAccessRequestOptions,
  type LiveQueryServerFrame,
  type LiveQuerySubscribeFrame,
  type PresenceServerFrame,
  type SiteApiStatus,
  type SiteDatabaseRpcApi,
  type SiteInfo,
  type SitePresenceRoom,
  type SiteSubscription,
} from "@flamingo/protocol";
import type { ShellConfig } from "../../sites/shell-config.ts";
import type { createScopedShellCache } from "../cache.ts";
import { promptOpenLink } from "../link-prompt.ts";
import type { ShellAccess } from "./access.ts";
import type { ApiConnections } from "./api-connections.ts";
import { readSiteFile } from "./site-files.ts";

/** Cap'n Web errors carry only a message: send the canonical envelope as JSON, as the server does. */
async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw new Error(JSON.stringify(toFlamingoError(err).toEnvelope()));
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

class PresenceRoomCapability extends RpcTarget implements SitePresenceRoom {
  constructor(
    private readonly onUpdateState: (state: Record<string, unknown>, merge: boolean) => void,
    private readonly onBroadcast: (event: string, payload?: unknown, includeSelf?: boolean) => void,
    private readonly onClose: () => void,
  ) {
    super();
  }

  updateState(state: Record<string, unknown>, merge: boolean): void {
    this.onUpdateState(state, merge);
  }

  broadcast(event: string, payload?: unknown, includeSelf?: boolean): void {
    this.onBroadcast(event, payload, includeSelf);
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
  access: ShellAccess;
  http: HttpTransport;
  shellCache: ReturnType<typeof createScopedShellCache>;
  isSharedViewActive: () => boolean;
  apis: ApiConnections;
  /** Ask the viewer, in Flamingo's own dialog, to let the page use an outside API. */
  requestApiAccess: (apiId: string, options?: ApiAccessRequestOptions) => Promise<SiteApiStatus>;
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
      siteId: config.databaseId,
      siteName: config.databaseName,
      viewer: config.viewer,
    };
  }

  database(): SiteDatabaseRpcApi {
    // Forwarded to the server's capability for sites, which enforces what pages may do.
    return this.#deps.access.site() as unknown as SiteDatabaseRpcApi;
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

  async joinPresence(
    room: string,
    initialState: Record<string, unknown> | undefined,
    onFrame: (frame: PresenceServerFrame) => void,
  ): Promise<SitePresenceRoom> {
    const trimmed = typeof room === "string" ? room.trim() : "";
    if (trimmed.toLowerCase().startsWith("flamingo:")) {
      throw new Error(
        JSON.stringify(
          new FlamingoError(
            "FORBIDDEN_SCOPE",
            "Hosted pages cannot join reserved 'flamingo:' presence rooms.",
            { hint: "Use any non-reserved room name such as 'canvas:main' or 'board:1'." },
          ).toEnvelope(),
        ),
      );
    }
    const callback = (onFrame as unknown as RpcStub<(frame: PresenceServerFrame) => void>).dup();
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      this.#subscriptions.delete(close);
      handle.close();
      callback[Symbol.dispose]();
    };
    const handle = this.#deps.http.joinPresence(
      trimmed,
      {
        initialState,
        ...(this.#deps.config.viewer.name ? { name: this.#deps.config.viewer.name } : {}),
      },
      (frame) => {
        callback(frame).catch(() => close());
      },
    );
    this.#subscriptions.add(close);
    return new PresenceRoomCapability(
      (state, merge) => {
        if (!closed) handle.updateState(state, merge);
      },
      (event, payload, includeSelf) => {
        if (!closed) handle.broadcast(event, payload, includeSelf);
      },
      close,
    );
  }

  apis(): Promise<SiteApiStatus[]> {
    return guard(() => this.#deps.apis.list());
  }

  fetch(request: Request, api?: string): Promise<Response> {
    const { config, access, isSharedViewActive } = this.#deps;
    return guard(async () => {
      const target = new URL(request.url);
      if (target.protocol !== "https:" || target.username || target.password || target.port) {
        throw new FlamingoError("INVALID_QUERY", `site.fetch() only calls https:// outside APIs (got '${target.origin}').`);
      }
      const headers = new Headers(request.headers);
      if (isSharedViewActive()) headers.set("X-Flamingo-Shared-View", "1");
      if (api !== undefined) headers.set("X-Flamingo-Api", api);
      const res = await access.fetch(`${config.apiBase}/apis/proxy/${target.hostname}${target.pathname}${target.search}`, {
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

  connectApi(apiId: string): Promise<SiteApiStatus> {
    const { apis } = this.#deps;
    return guard(async () => {
      await apis.connect(apiId);
      const status = (await apis.list()).find((a) => a.id === apiId);
      if (!status) throw new FlamingoError("NOT_FOUND", `Outside API '${apiId}' is not available to this viewer.`);
      return status;
    });
  }

  requestApiAccess(apiId: string, options?: ApiAccessRequestOptions): Promise<SiteApiStatus> {
    return guard(() => this.#deps.requestApiAccess(apiId, options));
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

  readFile(url: string): Promise<Uint8Array> {
    return guard(() => readSiteFile(url, this.#deps.config.sandboxBase));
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
    return guard(() => this.#deps.apis.disconnect(apiId));
  }

  /** The page went away: stop its live queries. */
  shutdown(port: MessagePort): void {
    for (const close of [...this.#subscriptions]) close();
    port.close();
  }
}
