import { z } from "zod";
import type { ViewAction, ViewResult } from "./views.ts";
import type { SiteDatabaseRpcApi, SiteSubscription, SiteViewer, LiveQuerySubscribeFrame } from "./site.ts";
import type { DatabaseAgentInfo, LiveQueryServerFrame, PresenceViewer } from "./types.ts";

/** Collection namespace prefix owned by installed Flamingo extensions (`ext:<extensionId>`). */
export const EXTENSION_NAMESPACE = "ext";

export const EXTENSION_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;

/** Top-level collection name owned by extension `id` (e.g. `ext:comments`). */
export function extensionCollectionFor(id: string): string {
  return `${EXTENSION_NAMESPACE}:${id}`;
}

/** Whether a collection or document path lives under any extension namespace (`ext:*`). */
export function isExtensionPath(raw: string): boolean {
  const normalized = raw.replace(/^\/+|\/+$/g, "");
  return normalized.startsWith(`${EXTENSION_NAMESPACE}:`);
}

/** Extract the extension ID from a path under `ext:<id>` (e.g. `ext:comments/thr_1` -> `comments`). */
export function extensionIdFromPath(raw: string): string | null {
  const normalized = raw.replace(/^\/+|\/+$/g, "");
  const m = /^ext:([a-zA-Z][a-zA-Z0-9_-]{0,63})(?:\/|$)/.exec(normalized);
  return m ? m[1]! : null;
}

export const EXTENSION_PERMISSIONS = [
  "db:namespace",
  "db:read",
  "viewer:identity",
  "actors:read",
  "presence:read",
  "page:selection",
  "page:visual-pin",
  "page:highlights",
  "page:markers",
  "page:scroll",
] as const;

export const ExtensionPermissionSchema = z.enum(EXTENSION_PERMISSIONS);
export type ExtensionPermission = z.infer<typeof ExtensionPermissionSchema>;

export const EXTENSION_ICONS = ["comment", "pin", "sparkles", "check", "layers", "puzzle"] as const;
export type ExtensionIconName = (typeof EXTENSION_ICONS)[number];

const SafeEntryPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(
    (p) => !p.startsWith("/") && !p.includes("..") && !p.includes("\\") && /^[a-zA-Z0-9._/-]+$/.test(p),
    "Entry path must be a safe relative path inside dist/ (e.g. 'sidebar.html').",
  );

export const ExtensionManifestSchema = z
  .object({
    id: z
      .string()
      .trim()
      .regex(EXTENSION_ID_RE, "Extension id must match ^[a-z][a-z0-9_-]{1,31}$."),
    name: z.string().trim().min(1).max(80),
    version: z.string().trim().min(1).max(40),
    description: z.string().trim().max(400).optional(),
    surfaces: z
      .object({
        topbar: z
          .object({
            label: z.string().trim().min(1).max(40),
            icon: z.enum(EXTENSION_ICONS).optional(),
            badge: z.boolean().optional(),
          })
          .optional(),
        sidebar: z
          .object({
            entry: SafeEntryPathSchema,
            width: z.number().int().min(260).max(640).optional(),
            pushOnDesktop: z.boolean().optional(),
            eager: z.boolean().optional(),
          })
          .optional(),
        popover: z
          .object({
            entry: SafeEntryPathSchema,
            width: z.number().int().min(200).max(560).optional(),
            height: z.number().int().min(100).max(560).optional(),
          })
          .optional(),
      })
      .strict(),
    permissions: z.array(ExtensionPermissionSchema).default([]),
    rulesFile: SafeEntryPathSchema.optional(),
    agentGuideFile: SafeEntryPathSchema.optional(),
  })
  .strict();

export type ExtensionManifest = z.infer<typeof ExtensionManifestSchema>;

/** Installed extension record stored in `DatabaseDO` (`_db_extensions`) or `OrgDO` (`_org_extensions`). */
export interface InstalledExtensionRecord {
  id: string;
  name: string;
  version: string;
  description: string | null;
  sha256: string;
  namespace: string;
  scope: "database" | "org";
  sourceUrl: string | null;
  manifest: ExtensionManifest;
  rules: string | null;
  agentGuide: string | null;
  installedAt: string;
  installedBy: string | null;
}

