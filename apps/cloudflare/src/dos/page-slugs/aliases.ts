import type { RecordEnvelope } from "@flamingo/protocol";
import { isRootRoute, normalizePageRoute, routeKeysFor } from "./validation.ts";

export const PAGE_SLUG_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _page_slug_aliases (
    route TEXT PRIMARY KEY,
    page_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_page_slug_aliases_page ON _page_slug_aliases(page_id);
`;

export interface DatabasePageSlugsDependencies {
  sql: SqlStorage;
  listPagesSync(): RecordEnvelope[];
}

export interface PageAliasChange {
  oldRouteToAlias?: string;
  reclaimedRoute?: string;
}

export interface RouteConflict {
  kind: "active" | "alias";
  pageId: string;
}

/**
 * In-memory snapshot of active page routes and prior-link aliases for a single atomic write batch.
 * Loaded once at the start of a batch transaction and updated incrementally as each page op stages,
 * avoiding O(N×M) full page-body re-reads across batched page writes.
 */
export class PageSlugBatchState {
  private readonly pageRoute = new Map<string, string>();
  private readonly activeOwners = new Map<string, Set<string>>();
  private readonly aliasOwner = new Map<string, string>();
  private readonly aliasesByPage = new Map<string, Set<string>>();

  constructor(
    initialPages: ReadonlyArray<{ id: string; route: string }>,
    initialAliases: ReadonlyArray<{ route: string; pageId: string }>,
  ) {
    for (const { id, route } of initialPages) {
      this.setActiveRoute(id, route);
    }
    for (const { route, pageId } of initialAliases) {
      this.addAlias(route, pageId);
    }
  }

  /** Return the conflicting active page or alias owned by another page, or `null` if available. */
  findConflictFor(route: string, pageId: string): RouteConflict | null {
    const owners = this.activeOwners.get(route);
    if (owners) {
      for (const ownerId of owners) {
        if (ownerId !== pageId) {
          return { kind: "active", pageId: ownerId };
        }
      }
    }
    const aliasPageId = this.aliasOwner.get(route);
    if (aliasPageId && aliasPageId !== pageId) {
      return { kind: "alias", pageId: aliasPageId };
    }
    return null;
  }

  /** Record a staged create/update of `pageId` to `newRoute` plus any alias change. */
  stageWrite(pageId: string, newRoute: string | null, change?: PageAliasChange): void {
    this.clearActiveRoute(pageId);
    if (newRoute !== null) {
      this.setActiveRoute(pageId, newRoute);
    }
    if (change?.reclaimedRoute && this.aliasOwner.get(change.reclaimedRoute) === pageId) {
      this.removeAlias(change.reclaimedRoute);
    }
    if (change?.oldRouteToAlias && !isRootRoute(change.oldRouteToAlias)) {
      this.addAlias(change.oldRouteToAlias, pageId);
    }
  }

  /** Record a staged deletion of `pageId`, freeing its active route and all of its aliases. */
  stageDelete(pageId: string): void {
    this.clearActiveRoute(pageId);
    const owned = this.aliasesByPage.get(pageId);
    if (owned) {
      for (const route of owned) {
        if (this.aliasOwner.get(route) === pageId) {
          this.aliasOwner.delete(route);
        }
      }
      this.aliasesByPage.delete(pageId);
    }
  }

  private setActiveRoute(pageId: string, route: string): void {
    this.pageRoute.set(pageId, route);
    for (const key of routeKeysFor(route)) {
      let owners = this.activeOwners.get(key);
      if (!owners) {
        owners = new Set();
        this.activeOwners.set(key, owners);
      }
      owners.add(pageId);
    }
  }

  private clearActiveRoute(pageId: string): void {
    const prev = this.pageRoute.get(pageId);
    if (prev === undefined) return;
    this.pageRoute.delete(pageId);
    for (const key of routeKeysFor(prev)) {
      const owners = this.activeOwners.get(key);
      if (!owners) continue;
      owners.delete(pageId);
      if (owners.size === 0) {
        this.activeOwners.delete(key);
      }
    }
  }

  private addAlias(route: string, pageId: string): void {
    const prevOwner = this.aliasOwner.get(route);
    if (prevOwner && prevOwner !== pageId) {
      const prevSet = this.aliasesByPage.get(prevOwner);
      prevSet?.delete(route);
      if (prevSet && prevSet.size === 0) {
        this.aliasesByPage.delete(prevOwner);
      }
    }
    this.aliasOwner.set(route, pageId);
    let set = this.aliasesByPage.get(pageId);
    if (!set) {
      set = new Set();
      this.aliasesByPage.set(pageId, set);
    }
    set.add(route);
  }

  private removeAlias(route: string): void {
    const owner = this.aliasOwner.get(route);
    if (!owner) return;
    this.aliasOwner.delete(route);
    const set = this.aliasesByPage.get(owner);
    if (set) {
      set.delete(route);
      if (set.size === 0) {
        this.aliasesByPage.delete(owner);
      }
    }
  }
}

/**
 * Snapshot active page routes and `_page_slug_aliases` once for a single write transaction so
 * batched page creates/updates/deletes check uniqueness in O(1) without re-reading page bodies.
 */
export function beginPageSlugBatchSync(deps: DatabasePageSlugsDependencies): PageSlugBatchState {
  const initialPages: Array<{ id: string; route: string }> = [];
  for (const rec of deps.listPagesSync()) {
    if (typeof rec.data.route === "string" && rec.data.route.trim()) {
      initialPages.push({ id: rec.id, route: normalizePageRoute(rec.data.route) });
    }
  }
  const initialAliases = deps.sql
    .exec<{ route: string; page_id: string }>("SELECT route, page_id FROM _page_slug_aliases")
    .toArray()
    .map((row) => ({ route: row.route, pageId: row.page_id }));
  return new PageSlugBatchState(initialPages, initialAliases);
}

/** Persist alias additions and self-reclaims inside the write transaction. */
export function commitAliasChangeSync(
  sql: SqlStorage,
  pageId: string,
  change: PageAliasChange,
  nowIso: string,
): void {
  if (change.reclaimedRoute) {
    sql.exec(
      "DELETE FROM _page_slug_aliases WHERE route = ? AND page_id = ?",
      change.reclaimedRoute,
      pageId,
    );
  }
  if (change.oldRouteToAlias && !isRootRoute(change.oldRouteToAlias)) {
    sql.exec(
      `INSERT OR REPLACE INTO _page_slug_aliases (route, page_id, created_at)
       VALUES (?, ?, ?)`,
      change.oldRouteToAlias,
      pageId,
      nowIso,
    );
  }
}

/** Clean up all prior-link aliases belonging to a deleted page. */
export function deletePageAliasesSync(sql: SqlStorage, pageId: string): void {
  sql.exec("DELETE FROM _page_slug_aliases WHERE page_id = ?", pageId);
}

/** Look up the target page ID for a historical page route alias, or `null`. */
export function resolvePageAliasSync(sql: SqlStorage, rawRoute: string): string | null {
  const cleanRoute = normalizePageRoute(rawRoute);
  if (isRootRoute(cleanRoute)) return null;
  const row = sql
    .exec<{ page_id: string }>("SELECT page_id FROM _page_slug_aliases WHERE route = ?", cleanRoute)
    .toArray()[0];
  return row?.page_id ?? null;
}

/** List all prior-link alias routes currently pointing to `pageId`, oldest first. */
export function listAliasesForPageSync(sql: SqlStorage, pageId: string): string[] {
  return sql
    .exec<{ route: string }>(
      "SELECT route FROM _page_slug_aliases WHERE page_id = ? ORDER BY created_at ASC, route ASC",
      pageId,
    )
    .toArray()
    .map((row) => row.route);
}

/** List all prior-link alias routes grouped by `page_id`, oldest first per page. */
export function listAllAliasesSync(sql: SqlStorage): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const rows = sql
    .exec<{ page_id: string; route: string }>(
      "SELECT page_id, route FROM _page_slug_aliases ORDER BY created_at ASC, route ASC",
    )
    .toArray();
  for (const row of rows) {
    const list = out[row.page_id] ?? [];
    list.push(row.route);
    out[row.page_id] = list;
  }
  return out;
}

/** Clear all page slug aliases (used on database purge and checkpoint restore). */
export function purgePageAliasesSync(sql: SqlStorage): void {
  sql.exec("DELETE FROM _page_slug_aliases");
}

/** Snapshot all `_page_slug_aliases` rows for local checkpoint capture. */
export function snapshotPageAliasesSync(sql: SqlStorage): Array<Record<string, SqlStorageValue>> {
  return sql.exec("SELECT route, page_id, created_at FROM _page_slug_aliases").toArray();
}

/** Restore `_page_slug_aliases` rows from a checkpoint snapshot. */
export function restorePageAliasesSync(
  sql: SqlStorage,
  rows: ReadonlyArray<Record<string, SqlStorageValue>>,
): void {
  for (const row of rows) {
    sql.exec(
      `INSERT OR REPLACE INTO _page_slug_aliases (route, page_id, created_at)
       VALUES (?, ?, ?)`,
      row.route,
      row.page_id,
      row.created_at,
    );
  }
}
