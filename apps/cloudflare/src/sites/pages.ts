import type { BrowserSession } from "../bouncer.ts";
import type { Env } from "../env.ts";
import { bearerTokenFrom, isSameOriginRequest, jsonError } from "../http.ts";
import { ServerTiming } from "../lib/server-timing.ts";
import { resolvePrimaryOrigin } from "../lib/site-url.ts";
import { getSignInProvider, readSignInSession, SignInSessionError } from "../sign-in/index.ts";
import { sitePreviewCookieFrom } from "./preview-token.ts";
import { isEmbedRequest, serveEmbedDocument } from "../embed/document.ts";
import { parseSiteRoute, resolveSlugSiteTarget, type ResolvedSiteTarget } from "./routing.ts";
import { serveSandbox } from "./pages/sandbox.ts";
import { serveShell } from "./pages/shell.ts";

export { injectSandboxBootstrap, renderShell } from "./pages/html.ts";
export { escapeHtml, jsonForScript } from "./pages/shared.ts";

/**
 * Only start speculative `readSignInSession` in parallel with slug route
 * resolution when the request is same-origin, has no Bearer token or site preview cookie, and
 * actually carries a session cookie for the active sign-in provider — so unauthenticated bots,
 * curl, and HEAD probes make zero extra provider calls and cross-site requests never touch cookie sessions.
 */
function shouldPreloadSession(request: Request, env: Env, url: URL): boolean {
  if (!isSameOriginRequest(request, url)) return false;
  if (bearerTokenFrom(request)) return false;
  if (!getSignInProvider(env).hasSessionCookie(request)) return false;
  try {
    if (sitePreviewCookieFrom(request)) return false;
  } catch {
    return false;
  }
  return true;
}

async function extractPreloadedCookies(preloadedSession: Promise<BrowserSession>): Promise<string[]> {
  try {
    return (await preloadedSession).setCookie;
  } catch (err) {
    return err instanceof SignInSessionError ? err.setCookie : [];
  }
}

/**
 * Git-deployed hosted sites:
 * - `https://<orgSlug>.<SITE_SUBDOMAIN_BASE>/<appSlug>/<route>`: clean org-subdomain shell.
 * - `/s/<orgSlug>/<appSlug>/<route>`: zero-config short-path shell (localhost & self-hosted).
 * - `/sites/<orgId>/<databaseId>/<route>`: permanent canonical immutable shell fallback.
 * - `/sandbox/<token>/<route>`: the site's own files, served with an opaque-origin sandbox CSP.
 * Any of the first three with `?flamingo_embed=1` is the page's frame inside another app.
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

  if (parsed.kind !== "sandbox" && isEmbedRequest(url)) return serveEmbedDocument(request, url, parsed);

  const timing = new ServerTiming();
  let response: Response;
  if (parsed.kind === "sandbox") {
    response = await serveSandbox(request, env, parsed.token, parsed.route, url.search, timing, ctx);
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
    const preloadedSession: Promise<BrowserSession> | undefined = shouldPreloadSession(request, env, url)
      ? timing.measure("session", () => readSignInSession(request, env, { refresh: "if-expired" }))
      : undefined;
    // Prevent unhandled rejection if route resolution completes or throws after a session error.
    preloadedSession?.catch(() => {});

    let target: ResolvedSiteTarget | null;
    try {
      target = await timing.measure("route", () =>
        resolveSlugSiteTarget(env, parsed, primaryOrigin, { ctx }),
      );
    } catch (err) {
      if (preloadedSession) {
        const cookies = await extractPreloadedCookies(preloadedSession);
        if (cookies.length > 0) {
          const errHeaders = new Headers({ "Cache-Control": "no-store" });
          for (const cookie of cookies) errHeaders.append("Set-Cookie", cookie);
          const errResponse = jsonError(err, errHeaders);
          timing.mark("total");
          errResponse.headers.set("Server-Timing", timing.header());
          return errResponse;
        }
      }
      throw err;
    }

    if (!target) {
      const notFoundHeaders = new Headers({
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
      if (preloadedSession) {
        const cookies = await timing.measure("viewer", () => extractPreloadedCookies(preloadedSession));
        for (const cookie of cookies) notFoundHeaders.append("Set-Cookie", cookie);
      }
      response = new Response("Site not found", {
        status: 404,
        headers: notFoundHeaders,
      });
    } else {
      response = await serveShell(request, env, url, target, timing, ctx, { preloadedSession });
    }
  }
  timing.mark("total");
  response.headers.set("Server-Timing", timing.header());
  return response;
}