/** Entry in `FEATURED_EXTENSIONS` catalog (points to the exact same `.tar.gz` artifact format). */
export interface FeaturedExtensionEntry {
  slug: string;
  id: string;
  name: string;
  description: string;
  url: string;
  sha256?: string;
  /** When true, automatically installed org-wide once per organization (admins can still remove it). */
  default?: boolean;
}

export const MAX_EXTENSION_TARBALL_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_EXTENSION_FILES = 128;

/* ----------------------------- Handshake Constants ----------------------------- */

/** Sent by the Flamingo Page Bridge inside the page iframe with its Cap'n Web MessagePort. */
export const SITE_PAGE_BRIDGE_CONNECT_MESSAGE = "flamingo:page-bridge-connect";
/** Sent by a sandboxed extension sidebar iframe with its Cap'n Web MessagePort. */
export const EXT_CONNECT_MESSAGE = "flamingo:ext-connect";
/** Sent by a sandboxed extension popover iframe with its Cap'n Web MessagePort. */
export const EXT_POPOVER_CONNECT_MESSAGE = "flamingo:ext-popover-connect";
/** Sent by the shell to update an extension iframe's light/dark appearance live. */
export const EXT_APPEARANCE_MESSAGE = "flamingo:ext-appearance";

/** The sandbox base of an extension iframe's URL path (`/sandbox-ext/<token>`), or `null`. */
export function extSandboxBaseOf(pathname: string): string | null {
  return /^\/sandbox-ext\/[^/]+/.exec(pathname)?.[0] ?? null;
}

/* ----------------------------- Page Bridge Cap'n Web API ----------------------------- */

export interface PageTextAnchor {
  type: "text";
  exact: string;
  prefix: string;
  suffix: string;
  selector: string;
}

export interface PagePointAnchor {
  type: "point";
  selector: string;
  xRatio: number;
  yRatio: number;
  tagName: string;
  label: string;
}

export interface PageRootAnchor {
  type: "page";
}

export type PageAnchor = PageTextAnchor | PagePointAnchor | PageRootAnchor;

export interface PageSelectionActionSpec {
  id: string;
  label: string;
  icon?: ExtensionIconName;
}

export interface PageVisualActionSpec {
  id: string;
  label: string;
  icon?: ExtensionIconName;
  placingHint?: string;
}

export interface PageHighlightRangeSpec {
  id: string;
  anchor: PageTextAnchor;
  variant?: "default" | "active" | "draft";
}

export interface PageMarkerSpec {
  id: string;
  anchor: PagePointAnchor;
  label: string;
  title?: string;
  color?: string;
  active?: boolean;
  dot?: boolean;
}

export interface PageAnchorTriggerEvent {
  actionId: string;
  anchor: PageAnchor;
  /** Viewport coordinates relative to the page iframe. */
  x: number;
  y: number;
}

/** Callbacks the Shell passes to the Page Bridge when registering an extension's layer/actions. */
export interface PageBridgeListenerApi {
  onSelectionAction(event: PageAnchorTriggerEvent): void;
  onVisualAction(event: PageAnchorTriggerEvent): void;
  onHighlightClick(itemId: string): void;
  onMarkerClick(markerId: string): void;
  onMarkerHover(markerId: string | null): void;
  onDetachedChange(detachedIds: string[]): void;
}

/** Cap'n Web RPC target hosted inside the sandboxed page by Flamingo's frozen Page Bridge. */
export interface PageBridgeRpcApi {
  view(request: ViewAction): Promise<ViewResult>;
  clearView(): Promise<void>;
  followEdits(enabled: boolean): Promise<void>;
  setSelectionActions(ownerId: string, actions: PageSelectionActionSpec[]): Promise<void>;
  setVisualActions(ownerId: string, actions: PageVisualActionSpec[]): Promise<void>;
  setHighlights(ownerId: string, items: PageHighlightRangeSpec[], draft?: PageTextAnchor | null): Promise<void>;
  setMarkers(ownerId: string, markers: PageMarkerSpec[], draft?: PagePointAnchor | null): Promise<void>;
  scrollTo(anchor: PageAnchor, opts?: { pulse?: boolean; itemId?: string }): Promise<void>;
  clearOwner(ownerId: string): Promise<void>;
}

