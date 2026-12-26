import type { SiteApiStatus } from "./apis.ts";
import type { BrowserRoleInfo, PreviewRoleUserInput } from "./browser.ts";
import type { EmbedAppearance, EmbedContext, EmbedHostInfo, EmbedTool } from "./embed.ts";
import type { SiteRpcApi } from "./rpc.ts";
import type { SiteLogInput } from "./logs.ts";
import type {
  SiteAgentInfo,
  LiveQueryClientFrame,
  LiveQueryServerFrame,
  PresenceAgentInfo,
  PresenceServerFrame,
  PrincipalType,
} from "./types.ts";
import type { ViewAction, ViewResult } from "./views.ts";

/**
 * Hosted site pages run in a sandboxed iframe with no network access and no
 * cookies. A trusted Flamingo shell page frames them and is their only channel out: it hands
 * the page a `MessagePort` speaking Cap'n Web RPC to a {@link SiteBridgeApi}, which acts as the
 * person viewing the page, within this one database.
 */

/** `postMessage` handshake between a sandboxed page and its shell. */
/** Carries the page's end of a `MessageChannel`; the shell serves the bridge on it. */
export const SITE_CONNECT_MESSAGE = "flamingo:connect";
export const SITE_LOCATION_MESSAGE = "flamingo:location";
/** Sent by a sandboxed page asking the shell to load another page route within the site. */
export const SITE_NAVIGATE_MESSAGE = "flamingo:navigate";
/** Sent by the shell when browser Back/Forward moves within the current document. */
export const SITE_POPSTATE_MESSAGE = "flamingo:popstate";
/** Sent by a sandboxed page when it calls `history.back()`, `history.forward()`, or `history.go()`. */
export const SITE_HISTORY_GO_MESSAGE = "flamingo:history-go";
/** Sent by the shell on frame ready to restore initial `history.state` without firing `popstate`. */
export const SITE_HISTORY_INIT_MESSAGE = "flamingo:history-init";
/** Sent by a sandboxed page as it unloads: the shell ends that page's bridge sessions. */
export const SITE_UNLOAD_MESSAGE = "flamingo:unload";
/** Sent by a sandboxed page asking to open a link outside the site (the shell asks the viewer first). */
export const SITE_OPEN_LINK_MESSAGE = "flamingo:open-link";
/** Sent by a sandboxed site's head bootstrap so the shell can immediately push viewer preferences. */
export const SITE_LOAD_BRIDGE_MESSAGE = "flamingo:load-site-bridge";
export const SITE_READY_MESSAGE = "flamingo:ready";
/** Sent by the shell to override (or reset to system) a site's light/dark appearance live. */
export const SITE_APPEARANCE_MESSAGE = "flamingo:appearance";
/** Sent by a sandboxed site's head bootstrap with one console call or uncaught error (`SiteLogInput`) for the site log. */
export const SITE_LOG_MESSAGE = "flamingo:log";
/** Sent by a sandboxed site's head bootstrap when scroll direction requests collapsing or expanding the top bar. */
export const SITE_SCROLL_MESSAGE = "flamingo:site:scroll";
/** Sent by the Flamingo Site Bridge inside the site iframe with its Cap'n Web MessagePort. */
export const SITE_BRIDGE_CONNECT_MESSAGE = "flamingo:site-bridge-connect";
/** Sent by the shell of an embedded page (`embed.ts`): the app around it, and again whenever its look changes. */
export const SITE_HOST_MESSAGE = "flamingo:host";
/** Sent by a page with every WebMCP tool it offers now, on each change. */
export const SITE_TOOLS_MESSAGE = "flamingo:tools";
/** Sent by the shell to run one of the page's tools. */
export const SITE_TOOL_CALL_MESSAGE = "flamingo:tool-call";
/** Sent by a page with the outcome of a {@link SITE_TOOL_CALL_MESSAGE}. */
export const SITE_TOOL_RESULT_MESSAGE = "flamingo:tool-result";
/** Sent by a page suggesting a prompt for the app around it. */
export const SITE_SUGGEST_PROMPT_MESSAGE = "flamingo:suggest-prompt";

