import type {
  FlamingoBackend,
  PageManageItem,
  PagesManageInput,
  PagesManageResult,
} from "@flamingo/commands";
import {
  FlamingoError,
  MAX_QUERY_LIMIT,
  RESERVED_PAGES_COLLECTION,
  type AuthContext,
  type PageThemeMode,
  type QueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { normalizePageRoute, validateSafePageRoute } from "../dos/database-page-slugs.ts";
import type { Env } from "../env.ts";
import { previewPage } from "../sites/preview.ts";
import type { BackendContext } from "./helpers.ts";

function normalizePageSlug(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\/+|\/+$/g, "");
}

function resolvePageRoute(data: Record<string, unknown>): string {
  if (typeof data.route === "string" && data.route.trim()) {
    return normalizePageRoute(data.route);
  }
  if (typeof data.slug === "string" && data.slug.trim()) {
    return `/${normalizePageSlug(data.slug)}`;
  }
  return "/";
}

function toPageManageItem(
  record: RecordEnvelope,
  url: string | null,
  includeBody: boolean,
  explicitAliases?: readonly string[],
): PageManageItem {
  const data = record.data;
  const route = resolvePageRoute(data);
  const title = typeof data.title === "string" && data.title.trim() ? data.title : undefined;
  const slug = typeof data.slug === "string" && data.slug.trim() ? data.slug : undefined;
  const aliases = explicitAliases ? [...explicitAliases] : [];
  const assetObj =
    data.asset && typeof data.asset === "object" && !Array.isArray(data.asset)
      ? (data.asset as { $asset?: unknown; sizeBytes?: unknown; mimeType?: unknown })
      : null;
  const assetId = typeof assetObj?.$asset === "string" ? assetObj.$asset : undefined;
  const contentType =
    typeof data.contentType === "string" && data.contentType.trim()
      ? data.contentType
      : typeof assetObj?.mimeType === "string" && assetObj.mimeType.trim()
        ? assetObj.mimeType
        : "text/html; charset=utf-8";
  const body = typeof data.body === "string" ? data.body : undefined;
  const storage: "inline" | "asset" = assetId ? "asset" : "inline";
  const sizeBytes = assetId
    ? typeof assetObj?.sizeBytes === "number"
      ? assetObj.sizeBytes
      : null
    : body !== undefined
      ? new TextEncoder().encode(body).byteLength
      : null;
  const theme: PageThemeMode =
    data.theme === "flamingo" || data.theme === "none" ? data.theme : "inherit";
  const cacheControl =
    typeof data.cacheControl === "string" && data.cacheControl.trim() ? data.cacheControl : undefined;

  return {
    id: record.id,
    route,
    ...(title !== undefined ? { title } : {}),
    ...(slug !== undefined ? { slug } : {}),
    ...(aliases.length > 0 ? { aliases } : {}),
    url,
    contentType,
    storage,
    sizeBytes,
    ...(assetId !== undefined ? { assetId } : {}),
    spaFallback: data.spaFallback === true,
    hideChrome: data.hideChrome === true,
    theme,
    ...(cacheControl !== undefined ? { cacheControl } : {}),
    version: record.version,
    updatedAt: record.updatedAt,
    ...(includeBody && body !== undefined ? { body } : {}),
  };
}

async function listAllPageRecords(
  db: ReturnType<Env["DATABASE_DO"]["getByName"]>,
  auth: AuthContext,
): Promise<RecordEnvelope[]> {
  const records: RecordEnvelope[] = [];
  let cursor: string | null = null;
  do {
    // Workers RPC stub types cannot express `Record<string, unknown>` document data.
    const page = (await db.queryRecords(auth, {
      collection: RESERVED_PAGES_COLLECTION,
      collectionGroup: false,
      recursive: false,
      limit: MAX_QUERY_LIMIT,
      cursor,
      explain: false,
    })) as QueryResponse;
    records.push(...page.records);
    cursor = page.nextCursor;
  } while (cursor);
  return records;
}

