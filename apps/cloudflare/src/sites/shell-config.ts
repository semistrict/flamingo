import type { DatabaseAgentInfo, SiteViewer, ThemeAppearance } from "@flamingo/protocol";

/** Configuration the Worker embeds in a site's shell page for the shell script (`/__flamingo/shell.js`). */
export interface ShellConfig {
  tenantId: string;
  databaseId: string;
  databaseName: string;
  viewer: SiteViewer;
  /** Whether the viewer holds database owner/developer privileges. */
  viewerIsOwner?: boolean;
  /** Show the Flamingo top bar (database link, live presence). */
  chrome: boolean;
  /** Effective page theme appearance mode (`"system"` enables the viewer dark/light toggle). */
  appearance?: ThemeAppearance;
  /** Enable the built-in Notion-style comments & visual pins overlay. */
  comments?: boolean;
  /** Active database agents exposed for `@` mention autocomplete. */
  agents?: DatabaseAgentInfo[];
  /** `/sites/<tenantId>/<databaseId>`: the address-bar base of the site. */
  siteBase: string;
  /** `/sandbox/<token>`: where the sandboxed page's files are served. */
  sandboxBase: string;
  /** `/v1/tenants/<tenantId>/dbs/<databaseId>`: the database's HTTP API. */
  apiBase: string;
  realtimeUrl: string;
}

export const SHELL_CONFIG_ELEMENT_ID = "flamingo-shell-config";
export const SITE_FRAME_ELEMENT_ID = "flamingo-site";
/** Sent by a sandboxed page whose token has expired: the shell reloads to mint a new one. */
export const SANDBOX_EXPIRED_MESSAGE = "flamingo:sandbox-expired";
/** Header the shell sends on cookie-authenticated API proxy calls (cross-site requests cannot set it). */
export const SITE_REQUEST_HEADER = "X-Flamingo-Site";