/** The presence room site shells keep for themselves (shared cursors, selections and reactions). */
export const RESERVED_SHELL_PRESENCE_ROOM = "flamingo:shell";

/** What the shell and a page say about the app around them (each with the page's `sandboxBase`). */
export type SiteHostMessage = { type: typeof SITE_HOST_MESSAGE; host: EmbedHostInfo };
export type SiteToolsMessage = { type: typeof SITE_TOOLS_MESSAGE; tools: EmbedTool[] };
export type SiteToolCallMessage = {
  type: typeof SITE_TOOL_CALL_MESSAGE;
  id: number;
  name: string;
  arguments: Record<string, unknown>;
};
export type SiteToolResultMessage = { type: typeof SITE_TOOL_RESULT_MESSAGE; id: number } & (
  | { ok: true; result: unknown }
  | { ok: false; error: string }
);
export type SiteSuggestPromptMessage = { type: typeof SITE_SUGGEST_PROMPT_MESSAGE; text: string; label?: string };

/**
 * Every message a sandboxed page sends its shell carries the page's sandbox base
 * (`/sandbox/<token>`): the shell only answers documents of its own site, so a document that
 * replaced it in the frame (another site, another token) gets nothing.
 */
export interface SiteMessage {
  type: string;
  sandboxBase: string;
}

/** The sandbox base of a sandboxed page's own URL path (`/sandbox/<token>`), or `null`. */
export function sandboxBaseOf(pathname: string): string | null {
  return /^\/sandbox\/[^/]+/.exec(pathname)?.[0] ?? null;
}

/* ----------------------------- Site History & URL Confinement ----------------------------- */

const VIRTUAL_SITE_ORIGIN = "https://flamingo.invalid";
const SCHEME_OR_PROTO_REL_RE = /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/;
/** Reserved URL fragments owned by the Flamingo Shell (comments deep links, shared-view invitations). */
export const RESERVED_SHELL_HASH_RE = /^#(?:fl-comment|fl-view|flamingo-view)=/i;
/** Maximum UTF-8 byte size for JSON-serialized page `history.state` (128 KiB). */
export const MAX_HISTORY_STATE_BYTES = 128 * 1024;
/** Internal `window.name` payload keys the Shell uses to pass a page what it needs before its first script. */
export const INIT_STATE_FRAME_NAME_KEY = "__flInitState";
export const INIT_HOST_FRAME_NAME_KEY = "__flInitHost";

export interface ResolvedSiteRoute {
  path: string;
  search: string;
  hash: string;
}

export interface SiteRouteContext {
  siteBase: string;
  sandboxBase: string;
  shellOrigin: string;
  currentPath: string;
  currentSearch: string;
  currentHash: string;
}

export type ClassifiedSiteLink =
  | { kind: "same-site"; target: ResolvedSiteRoute }
  | { kind: "external"; url: string }
  | { kind: "ignore" };

/** Returns `true` if `hash` matches a Shell-reserved fragment (normalizing WHATWG URL tabs/newlines first). */
export function isReservedShellHash(hash: string): boolean {
  return RESERVED_SHELL_HASH_RE.test(hash.replace(/[\t\n\r]/g, ""));
}

/** Strips any Shell-reserved fragment, returning `""` if reserved or `hash` unchanged otherwise. */
export function stripReservedShellHash(hash: string): string {
  return isReservedShellHash(hash) ? "" : hash;
}

/** Strips a leading `base` path segment prefix (`/sites/...` or `/sandbox/...`) if matched on a boundary. */
export function stripSiteBasePrefix(pathname: string, base: string): string | null {
  if (!base) return null;
  if (pathname === base) return "/";
  return pathname.startsWith(`${base}/`) ? pathname.slice(base.length) || "/" : null;
}

/** Extracts the initial clean site-relative path from a sandboxed iframe's `location.pathname`. */
export function extractInitialSitePath(pathname: string, sandboxBase: string): string {
  return stripSiteBasePrefix(pathname, sandboxBase) ?? (pathname.startsWith("/") ? pathname || "/" : "/");
}

/**
 * Strictly resolves a URL for `history.pushState`/`replaceState`/`site.navigate` or `<a href>`.
 * Returns `null` for cross-origin URLs or same-origin URLs outside both `sandboxBase` and `siteBase`.
 */