async function findPageRecord(
  db: ReturnType<Env["DATABASE_DO"]["getByName"]>,
  auth: AuthContext,
  locator: { id?: string; route?: string; slug?: string },
): Promise<RecordEnvelope> {
  const hint = "Call pages_manage({ databaseId, action: 'list' }) to see available pages.";
  if (locator.id) {
    const record = (await db.getRecord(
      auth,
      `${RESERVED_PAGES_COLLECTION}/${locator.id}`,
    )) as RecordEnvelope | null;
    if (!record) {
      throw new FlamingoError("NOT_FOUND", `Page '${locator.id}' not found.`, { hint });
    }
    return record;
  }
  const records = await listAllPageRecords(db, auth);
  if (locator.slug) {
    const targetSlug = normalizePageSlug(locator.slug);
    const targetRoute = `/${targetSlug}`;
    const matched =
      records.find((r) => typeof r.data.slug === "string" && normalizePageSlug(r.data.slug) === targetSlug) ??
      records.find((r) => typeof r.data.route === "string" && normalizePageRoute(r.data.route) === targetRoute);
    if (!matched) {
      throw new FlamingoError("NOT_FOUND", `No page with slug '${locator.slug}' found.`, { hint });
    }
    return matched;
  }
  if (locator.route) {
    const targetRoute = normalizePageRoute(locator.route);
    const matched =
      records.find((r) => typeof r.data.route === "string" && normalizePageRoute(r.data.route) === targetRoute) ??
      (targetRoute === "/"
        ? records.find(
            (r) => typeof r.data.route === "string" && normalizePageRoute(r.data.route) === "/index.html",
          )
        : undefined);
    if (!matched) {
      throw new FlamingoError("NOT_FOUND", `No page at route '${targetRoute}' found.`, { hint });
    }
    return matched;
  }
  throw new FlamingoError("INVALID_QUERY", "Provide at least one of id, route, or slug to locate a page.");
}

type PagesMethods = Pick<FlamingoBackend, "pagesManage" | "pagesPreview">;

