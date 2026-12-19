import { doNames, RESERVED_PAGES_COLLECTION, toFlamingoError } from "@flamingo/protocol";
import type { DatabaseSiteSummary, DatabaseSitesDependencies, DatabaseSitesMeta } from "./types.ts";

type SiteSummaryDeps = Pick<
  DatabaseSitesDependencies,
  "env" | "records" | "assetsStore" | "getMetaValue"
>;

export function computeSiteSummarySync(
  deps: Pick<SiteSummaryDeps, "records" | "assetsStore">,
): DatabaseSiteSummary {
  const pages = deps.records.whereSync("collection_path = ?", [RESERVED_PAGES_COLLECTION], { orderBy: "id ASC" });

  if (pages.length === 0) {
    return { hasSite: false, siteRoute: null, siteUpdatedAt: null, siteRevision: null };
  }

  let hasRootHtml = false;
  const otherHtmlRoutes: string[] = [];
  let maxUpdatedAt: string | null = null;
  const fingerprintParts: string[] = [];

  for (const page of pages) {
    if (!maxUpdatedAt || page.updatedAt > maxUpdatedAt) {
      maxUpdatedAt = page.updatedAt;
    }
    fingerprintParts.push(`${page.id}@${page.version}:${page.updatedAt}`);
    const data = page.data;

    const assetObj = data.asset as { $asset?: string } | undefined;
    let assetMimeType: string | null = null;
    if (assetObj && typeof assetObj.$asset === "string") {
      assetMimeType = deps.assetsStore.getAssetMimeTypeSync(assetObj.$asset);
      if (assetMimeType === null) continue;
    }

    const contentType =
      typeof data.contentType === "string" ? data.contentType : (assetMimeType ?? "text/html; charset=utf-8");
    if (!contentType.toLowerCase().includes("text/html")) continue;

    const rawRoute = typeof data.route === "string" ? data.route.trim() : "";
    if (rawRoute === "/" || rawRoute === "/index.html" || data.spaFallback === true) {
      hasRootHtml = true;
    } else if (rawRoute.startsWith("/")) {
      otherHtmlRoutes.push(rawRoute);
    }
  }

  if (!hasRootHtml && otherHtmlRoutes.length === 0) {
    return { hasSite: false, siteRoute: null, siteUpdatedAt: null, siteRevision: null };
  }

  otherHtmlRoutes.sort();
  const siteRoute = hasRootHtml ? "/" : otherHtmlRoutes[0]!;
  const siteRevision = fnv1aHex(fingerprintParts.join("|"));
  return {
    hasSite: true,
    siteRoute,
    siteUpdatedAt: maxUpdatedAt,
    siteRevision,
  };
}

/**
 * What the organization keeps about this database's hosted site (its database list, the
 * console's site link and preview). It holds nothing derived from its pages' content (which the
 * database's key protects): its entry route only when that is `/`, otherwise none (`null`; the
 * console opens the site at `/`, and the preview asks for the route with {@link siteEntryRoute}).
 * The revision is a fingerprint of page ids, versions and update times, which stay readable anyway.
 */
export function siteSummaryForOrgSync(
  deps: Pick<SiteSummaryDeps, "records" | "assetsStore">,
): DatabaseSiteSummary {
  const summary = computeSiteSummarySync(deps);
  return summary.siteRoute === "/" ? summary : { ...summary, siteRoute: null };
}

/** The site summary for the organization (see {@link siteSummaryForOrgSync}). */
export async function getSiteSummary(
  deps: Pick<SiteSummaryDeps, "records" | "assetsStore" | "getMetaValue">,
): Promise<DatabaseSiteSummary> {
  if (!deps.getMetaValue("database_id")) {
    return { hasSite: false, siteRoute: null, siteUpdatedAt: null, siteRevision: null };
  }
  return siteSummaryForOrgSync(deps);
}

/** The route the site opens at (for the Worker rendering its preview; never stored outside this database). */
export async function siteEntryRoute(
  deps: Pick<SiteSummaryDeps, "records" | "assetsStore" | "getMetaValue">,
): Promise<string | null> {
  if (!deps.getMetaValue("database_id")) return null;
  return computeSiteSummarySync(deps).siteRoute;
}

export async function syncSiteSummaryToOrg(
  deps: Pick<SiteSummaryDeps, "env" | "records" | "assetsStore">,
  meta: Pick<DatabaseSitesMeta, "orgId" | "databaseId">,
): Promise<void> {
  const summary = siteSummaryForOrgSync(deps);
  try {
    await deps.env.ORG_DO.getByName(doNames.org(meta.orgId)).setDatabaseSiteInfo({
      databaseId: meta.databaseId,
      hasSite: summary.hasSite,
      siteRoute: summary.siteRoute,
      siteUpdatedAt: summary.siteUpdatedAt,
      siteRevision: summary.siteRevision,
    });
  } catch (err) {
    if (toFlamingoError(err).code !== "NOT_FOUND") {
      throw err;
    }
  }
}

/** Deterministic 64-bit FNV-1a hex fingerprint for synchronous site-revision tracking. */
function fnv1aHex(input: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < input.length; i++) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}