export function resolveSiteHistoryUrl(
  input: string | URL | null | undefined,
  ctx: SiteRouteContext,
): ResolvedSiteRoute | null {
  const raw = input === undefined || input === null ? "" : input instanceof URL ? input.href : String(input);
  if (raw === "") {
    return { path: ctx.currentPath, search: ctx.currentSearch, hash: stripReservedShellHash(ctx.currentHash) };
  }
  const trimmed = raw.trim();
  if (SCHEME_OR_PROTO_REL_RE.test(trimmed.replace(/[\t\n\r]/g, ""))) {
    try {
      const parsed = new URL(trimmed, ctx.shellOrigin);
      if (parsed.origin !== ctx.shellOrigin) return null;
      const path = stripSiteBasePrefix(parsed.pathname, ctx.sandboxBase) ?? stripSiteBasePrefix(parsed.pathname, ctx.siteBase);
      return path === null ? null : { path, search: parsed.search, hash: stripReservedShellHash(parsed.hash) };
    } catch {
      return null;
    }
  }
  try {
    const parsed = new URL(trimmed, `${VIRTUAL_SITE_ORIGIN}${ctx.currentPath}${ctx.currentSearch}${ctx.currentHash}`);
    if (parsed.origin !== VIRTUAL_SITE_ORIGIN) return null;
    const path = stripSiteBasePrefix(parsed.pathname, ctx.sandboxBase) ?? (parsed.pathname || "/");
    return { path, search: parsed.search, hash: stripReservedShellHash(parsed.hash) };
  } catch {
    return null;
  }
}

/** Classifies an `<a href>` / `window.open` target into same-site, external `http(s)`, or ignored. */
export function classifySiteLink(rawHref: string | null, ctx: SiteRouteContext): ClassifiedSiteLink {
  if (rawHref === null) return { kind: "ignore" };
  const target = resolveSiteHistoryUrl(rawHref, ctx);
  if (target) return { kind: "same-site", target };
  try {
    const parsed = new URL(rawHref.trim(), ctx.shellOrigin);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return { kind: "external", url: parsed.href };
  } catch {
    // Malformed URL or unsupported scheme.
  }
  return { kind: "ignore" };
}

function isRejectedNonJsonValue(v: unknown): boolean {
  if (v === null || typeof v !== "object") return false;
  if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return true;
  if (v instanceof Map || v instanceof Set) return true;
  if (typeof Blob !== "undefined" && v instanceof Blob) return true;
  return false;
}

const utf8Encoder = new TextEncoder();

/**
 * Sanitizes arbitrary page `history.state` into a bounded, pure JSON-safe clone.
 * Rejects `undefined`, cyclic structures, `BigInt`, throwing getters, functions/symbols,
 * binary/collection DoS payloads (`ArrayBuffer`, typed arrays, `Map`, `Set`, `Blob`),
 * `__proto__` keys, and payloads exceeding `maxBytes` UTF-8 bytes (default 128 KiB).
 */
export function sanitizeSiteState(value: unknown, maxBytes: number = MAX_HISTORY_STATE_BYTES): unknown {
  if (value === undefined || value === null) return null;
  if (isRejectedNonJsonValue(value)) return null;
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value, (_key, v: unknown) => (isRejectedNonJsonValue(v) ? undefined : v));
  } catch {
    return null;
  }
  if (typeof serialized !== "string") return null;
  if (utf8Encoder.encode(serialized).byteLength > maxBytes) return null;
  try {
    return JSON.parse(serialized, (key, v: unknown) => (key === "__proto__" ? undefined : v));
  } catch {
    return null;
  }
}

/**
 * What a site is told synchronously, via `iframe.name`: its initial `history.state` (left out when
 * it is over {@link MAX_HISTORY_STATE_BYTES}) and, when embedded, the app around it.
 */
export function encodeInitFrameName(pageState: unknown, host: EmbedHostInfo | null = null): string {
  const state = { [INIT_STATE_FRAME_NAME_KEY]: sanitizeSiteState(pageState) };
  const passState =
    state[INIT_STATE_FRAME_NAME_KEY] !== null &&
    utf8Encoder.encode(JSON.stringify(state)).byteLength <= MAX_HISTORY_STATE_BYTES;
  if (!passState && !host) return "";
  return JSON.stringify({ ...(passState ? state : {}), ...(host ? { [INIT_HOST_FRAME_NAME_KEY]: host } : {}) });
}

