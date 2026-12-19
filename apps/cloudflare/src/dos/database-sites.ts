import {
  BINDING_NAME_RE,
  doNames,
  FlamingoError,
  hasScope,
  MAX_LOG_MESSAGE_LENGTH,
  parseBindingDefinition,
  RESERVED_BINDINGS_COLLECTION,
  RESERVED_COMMENTS_COLLECTION,
  RESERVED_ENV_NAMES,
  RESERVED_PAGES_COLLECTION,
  toFlamingoError,
  type AuditActor,
  type AuthContext,
  type BindingDefinition,
  type PageThemeMode,
  type RecordEnvelope,
  type StoredObjectRef,
  type UsageMetric,
} from "@flamingo/protocol";
import {
  bindingModule,
  codeCallerOf,
  formatHtmlLintSummary,
  isAuthenticatedOrgMember,
  isDatabaseOwner,
  isHtmlPage,
  lintPageHtml,
  sha256Hex,
  type CodeEnvGrant,
  type CodeRunRecord,
  type RulesDocument,
  type StoredBinding,
} from "@flamingo/core";
import { WorkerLoaderCodeRuntime } from "../code/worker-loader-runtime.ts";
import { contentCacheControl } from "../content-cache.ts";
import type { Env } from "../env.ts";
import type { DatabaseAssetsStore } from "./database-assets.ts";
import type { DatabaseLogStore, NewLogEntry } from "./database-logs.ts";
import { isRootRoute, normalizePageRoute, type DatabasePageSlugsStore } from "./database-page-slugs.ts";
import type { DatabaseRulesStore } from "./database-rules.ts";
import type { RecordStore } from "./record-store.ts";

export interface ResolvedSitePage {
  pageId: string;
  route: string;
  title?: string;
  /** When matched via a prior page slug alias, the current canonical route (e.g. `"/new-slug"`) to 308 redirect to. */
  redirectTo?: string;
  databaseName: string;
  contentType: string;
  /** Revalidated on every use, or not stored where the page asks (see `contentCacheControl`). */
  cacheControl: string;
  /** Changes whenever the page's content can (a hash of its document's data). */
  etag: string;
  hideChrome?: boolean;
  comments?: boolean;
  themeMode?: PageThemeMode;
  body?: string;
  /** The page's file, and the key to read it with (for the Worker serving the page only). */
  object?: StoredObjectRef;
}

export interface DatabaseSiteSummary {
  hasSite: boolean;
  siteRoute: string | null;
  siteUpdatedAt: string | null;
  siteRevision: string | null;
}

export interface DatabaseSitesMeta {
  orgId: string;
  databaseId: string;
  name: string;
}

export interface DatabaseSitesDependencies {
  /** Worker bindings for OrgDO site-summary sync and Dynamic Worker Loader (`LOADER`). */
  env: Env;
  /** Document store for reading `flamingo:pages` and `flamingo:bindings`. */
  records: Pick<RecordStore, "whereSync">;
  /** Assets sub-store for MIME lookup, HTML asset reading, and R2 page asset resolution. */
  assetsStore: Pick<DatabaseAssetsStore, "getAssetMimeTypeSync" | "resolveAssetForPage" | "readTextIfEditable">;
  /** Page slug alias sub-store for prior-link redirects and alias listing. */
  pageSlugs: Pick<DatabasePageSlugsStore, "resolveAliasSync" | "listAliasesForPageSync" | "listAllAliasesSync">;
  /** Security Rules sub-store for page `get`/`list` and binding `invoke` authorization. */
  rulesStore: Pick<DatabaseRulesStore, "rules">;
  /** Database log store for recording code and binding execution runs. */
  logs: Pick<DatabaseLogStore, "append">;
  /** Narrow DatabaseDO metadata, auth, record, quota, and metering callbacks. */
  getMetaValue(key: string): string | null;
  getMetaOrThrow(): DatabaseSitesMeta;
  assertOrg(auth: AuthContext): DatabaseSitesMeta;
  hydrateAuth(auth: AuthContext): AuthContext;
  actorFromAuth(auth: AuthContext): AuditActor;
  hydrateLiveParticipants(record: RecordEnvelope): RecordEnvelope;
  getRecordSync(docPath: string): RecordEnvelope | null;
  ensureQuota(meta: Pick<DatabaseSitesMeta, "orgId" | "databaseId">, neededOps: number): Promise<void>;
  chargeUsageSync(auth: AuthContext, metric: UsageMetric, units: number, deductFromOpLease?: boolean): number;
}

