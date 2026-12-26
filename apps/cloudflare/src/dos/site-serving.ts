import { isDatabaseOwner, normalizeSiteRoute, SITE_PAGE_CONTENT_TYPE, siteContentType } from "@flamingo/core";
import {
  FlamingoError,
  hasScope,
  SiteBuildSettingsSchema,
  type AuthContext,
  type SiteThemeMode,
  type StoredObjectRef,
  type UsageMetric,
} from "@flamingo/protocol";
import { answerSiteRoute, type ServedFiles, type SiteFileEntry, type SiteServingSettings } from "../site-files/answer.ts";
import type { SiteVersion } from "../site-files/manifest.ts";
import type { LiveSite } from "./site-deploys.ts";

/**
 * What a site's Durable Object knows of the pages it serves, whether a build or a Git branch holds
 * them: who may open them, and what the shell around them needs. The files themselves are served by
 * the Worker, from the version's manifest.
 */

/** A page as the shell around it is told of it. */
export interface ResolvedSitePage {
  pageId: string;
  route: string;
  title?: string;
  /** When matched via a declarative redirect rule, the target route (e.g. `"/new-path"`) to 308 redirect to. */
  redirectTo?: string;
  databaseName: string;
  contentType: string;
  /** Whether the resolved viewer holds database owner privileges (respecting role simulation). */
  viewerIsOwner?: boolean;
  hideChrome?: boolean;
  comments?: boolean;
  presence?: boolean;
  themeMode?: SiteThemeMode;
  /** The version of the site it was found in, whose files the page is served from. */
  version?: SiteVersion;
  /** The file of an HTML page, which has its title. */
  object?: StoredObjectRef;
}

export interface DatabaseSiteSummary {
  hasSite: boolean;
  siteRoute: string | null;
  siteUpdatedAt: string | null;
  siteRevision: string | null;
}

/** The files of a version of the site. */
export interface SiteIndex extends ServedFiles {
  /** The object that holds a content; `null` when the content is gone. */
  object(contentId: string): Promise<StoredObjectRef | null>;
}

/** What visitors get now. */
export interface ServedSite {
  live: LiveSite;
  index: SiteIndex;
}

export interface SiteServingDeps {
  assertOrg(auth: AuthContext): { orgId: string; databaseId: string; name: string };
  hydrateAuth(auth: AuthContext): AuthContext;
  ensureQuota(meta: { orgId: string; databaseId: string }, neededOps: number): Promise<void>;
  chargeUsageSync(auth: AuthContext, metric: UsageMetric, units: number, deductFromOpLease?: boolean): number;
}

const MAX_LISTED_PAGES = 100;
const NO_SITE: DatabaseSiteSummary = { hasSite: false, siteRoute: null, siteUpdatedAt: null, siteRevision: null };

/** `raw` as `site` in `flamingo.jsonc`, or in what an old CLI deployed, has it: settings that make no sense are left out. */
export function readSiteSettings(raw: Record<string, unknown>): SiteServingSettings {
  const { redirects: _, ...schemas } = SiteBuildSettingsSchema.shape;
  const settings: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries(schemas)) {
    const parsed = schema.safeParse(raw[name]);
    if (parsed.success && parsed.data !== undefined) settings[name] = parsed.data;
  }
  const redirects = readRedirects(raw.redirects);
  return { ...settings, ...(redirects ? { redirects } : {}) };
}

function readRedirects(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const pairs: unknown[][] = Array.isArray(raw) ? raw.map((item) => [item?.from, item?.to]) : Object.entries(raw);
  const redirects: Record<string, string> = {};
  for (const [rawFrom, rawTo] of pairs) {
    const from = typeof rawFrom === "string" ? normalizeSiteRoute(rawFrom) : null;
    const to = typeof rawTo === "string" ? normalizeSiteRoute(rawTo) : null;
    if (from && to && from !== to) redirects[from] = to;
  }
  return Object.keys(redirects).length > 0 ? redirects : undefined;
}

/** The files of an index, from their paths within the site, which have no leading slash. */
export function siteFileEntries(
  files: Iterable<{ path: string; contentId: string }>,
  site: { app: boolean },
): Map<string, SiteFileEntry> {
  return new Map(
    Array.from(files, ({ path, contentId }) => [`/${path}`, { contentId, contentType: siteContentType(`/${path}`, site) }]),
  );
}

export function summarizeSite(site: ServedSite | null): DatabaseSiteSummary {
  if (!site) return NO_SITE;
  const { live, index } = site;
  const siteRoute =
    index.settings.app || index.files.has("/index.html")
      ? "/"
      : [...index.files]
          .filter(([, { contentType }]) => contentType === SITE_PAGE_CONTENT_TYPE)
          .map(([route]) => route)
          .sort()[0];
  if (siteRoute === undefined) return NO_SITE;
  return { hasSite: true, siteRoute, siteUpdatedAt: live.since, siteRevision: live.id };
}

/** Routes of the site's files, and of an app's page, which has none. */
export function listSitePages(index: SiteIndex | null): Array<{ route: string; contentType: string }> {
  if (!index) return [];
  const pages = [...index.files].map(([route, { contentType }]) => ({ route, contentType }));
  if (index.settings.app) pages.push({ route: "/", contentType: SITE_PAGE_CONTENT_TYPE });
  return pages.sort((a, b) => a.route.localeCompare(b.route)).slice(0, MAX_LISTED_PAGES);
}

export async function resolveSitePage(
  deps: SiteServingDeps,
  loadSite: () => Promise<ServedSite | null>,
  auth: AuthContext,
  rawRoute: string,
): Promise<ResolvedSitePage | null> {
  const meta = deps.assertOrg(auth);
  if (!hasScope(auth, "data:read")) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "This credential lacks the 'data:read' scope to access this site.", {
      details: { requiredScope: "data:read" },
    });
  }
  const hydrated = deps.hydrateAuth(auth);
  const [site] = await Promise.all([loadSite(), deps.ensureQuota(meta, 1)]);
  deps.chargeUsageSync(hydrated, "op.read", 1);
  if (!site) return null;

  const { live, index } = site;
  const answer = answerSiteRoute(index, rawRoute);
  if (!answer) return null;
  if (answer.kind === "redirect") {
    return {
      pageId: answer.from,
      route: answer.to,
      redirectTo: answer.to,
      databaseName: meta.name,
      contentType: siteContentType(answer.to, { app: false }),
    };
  }

  const { settings } = index;
  const themeMode = settings.theme === "inherit" ? undefined : settings.theme;
  const served = {
    databaseName: meta.name,
    version: { kind: live.kind, id: live.id },
    viewerIsOwner: isDatabaseOwner(hydrated),
    ...(settings.hideChrome === true ? { hideChrome: true } : {}),
    ...(settings.comments === false ? { comments: false } : {}),
    ...(settings.presence === false ? { presence: false } : {}),
    ...(themeMode ? { themeMode } : {}),
  };
  if (answer.kind === "app") return { ...served, pageId: "/", route: "/", contentType: SITE_PAGE_CONTENT_TYPE };

  const { route, file } = answer;
  const object = file.contentType === SITE_PAGE_CONTENT_TYPE ? await index.object(file.contentId) : null;
  return {
    ...served,
    pageId: route,
    route: route === "/index.html" ? "/" : route,
    contentType: file.contentType,
    ...(object ? { object } : {}),
  };
}
