import {
  FlamingoError,
  isErrorCode,
  type LiveQueryServerFrame,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { createLiveQuery, type LiveQuery, type LiveQueryOptions, type LiveQueryState } from "../live.ts";
import type { MutationLedger } from "../mutations.ts";
import { canonicalizeQueryKey, validateLiveQueryOptions, validateSubscribeOptions } from "../query-eval.ts";
import type { FlamingoTransport } from "../transport.ts";
import type { SubscribeCallbacks, SubscribeOptions, SubscribeOverflowInfo } from "./types.ts";

export interface SharedLiveEntry {
  live: LiveQuery<Record<string, unknown>>;
  refs: number;
}

export interface LastSnapshotEntry {
  records: readonly RecordEnvelope[];
  seq: number;
}

export interface AcquireLiveQueryParams<TData extends Record<string, unknown>> {
  collection: string;
  collectionGroup: boolean;
  recursive: boolean;
  options: LiveQueryOptions;
  validateData?: (data: unknown) => TData;
}

export interface LiveQueryPoolDeps {
  transport: FlamingoTransport;
  ledger: MutationLedger;
  sharedLives: Map<string, SharedLiveEntry>;
  lastSnapshots: Map<string, LastSnapshotEntry>;
}

export function acquireLiveQuery<TData extends Record<string, unknown>>(
  deps: LiveQueryPoolDeps,
  params: AcquireLiveQueryParams<TData>,
): LiveQuery<TData> {
  const { transport, ledger, sharedLives, lastSnapshots } = deps;
  const limit = validateLiveQueryOptions(params.options);
  const key = canonicalizeQueryKey({
    collection: params.collection,
    collectionGroup: params.collectionGroup,
    recursive: params.recursive,
    where: params.options.where,
    orderBy: params.options.orderBy,
    limit,
  });

  // Queries with custom Standard Schema validators keep an isolated instance so each schema runs.
  if (params.validateData) {
    return createLiveQuery({
      transport,
      collection: params.collection,
      collectionGroup: params.collectionGroup,
      recursive: params.recursive,
      options: params.options,
      validateData: params.validateData,
      ledger,
      cache: transport.cache,
    });
  }

  let entry = sharedLives.get(key);
  if (!entry) {
    const prev = lastSnapshots.get(key);
    const live = createLiveQuery({
      transport,
      collection: params.collection,
      collectionGroup: params.collectionGroup,
      recursive: params.recursive,
      options: params.options,
      ledger,
      cache: transport.cache,
      initialRecords: prev?.records,
      initialSeq: prev?.seq,
      onRevoked: () => {
        lastSnapshots.delete(key);
      },
    });
    entry = { live, refs: 0 };
    sharedLives.set(key, entry);
  }
  entry.refs += 1;

  const handleUnsubs = new Set<() => void>();
  let handleClosed = false;
  const shared = entry;

  const closeHandle = () => {
    if (handleClosed) return;
    handleClosed = true;
    for (const unsub of handleUnsubs) unsub();
    handleUnsubs.clear();
    shared.refs -= 1;
    if (shared.refs <= 0) {
      const snap = shared.live.getSnapshot();
      if (snap.status === "error" || snap.seq === 0) {
        lastSnapshots.delete(key);
      } else if (!snap.hasPending) {
        lastSnapshots.set(key, { records: snap.records, seq: snap.seq });
      }
      shared.live.close();
      if (sharedLives.get(key) === shared) {
        sharedLives.delete(key);
      }
    }
  };

  return {
    getSnapshot: () => {
      const snap = shared.live.getSnapshot() as LiveQueryState<TData>;
      return handleClosed ? { ...snap, status: "closed" } : snap;
    },
    subscribe: (listener, subOptions) => {
      if (handleClosed) return () => {};
      const unsub = shared.live.subscribe(
        listener as (state: LiveQueryState<Record<string, unknown>>) => void,
        subOptions,
      );
      handleUnsubs.add(unsub);
      return () => {
        handleUnsubs.delete(unsub);
        unsub();
      };
    },
    resync: () => {
      if (!handleClosed) shared.live.resync();
    },
    close: closeHandle,
    [Symbol.dispose]: closeHandle,
  };
}

export function subscribeLiveQuery<TData extends Record<string, unknown>>(
  transport: FlamingoTransport,
  collection: string,
  collectionGroup: boolean,
  recursive: boolean,
  subOpts: SubscribeOptions,
  callbacks: SubscribeCallbacks<TData>,
): () => void {
  const limit = validateSubscribeOptions(subOpts);
  const subId = `sub_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  return transport.subscribe(
    {
      op: "subscribe",
      subId,
      collection,
      collectionGroup,
      recursive,
      where: subOpts.where,
      orderBy: subOpts.orderBy,
      limit,
      includeInitial: subOpts.includeInitial ?? true,
      afterSeq: subOpts.afterSeq,
      maxEventsPerSecond: subOpts.maxEventsPerSecond,
    },
    (frame) => dispatchLiveQueryFrame(frame, callbacks),
  );
}

/** Deliver one live query frame to subscription callbacks. */
export function dispatchLiveQueryFrame<TData extends Record<string, unknown>>(
  frame: LiveQueryServerFrame,
  callbacks: SubscribeCallbacks<TData>,
): void {
  if (frame.op === "snapshot") {
    callbacks.onSnapshot?.(frame.records as RecordEnvelope<TData>[], frame.seq, { truncated: frame.truncated });
  } else if (frame.op === "event") {
    const rec = frame.record as RecordEnvelope<TData>;
    const prev = frame.previous as RecordEnvelope<TData> | undefined;
    if (frame.event === "create") callbacks.onCreate?.(rec, frame.seq);
    else if (frame.event === "update") callbacks.onUpdate?.(rec, prev, frame.seq);
    else if (frame.event === "delete") callbacks.onDelete?.(rec, frame.seq);
    else if (frame.event === "enter") callbacks.onEnter?.(rec, frame.seq);
    else if (frame.event === "leave") callbacks.onLeave?.(rec, prev, frame.seq);
  } else if (frame.op === "overflow") {
    const info: SubscribeOverflowInfo = {
      subId: frame.subId,
      seq: frame.seq,
      skipped: frame.skipped,
      reason: frame.reason,
      message: frame.message,
      resyncRequired: frame.resyncRequired,
    };
    if (callbacks.onOverflow) {
      callbacks.onOverflow(info);
      return;
    }
    const overflowErr = new FlamingoError("SUBSCRIPTION_OVERFLOW", frame.message, {
      details: {
        subId: frame.subId,
        seq: frame.seq,
        skipped: frame.skipped,
        reason: frame.reason,
        resyncRequired: frame.resyncRequired,
      },
    });
    if (callbacks.onError) {
      callbacks.onError(overflowErr);
    } else {
      queueMicrotask(() => {
        throw overflowErr;
      });
    }
  } else if (frame.op === "error") {
    const code = isErrorCode(frame.code) ? frame.code : "INTERNAL_ERROR";
    callbacks.onError?.(
      new FlamingoError(code, frame.message, { hint: frame.hint }),
    );
  }
}
