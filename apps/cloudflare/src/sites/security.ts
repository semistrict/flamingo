import { SITE_SANDBOX_FLAGS } from "./shell-config.ts";

export { SITE_SANDBOX_FLAGS };

export function shellCsp(url: URL): string {
  const wsOrigin = url.origin.replace(/^http/, "ws");
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "img-src 'self' data:",
    // The shell talks to Flamingo for the page: RPC, live queries, uploads (files go through Flamingo, never straight to storage).
    `connect-src 'self' ${wsOrigin}`,
    "frame-src 'self'",
    "frame-ancestors 'self'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

export function sandboxCsp(): string {
  return [
    `sandbox ${SITE_SANDBOX_FLAGS}`,
    "default-src 'none'",
    // 'self' covers the page's own files, /npm/* libraries and /__flamingo/client.js.
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    "font-src 'self' data:",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "connect-src 'none'",
    "frame-src 'none'",
    "frame-ancestors 'self'",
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
