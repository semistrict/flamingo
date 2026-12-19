import type { AuthContext, RecordEnvelope } from "@flamingo/protocol";
import type { CodeEnvGrant, CodeRunRecord, RulesDocument, StoredBinding } from "@flamingo/core";
import { DatabaseBindingsStore } from "./database-bindings.ts";
import {
  assertCommentsPageAccessSync,
  canAccessCommentsPageSync,
  resolveCommentRouteSync,
} from "./sites/comments-access.ts";
import { listPageSlugAliases, resolveSitePage } from "./sites/serving.ts";
import {
  computeSiteSummarySync,
  getSiteSummary,
  siteEntryRoute,
  siteSummaryForOrgSync,
  syncSiteSummaryToOrg,
} from "./sites/summary.ts";
import type {
  DatabaseSiteSummary,
  DatabaseSitesDependencies,
  DatabaseSitesMeta,
  ResolvedSitePage,
} from "./sites/types.ts";
import { validatePageHtmlIfNeeded } from "./sites/validation.ts";

export type {
  DatabaseSiteSummary,
  DatabaseSitesDependencies,
  DatabaseSitesMeta,
  ResolvedSitePage,
} from "./sites/types.ts";

/**
 * `flamingo:pages` static site summary, route & alias resolution, HTML validation,
 * `flamingo:comments` page-access gating, and `flamingo:bindings` delegation facade
 * for `DatabaseDO`.
 */
export class DatabaseSitesStore {
  private readonly bindings: DatabaseBindingsStore;

  constructor(private readonly deps: DatabaseSitesDependencies) {
    this.bindings = deps.bindingsStore ?? new DatabaseBindingsStore(deps);
  }

  /* ----------------------------- Page HTML Validation ----------------------------- */

  validatePageHtmlIfNeeded(
    collectionPath: string,
    data: Record<string, unknown>,
    opts?: { ignoreHtmlErrors?: boolean; assetText?: string; mimeType?: string },
  ): Promise<void> {
    return validatePageHtmlIfNeeded(this.deps, collectionPath, data, opts);
  }

  /* ----------------------------- `flamingo:comments` Page-Access Gate ----------------------------- */

  resolveCommentRouteSync(
    docPath: string,
    recordData?: Record<string, unknown> | null,
    batchState?: ReadonlyMap<string, RulesDocument | null>,
    threadRouteCache?: Map<string, string | null>,
  ): string | null {
    return resolveCommentRouteSync(this.deps, docPath, recordData, batchState, threadRouteCache);
  }

  canAccessCommentsPageSync(
    hydrated: AuthContext,
    route?: string | null,
    opts?: { cachedPages?: readonly RecordEnvelope[]; onRead?: (docPath: string) => void },
  ): boolean {
    return canAccessCommentsPageSync(this.deps, hydrated, route, opts);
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
    assertCommentsPageAccessSync(this.deps, hydrated, route, opts);
  }

  /* ----------------------------- Code & bindings (`flamingo:bindings`) ----------------------------- */

  assertBindingLoads(name: string, data: Record<string, unknown>): Promise<void> {
    return this.bindings.assertBindingLoads(name, data);
  }

  listCodeBindings(auth: AuthContext): Promise<StoredBinding[]> {
    return this.bindings.listCodeBindings(auth);
  }

  prepareCodeExecution(auth: AuthContext): Promise<CodeEnvGrant> {
    return this.bindings.prepareCodeExecution(auth);
  }

  prepareCodeConnection(auth: AuthContext): Promise<CodeEnvGrant> {
    return this.bindings.prepareCodeConnection(auth);
  }

  prepareBinding(auth: AuthContext, name: string): Promise<StoredBinding> {
    return this.bindings.prepareBinding(auth, name);
  }

  recordCodeRun(auth: AuthContext, run: CodeRunRecord): Promise<void> {
    return this.bindings.recordCodeRun(auth, run);
  }

  /* ----------------------------- `flamingo:pages` Static Site Resolution ----------------------------- */

  computeSiteSummarySync(): DatabaseSiteSummary {
    return computeSiteSummarySync(this.deps);
  }

  siteSummaryForOrgSync(): DatabaseSiteSummary {
    return siteSummaryForOrgSync(this.deps);
  }

  getSiteSummary(): Promise<DatabaseSiteSummary> {
    return getSiteSummary(this.deps);
  }

  siteEntryRoute(): Promise<string | null> {
    return siteEntryRoute(this.deps);
  }

  syncSiteSummaryToOrg(meta: Pick<DatabaseSitesMeta, "orgId" | "databaseId">): Promise<void> {
    return syncSiteSummaryToOrg(this.deps, meta);
  }

  resolveSitePage(auth: AuthContext, rawRoute: string): Promise<ResolvedSitePage | null> {
    return resolveSitePage(this.deps, auth, rawRoute);
  }

  listPageSlugAliases(auth: AuthContext, pageId?: string): Promise<Record<string, string[]>> {
    return listPageSlugAliases(this.deps, auth, pageId);
  }
}
