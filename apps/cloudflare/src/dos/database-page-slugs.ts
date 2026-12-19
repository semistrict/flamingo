import {
  beginPageSlugBatchSync,
  commitAliasChangeSync,
  deletePageAliasesSync,
  listAliasesForPageSync,
  listAllAliasesSync,
  purgePageAliasesSync,
  resolvePageAliasSync,
  restorePageAliasesSync,
  snapshotPageAliasesSync,
  type DatabasePageSlugsDependencies,
  type PageAliasChange,
  type PageSlugBatchState,
} from "./page-slugs/aliases.ts";
import {
  normalizePageWriteSync,
  type NormalizePageWriteInput,
  type NormalizePageWriteResult,
} from "./page-slugs/normalize-write.ts";

export {
  PAGE_SLUG_TABLES_SQL,
  PageSlugBatchState,
  type DatabasePageSlugsDependencies,
  type PageAliasChange,
  type RouteConflict,
} from "./page-slugs/aliases.ts";

export {
  isReservedPageSlug,
  isRootRoute,
  isValidPageSlug,
  MAX_PAGE_TITLE_LENGTH,
  normalizePageRoute,
  normalizePageTitle,
  slugifyPageTitle,
  validatePageSlugInput,
  validateSafePageRoute,
} from "./page-slugs/validation.ts";

export type {
  NormalizePageWriteInput,
  NormalizePageWriteResult,
} from "./page-slugs/normalize-write.ts";

/**
 * Per-database page slug, title normalization, and permanent prior-link alias store (`_page_slug_aliases`).
 * Keeps page routes unique across active pages and historical aliases, allows self-reclaim of a page's
 * own prior slugs, and resolves prior links for permanent redirects inside `DatabaseDO`.
 */
export class DatabasePageSlugsStore {
  constructor(private readonly deps: DatabasePageSlugsDependencies) {}

  /**
   * Snapshot active page routes and `_page_slug_aliases` once for a single write transaction so
   * batched page creates/updates/deletes check uniqueness in O(1) without re-reading page bodies.
   */
  beginBatchSync(): PageSlugBatchState {
    return beginPageSlugBatchSync(this.deps);
  }

  /**
   * Normalize optional `title`, `slug`, and `route` on a `flamingo:pages` create or update inside
   * `DatabaseDO`'s write transaction (before Security Rules authorization so rules observe the final
   * `slug` and `route`, and concurrent/batched writes cannot race).
   */
  normalizePageWriteSync(input: NormalizePageWriteInput): NormalizePageWriteResult {
    return normalizePageWriteSync(this.deps, input);
  }

  /** Persist alias additions and self-reclaims inside the write transaction. */
  commitAliasChangeSync(pageId: string, change: PageAliasChange, nowIso: string): void {
    commitAliasChangeSync(this.deps.sql, pageId, change, nowIso);
  }

  /** Clean up all prior-link aliases belonging to a deleted page. */
  deletePageSync(pageId: string): void {
    deletePageAliasesSync(this.deps.sql, pageId);
  }

  /** Look up the target page ID for a historical page route alias, or `null`. */
  resolveAliasSync(rawRoute: string): string | null {
    return resolvePageAliasSync(this.deps.sql, rawRoute);
  }

  /** List all prior-link alias routes currently pointing to `pageId`, oldest first. */
  listAliasesForPageSync(pageId: string): string[] {
    return listAliasesForPageSync(this.deps.sql, pageId);
  }

  /** List all prior-link alias routes grouped by `page_id`, oldest first per page. */
  listAllAliasesSync(): Record<string, string[]> {
    return listAllAliasesSync(this.deps.sql);
  }

  /** Clear all page slug aliases (used on database purge and checkpoint restore). */
  purgeSync(): void {
    purgePageAliasesSync(this.deps.sql);
  }

  /** Snapshot all `_page_slug_aliases` rows for local checkpoint capture. */
  snapshotAliasesSync(): Array<Record<string, SqlStorageValue>> {
    return snapshotPageAliasesSync(this.deps.sql);
  }

  /** Restore `_page_slug_aliases` rows from a checkpoint snapshot. */
  restoreAliasesSync(rows: ReadonlyArray<Record<string, SqlStorageValue>>): void {
    restorePageAliasesSync(this.deps.sql, rows);
  }
}
