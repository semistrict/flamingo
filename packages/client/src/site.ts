import { newMessagePortRpcSession, type RpcStub } from "capnweb";
import {
  FlamingoError,
  sandboxBaseOf,
  SITE_CONNECT_MESSAGE,
  type ApiAccessRequestOptions,
  type LiveQueryServerFrame,
  type LiveQuerySubscribeFrame,
  type PresenceServerFrame,
  type SiteApiGrantState,
  type SiteApiStatus,
  type SiteBridgeApi,
  type SiteHost,
  type SiteInfo,
  type SiteLocation,
  type SiteNavigateOptions,
  type SiteViewer,
  type UploadBody,
} from "@flamingo/protocol";
import { FlamingoClient } from "./client.ts";
import type { FlamingoCacheStorage } from "./cache.ts";
import { validateSubscription } from "./query-eval.ts";
import type { EnvConnection } from "./env.ts";
import {
  normalizeRpcError,
  type DatabaseHandle,
  type FlamingoTransport,
  type OrgHandle,
  type PresenceRoomHandle,
} from "./transport.ts";

export type { ApiAccessRequestOptions, SiteApiGrantState, SiteApiStatus, SiteHost, SiteLocation, SiteNavigateOptions };

const SITE_HISTORY_BRIDGE_KEY = Symbol.for("flamingo.siteHistory");

interface SiteHistoryBridge {
  getLocation(): SiteLocation;
  navigate(to: string, options?: SiteNavigateOptions): void;
  back(): void;
  forward(): void;
  go(delta: number): void;
  subscribe(listener: (location: SiteLocation) => void): () => void;
}

function getSiteHistoryBridge(): SiteHistoryBridge | null {
  const candidate = (globalThis as Record<symbol, unknown>)[SITE_HISTORY_BRIDGE_KEY];
  if (!candidate || typeof candidate !== "object") return null;
  const bridge = candidate as Partial<SiteHistoryBridge>;
  return typeof bridge.getLocation === "function" &&
    typeof bridge.navigate === "function" &&
    typeof bridge.back === "function" &&
    typeof bridge.forward === "function" &&
    typeof bridge.go === "function" &&
    typeof bridge.subscribe === "function"
    ? (bridge as SiteHistoryBridge)
    : null;
}

/** Outside a Flamingo shell, nothing embeds the page. */
const NO_HOST: SiteHost = Object.freeze({
  embedded: false,
  context: null,
  appearance: null,
  suggestPrompt: () => false,
  onChange: () => () => {},
});

/** The page's head bootstrap (`apps/cloudflare/src/browser/page-host.ts`) puts it there. */
function getSiteHost(): SiteHost {
  return ((globalThis as Record<symbol, unknown>)[Symbol.for("flamingo.siteHost")] as SiteHost | undefined) ?? NO_HOST;
}

function fallbackSiteLocation(): SiteLocation {
  const loc = (globalThis as { location?: Pick<Location, "pathname" | "search" | "hash"> }).location;
  const rawPathname = typeof loc?.pathname === "string" ? loc.pathname : "/";
  const base = sandboxBaseOf(rawPathname);
  const path = (base ? rawPathname.slice(base.length) : rawPathname) || "/";
  const search = typeof loc?.search === "string" ? loc.search : "";
  const hash = typeof loc?.hash === "string" ? loc.hash : "";
  const hist = (globalThis as { history?: { state?: unknown } }).history;
  return {
    path,
    search,
    hash,
    params: new URLSearchParams(search),
    href: `${path}${search}${hash}`,
    state: hist?.state ?? null,
  };
}

/** Cap'n Web bridge interface exposed by the trusted Flamingo shell to sandboxed sites. */
export type SiteBridgeRpc = SiteBridgeApi & {
  requestApiAccess(apiId: string, options?: ApiAccessRequestOptions): Promise<SiteApiStatus>;
};

