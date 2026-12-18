import SHELL_JS from "../../dist-browser/shell.js?raw";
import CLIENT_JS from "../../dist-browser/client.js?raw";
import PAGE_BRIDGE_JS from "../../dist-browser/page-bridge.js?raw";
import EXTENSION_SDK_JS from "../../dist-browser/extension-sdk.js?raw";
import UI_JS from "../../dist-browser/ui.js?raw";
import UI_CSS from "../../dist-browser/ui.css.txt?raw";
import { SANDBOX_RESOURCE_HEADERS } from "./security.ts";

/** FNV-1a: a content version for cache busting and ETags (not security-relevant). */
function contentVersion(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

interface ServedBundle {
  source: string;
  contentType: string;
  version: string;
}

const JS_TYPE = "text/javascript; charset=utf-8";
const CSS_TYPE = "text/css; charset=utf-8";

const SHELL_VERSION = contentVersion(SHELL_JS);
const CLIENT_VERSION = contentVersion(CLIENT_JS);
const PAGE_BRIDGE_VERSION = contentVersion(PAGE_BRIDGE_JS);
const EXTENSION_SDK_VERSION = contentVersion(EXTENSION_SDK_JS);
const UI_JS_VERSION = contentVersion(UI_JS);
const UI_CSS_VERSION = contentVersion(UI_CSS);

/**
 * Browser scripts and stylesheets for hosted sites and extensions, built by `scripts/build-browser.ts`:
 * - `/__flamingo/shell.js`: the site shell's script (frames the page & extensions, bridges over Cap'n Web).
 * - `/__flamingo/client.js`: the client SDK hosted pages import (`createSiteClient()`).
 * - `/__flamingo/page-bridge.js`: generic Cap'n Web Page Bridge (selection/visual actions, highlights, markers, scroll).
 * - `/__flamingo/extension-sdk.js`: the Cap'n Web SDK sandboxed extensions import (`connectExtensionHost()`).
 * - `/__flamingo/ui.css`: theme-integrated hosted-page CSS primitives.
 * - `/__flamingo/ui.js`: accessible Top Layer custom elements + `flToast` / `flConfirm`.
 */
const BUNDLES: Readonly<Record<string, ServedBundle>> = {
  "/__flamingo/shell.js": { source: SHELL_JS, contentType: JS_TYPE, version: SHELL_VERSION },
  "/__flamingo/client.js": { source: CLIENT_JS, contentType: JS_TYPE, version: CLIENT_VERSION },
  "/__flamingo/page-bridge.js": { source: PAGE_BRIDGE_JS, contentType: JS_TYPE, version: PAGE_BRIDGE_VERSION },
  "/__flamingo/extension-sdk.js": { source: EXTENSION_SDK_JS, contentType: JS_TYPE, version: EXTENSION_SDK_VERSION },
  "/__flamingo/ui.js": { source: UI_JS, contentType: JS_TYPE, version: UI_JS_VERSION },
  "/__flamingo/ui.css": { source: UI_CSS, contentType: CSS_TYPE, version: UI_CSS_VERSION },
};

/** Versioned bundle URLs so immutable caching never serves stale bundles across deploys. */
export const SHELL_SCRIPT_URL = `/__flamingo/shell.js?v=${SHELL_VERSION}`;
export const PAGE_BRIDGE_SCRIPT_URL = `/__flamingo/page-bridge.js?v=${PAGE_BRIDGE_VERSION}`;
export const EXTENSION_SDK_SCRIPT_URL = `/__flamingo/extension-sdk.js?v=${EXTENSION_SDK_VERSION}`;
export const UI_JS_URL = `/__flamingo/ui.js?v=${UI_JS_VERSION}`;
export const UI_CSS_URL = `/__flamingo/ui.css?v=${UI_CSS_VERSION}`;

export function handleBundleRequest(request: Request, url: URL): Response | null {
  const bundle = BUNDLES[url.pathname];
  if (bundle === undefined || (request.method !== "GET" && request.method !== "HEAD")) return null;
  const pinned = url.searchParams.get("v") === bundle.version;
  const etag = `"${bundle.version}"`;
  const cacheControl = pinned ? "public, max-age=31536000, immutable" : "public, max-age=300";
  const headers: Record<string, string> = {
    ...SANDBOX_RESOURCE_HEADERS,
    "Content-Type": bundle.contentType,
    "Cache-Control": cacheControl,
    ETag: etag,
  };
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch && ifNoneMatch.split(",").some((tag) => tag.trim() === etag || tag.trim() === `W/${etag}`)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(request.method === "HEAD" ? null : bundle.source, { headers });
}
