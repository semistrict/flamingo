import {
  sortRecords,
  type FlamingoError,
  type OrderByClause,
  type QueryWhere,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { syntheticRecord, type MutationLedger } from "../mutations.ts";
import {
  applyOptimisticData,
  canonicalizeValue,
  collectionPathOf,
  matchesQueryScope,
  matchesWhere,
} from "../query-eval.ts";
import type { LiveQueryScope, LiveQueryState, LiveQueryStatus } from "./types.ts";

export interface ProjectLiveQueryParams<TData extends Record<string, unknown>> {
  serverStore: ReadonlyMap<string, RecordEnvelope<TData>>;
  scope: LiveQueryScope;
  where?: QueryWhere;
  orderBy?: OrderByClause[];
  ledger?: MutationLedger;
  mapRecord: (raw: RecordEnvelope) => RecordEnvelope<TData>;
  status: LiveQueryStatus;
  serverSeq: number;
  serverTruncated: boolean;
  fromCache: boolean;
  currentError: FlamingoError | null;
  lastProjectedSignature: string;
  forceEmit: boolean;
}

export interface ProjectLiveQueryResult<TData extends Record<string, unknown>> {
  signature: string;
  state: LiveQueryState<TData>;
}

/**
 * Overlay pending optimistic mutations onto the authoritative server store, sort results, and
 * return a new immutable state snapshot when the projected signature changed (or `forceEmit`).
 */
export function projectLiveQueryState<TData extends Record<string, unknown>>(
  params: ProjectLiveQueryParams<TData>,
): ProjectLiveQueryResult<TData> | null {
  const {
    serverStore,
    scope,
    where,
    orderBy,
    ledger,
    mapRecord,
    status,
    serverSeq,
    serverTruncated,
    fromCache,
    currentError,
    lastProjectedSignature,
    forceEmit,
  } = params;

  const projected = new Map<string, RecordEnvelope<TData>>(serverStore);
  let hasPending = false;

  const pendingMuts = ledger ? ledger.pendingForSeq(serverSeq) : [];
  for (const mut of pendingMuts) {
    for (const op of mut.ops) {
      const opCollection = op.kind === "create" ? op.collection : collectionPathOf(op.path);
      if (!matchesQueryScope(scope, op.path, opCollection)) continue;

      if (op.kind === "create") {
        const data = applyOptimisticData({}, op.data, mut.createdAt);
        const candidate = syntheticRecord(op.collection, op.id, op.path, data, mut.createdAt);
        if (matchesWhere(candidate, where)) {
          try {
            projected.set(op.path, mapRecord(candidate));
            hasPending = true;
          } catch {
            // Client schema rejected an optimistic candidate (e.g. missing server-stamped field); wait for server.
          }
        }
      } else if (op.kind === "update") {
        const base = projected.get(op.path) ?? ledger?.findKnownRecord(op.path);
        if (!base) continue;
        const nextData = applyOptimisticData(base.data, op.patch, mut.createdAt);
        const updated: RecordEnvelope = {
          ...base,
          updatedAt: mut.createdAt,
          data: nextData,
        };
        if (matchesWhere(updated, where)) {
          try {
            projected.set(op.path, mapRecord(updated));
            hasPending = true;
          } catch {
            // Skip optimistic overlay if schema rejects partial/optimistic state.
          }
        } else if (projected.delete(op.path)) {
          hasPending = true;
        }
      } else if (op.kind === "delete") {
        if (projected.delete(op.path)) {
          hasPending = true;
        }
      }
    }
  }

  const records = sortRecords(projected.values(), orderBy);
  const signature = canonicalizeValue({
    status,
    seq: serverSeq,
    truncated: serverTruncated,
    fromCache,
    hasPending,
    error: currentError ? `${currentError.code}:${currentError.message}` : null,
    records: records.map((r) => [r.path, r.version, r.updatedAt, r.data]),
  });

  if (!forceEmit && signature === lastProjectedSignature) {
    return null;
  }

  const byId = new Map<string, RecordEnvelope<TData>>();
  const byPath = new Map<string, RecordEnvelope<TData>>();
  for (const rec of records) {
    byId.set(rec.id, rec);
    byPath.set(rec.path, rec);
  }

  return {
    signature,
    state: {
      status,
      records,
      byId,
      byPath,
      seq: serverSeq,
      truncated: serverTruncated,
      fromCache,
      hasPending,
      error: currentError,
    },
  };
}
