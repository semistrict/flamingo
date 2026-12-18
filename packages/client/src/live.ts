import {
  FlamingoError,
  sortRecords,
  type LiveQueryServerFrame,
  type OrderByClause,
  type QueryWhere,
  type RecordEnvelope,
} from "@flamingo/protocol";
import type { FlamingoCacheStorage } from "./cache.ts";
import {
  MutationLedger,
  syntheticRecord,
  type ActiveQueryWatermark,
} from "./mutations.ts";
import {
  applyOptimisticData,
  canonicalizeQueryKey,
  canonicalizeValue,
  collectionPathOf,
  matchesQueryScope,
  matchesWhere,
  validateLiveQueryOptions,
} from "./query-eval.ts";
import type { FlamingoTransport } from "./transport.ts";

export type LiveQueryStatus = "connecting" | "live" | "reconnecting" | "error" | "closed";

export interface LiveQueryState<TData extends Record<string, unknown> = Record<string, unknown>> {
  readonly status: LiveQueryStatus;
  readonly records: readonly RecordEnvelope<TData>[];
  readonly byId: ReadonlyMap<string, RecordEnvelope<TData>>;
  readonly byPath: ReadonlyMap<string, RecordEnvelope<TData>>;
  readonly seq: number;
  readonly truncated: boolean;
  /** True while displaying hydrated cache data before the server confirms the stream. */
  readonly fromCache: boolean;
  /** True while one or more optimistic local mutations are overlaid on this query. */
  readonly hasPending: boolean;
  readonly error: FlamingoError | null;
}

export interface LiveQueryOptions {
  where?: QueryWhere;
  orderBy?: OrderByClause[];
  limit?: number;
  maxEventsPerSecond?: number;
}

export interface LiveQuery<TData extends Record<string, unknown> = Record<string, unknown>> {
  /** Current immutable state snapshot (compatible with React/Preact `useSyncExternalStore`). */
  getSnapshot(): LiveQueryState<TData>;
  /**
   * Listen for state updates. Returns an unsubscribe function.
   * Does not fire synchronously on attach unless `{ immediate: true }` is passed.
   */
  subscribe(
    listener: (state: LiveQueryState<TData>) => void,
    options?: { immediate?: boolean },
  ): () => void;
  /** Request a fresh full snapshot from the server. */
  resync(): void;
  /** Permanently close this live query handle (releases the server subscription when the last handle closes). */
  close(): void;
  [Symbol.dispose](): void;
}

interface CachedQuerySnapshot {
  v: 1;
  seq: number;
  truncated: boolean;
  records: RecordEnvelope[];
}

const CACHE_PREFIX = "lq:v1:";
const CACHE_PERSIST_DEBOUNCE_MS = 120;
const ASSET_REFRESH_LEAD_MS = 120_000;
const ASSET_REFRESH_MIN_INTERVAL_MS = 15_000;
const MAX_ASSET_WALK_DEPTH = 12;
const MAX_TIMEOUT_MS = 0x7fffffff;

/**
 * Return the earliest valid `expiresAt` epoch millisecond across all hydrated `$asset` markers in
 * `records`, or `null` if none carry a valid `expiresAt`.
 */
export function earliestAssetExpiryMs(records: readonly RecordEnvelope[]): number | null {
  let earliest: number | null = null;
  const seen = new WeakSet<object>();

  const walk = (value: unknown, depth: number): void => {
    if (value === null || typeof value !== "object" || depth > MAX_ASSET_WALK_DEPTH) return;
    if (seen.has(value)) return;
    seen.add(value);

    if (Array.isArray(value)) {
      for (const item of value) {
        walk(item, depth + 1);
      }
      return;
    }

    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return;

    const obj = value as Record<string, unknown>;
    if (
      typeof obj.$asset === "string" &&
      typeof obj.url === "string" &&
      typeof obj.expiresAt === "string"
    ) {
      const parsed = Date.parse(obj.expiresAt);
      if (Number.isFinite(parsed)) {
        earliest = earliest === null ? parsed : Math.min(earliest, parsed);
      }
      return;
    }

    for (const child of Object.values(obj)) {
      walk(child, depth + 1);
    }
  };

  for (const record of records) {
    walk(record.data, 0);
  }
  return earliest;
}

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

let nextLiveSubSeq = 0;

