import type { SiteViewer } from "@flamingo/protocol";

/** Configuration the Worker embeds in a site's shell page for the shell script (`/__flamingo/shell.js`). */
export interface ShellConfig {
  tenantId: string;
  databaseId: string;
  databaseName: string;
  viewer: SiteViewer;
  /** Show the Flamingo top bar (database link, live presence). */
  chrome: boolean;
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
