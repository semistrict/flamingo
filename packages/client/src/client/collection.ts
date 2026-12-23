import {
  createId,
  type BatchOperation,
  type QueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";
import type { LiveQuery, LiveQueryOptions } from "../live.ts";
import type { MutationLedger, OptimisticOp } from "../mutations.ts";
import { validateQueryOptions } from "../query-eval.ts";
import type { FlamingoTransport } from "../transport.ts";
import { hasAssetUpload, resolveAssets, type AssetUpload } from "./assets.ts";
import type { AcquireLiveQueryParams } from "./subscriptions.ts";
import {
  validateWithSchema,
  type QueryOptions,
  type StandardSchemaLike,
  type SubscribeCallbacks,
  type SubscribeOptions,
} from "./types.ts";

export interface CollectionDeps {
  transport: FlamingoTransport;
  ledger: MutationLedger;
  uploadAsset: (asset: AssetUpload) => Promise<{ $asset: string }>;
  subscribe: <TData extends Record<string, unknown>>(
    collection: string,
    collectionGroup: boolean,
    recursive: boolean,
    subOpts: SubscribeOptions,
    callbacks: SubscribeCallbacks<TData>,
  ) => () => void;
  acquireLive: <TData extends Record<string, unknown>>(
    params: AcquireLiveQueryParams<TData>,
  ) => LiveQuery<TData>;
}

export function createCollectionHandle<TData extends Record<string, unknown> = Record<string, unknown>>(
  deps: CollectionDeps,
  collectionPath: string,
  opts?: { schema?: StandardSchemaLike<TData> },
) {
  const cleanPath = collectionPath.replace(/^\/+|\/+$/g, "");
  return {
    get: async (id: string): Promise<RecordEnvelope<TData> | null> => {
      const rec = await deps.transport.withDatabase((db) => db.get(`${cleanPath}/${id}`));
      if (!rec) return null;
      return { ...rec, data: validateWithSchema(opts?.schema, rec.data) };
    },

    create: async (
      data: Record<string, unknown>,
      options?: { id?: string; idempotencyKey?: string; ignoreHtmlErrors?: boolean },
    ): Promise<RecordEnvelope<TData>> => {
      const resolved = hasAssetUpload(data)
        ? ((await resolveAssets(data, deps.uploadAsset)) as Record<string, unknown>)
        : data;
      // Preserve deterministic idempotency hashes on retries: only synthesize a client ID
      // when no idempotencyKey is set (or when the caller passed an explicit id).
      const hasImplicitKeyedCreate = Boolean(options?.idempotencyKey && !options.id);
      const id = hasImplicitKeyedCreate ? undefined : (options?.id ?? createId("record"));
      const mutId = id
        ? deps.ledger.begin([{ kind: "create", collection: cleanPath, id, path: `${cleanPath}/${id}`, data: resolved }])
        : null;
      try {
        const rec = await deps.transport.withDatabase((db) =>
          db.create(cleanPath, resolved, {
            ...options,
            ...(id ? { id } : {}),
            ...(mutId ? { clientMutationId: mutId } : {}),
          }),
        );
        if (mutId) deps.ledger.confirm(mutId, rec.commitSeq);
        return { ...rec, data: validateWithSchema(opts?.schema, rec.data) };
      } catch (err) {
        if (mutId) deps.ledger.rollback(mutId);
        throw err;
      }
    },

    update: async (
      id: string,
      patch: Record<string, unknown>,
      options?: { ifVersion?: number; idempotencyKey?: string; ignoreHtmlErrors?: boolean },
    ): Promise<RecordEnvelope<TData>> => {
      const resolved = hasAssetUpload(patch)
        ? ((await resolveAssets(patch, deps.uploadAsset)) as Record<string, unknown>)
        : patch;
      const path = `${cleanPath}/${id}`;
      const mutId = deps.ledger.begin([{ kind: "update", path, patch: resolved }]);
      try {
        const rec = await deps.transport.withDatabase((db) =>
          db.update(path, resolved, { ...options, clientMutationId: mutId }),
        );
        deps.ledger.confirm(mutId, rec.commitSeq);
        return { ...rec, data: validateWithSchema(opts?.schema, rec.data) };
      } catch (err) {
        deps.ledger.rollback(mutId);
        throw err;
      }
    },

    delete: async (
      id: string,
      options?: { ifVersion?: number; idempotencyKey?: string },
    ): Promise<{ deleted: true; path: string; commitSeq?: number }> => {
      const path = `${cleanPath}/${id}`;
      const mutId = deps.ledger.begin([{ kind: "delete", path }]);
      try {
        const res = await deps.transport.withDatabase((db) =>
          db.delete(path, { ...options, clientMutationId: mutId }),
        );
        deps.ledger.confirm(mutId, res.commitSeq);
        return res;
      } catch (err) {
        deps.ledger.rollback(mutId);
        throw err;
      }
    },

    query: async (q: QueryOptions = {}): Promise<QueryResponse<TData>> => {
      const limit = validateQueryOptions(q);
      const res = await deps.transport.withDatabase((db) =>
        db.query({
          collection: cleanPath,
          collectionGroup: false,
          recursive: false,
          where: q.where,
          search: q.search,
          vector: q.vector,
          orderBy: q.orderBy,
          limit,
          cursor: q.cursor ?? null,
          select: q.select,
          explain: q.explain ?? false,
        }),
      );
      return {
        ...res,
        records: res.records.map((rec) => ({
          ...rec,
          data: validateWithSchema(opts?.schema, rec.data),
        })),
      };
    },

    opCreate: (
      data: Record<string, unknown>,
      options?: { id?: string },
    ): BatchOperation => ({
      op: "create",
      collection: cleanPath,
      id: options?.id,
      data,
    }),

    opUpdate: (
      id: string,
      data: Record<string, unknown>,
      options?: { ifVersion?: number },
    ): BatchOperation => ({
      op: "update",
      path: `${cleanPath}/${id}`,
      data,
      ifVersion: options?.ifVersion,
    }),

    opDelete: (id: string, options?: { ifVersion?: number }): BatchOperation => ({
      op: "delete",
      path: `${cleanPath}/${id}`,
      ifVersion: options?.ifVersion,
    }),

    subscribe: (subOpts: SubscribeOptions, callbacks: SubscribeCallbacks<TData>): (() => void) =>
      deps.subscribe(cleanPath, false, false, subOpts, callbacks),

    live: (liveOpts: LiveQueryOptions = {}): LiveQuery<TData> =>
      deps.acquireLive<TData>({
        collection: cleanPath,
        collectionGroup: false,
        recursive: false,
        options: liveOpts,
        validateData: opts?.schema ? (data) => validateWithSchema(opts.schema, data) : undefined,
      }),
  };
}

export function createCollectionGroupHandle<TData extends Record<string, unknown> = Record<string, unknown>>(
  deps: CollectionDeps,
  collectionName: string,
  opts?: { schema?: StandardSchemaLike<TData> },
) {
  return {
    query: async (q: QueryOptions = {}): Promise<QueryResponse<TData>> => {
      const limit = validateQueryOptions(q);
      const res = await deps.transport.withDatabase((db) =>
        db.query({
          collection: collectionName,
          collectionGroup: true,
          recursive: false,
          where: q.where,
          search: q.search,
          vector: q.vector,
          orderBy: q.orderBy,
          limit,
          cursor: q.cursor ?? null,
          select: q.select,
          explain: q.explain ?? false,
        }),
      );
      return {
        ...res,
        records: res.records.map((rec) => ({
          ...rec,
          data: validateWithSchema(opts?.schema, rec.data),
        })),
      };
    },
    subscribe: (subOpts: SubscribeOptions, callbacks: SubscribeCallbacks<TData>): (() => void) =>
      deps.subscribe(collectionName, true, false, subOpts, callbacks),

    live: (liveOpts: LiveQueryOptions = {}): LiveQuery<TData> =>
      deps.acquireLive<TData>({
        collection: collectionName,
        collectionGroup: true,
        recursive: false,
        options: liveOpts,
        validateData: opts?.schema ? (data) => validateWithSchema(opts.schema, data) : undefined,
      }),
  };
}

export async function queryTreeRecords<TData extends Record<string, unknown> = Record<string, unknown>>(
  transport: FlamingoTransport,
  prefix: string,
  q: QueryOptions = {},
): Promise<QueryResponse<TData>> {
  const limit = validateQueryOptions(q);
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, "") || "*";
  const res = await transport.withDatabase((db) =>
    db.query({
      collection: cleanPrefix,
      collectionGroup: false,
      recursive: true,
      where: q.where,
      search: q.search,
      vector: q.vector,
      orderBy: q.orderBy,
      limit,
      cursor: q.cursor ?? null,
      select: q.select,
      explain: q.explain ?? false,
    }),
  );
  return res as unknown as QueryResponse<TData>;
}

