import { FlamingoError, type RecordEnvelope } from "@flamingo/protocol";
import type {
  DatabasePageSlugsDependencies,
  PageAliasChange,
  PageSlugBatchState,
  RouteConflict,
} from "./aliases.ts";
import {
  assertRouteAvailable,
  computeOccupiedByOthersSync,
  findAvailableSlug,
} from "./conflicts.ts";
import {
  assertRouteConsistentWithSlug,
  isRootRoute,
  isUnsetPatchValue,
  normalizePageRoute,
  normalizePageTitle,
  singleSegmentSlugOf,
  slugifyPageTitle,
  validatePageSlugInput,
  validateSafePageRoute,
} from "./validation.ts";

export interface NormalizePageWriteInput {
  pageId: string;
  data: Record<string, unknown>;
  before: RecordEnvelope | null;
  rawPatch?: Record<string, unknown>;
  batchState?: PageSlugBatchState;
  stagedPages?: ReadonlyMap<string, RecordEnvelope | null>;
  pendingAliases?: ReadonlyMap<string, string>;
  pendingReclaimed?: ReadonlySet<string>;
}

export interface NormalizePageWriteResult {
  data: Record<string, unknown>;
  oldRouteToAlias?: string;
  reclaimedRoute?: string;
}

function normalizeCreatePageWrite(
  pageId: string,
  nextData: Record<string, unknown>,
  title: string | undefined,
  findConflict: (route: string) => RouteConflict | null,
  batchState?: PageSlugBatchState,
): NormalizePageWriteResult {
  if (nextData.slug !== undefined && typeof nextData.slug !== "string") {
    throw new FlamingoError("INVALID_QUERY", "Page 'slug' must be a string.", {
      hint: "Provide a lowercase slug (for example, 'q4-roadmap') or omit 'slug'.",
    });
  }
  const hasSlug = typeof nextData.slug === "string" && nextData.slug.trim().length > 0;
  if (!hasSlug && "slug" in nextData) {
    delete nextData.slug;
  }

  if (
    nextData.route !== undefined &&
    (typeof nextData.route !== "string" || nextData.route.trim().length === 0)
  ) {
    throw new FlamingoError("INVALID_QUERY", "Page 'route' must be a non-empty string.", {
      hint: "Provide a route such as '/' or '/about', or omit 'route' and provide 'slug' or 'title'.",
    });
  }
  const hasRoute = typeof nextData.route === "string" && nextData.route.trim().length > 0;

  let finalRoute: string | null = null;
  if (hasSlug) {
    const slug = validatePageSlugInput(nextData.slug as string);
    const route = hasRoute
      ? assertRouteConsistentWithSlug(slug, nextData.route as string)
      : `/${slug}`;
    assertRouteAvailable(route, findConflict, slug);
    nextData.slug = slug;
    nextData.route = route;
    finalRoute = route;
  } else if (!hasRoute && title) {
    const base = slugifyPageTitle(title);
    const candidate = findAvailableSlug(base, pageId, findConflict);
    nextData.slug = candidate;
    nextData.route = `/${candidate}`;
    finalRoute = `/${candidate}`;
  } else if (hasRoute) {
    const normalizedRoute = validateSafePageRoute(nextData.route as string);
    assertRouteAvailable(normalizedRoute, findConflict);
    nextData.route = normalizedRoute;
    finalRoute = normalizedRoute;
  }

  batchState?.stageWrite(pageId, finalRoute);
  return { data: nextData };
}

