import { invalidUpstreamPath, proxyUpstreamResource } from "./upstream.ts";

/**
 * `/npm/<package>@<version>/<file>`: npm packages for sandboxed pages, which cannot reach other
 * hosts. Proxies the jsDelivr npm CDN, whose URLs use the same `/npm/...` layout, so its ES
 * module builds (`/npm/<pkg>@<version>/+esm`) and their root-relative imports of other
 * packages resolve through this proxy unchanged.
 */
export const NPM_UPSTREAM = "https://cdn.jsdelivr.net";

const NPM_PATH_RE = /^\/npm\/(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(@[\w.^~<>=*|+-]+)?(\/[\w@.+~-][\w@./+~-]*)?$/i;

export async function handleNpmRequest(request: Request, url: URL): Promise<Response | null> {
  if (!url.pathname.startsWith("/npm/")) return null;
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  if (!NPM_PATH_RE.test(url.pathname) || url.pathname.includes("..")) {
    return invalidUpstreamPath(
      `'${url.pathname}' is not an npm package path.`,
      "Use /npm/<package>@<version>/+esm for an ES module build, or /npm/<package>@<version>/<file>.",
    );
  }
  return proxyUpstreamResource(request, `${NPM_UPSTREAM}${url.pathname}`, { upstreamName: "The npm CDN" });
}
