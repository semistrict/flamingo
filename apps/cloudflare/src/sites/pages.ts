import type { Env } from "../env.ts";
import { ServerTiming } from "../lib/server-timing.ts";
import { resolvePrimaryOrigin } from "../lib/site-url.ts";
import { parseSiteRoute, resolveSlugSiteTarget } from "./routing.ts";
import { serveSandbox } from "./pages/sandbox.ts";
import { serveShell } from "./pages/shell.ts";

export { injectSandboxBootstrap, renderShell } from "./pages/html.ts";
export { escapeHtml, jsonForScript } from "./pages/shared.ts";

/**
 * Hosted sites (`flamingo:pages`):
 * - `https://<orgSlug>.<SITE_SUBDOMAIN_BASE>/<appSlug>/<route>`: clean org-subdomain shell.
 * - `/s/<orgSlug>/<appSlug>/<route>`: zero-config short-path shell (localhost & self-hosted).
 * - `/sites/<orgId>/<databaseId>/<route>`: permanent canonical immutable shell fallback.
 * - `/sandbox/<token>/<route>`: the site's own files, served with an opaque-origin sandbox CSP.
 */

export async function handleSitePageRequest(
  request: Request,
  env: Env,
  url: URL,
  ctx?: ExecutionContext,
): Promise<Response | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const parsed = parseSiteRoute(url, env.SITE_SUBDOMAIN_BASE);
  if (!parsed) {
    if (url.pathname === "/s" || url.pathname.startsWith("/s/")) {
      return new Response("Site not found", {
        status: 404,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    return null;
  }

  const timing = new ServerTiming();
  let response: Response;
  if (parsed.kind === "sandbox") {
    response = await serveSandbox(request, env, parsed.token, parsed.route, url.search, timing);
  } else if (parsed.kind === "canonical") {
    response = await serveShell(
      request,
      env,
      url,
      {
        orgId: parsed.orgId,
        databaseId: parsed.databaseId,
        route: parsed.route,
        siteBase: parsed.siteBase,
        isSubdomain: false,
      },
      timing,
      ctx,
    );
  } else {
    const primaryOrigin = resolvePrimaryOrigin(env, url);
    const target = await timing.measure("route", () => resolveSlugSiteTarget(env, parsed, primaryOrigin));
    if (!target) {
      response = new Response("Site not found", {
        status: 404,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      });
    } else {
      response = await serveShell(request, env, url, target, timing, ctx);
    }
  }
  timing.mark("total");
  response.headers.set("Server-Timing", timing.header());
  return response;
}
