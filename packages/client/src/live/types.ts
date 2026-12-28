import type {
  FlamingoError,
  OrderByClause,
  QueryWhere,
  RecordEnvelope,
} from "@flamingo/protocol";
import type { FlamingoCacheStorage } from "../cache.ts";
import type { MutationLedger } from "../mutations.ts";
import type { FlamingoTransport } from "../transport.ts";

export type LiveQueryStatus = "connecting" | "live" | "reconnecting" | "error" | "closed";

export interface LiveQueryState<TData extends object = Record<string, unknown>> {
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

export interface LiveQuery<TData extends object = Record<string, unknown>> {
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

export interface CreateLiveQueryParams<TData extends object> {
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

export interface CachedQuerySnapshot {
  v: 1;
  seq: number;
  truncated: boolean;
  records: RecordEnvelope[];
}

export interface LiveQueryScope {
  collection: string;
  collectionGroup: boolean;
  recursive: boolean;
}

export interface LiveQueryRuntime {
  serverSeq: number;
  serverTruncated: boolean;
  /** True once `serverStore` holds a complete base state (an initial `snapshot`, initialRecords, or hydrated cache). */
  hasBaseSnapshot: boolean;
  status: LiveQueryStatus;
  fromCache: boolean;
  currentError: FlamingoError | null;
  closed: boolean;
  waitingForAfterSeqConfirm: boolean;
  pendingEventSeq: number;
}
