import {
  RESERVED_PAGES_COLLECTION,
  type AuthContext,
  type PageThemeMode,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { isDatabaseOwner, sha256Hex } from "@flamingo/core";
import { contentCacheControl } from "../../content-cache.ts";
import { isRootRoute, normalizePageRoute } from "../database-page-slugs.ts";
import type { DatabaseSitesDependencies, ResolvedSitePage } from "./types.ts";

type SiteServingDeps = Pick<
  DatabaseSitesDependencies,
  | "records"
  | "assetsStore"
  | "pageSlugs"
  | "rulesStore"
  | "assertOrg"
  | "hydrateAuth"
  | "hydrateLiveParticipants"
  | "getRecordSync"
  | "ensureQuota"
  | "chargeUsageSync"
>;

export async function resolveSitePage(
  deps: SiteServingDeps,
  auth: AuthContext,
  rawRoute: string,
): Promise<ResolvedSitePage | null> {
  const meta = deps.assertOrg(auth);
  const hydrated = deps.hydrateAuth(auth);
  await deps.ensureQuota(meta, 1);

  const cleanRoute = normalizePageRoute(rawRoute);
  const candidates = cleanRoute === "/" ? ["/", "/index.html"] : [cleanRoute, `${cleanRoute}/index.html`];

  const pages = deps.records.whereSync("collection_path = ?", [RESERVED_PAGES_COLLECTION]);

  let matched: RecordEnvelope | null = null;
  for (const targetRoute of candidates) {
    matched =
      pages.find(
        (page) => typeof page.data.route === "string" && normalizePageRoute(page.data.route) === targetRoute,
      ) ?? null;
    if (matched) break;
  }

  // Check permanent prior-link aliases before SPA fallback; enforce Security Rules on the target
  // page before disclosing its current canonical route so private pages are never leaked.
  if (!matched && !isRootRoute(cleanRoute)) {
    let aliasPageId: string | null = null;
    for (const candidate of candidates) {
      aliasPageId = deps.pageSlugs.resolveAliasSync(candidate);
      if (aliasPageId) break;
    }
    if (aliasPageId) {
      const aliasTarget = pages.find((page) => page.id === aliasPageId) ?? null;
      if (aliasTarget) {
        const targetRec = deps.hydrateLiveParticipants(aliasTarget);
        const targetData = targetRec.data;
        const targetRoute =
          typeof targetData.route === "string" && targetData.route.trim()
            ? normalizePageRoute(targetData.route)
            : "/";
        if (candidates.includes(targetRoute)) {
          matched = aliasTarget;
        } else {
          deps.chargeUsageSync(hydrated, "op.read", 1);
          const rules = deps.rulesStore.rules();
          rules.assertAllowed({ method: "get", path: targetRec.path, auth: hydrated, resource: targetRec });
          const title =
            typeof targetData.title === "string" && targetData.title.trim() ? targetData.title.trim() : undefined;
          const assetObj = targetData.asset as { $asset?: string } | undefined;
          const assetMimeType =
            assetObj && typeof assetObj.$asset === "string"
              ? deps.assetsStore.getAssetMimeTypeSync(assetObj.$asset)
              : null;
          const contentType =
            typeof targetData.contentType === "string"
              ? targetData.contentType
              : (assetMimeType ?? inferContentType(targetRoute));
          return {
            pageId: targetRec.id,
            route: targetRoute,
            ...(title ? { title } : {}),
            redirectTo: targetRoute,
            databaseName: meta.name,
            contentType,
            cacheControl: "no-store",
            etag: "",
          };
        }
      }
    }
  }

  // SPA fallback if any page sets `spaFallback: true`
  matched ??= pages.find((page) => page.data.spaFallback === true) ?? null;
  const matchedRec = matched ? deps.hydrateLiveParticipants(matched) : null;

  deps.chargeUsageSync(hydrated, "op.read", 1);
  if (!matchedRec) return null;

  const rules = deps.rulesStore.rules();
  rules.assertAllowed({ method: "get", path: matchedRec.path, auth: hydrated, resource: matchedRec });

  const data = matchedRec.data;
  const route = typeof data.route === "string" ? data.route : cleanRoute;
  const title = typeof data.title === "string" && data.title.trim() ? data.title.trim() : undefined;
  // A page that does not say how it may be cached is not stored.
  const cacheControl = contentCacheControl(
    typeof data.cacheControl === "string" && data.cacheControl.trim() ? data.cacheControl : "no-store",
  );
  // From everything the response is made of (a page backed by a file names it, and a file's
  // bytes never change): a version number would not do, since a rollback can reuse one.
  const etag = `"p-${(await sha256Hex(JSON.stringify(data))).slice(0, 32)}"`;

  const hideChrome = data.hideChrome === true;
  const commentsDisabled = data.comments === false;
  const presenceDisabled = data.presence === false;
  const themeMode: PageThemeMode | undefined =
    data.theme === "none" || data.theme === "flamingo" ? data.theme : undefined;
  const viewerIsOwner = isDatabaseOwner(hydrated);

  // Serve R2-backed $asset if present
  const assetObj = data.asset as { $asset?: string } | undefined;
  if (assetObj && typeof assetObj.$asset === "string") {
    const resolved = await deps.assetsStore.resolveAssetForPage(assetObj.$asset);
    if (!resolved) return null;
    return {
      pageId: matchedRec.id,
      route,
      ...(title ? { title } : {}),
      databaseName: meta.name,
      contentType: typeof data.contentType === "string" ? data.contentType : resolved.mimeType,
      cacheControl,
      etag,
      viewerIsOwner,
      ...(hideChrome ? { hideChrome: true } : {}),
      ...(commentsDisabled ? { comments: false } : {}),
      ...(presenceDisabled ? { presence: false } : {}),
      ...(themeMode ? { themeMode } : {}),
      object: resolved.object,
    };
  }

  return {
    pageId: matchedRec.id,
    route,
    ...(title ? { title } : {}),
    databaseName: meta.name,
    contentType: typeof data.contentType === "string" ? data.contentType : inferContentType(route),
    cacheControl,
    etag,
    viewerIsOwner,
    ...(hideChrome ? { hideChrome: true } : {}),
    ...(commentsDisabled ? { comments: false } : {}),
    ...(presenceDisabled ? { presence: false } : {}),
    ...(themeMode ? { themeMode } : {}),
    body: typeof data.body === "string" ? data.body : "",
  };
}

/**
 * List prior-link redirect aliases (`_page_slug_aliases`) grouped by page ID, filtered to pages
 * the caller is allowed to `get` under Security Rules (never leaks aliases of private pages).
 */
export async function listPageSlugAliases(
  deps: Pick<SiteServingDeps, "pageSlugs" | "rulesStore" | "assertOrg" | "hydrateAuth" | "getRecordSync">,
  auth: AuthContext,
  pageId?: string,
): Promise<Record<string, string[]>> {
  deps.assertOrg(auth);
  const hydrated = deps.hydrateAuth(auth);
  const rules = deps.rulesStore.rules();
  const raw: Record<string, string[]> = pageId
    ? { [pageId]: deps.pageSlugs.listAliasesForPageSync(pageId) }
    : deps.pageSlugs.listAllAliasesSync();

  const filtered: Record<string, string[]> = {};
  for (const [id, aliases] of Object.entries(raw)) {
    if (aliases.length === 0) continue;
    const docPath = `${RESERVED_PAGES_COLLECTION}/${id}`;
    const rec = deps.getRecordSync(docPath);
    if (!rec) continue;
    try {
      rules.assertAllowed({ method: "get", path: docPath, auth: hydrated, resource: rec });
      filtered[id] = aliases;
    } catch {
      // Omit aliases for pages this caller is not allowed to read.
    }
  }
  return filtered;
}

function inferContentType(route: string): string {
  const lower = route.toLowerCase();
  if (lower.endsWith(".html") || lower === "/") return "text/html; charset=utf-8";
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "application/javascript; charset=utf-8";
  if (lower.endsWith(".css")) return "text/css; charset=utf-8";
  if (lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".txt") || lower.endsWith(".md")) return "text/plain; charset=utf-8";
  return "application/octet-stream";
}
