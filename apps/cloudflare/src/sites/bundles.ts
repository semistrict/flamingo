import SHELL_JS from "../../dist-browser/shell.js?raw";
import CLIENT_JS from "../../dist-browser/client.js?raw";
import COMMENTS_FRAME_JS from "../../dist-browser/comments-frame.js?raw";
import { SANDBOX_RESOURCE_HEADERS } from "./security.ts";

/**
 * Browser scripts for hosted sites, built by `scripts/build-browser.ts`:
 * - `/__flamingo/shell.js`: the shell's script (frames the page, bridges it to the database).
 * - `/__flamingo/client.js`: the client SDK pages import (`createSiteClient()`).
 * - `/__flamingo/comments-frame.js`: lightweight DOM overlay for text highlights & diagram pins.
 */
const BUNDLES: Readonly<Record<string, string>> = {
  "/__flamingo/shell.js": SHELL_JS,
  "/__flamingo/client.js": CLIENT_JS,
  "/__flamingo/comments-frame.js": COMMENTS_FRAME_JS,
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
const COMMENTS_FRAME_VERSION = contentVersion(COMMENTS_FRAME_JS);

/**
 * The shell page's script URL, versioned by content: a shell page and its script always come
 * from the same deployment, and the script can be cached for good.
 */
export const SHELL_SCRIPT_URL = `/__flamingo/shell.js?v=${SHELL_VERSION}`;
export const COMMENTS_FRAME_SCRIPT_URL = `/__flamingo/comments-frame.js?v=${COMMENTS_FRAME_VERSION}`;

export function handleBundleRequest(request: Request, url: URL): Response | null {
  const source = BUNDLES[url.pathname];
  if (source === undefined || (request.method !== "GET" && request.method !== "HEAD")) return null;
  const pinned =
    (url.pathname === "/__flamingo/shell.js" && url.searchParams.get("v") === SHELL_VERSION) ||
    (url.pathname === "/__flamingo/comments-frame.js" &&
      url.searchParams.get("v") === COMMENTS_FRAME_VERSION);
  return new Response(request.method === "HEAD" ? null : source, {
    headers: {
      ...SANDBOX_RESOURCE_HEADERS,
      "Content-Type": "text/javascript; charset=utf-8",
      "Cache-Control": pinned ? "public, max-age=31536000, immutable" : "public, max-age=300",
    },
  });
}
