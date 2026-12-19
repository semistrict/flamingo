import {
  FlamingoError,
  isCommentsPath,
  MAX_DOCUMENT_BYTES,
  RESERVED_PAGES_COLLECTION,
  type AuthContext,
  type RecordEnvelope,
} from "@flamingo/protocol";
import type { PageAliasChange, PageSlugBatchState } from "../database-page-slugs.ts";
import { assertPreparedVersion } from "./prepare.ts";
import type {
  DatabaseWritesDependencies,
  PreparedBatchOp,
  StagedBatchOp,
  WriteBatchOptions,
} from "./types.ts";

/**
 * Inside the write transaction: verify pre-read versions against current SQLite state,
 * stage every create/update/delete (including page slug normalization and `_inTransaction` hooks),
 * and authorize all operations with full pre-batch (`get`/`exists`) and post-batch
 * (`getAfter`/`existsAfter`) document visibility.
 */
export function stageAndAuthorizeBatchSync(
  deps: Pick<
    DatabaseWritesDependencies,
    "getRecordSync" | "pageSlugs" | "sitesStore" | "rulesStore"
  >,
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
  let pageSlugBatch: PageSlugBatchState | null = null;
  const ensurePageSlugBatch = (): PageSlugBatchState => {
    pageSlugBatch ??= deps.pageSlugs.beginBatchSync();
    return pageSlugBatch;
  };

  const normalizePageStage = (
    docId: string,
    data: Record<string, unknown>,
    before: RecordEnvelope | null,
    rawPatch?: Record<string, unknown>,
  ): { data: Record<string, unknown>; dataJson: string; pageAliasChange?: PageAliasChange } => {
    const normalized = deps.pageSlugs.normalizePageWriteSync({
      pageId: docId,
      data,
      before,
      ...(rawPatch ? { rawPatch } : {}),
      batchState: ensurePageSlugBatch(),
    });
    const dataJson = JSON.stringify(normalized.data);
    if (new TextEncoder().encode(dataJson).byteLength > MAX_DOCUMENT_BYTES) {
      throw new FlamingoError(
        "DOCUMENT_TOO_LARGE",
        before ? "Updated document JSON exceeds 1 MiB limit." : "Document JSON exceeds 1 MiB limit.",
      );
    }
    const pageAliasChange =
      normalized.oldRouteToAlias || normalized.reclaimedRoute
        ? {
            ...(normalized.oldRouteToAlias ? { oldRouteToAlias: normalized.oldRouteToAlias } : {}),
            ...(normalized.reclaimedRoute ? { reclaimedRoute: normalized.reclaimedRoute } : {}),
          }
        : undefined;
    return { data: normalized.data, dataJson, ...(pageAliasChange ? { pageAliasChange } : {}) };
  };

  for (const item of preparedOps) {
    const current = getCurrent(item.path);
    if (item.op === "create") {
      if (current) {
        throw new FlamingoError("VERSION_CONFLICT", `Document '${item.path}' already exists.`);
      }
      let data = item.prepared.data;
      let dataJson = item.dataJson;
      let pageAliasChange: PageAliasChange | undefined;
      if (item.col.collectionPath === RESERVED_PAGES_COLLECTION) {
        const norm = normalizePageStage(item.id, data, null);
        data = norm.data;
        dataJson = norm.dataJson;
        pageAliasChange = norm.pageAliasChange;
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
        data,
      };
      batchAfter.set(item.path, created);
      stagedOps.push({
        op: item,
        before: null,
        after: created,
        dataJson,
        ...(pageAliasChange ? { pageAliasChange } : {}),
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
      let data = item.prepared.data;
      let dataJson = item.dataJson;
      let pageAliasChange: PageAliasChange | undefined;
      if (item.parsedDoc.collectionPath === RESERVED_PAGES_COLLECTION) {
        const norm = normalizePageStage(item.parsedDoc.id, data, current, item.rawData);
        data = norm.data;
        dataJson = norm.dataJson;
        pageAliasChange = norm.pageAliasChange;
      }
      const updated: RecordEnvelope = {
        ...current,
        version: current.version + 1,
        updatedAt: nowIso,
        updatedBy: item.updatedBy,
        data,
      };
      batchAfter.set(item.path, updated);
      stagedOps.push({
        op: item,
        before: current,
        after: updated,
        dataJson,
        ...(pageAliasChange ? { pageAliasChange } : {}),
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
      if (item.parsedDoc.collectionPath === RESERVED_PAGES_COLLECTION) {
        ensurePageSlugBatch().stageDelete(item.parsedDoc.id);
      }
      batchAfter.set(item.path, null);
      stagedOps.push({ op: item, before: current, after: null });
    }
  }

  // Authorize every operation with full visibility of both pre-batch (`get`/`exists`) and
  // final post-batch (`getAfter`/`existsAfter`) document states.
  for (const staged of stagedOps) {
    if (isCommentsPath(staged.op.path)) {
      if (staged.before) {
        const beforeRoute = deps.sitesStore.resolveCommentRouteSync(
          staged.op.path,
          staged.before.data,
          batchBefore,
        );
        deps.sitesStore.assertCommentsPageAccessSync(hydrated, beforeRoute, {
          path: staged.op.path,
          method: staged.op.op,
        });
      }
      if (staged.after) {
        const afterRoute = deps.sitesStore.resolveCommentRouteSync(
          staged.op.path,
          staged.after.data,
          batchAfter,
        );
        deps.sitesStore.assertCommentsPageAccessSync(hydrated, afterRoute, {
          path: staged.op.path,
          method: staged.op.op,
        });
      }
    }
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
