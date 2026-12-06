import type { Env } from "../env.ts";
import { SITE_SANDBOX_FLAGS } from "./shell-config.ts";

export { SITE_SANDBOX_FLAGS };

function r2Origin(env: Env): string {
  return env.R2_ACCOUNT_ID ? ` https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com` : "";
}

export function shellCsp(url: URL, env: Env): string {
  const wsOrigin = url.origin.replace(/^http/, "ws");
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "img-src 'self' data:",
    // The shell talks to Flamingo for the page: RPC, live queries, uploads (incl. presigned R2 PUTs).
    `connect-src 'self' ${wsOrigin}${r2Origin(env)}`,
    "frame-src 'self'",
    "frame-ancestors 'self'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

export function sandboxCsp(env: Env): string {
  const r2 = r2Origin(env);
  return [
    `sandbox ${SITE_SANDBOX_FLAGS}`,
    "default-src 'none'",
    // 'self' covers the page's own files, /npm/* libraries and /__flamingo/client.js.
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:",
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: blob:${r2}`,
    `media-src 'self' data: blob:${r2}`,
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
