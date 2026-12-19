import {
  createId,
  FlamingoError,
  isCommentsPath,
  isReservedPath,
  MAX_DOCUMENT_BYTES,
  parseCollectionPath,
  parseDocumentPath,
  RESERVED_APIS_COLLECTION,
  RESERVED_BINDINGS_COLLECTION,
  RESERVED_PAGES_COLLECTION,
  type AuthContext,
  type BatchOperation,
  type RecordEnvelope,
} from "@flamingo/protocol";
import {
  applyAtomicPatch,
  collectSecretRefs,
  extractAssetIds,
  extractRefs,
  planSecretWrites,
  processIdentityFieldsForWrite,
  resolveInlineServerTimestamps,
} from "@flamingo/core";
import { tryNormalizeStoredCommentRoute } from "../../comments-shared.ts";
import { apiBinding, parsePageApi } from "../page-apis.ts";
import {
  buildCallerActorStamp,
  resolveDbRefsForWrite,
  resolveInlineActorMarkers,
} from "./markers.ts";
import {
  PreparationDrift,
  type DatabaseWritesDependencies,
  type DatabaseWritesMeta,
  type PreparedBatchOp,
  type PreparedDocumentWrite,
  type PreparedRecordWrite,
  type WriteBatchOptions,
} from "./types.ts";

const MAX_PREPARATION_RETRIES = 5;

export async function retryPreparation<T>(attempt: () => Promise<T>): Promise<T> {
  for (let retries = 0; ; retries++) {
    try {
      return await attempt();
    } catch (err) {
      if (!(err instanceof PreparationDrift) || retries >= MAX_PREPARATION_RETRIES) throw err;
    }
  }
}

export function assertPreparedVersion(
  path: string,
  before: RecordEnvelope | null,
  current: RecordEnvelope | null,
  conditional: boolean,
): void {
  // A delete and recreate can share a millisecond and restart at the same version.
  if (
    before?.version === current?.version &&
    before?.createdAt === current?.createdAt &&
    before?.createdBy?.$identity === current?.createdBy?.$identity
  ) return;
  const Conflict = conditional ? FlamingoError : PreparationDrift;
  throw new Conflict("VERSION_CONFLICT", `'${path}' changed during write preparation.`, {
    details: { expectedVersion: before?.version ?? null, actualVersion: current?.version ?? null },
  });
}

/**
 * Per-write processing shared by creates and updates, done before the write transaction:
 * `flamingo:apis` and `flamingo:bindings` documents need an owner and a valid definition (a
 * binding's module must load and export a class with methods), and `$secret` plaintexts are
 * replaced by markers and encrypted.
 */
export async function prepareDocumentWrite(
  deps: Pick<DatabaseWritesDependencies, "rolesStore" | "sitesStore" | "secretStore">,
  hydrated: AuthContext,
  docPath: string,
  collectionPath: string,
  data: Record<string, unknown>,
  existing: RecordEnvelope | null,
  nowIso: string,
): Promise<PreparedDocumentWrite> {
  let rebindsApi = false;
  if (collectionPath === RESERVED_APIS_COLLECTION) {
    deps.rolesStore.assertOwner(hydrated, `install outside APIs (${RESERVED_APIS_COLLECTION})`);
    const api = parsePageApi(data);
    rebindsApi = existing !== null && apiBinding(parsePageApi(existing.data)) !== apiBinding(api);
    if (rebindsApi && collectSecretRefs(data).size > 0) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Changing the hosts or OAuth client of outside API '${existing!.id}' requires entering its secrets again: write { "$secret": "<value>" } (or null) for ${[...collectSecretRefs(data).keys()].join(", ")}.`,
      );
    }
  }
  if (collectionPath === RESERVED_BINDINGS_COLLECTION) {
    deps.rolesStore.assertOwner(hydrated, `install bindings (${RESERVED_BINDINGS_COLLECTION})`);
    await deps.sitesStore.assertBindingLoads(parseDocumentPath(docPath).id, data);
  }
  if (isReservedPath(collectionPath)) {
    // Deleting another document must never change a built-in one (pages delete data as viewers).
    const cascading = extractRefs(data).find((r) => r.onDelete === "cascade" || r.onDelete === "nullify");
    if (cascading) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Documents in ${collectionPath} cannot use $onDelete '${cascading.onDelete}' (field '${cascading.fieldPath}'); use 'none' or 'restrict'.`,
      );
    }
  }
  const plan = planSecretWrites(data, existing?.data ?? null, nowIso);
  return {
    data: plan.data,
    sealedSecrets: await deps.secretStore.seal(docPath, plan.writes),
    secretFieldPaths: plan.fieldPaths,
    rebindsApi,
  };
}

