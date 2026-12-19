import { newHttpBatchRpcSession, newMessagePortRpcSession, newWebSocketRpcSession, RpcTarget, type RpcStub } from "capnweb";
import { HttpTransport, throwHttpError, type SiteBridgeRpc } from "@flamingo/client";
import {
  encodeInitFrameName,
  FlamingoError,
  isValidApiId,
  SITE_APPEARANCE_MESSAGE,
  SITE_CONNECT_MESSAGE,
  API_CONNECTED_MESSAGE,
  SITE_HISTORY_GO_MESSAGE,
  SITE_LOCATION_MESSAGE,
  SITE_LOG_MESSAGE,
  LOG_LEVELS,
  MAX_PAGE_LOG_BATCH,
  SITE_NAVIGATE_MESSAGE,
  SITE_OPEN_LINK_MESSAGE,
  SITE_PAGE_BRIDGE_CONNECT_MESSAGE,
  SITE_READY_MESSAGE,
  SITE_SCROLL_MESSAGE,
  SITE_LOAD_BRIDGE_MESSAGE,
  type ApiAccessRequestOptions,
  type PageBridgeRpcApi,
  SITE_UNLOAD_MESSAGE,
  toFlamingoError,
  type FlamingoRpcRootApi,
  type LiveQueryServerFrame,
  type LiveQuerySubscribeFrame,
  type PageLogInput,
  type PageApiStatus,
  type SiteDatabaseRpcApi,
  type SiteInfo,
  type SiteSubscription,
  type ThemeAppearance,
} from "@flamingo/protocol";
import {
  SANDBOX_EXPIRED_MESSAGE,
  SHELL_CONFIG_ELEMENT_ID,
  SITE_FRAME_ELEMENT_ID,
  SITE_REQUEST_HEADER,
  SITE_SANDBOX_FLAGS,
  type ShellConfig,
} from "../sites/shell-config.ts";
import { shareView, takeViewInvitation } from "./shared-view.ts";
import { mountChrome, ShellRealtime, type ChromeHandle } from "./chrome.ts";
import { mountComments, type CommentsHandle } from "./comments/index.ts";
import { createScopedShellCache } from "./cache.ts";
import { promptOpenLink } from "./link-prompt.ts";
import { dismissAccessModal, openAccessModal, setAccessModalAppearance } from "./shell-access-modal.ts";
import { createShellHistory, isReservedShellHash } from "./shell-history.ts";

/**
 * The shell of a hosted site (`/sites/<orgId>/<databaseId>/...`). It holds the viewer's
 * session and frames the site in a sandbox with no network access; this script is the site's
 * only way out: a Cap'n Web `SiteBridge` over a `MessagePort`, acting as the viewer, within
 * this one database.
 */

const config = JSON.parse(document.getElementById(SHELL_CONFIG_ELEMENT_ID)!.textContent!) as ShellConfig;
let frame = document.getElementById(SITE_FRAME_ELEMENT_ID) as HTMLIFrameElement;
const frameTitle = frame.title;
const frameAllow = frame.getAttribute("allow");
const frameClassName = frame.className;
// Load the page via `createSiteFrame` after `createShellHistory` resolves initial `history.state`:
// the URL fragment (`#...`, e.g. a client-side route) never reaches the server, so only the shell
// can pass both the fragment and synchronous initial `history.state` (`frame.name`) on.
const invitation = takeViewInvitation();
const pageHash = isReservedShellHash(location.hash) ? "" : location.hash;
const initialSandboxUrl = `${frame.dataset.src ?? ""}${pageHash}`;
let sharedView = invitation ? shareView(config.realtimeUrl, invitation, config.siteBase) : null;
let pageBridge: RpcStub<PageBridgeRpcApi> | null = null;
let frameReady = false;

function loadPageBridge() {
  if (sharedView?.active) frame.contentWindow?.postMessage({
    type: SITE_LOAD_BRIDGE_MESSAGE, sandboxBase: config.sandboxBase,
  }, "*");
}

