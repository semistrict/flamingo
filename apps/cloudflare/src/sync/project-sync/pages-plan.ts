import {
  formatHtmlLintSummary,
  inferMime,
  isHtmlPage,
  lintPageHtml,
  sha256Hex,
} from "@flamingo/core";
import type { SyncCommitOptions } from "@flamingo/core/ssh";
import {
  FlamingoError,
  MAX_BATCH_OPS,
  RESERVED_PAGES_COLLECTION,
  type AuthContext,
  type BatchOperation,
  type DatabaseProjectManifest,
  type PageThemeMode,
  type ProjectPageRouteOverride,
  type ProjectPagesConfig,
  type RecordEnvelope,
} from "@flamingo/protocol";
import type { Env } from "../../env.ts";
import {
  asExpandedAsset,
  decodeUtf8,
  INLINE_TEXT_MAX_BYTES,
  isHtmlType,
  pageIdForRoute,
  uploadSyncAsset,
  type SyncBackend,
} from "./helpers.ts";

export interface PlannedPage {
  id: string;
  route: string;
  contentType: string;
  cacheControl: string;
  spaFallback: boolean;
  hideChrome: boolean;
  theme: PageThemeMode;
  inline: boolean;
  body?: string;
  bytes: Uint8Array<ArrayBuffer>;
  sha256: string;
}

export interface PagesSyncPlan {
  pagesToWrite: PlannedPage[];
  pagesToDelete: Array<{ id: string; route: string }>;
  pagesUnchanged: number;
  summary: string | null;
}

export function inferPagesManifestConfig(pages: readonly RecordEnvelope[], pagesDirRel: string): ProjectPagesConfig {
  const summaries = pages
    .filter((r) => typeof r.data.route === "string")
    .map((r) => ({
      route: String(r.data.route),
      contentType: typeof r.data.contentType === "string" ? r.data.contentType : "application/octet-stream",
      cacheControl: typeof r.data.cacheControl === "string" ? r.data.cacheControl : "private, no-store",
      spaFallback: Boolean(r.data.spaFallback),
      hideChrome: Boolean(r.data.hideChrome),
      theme: (r.data.theme === "flamingo" || r.data.theme === "none" ? r.data.theme : "inherit") as PageThemeMode,
    }));

  const htmlPages = summaries.filter((p) => isHtmlType(p.contentType));
  const indexPage = summaries.find((p) => p.route === "/index.html");
  const spa = indexPage?.spaFallback === true;
  const hideChrome = htmlPages.length > 0 && htmlPages.every((p) => p.hideChrome);
  const themes = new Set<PageThemeMode>(htmlPages.map((p) => p.theme));
  const defaultTheme: PageThemeMode = themes.size === 1 ? [...themes][0]! : "inherit";
  const caches = new Set(summaries.map((p) => p.cacheControl));
  const defaultCache = caches.size === 1 ? [...caches][0]! : "private, no-store";

  const routes: Record<string, ProjectPageRouteOverride> = {};
  for (const p of summaries) {
    const html = isHtmlType(p.contentType);
    const override: ProjectPageRouteOverride = {};
    const expectedSpa = spa && p.route === "/index.html";
    if (p.spaFallback !== expectedSpa) override.spaFallback = p.spaFallback;
    if (html && p.hideChrome !== hideChrome) override.hideChrome = p.hideChrome;
    if (html && p.theme !== defaultTheme) override.theme = p.theme;
    if (p.cacheControl !== defaultCache) override.cacheControl = p.cacheControl;
    if (Object.keys(override).length > 0) routes[p.route] = override;
  }

  return {
    dir: pagesDirRel,
    ...(spa ? { spa: true } : {}),
    ...(hideChrome ? { hideChrome: true } : {}),
    ...(defaultTheme !== "inherit" ? { theme: defaultTheme } : {}),
    ...(defaultCache !== "private, no-store" ? { cacheControl: defaultCache } : {}),
    ...(Object.keys(routes).length > 0 ? { routes } : {}),
  };
}

