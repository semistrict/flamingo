import type { Env } from "./env.ts";
import { parseSubdomainHost, resolvePrimaryOrigin } from "./lib/site-url.ts";

/** Exact TanStack Start SSR routes served on the apex origin. */
export function isAllowedSsrPath(pathname: string): boolean {
  return (
    pathname === "/" ||
    pathname === "/console" ||
    pathname.startsWith("/console/") ||
    pathname === "/docs" ||
    pathname.startsWith("/docs/") ||
    pathname === "/oauth/authorize" ||
    pathname === "/device" ||
    pathname === "/privacy" ||
    pathname === "/_serverFn" ||
    pathname.startsWith("/_serverFn/")
  );
}

function edgeNotFound(): Response {
  return new Response("Not Found", {
    status: 404,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

/**
 * Edge SSR allowlist and org-subdomain Console redirect, run after `handleWorkerApiRequest`
 * and before spinning up TanStack Start SSR. Returns `null` when the request should proceed
 * to `startHandler.fetch(request)`.
 */
export function handleSsrGate(
  request: Request,
  env: Pick<Env, "PUBLIC_ORIGIN" | "SITE_SUBDOMAIN_BASE">,
): Response | null {
  const url = new URL(request.url);
  const { pathname } = url;
  const isConsolePath = pathname === "/console" || pathname.startsWith("/console/");

  // Never render Console on an org subdomain; bounce `/console` traffic back to the apex origin.
  if (parseSubdomainHost(url.hostname, env.SITE_SUBDOMAIN_BASE)) {
    if (isConsolePath) {
      const primaryOrigin = resolvePrimaryOrigin(env, url);
      return new Response(null, {
        status: 302,
        headers: {
          Location: `${primaryOrigin}${pathname}${url.search}`,
          "Cache-Control": "no-store",
        },
      });
    }
    return edgeNotFound();
  }

  if (!isAllowedSsrPath(pathname)) {
    return edgeNotFound();
  }

  return null;
}
