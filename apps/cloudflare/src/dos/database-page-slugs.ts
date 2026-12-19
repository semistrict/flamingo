import {
  appendSlugSuffix,
  FlamingoError,
  MAX_SLUG_LENGTH,
  RESERVED_PAGES_COLLECTION,
  SLUG_PATTERN,
  type RecordEnvelope,
} from "@flamingo/protocol";

export const PAGE_SLUG_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _page_slug_aliases (
    route TEXT PRIMARY KEY,
    page_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_page_slug_aliases_page ON _page_slug_aliases(page_id);
`;

export const MAX_PAGE_TITLE_LENGTH = 200;
const MAX_COLLISION_ATTEMPTS = 1000;

/**
 * Only internal Flamingo site/sandbox route prefixes are reserved as page slugs.
 * Page slugs live under the database's base URL, so ordinary words like `settings`,
 * `docs`, `admin`, `help`, `status`, `billing`, `login`, `teams`, and `about` are allowed.
 */
const RESERVED_PAGE_SLUGS: ReadonlySet<string> = new Set([
  "__flamingo",
  "sandbox",
  "sandbox-ext",
]);

export interface DatabasePageSlugsDependencies {
  sql: SqlStorage;
  listPagesSync(): RecordEnvelope[];
}

export interface PageAliasChange {
  oldRouteToAlias?: string;
  reclaimedRoute?: string;
}

export interface NormalizePageWriteInput {
  pageId: string;
  data: Record<string, unknown>;
  before: RecordEnvelope | null;
  rawPatch?: Record<string, unknown>;
  stagedPages: ReadonlyMap<string, RecordEnvelope | null>;
  pendingAliases?: ReadonlyMap<string, string>;
  pendingReclaimed?: ReadonlySet<string>;
}

export interface NormalizePageWriteResult {
  data: Record<string, unknown>;
  oldRouteToAlias?: string;
  reclaimedRoute?: string;
}

/** True when `slug` collides with an internal Flamingo site/sandbox prefix. */
export function isReservedPageSlug(slug: string): boolean {
  const normalized = slug.trim().toLowerCase();
  if (!normalized) return false;
  return RESERVED_PAGE_SLUGS.has(normalized);
}

/** True when `slug` matches {@link SLUG_PATTERN} and is not an internal page prefix. */
export function isValidPageSlug(slug: string): boolean {
  return typeof slug === "string" && SLUG_PATTERN.test(slug) && !isReservedPageSlug(slug);
}

/** Validate and normalize a user-supplied page slug. */
export function validatePageSlugInput(rawSlug: string): string {
  const slug = rawSlug.trim().toLowerCase();
  if (isReservedPageSlug(slug)) {
    const cleanBase = slug.replace(/^_+/, "") || "page";
    throw new FlamingoError("INVALID_QUERY", `The page slug '${slug}' is reserved by Flamingo.`, {
      details: { slug },
      hint: `Choose a different page slug (for example, '${appendSlugSuffix(cleanBase, "page")}').`,
    });
  }
  if (!SLUG_PATTERN.test(slug)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid page slug '${rawSlug}': must be 1-${MAX_SLUG_LENGTH} lowercase letters, digits, or hyphens, starting and ending with a letter or digit.`,
      {
        details: { slug: rawSlug },
        hint: "Use lowercase letters, numbers, and hyphens only (for example, 'q4-roadmap' or 'meeting-notes').",
      },
    );
  }
  return slug;
}

/** Convert an arbitrary page title into a clean, non-reserved page slug. */
export function slugifyPageTitle(title: string): string {
  const ascii = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

  let slug = ascii
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/g, "");

  if (!slug) {
    slug = "page";
  }

  if (isReservedPageSlug(slug)) {
    slug = appendSlugSuffix(slug, "page");
  }

  if (!isValidPageSlug(slug)) {
    slug = "page";
  }

  return slug;
}

/** Normalize a page route: collapse repeated slashes, ensure leading `/`, strip trailing `/` except `"/"`. */
export function normalizePageRoute(rawRoute: string): string {
  const collapsed = rawRoute.trim().replace(/\/{2,}/g, "/");
  if (!collapsed || collapsed === "/") return "/";
  const withLeading = collapsed.startsWith("/") ? collapsed : `/${collapsed}`;
  const stripped = withLeading.replace(/\/+$/g, "");
  return stripped || "/";
}