/**
 * Cache adapter forwarding to the shell's scoped IndexedDB over the Cap'n Web `MessagePort`.
 * Fails open (returns null / no-ops) if the shell does not expose cache methods.
 */
class BridgeCacheStorage implements FlamingoCacheStorage {
  private readonly bridge: RpcStub<SiteBridgeApi>;

  constructor(bridge: RpcStub<SiteBridgeApi>) {
    this.bridge = bridge;
  }

  async get(key: string): Promise<string | null> {
    try {
      return await this.bridge.cacheGet(key);
    } catch {
      return null;
    }
  }

  async set(key: string, value: string): Promise<void> {
    try {
      await this.bridge.cacheSet(key, value);
    } catch {
      // Best-effort cache.
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await this.bridge.cacheDelete(key);
    } catch {
      // Best-effort cache.
    }
  }

  async clear(): Promise<void> {
    try {
      await this.bridge.cacheClear();
    } catch {
      // Best-effort cache.
    }
  }
}

/**
 * Hosted site pages run in a sandbox without network access; their shell page is
 * their only way out. This transport speaks Cap'n Web RPC to the shell over a `MessagePort`;
 * the shell acts as the person viewing the page, within this one database.
 */
export class BridgeTransport implements FlamingoTransport {
  readonly cache: FlamingoCacheStorage;
  private readonly bridge: RpcStub<SiteBridgeApi>;

  constructor(bridge: RpcStub<SiteBridgeApi>) {
    this.bridge = bridge;
    this.cache = new BridgeCacheStorage(bridge);
  }

  /** The page's database capability, through its shell, until `close()` (or the page goes away). */
  async openDatabase(): Promise<EnvConnection> {
    const db = this.bridge.database();
    return { db: db as unknown as EnvConnection["db"], close: () => db[Symbol.dispose]() };
  }

  async withDatabase<T>(fn: (db: DatabaseHandle) => Promise<T>): Promise<T> {
    const db = this.bridge.database();
    try {
      return await fn(db as unknown as DatabaseHandle);
    } catch (err) {
      throw normalizeRpcError(err);
    } finally {
      db[Symbol.dispose]();
    }
  }

  withOrg<T>(_fn: (org: OrgHandle) => Promise<T>): Promise<T> {
    return Promise.reject(
      new FlamingoError(
        "FORBIDDEN_SCOPE",
        "Hosted pages can only use their own database; organization operations are not available.",
      ),
    );
  }

  async uploadAsset(data: UploadBody, filename: string, mimeType: string): Promise<{ $asset: string }> {
    try {
      // A Blob crosses the MessagePort as a stream; the shell uploads it (in parts when large).
      // Cap'n Web knows no File, which is what a file field gives. A Blob of it copies nothing.
      const body = data instanceof File ? new Blob([data], { type: data.type }) : data;
      return await this.bridge.uploadAsset(body, filename, mimeType);
    } catch (err) {
      throw normalizeRpcError(err);
    }
  }

  subscribe(frame: LiveQuerySubscribeFrame, onFrame: (frame: LiveQueryServerFrame) => void): () => void {
    validateSubscription(frame);
    const subscription = this.bridge.subscribe(frame, onFrame);
    subscription.catch((err: unknown) => {
      const flg = normalizeRpcError(err);
      onFrame({ op: "error", subId: frame.subId, code: flg.code, message: flg.message, hint: flg.hint });
    });
    return () => {
      subscription
        .close()
        .catch(() => {
          // Already closed (e.g. the shell went away with the page).
        })
        .finally(() => subscription[Symbol.dispose]());
    };
  }

