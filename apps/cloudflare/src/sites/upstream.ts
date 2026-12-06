import { FlamingoError } from "@flamingo/protocol";
import { jsonError } from "../http.ts";
import { SANDBOX_RESOURCE_HEADERS } from "./security.ts";

/**
 * Same-origin proxies of public CDNs for sandboxed pages (`/npm/*`, `/fonts/*`): pages cannot
 * reach other hosts, so Flamingo fetches what they load from its own origin, cached at the edge.
 */

/** Files opened directly as documents (HTML, SVG) must not run as Flamingo. */
const UPSTREAM_DOCUMENT_CSP = "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'";
const FORWARDED_HEADERS = ["content-type", "cache-control", "etag", "last-modified"];

export interface UpstreamResourceOptions {
  /** Names the upstream in error messages, e.g. "The npm CDN". */
  upstreamName: string;
  /** Request headers sent upstream (never the viewer's: the edge cache must not vary on them). */
  headers?: HeadersInit;
  /** Rewrite a successful text body (e.g. to point its URLs back at this proxy). */
  rewriteText?: (text: string) => string;
}

/** The canonical `INVALID_QUERY` envelope for a path the proxy does not serve. */
export function invalidUpstreamPath(message: string, hint: string): Response {
  return jsonError(new FlamingoError("INVALID_QUERY", message, { hint }), SANDBOX_RESOURCE_HEADERS);
}

/** Fetch `upstreamUrl` (edge-cached) and answer with sandbox-safe headers. */
export async function proxyUpstreamResource(
  request: Request,
  upstreamUrl: string,
  options: UpstreamResourceOptions,
): Promise<Response> {
  let upstream: Response;
  try {
    upstream = await fetch(upstreamUrl, {
      method: request.method,
      headers: options.headers,
      cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": 86_400, "404": 60, "500-599": 0 } },
    });
  } catch (err) {
    return jsonError(
      new FlamingoError("UPSTREAM_UNAVAILABLE", `${options.upstreamName} could not be reached: ${String(err)}`),
      SANDBOX_RESOURCE_HEADERS,
    );
  }
  const headers = new Headers(SANDBOX_RESOURCE_HEADERS);
  headers.set("Content-Security-Policy", UPSTREAM_DOCUMENT_CSP);
  for (const name of FORWARDED_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (request.method === "HEAD") return new Response(null, { status: upstream.status, headers });
  const body = options.rewriteText && upstream.ok ? options.rewriteText(await upstream.text()) : upstream.body;
  return new Response(body, { status: upstream.status, headers });
}
