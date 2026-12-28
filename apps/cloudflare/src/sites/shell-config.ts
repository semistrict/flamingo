import type { SiteViewer, ThemeAppearance } from "@flamingo/protocol";

/** Configuration the Worker embeds in a site's shell page for the shell script (`/__flamingo/shell.js`). */
export interface ShellConfig {
  orgId: string;
  databaseId: string;
  databaseName: string;
  viewer: SiteViewer;
  /**
   * Whether the viewer acts as the database's owner (an owner or org admin): they bypass Security
   * Rules, can toggle "View as member", and native Comments sees them as an owner.
   */
  viewerIsOwner?: boolean;
  /** Show the Flamingo top bar (database link, live presence). */
  chrome: boolean;
  /** Enable built-in Shell Comments on this page (defaults to `true` when `chrome` is true). */
  comments?: boolean;
  /** Enable built-in realtime collaboration overlays (cursors, follow, chat, reactions, selection; defaults to `true` when `chrome` is true). */
  presence?: boolean;
  /** Whether the signed-in viewer has starred this database (omitted for anonymous/simulated viewers). */
  starred?: boolean;
  /** The viewer came with a browser session, which the shell is to renew (`lib/session-refresh.ts`). */
  refreshSession?: boolean;
  /** Effective page theme appearance mode (`"system"` enables the viewer dark/light toggle). */
  appearance?: ThemeAppearance;
  /** Optional cache partition key (e.g. role simulation) so preview caches never mix across personas. */
  cachePartition?: string;
  /**
   * Server-controlled cache epoch for `flamingo-site-cache` (IndexedDB). When this changes on page
   * load (or is `"off"` / `"disabled"`), the shell wipes existing browser cache entries before
   * hydrating any live query.
   */
  cacheVersion?: string;
  /** Address-bar base of the site (`/<appSlug>`, `/s/<orgSlug>/<appSlug>`, or `/sites/<orgId>/<databaseId>`). */
  siteBase: string;
  /** `/sandbox/<token>`: where the sandboxed page's files are served. */
  sandboxBase: string;
  /** `/v1/orgs/<orgId>/sites/<siteId>`: the site's HTTP API. */
  apiBase: string;
  realtimeUrl: string;
}

/**
 * Default client IndexedDB cache epoch. Bump this whenever a cache format or live-query bug
 * requires invalidating existing browsers' `flamingo-site-cache` on their next refresh.
 */
export const DEFAULT_CLIENT_CACHE_VERSION = "2";

/** Resolve the active server-side client cache version from Worker env (or the built-in epoch). */
export function resolveClientCacheVersion(env?: { CLIENT_CACHE_VERSION?: string }): string {
  const configured = env?.CLIENT_CACHE_VERSION?.trim();
  return configured && configured.length > 0 ? configured : DEFAULT_CLIENT_CACHE_VERSION;
}

export const SHELL_CONFIG_ELEMENT_ID = "flamingo-shell-config";
export const SITE_FRAME_ELEMENT_ID = "flamingo-site";
/** Sent by a sandboxed page whose token has expired: the shell reloads to mint a new one. */
export const SANDBOX_EXPIRED_MESSAGE = "flamingo:sandbox-expired";
/** Header the shell sends on cookie-authenticated API proxy calls (cross-site requests cannot set it). */
export const SITE_REQUEST_HEADER = "X-Flamingo-Site";
/**
 * Sandbox flags for hosted site pages. Never `allow-same-origin` (that would give
 * the frame the console's cookies), and nothing that lets it leave the frame.
 */
export const SITE_SANDBOX_FLAGS = ["allow-scripts", "allow-forms", "allow-modals"].join(" ");