/* ----------------------------- Extension Cap'n Web API ----------------------------- */

export interface ExtensionViewerInfo extends SiteViewer {
  handle: string | null;
  isOwner: boolean;
}

export interface ExtensionActorInfo {
  id: string;
  name: string;
  handle: string;
  kind: "coding" | "runtime" | "user";
  lastSeenAt?: string;
}

/** Attenuated database capability minted by the Worker for a mounted extension. */
export interface ExtensionDatabaseRpcApi
  extends Pick<
    SiteDatabaseRpcApi,
    "get" | "create" | "update" | "delete" | "query" | "batch" | "verifyIdentity"
  > {
  /** Active named agents recorded on this database (requires `actors:read`). */
  actors(): Promise<DatabaseAgentInfo[]>;
}

/** Attenuated Page Bridge capability exposed to an extension iframe by the Shell membrane. */
export interface ExtensionPageApi {
  route(): Promise<string>;
  navigate(route: string): Promise<void>;
  onRouteChange(cb: (route: string) => void): Promise<SiteSubscription>;
  setSelectionActions(
    actions: PageSelectionActionSpec[],
    onTrigger: (event: PageAnchorTriggerEvent) => void,
  ): Promise<void>;
  setVisualActions(
    actions: PageVisualActionSpec[],
    onTrigger: (event: PageAnchorTriggerEvent) => void,
  ): Promise<void>;
  setHighlights(
    items: PageHighlightRangeSpec[],
    opts?: {
      draft?: PageTextAnchor | null;
      onClick?: (itemId: string) => void;
      onDetached?: (detachedIds: string[]) => void;
    },
  ): Promise<void>;
  setMarkers(
    markers: PageMarkerSpec[],
    opts?: {
      draft?: PagePointAnchor | null;
      onClick?: (markerId: string) => void;
      onHover?: (markerId: string | null) => void;
      onDetached?: (detachedIds: string[]) => void;
    },
  ): Promise<void>;
  scrollTo(anchor: PageAnchor, opts?: { pulse?: boolean; itemId?: string }): Promise<void>;
}

export interface ExtensionPopoverOpenOptions {
  x: number;
  y: number;
  width?: number;
  height?: number;
  entry?: string;
  state?: unknown;
}

export interface ExtensionUiApi {
  setBadge(count: number): Promise<void>;
  openSidebar(): Promise<void>;
  closeSidebar(): Promise<void>;
  toggleSidebar(): Promise<void>;
  isSidebarOpen(): Promise<boolean>;
  onSidebarToggle(cb: (open: boolean) => void): Promise<SiteSubscription>;
  openPopover<TResult = unknown>(opts: ExtensionPopoverOpenOptions): Promise<TResult | null>;
  closePopover(): Promise<void>;
}

export interface ExtensionInfo {
  extensionId: string;
  namespace: string;
  orgId: string;
  databaseId: string;
  databaseName: string;
  siteBase: string;
  permissions: ExtensionPermission[];
  viewer: ExtensionViewerInfo | null;
}

/** Scoped persistent IndexedDB cache partitioned strictly by (orgId, databaseId, viewer.uid, ext:<id>). */
export interface ExtensionCacheApi {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
}

/** Root Cap'n Web capability handed by the Shell to a sandboxed extension iframe. */
export interface ExtensionHostApi {
  info(): Promise<ExtensionInfo>;
  database(): ExtensionDatabaseRpcApi;
  subscribe(
    request: LiveQuerySubscribeFrame,
    onFrame: (frame: LiveQueryServerFrame) => void,
  ): Promise<SiteSubscription>;
  presence(): Promise<PresenceViewer[]>;
  onPresenceChange(cb: (viewers: PresenceViewer[]) => void): Promise<SiteSubscription>;
  ui(): ExtensionUiApi;
  page(): ExtensionPageApi;
  cache(): ExtensionCacheApi;
}

/** Root Cap'n Web capability handed by the Shell to a sandboxed extension popover iframe. */
export interface ExtensionPopoverHostApi {
  state(): Promise<unknown>;
  submit(result: unknown): Promise<void>;
  cancel(): Promise<void>;
}
