import {
  appendSlugSuffix,
  FlamingoError,
  RESERVED_PAGES_COLLECTION,
  type RecordEnvelope,
} from "@flamingo/protocol";
import type { DatabasePageSlugsDependencies, RouteConflict } from "./aliases.ts";
import { normalizePageRoute, singleSegmentSlugOf } from "./validation.ts";

const MAX_COLLISION_ATTEMPTS = 1000;

export function computeOccupiedByOthersSync(
  deps: DatabasePageSlugsDependencies,
  pageId: string,
  stagedPages: ReadonlyMap<string, RecordEnvelope | null>,
  pendingAliases?: ReadonlyMap<string, string>,
  pendingReclaimed?: ReadonlySet<string>,
): Map<string, RouteConflict> {
  const pagePrefix = `${RESERVED_PAGES_COLLECTION}/`;
  const activePages = new Map<string, RecordEnvelope>();
  for (const rec of deps.listPagesSync()) {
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

  const occupied = new Map<string, RouteConflict>();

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

  const persistedAliases = deps.sql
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

export function assertRouteAvailable(
  route: string,
  findConflict: (route: string) => RouteConflict | null,
  slug?: string,
): void {
  const conflict = findConflict(route);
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

export function findAvailableSlug(
  base: string,
  pageId: string,
  findConflict: (route: string) => RouteConflict | null,
): string {
  if (!findConflict(`/${base}`)) {
    return base;
  }
  for (let i = 2; i <= MAX_COLLISION_ATTEMPTS + 1; i++) {
    const next = appendSlugSuffix(base, i);
    if (!findConflict(`/${next}`)) {
      return next;
    }
  }
  return appendSlugSuffix(base, pageId.slice(-8).toLowerCase());
}
