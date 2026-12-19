import {
  FlamingoError,
  MAX_QUERY_LIMIT,
  MAX_SLUG_LENGTH,
  PageThemeModeSchema,
  RESERVED_PAGES_COLLECTION,
  SLUG_PATTERN,
  slugifyName,
  type AuthContext,
  type PageThemeMode,
  type QueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { jsonError } from "../http.ts";
import type { FlamingoSession } from "../bouncer.ts";
import {
  normalizeSubdomainBase,
  resolveDatabaseSiteBaseUrl,
  resolveDatabaseSiteUrl,
} from "../lib/site-url.ts";

export interface ConsolePageSummary {
  id: string;
  route: string;
  title: string | null;
  slug: string | null;
  aliases: string[];
  url: string | null;
  contentType: string;
  storage: "inline" | "asset";
  sizeBytes: number | null;
  assetId: string | null;
  spaFallback: boolean;
  hideChrome: boolean;
  theme: PageThemeMode;
  cacheControl: string | null;
  version: number;
  updatedAt: string;
  body?: string;
}

export interface ConsoleDatabasePagesResponse {
  databaseId: string;
  databaseName: string;
  databaseSlug: string | null;
  databaseSlugAliases: string[];
  siteUrl: string | null;
  pages: ConsolePageSummary[];
}

export interface ConsoleDbOwnerContext {
  session: FlamingoSession;
  auth: AuthContext;
  org: ReturnType<Env["ORG_DO"]["getByName"]>;
  db: ReturnType<Env["DATABASE_DO"]["getByName"]>;
}

export type RequireConsoleDbOwner = (
  request: Request,
  env: Env,
  databaseId: string,
  action?: string,
) => Promise<ConsoleDbOwnerContext>;

const MAX_CONSOLE_PAGE_LIST_BATCHES = 50;
const CONSOLE_DATABASE_PAGES_RE = /^\/api\/console\/databases\/([^/]+)\/pages$/;
const CONSOLE_DATABASE_PAGE_RE = /^\/api\/console\/databases\/([^/]+)\/pages\/([^/]+)$/;

function inferConsolePageContentType(route: string): string {
  const lower = route.toLowerCase();
  if (!lower || lower === "/" || lower.endsWith(".html") || lower.endsWith(".htm")) {
    return "text/html; charset=utf-8";
  }
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "application/javascript; charset=utf-8";
  if (lower.endsWith(".css")) return "text/css; charset=utf-8";
  if (lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".ico")) return "image/x-icon";
  if (lower.endsWith(".txt")) return "text/plain; charset=utf-8";
  if (lower.endsWith(".xml")) return "application/xml; charset=utf-8";
  if (lower.endsWith(".wasm")) return "application/wasm";
  const lastSegment = lower.slice(lower.lastIndexOf("/") + 1);
  return lastSegment.includes(".") ? "application/octet-stream" : "text/html; charset=utf-8";
}

function isHtmlPageSummary(page: Pick<ConsolePageSummary, "contentType">): boolean {
  return page.contentType.toLowerCase().includes("text/html");
}

function formatConsolePageUrl(baseUrl: string, route: string): string | null {
  if (!route) return null;
  const clean = route.replace(/^\/+/, "");
  return clean ? `${baseUrl}${clean}` : baseUrl;
}

function normalizePageRouteInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", "Page 'route' must not be empty.", {
      hint: "Provide a route such as '/' or '/about'.",
    });
  }
  const withLeadingSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const normalized = withLeadingSlash === "/" ? "/" : `/${withLeadingSlash.replace(/^\/+|\/+$/g, "")}`;
  const segments = normalized.split("/").filter(Boolean);
  if (segments.some((seg) => seg === "." || seg === ".." || seg.startsWith("__flamingo"))) {
    throw new FlamingoError("INVALID_QUERY", `Invalid page route '${raw}'.`, {
      hint: "Avoid relative path segments ('.', '..') and reserved '__flamingo' prefixes.",
    });
  }
  return normalized;
}

