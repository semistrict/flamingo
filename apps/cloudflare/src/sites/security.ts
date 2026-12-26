import { EMBED_APP_SCHEMES } from "@flamingo/protocol";
import { SITE_SANDBOX_FLAGS } from "./shell-config.ts";

export { SITE_SANDBOX_FLAGS };

/**
 * Any app may show an embedded page: its frame ignores cookies, and shows nothing until an issuer
 * Flamingo trusts has vouched for the viewer to it. (`http:` covers `https:`; custom schemes must be named.)
 */
const EMBED_ANCESTORS = ["http:", "https:", ...EMBED_APP_SCHEMES].join(" ");

/** `consoleOrigin`: where the shell's dialogs may frame forms of the Console from (`lib/connection-setup-frame.ts`). */
export function shellCsp(url: URL, consoleOrigin: string = url.origin): string {
  return shellPolicy(url, "'self'", consoleOrigin === url.origin ? [] : [consoleOrigin]);
}

/** For the document of an embedded page's frame, in place of the shell. */
export function embedCsp(url: URL): string {
  return shellPolicy(url, EMBED_ANCESTORS);
}

function shellPolicy(url: URL, frameAncestors: string, frames: readonly string[] = []): string {
  const wsOrigin = url.origin.replace(/^http/, "ws");
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "img-src 'self' data:",
    // The shell talks to Flamingo for the page: RPC, live queries, uploads (files go through Flamingo, never straight to storage).
    `connect-src 'self' ${wsOrigin}`,
    ["frame-src 'self'", ...frames].join(" "),
    `frame-ancestors ${frameAncestors}`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

/** `embed`: the page is framed by an embedding app's page too, not only by Flamingo's shell. */
export function sandboxCsp(embed = false): string {
  return [
    `sandbox ${SITE_SANDBOX_FLAGS}`,
    "default-src 'none'",
    // 'self' covers the page's own files, Google Fonts from /fonts/ and Flamingo's from /__flamingo/.
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    "font-src 'self' data:",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "connect-src 'none'",
    "frame-src 'none'",
    `frame-ancestors ${embed ? EMBED_ANCESTORS : "'self'"}`,
    "form-action 'none'",
    "base-uri 'self'",
  ].join("; ");
}

/** Headers for responses a sandboxed page may load: its module scripts are CORS requests from `Origin: null`. */
export const SANDBOX_RESOURCE_HEADERS: Readonly<Record<string, string>> = {
  "Access-Control-Allow-Origin": "*",
  "Cross-Origin-Resource-Policy": "cross-origin",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};