// Following a second invitation to this same URL can be a fragment-only navigation.
window.addEventListener("hashchange", () => {
  const next = takeViewInvitation();
  if (!next) return;
  sharedView?.close();
  sharedView = shareView(config.realtimeUrl, next, config.siteBase);
  chrome?.setPinned("shared-view", Boolean(sharedView?.active));
  if (pageBridge) sharedView.connect(pageBridge);
  else loadPageBridge();
});

const VIEW_AS_MEMBER_KEY = `flamingo:view-as-member:${config.databaseId}`;

function readViewAsMember(): boolean {
  if (!config.viewerIsOwner) return false;
  try {
    const param = new URLSearchParams(location.search).get("viewAs");
    if (param === "member") return true;
    if (param === "owner") return false;
    return localStorage.getItem(VIEW_AS_MEMBER_KEY) === "1";
  } catch {
    return false;
  }
}

function saveViewAsMember(enabled: boolean): void {
  try {
    if (enabled) localStorage.setItem(VIEW_AS_MEMBER_KEY, "1");
    else localStorage.removeItem(VIEW_AS_MEMBER_KEY);
  } catch {
    // Ignore storage failures.
  }
}

const viewAsMember = readViewAsMember();

// Never lend a normal presence connection to a rules-enforced or simulated viewer.
// Each simulated shell owns its own transport and cache partition.
const isolated = viewAsMember || config.cachePartition !== undefined;
const realtime = config.chrome || !isolated ? new ShellRealtime(config.realtimeUrl, config.chrome) : null;
window.addEventListener("pagehide", () => realtime?.hide());
window.addEventListener("pageshow", () => realtime?.show());

const http = new HttpTransport({
  WebSocket: isolated ? WebSocket : realtime?.transportSocket(),
  url: location.origin,
  orgId: config.orgId,
  databaseId: config.databaseId,
  mode: "site",
  ...(viewAsMember ? { enforceRules: true } : {}),
});
const cacheBase = config.cachePartition ?? config.viewer.uid;
const shellCache = createScopedShellCache(
  config.orgId,
  config.databaseId,
  viewAsMember ? `${cacheBase}:member` : cacheBase,
);

/** Cap'n Web errors carry only a message: send the canonical envelope as JSON, as the server does. */
async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw new Error(JSON.stringify(toFlamingoError(err).toEnvelope()));
  }
}

/** A long-lived RPC connection to Flamingo, re-opened after it breaks. */
class ServerConnection {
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
const server = new ServerConnection();

/** How long the shell gathers a page's log entries before sending them. */
const PAGE_LOG_FLUSH_MS = 2_000;

/**
 * The page's console output and uncaught errors, sent to the database log in batches (as the
 * viewer, over one HTTP request each); identical consecutive entries are sent once, with a count.
 */
class PageLogBuffer {
  #entries: PageLogInput[] = [];
  #timer: ReturnType<typeof setTimeout> | null = null;

  add(entry: unknown): void {
    if (!isPageLogInput(entry)) return;
    const last = this.#entries.at(-1);
    if (last && last.level === entry.level && last.message === entry.message && last.route === entry.route) {
      last.repeat = (last.repeat ?? 1) + 1;
      return;
    }
    this.#entries.push({ level: entry.level, message: entry.message, route: entry.route, stack: entry.stack });
    if (this.#entries.length >= MAX_PAGE_LOG_BATCH) this.flush();
    else this.#timer ??= setTimeout(() => this.flush(), PAGE_LOG_FLUSH_MS);
  }

  flush(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    const batch = this.#entries.splice(0);
    if (batch.length === 0) return;
    newHttpBatchRpcSession<FlamingoRpcRootApi>(`${location.origin}/rpc`)
      .site({ orgId: config.orgId, databaseId: config.databaseId })
      .reportLogs(batch)
      .catch(() => undefined);
  }
}

function isPageLogInput(value: unknown): value is PageLogInput {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    LOG_LEVELS.includes(v.level as PageLogInput["level"]) &&
    typeof v.message === "string" &&
    (v.route === undefined || typeof v.route === "string") &&
    (v.stack === undefined || typeof v.stack === "string")
  );
}

const pageLogs = new PageLogBuffer();
// Best effort: send what the page logged before the viewer leaves.
addEventListener("pagehide", () => pageLogs.flush());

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

function assertValidApiId(apiId: string): void {
  if (typeof apiId !== "string" || !isValidApiId(apiId)) {
    throw new FlamingoError("INVALID_QUERY", "Invalid API identifier.", {
      hint: "Use a valid installed API ID from site.apis.list().",
    });
  }
}

async function disconnectApiConnection(apiId: string): Promise<void> {
  if (sharedView?.active) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "Stop sharing this tab before disconnecting an account.");
  }
  assertValidApiId(apiId);
  const res = await fetch(`${config.apiBase}/apis/${encodeURIComponent(apiId)}/connection`, {
    method: "DELETE",
    headers: { [SITE_REQUEST_HEADER]: "1" },
  });
  if (!res.ok) await throwHttpError(res);
}

