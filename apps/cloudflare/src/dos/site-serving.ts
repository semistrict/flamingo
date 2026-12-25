import { isDatabaseOwner } from "@flamingo/core";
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

/** Known static asset extensions that must return 404 rather than SPA-falling back to `/index.html`. */
const STATIC_ASSET_EXTENSIONS = new Set([
  "js",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "jsx",
  "css",
  "map",
  "json",
  "xml",
  "txt",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "ico",
  "bmp",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "eot",
  "wasm",
  "pdf",
  "zip",
  "gz",
  "mp3",
  "mp4",
  "webm",
  "ogg",
  "wav",
  "csv",
]);

function normalizeSiteRoute(rawRoute: string): string | null {
  const withoutQuery = (rawRoute.split(/[?#]/, 1)[0] ?? "").trim();
  const collapsed = `/${withoutQuery.replace(/^\/+/, "")}`.replace(/\/{2,}/g, "/");
  const trimmed = collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
  const segments = trimmed.split("/").filter(Boolean);
  for (const seg of segments) {
    if (seg === "." || seg === "..") return null;
  }
  return trimmed || "/";
}

export function inferSiteContentType(route: string): string {
  const lower = route.toLowerCase();
  if (lower.endsWith(".html") || lower.endsWith(".htm") || lower === "/") return "text/html; charset=utf-8";
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
    return "application/javascript; charset=utf-8";
  }
  if (lower.endsWith(".css")) return "text/css; charset=utf-8";
  if (lower.endsWith(".json") || lower.endsWith(".map")) return "application/json; charset=utf-8";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".avif")) return "image/avif";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".ico")) return "image/x-icon";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".woff2")) return "font/woff2";
  if (lower.endsWith(".woff")) return "font/woff";
  if (lower.endsWith(".ttf")) return "font/ttf";
  if (lower.endsWith(".otf")) return "font/otf";
  if (lower.endsWith(".wasm")) return "application/wasm";
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".xml")) return "application/xml; charset=utf-8";
  if (lower.endsWith(".txt") || lower.endsWith(".md") || lower.endsWith(".csv")) {
    return "text/plain; charset=utf-8";
  }
  if (lower.endsWith(".mp4")) return "video/mp4";
  if (lower.endsWith(".webm")) return "video/webm";
  if (lower.endsWith(".mp3")) return "audio/mpeg";
  return "application/octet-stream";
}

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

function hasStaticAssetExtension(route: string): boolean {
  const lastSegment = route.slice(route.lastIndexOf("/") + 1);
  const dotIdx = lastSegment.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === lastSegment.length - 1) return false;
  const ext = lastSegment.slice(dotIdx + 1).toLowerCase();
  return STATIC_ASSET_EXTENSIONS.has(ext);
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

export function summarizeSite(index: SiteIndex | null): DatabaseSiteSummary {
  if (!index) return NO_SITE;
  const siteRoute = index.files.has("/index.html")
    ? "/"
    : [...index.files.keys()].filter((route) => inferSiteContentType(route).startsWith("text/html")).sort()[0];
  if (siteRoute === undefined) return NO_SITE;
  return { hasSite: true, siteRoute, siteUpdatedAt: index.updatedAt, siteRevision: index.revision };
}

export function listSitePages(index: SiteIndex | null): Array<{ route: string; contentType: string }> {
  return [...(index?.files ?? [])]
    .map(([route, { contentType }]) => ({ route, contentType }))
    .sort((a, b) => a.route.localeCompare(b.route))
    .slice(0, MAX_LISTED_PAGES);
}

/** The route of the file to answer `route` with. */
function matchFile({ files, settings }: SiteIndex, route: string): string | null {
  const candidates = route === "/" ? ["/index.html"] : [route, `${route}.html`, `${route}/index.html`];
  // Unless it looks like a missing asset, a page the site's own router may know.
  if (settings.spa !== false && !hasStaticAssetExtension(route)) candidates.push("/index.html");
  return candidates.find((candidate) => files.has(candidate)) ?? null;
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
  const { settings, files } = index;

  const redirectTo = settings.redirects?.[requested];
  if (redirectTo) {
    return {
      pageId: requested,
      route: redirectTo,
      redirectTo,
      databaseName: meta.name,
      contentType: inferSiteContentType(redirectTo),
      cacheControl: "no-store",
      etag: "",
    };
  }

  const matched = matchFile(index, requested);
  if (!matched) return null;
  const { contentId, contentType } = files.get(matched)!;
  const content = await index.locate(contentId);
  if (!content) return null;
  const themeMode = settings.theme === "inherit" ? undefined : settings.theme;
  return {
    pageId: matched,
    route: matched === "/index.html" ? "/" : matched,
    databaseName: meta.name,
    contentType,
    cacheControl: contentCacheControl(settings.cacheControl ?? "no-store"),
    etag: `"${contentId}"`,
    viewerIsOwner: isDatabaseOwner(hydrated),
    ...(settings.hideChrome === true ? { hideChrome: true } : {}),
    ...(settings.comments === false ? { comments: false } : {}),
    ...(settings.presence === false ? { presence: false } : {}),
    ...(themeMode ? { themeMode } : {}),
    ...("object" in content ? { object: content.object } : pageBody(content.bytes, contentType)),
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