/** True for site root routes (`"/"` or `"/index.html"`). */
export function isRootRoute(route: string): boolean {
  const normalized = normalizePageRoute(route);
  return normalized === "/" || normalized === "/index.html";
}

/** Validate and trim an optional page `title`. Empty/whitespace-only strings normalize to `undefined`. */
export function normalizePageTitle(rawTitle: unknown): string | undefined {
  if (rawTitle === undefined) return undefined;
  if (typeof rawTitle !== "string") {
    throw new FlamingoError("INVALID_QUERY", "Page 'title' must be a string.", {
      hint: `Provide a string title up to ${MAX_PAGE_TITLE_LENGTH} characters, or omit 'title'.`,
    });
  }
  const trimmed = rawTitle.trim();
  if (trimmed.length > MAX_PAGE_TITLE_LENGTH) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Page 'title' must be at most ${MAX_PAGE_TITLE_LENGTH} characters (received ${trimmed.length}).`,
      {
        details: { maxLength: MAX_PAGE_TITLE_LENGTH, length: trimmed.length },
        hint: `Shorten the page title to ${MAX_PAGE_TITLE_LENGTH} characters or fewer.`,
      },
    );
  }
  return trimmed.length > 0 ? trimmed : undefined;
}

function assertRouteConsistentWithSlug(slug: string, rawRoute: string): string {
  const normalizedRoute = normalizePageRoute(rawRoute);
  if (isRootRoute(normalizedRoute)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `A root page ('/' or '/index.html') cannot also set a custom slug ('${slug}').`,
      {
        details: { route: normalizedRoute, slug },
        hint: "Omit 'slug' for root pages, or omit 'route' / set 'route' to '/" + slug + "'.",
      },
    );
  }
  const expectedRoute = `/${slug}`;
  if (normalizedRoute !== expectedRoute) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Page 'route' ('${normalizedRoute}') and 'slug' ('${slug}') conflict: expected route '${expectedRoute}'.`,
      {
        details: { route: normalizedRoute, slug, expectedRoute },
        hint: `Set 'route' to '${expectedRoute}', or omit 'route' and let 'slug' control the page URL.`,
      },
    );
  }
  return expectedRoute;
}

function singleSegmentSlugOf(route: string): string | null {
  if (!route.startsWith("/") || route === "/") return null;
  const segment = route.slice(1);
  if (segment.includes("/")) return null;
  return isValidPageSlug(segment) ? segment : null;
}

/**
 * Per-database page slug, title normalization, and permanent prior-link alias store (`_page_slug_aliases`).
 * Keeps page routes unique across active pages and historical aliases, allows self-reclaim of a page's
 * own prior slugs, and resolves prior links for permanent redirects inside `DatabaseDO`.
 */
export class DatabasePageSlugsStore {
  constructor(private readonly deps: DatabasePageSlugsDependencies) {}

