import {
  doNames,
  FlamingoError,
  type AuditSource,
  type AuthContext,
  type SiteMeta,
} from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { assertDatabaseGrant } from "../auth.ts";
import { formatSiteUrl, normalizeSubdomainBase, resolveDatabaseSiteUrl } from "../lib/site-url.ts";

export function createBackendContext(
  env: Env,
  origin: string,
  source: AuditSource,
  thread?: string | null,
) {
  const orgStub = (auth: AuthContext) =>
    env.ORG_DO.getByName(doNames.org(auth.orgId));

  const memberStub = (auth: AuthContext, userId?: string) => {
    const uid = userId ?? auth.uid;
    if (!uid) {
      throw new FlamingoError("UNAUTHENTICATED", "A signed-in user identity is required to access workspace state and inbox.");
    }
    return env.MEMBER_DO.getByName(doNames.member(auth.orgId, uid));
  };

  const dbStub = (auth: AuthContext, siteId: string) => {
    // MCP authenticates once per request, without a site: check the grant per call.
    assertDatabaseGrant(auth, siteId);
    return env.DATABASE_DO.getByName(doNames.site(auth.orgId, siteId));
  };

  const siteSubdomainBase = normalizeSubdomainBase(env.SITE_SUBDOMAIN_BASE);

  const withSiteUrl = <T extends SiteMeta>(site: T, orgSlug: string | null, force = false): T => ({
    ...site,
    siteUrl: resolveDatabaseSiteUrl({
      origin,
      subdomainBase: siteSubdomainBase,
      orgId: site.orgId,
      orgSlug,
      databaseId: site.id,
      databaseSlug: site.slug,
      siteRoute: site.siteRoute,
      hasSite: Boolean(site.hasSite) || force,
    }),
  });

  const fetchDatabaseSlugContext = (auth: AuthContext, databaseId: string) =>
    orgStub(auth)
      .getDatabaseSlugContext(databaseId)
      .catch(() => ({ orgSlug: null, databaseSlug: null, template: null }));

  const formatDatabasePageUrl = (
    auth: AuthContext,
    databaseId: string,
    slugCtx: { orgSlug: string | null; databaseSlug: string | null },
    route: string,
  ): string =>
    formatSiteUrl(env, {
      origin,
      orgId: auth.orgId,
      orgSlug: slugCtx.orgSlug,
      databaseId,
      dbSlug: slugCtx.databaseSlug,
      route: route === "/index.html" ? "/" : route,
    });

  return {
    env,
    origin,
    source,
    thread,
    siteSubdomainBase,
    orgStub,
    memberStub,
    dbStub,
    withSiteUrl,
    fetchDatabaseSlugContext,
    formatDatabasePageUrl,
  };
}

export type BackendContext = ReturnType<typeof createBackendContext>;