async function connectApiPopup(apiId: string): Promise<void> {
  assertValidApiId(apiId);
  // Open first, while the click still counts as user activation for the shell.
  const popup = window.open(
    `${config.apiBase}/apis/${encodeURIComponent(apiId)}/connect`,
    `flamingo-connect-${config.databaseId}-${apiId}`,
    "popup,width=560,height=720",
  );
  if (!popup) {
    throw new FlamingoError("INVALID_QUERY", "The sign-in popup was blocked.", {
      hint: "Call site.apis.connect() directly from a click handler.",
    });
  }
  // The popup cuts its link back to this window first (see the connect route); the callback
  // page reports success on a same-origin channel.
  await new Promise<void>((resolve) => {
    const channel = new BroadcastChannel(API_CONNECTED_MESSAGE);
    const done = () => {
      clearInterval(poll);
      channel.close();
      resolve();
    };
    channel.onmessage = (event: MessageEvent) => {
      const reply = event.data as { apiId?: unknown; databaseId?: unknown } | null;
      if (reply?.apiId === apiId && (!reply.databaseId || reply.databaseId === config.databaseId)) done();
    };
    const poll = setInterval(() => {
      if (popup.closed) done();
    }, 500);
  });
}

class SiteBridge extends RpcTarget implements SiteBridgeRpc {
  readonly #subscriptions = new Set<() => void>();

  async info(): Promise<SiteInfo> {
    return {
      orgId: config.orgId,
      databaseId: config.databaseId,
      databaseName: config.databaseName,
      viewer: config.viewer,
    };
  }

  database(): SiteDatabaseRpcApi {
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
    return guard(() => http.uploadAsset(data, filename, mimeType));
  }

