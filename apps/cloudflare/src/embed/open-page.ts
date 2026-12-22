import { FlamingoError } from "@flamingo/protocol";
import type { ResolvedSitePage } from "../dos/database-do.ts";
import type { Env } from "../env.ts";
import { resolvePrimaryOrigin } from "../lib/site-url.ts";
import { databaseStub } from "../sites/pages/shared.ts";
import { shellConfigFor } from "../sites/pages/shell-config.ts";
import { parseSiteRoute, resolveSlugSiteTarget, type ResolvedSiteTarget } from "../sites/routing.ts";
import { mintSandboxToken } from "../sites/sandbox-token.ts";
import { resolveViewerName } from "../sites/viewer.ts";
import { resolveEmbedAuth } from "./grants.ts";
import type { OpenedEmbed } from "./wire.ts";

/** A page may redirect to its current address, which may have moved again. */
const MAX_REDIRECTS = 5;

/** The site a URL on this origin names, whether or not it exists; `null` when none does. */
async function siteAt(env: Env, rawUrl: unknown, origin: string): Promise<ResolvedSiteTarget | null> {
  if (typeof rawUrl !== "string" || !URL.canParse(rawUrl)) return null;
  const url = new URL(rawUrl);
  const parsed = url.origin === origin ? parseSiteRoute(url, env.SITE_SUBDOMAIN_BASE) : null;
  if (!parsed || parsed.kind === "sandbox") return null;
  if (parsed.kind !== "canonical") return resolveSlugSiteTarget(env, parsed, resolvePrimaryOrigin(env, url));
  return {
    orgId: parsed.orgId,
    databaseId: parsed.databaseId,
    route: parsed.route,
    siteBase: parsed.siteBase,
    isSubdomain: false,
  };
}

function noSuchPage(): FlamingoError {
  return new FlamingoError("NOT_FOUND", "There is no page at this address.");
}

export async function openEmbeddedPage(
  env: Env,
  input: { url: unknown; credential: string; origin: string },
): Promise<OpenedEmbed> {
  const site = await siteAt(env, input.url, input.origin);
  if (!site) throw noSuchPage();
  const auth = await resolveEmbedAuth(env, input.credential, site);
  const [{ page, route }, viewerName] = await Promise.all([resolvePage(env, site, auth), resolveViewerName(env, auth)]);
  // The page's files outlast the grant they were opened with, as its next grants do not reload it.
  const filesFor = { ...auth, expiresAt: null };
  const sandboxBase = `/sandbox/${await mintSandboxToken(env, filesFor, site.databaseId, { hideChrome: true, embed: true })}`;
  return {
    config: shellConfigFor({ origin: input.origin, site, page, auth, viewerName, sandboxBase, chrome: false }),
    title: page.title ?? null,
    route,
    sandboxUrl: `${sandboxBase}/${route}`,
  };
}

async function resolvePage(
  env: Env,
  site: ResolvedSiteTarget,
  auth: Awaited<ReturnType<typeof resolveEmbedAuth>>,
): Promise<{ page: ResolvedSitePage; route: string }> {
  const db = databaseStub(env, site.orgId, site.databaseId);
  let route = site.route;
  for (let i = 0; i < MAX_REDIRECTS; i++) {
    const page = (await db.resolveSitePage(auth, route)) as ResolvedSitePage | null;
    if (!page) break;
    if (!page.redirectTo) return { page, route };
    route = page.redirectTo.replace(/^\/+/, "");
  }
  throw noSuchPage();
}
