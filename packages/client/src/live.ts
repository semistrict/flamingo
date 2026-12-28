import type { LiveQueryServerFrame, RecordEnvelope } from "@flamingo/protocol";
import type { ActiveQueryWatermark } from "./mutations.ts";
import { canonicalizeQueryKey, validateLiveQueryOptions } from "./query-eval.ts";
import { createAssetRefreshController, earliestAssetExpiryMs } from "./live/asset-refresh.ts";
import {
  applyLiveQueryFrame,
  CACHE_PREFIX,
  createCachePersister,
  hydrateAndStartLiveQuery,
  makeSubId,
  type LiveConnectionContext,
} from "./live/connection.ts";
import { projectLiveQueryState } from "./live/projection.ts";
import type {
  CreateLiveQueryParams,
  LiveQuery,
  LiveQueryOptions,
  LiveQueryRuntime,
  LiveQueryState,
  LiveQueryStatus,
} from "./live/types.ts";

/**
 * Create a managed reactive live query backed by `FlamingoTransport.subscribe()`.
 *
 * - Keeps authoritative server state (`serverStore`, `serverSeq`) separate from optimistic overlays.
 * - Replays pending mutations from `MutationLedger` functionally on top of `serverStore` using
 *   client-side `matchesWhere` + `sortRecords`.
 * - Optionally hydrates instantly from `FlamingoCacheStorage` (IndexedDB in direct browsers or
 *   scoped shell IndexedDB over Cap'n Web `MessagePort`) and catches up via `afterSeq`.
 * - Auto-resyncs on `SUBSCRIPTION_OVERFLOW` without flashing empty UI.
 */
