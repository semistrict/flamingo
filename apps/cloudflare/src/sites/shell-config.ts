import type { ExtensionManifest, SiteViewer, ThemeAppearance } from "@flamingo/protocol";

export interface ShellExtensionMount {
  id: string;
  namespace: string;
  sha256: string;
  sandboxBase: string;
  manifest: ExtensionManifest;
}

/** Configuration the Worker embeds in a site's shell page for the shell script (`/__flamingo/shell.js`). */
export interface ShellConfig {
  orgId: string;
  databaseId: string;
  databaseName: string;
  viewer: SiteViewer;
  viewerHandle?: string | null;
  /**
   * Whether the viewer acts as the database's owner (an owner or org admin): they bypass Security
   * Rules, can toggle "View as member", and extensions see them as an owner.
   */
  viewerIsOwner?: boolean;
  /** Show the Flamingo top bar (database link, live presence). */
  chrome: boolean;
  /** Whether the signed-in viewer has starred this database (omitted for anonymous/simulated viewers). */
  starred?: boolean;
  /** Effective page theme appearance mode (`"system"` enables the viewer dark/light toggle). */
  appearance?: ThemeAppearance;
  /** Mounted site extensions (org-wide + database-scoped), with zero built-in vs. user-built distinction. */
  extensions?: ShellExtensionMount[];
  /** Optional cache partition key (e.g. role simulation) so preview caches never mix across personas. */
  cachePartition?: string;
  /** Address-bar base of the site (`/<appSlug>`, `/s/<orgSlug>/<appSlug>`, or `/sites/<orgId>/<databaseId>`). */
  siteBase: string;
  /** `/sandbox/<token>`: where the sandboxed page's files are served. */
  sandboxBase: string;
  /** `/v1/orgs/<orgId>/dbs/<databaseId>`: the database's HTTP API. */
  apiBase: string;
  realtimeUrl: string;
}

export const SHELL_CONFIG_ELEMENT_ID = "flamingo-shell-config";
export const SITE_FRAME_ELEMENT_ID = "flamingo-site";
/** Sent by a sandboxed page whose token has expired: the shell reloads to mint a new one. */
export const SANDBOX_EXPIRED_MESSAGE = "flamingo:sandbox-expired";
/** Header the shell sends on cookie-authenticated API proxy calls (cross-site requests cannot set it). */
export const SITE_REQUEST_HEADER = "X-Flamingo-Site";
/**
 * Sandbox flags for hosted site pages and extensions. Never `allow-same-origin` (that would give
 * the frame the console's cookies), and nothing that lets it leave the frame.
 */
export const SITE_SANDBOX_FLAGS = ["allow-scripts", "allow-forms", "allow-modals"].join(" ");
