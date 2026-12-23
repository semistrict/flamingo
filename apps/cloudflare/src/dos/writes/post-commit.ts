import {
  isCommentsPath,
  RESERVED_APIS_COLLECTION,
  RESERVED_BINDINGS_COLLECTION,
  RESERVED_COMMENTS_COLLECTION,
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

export function scheduleCommentWriteActivity(
  deps: Pick<
    DatabaseWritesDependencies,
    "env" | "records" | "rolesStore" | "getRecordSync" | "actorFromAuth" | "waitUntil"
  >,
  pendingCommentActivity: Set<Promise<unknown>>,
  meta: DatabaseWritesMeta,
  hydrated: AuthContext,
  changes: ReadonlyArray<CommentWriteChange>,
): void {
  if (hydrated.roleSimulation || changes.length === 0) return;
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
  opts?: WriteBatchOptions,
): Promise<void> {
  if (changes.length === 0) return;
  const runSafely = (label: string, fn: () => Promise<unknown>): Promise<unknown> => {
    try {
      return fn().catch((err) => {
        console.error(`[post-commit] ${label} failed after commit`, err);
      });
    } catch (err) {
      console.error(`[post-commit] ${label} failed after commit`, err);
      return Promise.resolve();
    }
  };
  const tasks: Promise<unknown>[] = [
    runSafely("liveQuery.dispatchChanges", () => deps.liveQuery.dispatchChanges(changes)),
  ];
  if (!opts?._quiet) {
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
      tasks.push(
        runSafely("emitRecordWriteActivity", () =>
          emitRecordWriteActivity(
            deps,
            meta,
            hydrated,
            colPath,
            summary.op,
            summary.record,
            summary.count,
          ),
        ),
      );
    }
  }
  await Promise.all(tasks);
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
  if (collectionPath === RESERVED_BINDINGS_COLLECTION) {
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
  if (collectionPath === RESERVED_BINDINGS_COLLECTION) {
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
