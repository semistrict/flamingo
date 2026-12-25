import { isDatabaseOwner, normalizeSiteRoute, SITE_PAGE_CONTENT_TYPE, siteContentType, siteRouteAnswers } from "@flamingo/core";
import {
  FlamingoError,
  hasScope,
  SiteBuildSettingsSchema,
  type AuthContext,
  type SiteAppDescriptor,
  type SiteBuildSettings,
  type SiteThemeMode,
  type StoredObjectRef,
  type UsageMetric,
} from "@flamingo/protocol";
import { contentCacheControl } from "../content-cache.ts";
import type { LocatedContent } from "./stored-contents.ts";

/** Answering requests for a site's pages from an index of its files, whether a build or a Git branch holds them. */

export interface ResolvedSitePage {
  pageId: string;
  route: string;
  title?: string;
  /** When matched via a declarative redirect rule, the target route (e.g. `"/new-path"`) to 308 redirect to. */
  redirectTo?: string;
  databaseName: string;
  contentType: string;
  /** Revalidated on every use, or not stored where the site asks (see `contentCacheControl`). */
  cacheControl: string;
  /** Changes whenever the file's content changes. */
  etag: string;
  /** Whether the resolved viewer holds database owner privileges (respecting role simulation). */
  viewerIsOwner?: boolean;
  hideChrome?: boolean;
  comments?: boolean;
  presence?: boolean;
  themeMode?: SiteThemeMode;
  /** The page is an app's: it has no file, and its HTML is written from this when it is served. */
  app?: SiteAppDescriptor;
  /** The body of a small file, as text. */
  body?: string;
  /** The body of a small file that is not text (e.g. PNG, ICO, WOFF2). */
  bodyBytes?: Uint8Array<ArrayBuffer>;
  /** A large file, streamed from object storage by the Worker without passing through the Durable Object. */
  object?: StoredObjectRef;
}

export interface DatabaseSiteSummary {
  hasSite: boolean;
  siteRoute: string | null;
  siteUpdatedAt: string | null;
  siteRevision: string | null;
}

export type SiteServingSettings = Omit<SiteBuildSettings, "redirects"> & { redirects?: Record<string, string> };

export interface SiteFileEntry {
  /** Names the file's content: another content has another name. */
  contentId: string;
  contentType: string;
}

/** The files a site serves, by route (`/assets/app.js`). */
export interface SiteIndex {
  /** Names this version of the site. */
  revision: string;
  updatedAt: string;
  files: ReadonlyMap<string, SiteFileEntry>;
  settings: SiteServingSettings;
  locate(contentId: string): Promise<LocatedContent | null>;
}

export interface SiteServingDeps {
  assertOrg(auth: AuthContext): { orgId: string; databaseId: string; name: string };
  hydrateAuth(auth: AuthContext): AuthContext;
  ensureQuota(meta: { orgId: string; databaseId: string }, neededOps: number): Promise<void>;
  chargeUsageSync(auth: AuthContext, metric: UsageMetric, units: number, deductFromOpLease?: boolean): number;
}

const MAX_LISTED_PAGES = 100;
const NO_SITE: DatabaseSiteSummary = { hasSite: false, siteRoute: null, siteUpdatedAt: null, siteRevision: null };

const textDecoder = new TextDecoder();

function isTextContentType(contentType: string): boolean {
  const mime = contentType.split(";", 1)[0]!.trim().toLowerCase();
  return (
    mime.startsWith("text/") ||
    mime === "application/javascript" ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "image/svg+xml"
  );
}

function extractHtmlTitle(html: string): string | undefined {
  const match = /<title[^>]*>([^<]{1,200})<\/title>/i.exec(html);
  const title = match?.[1]?.trim();
  return title || undefined;
}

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

export function summarizeSite(index: SiteIndex | null): DatabaseSiteSummary {
  if (!index) return NO_SITE;
  const siteRoute =
    index.settings.app || index.files.has("/index.html")
      ? "/"
      : [...index.files]
          .filter(([, { contentType }]) => contentType === SITE_PAGE_CONTENT_TYPE)
          .map(([route]) => route)
          .sort()[0];
  if (siteRoute === undefined) return NO_SITE;
  return { hasSite: true, siteRoute, siteUpdatedAt: index.updatedAt, siteRevision: index.revision };
}

/** Routes of the site's files, and of an app's page, which has none. */
export function listSitePages(index: SiteIndex | null): Array<{ route: string; contentType: string }> {
  if (!index) return [];
  const pages = [...index.files].map(([route, { contentType }]) => ({ route, contentType }));
  if (index.settings.app) pages.push({ route: "/", contentType: SITE_PAGE_CONTENT_TYPE });
  return pages.sort((a, b) => a.route.localeCompare(b.route)).slice(0, MAX_LISTED_PAGES);
}

type Answer = { file: string; entry: SiteFileEntry } | { app: SiteAppDescriptor };

/** What the index has for `route`. */
function findAnswer({ files, settings: { app, spa } }: SiteIndex, route: string): Answer | null {
  const answers = siteRouteAnswers(route, { app: app !== undefined, spa });
  for (const file of answers.files) {
    const entry = files.get(file);
    if (entry) return { file, entry };
  }
  return answers.app && app ? { app } : null;
}

export async function resolveSitePage(
  deps: SiteServingDeps,
  loadIndex: () => Promise<SiteIndex | null>,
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
  const [index] = await Promise.all([loadIndex(), deps.ensureQuota(meta, 1)]);
  deps.chargeUsageSync(hydrated, "op.read", 1);

  const requested = normalizeSiteRoute(rawRoute);
  if (!requested || !index) return null;
  const { settings } = index;

  const redirectTo = settings.redirects?.[requested];
  if (redirectTo) {
    return {
      pageId: requested,
      route: redirectTo,
      redirectTo,
      databaseName: meta.name,
      contentType: siteContentType(redirectTo, { app: false }),
      cacheControl: "no-store",
      etag: "",
    };
  }

  const answer = findAnswer(index, requested);
  if (!answer) return null;
  const themeMode = settings.theme === "inherit" ? undefined : settings.theme;
  const served = {
    databaseName: meta.name,
    cacheControl: contentCacheControl(settings.cacheControl ?? "no-store"),
    viewerIsOwner: isDatabaseOwner(hydrated),
    ...(settings.hideChrome === true ? { hideChrome: true } : {}),
    ...(settings.comments === false ? { comments: false } : {}),
    ...(settings.presence === false ? { presence: false } : {}),
    ...(themeMode ? { themeMode } : {}),
  };
  if ("app" in answer) {
    return {
      ...served,
      pageId: "/",
      route: "/",
      contentType: SITE_PAGE_CONTENT_TYPE,
      etag: `"${index.revision}"`,
      app: answer.app,
    };
  }

  const { file, entry } = answer;
  const content = await index.locate(entry.contentId);
  if (!content) return null;
  return {
    ...served,
    pageId: file,
    route: file === "/index.html" ? "/" : file,
    contentType: entry.contentType,
    etag: `"${entry.contentId}"`,
    ...("object" in content ? { object: content.object } : pageBody(content.bytes, entry.contentType)),
  };
}

function pageBody(
  bytes: Uint8Array<ArrayBuffer>,
  contentType: string,
): Pick<ResolvedSitePage, "title" | "body" | "bodyBytes"> {
  if (!isTextContentType(contentType)) return { bodyBytes: bytes };
  const body = textDecoder.decode(bytes);
  const title = contentType.startsWith("text/html") ? extractHtmlTitle(body) : undefined;
  return { ...(title ? { title } : {}), body };
}
