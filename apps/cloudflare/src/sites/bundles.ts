import SHELL_JS from "../../dist-browser/shell.js?raw";
import CLIENT_JS from "../../dist-browser/client.js?raw";
import PAGE_BRIDGE_JS from "../../dist-browser/page-bridge.js?raw";
import EXTENSION_SDK_JS from "../../dist-browser/extension-sdk.js?raw";
import { SANDBOX_RESOURCE_HEADERS } from "./security.ts";

/**
 * Browser scripts for hosted sites and extensions, built by `scripts/build-browser.ts`:
 * - `/__flamingo/shell.js`: the site shell's script (frames the page & extensions, bridges over Cap'n Web).
 * - `/__flamingo/client.js`: the client SDK hosted pages import (`createSiteClient()`).
 * - `/__flamingo/page-bridge.js`: generic Cap'n Web Page Bridge (selection/visual actions, highlights, markers, scroll).
 * - `/__flamingo/extension-sdk.js`: the Cap'n Web SDK sandboxed extensions import (`connectExtensionHost()`).
 */
const BUNDLES: Readonly<Record<string, string>> = {
  "/__flamingo/shell.js": SHELL_JS,
  "/__flamingo/client.js": CLIENT_JS,
  "/__flamingo/page-bridge.js": PAGE_BRIDGE_JS,
  "/__flamingo/extension-sdk.js": EXTENSION_SDK_JS,
};

/** FNV-1a: a content version for cache busting (not security-relevant). */
function contentVersion(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

const SHELL_VERSION = contentVersion(SHELL_JS);
const PAGE_BRIDGE_VERSION = contentVersion(PAGE_BRIDGE_JS);
const EXTENSION_SDK_VERSION = contentVersion(EXTENSION_SDK_JS);

/** Versioned script URLs so immutable caching never serves stale bundles across deploys. */
export const SHELL_SCRIPT_URL = `/__flamingo/shell.js?v=${SHELL_VERSION}`;
export const PAGE_BRIDGE_SCRIPT_URL = `/__flamingo/page-bridge.js?v=${PAGE_BRIDGE_VERSION}`;
export const EXTENSION_SDK_SCRIPT_URL = `/__flamingo/extension-sdk.js?v=${EXTENSION_SDK_VERSION}`;

export function handleBundleRequest(request: Request, url: URL): Response | null {
  const source = BUNDLES[url.pathname];
  if (source === undefined || (request.method !== "GET" && request.method !== "HEAD")) return null;
  const pinned =
    (url.pathname === "/__flamingo/shell.js" && url.searchParams.get("v") === SHELL_VERSION) ||
    (url.pathname === "/__flamingo/page-bridge.js" && url.searchParams.get("v") === PAGE_BRIDGE_VERSION) ||
    (url.pathname === "/__flamingo/extension-sdk.js" && url.searchParams.get("v") === EXTENSION_SDK_VERSION);
  return new Response(request.method === "HEAD" ? null : source, {
    headers: {
      ...SANDBOX_RESOURCE_HEADERS,
      "Content-Type": "text/javascript; charset=utf-8",
      "Cache-Control": pinned ? "public, max-age=31536000, immutable" : "public, max-age=300",
    },
  });
}
