import {
  isCommentsPath,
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
  const dbHref = `/console/databases/${encodeURIComponent(meta.databaseId)}`;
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