  joinPresence(
    room: string,
    opts: { initialState?: Record<string, unknown>; name?: string },
    onFrame: (frame: PresenceServerFrame) => void,
  ): PresenceRoomHandle {
    const remote = this.bridge.joinPresence(room, opts.initialState, onFrame);
    remote.catch((err: unknown) => {
      const flg = normalizeRpcError(err);
      onFrame({ op: "error", room, code: flg.code, message: flg.message, hint: flg.hint });
    });
    let closed = false;
    return {
      updateState: (state, merge) => {
        if (closed) return;
        void remote.updateState(state, merge).catch(() => {});
      },
      broadcast: (event, payload, includeSelf) => {
        if (closed) return;
        void remote.broadcast(event, payload, includeSelf).catch(() => {});
      },
      close: () => {
        if (closed) return;
        closed = true;
        remote
          .close()
          .catch(() => {
            // Already closed (e.g. the shell went away with the page).
          })
          .finally(() => remote[Symbol.dispose]());
      },
    };
  }
}

/** The hosted site itself: its database (`site.db`), who is viewing it, its clean URL/history state, and outside APIs. */
export interface FlamingoSite {
  /** This site's reactive database client (same instance as the top-level `db` returned by `createSiteClient()`). */
  readonly db: FlamingoClient;
  readonly info: SiteInfo;
  readonly viewer: SiteViewer;
  /** Clean site-relative location (never includes `/sandbox/<token>`). */
  readonly location: SiteLocation;
  /** The app the site is shown inside of, if any: its context, its look, and suggesting prompts to it. */
  readonly host: SiteHost;
  /** Navigate to another route, query, or hash within this site (updates real browser history). */
  navigate(to: string, options?: SiteNavigateOptions): void;
  /** Step back one entry in browser history. */
  back(): void;
  /** Step forward one entry in browser history. */
  forward(): void;
  /** Move by `delta` entries in browser history. */
  go(delta: number): void;
  /** Subscribe to site-relative location changes (both `navigate`/`pushState` and browser Back/Forward). */
  onNavigate(listener: (location: SiteLocation) => void): () => void;
  /** Outside APIs installed in `flamingo:apis` that this viewer may call. */
  readonly apis: {
    list(): Promise<SiteApiStatus[]>;
    open(name: string): {
      fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
      status(): Promise<SiteApiStatus | null>;
      /**
       * Open Flamingo's trusted Shell Connection Access modal for this API.
       * Resolves with the latest `SiteApiStatus` (including `grantState`).
       */
      requestAccess(options?: ApiAccessRequestOptions): Promise<SiteApiStatus>;
      connect(): Promise<SiteApiStatus>;
      disconnect(): Promise<void>;
    };
    /**
     * Sign this viewer in to an OAuth API. Call it from a click handler: Flamingo opens the
     * provider's sign-in in a popup. Resolves with the API's status once the popup closes.
     */
    connect(apiId: string): Promise<SiteApiStatus>;
    disconnect(apiId: string): Promise<void>;
  };
  /** `fetch()` for installed outside APIs: Flamingo adds the credential and forwards the request. */
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  /** Save data as a file in the viewer's browser (sites cannot start downloads themselves). */
  download(data: Blob | Uint8Array | string, filename: string, mimeType?: string): Promise<void>;
  /**
   * The bytes of one of the site's own files (`import url from "./chair.glb"`), or of an asset by its URL.
   * The page has no network of its own to load them with. Images, video and audio need none: use their URL.
   */
  readFile(url: string | URL): Promise<Uint8Array>;
  /** Ask the Flamingo shell to open an external http(s) URL in a new tab (confirms off-site links with the viewer). */
  open(url: string | URL): Promise<void>;
}

/**
 * Connect a hosted site to its database, as the person viewing it.
 *
 * ```ts
 * import { createSiteClient } from "/__flamingo/client.js";
 * const { db, site } = await createSiteClient();
 * // `site.db` is the same FlamingoClient instance as `db`.
 * ```
 */