export async function planPagesSync(
  opts: SyncCommitOptions,
  manifest: DatabaseProjectManifest | null,
  pagesDirRel: string,
  livePages: readonly RecordEnvelope[],
): Promise<PagesSyncPlan> {
  const pagesToWrite: PlannedPage[] = [];
  const pagesToDelete: Array<{ id: string; route: string }> = [];
  let pagesUnchanged = 0;

  const existingById = new Map<string, RecordEnvelope>(livePages.map((r) => [r.id, r]));
  const pagesPrefix = `${pagesDirRel}/`;
  const pagesCfg = manifest?.pages;
  const defaultCacheControl = pagesCfg?.cacheControl ?? "private, no-store";
  const ignoreHtmlErrors = pagesCfg?.lint === false;

  const presentIds = new Set<string>();
  const lintErrors: Array<{ route: string; summary: string }> = [];

  const pageFiles = [...opts.files.values()]
    .filter((f) => f.path.startsWith(pagesPrefix))
    .sort((a, b) => a.path.localeCompare(b.path));

  for (const file of pageFiles) {
    const rel = file.path.slice(pagesPrefix.length);
    if (!rel || rel.split("/").some((s) => s.startsWith("."))) continue;
    const route = `/${rel}`;
    const id = await pageIdForRoute(route);
    presentIds.add(id);

    const mime = inferMime(file.path);
    const override = pagesCfg?.routes?.[route];
    const contentType = override?.contentType ?? mime.type;
    const cacheControl = override?.cacheControl ?? defaultCacheControl;
    const html = isHtmlType(contentType);
    const inline = !pagesCfg?.alwaysAsset && mime.text && file.bytes.byteLength <= INLINE_TEXT_MAX_BYTES;
    const body = inline ? decodeUtf8(file.bytes) : undefined;
    const sha256 = await sha256Hex(file.bytes);
    const spaFallback = override?.spaFallback ?? Boolean(pagesCfg?.spa && route === "/index.html");
    const hideChrome = override?.hideChrome ?? Boolean(pagesCfg?.hideChrome && html);
    const theme: PageThemeMode = override?.theme ?? (html ? (pagesCfg?.theme ?? "inherit") : "inherit");

    const existing = existingById.get(id);
    const data = existing?.data;
    const existingTheme: PageThemeMode =
      data?.theme === "flamingo" || data?.theme === "none" ? data.theme : "inherit";
    const existingAsset = asExpandedAsset(data?.asset);
    const sameContent = inline
      ? typeof data?.body === "string" && data.body === body && data.asset === undefined
      : Boolean(existingAsset && existingAsset.sha256 === sha256 && data?.body === undefined);
    const unchanged =
      Boolean(data) &&
      data!.route === route &&
      data!.contentType === contentType &&
      data!.cacheControl === cacheControl &&
      Boolean(data!.spaFallback) === spaFallback &&
      Boolean(data!.hideChrome) === hideChrome &&
      existingTheme === theme &&
      sameContent;

    if (unchanged) {
      pagesUnchanged += 1;
      continue;
    }

    if (!ignoreHtmlErrors && isHtmlPage({ contentType, route })) {
      const lint = lintPageHtml(body ?? decodeUtf8(file.bytes));
      if (!lint.valid) {
        lintErrors.push({ route, summary: formatHtmlLintSummary(lint.errors, route) });
      }
    }

    pagesToWrite.push({
      id,
      route,
      contentType,
      cacheControl,
      spaFallback,
      hideChrome,
      theme,
      inline,
      body,
      bytes: file.bytes,
      sha256,
    });
  }

  if (lintErrors.length > 0) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `HTML validation failed:\n${lintErrors.map((e) => e.summary).join("\n")}`,
      { hint: "Fix the HTML lint errors above, or set pages.lint: false in flamingo.jsonc to override." },
    );
  }

  for (const [id, rec] of existingById) {
    if (presentIds.has(id)) continue;
    const route = typeof rec.data.route === "string" ? rec.data.route : `/${id}`;
    const expectedPath = `${pagesDirRel}${route}`;
    if (opts.prune || opts.deletedPaths.has(expectedPath)) {
      pagesToDelete.push({ id, route });
    }
  }

  const summary =
    pagesToWrite.length > 0 || pagesToDelete.length > 0
      ? `pages: ${pagesToWrite.length} updated, ${pagesUnchanged} unchanged, ${pagesToDelete.length} pruned`
      : null;

  return { pagesToWrite, pagesToDelete, pagesUnchanged, summary };
}

export async function applyPagesSync(
  env: Env,
  backend: SyncBackend,
  auth: AuthContext,
  databaseId: string,
  manifest: DatabaseProjectManifest | null,
  livePages: readonly RecordEnvelope[] | null,
  plan: PagesSyncPlan,
): Promise<void> {
  if (plan.pagesToWrite.length === 0 && plan.pagesToDelete.length === 0) return;

  const existingIds = new Set((livePages ?? []).map((r) => r.id));
  const operations: BatchOperation[] = [];

  for (const item of plan.pagesToWrite) {
    let assetId: string | undefined;
    if (!item.inline) {
      const uploaded = await uploadSyncAsset(env, auth, databaseId, {
        filename: item.route.replace(/^\/+/, ""),
        mimeType: item.contentType,
        bytes: item.bytes,
      });
      assetId = uploaded.assetId;
    }

    const data: Record<string, unknown> = {
      route: item.route,
      contentType: item.contentType,
      cacheControl: item.cacheControl,
      spaFallback: item.spaFallback,
      hideChrome: item.hideChrome,
      theme: item.theme,
      ...(item.inline ? { body: item.body } : { asset: { $asset: assetId } }),
    };

    if (existingIds.has(item.id)) {
      operations.push({
        op: "update",
        path: `${RESERVED_PAGES_COLLECTION}/${item.id}`,
        data: {
          ...data,
          ...(item.inline ? { asset: { $unset: true } } : { body: { $unset: true } }),
        },
      });
    } else {
      operations.push({
        op: "create",
        collection: RESERVED_PAGES_COLLECTION,
        id: item.id,
        data,
      });
    }
  }

  for (const stale of plan.pagesToDelete) {
    operations.push({
      op: "delete",
      path: `${RESERVED_PAGES_COLLECTION}/${stale.id}`,
    });
  }

  const ignoreHtmlErrors = manifest?.pages?.lint === false;
  for (let i = 0; i < operations.length; i += MAX_BATCH_OPS) {
    await backend.recordsMutate(auth, {
      databaseId,
      operations: operations.slice(i, i + MAX_BATCH_OPS),
      ignoreHtmlErrors,
    });
  }
}