  /**
   * Normalize optional `title`, `slug`, and `route` on a `flamingo:pages` create or update inside
   * `DatabaseDO`'s write transaction (before Security Rules authorization so rules observe the final
   * `slug` and `route`, and concurrent/batched writes cannot race).
   */
  normalizePageWriteSync(input: NormalizePageWriteInput): NormalizePageWriteResult {
    const { pageId, before, rawPatch, stagedPages, pendingAliases, pendingReclaimed } = input;
    const nextData: Record<string, unknown> = { ...input.data };

    // 1. Validate and normalize optional `title`.
    if ("title" in nextData) {
      const normalizedTitle = normalizePageTitle(nextData.title);
      if (normalizedTitle === undefined) {
        delete nextData.title;
      } else {
        nextData.title = normalizedTitle;
      }
    }
    const title = typeof nextData.title === "string" ? nextData.title : undefined;

    const occupiedByOthers = this.computeOccupiedByOthersSync(
      pageId,
      stagedPages,
      pendingAliases,
      pendingReclaimed,
    );

    // 2. CREATE (`before === null`)
    if (before === null) {
      if (nextData.slug !== undefined && typeof nextData.slug !== "string") {
        throw new FlamingoError("INVALID_QUERY", "Page 'slug' must be a string.", {
          hint: "Provide a lowercase slug (for example, 'q4-roadmap') or omit 'slug'.",
        });
      }
      const hasSlug = typeof nextData.slug === "string" && nextData.slug.trim().length > 0;
      if (!hasSlug && "slug" in nextData) {
        delete nextData.slug;
      }

      const hasRoute = typeof nextData.route === "string" && nextData.route.trim().length > 0;

      if (hasSlug) {
        const slug = validatePageSlugInput(nextData.slug as string);
        const route = hasRoute
          ? assertRouteConsistentWithSlug(slug, nextData.route as string)
          : `/${slug}`;
        this.assertRouteAvailable(route, occupiedByOthers, slug);
        nextData.slug = slug;
        nextData.route = route;
      } else if (!hasRoute && title) {
        const base = slugifyPageTitle(title);
        const candidate = this.findAvailableSlug(base, pageId, occupiedByOthers);
        nextData.slug = candidate;
        nextData.route = `/${candidate}`;
      } else if (hasRoute) {
        // Keep `data.route` untouched (preserves `/`, `/index.html`, `/app.js`, `/posters/wave-1.png`, etc.).
        const normalizedRoute = normalizePageRoute(nextData.route as string);
        if (!isRootRoute(normalizedRoute)) {
          this.assertRouteAvailable(normalizedRoute, occupiedByOthers);
        }
      }

      return { data: nextData };
    }

    // 3. UPDATE (`before !== null`)
    const oldRoute =
      typeof before.data.route === "string" && before.data.route.trim().length > 0
        ? normalizePageRoute(before.data.route)
        : null;
    const oldSlug = typeof before.data.slug === "string" ? before.data.slug : null;

    // If an earlier op in the same atomic batch auto-generated `slug`/`route` on this page
    // (after Phase 1 prepared the patch), carry them forward unless this patch overwrites them.
    if (rawPatch && !("slug" in rawPatch) && before.data.slug !== undefined) {
      nextData.slug = before.data.slug;
    }
    if (rawPatch && !("route" in rawPatch) && before.data.route !== undefined) {
      nextData.route = before.data.route;
    }

    const currentNormalizedRoute =
      typeof nextData.route === "string" && nextData.route.trim().length > 0
        ? normalizePageRoute(nextData.route)
        : null;

    const slugExplicit = rawPatch ? "slug" in rawPatch : nextData.slug !== oldSlug;
    const routeExplicit = rawPatch ? "route" in rawPatch : currentNormalizedRoute !== oldRoute;

    if (slugExplicit && !routeExplicit) {
      if (nextData.slug === undefined) {
        // Explicitly unset (`{ $unset: true }`): keep existing `route` as-is.
      } else if (typeof nextData.slug !== "string") {
        throw new FlamingoError("INVALID_QUERY", "Page 'slug' must be a string.", {
          hint: "Provide a lowercase slug (for example, 'q4-roadmap') or unset it with { $unset: true }.",
        });
      } else {
        const newSlug = validatePageSlugInput(nextData.slug);
        nextData.slug = newSlug;
        nextData.route = `/${newSlug}`;
      }
    } else if (slugExplicit && routeExplicit) {
      if (nextData.slug === undefined) {
        if (nextData.route !== undefined) {
          if (typeof nextData.route !== "string" || nextData.route.trim().length === 0) {
            throw new FlamingoError("INVALID_QUERY", "Page 'route' must be a non-empty string.");
          }
          nextData.route = normalizePageRoute(nextData.route);
        }
      } else if (typeof nextData.slug !== "string") {
        throw new FlamingoError("INVALID_QUERY", "Page 'slug' must be a string.");
      } else {
        const newSlug = validatePageSlugInput(nextData.slug);
        if (nextData.route === undefined) {
          nextData.slug = newSlug;
          nextData.route = `/${newSlug}`;
        } else if (typeof nextData.route !== "string" || nextData.route.trim().length === 0) {
          throw new FlamingoError("INVALID_QUERY", "Page 'route' must be a non-empty string.");
        } else {
          const consistentRoute = assertRouteConsistentWithSlug(newSlug, nextData.route);
          nextData.slug = newSlug;
          nextData.route = consistentRoute;
        }
      }
    } else if (routeExplicit && !slugExplicit) {
      if (nextData.route === undefined) {
        // Route was unset; clear stale slug so it never lies about the route.
        delete nextData.slug;
      } else if (typeof nextData.route !== "string" || nextData.route.trim().length === 0) {
        throw new FlamingoError("INVALID_QUERY", "Page 'route' must be a non-empty string.");
      } else {
        const normalizedRoute = normalizePageRoute(nextData.route);
        nextData.route = normalizedRoute;
        if (oldSlug !== null && nextData.slug === oldSlug && normalizedRoute !== `/${oldSlug}`) {
          const syncedSlug = singleSegmentSlugOf(normalizedRoute);
          if (syncedSlug) {
            nextData.slug = syncedSlug;
          } else {
            delete nextData.slug;
          }
        }
      }
    }

    const newRoute =
      typeof nextData.route === "string" && nextData.route.trim().length > 0
        ? normalizePageRoute(nextData.route)
        : null;

    let oldRouteToAlias: string | undefined;
    let reclaimedRoute: string | undefined;

    if (newRoute !== oldRoute) {
      if (newRoute !== null) {
        const suggestedSlug = typeof nextData.slug === "string" ? nextData.slug : undefined;
        this.assertRouteAvailable(newRoute, occupiedByOthers, suggestedSlug);
        reclaimedRoute = newRoute;
        if (oldRoute !== null && !isRootRoute(oldRoute)) {
          oldRouteToAlias = oldRoute;
        }
      }
    }

    return {
      data: nextData,
      ...(oldRouteToAlias ? { oldRouteToAlias } : {}),
      ...(reclaimedRoute ? { reclaimedRoute } : {}),
    };
  }