/** Inside the write transaction: checks needing current state, and storing the document's secrets. */
export function commitDocumentWriteSync(
  deps: Pick<DatabaseWritesDependencies, "pageApis" | "secretStore">,
  docPath: string,
  collectionPath: string,
  prepared: PreparedDocumentWrite,
  nowIso: string,
): void {
  if (collectionPath === RESERVED_APIS_COLLECTION) {
    const installed = deps.pageApis.validateSync(docPath, prepared.data);
    // Connections were authorized for the old destinations: viewers must connect again.
    if (prepared.rebindsApi) deps.pageApis.deleteApiSync(parseDocumentPath(docPath).id);
    if (installed.auth.type === "connection") deps.pageApis.newGeneration(parseDocumentPath(docPath).id);
  }
  deps.secretStore.storeSync(docPath, prepared.sealedSecrets, prepared.secretFieldPaths, nowIso);
}

export function recordChangeLogSync(
  deps: Pick<DatabaseWritesDependencies, "meta" | "changeLog">,
  collectionPath: string,
  collectionName: string,
  before: RecordEnvelope | null,
  after: RecordEnvelope | null,
): number {
  const nextSeq = Number(deps.meta.get("seq") ?? "0") + 1;
  deps.meta.set("seq", String(nextSeq));
  deps.changeLog.appendSync({ seq: nextSeq, collectionPath, collectionName, before, after });
  return nextSeq;
}

/**
 * Async pre-transaction preparation shared by creates and updates: resolves actor markers,
 * server timestamps / atomic patches, `$dbRef`s, `$identity` fields, `$secret` sealing,
 * document size, R2 staging assets, HTML linting, and `_createdBy`/`_updatedBy` envelopes.
 */
export async function prepareRecordWrite(
  deps: Pick<
    DatabaseWritesDependencies,
    | "env"
    | "rolesStore"
    | "sitesStore"
    | "secretStore"
    | "verifyStagingAssetsInR2"
    | "mintIdentityForCaller"
    | "verifyIdentityCandidate"
  >,
  meta: DatabaseWritesMeta,
  hydrated: AuthContext,
  docPath: string,
  collectionPath: string,
  rawData: Record<string, unknown>,
  existing: RecordEnvelope | null,
  nowIso: string,
  opts?: { ignoreHtmlErrors?: boolean; _copy?: boolean },
): Promise<PreparedRecordWrite> {
  const withActors = existing
    ? resolveInlineActorMarkers(hydrated, applyAtomicPatch(existing.data, rawData, nowIso))
    : resolveInlineServerTimestamps(resolveInlineActorMarkers(hydrated, rawData), nowIso);
  if (isCommentsPath(docPath)) {
    const segs = docPath.split("/");
    const isThread = segs.length === 2;
    const isReply = segs.length === 4 && segs[2] === "replies";
    if (isThread && (!existing || rawData.route !== undefined) && typeof withActors.route === "string") {
      const normalizedRoute = tryNormalizeStoredCommentRoute(withActors.route);
      if (normalizedRoute !== null) {
        withActors.route = normalizedRoute;
      }
    }
    if (!existing && (isThread || isReply)) {
      withActors.author = buildCallerActorStamp(hydrated);
      if (isThread) {
        if (withActors.status === "resolved") {
          withActors.resolvedBy = buildCallerActorStamp(hydrated);
          withActors.resolvedAt = nowIso;
        } else if (
          withActors.status === "open" ||
          (rawData.resolvedBy !== undefined && rawData.resolvedBy !== null)
        ) {
          withActors.resolvedBy = null;
          withActors.resolvedAt = null;
        }
      }
    } else if (existing && isThread) {
      if (withActors.status === "open") {
        withActors.resolvedBy = null;
        withActors.resolvedAt = null;
      } else if (
        (withActors.status === "resolved" && existing.data.status !== "resolved") ||
        (rawData.resolvedBy !== undefined && rawData.resolvedBy !== null)
      ) {
        withActors.resolvedBy = buildCallerActorStamp(hydrated);
        withActors.resolvedAt = nowIso;
      }
    }
  }
  const withDbRefs = await resolveDbRefsForWrite(
    deps,
    meta,
    withActors,
    nowIso,
    existing ? existing.data : opts?._copy ? rawData : undefined,
  );
  const identityResolved = await processIdentityFieldsForWrite(withDbRefs, {
    mintForField: (fieldPath) => deps.mintIdentityForCaller(meta, hydrated, docPath, fieldPath, true),
    verifyExisting: (candidate, fieldPath) => deps.verifyIdentityCandidate(meta, candidate, docPath, fieldPath),
  });
  const prepared = await prepareDocumentWrite(
    deps,
    hydrated,
    docPath,
    collectionPath,
    identityResolved,
    existing,
    nowIso,
  );
  const dataJson = JSON.stringify(prepared.data);
  if (new TextEncoder().encode(dataJson).byteLength > MAX_DOCUMENT_BYTES) {
    throw new FlamingoError(
      "DOCUMENT_TOO_LARGE",
      existing ? "Updated document JSON exceeds 1 MiB limit." : "Document JSON exceeds 1 MiB limit.",
    );
  }
  const assetIds = extractAssetIds(prepared.data);
  await deps.verifyStagingAssetsInR2(assetIds);
  await deps.sitesStore.validatePageHtmlIfNeeded(collectionPath, prepared.data, {
    ignoreHtmlErrors: opts?.ignoreHtmlErrors || (!existing && opts?._copy),
  });
  const [updatedBy, createdBy] = await Promise.all([
    deps.mintIdentityForCaller(meta, hydrated, docPath, "_updatedBy", false),
    existing ? Promise.resolve(null) : deps.mintIdentityForCaller(meta, hydrated, docPath, "_createdBy", false),
  ]);
  return { prepared, dataJson, assetIds, createdBy, updatedBy };
}

