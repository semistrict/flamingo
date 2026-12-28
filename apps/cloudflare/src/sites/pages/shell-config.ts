import type { AuthContext } from "@flamingo/protocol";
import { isDatabaseOwner } from "@flamingo/core";
import type { ResolvedSitePage } from "../../dos/database-do.ts";
import type { ResolvedSiteTarget } from "../routing.ts";
import { resolveClientCacheVersion, type ShellConfig } from "../shell-config.ts";
import { shellCachePartition } from "../viewer.ts";

/** What every shell around a site's page is told, whichever window it is shown in. */
export function shellConfigFor(input: {
  /** The origin the shell itself is served from. */
  origin: string;
  site: ResolvedSiteTarget;
  page: ResolvedSitePage;
  auth: AuthContext;
  viewerName: string | null;
  sandboxBase: string;
  chrome: boolean;
  env?: { CLIENT_CACHE_VERSION?: string };
}): ShellConfig {
  const { origin, site, page, auth } = input;
  const apiBase = `/v1/orgs/${encodeURIComponent(site.orgId)}/sites/${encodeURIComponent(site.databaseId)}`;
  const cachePartition = shellCachePartition(auth);
  return {
    orgId: site.orgId,
    databaseId: site.databaseId,
    databaseName: page.databaseName,
    viewer: { uid: auth.uid!, name: input.viewerName, principalType: auth.principalType },
    viewerIsOwner: page.viewerIsOwner ?? isDatabaseOwner(auth),
    chrome: input.chrome,
    ...(cachePartition ? { cachePartition } : {}),
    cacheVersion: resolveClientCacheVersion(input.env),
    siteBase: site.siteBase,
    sandboxBase: input.sandboxBase,
    apiBase,
    realtimeUrl: `${origin.replace(/^http/, "ws")}${apiBase}/realtime`,
  };
}