/**
 * `flamingo:pages` static site summary, route & alias resolution, HTML validation,
 * `flamingo:comments` page-access gating, and `flamingo:bindings` stored code bindings
 * sub-store for `DatabaseDO`.
 */
export class DatabaseSitesStore {
  constructor(private readonly deps: DatabaseSitesDependencies) {}

  /* ----------------------------- Page HTML Validation ----------------------------- */

  /**
   * Lint and validate HTML pages written to `flamingo:pages` (inline `body` or `$asset`-backed HTML).
   * Rejects with structured diagnostics unless `ignoreHtmlErrors` is explicitly set.
   */
  async validatePageHtmlIfNeeded(
    collectionPath: string,
    data: Record<string, unknown>,
    opts?: { ignoreHtmlErrors?: boolean; assetText?: string; mimeType?: string },
  ): Promise<void> {
    if (opts?.ignoreHtmlErrors || collectionPath !== RESERVED_PAGES_COLLECTION) return;

    const route = typeof data.route === "string" ? data.route : undefined;
    const contentType = typeof data.contentType === "string" ? data.contentType : undefined;
    if (!isHtmlPage({ contentType, route, mimeType: opts?.mimeType })) return;

    let html: string | null = null;
    if (opts?.assetText !== undefined) {
      html = opts.assetText;
    } else if (typeof data.body === "string") {
      html = data.body;
    } else if (data.asset && typeof data.asset === "object" && !Array.isArray(data.asset)) {
      const assetId = (data.asset as Record<string, unknown>).$asset;
      if (typeof assetId === "string") {
        html = await this.deps.assetsStore.readTextIfEditable(assetId);
      }
    }

    if (html === null) return;
    const lint = lintPageHtml(html);
    if (!lint.valid) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `HTML validation failed for page '${route ?? "(unknown)"}':\n${formatHtmlLintSummary(lint.errors, route)}`,
        {
          details: {
            route: route ?? null,
            errors: lint.errors,
            warnings: lint.warnings,
          },
          hint: "Fix the HTML lint errors above, or pass ignoreHtmlErrors: true (CLI: --no-lint) to override and publish anyway.",
        },
      );
    }
  }

  /* ----------------------------- `flamingo:comments` Page-Access Gate ----------------------------- */

  private findSitePageForRouteSync(
    pages: readonly RecordEnvelope[],
    rawRoute: string,
  ): RecordEnvelope | null {
    const cleanRoute = normalizePageRoute(rawRoute);
    const candidates = cleanRoute === "/" ? ["/", "/index.html"] : [cleanRoute, `${cleanRoute}/index.html`];
    for (const targetRoute of candidates) {
      const hit = pages.find(
        (page) => typeof page.data.route === "string" && normalizePageRoute(page.data.route) === targetRoute,
      );
      if (hit) return hit;
    }
    return pages.find((page) => page.data.spaFallback === true) ?? null;
  }

  resolveCommentRouteSync(
    docPath: string,
    recordData?: Record<string, unknown> | null,
    batchState?: ReadonlyMap<string, RulesDocument | null>,
    threadRouteCache?: Map<string, string | null>,
  ): string | null {
    const segs = docPath.replace(/^\/+|\/+$/g, "").split("/");
    if (segs.length < 2 || segs[0] !== RESERVED_COMMENTS_COLLECTION) return null;
    const threadId = segs[1]!;
    if (segs.length === 2) {
      const route = typeof recordData?.route === "string" ? recordData.route : null;
      threadRouteCache?.set(threadId, route);
      return route;
    }
    if (threadRouteCache?.has(threadId)) return threadRouteCache.get(threadId)!;
    const threadPath = `${RESERVED_COMMENTS_COLLECTION}/${threadId}`;
    const thread = batchState?.has(threadPath)
      ? batchState.get(threadPath)
      : this.deps.getRecordSync(threadPath);
    const route = typeof thread?.data?.route === "string" ? thread.data.route : null;
    threadRouteCache?.set(threadId, route);
    return route;
  }

  canAccessCommentsPageSync(
    hydrated: AuthContext,
    route?: string | null,
    opts?: { cachedPages?: readonly RecordEnvelope[]; onRead?: (docPath: string) => void },
  ): boolean {
    if (!isAuthenticatedOrgMember(hydrated)) return false;
    if (isDatabaseOwner(hydrated) || Boolean(hydrated.bindingId)) return true;

    const pages = opts?.cachedPages ?? this.deps.records.whereSync("collection_path = ?", [RESERVED_PAGES_COLLECTION]);
    const rules = this.deps.rulesStore.rules();
    const canGetPage = (page: RecordEnvelope): boolean => {
      opts?.onRead?.(page.path);
      return rules.authorize({
        method: "get",
        path: page.path,
        auth: hydrated,
        resource: this.deps.hydrateLiveParticipants(page),
        ...(opts?.onRead ? { onRead: opts.onRead } : {}),
      }).allowed;
    };
    const canListPages = (): boolean => {
      try {
        rules.assertQueryAllowed({
          auth: hydrated,
          scope: RESERVED_PAGES_COLLECTION,
          collectionPath: RESERVED_PAGES_COLLECTION,
          documents: [],
          query: {},
          ...(opts?.onRead ? { onRead: opts.onRead } : {}),
        });
        return true;
      } catch {
        return false;
      }
    };

    if (route) {
      const matched = this.findSitePageForRouteSync(pages, route);
      if (matched) return canGetPage(matched);
    }
    if (pages.length > 0) return pages.some(canGetPage);
    return canListPages();
  }

  assertCommentsPageAccessSync(
    hydrated: AuthContext,
    route?: string | null,
    opts?: {
      path?: string;
      method?: string;
      cachedPages?: readonly RecordEnvelope[];
      onRead?: (docPath: string) => void;
      hint?: string;
    },
  ): void {
    if (this.canAccessCommentsPageSync(hydrated, route, opts)) return;
    const targetPath = opts?.path ?? RESERVED_COMMENTS_COLLECTION;
    const method = opts?.method ?? "read";
    throw new FlamingoError(
      "RULE_DENIED",
      `Operation '${method}' on '${targetPath}' denied: caller cannot read the corresponding page in '${RESERVED_PAGES_COLLECTION}'.`,
      {
        details: {
          path: targetPath,
          method,
          ...(route ? { route } : {}),
        },
        ...(opts?.hint ? { hint: opts.hint } : {}),
      },
    );
  }

  /* ----------------------------- Code & bindings (`flamingo:bindings`) ----------------------------- */

  /** Refuse (`INVALID_QUERY`) a `flamingo:bindings` document that is not a binding, or whose module does not load as one. */
  async assertBindingLoads(name: string, data: Record<string, unknown>): Promise<void> {
    const definition = parseBindingDefinition(name, data);
    const meta = this.deps.getMetaOrThrow();
    const runtime = new WorkerLoaderCodeRuntime(this.deps.env.LOADER, `${meta.orgId}/${meta.databaseId}`);
    // Keyed like every load of it, so what compiling it produced is there for its runs.
    const inspected = await runtime.inspect(await bindingModule(definition.source));
    if ("thrown" in inspected) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Binding '${name}' does not load: ${inspected.thrown.name}: ${inspected.thrown.message}`,
        {
          details: { binding: name, ...(inspected.thrown.stack ? { stack: inspected.thrown.stack } : {}) },
          hint: "A binding's source is one TypeScript (or JavaScript) module whose default export is a class with at least one method; it can import cloudflare:workers, nothing else.",
        },
      );
    }
  }

  /** The binding stored at `record`, or `null` when the document is not a valid binding (written before validation, or by a restore). */
  private storedBindingSync(record: RecordEnvelope): BindingDefinition | null {
    try {
      return parseBindingDefinition(record.id, record.data);
    } catch {
      return null;
    }
  }

  /** Every valid stored binding, in name order, with its document. */
  private storedBindingsSync(): Array<{ binding: StoredBinding; record: RecordEnvelope }> {
    return this.deps.records
      .whereSync("collection_path = ?", [RESERVED_BINDINGS_COLLECTION], { orderBy: "path" })
      .flatMap((record) => {
        const definition = this.storedBindingSync(record);
        return definition ? [{ binding: { name: record.id, definition }, record }] : [];
      });
  }

  /** The stored bindings this caller may use from `code_execute` code (`allow invoke` on `/flamingo:bindings/{name}`), whole. */
  async listCodeBindings(auth: AuthContext): Promise<StoredBinding[]> {
    this.deps.assertOrg(auth);
    return this.listCodeBindingsSync(this.deps.hydrateAuth({ ...auth, bindingId: null }));
  }

  private listCodeBindingsSync(hydrated: AuthContext): StoredBinding[] {
    const rules = this.deps.rulesStore.rules();
    return this.storedBindingsSync()
      .filter(({ record }) =>
        rules.authorize({ method: "invoke", path: record.path, auth: hydrated, resource: record }).allowed,
      )
      .map(({ binding }) => binding);
  }

  /**
   * Authorize a `code_execute` run: the credential reads (`data:read`) and quota remains. Counts
   * one `code.execute`. Returns who it runs for, the bindings its code may use (`allow invoke`),
   * and every binding (what bindings themselves may use: they are trusted server code).
   */
  async prepareCodeExecution(auth: AuthContext): Promise<CodeEnvGrant> {
    const meta = this.deps.assertOrg(auth);
    const hydrated = this.deps.hydrateAuth({ ...auth, bindingId: null });
    const grant = this.codeEnvGrantSync(hydrated);
    await this.deps.ensureQuota(meta, 1);
    this.deps.chargeUsageSync(hydrated, "code.execute", 1);
    return grant;
  }

  /**
   * Authorize a page's or client's `env` (`env()` on its database capability) as a run is
   * authorized, without counting one: each binding it starts counts (`prepareBinding`).
   */
  async prepareCodeConnection(auth: AuthContext): Promise<CodeEnvGrant> {
    this.deps.assertOrg(auth);
    return this.codeEnvGrantSync(this.deps.hydrateAuth({ ...auth, bindingId: null }));
  }

  /** `env` for `hydrated`, which must read (`data:read`): who it is, its bindings (`allow invoke`), and every binding. */
  private codeEnvGrantSync(hydrated: AuthContext): CodeEnvGrant {
    if (!hasScope(hydrated, "data:read")) {
      throw new FlamingoError("FORBIDDEN_SCOPE", "Using a database's env (code, bindings) needs the 'data:read' scope.", {
        details: { requiredScope: "data:read" },
      });
    }
    return {
      caller: codeCallerOf(hydrated),
      bindings: this.listCodeBindingsSync(hydrated).map((b) => b.name),
      allBindings: this.storedBindingsSync().map(({ binding }) => binding.name),
    };
  }

  /**
   * Start binding `name` for a run of `auth`'s: it exists and quota remains (no rules: who may
   * use it from code was settled when the run started, and bindings are trusted). Counts one
   * `binding.open`.
   */
  async prepareBinding(auth: AuthContext, name: string): Promise<StoredBinding> {
    const meta = this.deps.assertOrg(auth);
    const record =
      BINDING_NAME_RE.test(name) && !RESERVED_ENV_NAMES.has(name)
        ? this.deps.getRecordSync(`${RESERVED_BINDINGS_COLLECTION}/${name}`)
        : null;
    const definition = record ? this.storedBindingSync(record) : null;
    if (!record || !definition) {
      throw new FlamingoError("NOT_FOUND", `This database has no binding '${name}'.`, {
        details: { binding: name },
        hint: "List what env holds with code_describe({ databaseId }).",
      });
    }
    await this.deps.ensureQuota(meta, 1);
    this.deps.chargeUsageSync(this.deps.hydrateAuth(auth), "binding.open", 1);
    return { name, definition };
  }

  /** Add a finished run (of `code_execute` code, or of one binding instance) to the log: its console output, and its failure. */
  async recordCodeRun(auth: AuthContext, run: CodeRunRecord): Promise<void> {
    this.deps.assertOrg(auth);
    const actor = this.deps.actorFromAuth(this.deps.hydrateAuth(auth));
    const route = run.binding ?? "code_execute";
    const details = { durationMs: run.durationMs };
    const entries: NewLogEntry[] = run.logs.map((line) => ({
      level: line.level,
      source: "code",
      message: line.message.slice(0, MAX_LOG_MESSAGE_LENGTH),
      route,
      actor,
      details,
    }));
    if (run.droppedLogs > 0) {
      entries.push({
        level: "warn",
        source: "code",
        message: `${run.droppedLogs} more console ${run.droppedLogs === 1 ? "line was" : "lines were"} not kept (a run keeps ${run.logs.length}).`,
        route,
        actor,
        details,
      });
    }
    if (!run.ok && run.error) {
      entries.push({
        level: "error",
        source: "code",
        message: `${run.binding ? `Starting ${run.binding}` : "code_execute"} failed: ${run.error.message}`.slice(
          0,
          MAX_LOG_MESSAGE_LENGTH,
        ),
        code: run.error.code,
        route,
        actor,
        details,
      });
    }
    this.deps.logs.append(entries);
  }

  /* ----------------------------- `flamingo:pages` Static Site Resolution ----------------------------- */

  computeSiteSummarySync(): DatabaseSiteSummary {
    const pages = this.deps.records.whereSync("collection_path = ?", [RESERVED_PAGES_COLLECTION], { orderBy: "id ASC" });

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
        assetMimeType = this.deps.assetsStore.getAssetMimeTypeSync(assetObj.$asset);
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
  siteSummaryForOrgSync(): DatabaseSiteSummary {
    const summary = this.computeSiteSummarySync();
    return summary.siteRoute === "/" ? summary : { ...summary, siteRoute: null };
  }

  /** The site summary for the organization (see {@link siteSummaryForOrgSync}). */
  async getSiteSummary(): Promise<DatabaseSiteSummary> {
    if (!this.deps.getMetaValue("database_id")) {
      return { hasSite: false, siteRoute: null, siteUpdatedAt: null, siteRevision: null };
    }
    return this.siteSummaryForOrgSync();
  }

  /** The route the site opens at (for the Worker rendering its preview; never stored outside this database). */
  async siteEntryRoute(): Promise<string | null> {
    if (!this.deps.getMetaValue("database_id")) return null;
    return this.computeSiteSummarySync().siteRoute;
  }

  async syncSiteSummaryToOrg(meta: Pick<DatabaseSitesMeta, "orgId" | "databaseId">): Promise<void> {
    const summary = this.siteSummaryForOrgSync();
    try {
      await this.deps.env.ORG_DO.getByName(doNames.org(meta.orgId)).setDatabaseSiteInfo({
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

  async resolveSitePage(auth: AuthContext, rawRoute: string): Promise<ResolvedSitePage | null> {
    const meta = this.deps.assertOrg(auth);
    const hydrated = this.deps.hydrateAuth(auth);
    await this.deps.ensureQuota(meta, 1);

    const cleanRoute = normalizePageRoute(rawRoute);
    const candidates = cleanRoute === "/" ? ["/", "/index.html"] : [cleanRoute, `${cleanRoute}/index.html`];

    const pages = this.deps.records.whereSync("collection_path = ?", [RESERVED_PAGES_COLLECTION]);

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
        aliasPageId = this.deps.pageSlugs.resolveAliasSync(candidate);
        if (aliasPageId) break;
      }
      if (aliasPageId) {
        const aliasTarget = pages.find((page) => page.id === aliasPageId) ?? null;
        if (aliasTarget) {
          const targetRec = this.deps.hydrateLiveParticipants(aliasTarget);
          const targetData = targetRec.data;
          const targetRoute =
            typeof targetData.route === "string" && targetData.route.trim()
              ? normalizePageRoute(targetData.route)
              : "/";
          if (candidates.includes(targetRoute)) {
            matched = aliasTarget;
          } else {
            this.deps.chargeUsageSync(hydrated, "op.read", 1);
            const rules = this.deps.rulesStore.rules();
            rules.assertAllowed({ method: "get", path: targetRec.path, auth: hydrated, resource: targetRec });
            const title =
              typeof targetData.title === "string" && targetData.title.trim() ? targetData.title.trim() : undefined;
            const assetObj = targetData.asset as { $asset?: string } | undefined;
            const assetMimeType =
              assetObj && typeof assetObj.$asset === "string"
                ? this.deps.assetsStore.getAssetMimeTypeSync(assetObj.$asset)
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
    const matchedRec = matched ? this.deps.hydrateLiveParticipants(matched) : null;

    this.deps.chargeUsageSync(hydrated, "op.read", 1);
    if (!matchedRec) return null;

    const rules = this.deps.rulesStore.rules();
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
    const themeMode: PageThemeMode | undefined =
      data.theme === "none" || data.theme === "flamingo" ? data.theme : undefined;

    // Serve R2-backed $asset if present
    const assetObj = data.asset as { $asset?: string } | undefined;
    if (assetObj && typeof assetObj.$asset === "string") {
      const resolved = await this.deps.assetsStore.resolveAssetForPage(assetObj.$asset);
      if (!resolved) return null;
      return {
        pageId: matchedRec.id,
        route,
        ...(title ? { title } : {}),
        databaseName: meta.name,
        contentType: typeof data.contentType === "string" ? data.contentType : resolved.mimeType,
        cacheControl,
        etag,
        ...(hideChrome ? { hideChrome: true } : {}),
        ...(commentsDisabled ? { comments: false } : {}),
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
      ...(hideChrome ? { hideChrome: true } : {}),
      ...(commentsDisabled ? { comments: false } : {}),
      ...(themeMode ? { themeMode } : {}),
      body: typeof data.body === "string" ? data.body : "",
    };
  }

  /**
   * List prior-link redirect aliases (`_page_slug_aliases`) grouped by page ID, filtered to pages
   * the caller is allowed to `get` under Security Rules (never leaks aliases of private pages).
   */
  async listPageSlugAliases(auth: AuthContext, pageId?: string): Promise<Record<string, string[]>> {
    this.deps.assertOrg(auth);
    const hydrated = this.deps.hydrateAuth(auth);
    const rules = this.deps.rulesStore.rules();
    const raw: Record<string, string[]> = pageId
      ? { [pageId]: this.deps.pageSlugs.listAliasesForPageSync(pageId) }
      : this.deps.pageSlugs.listAllAliasesSync();

    const filtered: Record<string, string[]> = {};
    for (const [id, aliases] of Object.entries(raw)) {
      if (aliases.length === 0) continue;
      const docPath = `${RESERVED_PAGES_COLLECTION}/${id}`;
      const rec = this.deps.getRecordSync(docPath);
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
