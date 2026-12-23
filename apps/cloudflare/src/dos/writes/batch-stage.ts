import {
  FlamingoError,
  type AuthContext,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { assertPreparedVersion } from "./prepare.ts";
import type {
  DatabaseWritesDependencies,
  PreparedBatchOp,
  StagedBatchOp,
  WriteBatchOptions,
} from "./types.ts";

/**
 * Inside the write transaction: verify pre-read versions against current SQLite state,
 * stage every create/update/delete (including `_inTransaction` hooks),
 * and authorize all operations with full pre-batch (`get`/`exists`) and post-batch
 * (`getAfter`/`existsAfter`) document visibility.
 */
export function stageAndAuthorizeBatchSync(
  deps: Pick<DatabaseWritesDependencies, "getRecordSync" | "rulesStore">,
  hydrated: AuthContext,
  preparedOps: PreparedBatchOp[],
  preReads: Map<string, RecordEnvelope | null>,
  nowIso: string,
  nowDate: Date,
  opts?: WriteBatchOptions,
): {
  batchBefore: Map<string, RecordEnvelope | null>;
  batchAfter: Map<string, RecordEnvelope | null>;
  stagedOps: StagedBatchOp[];
} {
  const batchBefore = new Map<string, RecordEnvelope | null>();
  // Check conditional paths first so a retry on another path cannot hide a failed condition.
  const conditional = new Set<string>();
  for (const item of preparedOps) {
    if (item.op !== "create" && item.ifVersion !== undefined) conditional.add(item.path);
  }
  for (const path of [...conditional, ...preReads.keys()]) {
    if (batchBefore.has(path)) continue;
    const stored = deps.getRecordSync(path);
    assertPreparedVersion(path, preReads.get(path)!, stored, conditional.has(path));
    batchBefore.set(path, stored);
  }
  const batchAfter = new Map<string, RecordEnvelope | null>();
  const getCurrent = (path: string) => (batchAfter.has(path) ? batchAfter.get(path)! : batchBefore.get(path)!);

  const stagedOps: StagedBatchOp[] = [];

  for (const item of preparedOps) {
    const current = getCurrent(item.path);
    if (item.op === "create") {
      if (current) {
        throw new FlamingoError("VERSION_CONFLICT", `Document '${item.path}' already exists.`);
      }
      const created: RecordEnvelope = {
        id: item.id,
        path: item.path,
        collection: item.col.collectionPath,
        version: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
        ownerId: hydrated.uid,
        sessionId: hydrated.session?.id ?? null,
        createdBy: item.createdBy,
        updatedBy: item.updatedBy,
        data: item.prepared.data,
      };
      batchAfter.set(item.path, created);
      stagedOps.push({
        op: item,
        before: null,
        after: created,
        dataJson: item.dataJson,
      });
    } else if (item.op === "update") {
      if (!current) {
        throw new FlamingoError("NOT_FOUND", `Document '${item.path}' not found.`);
      }
      if (item.ifVersion !== undefined && current.version !== item.ifVersion) {
        throw new FlamingoError(
          "VERSION_CONFLICT",
          `Version mismatch on '${item.path}': expected ${item.ifVersion}, found ${current.version}.`,
          { details: { expectedVersion: item.ifVersion, actualVersion: current.version } },
        );
      }
      opts?._inTransaction?.(current);
      const updated: RecordEnvelope = {
        ...current,
        version: current.version + 1,
        updatedAt: nowIso,
        updatedBy: item.updatedBy,
        data: item.prepared.data,
      };
      batchAfter.set(item.path, updated);
      stagedOps.push({
        op: item,
        before: current,
        after: updated,
        dataJson: item.dataJson,
      });
    } else {
      if (!current) {
        throw new FlamingoError("NOT_FOUND", `Document '${item.path}' not found.`);
      }
      if (item.ifVersion !== undefined && current.version !== item.ifVersion) {
        throw new FlamingoError("VERSION_CONFLICT", `Version mismatch on '${item.path}'.`, {
          details: { expectedVersion: item.ifVersion, actualVersion: current.version },
        });
      }
      batchAfter.set(item.path, null);
      stagedOps.push({ op: item, before: current, after: null });
    }
  }

  // Authorize every operation with full visibility of both pre-batch (`get`/`exists`) and
  // final post-batch (`getAfter`/`existsAfter`) document states.
  for (const staged of stagedOps) {
    deps.rulesStore.rulesForPath(staged.op.path).assertAllowed({
      method: staged.op.op,
      path: staged.op.path,
      auth: hydrated,
      resource: staged.before,
      ...(staged.after ? { requestData: staged.after.data } : {}),
      time: nowDate,
      batchBefore,
      batchAfter,
    });
    if (staged.op.op === "delete") {
      deps.rulesStore.assertReservedDeleteAllowed(hydrated, staged.op.parsedDoc.collectionPath);
    }
  }

  return { batchBefore, batchAfter, stagedOps };
}