function normalizeUpdatePageWrite(
  pageId: string,
  nextData: Record<string, unknown>,
  before: RecordEnvelope,
  rawPatch: Record<string, unknown> | undefined,
  findConflict: (route: string) => RouteConflict | null,
  batchState?: PageSlugBatchState,
): NormalizePageWriteResult {
  const oldRoute =
    typeof before.data.route === "string" && before.data.route.trim().length > 0
      ? normalizePageRoute(before.data.route)
      : null;
  const oldSlug = typeof before.data.slug === "string" ? before.data.slug : null;

  // Forbid explicitly unsetting `route` on a page update.
  if (rawPatch && "route" in rawPatch && isUnsetPatchValue(rawPatch.route)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      "A page must keep a route; update `slug` or `route` instead of removing it, or delete the page.",
      {
        hint: "Pass a new 'slug' or 'route' to move the page, or delete the page record instead.",
      },
    );
  }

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
      if (oldRoute !== null && isRootRoute(oldRoute) && nextData.slug.trim().length > 0) {
        throw new FlamingoError(
          "INVALID_QUERY",
          "A root page ('/' or '/index.html') cannot set a custom slug; keep it at '/' or create a separate page with that slug.",
          {
            details: { route: oldRoute, slug: nextData.slug },
            hint: "Keep the root page at '/' without a custom slug, or create a separate page with that slug.",
          },
        );
      }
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
        nextData.route = validateSafePageRoute(nextData.route);
      }
    } else if (typeof nextData.slug !== "string") {
      throw new FlamingoError("INVALID_QUERY", "Page 'slug' must be a string.");
    } else {
      const newSlug = validatePageSlugInput(nextData.slug);
      if (nextData.route === undefined) {
        if (oldRoute !== null && isRootRoute(oldRoute)) {
          throw new FlamingoError(
            "INVALID_QUERY",
            "A root page ('/' or '/index.html') cannot set a custom slug; keep it at '/' or create a separate page with that slug.",
            {
              details: { route: oldRoute, slug: newSlug },
              hint: "Keep the root page at '/' without a custom slug, or create a separate page with that slug.",
            },
          );
        }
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
      if (oldRoute !== null) {
        throw new FlamingoError(
          "INVALID_QUERY",
          "A page must keep a route; update `slug` or `route` instead of removing it, or delete the page.",
          {
            hint: "Pass a new 'slug' or 'route' to move the page, or delete the page record instead.",
          },
        );
      }
      delete nextData.slug;
    } else if (typeof nextData.route !== "string" || nextData.route.trim().length === 0) {
      throw new FlamingoError("INVALID_QUERY", "Page 'route' must be a non-empty string.");
    } else {
      const normalizedRoute = validateSafePageRoute(nextData.route);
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

  if (oldRoute !== null && newRoute === null) {
    throw new FlamingoError(
      "INVALID_QUERY",
      "A page must keep a route; update `slug` or `route` instead of removing it, or delete the page.",
      {
        hint: "Pass a new 'slug' or 'route' to move the page, or delete the page record instead.",
      },
    );
  }

  let oldRouteToAlias: string | undefined;
  let reclaimedRoute: string | undefined;

  if (newRoute !== oldRoute) {
    if (newRoute !== null) {
      const suggestedSlug = typeof nextData.slug === "string" ? nextData.slug : undefined;
      assertRouteAvailable(newRoute, findConflict, suggestedSlug);
      reclaimedRoute = newRoute;
      if (oldRoute !== null && !isRootRoute(oldRoute)) {
        oldRouteToAlias = oldRoute;
      }
    }
  }

  const aliasChange: PageAliasChange | undefined =
    oldRouteToAlias || reclaimedRoute
      ? {
          ...(oldRouteToAlias ? { oldRouteToAlias } : {}),
          ...(reclaimedRoute ? { reclaimedRoute } : {}),
        }
      : undefined;
  batchState?.stageWrite(pageId, newRoute, aliasChange);

  return {
    data: nextData,
    ...(oldRouteToAlias ? { oldRouteToAlias } : {}),
    ...(reclaimedRoute ? { reclaimedRoute } : {}),
  };
}

/**
 * Normalize optional `title`, `slug`, and `route` on a `flamingo:pages` create or update inside
 * `DatabaseDO`'s write transaction (before Security Rules authorization so rules observe the final
 * `slug` and `route`, and concurrent/batched writes cannot race).
 */
export function normalizePageWriteSync(
  deps: DatabasePageSlugsDependencies,
  input: NormalizePageWriteInput,
): NormalizePageWriteResult {
  const { pageId, before, rawPatch, batchState, stagedPages, pendingAliases, pendingReclaimed } = input;
  const nextData: Record<string, unknown> = { ...input.data };

  if ("title" in nextData) {
    const normalizedTitle = normalizePageTitle(nextData.title);
    if (normalizedTitle === undefined) {
      delete nextData.title;
    } else {
      nextData.title = normalizedTitle;
    }
  }
  const title = typeof nextData.title === "string" ? nextData.title : undefined;

  const findConflict: (route: string) => RouteConflict | null = batchState
    ? (route) => batchState.findConflictFor(route, pageId)
    : (() => {
        const occupiedByOthers = computeOccupiedByOthersSync(
          deps,
          pageId,
          stagedPages ?? new Map(),
          pendingAliases,
          pendingReclaimed,
        );
        return (route: string) => occupiedByOthers.get(route) ?? null;
      })();

  if (before === null) {
    return normalizeCreatePageWrite(pageId, nextData, title, findConflict, batchState);
  }
  return normalizeUpdatePageWrite(pageId, nextData, before, rawPatch, findConflict, batchState);
}