export interface InitFrameName {
  /** Whether an initial `history.state` was passed. */
  found: boolean;
  state?: unknown;
  host?: EmbedHostInfo;
}

/** Decodes what the Shell passed via `window.name`; `found: false` alone for a name that is not its own. */
export function decodeInitFrameName(rawName: string): InitFrameName {
  if (!rawName || !rawName.startsWith("{")) return { found: false };
  try {
    const parsed = JSON.parse(rawName, (key, v: unknown) => (key === "__proto__" ? undefined : v)) as Record<
      string,
      unknown
    >;
    const host = parsed[INIT_HOST_FRAME_NAME_KEY] as EmbedHostInfo | undefined;
    return {
      ...(Object.hasOwn(parsed, INIT_STATE_FRAME_NAME_KEY)
        ? { found: true, state: sanitizeSiteState(parsed[INIT_STATE_FRAME_NAME_KEY]) }
        : { found: false }),
      ...(host && typeof host === "object" ? { host } : {}),
    };
  } catch {
    // Not a name the Shell gave.
  }
  return { found: false };
}

/**
 * A sandbox URL in log text (`https://host/sandbox/<token>/app.js:42:10`), up to and including the
 * token: logs keep only the route after it (the token is a capability, and noise). The page's
 * injected script builds its own from `.source`, so this is the only place the pattern is written.
 */
