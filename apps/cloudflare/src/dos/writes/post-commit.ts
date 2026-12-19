import {
  isCommentsPath,
  RESERVED_APIS_COLLECTION,
  RESERVED_BINDINGS_COLLECTION,
  RESERVED_COMMENTS_COLLECTION,
  RESERVED_PAGES_COLLECTION,
  type AuthContext,
  type RecordEnvelope,
} from "@flamingo/protocol";
import {
  COMMENT_REPLY_REACTION_COL_RE,
  COMMENT_THREAD_REACTION_COL_RE,
} from "../../comments-shared.ts";
import { emitCommentWriteActivity } from "../database-comment-activity.ts";
import type { LiveQueryChange } from "../database-live-query.ts";
import type {
  CommentWriteChange,
  DatabaseWritesDependencies,
  DatabaseWritesMeta,
  WriteBatchOptions,
} from "./types.ts";

const MAX_COMMENT_EVENTS_PER_BATCH = 10;

/** Wait for any in-flight background comment activity fanout scheduled via `waitUntil`. */
export async function flushPendingWork(pendingCommentActivity: Set<Promise<unknown>>): Promise<void> {
  while (pendingCommentActivity.size > 0) {
    await Promise.allSettled([...pendingCommentActivity]);
  }
}

export function canUserReadCommentPageSync(
  deps: Pick<DatabaseWritesDependencies, "rolesStore" | "sitesStore">,
  meta: Pick<DatabaseWritesMeta, "orgId">,
  userId: string,
  route: string,
  cachedPages?: readonly RecordEnvelope[],
): boolean {
  const recipientAuth: AuthContext = {
    orgId: meta.orgId,
    principalType: "user",
    uid: userId,
    issuer: null,
    member: {
      id: `mem_${meta.orgId}:${userId}`,
      roles: ["member"],
      dbGrants: ["*"],
    },
    // Fail-closed on '*' org-wide roles because MemberDO guest status is not checked synchronously here;
    // concrete direct and folder-inherited usr_* roles are still included.
    dbRoles: deps.rolesStore.getPrincipalRolesSync(userId, [], false),
    teams: [],
    agent: null,
    actorAgent: null,
    session: null,
    claims: {},
    scopes: ["data:read"],
  };
  return deps.sitesStore.canAccessCommentsPageSync(
    recipientAuth,
    route,
    cachedPages ? { cachedPages } : undefined,
  );
}

export function scheduleCommentWriteActivity(
  deps: Pick<
    DatabaseWritesDependencies,
    "env" | "records" | "rolesStore" | "sitesStore" | "getRecordSync" | "actorFromAuth" | "waitUntil"
  >,
  pendingCommentActivity: Set<Promise<unknown>>,
  meta: DatabaseWritesMeta,
  hydrated: AuthContext,
  changes: ReadonlyArray<CommentWriteChange>,
): void {
  if (hydrated.roleSimulation || changes.length === 0) return;
  const cachedPages = deps.records.whereSync("collection_path = ?", [RESERVED_PAGES_COLLECTION]);
  const commentDeps = {
    env: deps.env,
    getRecordSync: (docPath: string) => deps.getRecordSync(docPath),
    listRepliesSync: (threadId: string) =>
      deps.records.whereSync(
        "collection_path = ?",
        [`${RESERVED_COMMENTS_COLLECTION}/${threadId}/replies`],
        { orderBy: "created_at DESC", limit: 200 },
      ),
    listStakeholderUserIdsSync: (auth?: AuthContext) => deps.rolesStore.listStakeholderUserIdsSync(auth),
    canUserReadCommentPageSync: (userId: string, route: string) =>
      canUserReadCommentPageSync(deps, meta, userId, route, cachedPages),
    actorFromAuth: (auth: AuthContext) => deps.actorFromAuth(auth),
  };
  const tasks = changes.map((ch) =>
    emitCommentWriteActivity(commentDeps, {
      meta,
      auth: hydrated,
      collectionPath: ch.collectionPath,
      op: ch.op,
      before: ch.before,
      record: ch.record,
    }),
  );
  const settled = Promise.allSettled(tasks)
    .catch(() => undefined)
    .finally(() => {
      pendingCommentActivity.delete(settled);
    });
  pendingCommentActivity.add(settled);
  deps.waitUntil(settled);
}

