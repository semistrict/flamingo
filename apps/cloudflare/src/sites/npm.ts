import { FlamingoError } from "@flamingo/protocol";
import { jsonError } from "../http.ts";
import { SANDBOX_RESOURCE_HEADERS } from "./security.ts";

/**
 * `/npm/<package>@<version>/<file>`: npm packages for sandboxed pages, which cannot reach other
 * hosts. Proxies the jsDelivr npm CDN, whose URLs use the same `/npm/...` layout, so its ES
 * module builds (`/npm/<pkg>@<version>/+esm`) and their root-relative imports of other
 * packages resolve through this proxy unchanged.
 */
export const NPM_UPSTREAM = "https://cdn.jsdelivr.net";

const NPM_PATH_RE = /^\/npm\/(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(@[\w.^~<>=*|+-]+)?(\/[\w@.+~-][\w@./+~-]*)?$/i;
const FORWARDED_HEADERS = ["content-type", "cache-control", "etag", "last-modified"];

export async function handleNpmRequest(request: Request, url: URL): Promise<Response | null> {
  if (!url.pathname.startsWith("/npm/")) return null;
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  if (!NPM_PATH_RE.test(url.pathname) || url.pathname.includes("..")) {
    return jsonError(
      new FlamingoError("INVALID_QUERY", `'${url.pathname}' is not an npm package path.`, {
        hint: "Use /npm/<package>@<version>/+esm for an ES module build, or /npm/<package>@<version>/<file>.",
      }),
      SANDBOX_RESOURCE_HEADERS,
    );
  }

  let upstream: Response;
  try {
    upstream = await fetch(`${NPM_UPSTREAM}${url.pathname}`, {
      method: request.method,
      cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": 86_400, "404": 60, "500-599": 0 } },
    });
  } catch (err) {
    return jsonError(
      new FlamingoError("UPSTREAM_UNAVAILABLE", `The npm CDN could not be reached: ${String(err)}`),
      SANDBOX_RESOURCE_HEADERS,
    );
  }
  const headers = new Headers(SANDBOX_RESOURCE_HEADERS);
  // Packages can contain documents (HTML, SVG): opened directly they must not run as Flamingo.
  headers.set("Content-Security-Policy", "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'");
  for (const name of FORWARDED_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  return new Response(request.method === "HEAD" ? null : upstream.body, { status: upstream.status, headers });
}
