import { doNames, type AuthContext } from "@flamingo/protocol";
import type { ResolvedSitePage } from "../../dos/database-do.ts";
import type { Env } from "../../env.ts";
import { databaseStub } from "./shared.ts";

/**
 * Predict whether a hosted site route is likely to resolve to an HTML page (so shell metadata
 * can overlap with `DatabaseDO.resolveSitePage`) vs a non-HTML asset extension (`.js`, `.css`,
 * images, fonts, JSON, etc., where org theme must never be fetched eagerly).
 */
export function isLikelyHtmlSiteRoute(route: string): boolean {
  const clean = (route.split(/[?#]/, 1)[0] ?? "").trim();
  if (!clean || clean === "/" || clean.endsWith("/")) return true;
  const lastSegment = clean.slice(clean.lastIndexOf("/") + 1);
  const dotIndex = lastSegment.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === lastSegment.length - 1) return true;
  const ext = lastSegment.slice(dotIndex + 1).toLowerCase();
  return ext === "html" || ext === "htm";
}

/**
 * The file a site serves at `route`: the deployed one, or in the local emulator the one in the
 * project directory (or, with a frontend dev server in front, whatever that one answers).
 */
export async function resolveServedPage(
  env: Env,
  auth: AuthContext,
  site: { orgId: string; databaseId: string },
  route: string,
): Promise<ResolvedSitePage | null> {
  const { orgId, databaseId } = site;
  const local = await env.EMULATOR?.resolveLocalSitePage?.({
    orgId,
    siteId: databaseId,
    route,
    viewerIsOwner: Boolean(auth.siteRoles?.includes("owner") || auth.member?.roles.includes("admin")),
  });
  if (local) return local;
  const deployed = await databaseStub(env, orgId, databaseId).resolveSitePage(auth, route);
  if (deployed || !env.EMULATOR?.upstreamConfigured || !isLikelyHtmlSiteRoute(route)) return deployed;
  const meta = await env.ORG_DO.getByName(doNames.org(orgId))
    .getDatabaseMeta(databaseId)
    .catch(() => null);
  return {
    pageId: "upstream-dev",
    route: route || "/",
    contentType: "text/html; charset=utf-8",
    body: "",
    cacheControl: "private, no-store",
    etag: '"upstream-dev"',
    hideChrome: false,
    comments: true,
    themeMode: "inherit",
    databaseName: meta?.name ?? "Local App",
  };
}