export function buildPagesBackend(ctx: BackendContext): PagesMethods {
  const { env, origin, dbStub, fetchDatabaseSlugContext, formatDatabasePageUrl } = ctx;

  return {
    pagesManage: async (auth, input: PagesManageInput): Promise<PagesManageResult> => {
      const db = dbStub(auth, input.databaseId);
      const fetchSlugContext = () => fetchDatabaseSlugContext(auth, input.databaseId);
      const pageUrlFor = (
        slugCtx: { orgSlug: string | null; databaseSlug: string | null },
        route: string,
      ): string => formatDatabasePageUrl(auth, input.databaseId, slugCtx, route);

      switch (input.action) {
        case "list": {
          const [records, aliasesByPage, slugCtx] = await Promise.all([
            listAllPageRecords(db, auth),
            db.listPageSlugAliases(auth).catch(() => ({} as Record<string, string[]>)),
            fetchSlugContext(),
          ]);
          const pages = records
            .map((record) => {
              const route = resolvePageRoute(record.data);
              return toPageManageItem(record, pageUrlFor(slugCtx, route), false, aliasesByPage[record.id]);
            })
            .sort((a, b) => {
              const aRoot = a.route === "/" || a.route === "/index.html" ? 0 : 1;
              const bRoot = b.route === "/" || b.route === "/index.html" ? 0 : 1;
              if (aRoot !== bRoot) return aRoot - bRoot;
              return a.route.localeCompare(b.route) || a.id.localeCompare(b.id);
            });
          const primaryRoute =
            pages.find((p) => p.route === "/" || p.route === "/index.html")?.route ?? pages[0]?.route ?? null;
          const siteUrl = primaryRoute ? pageUrlFor(slugCtx, primaryRoute) : null;
          return { action: "list", databaseId: input.databaseId, siteUrl, pages };
        }
        case "get": {
          let record: RecordEnvelope;
          let aliasesByPage: Record<string, string[]>;
          let slugCtx: { orgSlug: string | null; databaseSlug: string | null };
          if (input.id) {
            [record, aliasesByPage, slugCtx] = await Promise.all([
              findPageRecord(db, auth, { id: input.id }),
              db.listPageSlugAliases(auth, input.id).catch(() => ({} as Record<string, string[]>)),
              fetchSlugContext(),
            ]);
          } else {
            [record, slugCtx] = await Promise.all([
              findPageRecord(db, auth, { route: input.route, slug: input.slug }),
              fetchSlugContext(),
            ]);
            aliasesByPage = await db.listPageSlugAliases(auth, record.id).catch(() => ({} as Record<string, string[]>));
          }
          const url = pageUrlFor(slugCtx, resolvePageRoute(record.data));
          return {
            action: "get",
            databaseId: input.databaseId,
            page: toPageManageItem(record, url, true, aliasesByPage[record.id]),
            url,
          };
        }
        case "create": {
          const data: Record<string, unknown> = {};
          if (input.title !== undefined) data.title = input.title;
          if (input.slug !== undefined) data.slug = input.slug.trim();
          if (input.route !== undefined) data.route = validateSafePageRoute(input.route);
          if (input.body !== undefined) {
            data.body = input.body;
          } else if (input.assetId !== undefined) {
            data.asset = { $asset: input.assetId };
          }
          const contentType = input.contentType ?? (input.body !== undefined ? "text/html; charset=utf-8" : undefined);
          if (contentType !== undefined) data.contentType = contentType;
          if (input.cacheControl !== undefined) data.cacheControl = input.cacheControl;
          if (input.spaFallback !== undefined) data.spaFallback = input.spaFallback;
          if (input.hideChrome !== undefined) data.hideChrome = input.hideChrome;
          if (input.theme !== undefined) data.theme = input.theme;

          const [created, slugCtx] = await Promise.all([
            db.createRecord(auth, RESERVED_PAGES_COLLECTION, data, {
              ...(input.id !== undefined ? { id: input.id } : {}),
              ...(input.ignoreHtmlErrors !== undefined ? { ignoreHtmlErrors: input.ignoreHtmlErrors } : {}),
            }) as Promise<RecordEnvelope>,
            fetchSlugContext(),
          ]);
          const url = pageUrlFor(slugCtx, resolvePageRoute(created.data));
          return {
            action: "create",
            databaseId: input.databaseId,
            page: toPageManageItem(created, url, false),
            url,
          };
        }
        case "update": {
          const patch: Record<string, unknown> = {};
          if (input.title !== undefined) patch.title = input.title === null ? { $unset: true } : input.title;
          if (input.slug !== undefined) patch.slug = input.slug === null ? { $unset: true } : input.slug.trim();
          if (input.route !== undefined) patch.route = validateSafePageRoute(input.route);
          if (input.body !== undefined) {
            patch.body = input.body;
            patch.asset = { $unset: true };
          } else if (input.assetId !== undefined) {
            patch.asset = { $asset: input.assetId };
            patch.body = { $unset: true };
          }
          if (input.contentType !== undefined) patch.contentType = input.contentType;
          if (input.cacheControl !== undefined) patch.cacheControl = input.cacheControl;
          if (input.spaFallback !== undefined) patch.spaFallback = input.spaFallback;
          if (input.hideChrome !== undefined) patch.hideChrome = input.hideChrome;
          if (input.theme !== undefined) patch.theme = input.theme;

          const updateOpts = {
            ...(input.ifVersion !== undefined ? { ifVersion: input.ifVersion } : {}),
            ...(input.ignoreHtmlErrors !== undefined ? { ignoreHtmlErrors: input.ignoreHtmlErrors } : {}),
          };

          let updated: RecordEnvelope;
          let slugCtx: { orgSlug: string | null; databaseSlug: string | null };
          if (input.id) {
            [updated, slugCtx] = await Promise.all([
              db.updateRecord(auth, `${RESERVED_PAGES_COLLECTION}/${input.id}`, patch, updateOpts) as Promise<RecordEnvelope>,
              fetchSlugContext(),
            ]);
          } else {
            const [existing, resolvedSlugCtx] = await Promise.all([
              findPageRecord(db, auth, { route: input.targetRoute, slug: input.targetSlug }),
              fetchSlugContext(),
            ]);
            slugCtx = resolvedSlugCtx;
            updated = (await db.updateRecord(auth, existing.path, patch, updateOpts)) as RecordEnvelope;
          }
          const [aliasesByPage, url] = await Promise.all([
            db.listPageSlugAliases(auth, updated.id).catch(() => ({} as Record<string, string[]>)),
            Promise.resolve(pageUrlFor(slugCtx, resolvePageRoute(updated.data))),
          ]);
          return {
            action: "update",
            databaseId: input.databaseId,
            page: toPageManageItem(updated, url, false, aliasesByPage[updated.id]),
            url,
          };
        }
        case "delete": {
          const existing = await findPageRecord(db, auth, { id: input.id, route: input.route, slug: input.slug });
          await db.deleteRecord(auth, existing.path);
          return {
            action: "delete",
            databaseId: input.databaseId,
            deleted: true,
            id: existing.id,
            route: resolvePageRoute(existing.data),
          };
        }
      }
    },
    pagesPreview: (auth, input) => previewPage(env, origin, auth, input),
  };
}
