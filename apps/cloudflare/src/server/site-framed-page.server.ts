import { setResponseHeader } from "@tanstack/react-start/server";
import type { Env } from "@/env.ts";
import { normalizeSubdomainBase } from "@/lib/site-url.ts";

/**
 * Headers of a page that a live site's shell shows in its own dialog: never cached, and framed only by Flamingo's own
 * pages, on this origin or an organization's subdomain. A site's page cannot frame it: its origin is opaque.
 */
export function siteFramedPageHeaders(env: Pick<Env, "SITE_SUBDOMAIN_BASE">): void {
  const subdomainBase = normalizeSubdomainBase(env.SITE_SUBDOMAIN_BASE);
  setResponseHeader("Cache-Control", "no-store");
  setResponseHeader(
    "Content-Security-Policy",
    ["frame-ancestors 'self'", ...(subdomainBase ? [`https://*.${subdomainBase}`] : [])].join(" "),
  );
}