  /** Persist alias additions and self-reclaims inside the write transaction. */
  commitAliasChangeSync(pageId: string, change: PageAliasChange, nowIso: string): void {
    if (change.reclaimedRoute) {
      this.deps.sql.exec(
        "DELETE FROM _page_slug_aliases WHERE route = ? AND page_id = ?",
        change.reclaimedRoute,
        pageId,
      );
    }
    if (change.oldRouteToAlias && !isRootRoute(change.oldRouteToAlias)) {
      this.deps.sql.exec(
        `INSERT OR REPLACE INTO _page_slug_aliases (route, page_id, created_at)
         VALUES (?, ?, ?)`,
        change.oldRouteToAlias,
        pageId,
        nowIso,
      );
    }
  }

  /** Clean up all prior-link aliases belonging to a deleted page. */
  deletePageSync(pageId: string): void {
    this.deps.sql.exec("DELETE FROM _page_slug_aliases WHERE page_id = ?", pageId);
  }

  /** Look up the target page ID for a historical page route alias, or `null`. */
  resolveAliasSync(rawRoute: string): string | null {
    const cleanRoute = normalizePageRoute(rawRoute);
    if (isRootRoute(cleanRoute)) return null;
    const row = this.deps.sql
      .exec<{ page_id: string }>("SELECT page_id FROM _page_slug_aliases WHERE route = ?", cleanRoute)
      .toArray()[0];
    return row?.page_id ?? null;
  }

  /** List all prior-link alias routes currently pointing to `pageId`, oldest first. */
  listAliasesForPageSync(pageId: string): string[] {
    return this.deps.sql
      .exec<{ route: string }>(
        "SELECT route FROM _page_slug_aliases WHERE page_id = ? ORDER BY created_at ASC, route ASC",
        pageId,
      )
      .toArray()
      .map((row) => row.route);
  }

  /** List all prior-link alias routes grouped by `page_id`, oldest first per page. */
  listAllAliasesSync(): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    const rows = this.deps.sql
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
  purgeSync(): void {
    this.deps.sql.exec("DELETE FROM _page_slug_aliases");
  }

  /** Snapshot all `_page_slug_aliases` rows for local checkpoint capture. */
  snapshotAliasesSync(): Array<Record<string, SqlStorageValue>> {
    return this.deps.sql.exec("SELECT route, page_id, created_at FROM _page_slug_aliases").toArray();
  }