export const SANDBOX_URL_IN_TEXT = /(?:https?:\/\/[^/\s)'"]+)?\/sandbox\/[^/\s):'"]+(\/?)/g;

/** `text` with every sandbox URL reduced to the route it names (`/app.js:42:10`, `/`). */
export function stripSandboxUrls(text: string): string {
  return text.replace(SANDBOX_URL_IN_TEXT, (_match, slash: string) => slash || "/");
}
/**
 * Carries the credential of an embedded page's shell on its requests (see `embed.ts`): once sent,
 * cookies are ignored.
 */
export const EMBED_CREDENTIAL_HEADER = "X-Flamingo-Embed";

/** Sent by the OAuth callback page to the window that opened it. */
export const API_CONNECTED_MESSAGE = "flamingo:api-connected";

/** The data-plane operations a site may perform on its database: no admin, no `flamingo:` writes. */
export type SiteDatabaseRpcApi = Pick<
  SiteRpcApi,
  | "get"
  | "create"
  | "update"
  | "delete"
  | "query"
  | "batch"
  | "people"
  | "createAssetIntent"
  | "readAssetText"
  | "editAsset"
  | "verifyIdentity"
  | "env"
  | "binding"
> & {
  /** Add the site's console output and errors to the site log, as its viewer (rate-limited). */
  reportLogs(entries: SiteLogInput[]): Promise<{ accepted: number; dropped: number }>;
};

/**
 * Attenuated database capability minted by the Worker for the built-in Shell Comments UI.
 * Scoped strictly to `flamingo:comments` (and its `replies`/`reactions` subcollections) plus `actors()`,
 * and stamped with `request.auth.token.flamingo.surface == "comments"`.
 */
export interface CommentsDatabaseRpcApi
  extends Pick<
    SiteDatabaseRpcApi,
    "get" | "create" | "update" | "delete" | "query" | "batch" | "verifyIdentity"
  > {
  /** Active named agents recorded on this site for `@mention` autocomplete. */
  actors(): Promise<SiteAgentInfo[]>;
}

/* ----------------------------- Site Bridge Cap'n Web API ----------------------------- */

export const SITE_BRIDGE_ICONS = ["comment", "pin"] as const;
export type SiteBridgeIconName = (typeof SITE_BRIDGE_ICONS)[number];

export interface SiteTextAnchor {
  type: "text";
  exact: string;
  prefix: string;
  suffix: string;
  selector: string;
}

export interface SitePointAnchor {
  type: "point";
  selector: string;
  xRatio: number;
  yRatio: number;
  tagName: string;
  label: string;
}

export interface SiteRootAnchor {
  type: "page";
}

export type SiteAnchor = SiteTextAnchor | SitePointAnchor | SiteRootAnchor;

export interface SiteSelectionActionSpec {
  id: string;
  label: string;
  icon?: SiteBridgeIconName;
}

export interface SiteVisualActionSpec {
  id: string;
  label: string;
  icon?: SiteBridgeIconName;
  placingHint?: string;
}

export interface SiteHighlightRangeSpec {
  id: string;
  anchor: SiteTextAnchor;
  variant?: "default" | "active" | "draft";
}

export interface SiteMarkerSpec {
  id: string;
  anchor: SitePointAnchor;
  label: string;
  title?: string;
  color?: string;
  active?: boolean;
  dot?: boolean;
}

export interface SiteAnchorTriggerEvent {
  actionId: string;
  anchor: SiteAnchor;
  /** Viewport coordinates relative to the site iframe. */
  x: number;
  y: number;
}

/** Callbacks the Shell passes to the Site Bridge for selection/visual actions, highlights, and markers. */
export interface SiteBridgeListenerApi {
  onSelectionAction(event: SiteAnchorTriggerEvent): void;
  onVisualAction(event: SiteAnchorTriggerEvent): void;
  onHighlightClick(itemId: string): void;
  onMarkerClick(markerId: string): void;
  onMarkerHover(markerId: string | null): void;
  onDetachedChange(detachedIds: string[]): void;
}

export interface CollabPointer {
  /** Document X coordinate (px). */
  x: number;
  /** Document Y coordinate (px). */
  y: number;
  /** Viewport X ratio in [0, 1] for responsive horizontal alignment. */
  rx: number;
  /** Viewport Y ratio in [0, 1]. */
  ry: number;
  /** True while the primary pointer button is pressed. */
  pressed?: boolean;
}

export interface CollabViewport {
  scrollX: number;
  scrollY: number;
  /** Normalized vertical scroll progress in [0, 1]. */
  scrollRatioY: number;
  vw: number;
  vh: number;
}

export type CollabSelection =
  | {
      type: "text";
      anchor: SiteTextAnchor;
    }
  | {
      type: "element";
      selector: string;
      label?: string;
    };

export interface CollabPeerOverlay {
  peerId: string;
  uid: string | null;
  name: string;
  initials: string;
  color: string;
  agent?: PresenceAgentInfo | null;
  pointer: CollabPointer | null;
  selection: CollabSelection | null;
  chat: { text: string; active: boolean; updatedAt: number } | null;
  updatedAt: number;
}

export interface CollabReactionBurst {
  id: string;
  peerId: string;
  name: string;
  color: string;
  agent?: PresenceAgentInfo | null;
  emoji: string;
  x: number;
  y: number;
  rx: number;
}

export interface CollabFollowState {
  peerId: string;
  name: string;
  color: string;
  agent?: PresenceAgentInfo | null;
}

export interface CollabPageConfig {
  enabled: boolean;
  /** True when peers on this route or active followers need live pointer/scroll/selection telemetry. */
  broadcasting: boolean;
  /** True when remote cursors and selection highlights should be rendered. */
  showOverlays: boolean;
  selfColor: string;
  selfName: string;
  following: CollabFollowState | null;
}

/** Cap'n Web RPC target hosted inside the sandboxed site by Flamingo's frozen Site Bridge. */
export interface SiteBridgeRpcApi {
  view(request: ViewAction): Promise<ViewResult>;
  clearView(): Promise<void>;
  followEdits(enabled: boolean): Promise<void>;
  setSelectionActions(ownerId: string, actions: SiteSelectionActionSpec[]): Promise<void>;
  setVisualActions(ownerId: string, actions: SiteVisualActionSpec[]): Promise<void>;
  setHighlights(ownerId: string, items: SiteHighlightRangeSpec[], draft?: SiteTextAnchor | null): Promise<void>;
  setMarkers(ownerId: string, markers: SiteMarkerSpec[], draft?: SitePointAnchor | null): Promise<void>;
  scrollTo(anchor: SiteAnchor, opts?: { pulse?: boolean; itemId?: string }): Promise<void>;
  clearOwner(ownerId: string): Promise<void>;
  setCollabConfig(config: CollabPageConfig): Promise<void>;
  setCollabPeers(peers: CollabPeerOverlay[]): Promise<void>;
  showCollabReaction(reaction: CollabReactionBurst): Promise<void>;
  followViewport(viewport: CollabViewport): Promise<void>;
  openCollabChat(): Promise<void>;
  openCollabReactions(): Promise<void>;
}

export interface SiteViewer {
  /** Verified principal ID (always a signed-in member of the site's organization). */
  uid: string;
  name: string | null;
  principalType: PrincipalType;
}

export interface SiteInfo {
  orgId: string;
  siteId: string;
  siteName: string;
  viewer: SiteViewer;
}

/** Clean site-relative URL state of a hosted page (never includes `/sandbox/<token>`). */
export interface SiteLocation {
  readonly path: string;
  readonly search: string;
  readonly hash: string;
  readonly params: URLSearchParams;
  readonly href: string;
  readonly state: unknown;
}

/** Options for navigating within a hosted site via `site.navigate(to, options)`. */
export interface SiteNavigateOptions {
  replace?: boolean;
  state?: unknown;
  reload?: boolean;
}

/** The app a page is shown inside of, if any (`site.host`). Harmless to use in a page opened normally. */
export interface SiteHost {
  /** Whether the page is shown inside another app. */
  readonly embedded: boolean;
  /** Where in that app: what it says about itself, never proof of anything. `null` when not embedded. */
  readonly context: EmbedContext | null;
  /** The app's light or dark look, which the page's theme already follows. `null` when not embedded. */
  readonly appearance: EmbedAppearance | null;
  /**
   * Suggest a prompt for the app's thread (up to 8,000 characters; `label` names the button). The
   * viewer decides whether to send it. Returns whether there was an app to suggest it to.
   */
  suggestPrompt(text: string, options?: { label?: string }): boolean;
  /** Told when `context` or `appearance` changes. Returns the function that stops it. */
  onChange(listener: (host: SiteHost) => void): () => void;
}

export type LiveQuerySubscribeFrame = Extract<LiveQueryClientFrame, { op: "subscribe" }>;

export interface SiteSubscription {
  close(): void;
}

export interface SitePresenceRoom {
  updateState(state: Record<string, unknown>, merge: boolean): void;
  broadcast(event: string, payload?: unknown, includeSelf?: boolean): void;
  close(): void;
}

export interface SiteBridgeApi {
  info(): Promise<SiteInfo>;
  database(): SiteDatabaseRpcApi;
  /** Upload a file as the viewer (a `Blob` is streamed across, and uploaded in parts when large). */
  uploadAsset(data: Blob | Uint8Array, filename: string, mimeType: string): Promise<{ $asset: string }>;
  subscribe(
    frame: LiveQuerySubscribeFrame,
    onFrame: (frame: LiveQueryServerFrame) => void,
  ): Promise<SiteSubscription>;
  joinPresence(
    room: string,
    initialState: Record<string, unknown> | undefined,
    onFrame: (frame: PresenceServerFrame) => void,
  ): Promise<SitePresenceRoom>;
  /** Installed outside APIs and whether this viewer is connected to each. */
  apis(): Promise<SiteApiStatus[]>;
  /** Call an installed outside API; Flamingo adds the credential. */
  fetch(request: Request, api?: string): Promise<Response>;
  /**
   * Sign the viewer in to an OAuth API: the shell opens the provider's sign-in in a popup (call
   * from a click handler). Resolves with the API's status once the popup closes.
   */
  connectApi(apiId: string): Promise<SiteApiStatus>;
  disconnectApi(apiId: string): Promise<void>;
  /** Save bytes as a file (sandboxed sites cannot start downloads themselves). */
  download(bytes: Uint8Array, filename: string, mimeType: string): Promise<void>;
  /** The bytes of one of the site's own files, or of an asset by its signed URL. `url` is absolute. */
  readFile(url: string): Promise<Uint8Array>;
  /** Ask the shell to open an external http(s) URL in a new tab (with viewer confirmation for off-site URLs). */
  open(url: string): Promise<void>;
  /**
   * Scoped persistent cache backed by IndexedDB in the shell, partitioned strictly by
   * `(orgId, siteId, viewer.uid)` with a per-site LRU byte cap.
   */
  cacheGet(key: string): Promise<string | null>;
  cacheSet(key: string, value: string): Promise<void>;
  cacheDelete(key: string): Promise<void>;
  cacheClear(): Promise<void>;
}

/** One console message recorded while rendering a site preview. */
export interface SitePreviewConsoleEntry {
  type: string;
  text: string;
}

/** One failed or sandbox-blocked request recorded while rendering a site preview. */
export interface SitePreviewFailedRequest {
  url: string;
  method: string;
  reason: string;
  status?: number;
}

/** The preview image a client gave a site with `site_manage({ action: "set_preview" })`. */
export interface SubmittedSitePreview {
  siteId: string;
  width: number;
  height: number;
  sizeBytes: number;
  updatedAt: string;
}

/** How to give a site its preview image, for whoever just deployed it. */
export const SITE_SET_PREVIEW_HINT =
  "Give the site its preview image on the Console's home page: take a screenshot with `npx @semistrict/flamingo dev preview --out preview.png`, look at it, and submit it with `npx @semistrict/flamingo site set-preview preview.png`. Do it again after a deploy that changes how the site looks. Everyone who can open the site sees the image, so it must show no private data.";

/** Concise local project deploy guide surfaced via MCP server instructions. */
export const PROJECT_SYNC_GUIDE = [
  "When editing a site's frontend files, Security Rules (`flamingo.rules`), stored bindings (`bindings/*.ts`), outside APIs (`apis/*.jsonc`), or `flamingo.jsonc` — and you have shell access — prefer the Flamingo CLI (`npx @semistrict/flamingo`) and Git:",
  "(1) Clone: run `npx @semistrict/flamingo clone <siteId> ./my-site`.",
  "(2) Edit with your normal filesystem tools and look at the page locally, before anyone else can: `npx @semistrict/flamingo dev` serves it, and `npx @semistrict/flamingo dev preview --out page.png` takes a screenshot of it with the Chrome on this machine.",
  "(3) Deploy: commit and run `npx @semistrict/flamingo deploy`. It builds the site, pushes the commit and puts both live at once. `git push` does the same in a project that the CLI set up; elsewhere it is refused for a site that needs a build, until `npx @semistrict/flamingo git install-hook` has run there once.",
  `(4) ${SITE_SET_PREVIEW_HINT}`,
].join(" ");

/** Concise visual-verification guide surfaced via MCP server instructions. */
export const SITE_PREVIEW_GUIDE = [
  "Without shell access, call `site_preview` with your draft `html` before saving it: a screenshot, layout metrics, console output, page errors, and blocked-request diagnostics. With shell access, look at the local page with `npx @semistrict/flamingo dev preview` before you deploy; `site_preview` of the deployed route comes after that, if at all.",
  "By default, `site_preview` acts as the logged-in user. Site owners can pass `asRoles` (and optional `asUser`) to test the site as another role (e.g. `[\"member\"]`, `[\"viewer\"]`, `[\"editor\"]`) with Security Rules enforced.",
  "Supports `device` presets (`desktop`, `mobile`, `mobile-landscape`, `tablet`, `tablet-landscape`), custom viewport/DPR/touch/UA overrides, and `colorScheme` (`dark` default, or `light`).",
].join(" ");

/** Supported simulated device presets for `site_preview`. */
export const PREVIEW_DEVICE_PRESETS = [
  "desktop",
  "mobile",
  "mobile-landscape",
  "tablet",
  "tablet-landscape",
] as const;

export type PreviewDevicePreset = (typeof PREVIEW_DEVICE_PRESETS)[number];

/** Resolved browser emulation profile for a `site_preview` render. */
export interface PreviewDeviceProfile {
  device: PreviewDevicePreset;
  width: number;
  height: number;
  deviceScaleFactor: number;
  isMobile: boolean;
  hasTouch: boolean;
  isLandscape: boolean;
  /** Custom User-Agent header (undefined keeps Chromium's default desktop UA). */
  userAgent?: string;
}

const MOBILE_USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

const TABLET_USER_AGENT =
  "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

export const PREVIEW_DEVICES: Readonly<Record<PreviewDevicePreset, PreviewDeviceProfile>> = {
  desktop: {
    device: "desktop",
    width: 1280,
    height: 800,
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    isLandscape: true,
  },
  mobile: {
    device: "mobile",
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    isLandscape: false,
    userAgent: MOBILE_USER_AGENT,
  },
  "mobile-landscape": {
    device: "mobile-landscape",
    width: 844,
    height: 390,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    isLandscape: true,
    userAgent: MOBILE_USER_AGENT,
  },
  tablet: {
    device: "tablet",
    width: 820,
    height: 1180,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    isLandscape: false,
    userAgent: TABLET_USER_AGENT,
  },
  "tablet-landscape": {
    device: "tablet-landscape",
    width: 1180,
    height: 820,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    isLandscape: true,
    userAgent: TABLET_USER_AGENT,
  },
};

/** One interactive step executed inside the previewed site before the final screenshot. */
export type SitePreviewAction =
  | { op: "click"; selector: string }
  | { op: "fill"; selector: string; value: string }
  | { op: "wait"; ms?: number; selector?: string }
  | { op: "screenshot" };

/** Most `screenshot` actions one `site_preview` call may take. */
export const MAX_PREVIEW_STEP_SCREENSHOTS = 8;

/** The page as a `screenshot` action found it. */
export interface SitePreviewStep {
  /** Position of the action in `actions`, counted from 1. */
  action: number;
  height: number;
  screenshotBase64: string;
}

/** Input to `site_preview`: render a deployed site route or inline HTML in headless Chromium. */
export interface SitePreviewInput {
  siteId?: string;
  route?: string;
  html?: string;
  device: PreviewDevicePreset;
  width?: number;
  height?: number;
  deviceScaleFactor?: number;
  isMobile?: boolean;
  hasTouch?: boolean;
  userAgent?: string;
  fullPage: boolean;
  colorScheme: "light" | "dark";
  waitMs: number;
  hideChrome: boolean;
  /** Optional interactive steps (`click`, `fill`, `wait`, `screenshot`) run after initial load, before the final screenshot. */
  actions?: SitePreviewAction[];
  /** Site owner only: preview the site under these exact simulated roles (Security Rules enforced). */
  asRoles?: string[];
  /** Site owner only: optionally override the simulated viewer UID/displayName/principalType. */
  asUser?: PreviewRoleUserInput;
}

/** Merge a `device` preset with any explicit per-call overrides. */
export function resolvePreviewDevice(
  input: Pick<SitePreviewInput, "device" | "width" | "height" | "deviceScaleFactor" | "isMobile" | "hasTouch" | "userAgent">,
): PreviewDeviceProfile {
  const base = PREVIEW_DEVICES[input.device];
  const width = input.width ?? base.width;
  const height = input.height ?? base.height;
  const userAgent = input.userAgent ?? base.userAgent;
  return {
    device: base.device,
    width,
    height,
    deviceScaleFactor: input.deviceScaleFactor ?? base.deviceScaleFactor,
    isMobile: input.isMobile ?? base.isMobile,
    hasTouch: input.hasTouch ?? base.hasTouch,
    isLandscape: input.width !== undefined || input.height !== undefined ? width >= height : base.isLandscape,
    ...(userAgent ? { userAgent } : {}),
  };
}

/** Rendered screenshot + layout/console diagnostics returned by `site_preview`. */
export interface SitePreviewResult {
  screenshotBase64: string;
  mimeType: "image/png";
  device: PreviewDevicePreset;
  width: number;
  height: number;
  contentHeight: number;
  deviceScaleFactor: number;
  isMobile: boolean;
  hasTouch: boolean;
  title: string;
  route?: string;
  siteUrl?: string;
  status?: number;
  colorScheme: "light" | "dark";
  console: SitePreviewConsoleEntry[];
  pageErrors: string[];
  failedRequests: SitePreviewFailedRequest[];
  role?: BrowserRoleInfo;
  /** One per `screenshot` action, in order. */
  steps?: SitePreviewStep[];
  truncated?: {
    console?: boolean;
    pageErrors?: boolean;
    failedRequests?: boolean;
    screenshotHeight?: boolean;
  };
}