export async function emitRecordWriteActivity(
  deps: Pick<DatabaseWritesDependencies, "emitActivity">,
  meta: DatabaseWritesMeta,
  hydrated: AuthContext,
  collectionPath: string,
  op: "create" | "update" | "delete",
  record: RecordEnvelope | null,
  count = 1,
): Promise<void> {
  if (hydrated.roleSimulation) return;
  const dbHref = `/databases/${encodeURIComponent(meta.databaseId)}`;
  if (collectionPath === RESERVED_PAGES_COLLECTION) {
    const rawRoute = typeof record?.data?.route === "string" ? record.data.route : null;
    const route = rawRoute
      ? rawRoute.startsWith("/")
        ? rawRoute
        : `/${rawRoute}`
      : "/";
    const siteHref = `/sites/${encodeURIComponent(meta.orgId)}/${encodeURIComponent(meta.databaseId)}${route}`;
    await deps.emitActivity(meta, hydrated, {
      kind: op === "delete" ? "pages.delete" : "pages.publish",
      title: op === "delete" ? `Deleted page ${route}` : `Published ${route}`,
      href: op === "delete" ? `${dbHref}?collection=${encodeURIComponent(RESERVED_PAGES_COLLECTION)}` : siteHref,
      details: { route, op },
    });
    return;
  }
  if (collectionPath === RESERVED_APIS_COLLECTION) {
    const apiId = record?.id ?? "api";
    await deps.emitActivity(meta, hydrated, {
      kind: op === "delete" ? "apis.remove" : "apis.install",
      title: op === "delete" ? `Removed API "${apiId}"` : `Updated API "${apiId}"`,
      href: `${dbHref}?collection=${encodeURIComponent(RESERVED_APIS_COLLECTION)}`,
      details: { apiId, op },
    });
    return;
  }
  if (collectionPath === RESERVED_BINDINGS_COLLECTION) {
    const bindingId = record?.id ?? "binding";
    await deps.emitActivity(meta, hydrated, {
      kind: op === "delete" ? "bindings.remove" : "bindings.install",
      title: op === "delete" ? `Removed binding "${bindingId}"` : `Updated binding "${bindingId}"`,
      href: `${dbHref}?collection=${encodeURIComponent(RESERVED_BINDINGS_COLLECTION)}`,
      details: { bindingId, op },
    });
    return;
  }
  const actorKey = hydrated.actorAgent?.id ?? hydrated.uid ?? "system";
  const verb = op === "create" ? "Added" : op === "delete" ? "Deleted" : "Updated";
  const title =
    count > 1
      ? `${verb} ${count} records in ${collectionPath}`
      : `${verb} ${collectionPath}`;
  await deps.emitActivity(meta, hydrated, {
    kind: "records.write",
    title,
    body: record ? `Document ${record.id}` : null,
    href: `${dbHref}?collection=${encodeURIComponent(collectionPath)}`,
    details: { collection: collectionPath, op, count },
    dedupeKey: `records:${meta.databaseId}:${actorKey}:${collectionPath}`,
    throttleKey: `${actorKey}:${collectionPath}`,
    throttleMs: 15_000,
  });
}

export async function dispatchPostCommitEffects(
  deps: Pick<
    DatabaseWritesDependencies,
    | "env"
    | "records"
    | "rolesStore"
    | "sitesStore"
    | "liveQuery"
    | "getRecordSync"
    | "actorFromAuth"
    | "emitActivity"
    | "waitUntil"
  >,
  pendingCommentActivity: Set<Promise<unknown>>,
  meta: DatabaseWritesMeta,
  hydrated: AuthContext,
  changes: LiveQueryChange[],
  touchedPages: boolean,
  opts?: WriteBatchOptions,
): Promise<void> {
  const shouldDispatch = changes.length > 0;
  const shouldSyncSite =
    !opts?._deferSiteSync &&
    (touchedPages || changes.some((ch) => ch.collectionPath === RESERVED_PAGES_COLLECTION));

  if (shouldDispatch || shouldSyncSite) {
    const postCommitTasks: Promise<unknown>[] = [];
    if (shouldDispatch) {
      postCommitTasks.push(
        (async () => {
          try {
            await deps.liveQuery.dispatchChanges(changes);
          } catch (err) {
            console.error("[post-commit] liveQuery.dispatchChanges failed after commit", err);
          }
        })(),
      );
    }
    if (shouldSyncSite) {
      postCommitTasks.push(
        (async () => {
          try {
            await deps.sitesStore.syncSiteSummaryToOrg(meta);
          } catch (err) {
            console.error("[post-commit] syncSiteSummaryToOrg failed after commit", err);
          }
        })(),
      );
    }
    await Promise.all(postCommitTasks);
  }
  if (!opts?._deferSiteSync && changes.length > 0) {
    const grouped = new Map<
      string,
      { op: "create" | "update" | "delete"; record: RecordEnvelope | null; count: number }
    >();
    const commentChanges: CommentWriteChange[] = [];
    for (const ch of changes) {
      const op: "create" | "update" | "delete" =
        ch.before === null ? "create" : ch.after === null ? "delete" : "update";
      if (isCommentsPath(ch.collectionPath)) {
        if (
          op !== "delete" &&
          !COMMENT_THREAD_REACTION_COL_RE.test(ch.collectionPath) &&
          !COMMENT_REPLY_REACTION_COL_RE.test(ch.collectionPath) &&
          commentChanges.length < MAX_COMMENT_EVENTS_PER_BATCH
        ) {
          commentChanges.push({
            collectionPath: ch.collectionPath,
            op,
            before: ch.before,
            record: ch.after,
          });
        }
        continue;
      }
      const existing = grouped.get(ch.collectionPath);
      if (existing) {
        existing.count += 1;
        existing.record = ch.after ?? ch.before ?? existing.record;
      } else {
        grouped.set(ch.collectionPath, { op, record: ch.after ?? ch.before, count: 1 });
      }
    }
    if (commentChanges.length > 0) {
      scheduleCommentWriteActivity(deps, pendingCommentActivity, meta, hydrated, commentChanges);
    }
    for (const [colPath, summary] of grouped) {
      await emitRecordWriteActivity(
        deps,
        meta,
        hydrated,
        colPath,
        summary.op,
        summary.record,
        summary.count,
      );
    }
  }
}