  async subscribe(
    request: LiveQuerySubscribeFrame,
    onFrame: (frame: LiveQueryServerFrame) => void,
  ): Promise<SiteSubscription> {
    // Callbacks received as parameters are released when this call returns: keep a duplicate.
    const callback = (onFrame as unknown as RpcStub<(frame: LiveQueryServerFrame) => void>).dup();
    const unsubscribe = http.subscribe({ ...request, op: "subscribe" }, (frame) => {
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
    return guard(async () => {
      const res = await fetch(`${config.apiBase}/apis`, { headers: { [SITE_REQUEST_HEADER]: "1" } });
      if (!res.ok) await throwHttpError(res);
      return ((await res.json()) as { apis: PageApiStatus[] }).apis;
    });
  }

  fetch(request: Request, api?: string): Promise<Response> {
    return guard(async () => {
      const target = new URL(request.url);
      if (target.protocol !== "https:" || target.username || target.password || target.port) {
        throw new FlamingoError("INVALID_QUERY", `site.fetch() only calls https:// outside APIs (got '${target.origin}').`);
      }
      const headers = new Headers(request.headers);
      headers.set(SITE_REQUEST_HEADER, "1");
      if (sharedView?.active) headers.set("X-Flamingo-Shared-View", "1");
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
    return guard(async () => {
      if (sharedView?.active) throw new FlamingoError("FORBIDDEN_SCOPE", "Stop sharing this tab before connecting an account.");
      await connectApiPopup(apiId);
      const status = (await this.apis()).find((a) => a.id === apiId);
      if (!status) throw new FlamingoError("NOT_FOUND", `Outside API '${apiId}' is not available to this viewer.`);
      return status;
    });
  }

  requestApiAccess(apiId: string, options?: ApiAccessRequestOptions): Promise<PageApiStatus> {
    return guard(async () => {
      if (sharedView?.active) {
        throw new FlamingoError("FORBIDDEN_SCOPE", "Stop sharing this tab before connecting an account.");
      }
      assertValidApiId(apiId);
      return await openShellAccessModal({
        apiBase: config.apiBase,
        databaseName: config.databaseName,
        apiId,
        options,
        appearance: effectiveShellAppearance(),
        connectPopup: () => connectApiPopup(apiId),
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
    return shellCache.get(key);
  }

  cacheSet(key: string, value: string): Promise<void> {
    return shellCache.set(key, value);
  }

  cacheDelete(key: string): Promise<void> {
    return shellCache.delete(key);
  }

  cacheClear(): Promise<void> {
    return shellCache.clear();
  }

  disconnectApi(apiId: string): Promise<void> {
    return guard(() => disconnectApiConnection(apiId));
  }

  /** The page went away: stop its live queries. */
  shutdown(port: MessagePort): void {
    for (const close of [...this.#subscriptions]) close();
    port.close();
  }
}

const APPEARANCE_STORAGE_KEY = "flamingo:appearance";

function readAppearancePreference(): ThemeAppearance {
  try {
    const raw = localStorage.getItem(APPEARANCE_STORAGE_KEY);
    if (raw === "dark" || raw === "light" || raw === "system") return raw;
  } catch {
    // Ignore storage failures.
  }
  return "system";
}

function saveAppearancePreference(next: ThemeAppearance): void {
  try {
    if (next === "system") localStorage.removeItem(APPEARANCE_STORAGE_KEY);
    else localStorage.setItem(APPEARANCE_STORAGE_KEY, next);
  } catch {
    // Ignore storage failures.
  }
}

const canToggleAppearance = config.appearance === "system";
let appearancePref: ThemeAppearance = canToggleAppearance ? readAppearancePreference() : "system";

function effectiveShellAppearance(): ThemeAppearance {
  return canToggleAppearance ? appearancePref : (config.appearance ?? "system");
}

function applyShellAppearance(pref: ThemeAppearance): void {
  if (!canToggleAppearance) return;
  if (pref === "dark" || pref === "light") {
    document.documentElement.dataset.flamingoAppearance = pref;
  } else {
    delete document.documentElement.dataset.flamingoAppearance;
  }
}

function pushFrameAppearance(pref: ThemeAppearance): void {
  if (!canToggleAppearance || !frame.contentWindow) return;
  frame.contentWindow.postMessage(
    { type: SITE_APPEARANCE_MESSAGE, sandboxBase: config.sandboxBase, appearance: pref },
    "*",
  );
}

applyShellAppearance(appearancePref);

async function openShellAccessModal(opts: Parameters<typeof openAccessModal>[0]): Promise<PageApiStatus> {
  chrome?.setPinned("access-modal", true);
  try {
    return await openAccessModal(opts);
  } finally {
    chrome?.setPinned("access-modal", false);
  }
}

const chrome: ChromeHandle | null = config.chrome && realtime
  ? mountChrome({
      databaseName: config.databaseName,
      databaseId: config.databaseId,
      realtime,
      ...(typeof config.starred === "boolean"
        ? {
            starred: config.starred,
            onToggleStar: async (nextStarred) => {
              const res = await fetch(`/api/console/databases/${encodeURIComponent(config.databaseId)}/star`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ starred: nextStarred }),
              });
              return res.ok;
            },
          }
        : {}),
      ...(config.viewerIsOwner
        ? {
            viewAsMember,
            onToggleViewAsMember: () => {
              const next = !viewAsMember;
              saveViewAsMember(next);
              const url = new URL(location.href);
              url.searchParams.delete("viewAs");
              if (url.href !== location.href) history.replaceState(null, "", url);
              location.reload();
            },
          }
        : {}),
      ...(canToggleAppearance
        ? {
            appearancePreference: appearancePref,
            onSetAppearance: (next: ThemeAppearance) => {
              appearancePref = next;
              saveAppearancePreference(appearancePref);
              applyShellAppearance(appearancePref);
              pushFrameAppearance(appearancePref);
              setAccessModalAppearance(appearancePref);
              chrome?.setAppearance?.(appearancePref);
            },
          }
        : {}),
      ...(config.viewer.principalType === "user" && !config.cachePartition
        ? {
            apisUrl: `${config.apiBase}/apis`,
            onOpenApiAccess: async (apiId: string) => {
              if (sharedView?.active) {
                throw new FlamingoError("FORBIDDEN_SCOPE", "Stop sharing this tab before connecting an account.");
              }
              assertValidApiId(apiId);
              return await openShellAccessModal({
                apiBase: config.apiBase,
                databaseName: config.databaseName,
                apiId,
                appearance: effectiveShellAppearance(),
                connectPopup: () => connectApiPopup(apiId),
              });
            },
            onDisconnectApi: disconnectApiConnection,
          }
        : {}),
      onCollapsedChange: (nextCollapsed) => {
        if (!nextCollapsed && frame.contentWindow) {
          frame.contentWindow.postMessage(
            { type: SITE_SCROLL_MESSAGE, sandboxBase: config.sandboxBase, collapsed: false },
            "*",
          );
        }
      },
    })
  : null;

if (sharedView?.active) chrome?.setPinned("shared-view", true);

const comments: CommentsHandle | null =
  config.chrome && config.comments !== false
    ? mountComments({
        config,
        getFrame: () => frame,
        navigateToRoute: (route) => shellHistory.handleNavigateMessage({ path: route, replace: false }),
        http,
        serverRoot: () => server.root(),
      })
    : null;

/** Bridges of the document currently in the frame (it may connect more than once). */
let bridges: Array<{ bridge: SiteBridge; port: MessagePort }> = [];

/**
 * Serve a bridge on the port the page sent with its request: replies can only reach that
 * document. The request was checked to come from our frame and from a document under this
 * site's sandbox token.
 */
function connectPage(port: MessagePort): void {
  const bridge = new SiteBridge();
  newMessagePortRpcSession(port, bridge);
  bridges.push({ bridge, port });
}

function teardownPage(): void {
  pageLogs.flush();
  dismissAccessModal();
  chrome?.setPinned("access-modal", false);
  chrome?.setCollapsed(false);
  for (const { bridge, port } of bridges) bridge.shutdown(port);
  bridges = [];
  pageBridge = null;
  sharedView?.connect(null);
  comments?.pageUnloaded();
}

/**
 * Uniform factory for both the initial sandbox iframe and every swapped cross-document frame,
 * passing initial `history.state` synchronously via `iframe.name` before setting `src`.
 */
function createSiteFrame(sandboxUrl: string, initialPageState: unknown): HTMLIFrameElement {
  const nextFrame = document.createElement("iframe");
  nextFrame.id = SITE_FRAME_ELEMENT_ID;
  nextFrame.title = frameTitle;
  nextFrame.setAttribute("sandbox", SITE_SANDBOX_FLAGS);
  if (frameAllow) nextFrame.setAttribute("allow", frameAllow);
  if (frameClassName) nextFrame.className = frameClassName;
  nextFrame.name = encodeInitFrameName(initialPageState);
  nextFrame.addEventListener("load", () => pushFrameAppearance(appearancePref));
  nextFrame.src = sandboxUrl;
  return nextFrame;
}

/**
 * Swap the sandbox iframe with a fresh element so multi-page navigations and cross-document
 * Back/Forward never pollute the browser's joint session history.
 */
function replaceFrame(sandboxUrl: string, initialPageState: unknown): void {
  teardownPage();
  frameReady = false;
  const oldFrame = frame;
  const nextFrame = createSiteFrame(sandboxUrl, initialPageState);
  oldFrame.replaceWith(nextFrame);
  frame = nextFrame;
}

const shellHistory = createShellHistory({
  siteBase: config.siteBase,
  sandboxBase: config.sandboxBase,
  databaseName: config.databaseName,
  getFrame: () => frame,
  replaceFrame,
  onRouteChanged: (path) => {
    chrome?.pageChanged();
    sharedView?.routeChanged();
    comments?.routeChanged(path);
  },
});

const initialFrame = createSiteFrame(initialSandboxUrl, shellHistory.getPageState());
frame.replaceWith(initialFrame);
frame = initialFrame;

window.addEventListener("message", (event) => {
  if (event.source !== frame.contentWindow || !frame.contentWindow) return;
  const message = event.data as {
    type?: unknown;
    sandboxBase?: unknown;
    url?: unknown;
    delta?: unknown;
    collapsed?: unknown;
  } | null;
  // Only documents of this site (served under its sandbox token) talk to this shell: a document
  // that replaced it in the frame (another site, another token) gets no bridge.
  if (message?.sandboxBase !== config.sandboxBase) return;
  switch (message.type) {
    case SITE_READY_MESSAGE:
      frameReady = true;
      chrome?.setPinned("shared-view", Boolean(sharedView?.active));
      chrome?.setCollapsed(false);
      loadPageBridge();
      pushFrameAppearance(appearancePref);
      shellHistory.handleFrameReady();
      break;
    case SITE_SCROLL_MESSAGE: {
      const requestedCollapsed = Boolean(message.collapsed);
      chrome?.setPinned("shared-view", Boolean(sharedView?.active));
      chrome?.setCollapsed(requestedCollapsed);
      if (requestedCollapsed && chrome && !chrome.isCollapsed() && frame.contentWindow) {
        frame.contentWindow.postMessage(
          { type: SITE_SCROLL_MESSAGE, sandboxBase: config.sandboxBase, collapsed: false },
          "*",
        );
      }
      break;
    }
    case SITE_CONNECT_MESSAGE:
      if (event.ports[0]) connectPage(event.ports[0]);
      break;
    case SITE_PAGE_BRIDGE_CONNECT_MESSAGE:
      if (event.ports[0]) {
        pageBridge = comments?.connectPageBridge(event.ports[0]) ?? newMessagePortRpcSession<PageBridgeRpcApi>(event.ports[0]);
        sharedView?.connect(pageBridge);
      }
      break;
    case SITE_LOG_MESSAGE:
      pageLogs.add((message as { entry?: unknown }).entry);
      break;
    case SITE_UNLOAD_MESSAGE:
      teardownPage();
      break;
    case SITE_LOCATION_MESSAGE:
      shellHistory.handleLocationMessage(message as Parameters<typeof shellHistory.handleLocationMessage>[0]);
      break;
    case SITE_NAVIGATE_MESSAGE:
      shellHistory.handleNavigateMessage(message as Parameters<typeof shellHistory.handleNavigateMessage>[0]);
      break;
    case SITE_HISTORY_GO_MESSAGE:
      shellHistory.handleHistoryGoMessage(message.delta);
      break;
    case SANDBOX_EXPIRED_MESSAGE:
      if (!frameReady) {
        if (isReservedShellHash(location.hash)) {
          try {
            const cleanUrl = new URL(location.href);
            cleanUrl.hash = "";
            history.replaceState(history.state, "", cleanUrl);
          } catch {
            // Ignore history restrictions before reload.
          }
        }
        location.reload();
      }
      break;
    case SITE_OPEN_LINK_MESSAGE:
      if (typeof message.url === "string") promptOpenLink(message.url);
      break;
  }
});