/**
 * Phase 1 of batch execution: async preparation (identity minting, `$dbRef`, `$secret` sealing,
 * R2/HTML checks). No SQLite mutations occur until Phase 2's single atomic `transactionSync()`.
 */
export async function prepareBatchOperations(
  deps: Pick<
    DatabaseWritesDependencies,
    | "env"
    | "rolesStore"
    | "sitesStore"
    | "secretStore"
    | "verifyStagingAssetsInR2"
    | "mintIdentityForCaller"
    | "verifyIdentityCandidate"
    | "getRecordSync"
  >,
  meta: DatabaseWritesMeta,
  hydrated: AuthContext,
  operations: BatchOperation[],
  nowIso: string,
  opts?: WriteBatchOptions,
): Promise<{
  preparedOps: PreparedBatchOp[];
  preReads: Map<string, RecordEnvelope | null>;
  touchedPages: boolean;
}> {
  let touchedPages = false;
  const preparedOps: PreparedBatchOp[] = [];
  const previewState = new Map<string, RecordEnvelope | null>();
  // Only the first read of each path comes from storage. Later operations see staged writes.
  const preReads = new Map<string, RecordEnvelope | null>();
  const readPreview = (path: string): RecordEnvelope | null => {
    if (previewState.has(path)) return previewState.get(path)!;
    const stored = deps.getRecordSync(path);
    preReads.set(path, stored);
    return stored;
  };

  for (const opItem of operations) {
    if (opItem.op === "create") {
      const col = parseCollectionPath(opItem.collection);
      if (col.collectionPath === RESERVED_PAGES_COLLECTION) touchedPages = true;
      const id = opItem.id ?? createId("record");
      const parsedDoc = parseDocumentPath(`${col.collectionPath}/${id}`);
      if (readPreview(parsedDoc.documentPath)) {
        throw new FlamingoError("VERSION_CONFLICT", `Document '${parsedDoc.documentPath}' already exists.`);
      }
      const prep = await prepareRecordWrite(
        deps,
        meta,
        hydrated,
        parsedDoc.documentPath,
        col.collectionPath,
        opItem.data,
        null,
        nowIso,
        opts,
      );
      previewState.set(parsedDoc.documentPath, {
        id,
        path: parsedDoc.documentPath,
        collection: col.collectionPath,
        version: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
        ownerId: hydrated.uid,
        sessionId: hydrated.session?.id ?? null,
        createdBy: prep.createdBy,
        updatedBy: prep.updatedBy,
        data: prep.prepared.data,
      });
      preparedOps.push({
        op: "create",
        col,
        id,
        path: parsedDoc.documentPath,
        createdBy: prep.createdBy,
        updatedBy: prep.updatedBy,
        prepared: prep.prepared,
        dataJson: prep.dataJson,
        assetIds: prep.assetIds,
      });
    } else if (opItem.op === "update") {
      const parsedDoc = parseDocumentPath(opItem.path);
      if (parsedDoc.collectionPath === RESERVED_PAGES_COLLECTION) touchedPages = true;
      const existingBefore = readPreview(parsedDoc.documentPath);
      if (!existingBefore) {
        throw new FlamingoError("NOT_FOUND", `Document '${parsedDoc.documentPath}' not found.`);
      }
      const prep = await prepareRecordWrite(
        deps,
        meta,
        hydrated,
        parsedDoc.documentPath,
        parsedDoc.collectionPath,
        opItem.data,
        existingBefore,
        nowIso,
        opts,
      );
      previewState.set(parsedDoc.documentPath, {
        ...existingBefore,
        version: existingBefore.version + 1,
        updatedAt: nowIso,
        updatedBy: prep.updatedBy,
        data: prep.prepared.data,
      });
      preparedOps.push({
        op: "update",
        parsedDoc,
        path: parsedDoc.documentPath,
        ifVersion: opItem.ifVersion,
        rawData: opItem.data,
        updatedBy: prep.updatedBy,
        prepared: prep.prepared,
        dataJson: prep.dataJson,
        assetIds: prep.assetIds,
      });
    } else {
      const parsedDoc = parseDocumentPath(opItem.path);
      if (parsedDoc.collectionPath === RESERVED_PAGES_COLLECTION) touchedPages = true;
      const existingBefore = readPreview(parsedDoc.documentPath);
      if (!existingBefore) {
        throw new FlamingoError("NOT_FOUND", `Document '${parsedDoc.documentPath}' not found.`);
      }
      previewState.set(parsedDoc.documentPath, null);
      preparedOps.push({
        op: "delete",
        parsedDoc,
        path: parsedDoc.documentPath,
        ifVersion: opItem.ifVersion,
      });
    }
  }

  return { preparedOps, preReads, touchedPages };
}