function normalizePageSlugInput(raw: string): string {
  const clean = raw.trim().toLowerCase().replace(/^\/+|\/+$/g, "");
  if (!clean || !SLUG_PATTERN.test(clean) || clean.startsWith("__flamingo")) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid page slug '${raw}'. Use 1–${MAX_SLUG_LENGTH} lowercase letters, digits, or hyphens, starting and ending with a letter or digit.`,
      {
        details: { field: "slug", maxLength: MAX_SLUG_LENGTH },
        hint: "Examples: 'getting-started', 'q4-roadmap', 'changelog'.",
      },
    );
  }
  return clean;
}

function assertSafePageId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("/")) {
    throw new FlamingoError("INVALID_QUERY", "Invalid page ID.", {
      hint: "Pass a single flamingo:pages document ID without slashes.",
    });
  }
  return trimmed;
}

function toConsolePageSummary(
  rec: RecordEnvelope,
  baseUrl: string,
  includeBody = false,
  explicitAliases?: readonly string[],
): ConsolePageSummary {
  const data = rec.data;
  const route = typeof data.route === "string" ? data.route : "";
  const title = typeof data.title === "string" && data.title.trim() ? data.title.trim() : null;
  const slug = typeof data.slug === "string" && data.slug.trim() ? data.slug.trim() : null;
  const aliases = explicitAliases
    ? [...explicitAliases]
    : Array.isArray(data.aliases)
      ? data.aliases.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
  const assetObj =
    data.asset && typeof data.asset === "object" && !Array.isArray(data.asset)
      ? (data.asset as Record<string, unknown>)
      : null;
  const assetId = assetObj && typeof assetObj.$asset === "string" ? assetObj.$asset : null;
  const storage: "inline" | "asset" = assetId ? "asset" : "inline";
  const contentType =
    typeof data.contentType === "string" && data.contentType.trim()
      ? data.contentType.trim()
      : assetObj && typeof assetObj.mimeType === "string" && assetObj.mimeType.trim()
        ? assetObj.mimeType.trim()
        : inferConsolePageContentType(route);
  const inlineBody = typeof data.body === "string" ? data.body : undefined;
  const sizeBytes =
    storage === "asset"
      ? typeof assetObj?.sizeBytes === "number"
        ? assetObj.sizeBytes
        : null
      : inlineBody !== undefined
        ? new TextEncoder().encode(inlineBody).byteLength
        : null;
  const theme: PageThemeMode =
    data.theme === "flamingo" || data.theme === "none" ? data.theme : "inherit";
  const cacheControl =
    typeof data.cacheControl === "string" && data.cacheControl.trim()
      ? data.cacheControl.trim()
      : null;

  return {
    id: rec.id,
    route,
    title,
    slug,
    aliases,
    url: formatConsolePageUrl(baseUrl, route),
    contentType,
    storage,
    sizeBytes,
    assetId,
    spaFallback: data.spaFallback === true,
    hideChrome: data.hideChrome === true,
    theme,
    cacheControl,
    version: rec.version,
    updatedAt: rec.updatedAt,
    ...(includeBody && inlineBody !== undefined ? { body: inlineBody } : {}),
  };
}

function sortConsolePages(pages: ConsolePageSummary[]): ConsolePageSummary[] {
  return [...pages].sort((a, b) => {
    const aHtml = isHtmlPageSummary(a);
    const bHtml = isHtmlPageSummary(b);
    if (aHtml !== bHtml) return aHtml ? -1 : 1;
    if (aHtml) {
      if (a.route === "/" && b.route !== "/") return -1;
      if (b.route === "/" && a.route !== "/") return 1;
      if (a.route === "/index.html" && b.route !== "/index.html") return -1;
      if (b.route === "/index.html" && a.route !== "/index.html") return 1;
    }
    return a.route.localeCompare(b.route);
  });
}

async function listAllPageRecords(
  db: ReturnType<Env["DATABASE_DO"]["getByName"]>,
  auth: AuthContext,
): Promise<RecordEnvelope[]> {
  const all: RecordEnvelope[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < MAX_CONSOLE_PAGE_LIST_BATCHES; i++) {
    const page = (await db.queryRecords(auth, {
      collection: RESERVED_PAGES_COLLECTION,
      collectionGroup: false,
      recursive: false,
      explain: false,
      limit: MAX_QUERY_LIMIT,
      ...(cursor ? { cursor } : {}),
    })) as unknown as QueryResponse;
    all.push(...page.records);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return all;
}

function buildConsoleSiteBaseUrl(
  env: Env,
  origin: string,
  orgId: string,
  orgSlug: string | null,
  databaseId: string,
  databaseSlug: string | null,
): string {
  return resolveDatabaseSiteBaseUrl({
    origin,
    subdomainBase: normalizeSubdomainBase(env.SITE_SUBDOMAIN_BASE),
    orgId,
    orgSlug,
    databaseId,
    databaseSlug,
  });
}

export async function handleConsoleDatabasePagesRequest(
  request: Request,
  env: Env,
  url: URL,
  requireConsoleDbOwner: RequireConsoleDbOwner,
): Promise<Response | null> {
  const dbPagesMatch = CONSOLE_DATABASE_PAGES_RE.exec(url.pathname);
  const dbPageMatch = CONSOLE_DATABASE_PAGE_RE.exec(url.pathname);
  if (!dbPagesMatch && !dbPageMatch) return null;

  try {
    if (dbPagesMatch && request.method === "GET") {
      const databaseId = decodeURIComponent(dbPagesMatch[1]!);
      const { session, auth, org, db } = await requireConsoleDbOwner(
        request,
        env,
        databaseId,
        "manage database pages",
      );
      const [records, aliasesByPage, meta, orgSlug, databaseSlugAliases] = await Promise.all([
        listAllPageRecords(db, auth),
        db.listPageSlugAliases(auth).catch(() => ({} as Record<string, string[]>)),
        org.getDatabaseMeta(databaseId),
        org.getOrgSlug().catch(() => null),
        org.listDatabaseSlugAliases(databaseId).catch(() => [] as string[]),
      ]);
      const databaseSlug = meta?.slug ?? null;
      const baseUrl = buildConsoleSiteBaseUrl(
        env,
        url.origin,
        session.orgId,
        orgSlug,
        databaseId,
        databaseSlug,
      );
      const pages = sortConsolePages(
        records.map((rec) => toConsolePageSummary(rec, baseUrl, false, aliasesByPage[rec.id])),
      );
      const siteUrl = resolveDatabaseSiteUrl({
        origin: url.origin,
        subdomainBase: normalizeSubdomainBase(env.SITE_SUBDOMAIN_BASE),
        orgId: session.orgId,
        orgSlug,
        databaseId,
        databaseSlug,
        siteRoute: meta?.siteRoute ?? null,
        hasSite: pages.length > 0 || Boolean(meta?.hasSite),
      });
      const payload: ConsoleDatabasePagesResponse = {
        databaseId,
        databaseName: meta?.name ?? databaseId,
        databaseSlug,
        databaseSlugAliases,
        siteUrl,
        pages,
      };
      return Response.json(payload, { headers: { "Cache-Control": "no-store" } });
    }

    if (dbPagesMatch && request.method === "POST") {
      const databaseId = decodeURIComponent(dbPagesMatch[1]!);
      const { session, auth, org, db } = await requireConsoleDbOwner(
        request,
        env,
        databaseId,
        "create a hosted page",
      );
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new FlamingoError("INVALID_QUERY", "Request body must be a JSON object.");
      }
      if (typeof body.body !== "string") {
        throw new FlamingoError("INVALID_QUERY", "Page 'body' must be a string.", {
          hint: "Pass the page HTML or text content in 'body'.",
        });
      }

      const data: Record<string, unknown> = { body: body.body };
      let cleanTitle: string | undefined;
      if (body.title !== undefined && body.title !== null) {
        if (typeof body.title !== "string") {
          throw new FlamingoError("INVALID_QUERY", "Page 'title' must be a string.");
        }
        if (body.title.trim()) {
          cleanTitle = body.title.trim();
          data.title = cleanTitle;
        }
      }

      let cleanSlug: string | undefined;
      let isHomeSlug = false;
      if (body.slug !== undefined && body.slug !== null) {
        if (typeof body.slug !== "string") {
          throw new FlamingoError("INVALID_QUERY", "Page 'slug' must be a string.");
        }
        const trimmedSlug = body.slug.trim();
        if (trimmedSlug === "/") {
          isHomeSlug = true;
        } else if (trimmedSlug) {
          cleanSlug = normalizePageSlugInput(trimmedSlug);
        }
      }

      if (body.route !== undefined && body.route !== null) {
        if (typeof body.route !== "string") {
          throw new FlamingoError("INVALID_QUERY", "Page 'route' must be a string.");
        }
        const normalizedRoute = normalizePageRouteInput(body.route);
        data.route = normalizedRoute;
        if (cleanSlug && normalizedRoute !== "/") {
          data.slug = cleanSlug;
        }
      } else if (isHomeSlug) {
        data.route = "/";
      } else if (cleanSlug) {
        data.slug = cleanSlug;
        data.route = `/${cleanSlug}`;
      } else if (cleanTitle) {
        const derivedSlug = slugifyName(cleanTitle, "page");
        data.slug = derivedSlug;
        data.route = `/${derivedSlug}`;
      } else {
        throw new FlamingoError(
          "INVALID_QUERY",
          "Provide a page 'title', 'slug', or 'route' (for example '/' for the home page).",
          { hint: "Enter a page title to auto-generate its URL slug, or set route: '/'." },
        );
      }

      if (body.contentType !== undefined && body.contentType !== null) {
        if (typeof body.contentType !== "string" || !body.contentType.trim()) {
          throw new FlamingoError("INVALID_QUERY", "Page 'contentType' must be a non-empty string.");
        }
        data.contentType = body.contentType.trim();
      } else {
        data.contentType = "text/html; charset=utf-8";
      }

      if (body.theme !== undefined) {
        const parsedTheme = PageThemeModeSchema.safeParse(body.theme);
        if (!parsedTheme.success) {
          throw new FlamingoError(
            "INVALID_QUERY",
            "Page 'theme' must be 'inherit', 'flamingo', or 'none'.",
          );
        }
        data.theme = parsedTheme.data;
      }
      if (body.hideChrome !== undefined) {
        if (typeof body.hideChrome !== "boolean") {
          throw new FlamingoError("INVALID_QUERY", "Page 'hideChrome' must be a boolean.");
        }
        if (body.hideChrome) data.hideChrome = true;
      }
      if (body.spaFallback !== undefined) {
        if (typeof body.spaFallback !== "boolean") {
          throw new FlamingoError("INVALID_QUERY", "Page 'spaFallback' must be a boolean.");
        }
        if (body.spaFallback) data.spaFallback = true;
      }
      if (body.cacheControl !== undefined && body.cacheControl !== null) {
        if (typeof body.cacheControl !== "string") {
          throw new FlamingoError("INVALID_QUERY", "Page 'cacheControl' must be a string.");
        }
        if (body.cacheControl.trim()) data.cacheControl = body.cacheControl.trim();
      }

      const [createdRaw, meta, orgSlug] = await Promise.all([
        db.createRecord(auth, RESERVED_PAGES_COLLECTION, data),
        org.getDatabaseMeta(databaseId),
        org.getOrgSlug().catch(() => null),
      ]);
      const created = createdRaw as unknown as RecordEnvelope;
      const baseUrl = buildConsoleSiteBaseUrl(
        env,
        url.origin,
        session.orgId,
        orgSlug,
        databaseId,
        meta?.slug ?? null,
      );
      return Response.json(toConsolePageSummary(created, baseUrl), {
        status: 201,
        headers: { "Cache-Control": "no-store" },
      });
    }

    if (dbPageMatch && request.method === "GET") {
      const databaseId = decodeURIComponent(dbPageMatch[1]!);
      const pageId = assertSafePageId(decodeURIComponent(dbPageMatch[2]!));
      const { session, auth, org, db } = await requireConsoleDbOwner(
        request,
        env,
        databaseId,
        "read database page",
      );
      const [recordRaw, aliasesByPage, meta, orgSlug] = await Promise.all([
        db.getRecord(auth, `${RESERVED_PAGES_COLLECTION}/${pageId}`),
        db.listPageSlugAliases(auth, pageId).catch(() => ({} as Record<string, string[]>)),
        org.getDatabaseMeta(databaseId),
        org.getOrgSlug().catch(() => null),
      ]);
      const record = recordRaw as unknown as RecordEnvelope | null;
      if (!record) {
        throw new FlamingoError("NOT_FOUND", `Page '${pageId}' not found.`);
      }
      const baseUrl = buildConsoleSiteBaseUrl(
        env,
        url.origin,
        session.orgId,
        orgSlug,
        databaseId,
        meta?.slug ?? null,
      );
      return Response.json(
        { page: toConsolePageSummary(record, baseUrl, true, aliasesByPage[pageId]) },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    if (dbPageMatch && request.method === "PATCH") {
      const databaseId = decodeURIComponent(dbPageMatch[1]!);
      const pageId = assertSafePageId(decodeURIComponent(dbPageMatch[2]!));
      const { session, auth, org, db } = await requireConsoleDbOwner(
        request,
        env,
        databaseId,
        "update a hosted page",
      );
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new FlamingoError("INVALID_QUERY", "Request body must be a JSON object.");
      }

      const patch: Record<string, unknown> = {};
      if ("title" in body) {
        if (body.title === null) {
          patch.title = { $unset: true };
        } else if (typeof body.title === "string") {
          const trimmed = body.title.trim();
          patch.title = trimmed ? trimmed : { $unset: true };
        } else {
          throw new FlamingoError("INVALID_QUERY", "Page 'title' must be a string or null.");
        }
      }

      if ("slug" in body) {
        if (body.slug === null) {
          patch.slug = { $unset: true };
        } else if (typeof body.slug === "string") {
          const cleanSlug = normalizePageSlugInput(body.slug);
          patch.slug = cleanSlug;
          if (!("route" in body)) {
            patch.route = `/${cleanSlug}`;
          }
        } else {
          throw new FlamingoError("INVALID_QUERY", "Page 'slug' must be a string or null.");
        }
      }

      if ("route" in body) {
        if (typeof body.route !== "string") {
          throw new FlamingoError("INVALID_QUERY", "Page 'route' must be a string.");
        }
        patch.route = normalizePageRouteInput(body.route);
      }

      if ("body" in body) {
        if (typeof body.body !== "string") {
          throw new FlamingoError("INVALID_QUERY", "Page 'body' must be a string.");
        }
        patch.body = body.body;
      }

      if ("theme" in body) {
        const parsedTheme = PageThemeModeSchema.safeParse(body.theme);
        if (!parsedTheme.success) {
          throw new FlamingoError(
            "INVALID_QUERY",
            "Page 'theme' must be 'inherit', 'flamingo', or 'none'.",
          );
        }
        patch.theme = parsedTheme.data;
      }

      if ("hideChrome" in body) {
        if (typeof body.hideChrome !== "boolean") {
          throw new FlamingoError("INVALID_QUERY", "Page 'hideChrome' must be a boolean.");
        }
        patch.hideChrome = body.hideChrome;
      }

      if ("spaFallback" in body) {
        if (typeof body.spaFallback !== "boolean") {
          throw new FlamingoError("INVALID_QUERY", "Page 'spaFallback' must be a boolean.");
        }
        patch.spaFallback = body.spaFallback;
      }

      if ("cacheControl" in body) {
        if (body.cacheControl === null) {
          patch.cacheControl = { $unset: true };
        } else if (typeof body.cacheControl === "string") {
          const trimmed = body.cacheControl.trim();
          patch.cacheControl = trimmed ? trimmed : { $unset: true };
        } else {
          throw new FlamingoError("INVALID_QUERY", "Page 'cacheControl' must be a string or null.");
        }
      }

      let ifVersion: number | undefined;
      if (body.ifVersion !== undefined) {
        if (
          typeof body.ifVersion !== "number" ||
          !Number.isInteger(body.ifVersion) ||
          body.ifVersion < 1
        ) {
          throw new FlamingoError("INVALID_QUERY", "'ifVersion' must be a positive integer.");
        }
        ifVersion = body.ifVersion;
      }

      if (Object.keys(patch).length === 0) {
        throw new FlamingoError("INVALID_QUERY", "Provide at least one page field to update.");
      }

      const [updatedRaw, meta, orgSlug] = await Promise.all([
        db.updateRecord(auth, `${RESERVED_PAGES_COLLECTION}/${pageId}`, patch, {
          ...(ifVersion !== undefined ? { ifVersion } : {}),
        }),
        org.getDatabaseMeta(databaseId),
        org.getOrgSlug().catch(() => null),
      ]);
      const updated = updatedRaw as unknown as RecordEnvelope;
      const baseUrl = buildConsoleSiteBaseUrl(
        env,
        url.origin,
        session.orgId,
        orgSlug,
        databaseId,
        meta?.slug ?? null,
      );
      return Response.json(toConsolePageSummary(updated, baseUrl), {
        headers: { "Cache-Control": "no-store" },
      });
    }

    if (dbPageMatch && request.method === "DELETE") {
      const databaseId = decodeURIComponent(dbPageMatch[1]!);
      const pageId = assertSafePageId(decodeURIComponent(dbPageMatch[2]!));
      const { auth, db } = await requireConsoleDbOwner(
        request,
        env,
        databaseId,
        "delete a hosted page",
      );
      await db.deleteRecord(auth, `${RESERVED_PAGES_COLLECTION}/${pageId}`);
      return Response.json(
        { deleted: true, id: pageId },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    return null;
  } catch (err) {
    return jsonError(err, { "Cache-Control": "no-store" });
  }
}