function makeSubId(): string {
  nextLiveSubSeq += 1;
  return `live_${Date.now().toString(36)}_${nextLiveSubSeq.toString(36)}`;
}

function parseCachedSnapshot(raw: string | null): CachedQuerySnapshot | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CachedQuerySnapshot>;
    if (
      parsed &&
      parsed.v === 1 &&
      typeof parsed.seq === "number" &&
      parsed.seq > 0 &&
      Array.isArray(parsed.records)
    ) {
      return {
        v: 1,
        seq: parsed.seq,
        truncated: Boolean(parsed.truncated),
        records: parsed.records as RecordEnvelope[],
      };
    }
  } catch {
    // Ignore corrupted cache entries.
  }
  return null;
}

export interface CreateLiveQueryParams<TData extends Record<string, unknown>> {
  transport: FlamingoTransport;
  collection: string;
  collectionGroup: boolean;
  recursive: boolean;
  options: LiveQueryOptions;
  validateData?: (data: unknown) => TData;
  ledger?: MutationLedger;
  cache?: FlamingoCacheStorage;
  initialRecords?: readonly RecordEnvelope<TData>[];
  initialSeq?: number;
  onRevoked?: () => void;
}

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
export function createLiveQuery<TData extends Record<string, unknown> = Record<string, unknown>>(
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

  let serverSeq = 0;
  let serverTruncated = false;
  let status: LiveQueryStatus = "connecting";
  let fromCache = false;
  let currentError: FlamingoError | null = null;
  let closed = false;
  let unsubscribeTransport: (() => void) | null = null;
  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  let assetRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let earliestAssetExpiry: number | null = null;
  let lastAssetRefreshAt: number | null = null;
  let generation = 0;
  let waitingForAfterSeqConfirm = false;
  let lastProjectedSignature = "";

  if (params.initialRecords && params.initialRecords.length > 0) {
    for (const rec of params.initialRecords) {
      serverStore.set(rec.path, rec);
    }
    serverSeq = params.initialSeq ?? 0;
    fromCache = true;
  }

  let state: LiveQueryState<TData> = {
    status: fromCache ? "reconnecting" : "connecting",
    records: [],
    byId: new Map(),
    byPath: new Map(),
    seq: serverSeq,
    truncated: false,
    fromCache,
    hasPending: false,
    error: null,
  };

  const mapRecord = (raw: RecordEnvelope): RecordEnvelope<TData> => {
    if (!validateData) return raw as RecordEnvelope<TData>;
    return { ...raw, data: validateData(raw.data) };
  };

  const watermark: ActiveQueryWatermark = {
    scope,
    get serverSeq() {
      return serverSeq;
    },
    getServerRecord: (path) => serverStore.get(path),
  };

  const unregisterQuery = ledger?.registerQuery(watermark);

  const projectAndEmit = (forceEmit = false) => {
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
          if (matchesWhere(candidate, options.where)) {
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
          if (matchesWhere(updated, options.where)) {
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

    const records = sortRecords(projected.values(), options.orderBy);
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
      return;
    }
    lastProjectedSignature = signature;

    const byId = new Map<string, RecordEnvelope<TData>>();
    const byPath = new Map<string, RecordEnvelope<TData>>();
    for (const rec of records) {
      byId.set(rec.id, rec);
      byPath.set(rec.path, rec);
    }

    state = {
      status,
      records,
      byId,
      byPath,
      seq: serverSeq,
      truncated: serverTruncated,
      fromCache,
      hasPending,
      error: currentError,
    };

    for (const listener of [...listeners]) {
      listener(state);
    }
  };

  const unsubscribeLedger = ledger?.subscribe(() => {
    if (!closed) projectAndEmit();
  });

  const scheduleCachePersist = (immediate = false) => {
    if (!cache || closed || serverSeq <= 0) return;
    const write = () => {
      persistTimer = null;
      if (closed || serverSeq <= 0) return;
      const payload: CachedQuerySnapshot = {
        v: 1,
        seq: serverSeq,
        truncated: serverTruncated,
        records: [...serverStore.values()],
      };
      void cache.set(cacheKey, JSON.stringify(payload));
    };
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    if (immediate) {
      write();
    } else {
      persistTimer = setTimeout(write, CACHE_PERSIST_DEBOUNCE_MS);
    }
  };

  const clearAssetRefreshTimer = () => {
    if (assetRefreshTimer !== null) {
      clearTimeout(assetRefreshTimer);
      assetRefreshTimer = null;
    }
  };

  const start = (nextStatus: LiveQueryStatus, resumeAfterSeq?: number) => {
    if (closed) return;
    generation += 1;
    const currentGen = generation;
    const previousUnsub = unsubscribeTransport;

    earliestAssetExpiry = null;
    clearAssetRefreshTimer();
    status = nextStatus;
    currentError = null;
    waitingForAfterSeqConfirm = resumeAfterSeq !== undefined && resumeAfterSeq > 0;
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
        includeInitial: !waitingForAfterSeqConfirm,
        ...(waitingForAfterSeqConfirm ? { afterSeq: resumeAfterSeq } : {}),
        maxEventsPerSecond: options.maxEventsPerSecond,
      },
      (frame) => {
        if (closed || currentGen !== generation) return;
        handleFrame(frame);
      },
    );
    previousUnsub?.();
  };

  const minBackoffRemainingMs = (now: number): number =>
    lastAssetRefreshAt === null
      ? 0
      : Math.max(0, lastAssetRefreshAt + ASSET_REFRESH_MIN_INTERVAL_MS - now);

  const triggerAssetRefresh = () => {
    if (closed || status !== "live" || isDocumentHidden()) return;
    clearAssetRefreshTimer();
    lastAssetRefreshAt = Date.now();
    start("reconnecting");
  };

  const scheduleAssetRefresh = (allowImmediate = false) => {
    clearAssetRefreshTimer();
    if (closed || status !== "live" || earliestAssetExpiry === null || isDocumentHidden()) return;

    const now = Date.now();
    const minBackoffRemaining = minBackoffRemainingMs(now);
    const leadRemaining = earliestAssetExpiry - ASSET_REFRESH_LEAD_MS - now;

    if (allowImmediate && leadRemaining <= 0 && minBackoffRemaining <= 0) {
      triggerAssetRefresh();
      return;
    }

    const delay = Math.max(minBackoffRemaining, leadRemaining, 0);
    const fireAt = now + delay;
    const arm = () => {
      const remaining = Math.max(0, fireAt - Date.now());
      assetRefreshTimer = setTimeout(() => {
        assetRefreshTimer = null;
        if (closed || status !== "live" || isDocumentHidden()) return;
        if (Date.now() < fireAt) {
          arm();
          return;
        }
        triggerAssetRefresh();
      }, Math.min(remaining, MAX_TIMEOUT_MS));
    };
    arm();
  };

  const syncAssetRefresh = () => {
    if (closed || status !== "live") {
      earliestAssetExpiry = null;
      clearAssetRefreshTimer();
      return;
    }
    const nextEarliest = earliestAssetExpiryMs(state.records);
    if (nextEarliest === earliestAssetExpiry && assetRefreshTimer !== null && !isDocumentHidden()) {
      return;
    }
    earliestAssetExpiry = nextEarliest;
    scheduleAssetRefresh(false);
  };

  const onVisibilityChange = () => {
    if (closed) return;
    if (isDocumentHidden()) {
      clearAssetRefreshTimer();
      return;
    }
    if (typeof document !== "undefined" && document.visibilityState === "visible") {
      scheduleAssetRefresh(true);
    }
  };

  const visibilityDocument =
    typeof document !== "undefined" && typeof document.addEventListener === "function"
      ? document
      : null;
  visibilityDocument?.addEventListener("visibilitychange", onVisibilityChange);

  const handleFrame = (frame: LiveQueryServerFrame) => {
    if (frame.op === "subscribed") {
      // Do not mark an `afterSeq` cache resume as live yet: DatabaseDO sends `subscribed`
      // before checking compaction (`overflow`) and replaying missed events, then sends `synced`.
      return;
    }

    if (frame.op === "synced") {
      waitingForAfterSeqConfirm = false;
      serverSeq = Math.max(serverSeq, frame.seq);
      status = "live";
      fromCache = false;
      currentError = null;
      ledger?.cleanupConfirmed();
      projectAndEmit();
      syncAssetRefresh();
      scheduleCachePersist(false);
      return;
    }

    if (frame.op === "snapshot") {
      try {
        waitingForAfterSeqConfirm = false;
        serverStore.clear();
        for (const raw of frame.records) {
          const rec = mapRecord(raw);
          serverStore.set(rec.path, rec);
        }
        serverSeq = frame.seq;
        serverTruncated = Boolean(frame.truncated);
        status = "live";
        fromCache = false;
        currentError = null;
        ledger?.cleanupConfirmed();
        projectAndEmit();
        syncAssetRefresh();
        scheduleCachePersist(true);
      } catch (err) {
        currentError = err instanceof FlamingoError ? err : new FlamingoError("INVALID_QUERY", String(err));
        status = "error";
        projectAndEmit();
        syncAssetRefresh();
      }
      return;
    }

    if (frame.op === "event") {
      try {
        if (frame.event === "create" || frame.event === "update" || frame.event === "enter") {
          const rec = mapRecord(frame.record);
          serverStore.set(rec.path, rec);
        } else if (frame.event === "delete" || frame.event === "leave") {
          serverStore.delete(frame.record.path);
        }
        serverSeq = Math.max(serverSeq, frame.seq);
        if (frame.clientMutationId) {
          // Confirm immediately so an optimistic op (e.g. $inc) is never applied twice
          // when the WebSocket event arrives before the write RPC reply.
          ledger?.confirm(frame.clientMutationId, frame.seq);
        }
        if (!waitingForAfterSeqConfirm) {
          status = "live";
          fromCache = false;
        }
        currentError = null;
        ledger?.cleanupConfirmed();
        projectAndEmit();
        syncAssetRefresh();
        scheduleCachePersist(false);
      } catch (err) {
        currentError = err instanceof FlamingoError ? err : new FlamingoError("INVALID_QUERY", String(err));
        status = "error";
        projectAndEmit();
        syncAssetRefresh();
      }
      return;
    }

    if (frame.op === "overflow") {
      // Automatically re-sync from a fresh snapshot while keeping existing records visible.
      start("reconnecting");
      return;
    }

    if (frame.op === "error") {
      waitingForAfterSeqConfirm = false;
      currentError = new FlamingoError(frame.code as FlamingoError["code"], frame.message, {
        hint: frame.hint,
      });
      if (frame.code === "RULE_DENIED" || frame.code === "UNAUTHENTICATED" || frame.code === "FORBIDDEN_SCOPE") {
        // Never keep cached records once access is revoked.
        serverStore.clear();
        serverSeq = 0;
        fromCache = false;
        void cache?.delete(cacheKey);
        params.onRevoked?.();
      }
      status = "error";
      projectAndEmit();
      syncAssetRefresh();
    }
  };

  // Initial projection (handles optional pre-populated records or pending mutations).
  projectAndEmit(true);

  if (cache) {
    // Hydrate from persistent cache first so reload paints in <5ms and resumes with `afterSeq`.
    void cache
      .get(cacheKey)
      .then((raw) => {
        if (closed) return;
        const cached = parseCachedSnapshot(raw);
        if (cached && cached.seq > serverSeq) {
          try {
            serverStore.clear();
            for (const item of cached.records) {
              const rec = mapRecord(item);
              serverStore.set(rec.path, rec);
            }
            serverSeq = cached.seq;
            serverTruncated = cached.truncated;
            fromCache = true;
            start("reconnecting", cached.seq);
            return;
          } catch {
            void cache.delete(cacheKey);
          }
        }
        if (serverSeq > 0) {
          start("reconnecting", serverSeq);
        } else {
          start("connecting");
        }
      })
      .catch(() => {
        if (closed) return;
        if (serverSeq > 0) start("reconnecting", serverSeq);
        else start("connecting");
      });
  } else if (serverSeq > 0) {
    start("reconnecting", serverSeq);
  } else {
    start("connecting");
  }

  const close = () => {
    if (closed) return;
    closed = true;
    generation += 1;
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    earliestAssetExpiry = null;
    clearAssetRefreshTimer();
    visibilityDocument?.removeEventListener("visibilitychange", onVisibilityChange);
    unsubscribeTransport?.();
    unsubscribeTransport = null;
    unsubscribeLedger?.();
    unregisterQuery?.();
    status = "closed";
    state = { ...state, status: "closed" };
    listeners.clear();
  };

  return {
    getSnapshot: () => state,
    subscribe: (listener, subOptions) => {
      if (closed) return () => {};
      listeners.add(listener);
      if (subOptions?.immediate) {
        listener(state);
      }
      return () => {
        listeners.delete(listener);
      };
    },
    resync: () => {
      if (!closed) start("reconnecting");
    },
    close,
    [Symbol.dispose]: close,
  };
}
