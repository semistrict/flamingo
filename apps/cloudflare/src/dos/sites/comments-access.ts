import {
  FlamingoError,
  RESERVED_COMMENTS_COLLECTION,
  RESERVED_PAGES_COLLECTION,
  type AuthContext,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { isAuthenticatedOrgMember, isDatabaseOwner, type RulesDocument } from "@flamingo/core";
import { normalizePageRoute } from "../database-page-slugs.ts";
import type { DatabaseSitesDependencies } from "./types.ts";

type CommentsAccessDeps = Pick<
  DatabaseSitesDependencies,
  "records" | "rulesStore" | "hydrateLiveParticipants" | "getRecordSync"
>;

function isRootCommentsCollectionPath(path?: string): boolean {
  return path?.replace(/^\/+|\/+$/g, "") === RESERVED_COMMENTS_COLLECTION;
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
  opts?: {
    path?: string;
    method?: string;
    hint?: string;
    cachedPages?: readonly RecordEnvelope[];
    onRead?: (docPath: string) => void;
  },
): boolean {
  if (!isAuthenticatedOrgMember(hydrated)) return false;
  if (isDatabaseOwner(hydrated) || Boolean(hydrated.bindingId)) return true;

  const pages = opts?.cachedPages ?? deps.records.whereSync("collection_path = ?", [RESERVED_PAGES_COLLECTION]);
  const rules = deps.rulesStore.rules();
  const canGetPage = (page: RecordEnvelope): boolean => {
    opts?.onRead?.(page.path);
    return rules.authorize({
      method: "get",
      path: page.path,
      auth: hydrated,
      resource: deps.hydrateLiveParticipants(page),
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

  const trimmedRoute = typeof route === "string" ? route.trim() : "";
  if (trimmedRoute) {
    const matched = findSitePageForRouteSync(pages, trimmedRoute);
    return matched ? canGetPage(matched) : false;
  }
  // Only the pre-document root collection check on `flamingo:comments` (without a per-record
  // `hint`) may check whether the caller can read any page; every concrete document, orphaned
  // reply, or route-less record fails closed (owner/binding only).
  if (isRootCommentsCollectionPath(opts?.path) && !opts?.hint) {
    return pages.length > 0 ? pages.some(canGetPage) : canListPages();
  }
  return false;
}

export function assertCommentsPageAccessSync(
  deps: CommentsAccessDeps,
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