export async function runBatch(
  transport: FlamingoTransport,
  ledger: MutationLedger,
  operations: BatchOperation[],
  options?: { idempotencyKey?: string; ignoreHtmlErrors?: boolean },
): Promise<{ results: unknown[]; commitSeq?: number }> {
  // Do not inject random IDs when an idempotencyKey is set, or retries will hash differently.
  const preserveRequestHash = Boolean(options?.idempotencyKey);
  const uploadAsset = (asset: AssetUpload) =>
    transport.uploadAsset(asset.data, asset.filename, asset.mimeType);
  const normalizedOps: BatchOperation[] = await Promise.all(
    operations.map(async (opItem): Promise<BatchOperation> => {
      if (opItem.op === "create") {
        const data = hasAssetUpload(opItem.data)
          ? ((await resolveAssets(opItem.data, uploadAsset)) as Record<string, unknown>)
          : opItem.data;
        const id = !opItem.id && !preserveRequestHash ? createId("record") : opItem.id;
        return id !== opItem.id || data !== opItem.data
          ? { ...opItem, ...(id ? { id } : {}), data }
          : opItem;
      }
      if (opItem.op === "update") {
        const data = hasAssetUpload(opItem.data)
          ? ((await resolveAssets(opItem.data, uploadAsset)) as Record<string, unknown>)
          : opItem.data;
        return data !== opItem.data ? { ...opItem, data } : opItem;
      }
      return opItem;
    }),
  );
  const optimisticOps: OptimisticOp[] = [];
  for (const opItem of normalizedOps) {
    if (opItem.op === "create") {
      if (!opItem.id) continue;
      const cleanCol = opItem.collection.replace(/^\/+|\/+$/g, "");
      optimisticOps.push({
        kind: "create",
        collection: cleanCol,
        id: opItem.id,
        path: `${cleanCol}/${opItem.id}`,
        data: opItem.data,
      });
    } else if (opItem.op === "update") {
      optimisticOps.push({ kind: "update", path: opItem.path.replace(/^\/+|\/+$/g, ""), patch: opItem.data });
    } else {
      optimisticOps.push({ kind: "delete", path: opItem.path.replace(/^\/+|\/+$/g, "") });
    }
  }
  const mutId = optimisticOps.length > 0 ? ledger.begin(optimisticOps) : null;
  try {
    const res = await transport.withDatabase((db) =>
      db.batch(normalizedOps, { ...options, ...(mutId ? { clientMutationId: mutId } : {}) }),
    );
    if (mutId) ledger.confirm(mutId, res.commitSeq);
    return res;
  } catch (err) {
    if (mutId) ledger.rollback(mutId);
    throw err;
  }
}