  /** Restore `_page_slug_aliases` rows from a checkpoint snapshot. */
  restoreAliasesSync(rows: ReadonlyArray<Record<string, SqlStorageValue>>): void {
    for (const row of rows) {
      this.deps.sql.exec(
        `INSERT OR REPLACE INTO _page_slug_aliases (route, page_id, created_at)
         VALUES (?, ?, ?)`,
        row.route,
        row.page_id,
        row.created_at,
      );
    }
  }

  private computeOccupiedByOthersSync(
    pageId: string,
    stagedPages: ReadonlyMap<string, RecordEnvelope | null>,
    pendingAliases?: ReadonlyMap<string, string>,
    pendingReclaimed?: ReadonlySet<string>,
  ): Map<string, { kind: "active" | "alias"; pageId: string }> {
    const pagePrefix = `${RESERVED_PAGES_COLLECTION}/`;
    const activePages = new Map<string, RecordEnvelope>();
    for (const rec of this.deps.listPagesSync()) {
      activePages.set(rec.id, rec);
    }

    const deletedPageIds = new Set<string>();
    for (const [docPath, staged] of stagedPages) {
      if (!docPath.startsWith(pagePrefix)) continue;
      const id = docPath.slice(pagePrefix.length);
      if (id.includes("/")) continue;
      if (staged === null) {
        activePages.delete(id);
        deletedPageIds.add(id);
      } else {
        activePages.set(id, staged);
        deletedPageIds.delete(id);
      }
    }

    const occupied = new Map<string, { kind: "active" | "alias"; pageId: string }>();

    for (const [otherId, rec] of activePages) {
      if (otherId === pageId) continue;
      if (typeof rec.data.route !== "string" || !rec.data.route.trim()) continue;
      const route = normalizePageRoute(rec.data.route);
      occupied.set(route, { kind: "active", pageId: otherId });
      if (route === "/") {
        occupied.set("/index.html", { kind: "active", pageId: otherId });
      } else if (route === "/index.html") {
        occupied.set("/", { kind: "active", pageId: otherId });
      }
    }

    const persistedAliases = this.deps.sql
      .exec<{ route: string; page_id: string }>(
        "SELECT route, page_id FROM _page_slug_aliases WHERE page_id != ?",
        pageId,
      )
      .toArray();
    for (const row of persistedAliases) {
      if (deletedPageIds.has(row.page_id)) continue;
      if (pendingReclaimed?.has(row.route)) continue;
      if (!occupied.has(row.route)) {
        occupied.set(row.route, { kind: "alias", pageId: row.page_id });
      }
    }

    if (pendingAliases) {
      for (const [route, ownerPageId] of pendingAliases) {
        if (ownerPageId === pageId) continue;
        if (deletedPageIds.has(ownerPageId)) continue;
        if (!occupied.has(route)) {
          occupied.set(route, { kind: "alias", pageId: ownerPageId });
        }
      }
    }

    return occupied;
  }

  private assertRouteAvailable(
    route: string,
    occupiedByOthers: ReadonlyMap<string, { kind: "active" | "alias"; pageId: string }>,
    slug?: string,
  ): void {
    const conflict = occupiedByOthers.get(route);
    if (!conflict) return;
    const candidateSlug = slug ?? singleSegmentSlugOf(route);
    const suggestion = candidateSlug ? appendSlugSuffix(candidateSlug, 2) : null;
    const message =
      conflict.kind === "alias"
        ? `Page route '${route}' is reserved by another page's prior-link redirect.`
        : `Page route '${route}' is already in use by another page in this database.`;
    throw new FlamingoError("VERSION_CONFLICT", message, {
      details: { route, conflictKind: conflict.kind, ...(slug ? { slug } : {}) },
      hint: suggestion
        ? `Choose a different slug (for example, '${suggestion}').`
        : "Choose a different route or slug for this page.",
    });
  }

  private findAvailableSlug(
    base: string,
    pageId: string,
    occupiedByOthers: ReadonlyMap<string, { kind: "active" | "alias"; pageId: string }>,
  ): string {
    if (!occupiedByOthers.has(`/${base}`)) {
      return base;
    }
    for (let i = 2; i <= MAX_COLLISION_ATTEMPTS + 1; i++) {
      const next = appendSlugSuffix(base, i);
      if (!occupiedByOthers.has(`/${next}`)) {
        return next;
      }
    }
    return appendSlugSuffix(base, pageId.slice(-8).toLowerCase());
  }
}