export function createLiveQuery<TData extends object = Record<string, unknown>>(
  params: CreateLiveQueryParams<TData>,
): LiveQuery<TData> {
  const { transport, collection, collectionGroup, recursive, options, validateData, ledger, cache } = params;
  const limit = validateLiveQueryOptions(options);
  const scope = { collection, collectionGroup, recursive };
  const queryKey = canonicalizeQueryKey({
    collection,
    collectionGroup,
    recursive,
    where: options.where,
    orderBy: options.orderBy,
    limit,
  });
  const cacheKey = `${CACHE_PREFIX}${queryKey}`;

  const listeners = new Set<(state: LiveQueryState<TData>) => void>();
  const serverStore = new Map<string, RecordEnvelope<TData>>();
  const rt: LiveQueryRuntime = {
    serverSeq: 0,
    serverTruncated: false,
    hasBaseSnapshot: false,
    status: "connecting",
    fromCache: false,
    currentError: null,
    closed: false,
    waitingForAfterSeqConfirm: false,
    pendingEventSeq: 0,
  };
  let unsubscribeTransport: (() => void) | null = null;
  let generation = 0;
  let lastProjectedSignature = "";

  if (params.initialRecords && params.initialRecords.length > 0) {
    for (const rec of params.initialRecords) {
      serverStore.set(rec.path, rec);
    }
    rt.serverSeq = params.initialSeq ?? 0;
    rt.hasBaseSnapshot = true;
    rt.fromCache = true;
  }

  let state: LiveQueryState<TData> = {
    status: rt.fromCache ? "reconnecting" : "connecting",
    records: [],
    byId: new Map(),
    byPath: new Map(),
    seq: rt.serverSeq,
    truncated: false,
    fromCache: rt.fromCache,
    hasPending: false,
    error: null,
  };

  const mapRecord = (raw: RecordEnvelope): RecordEnvelope<TData> =>
    validateData ? { ...raw, data: validateData(raw.data) } : (raw as RecordEnvelope<TData>);

  const watermark: ActiveQueryWatermark = {
    scope,
    get serverSeq() {
      return rt.serverSeq;
    },
    getServerRecord: (path) => serverStore.get(path),
  };

  const unregisterQuery = ledger?.registerQuery(watermark);

  const projectAndEmit = (forceEmit = false) => {
    const projected = projectLiveQueryState({
      serverStore,
      scope,
      where: options.where,
      orderBy: options.orderBy,
      ledger,
      mapRecord,
      status: rt.status,
      serverSeq: rt.serverSeq,
      serverTruncated: rt.serverTruncated,
      fromCache: rt.fromCache,
      currentError: rt.currentError,
      lastProjectedSignature,
      forceEmit,
    });
    if (!projected) return;
    lastProjectedSignature = projected.signature;
    state = projected.state;
    for (const listener of [...listeners]) {
      listener(state);
    }
  };

  const unsubscribeLedger = ledger?.subscribe(() => {
    if (!rt.closed) projectAndEmit();
  });

  const cachePersister = createCachePersister(cache, cacheKey, serverStore, rt);

  const assetRefresh = createAssetRefreshController({
    isClosed: () => rt.closed,
    getStatus: () => rt.status,
    getRecords: () => state.records,
    onRefresh: () => start("reconnecting"),
  });

  const start = (nextStatus: LiveQueryStatus, resumeAfterSeq?: number) => {
    if (rt.closed) return;
    generation += 1;
    const currentGen = generation;
    const previousUnsub = unsubscribeTransport;

    assetRefresh.reset();
    rt.status = nextStatus;
    rt.currentError = null;
    rt.waitingForAfterSeqConfirm = resumeAfterSeq !== undefined && resumeAfterSeq > 0;
    rt.pendingEventSeq = 0;
    projectAndEmit();

    // Subscribe before releasing the previous handle so a multiplexed socket stays open during resync.
    unsubscribeTransport = transport.subscribe(
      {
        op: "subscribe",
        subId: makeSubId(),
        collection,
        collectionGroup,
        recursive,
        where: options.where,
        orderBy: options.orderBy,
        limit,
        includeInitial: !rt.waitingForAfterSeqConfirm,
        ...(rt.waitingForAfterSeqConfirm ? { afterSeq: resumeAfterSeq } : {}),
        maxEventsPerSecond: options.maxEventsPerSecond,
      },
      (frame: LiveQueryServerFrame) => {
        if (rt.closed || currentGen !== generation) return;
        applyLiveQueryFrame(connectionCtx, frame);
      },
    );
    previousUnsub?.();
  };

  const connectionCtx: LiveConnectionContext<TData> = {
    rt,
    serverStore,
    ledger,
    cache,
    cacheKey,
    mapRecord,
    projectAndEmit: () => projectAndEmit(),
    syncAssetRefresh: () => assetRefresh.sync(),
    scheduleCachePersist: (immediate) => cachePersister.schedule(immediate),
    start,
    onRevoked: params.onRevoked,
  };

  // Initial projection (handles optional pre-populated records or pending mutations).
  projectAndEmit(true);
  hydrateAndStartLiveQuery(connectionCtx);

  const close = () => {
    if (rt.closed) return;
    rt.closed = true;
    generation += 1;
    cachePersister.cancel();
    assetRefresh.dispose();
    unsubscribeTransport?.();
    unsubscribeTransport = null;
    unsubscribeLedger?.();
    unregisterQuery?.();
    rt.status = "closed";
    state = { ...state, status: "closed" };
    listeners.clear();
  };

  return {
    getSnapshot: () => state,
    subscribe: (listener, subOptions) => {
      if (rt.closed) return () => {};
      listeners.add(listener);
      if (subOptions?.immediate) listener(state);
      return () => {
        listeners.delete(listener);
      };
    },
    resync: () => {
      if (!rt.closed) start("reconnecting");
    },
    close,
    [Symbol.dispose]: close,
  };
}

export { earliestAssetExpiryMs };
export type { CreateLiveQueryParams, LiveQuery, LiveQueryOptions, LiveQueryState, LiveQueryStatus };