export async function createSiteClient(options: { timeoutMs?: number } = {}): Promise<{
  db: FlamingoClient;
  site: FlamingoSite;
}> {
  const bridge = newMessagePortRpcSession<SiteBridgeRpc>(connectToShell());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new FlamingoError("INTERNAL_ERROR", "The site's Flamingo shell did not answer.", { retryable: true })),
      options.timeoutMs ?? 10_000,
    );
  });
  try {
    const info = await Promise.race([bridge.info(), timeout]);
    const db = new FlamingoClient(new BridgeTransport(bridge));
    return { db, site: new SiteHandle(bridge, info, db) };
  } catch (err) {
    throw normalizeRpcError(err);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ask the shell for a bridge. The site sends its own end of a fresh `MessageChannel` with the
 * request, so the shell's answer can only ever reach this document (never one that replaced it).
 */
function connectToShell(): MessagePort {
  const win = globalThis as unknown as Window;
  if (typeof win.parent === "undefined" || win.parent === win) {
    throw new FlamingoError("INVALID_QUERY", "createSiteClient() only works inside a hosted Flamingo site.", {
      hint: "Outside hosted sites, use createClient({ url, orgId, siteId, getToken }).",
    });
  }
  const channel = new MessageChannel();
  // The shell is served from the same Flamingo origin as this sandboxed page's URL, and only
  // answers documents of its own site (identified by their sandbox path).
  win.parent.postMessage(
    { type: SITE_CONNECT_MESSAGE, sandboxBase: sandboxBaseOf(win.location.pathname) },
    new URL(win.location.href).origin,
    [channel.port2],
  );
  return channel.port1;
}

class SiteHandle implements FlamingoSite {
  readonly db: FlamingoClient;
  readonly viewer: SiteViewer;
  readonly apis: FlamingoSite["apis"];
  readonly info: SiteInfo;
  private readonly bridge: RpcStub<SiteBridgeRpc>;
  #discovery?: Promise<SiteApiStatus[]>;
  #fallbackListeners = new Set<(location: SiteLocation) => void>();

  constructor(bridge: RpcStub<SiteBridgeRpc>, info: SiteInfo, db: FlamingoClient) {
    this.db = db;
    this.bridge = bridge;
    this.info = info;
    this.viewer = info.viewer;
    // Only list() needs discovery. Share the in-flight request, then read fresh on
    // subsequent calls. A failed prefetch must never prevent database access.
    this.#discovery = this.listApis();
    const settled = () => { this.#discovery = undefined; };
    void this.#discovery.then(settled, settled);
    this.apis = {
      list: () => this.#discovery ?? this.listApis(),
      open: (name) => ({
        fetch: (input, init) => this.fetch(input, init, name),
        status: async () => (await this.listApis()).find((a) => a.id === name) ?? null,
        requestAccess: (options) => this.requestAccess(name, options),
        connect: () => this.connect(name),
        disconnect: () => this.apis.disconnect(name),
      }),
      connect: (apiId) => this.connect(apiId),
      disconnect: async (apiId) => {
        try {
          await this.bridge.disconnectApi(apiId);
        } catch (err) {
          throw normalizeRpcError(err);
        }
        this.#discovery = undefined;
      },
    };
  }

  private async listApis(): Promise<SiteApiStatus[]> {
    try {
      return await this.bridge.apis();
    } catch (err) {
      throw normalizeRpcError(err);
    }
  }

  private async requestAccess(apiId: string, options?: ApiAccessRequestOptions): Promise<SiteApiStatus> {
    try {
      const status = await this.bridge.requestApiAccess(apiId, options);
      this.#discovery = undefined;
      return status;
    } catch (err) {
      this.#discovery = undefined;
      throw normalizeRpcError(err);
    }
  }

  private async connect(apiId: string): Promise<SiteApiStatus> {
    try {
      // The shell opens the sign-in popup; the click that led here lets it do so.
      const status = await this.bridge.connectApi(apiId);
      this.#discovery = undefined;
      return status;
    } catch (err) {
      throw normalizeRpcError(err);
    }
  }

  #notifyFallbackListeners(): void {
    if (!this.#fallbackListeners.size) return;
    const loc = fallbackSiteLocation();
    for (const fn of [...this.#fallbackListeners]) {
      try {
        fn(loc);
      } catch (err) {
        setTimeout(() => {
          throw err;
        }, 0);
      }
    }
  }

  get host(): SiteHost {
    return getSiteHost();
  }

  get location(): SiteLocation {
    return getSiteHistoryBridge()?.getLocation() ?? fallbackSiteLocation();
  }

  navigate(to: string, options?: SiteNavigateOptions): void {
    const bridge = getSiteHistoryBridge();
    if (bridge) {
      bridge.navigate(to, options);
      return;
    }
    if (options?.reload) {
      const loc = (globalThis as { location?: Pick<Location, "assign" | "replace"> }).location;
      if (options.replace) loc?.replace?.(to);
      else loc?.assign?.(to);
      return;
    }
    const hist = (globalThis as { history?: Pick<History, "pushState" | "replaceState"> }).history;
    if (options?.replace) hist?.replaceState?.(options.state ?? null, "", to);
    else hist?.pushState?.(options?.state ?? null, "", to);
    this.#notifyFallbackListeners();
  }

  back(): void {
    const bridge = getSiteHistoryBridge();
    if (bridge) {
      bridge.back();
      return;
    }
    (globalThis as { history?: Pick<History, "back"> }).history?.back?.();
  }

  forward(): void {
    const bridge = getSiteHistoryBridge();
    if (bridge) {
      bridge.forward();
      return;
    }
    (globalThis as { history?: Pick<History, "forward"> }).history?.forward?.();
  }

  go(delta: number): void {
    const bridge = getSiteHistoryBridge();
    if (bridge) {
      bridge.go(delta);
      return;
    }
    (globalThis as { history?: Pick<History, "go"> }).history?.go?.(delta);
  }

  onNavigate(listener: (location: SiteLocation) => void): () => void {
    const bridge = getSiteHistoryBridge();
    if (bridge) return bridge.subscribe(listener);
    this.#fallbackListeners.add(listener);
    const hasEvents = typeof globalThis.addEventListener === "function";
    const onChange = () => listener(fallbackSiteLocation());
    if (hasEvents) {
      globalThis.addEventListener("popstate", onChange);
      globalThis.addEventListener("hashchange", onChange);
    }
    return () => {
      this.#fallbackListeners.delete(listener);
      if (hasEvents) {
        globalThis.removeEventListener("popstate", onChange);
        globalThis.removeEventListener("hashchange", onChange);
      }
    };
  }

  async download(data: Blob | Uint8Array | string, filename: string, mimeType?: string): Promise<void> {
    const bytes =
      typeof data === "string"
        ? new TextEncoder().encode(data)
        : data instanceof Uint8Array
          ? data
          : new Uint8Array(await data.arrayBuffer());
    const type = mimeType ?? (data instanceof Blob && data.type ? data.type : typeof data === "string" ? "text/plain;charset=utf-8" : "application/octet-stream");
    try {
      await this.bridge.download(bytes, filename, type);
    } catch (err) {
      throw normalizeRpcError(err);
    }
  }

  async readFile(url: string | URL): Promise<Uint8Array> {
    try {
      return await this.bridge.readFile(new URL(url, document.baseURI).href);
    } catch (err) {
      throw normalizeRpcError(err);
    }
  }

  async open(url: string | URL): Promise<void> {
    try {
      await this.bridge.open(typeof url === "string" ? url : url.toString());
    } catch (err) {
      throw normalizeRpcError(err);
    }
  }

  async fetch(input: RequestInfo | URL, init?: RequestInit, api?: string): Promise<Response> {
    try {
      return await this.bridge.fetch(new Request(input, init), api);
    } catch (err) {
      throw normalizeRpcError(err);
    }
  }
}