export function recordReservedWriteAuditSync(
  deps: Pick<DatabaseWritesDependencies, "meta" | "audit" | "actorFromAuth">,
  auth: AuthContext,
  collectionPath: string,
  id: string,
  data: Record<string, unknown>,
  op: "create" | "update",
  nowIso: string,
): void {
  // Skip noisy per-record audit logs while a copy fills this database.
  if (deps.meta.get("import_token")) return;
  if (collectionPath === RESERVED_PAGES_COLLECTION) {
    const route = typeof data.route === "string" ? data.route : id;
    const contentType = typeof data.contentType === "string" ? data.contentType : null;
    const hasAsset = Boolean(
      data.asset && typeof data.asset === "object" && "$asset" in (data.asset as Record<string, unknown>),
    );
    deps.audit.recordSync({
      action: "pages.publish",
      resourceType: "page",
      resourceId: `${RESERVED_PAGES_COLLECTION}/${id}`,
      resourceName: route,
      actor: deps.actorFromAuth(auth),
      details: {
        op,
        route,
        ...(contentType ? { contentType } : {}),
        storage: hasAsset ? "asset" : "inline",
      },
      nowIso,
    });
  } else if (collectionPath === RESERVED_BINDINGS_COLLECTION) {
    deps.audit.recordSync({
      action: "bindings.install",
      resourceType: "binding",
      resourceId: id,
      resourceName: id,
      actor: deps.actorFromAuth(auth),
      details: { op },
      nowIso,
    });
  } else if (collectionPath === RESERVED_APIS_COLLECTION) {
    const name = typeof data.name === "string" ? data.name : id;
    const baseUrl = typeof data.baseUrl === "string" ? data.baseUrl : null;
    const authType =
      data.auth && typeof data.auth === "object" && typeof (data.auth as { type?: unknown }).type === "string"
        ? (data.auth as { type: string }).type
        : null;
    deps.audit.recordSync({
      action: "apis.install",
      resourceType: "api",
      resourceId: id,
      resourceName: name,
      actor: deps.actorFromAuth(auth),
      details: {
        op,
        ...(baseUrl ? { baseUrl } : {}),
        ...(authType ? { authType } : {}),
      },
      nowIso,
    });
  }
}

export function recordReservedDeleteAuditSync(
  deps: Pick<DatabaseWritesDependencies, "meta" | "audit" | "actorFromAuth">,
  auth: AuthContext,
  collectionPath: string,
  id: string,
  data: Record<string, unknown>,
): void {
  if (deps.meta.get("import_token")) return;
  if (collectionPath === RESERVED_PAGES_COLLECTION) {
    const route = typeof data.route === "string" ? data.route : id;
    deps.audit.recordSync({
      action: "pages.delete",
      resourceType: "page",
      resourceId: `${RESERVED_PAGES_COLLECTION}/${id}`,
      resourceName: route,
      actor: deps.actorFromAuth(auth),
      details: { route },
    });
  } else if (collectionPath === RESERVED_BINDINGS_COLLECTION) {
    deps.audit.recordSync({
      action: "bindings.remove",
      resourceType: "binding",
      resourceId: id,
      resourceName: id,
      actor: deps.actorFromAuth(auth),
      details: {},
    });
  } else if (collectionPath === RESERVED_APIS_COLLECTION) {
    const name = typeof data.name === "string" ? data.name : id;
    deps.audit.recordSync({
      action: "apis.remove",
      resourceType: "api",
      resourceId: id,
      resourceName: name,
      actor: deps.actorFromAuth(auth),
      details: {},
    });
  }
}
