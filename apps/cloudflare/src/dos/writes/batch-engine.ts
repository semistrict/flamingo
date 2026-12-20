import {
  FlamingoError,
  isCommentsPath,
  MAX_BATCH_OPS,
  parseDocumentPath,
  RESERVED_APIS_COLLECTION,
  RESERVED_PAGES_COLLECTION,
  type AuthContext,
  type BatchOperation,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { extractAssetIds, nullifyRefsToTarget, sha256Hex } from "@flamingo/core";
import type { LiveQueryChange } from "../database-live-query.ts";
import { stageAndAuthorizeBatchSync } from "./batch-stage.ts";
import {
  dispatchPostCommitEffects,
  recordReservedDeleteAuditSync,
  recordReservedWriteAuditSync,
} from "./post-commit.ts";
import {
  commitDocumentWriteSync,
  prepareBatchOperations,
  recordChangeLogSync,
  retryPreparation,
} from "./prepare.ts";
import type { DatabaseWritesDependencies, WriteBatchOptions } from "./types.ts";

export function replayedRecordPaths(
  operations: BatchOperation[],
  results: unknown[],
): Array<{ op: "create" | "update"; path: string; record: RecordEnvelope }> {
  const entries: Array<{ op: "create" | "update"; path: string; record: RecordEnvelope }> = [];
  for (let i = 0; i < operations.length; i++) {
    const opItem = operations[i]!;
    const resItem = results[i];
    if (
      (opItem.op === "create" || opItem.op === "update") &&
      resItem &&
      typeof resItem === "object" &&
      typeof (resItem as RecordEnvelope).path === "string"
    ) {
      const record = resItem as RecordEnvelope;
      entries.push({ op: opItem.op, path: record.path, record });
    }
  }
  return entries;
}

export function nullifyReferenceSync(
  deps: Pick<DatabaseWritesDependencies, "records" | "indexes" | "meta" | "changeLog">,
  before: RecordEnvelope,
  target: string,
  updatedAt: string,
): LiveQueryChange {
  const data = nullifyRefsToTarget(before.data, target);
  const version = before.version + 1;
  const after = { ...before, version, updatedAt, data };
  const { collectionPath, collectionName, id } = parseDocumentPath(before.path);
  deps.records.updateSync(before.path, { version, json: JSON.stringify(data), updatedAt });
  deps.indexes.writeRecordSync(collectionPath, collectionName, id, before.path, data);
  const seq = recordChangeLogSync(deps, collectionPath, collectionName, before, after);
  return { collectionPath, collectionName, seq, before, after };
}

export function checkBatchIdempotencySync(
  deps: Pick<DatabaseWritesDependencies, "checkIdempotencySync">,
  hydrated: AuthContext,
  key: string,
  requestHash: string,
): { results: unknown[]; commitSeq?: number } | null {
  const hit = deps.checkIdempotencySync<unknown>(hydrated, key, requestHash);
  if (!hit) return null;
  if (typeof hit === "object" && "results" in hit && Array.isArray((hit as { results: unknown[] }).results)) {
    return hit as { results: unknown[]; commitSeq?: number };
  }
  return { results: [hit] };
}

export function assertBatchReplayAllowedSync(
  deps: Pick<DatabaseWritesDependencies, "getRecordSync" | "rulesStore">,
  hydrated: AuthContext,
  operations: BatchOperation[],
  results: unknown[],
): void {
  for (const { op, path, record } of replayedRecordPaths(operations, results)) {
    const current = deps.getRecordSync(path);
    deps.rulesStore.assertIdempotentRecordReplayAllowedSync(
      deps.rulesStore.rulesForPath(path),
      hydrated,
      record,
      op,
      current,
    );
  }
}

export async function expandWriteResults(
  deps: Pick<DatabaseWritesDependencies, "assetsStore">,
  hydrated: AuthContext,
  out: { results: unknown[]; commitSeq?: number },
): Promise<{ results: unknown[]; commitSeq?: number }> {
  const expandedResults = await Promise.all(
    out.results.map(async (item) => {
      if (item && typeof item === "object" && "data" in item && "path" in item) {
        const rec = item as RecordEnvelope;
        const expanded = await deps.assetsStore.expandRecordAssets(rec, hydrated);
        return rec.commitSeq ? { ...expanded, commitSeq: rec.commitSeq } : expanded;
      }
      return item;
    }),
  );
  return out.commitSeq ? { results: expandedResults, commitSeq: out.commitSeq } : { results: expandedResults };
}

export async function batchAttempt(
  deps: DatabaseWritesDependencies,
  pendingCommentActivity: Set<Promise<unknown>>,
  auth: AuthContext,
  operations: BatchOperation[],
  opts?: WriteBatchOptions,
): Promise<{ results: unknown[]; commitSeq?: number }> {
  const meta = deps.assertOrg(auth);
  if (operations.length === 0 || operations.length > MAX_BATCH_OPS) {
    throw new FlamingoError("INVALID_QUERY", `Batch must contain 1..${MAX_BATCH_OPS} operations.`);
  }
  await deps.ensureQuota(meta, operations.length);

  const hydrated = deps.hydrateAuth(auth);
  const reqHash = opts?.idempotencyKey
    ? await sha256Hex(JSON.stringify(opts._idempotencyPayload ?? { op: "batch", operations }))
    : null;

  if (opts?.idempotencyKey && reqHash) {
    const hit = checkBatchIdempotencySync(deps, hydrated, opts.idempotencyKey, reqHash);
    if (hit) {
      assertBatchReplayAllowedSync(deps, hydrated, operations, hit.results);
      return expandWriteResults(deps, hydrated, hit);
    }
  }

  const nowIso = new Date().toISOString();
  const nowDate = new Date(nowIso);

  // Phase 1: Async preparation (identity minting, $dbRef, $secret encryption, R2/HTML checks).
  // No SQLite mutations occur until Phase 2's single atomic transactionSync().
  const { preparedOps, preReads, touchedPages } = await prepareBatchOperations(
    deps,
    meta,
    hydrated,
    operations,
    nowIso,
    opts,
  );

  // Phase 2: Atomic validation, cross-op Security Rules authorization (`getAfter` sees all ops
  // in the batch regardless of input order), and SQLite commit inside one transactionSync().
  const txOut = deps.transactionSync(() => {
    if (opts?.idempotencyKey && reqHash) {
      const hit = checkBatchIdempotencySync(deps, hydrated, opts.idempotencyKey, reqHash);
      if (hit) {
        assertBatchReplayAllowedSync(deps, hydrated, operations, hit.results);
        return { replayed: true as const, out: hit, changes: [] as LiveQueryChange[] };
      }
    }

    const { batchBefore, batchAfter, stagedOps } = stageAndAuthorizeBatchSync(
      deps,
      hydrated,
      preparedOps,
      preReads,
      nowIso,
      nowDate,
      opts,
    );

    // Commit all operations atomically inside this transaction.
    const rawResults: Array<RecordEnvelope | { deleted: true; path: string; commitSeq: number }> = [];
    const changes: LiveQueryChange[] = [];
    let commitSeq = 0;

    const deleteOneInBatchSync = (docPath: string, alreadyAuthorized: boolean): number => {
      const existing = deps.getRecordSync(docPath);
      if (!existing) {
        throw new FlamingoError("NOT_FOUND", `Document '${docPath}' not found.`);
      }
      const parsedTarget = parseDocumentPath(docPath);
      if (!alreadyAuthorized) {
        if (isCommentsPath(docPath)) {
          const route = deps.sitesStore.resolveCommentRouteSync(docPath, existing.data, batchBefore);
          deps.sitesStore.assertCommentsPageAccessSync(hydrated, route, { path: docPath, method: "delete" });
        }
        deps.rulesStore.rulesForPath(docPath).assertAllowed({
          method: "delete",
          path: docPath,
          auth: hydrated,
          resource: existing,
          time: nowDate,
          batchBefore,
          batchAfter,
        });
        deps.rulesStore.assertReservedDeleteAllowed(hydrated, parsedTarget.collectionPath);
      }

      const incoming = deps.indexes.incomingDeleteActionsSync(docPath);

      deps.records.deleteSync(docPath);
      deps.indexes.deleteRecordSync(docPath);
      deps.secretStore.deleteRecordSync(docPath);
      if (parsedTarget.collectionPath === RESERVED_APIS_COLLECTION) {
        deps.pageApis.deleteApiSync(parsedTarget.id);
      }
      if (parsedTarget.collectionPath === RESERVED_PAGES_COLLECTION) {
        deps.pageSlugs.deletePageSync(parsedTarget.id);
      }
      deps.assetsStore.adjustAssetRefCountsSync(hydrated, [], extractAssetIds(existing.data));
      deps.chargeUsageSync(hydrated, "op.delete", 1);

      const delSeq = recordChangeLogSync(
        deps,
        parsedTarget.collectionPath,
        parsedTarget.collectionName,
        existing,
        null,
      );
      recordReservedDeleteAuditSync(deps, hydrated, parsedTarget.collectionPath, parsedTarget.id, existing.data);
      changes.push({
        collectionPath: parsedTarget.collectionPath,
        collectionName: parsedTarget.collectionName,
        seq: delSeq,
        before: existing,
        after: null,
      });
      let maxSeq = delSeq;

      for (const { from_path, policy } of incoming) {
        const source = deps.getRecordSync(from_path);
        if (!source) continue;
        if (policy === "cascade") {
          maxSeq = Math.max(maxSeq, deleteOneInBatchSync(from_path, false));
        } else {
          const change = nullifyReferenceSync(deps, source, docPath, nowIso);
          changes.push(change);
          maxSeq = Math.max(maxSeq, change.seq);
        }
      }
      return maxSeq;
    };

    let lastOpChangeIndex = -1;
    for (const staged of stagedOps) {
      const opStartIndex = changes.length;
      if (staged.op.op === "delete") {
        const item = staged.op;
        const latest = deps.getRecordSync(item.path);
        if (staged.before && (!latest || latest.version !== staged.before.version)) {
          throw new FlamingoError(
            "VERSION_CONFLICT",
            `Record '${item.path}' was modified or deleted by an earlier operation in this batch.`,
            {
              details: {
                path: item.path,
                expectedVersion: staged.before.version,
                actualVersion: latest?.version ?? null,
              },
              hint: "An earlier delete in this batch modified or deleted this record via $onDelete; reorder the operations or split the batch, then retry.",
            },
          );
        }
        const delSeq = deleteOneInBatchSync(item.path, true);
        commitSeq = Math.max(commitSeq, delSeq);
        rawResults.push({ deleted: true, path: item.path, commitSeq: delSeq });
      } else {
        const item = staged.op;
        const after = staged.after!;
        const collectionPath = item.op === "create" ? item.col.collectionPath : item.parsedDoc.collectionPath;
        const collectionName = item.op === "create" ? item.col.collectionName : item.parsedDoc.collectionName;
        const docId = item.op === "create" ? item.id : item.parsedDoc.id;

        const dataJson = staged.dataJson ?? item.dataJson;
        if (item.op === "create") {
          deps.records.insertSync(after, collectionName, dataJson);
          deps.assetsStore.adjustAssetRefCountsSync(hydrated, item.assetIds, []);
        } else {
          const current = staged.before!;
          const latest = deps.getRecordSync(item.path);
          if (!latest || latest.version !== current.version) {
            throw new FlamingoError(
              "VERSION_CONFLICT",
              `Record '${item.path}' was modified or deleted by an earlier operation in this batch.`,
              {
                details: {
                  path: item.path,
                  expectedVersion: current.version,
                  actualVersion: latest?.version ?? null,
                },
                hint: "An earlier delete in this batch modified or deleted this record via $onDelete; reorder the operations or split the batch, then retry.",
              },
            );
          }
          deps.records.updateSync(item.path, {
            version: after.version,
            json: dataJson,
            updatedBy: item.updatedBy,
            updatedAt: nowIso,
          });
          const oldAssets = new Set(extractAssetIds(current.data));
          const newAssets = new Set(item.assetIds);
          const added = [...newAssets].filter((a) => !oldAssets.has(a));
          const removed = [...oldAssets].filter((a) => !newAssets.has(a));
          deps.assetsStore.adjustAssetRefCountsSync(hydrated, added, removed);
        }

        if (collectionPath === RESERVED_PAGES_COLLECTION && staged.pageAliasChange) {
          deps.pageSlugs.commitAliasChangeSync(docId, staged.pageAliasChange, nowIso);
        }
        commitDocumentWriteSync(deps, item.path, collectionPath, item.prepared, nowIso);
        deps.indexes.writeRecordSync(collectionPath, collectionName, docId, item.path, after.data);
        deps.chargeUsageSync(hydrated, "op.write", 1);
        const nextSeq = recordChangeLogSync(deps, collectionPath, collectionName, staged.before, after);
        recordReservedWriteAuditSync(deps, hydrated, collectionPath, docId, after.data, item.op, nowIso);
        commitSeq = Math.max(commitSeq, nextSeq);
        changes.push({
          collectionPath,
          collectionName,
          seq: nextSeq,
          before: staged.before,
          after,
        });
        rawResults.push({ ...after, commitSeq: nextSeq });
      }
      if (changes.length > opStartIndex) {
        lastOpChangeIndex = opStartIndex;
      }
    }

    deps.sessions.touchAgentFromAuthSync(hydrated, nowIso);
    if (opts?.clientMutationId && lastOpChangeIndex >= 0) {
      changes[lastOpChangeIndex]!.clientMutationId = opts.clientMutationId;
    }

    const out = commitSeq > 0 ? { results: rawResults, commitSeq } : { results: rawResults };
    if (opts?.idempotencyKey && reqHash) {
      deps.saveIdempotencySync(hydrated, opts.idempotencyKey, reqHash, out);
    }
    return { replayed: false as const, out, changes };
  });

  if (txOut.replayed) {
    return expandWriteResults(deps, hydrated, txOut.out);
  }

  await dispatchPostCommitEffects(
    deps,
    pendingCommentActivity,
    meta,
    hydrated,
    txOut.changes,
    touchedPages,
    opts,
  );

  return expandWriteResults(deps, hydrated, txOut.out);
}

export function executeWrites(
  deps: DatabaseWritesDependencies,
  pendingCommentActivity: Set<Promise<unknown>>,
  auth: AuthContext,
  operations: BatchOperation[],
  opts?: WriteBatchOptions,
): Promise<{ results: unknown[]; commitSeq?: number }> {
  return retryPreparation(() => batchAttempt(deps, pendingCommentActivity, auth, operations, opts));
}
