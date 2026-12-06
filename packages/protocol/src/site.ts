import type { PageApiStatus } from "./apis.ts";
import type { DatabaseRpcApi } from "./rpc.ts";
import type { LiveQueryClientFrame, LiveQueryServerFrame, PrincipalType } from "./types.ts";

/**
 * Hosted pages (`flamingo:pages`) run in a sandboxed iframe with no network access and no
 * cookies. A trusted Flamingo shell page frames them and is their only channel out: it hands
 * the page a `MessagePort` speaking Cap'n Web RPC to a {@link SiteBridgeApi}, which acts as the
 * person viewing the page, within this one database.
 */

/** `postMessage` handshake between a sandboxed page and its shell. */
/** Carries the page's end of a `MessageChannel`; the shell serves the bridge on it. */
export const SITE_CONNECT_MESSAGE = "flamingo:connect";
export const SITE_LOCATION_MESSAGE = "flamingo:location";
/** Sent by a sandboxed page as it unloads: the shell ends that page's bridge sessions. */
export const SITE_UNLOAD_MESSAGE = "flamingo:unload";
/** Sent by a sandboxed page asking to open a link outside the site (the shell asks the viewer first). */
export const SITE_OPEN_LINK_MESSAGE = "flamingo:open-link";
/** Bidirectional `postMessage` types between the sandboxed comments overlay and the trusted shell. */
export const SITE_COMMENTS_READY_MESSAGE = "flamingo:comments-ready";
export const SITE_COMMENTS_NEW_MESSAGE = "flamingo:comments-new";
export const SITE_COMMENTS_SELECT_MESSAGE = "flamingo:comments-select";
export const SITE_COMMENTS_HOVER_MESSAGE = "flamingo:comments-hover";
export const SITE_COMMENTS_DETACHED_MESSAGE = "flamingo:comments-detached";
export const SITE_COMMENTS_PIN_MODE_MESSAGE = "flamingo:comments-pin-mode";
export const SITE_COMMENTS_SYNC_MESSAGE = "flamingo:comments-sync";
export const SITE_COMMENTS_SCROLL_MESSAGE = "flamingo:comments-scroll";

/**
 * Every message a sandboxed page sends its shell carries the page's sandbox base
 * (`/sandbox/<token>`): the shell only answers documents of its own site, so a document that
 * replaced it in the frame (another site, another token) gets nothing.
 */
export interface SitePageMessage {
  type: string;
  sandboxBase: string;
}

/** The sandbox base of a sandboxed page's own URL path (`/sandbox/<token>`), or `null`. */
export function sandboxBaseOf(pathname: string): string | null {
  return /^\/sandbox\/[^/]+/.exec(pathname)?.[0] ?? null;
}
/** Sent by the OAuth callback page to the window that opened it. */
export const API_CONNECTED_MESSAGE = "flamingo:api-connected";

/** The data-plane operations a page may perform: no admin, no `flamingo:` writes. */
export type SiteDatabaseRpcApi = Pick<
  DatabaseRpcApi,
  | "get"
  | "create"
  | "update"
  | "delete"
  | "query"
  | "batch"
  | "createAssetIntent"
  | "readAssetText"
  | "editAsset"
  | "verifyIdentity"
>;

export interface SiteViewer {
  /** `null` for anonymous viewers (and viewers signed in to another organization). */
  uid: string | null;
  name: string | null;
  principalType: PrincipalType;
}

export interface SiteInfo {
  tenantId: string;
  databaseId: string;
  databaseName: string;
  viewer: SiteViewer;
}

export type LiveQuerySubscribeFrame = Extract<LiveQueryClientFrame, { op: "subscribe" }>;

export interface SiteSubscription {
  close(): void;
}

export interface SiteBridgeApi {
  info(): Promise<SiteInfo>;
  database(): SiteDatabaseRpcApi;
  uploadAsset(bytes: Uint8Array, filename: string, mimeType: string): Promise<{ $asset: string }>;
  subscribe(
    frame: LiveQuerySubscribeFrame,
    onFrame: (frame: LiveQueryServerFrame) => void,
  ): Promise<SiteSubscription>;
  /** Installed outside APIs and whether this viewer is connected to each. */
  apis(): Promise<PageApiStatus[]>;
  /** Call an installed outside API; Flamingo adds the credential. */
  fetch(request: Request): Promise<Response>;
  /**
   * Sign the viewer in to an OAuth API: the shell opens the provider's sign-in in a popup (call
   * from a click handler). Resolves with the API's status once the popup closes.
   */
  connectApi(apiId: string): Promise<PageApiStatus>;
  disconnectApi(apiId: string): Promise<void>;
  /** Save bytes as a file (sandboxed pages cannot start downloads themselves). */
  download(bytes: Uint8Array, filename: string, mimeType: string): Promise<void>;
}

/** One console message recorded while rendering a page preview. */
export interface PagePreviewConsoleEntry {
  type: string;
  text: string;
}

/** One failed or sandbox-blocked request recorded while rendering a page preview. */
export interface PagePreviewFailedRequest {
  url: string;
  method: string;
  reason: string;
  status?: number;
}

/** Input to `pages_preview`: render a saved `flamingo:pages` route or inline HTML in headless Chromium. */
export interface PagePreviewInput {
  databaseId?: string;
  route?: string;
  html?: string;
  width: number;
  height: number;
  fullPage: boolean;
  colorScheme: "light" | "dark";
  as: "caller" | "anonymous";
  waitMs: number;
  hideChrome: boolean;
}

/** Rendered screenshot + layout/console diagnostics returned by `pages_preview`. */
export interface PagePreviewResult {
  screenshotBase64: string;
  mimeType: "image/png";
  width: number;
  height: number;
  contentHeight: number;
  title: string;
  route?: string;
  siteUrl?: string;
  status?: number;
  colorScheme: "light" | "dark";
  as?: "caller" | "anonymous";
  console: PagePreviewConsoleEntry[];
  pageErrors: string[];
  failedRequests: PagePreviewFailedRequest[];
  truncated?: {
    console?: boolean;
    pageErrors?: boolean;
    failedRequests?: boolean;
    screenshotHeight?: boolean;
  };
}
