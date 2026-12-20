import {
  FlamingoError,
  RESERVED_COMMENTS_COLLECTION,
  RESERVED_PAGES_COLLECTION,
  type AuthContext,
  type RecordEnvelope,
} from "@flamingo/protocol";
import {
  isAuthenticatedOrgMember,
  isDatabaseOwner,
  UNKNOWN_SEGMENT,
  type DatabaseRules,
  type RulesDocument,
} from "@flamingo/core";
import { normalizePageRoute } from "../database-page-slugs.ts";
import type { DatabaseSitesDependencies } from "./types.ts";

type CommentsAccessDeps = Pick<
  DatabaseSitesDependencies,
  "records" | "rulesStore" | "hydrateLiveParticipants" | "getRecordSync"
>;

export interface CommentsPageAccessOptions {
  path?: string;
  method?: string;
  hint?: string;
  cachedPages?: readonly RecordEnvelope[];
  onRead?: (docPath: string) => void;
  /**
   * ONLY for checking a missing top-level thread `getRecord("flamingo:comments/<id>")`:
   * allows returning `NOT_FOUND` when the caller can read at least one page (or list
   * `flamingo:pages` when empty), while denying when all pages are restricted.
   */
  anyReadablePage?: boolean;
}

export interface UnrestrictedCommentsPagesOptions {
  path?: string;
  method?: string;
  hint?: string;
  cachedPages?: readonly RecordEnvelope[];
  onRead?: (docPath: string) => void;
}

function canGetPageSync(
  deps: Pick<CommentsAccessDeps, "hydrateLiveParticipants">,
  rules: DatabaseRules,
  hydrated: AuthContext,
  page: RecordEnvelope,
  onRead?: (docPath: string) => void,
): boolean {
  onRead?.(page.path);
  return rules.authorize({
    method: "get",
    path: page.path,
    auth: hydrated,
    resource: deps.hydrateLiveParticipants(page),
    ...(onRead ? { onRead } : {}),
  }).allowed;
}

function findSitePageForRouteSync(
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
  return null;
}

export function resolveCommentRouteSync(
  deps: Pick<CommentsAccessDeps, "getRecordSync">,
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
    : deps.getRecordSync(threadPath);
  const route = typeof thread?.data?.route === "string" ? thread.data.route : null;
  threadRouteCache?.set(threadId, route);
  return route;
}

export function canAccessCommentsPageSync(
  deps: CommentsAccessDeps,
  hydrated: AuthContext,
  route?: string | null,
  opts?: CommentsPageAccessOptions,
): boolean {
  if (!isAuthenticatedOrgMember(hydrated)) return false;
  if (isDatabaseOwner(hydrated) || Boolean(hydrated.bindingId)) return true;

  const pages = opts?.cachedPages ?? deps.records.whereSync("collection_path = ?", [RESERVED_PAGES_COLLECTION]);
  const rules = deps.rulesStore.rules();
  const canGetPage = (page: RecordEnvelope): boolean => canGetPageSync(deps, rules, hydrated, page, opts?.onRead);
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

  const trimmedRoute = typeof route === "string" ? route.trim() : "";
  if (trimmedRoute) {
    const matched = findSitePageForRouteSync(pages, trimmedRoute);
    return matched ? canGetPage(matched) : false;
  }
  if (opts?.anyReadablePage) {
    return pages.length > 0 ? pages.some(canGetPage) : canListPages();
  }
  return false;
}

export function canReadUnrestrictedCommentsPagesSync(
  deps: CommentsAccessDeps,
  hydrated: AuthContext,
  opts?: UnrestrictedCommentsPagesOptions,
): boolean {
  if (!isAuthenticatedOrgMember(hydrated)) return false;
  if (isDatabaseOwner(hydrated) || Boolean(hydrated.bindingId)) return true;

  const rules = deps.rulesStore.rules();
  const genericGetAllowed = rules.authorize({
    method: "get",
    path: `${RESERVED_PAGES_COLLECTION}/${UNKNOWN_SEGMENT}`,
    auth: hydrated,
    resource: null,
    ...(opts?.onRead ? { onRead: opts.onRead } : {}),
  }).allowed;
  if (!genericGetAllowed) return false;

  const pages = opts?.cachedPages ?? deps.records.whereSync("collection_path = ?", [RESERVED_PAGES_COLLECTION]);
  return pages.every((page) => canGetPageSync(deps, rules, hydrated, page, opts?.onRead));
}

export function assertCommentsPageAccessSync(
  deps: CommentsAccessDeps,
  hydrated: AuthContext,
  route?: string | null,
  opts?: CommentsPageAccessOptions,
): void {
  if (canAccessCommentsPageSync(deps, hydrated, route, opts)) return;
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

export function assertUnrestrictedCommentsPagesSync(
  deps: CommentsAccessDeps,
  hydrated: AuthContext,
  opts?: UnrestrictedCommentsPagesOptions,
): void {
  if (canReadUnrestrictedCommentsPagesSync(deps, hydrated, opts)) return;
  const targetPath = opts?.path ?? RESERVED_COMMENTS_COLLECTION;
  const method = opts?.method ?? "list";
  throw new FlamingoError(
    "RULE_DENIED",
    `Operation '${method}' on '${targetPath}' denied: caller cannot read all pages in '${RESERVED_PAGES_COLLECTION}'.`,
    {
      details: {
        path: targetPath,
        method,
      },
      ...(opts?.hint ? { hint: opts.hint } : {}),
    },
  );
}
